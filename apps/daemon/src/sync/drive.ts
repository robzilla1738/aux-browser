import {createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID} from 'node:crypto';
import {OPAQUE_PATH, withDriveCiphers} from './sync-crypto.ts';

export const MAX_FILE_BYTES = 2 * 1024 * 1024, MAX_OBJECT_BYTES = 3 * 1024 * 1024, MAX_FILES = 100_000;
const FORMAT_HEADER = 'X-Aux-Drive-Object-Limit', PART_HEADER = 'X-Aux-Drive-Part-Bytes';
const PART_MAGIC = Buffer.from('AXD4'), PART_NONCE_BYTES = 12, PART_TAG_BYTES = 16;
const PART_OVERHEAD = PART_MAGIC.length + PART_NONCE_BYTES + PART_TAG_BYTES;
const PART_PARALLELISM = 4;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isExtendedDriveHead = (etag: string | null) => etag?.startsWith('"v4-') ?? false;
const HASH = /^[a-f0-9]{64}$/;
export const sha256Hex = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

export type DriveEntry = {path: string; sha256: string; size: number; objectSha256: string; objectSize: number; encryption: 'aes-256-gcm'; generation: number; uploadId?: string};
export type Head = {etag: string; files: DriveEntry[]};
export type Identity = {userId: string; generation: number; createdAt?: string};
type DriveRequestInit = {headers?: Record<string, string>; body?: string | Uint8Array<ArrayBuffer>; transfer?: boolean};
export type DriveDeps = {
  /** An authenticated request to the service, answered as it came. */
  /** `transfer`: the call moves a file's bytes, and may take longer than a plain one. */
  request(accountId: number, method: string, path: string, init?: DriveRequestInit): Promise<Response>;
  /** The account's signed-in user and the access token's sync generation (`sg`), or undefined. */
  identity(accountId: number): Identity | undefined;
  /** The account's sync key, 32 bytes; refuses when this Mac has none. The caller's copy is wiped after use. */
  key(accountId: number): Promise<Buffer>;
};

/** The sync generation an access token carries (`sg`), or undefined. */
export function tokenGeneration(accessToken: string | undefined): number | undefined {
  try {
    const payload = JSON.parse(Buffer.from(String(accessToken).split('.')[1] ?? '', 'base64url').toString('utf8')) as {sg?: unknown};
    return Number.isSafeInteger(payload.sg) && (payload.sg as number) >= 0 ? payload.sg as number : undefined;
  } catch {
    return undefined;
  }
}

/** A path the agent's files may use: relative, plain, no hidden parts or climbing. */
export const isAgentFilePath = (path: string) => typeof path === 'string' && path.length > 0 && path.length <= 512 && !path.startsWith('/') && !path.includes('\\')
  && path.split('/').every(part => part.length > 0 && part !== '.' && part !== '..');

const aad = (identity: Identity, path: string) => {
  if (!isAgentFilePath(path)) throw Error('Invalid encrypted sync path.');
  return Buffer.from(JSON.stringify(['aux.agent-file.v1', identity.userId, path, identity.generation]));
};

function partBudget(objectLimit: number, partBytes: number) {
  const slot = partBytes + PART_OVERHEAD;
  return Math.floor(objectLimit / slot) * partBytes + Math.max(0, objectLimit % slot - PART_OVERHEAD);
}
const partAAD = (identity: Identity, path: string, upload: string, hash: string, size: number, index: number) =>
  Buffer.from(JSON.stringify(['aux.agent-file.v4', identity.userId, identity.generation, path, upload, hash, size, index]));
async function partDigests(count: number, transfer: (index: number) => Promise<string>) {
  const digest = createHash('sha256');
  for (let start = 0; start < count; start += PART_PARALLELISM) {
    const batch = Array.from({length: Math.min(PART_PARALLELISM, count - start)}, (_, index) => transfer(start + index));
    for (const result of await Promise.allSettled(batch)) {
      if (result.status === 'rejected') throw result.reason;
      digest.update(result.value);
    }
  }
  return digest.digest('hex');
}

/** What the head said of a real path: the row presented to callers (real path, plaintext hash), the row's name and hash
 * token on the service, whether it is a legacy plain row, and a legacy plain row the opaque one shadows. */
type Held = {entry: DriveEntry; wire: {path: string; sha256: string}; legacy: boolean; shadow?: {path: string; sha256: string}};
/** Legacy rows moved to opaque names per `migrate` call; the rest wait for the next pass. */
export const MIGRATE_BATCH = 200;
/** A plain row whose copy failed (it does not open, or the Drive is full) is tried again only after this. */
export const RETRY_BAD_MS = 6 * 60 * 60_000;
const unshadowed = ({shadow: _shadow, ...row}: Held): Held => row;

export function createDrive(deps: DriveDeps) {
  /** Each account's rows by real path and the head's format, for the identity they were read under. */
  const entries = new Map<number, {stamp: string; byPath: Map<string, Held>; format: number; maxObjectBytes: number; partBytes: number}>();
  /** Plain rows whose move failed, by `<account> <name>`, and when (LEGACY ROWS: `migrate`). */
  const failed = new Map<string, number>();
  const stampOf = (identity: Identity) => JSON.stringify([identity.userId, identity.generation, identity.createdAt ?? null]);
  const current = (accountId: number) => {
    const identity = deps.identity(accountId);
    if (!identity) throw Error('Sign in before encrypted file sync.');
    return identity;
  };
  const unchanged = (accountId: number, identity: Identity) => {
    const now = deps.identity(accountId);
    if (!now || stampOf(now) !== stampOf(identity)) throw Error('Account changed during encrypted sync.');
  };
  const cache = (accountId: number, identity: Identity) => {
    const stamp = stampOf(identity);
    let found = entries.get(accountId);
    if (found?.stamp !== stamp) entries.set(accountId, found = {stamp, byPath: new Map(), format: 2, maxObjectBytes: MAX_OBJECT_BYTES, partBytes: 0});
    return found;
  };
  const maxFileBytes = (accountId: number) => {
    const held = cache(accountId, current(accountId));
    return held.format === 4 ? partBudget(held.maxObjectBytes, held.partBytes) : MAX_FILE_BYTES;
  };
  /** Runs `work` with the key, wiping it after. */
  const withKey = async <T>(accountId: number, identity: Identity, work: (key: Buffer) => T | Promise<T>): Promise<T> => {
    const key = await deps.key(accountId);
    try {
      if (key.length !== 32) throw Error('Recover the account sync key before syncing files.');
      unchanged(accountId, identity);
      return await work(key);
    } finally {
      key.fill(0);
    }
  };
  const fileRoute = (wirePath: string, modern: boolean) => `/drive/files?path=${encodeURIComponent(wirePath)}${modern ? '&format=4' : ''}`;
  const removeRow = async (accountId: number, wire: {path: string; sha256: string}) => {
    const response = await deps.request(accountId, 'DELETE', fileRoute(wire.path, cache(accountId, current(accountId)).format === 4), {headers: {'X-Aux-If-Match': `"${wire.sha256}"`}});
    if (response.status === 412) return false;
    if (!response.ok) throw Error(`Drive delete failed: ${response.status}`);
    return true;
  };
  const putWithPrecondition = (accountId: number, route: string, match: string | undefined, init: DriveRequestInit = {}) =>
    deps.request(accountId, 'PUT', route, {...init, headers: {
      ...init.headers, ...match ? {'X-Aux-If-Match': `"${match}"`} : {'X-Aux-If-None-Match': '*'},
    }});
  const transferFailure = async (response: Response, path: string, bytes: number, part?: number) => {
    if (response.status !== 413) throw Error(`Drive upload failed: ${response.status}`);
    const code = await response.json().then(body => (body as {error?: {code?: unknown}})?.error?.code, () => undefined);
    if (code === 'DRIVE_QUOTA_EXCEEDED') throw Object.assign(Error(DRIVE_FULL), {code});
    const message = part === undefined ? `${path} is too large for one agent sync upload (${bytes} bytes).`
      : `Part ${part + 1} of ${path} is too large for one agent sync request (${bytes} bytes).`;
    throw Object.assign(Error(message), {code: typeof code === 'string' ? code : 'PAYLOAD_TOO_LARGE'});
  };

  async function putParts(accountId: number, identity: Identity, path: string, bytes: Uint8Array, expected: string | undefined): Promise<Held | false> {
    const uploadId = randomUUID(), sha256 = sha256Hex(bytes), {partBytes} = cache(accountId, identity);
    const size = bytes.byteLength, count = Math.ceil(size / partBytes);
    const context = {userId: identity.userId, generation: identity.generation};
    return withKey(accountId, identity, async key => {
      const {wire, match} = withDriveCiphers(key, context, ciphers => ({
        wire: {path: ciphers.sealPath(path), sha256: ciphers.sealHash(sha256)}, match: expected === undefined ? undefined : ciphers.sealHash(expected),
      }));
      const route = fileRoute(wire.path, true) + '&upload=' + uploadId;
      const params = new URLSearchParams({size: String(size), hash: wire.sha256, generation: String(identity.generation)});
      const staged = await putWithPrecondition(accountId, route + '&' + params, match);
      if (staged.status === 412) return false;
      if (!staged.ok) return transferFailure(staged, path, size);
      let committed = false;
      try {
        unchanged(accountId, identity);
        const objectSha256 = await partDigests(count, async part => {
          const nonce = randomBytes(PART_NONCE_BYTES), cipher = createCipheriv('aes-256-gcm', key, nonce);
          cipher.setAAD(partAAD(identity, path, uploadId, sha256, size, part));
          const span = bytes.subarray(part * partBytes, (part + 1) * partBytes);
          const sealed = Buffer.concat([PART_MAGIC, nonce, cipher.update(span), cipher.final(), cipher.getAuthTag()]);
          unchanged(accountId, identity);
          const response = await deps.request(accountId, 'PUT', route + '&part=' + part, {
            body: sealed, headers: {'content-type': 'application/octet-stream'}, transfer: true,
          });
          if (!response.ok) return transferFailure(response, path, sealed.byteLength, part);
          const digest = sha256Hex(sealed);
          if ((await response.json() as {sha256?: unknown}).sha256 !== digest) throw Error('Drive part receipt did not match its ciphertext.');
          return digest;
        });
        unchanged(accountId, identity);
        const result = await deps.request(accountId, 'PUT', route + '&commit=1');
        if (result.status === 412) return false;
        if (!result.ok) return transferFailure(result, path, size);
        if ((await result.json() as {objectSha256?: unknown}).objectSha256 !== objectSha256)
          throw Error('Drive upload receipt did not match its sealed parts.');
        committed = true;
        unchanged(accountId, identity);
        const entry = {path, sha256, size, objectSha256, objectSize: size + count * PART_OVERHEAD,
          encryption: 'aes-256-gcm' as const, generation: identity.generation, uploadId};
        return {entry, wire, legacy: false};
      } finally {
        if (!committed && deps.identity(accountId)?.userId === identity.userId)
          await deps.request(accountId, 'DELETE', route).catch(() => {}); // The server also expires abandoned stages.
      }
    });
  }

  async function downloadParts(accountId: number, identity: Identity, entry: DriveEntry & {uploadId: string}, wirePath: string) {
    const {partBytes} = cache(accountId, identity), body = Buffer.allocUnsafe(entry.size);
    const route = fileRoute(wirePath, true) + '&upload=' + entry.uploadId;
    return withKey(accountId, identity, async key => {
      const digest = await partDigests(Math.ceil(entry.size / partBytes), async part => {
        unchanged(accountId, identity);
        const response = await deps.request(accountId, 'GET', route + '&part=' + part, {transfer: true});
        if (!response.ok) throw Error(`Drive part failed: ${response.status}`);
        const bytes = Buffer.from(await response.arrayBuffer()), expected = Math.min(partBytes, entry.size - part * partBytes);
        if (bytes.length !== expected + PART_OVERHEAD || !bytes.subarray(0, PART_MAGIC.length).equals(PART_MAGIC))
          throw Error('Invalid encrypted Drive part.');
        const nonceEnd = PART_MAGIC.length + PART_NONCE_BYTES;
        const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(PART_MAGIC.length, nonceEnd));
        decipher.setAAD(partAAD(identity, entry.path, entry.uploadId, entry.sha256, entry.size, part));
        decipher.setAuthTag(bytes.subarray(-PART_TAG_BYTES));
        const plaintext = decipher.update(bytes.subarray(nonceEnd, -PART_TAG_BYTES));
        decipher.final();
        plaintext.copy(body, part * partBytes);
        return sha256Hex(bytes);
      });
      unchanged(accountId, identity);
      if (entry.objectSha256 !== digest || sha256Hex(body) !== entry.sha256) throw Error('Decrypted Drive file did not match its manifest.');
      return body;
    });
  }

  /** Seals `bytes` for `path` and PUTs it under its opaque name; false is a 412. */
  async function put(accountId: number, identity: Identity, path: string, bytes: Uint8Array, expected: string | undefined): Promise<Held | false> {
    if (bytes.byteLength > maxFileBytes(accountId)) throw Error('Invalid plaintext sync object.');
    if (bytes.byteLength > MAX_FILE_BYTES) return putParts(accountId, identity, path, bytes, expected);
    const sha256 = sha256Hex(bytes), context = {userId: identity.userId, generation: identity.generation};
    const {entry, object, wire, match} = await withKey(accountId, identity, key => {
      const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(aad(identity, path));
      const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
      const sealed = Buffer.from(JSON.stringify({version: 1, alg: 'aes-256-gcm', nonce: nonce.toString('base64'), ciphertext: ciphertext.toString('base64'), tag: cipher.getAuthTag().toString('base64')}));
      const entry = {path, sha256, size: bytes.byteLength, objectSha256: sha256Hex(sealed), objectSize: sealed.length, encryption: 'aes-256-gcm' as const, generation: identity.generation};
      return withDriveCiphers(key, context, ciphers => ({entry, object: sealed, wire: {path: ciphers.sealPath(path), sha256: ciphers.sealHash(sha256)}, match: expected === undefined ? undefined : ciphers.sealHash(expected)}));
    });
    const response = await putWithPrecondition(accountId, fileRoute(wire.path, cache(accountId, identity).format === 4), match, {
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({entry: {...entry, ...wire}, object: object.toString('base64')}), transfer: true,
    });
    if (response.status === 412) return false;
    if (!response.ok) return transferFailure(response, path, bytes.byteLength);
    unchanged(accountId, identity);
    return {entry, wire, legacy: false};
  }

  /** A file of the head last read: fetched, checked against its row, opened, and checked again. */
  async function download(accountId: number, path: string): Promise<Uint8Array> {
    const identity = current(accountId), state = cache(accountId, identity), held = state.byPath.get(path);
    if (!held) throw Error('Refresh the Drive head before downloading.');
    const {entry} = held;
    if (entry.uploadId) return downloadParts(accountId, identity, {...entry, uploadId: entry.uploadId}, held.wire.path);
    const response = await deps.request(accountId, 'GET', fileRoute(held.wire.path, state.format === 4), {transfer: true});
    if (!response.ok) throw Error(`Drive file failed: ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length !== entry.objectSize || sha256Hex(bytes) !== entry.objectSha256) throw Error('Agent file integrity check failed.');
    const envelope = JSON.parse(bytes.toString('utf8')) as {version?: unknown; alg?: unknown; nonce?: string; tag?: string; ciphertext?: string};
    if (envelope.version !== 1 || envelope.alg !== 'aes-256-gcm' || !/^[A-Za-z0-9+/]{16}$/.test(envelope.nonce ?? '') || !/^[A-Za-z0-9+/]{22}==$/.test(envelope.tag ?? '')
      || typeof envelope.ciphertext !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(envelope.ciphertext)) throw Error('Invalid encrypted sync envelope.');
    return withKey(accountId, identity, key => {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.nonce!, 'base64'));
      decipher.setAAD(aad(identity, path));
      decipher.setAuthTag(Buffer.from(envelope.tag!, 'base64'));
      const plain = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext!, 'base64')), decipher.final()]);
      if (plain.length !== entry.size || sha256Hex(plain) !== entry.sha256) {
        plain.fill(0);
        throw Error('Decrypted sync object integrity check failed.');
      }
      return new Uint8Array(plain);
    });
  }

  return {
    maxFileBytes,
    /** The head, or `"not-modified"` for the ETag given, or null when the account has no Drive yet (its first device). Rows
     * come back under their real paths and plaintext hashes; the key is needed only when the head has opaque rows. */
    async head(accountId: number, ifNoneMatch?: string): Promise<Head | 'not-modified' | null> {
      const identity = current(accountId), held = cache(accountId, identity);
      const response = await deps.request(accountId, 'GET', '/drive/head?format=4', ifNoneMatch && held.byPath.size ? {headers: {'If-None-Match': ifNoneMatch}} : {});
      const objectLimit = Number(response.headers.get(FORMAT_HEADER)), partsLimit = Number(response.headers.get(PART_HEADER));
      const advertised = Number.isSafeInteger(objectLimit) && objectLimit >= MAX_OBJECT_BYTES
        && Number.isSafeInteger(partsLimit) && partsLimit > PART_OVERHEAD && partsLimit <= objectLimit;
      if (response.status === 404) {
        Object.assign(held, {byPath: new Map(), format: advertised ? 4 : 2, maxObjectBytes: advertised ? objectLimit : MAX_OBJECT_BYTES,
          partBytes: advertised ? partsLimit : 0});
        return null;
      }
      if (response.status === 304) return 'not-modified';
      if (!response.ok) throw Error(`Drive head failed: ${response.status}`);
      const etag = response.headers.get('etag');
      if (!etag) throw Error('Drive head has no ETag.');
      const body = (await response.json()) as {formatVersion?: unknown; files?: unknown};
      unchanged(accountId, identity);
      if ((body.formatVersion !== 2 && body.formatVersion !== 3 && (body.formatVersion !== 4 || !advertised)) ||
          !Array.isArray(body.files) || body.files.length > MAX_FILES) throw Error('Unsupported agent sync format.');
      const maxObjectBytes = body.formatVersion === 4 ? objectLimit : MAX_OBJECT_BYTES;
      const partBytes = body.formatVersion === 4 ? partsLimit : 0;
      const maxFileSize = partBytes ? partBudget(objectLimit, partBytes) : MAX_FILE_BYTES;
      const rows = (body.files as DriveEntry[]).map(entry => {
        if (typeof entry?.path !== 'string' || !(OPAQUE_PATH.test(entry.path) || isAgentFilePath(entry.path)) || entry.encryption !== 'aes-256-gcm' || entry.generation !== identity.generation || !HASH.test(entry.sha256)
          || !HASH.test(entry.objectSha256) || !Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > maxFileSize
          || !Number.isSafeInteger(entry.objectSize) || entry.objectSize < 0 || entry.objectSize > maxObjectBytes) throw Error('Invalid encrypted Drive metadata.');
        if (entry.size > MAX_FILE_BYTES) {
          if (!partBytes || !UUID.test(entry.uploadId ?? '') || entry.objectSize !== entry.size + Math.ceil(entry.size / partBytes) * PART_OVERHEAD)
            throw Error('Invalid encrypted Drive part metadata.');
        } else if (entry.uploadId !== undefined || entry.objectSize > MAX_OBJECT_BYTES) throw Error('Invalid encrypted Drive metadata.');
        return entry;
      });
      const context = {userId: identity.userId, generation: identity.generation};
      // A row of the opaque shape that this key does not open fails the whole head: left out, it would read as a file deleted
      // elsewhere, and agent sync would delete this Mac's copy.
      const open = (ciphers?: Parameters<Parameters<typeof withDriveCiphers>[2]>[0]) => rows.map((row): Held => {
        const wire = {path: row.path, sha256: row.sha256};
        if (!OPAQUE_PATH.test(row.path)) return {entry: {...row}, wire, legacy: true};
        const real = ciphers?.openPath(row.path);
        if (real === undefined || !isAgentFilePath(real)) throw Error('Invalid encrypted Drive metadata.');
        return {entry: {...row, path: real, sha256: ciphers!.openHash(row.sha256)}, wire, legacy: false};
      });
      const found = rows.some(row => OPAQUE_PATH.test(row.path)) ? await withKey(accountId, identity, key => withDriveCiphers(key, context, open)) : open();
      const byPath = new Map<string, Held>();
      for (const row of found) {
        const other = byPath.get(row.entry.path);
        if (!other) byPath.set(row.entry.path, row);
        else {
          const [opaque, legacy] = row.legacy ? [other, row] : [row, other];
          if (opaque.legacy || !legacy.legacy) throw Error('Invalid encrypted Drive metadata.');
          byPath.set(row.entry.path, {...opaque, shadow: legacy.wire});
        }
      }
      held.byPath = byPath;
      held.format = body.formatVersion;
      held.maxObjectBytes = maxObjectBytes;
      held.partBytes = partBytes;
      return {etag, files: [...byPath.keys()].sort().map(path => byPath.get(path)!.entry)};
    },

    download,

    /** Seals and uploads a file under its opaque name; `expected` is the plaintext hash this Mac last saw there (none for a
     * new file). Answers whether it was taken: false is the service's 412 (someone changed it first). */
    async upload(accountId: number, path: string, bytes: Uint8Array, expected?: string): Promise<boolean> {
      if (bytes.byteLength > maxFileBytes(accountId)) throw Error('Invalid plaintext sync object.');
      if (!isAgentFilePath(path)) throw Error('Invalid encrypted sync path.');
      const identity = current(accountId), held = cache(accountId, identity), before = held.byPath.get(path);
      // A legacy row is replaced by a new opaque one: the hash this Mac saw must still be the row's, and the opaque name
      // must still be free.
      if (before?.legacy && before.entry.sha256 !== expected) return false;
      const written = await put(accountId, identity, path, bytes, before?.legacy ? undefined : expected);
      if (!written) return false;
      const shadow = before?.legacy ? before.wire : before?.shadow;
      held.byPath.set(path, {...written, ...shadow ? {shadow} : {}});
      // On the opaque-only service no Mac still reads the plain row, so it goes; a 412 or a failure leaves it a shadow,
      // which `migrate` removes later.
      if (shadow && held.format >= 3 && await removeRow(accountId, shadow).catch(() => false)) held.byPath.set(path, written);
      return true;
    },

    /** Deletes a file the head had at `expected` (its plaintext hash); false is a 412. A plain shadow goes first, so an
     * interrupted delete never brings an older version back. */
    async remove(accountId: number, path: string, expected: string): Promise<boolean> {
      const identity = current(accountId), held = cache(accountId, identity), before = held.byPath.get(path);
      if (before?.shadow) {
        if (!(await removeRow(accountId, before.shadow))) return false;
        held.byPath.set(path, unshadowed(before));
      }
      const wire = before?.legacy ? {path, sha256: expected}
        : await withKey(accountId, identity, key => withDriveCiphers(key, {userId: identity.userId, generation: identity.generation}, ciphers => ({path: ciphers.sealPath(path), sha256: ciphers.sealHash(expected)})));
      if (!(await removeRow(accountId, wire))) return false;
      held.byPath.delete(path);
      return true;
    },

    /** LEGACY ROWS: moves up to `limit` plain rows of the head last read to opaque names, on a formatVersion 3 head only. A
     * row that cannot be moved (it does not open, or the Drive is full) is skipped, and tried again after `RETRY_BAD_MS`.
     * A shadowed one is deleted; another is downloaded (decrypted and checked), uploaded under its opaque name if that is
     * still free (a 412 means another Mac did it) and only then deleted, by its hash. Answers how many movable rows remain. */
    async migrate(accountId: number, limit = MIGRATE_BATCH): Promise<number> {
      const identity = current(accountId), held = cache(accountId, identity);
      if (held.format < 3) return 0;
      const plain = [...held.byPath.values()].filter(row => row.legacy || row.shadow), due = (row: Held) => (failed.get(`${accountId} ${row.wire.path}`) ?? -Infinity) + RETRY_BAD_MS <= Date.now();
      let left = 0, done = 0, full = false;
      for (const row of plain) {
        const path = row.entry.path;
        // A row that failed (unreadable, or refused for room) waits hours before it is tried again, and is not counted: what is
        // counted is what the next pass can do now, so a bad row never keeps passes coming.
        if (!due(row) || (full && !row.shadow)) continue;
        if (done >= limit) {
          left++;
          continue;
        }
        done++;
        if (row.shadow) {
          if (await removeRow(accountId, row.shadow)) held.byPath.set(path, unshadowed(row));
          continue;
        }
        // A plain row that does not download, open or check is left as it is (its copy here is the person's) and tried again
        // hours later; the batch goes on with the rest.
        const bytes = await download(accountId, path).catch(() => {
          failed.set(`${accountId} ${row.wire.path}`, Date.now());
          return undefined;
        });
        if (!bytes) continue;
        const written = await put(accountId, identity, path, bytes, undefined).catch(error => {
          // Copy-then-delete needs room for one more file: a full Drive leaves its plain rows (deleting shadows still frees some).
          if ((error as {code?: unknown}).code !== 'DRIVE_QUOTA_EXCEEDED') throw error;
          full = true;
          failed.set(`${accountId} ${row.wire.path}`, Date.now());
          return false as const;
        });
        // A 412 (another Mac's copy, or a change) is confirmed by the next head, where the plain row shows as its shadow.
        if (!written) continue;
        held.byPath.set(path, {...written, shadow: row.wire});
        // The plain row goes only now that its opaque copy is written, and only if it is still what was copied.
        if (await removeRow(accountId, row.wire)) held.byPath.set(path, written);
      }
      return left;
    },
  };
}
export type Drive = ReturnType<typeof createDrive>;
export const DRIVE_FULL = 'Your Aux account’s agent storage is full (1 GB or 100,000 files). Remove some memory or skill files and sync runs again.';
