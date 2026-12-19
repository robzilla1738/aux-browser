import {createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual} from 'node:crypto';

export const SYNC_LABELS = Object.freeze({keyId: 'aux.sync.key-id.v1', possession: 'aux.sync.possession.v1', entity: 'aux.sync.entity.v1', drivePath: 'aux.sync.drive-path.v1', drivePathCtr: 'aux.sync.drive-path-ctr.v1', driveHash: 'aux.sync.drive-hash.v1'});
export const SEALED_ENTITY = /^s1\.[A-Za-z0-9_-]{39,}$/;
export const OPAQUE_PATH = /^p1\.[A-Za-z0-9_-]{23,}$/;
const HEX64 = /^[a-f0-9]{64}$/;

export function subkey(key: Uint8Array, label: string): Buffer {
  if (key.length !== 32) throw new Error('A sync key is 32 bytes.');
  return Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), label, 32));
}
/** Runs `work` with the label's subkey, wiping it after. */
function withSubkey<T>(key: Uint8Array, label: string, work: (sub: Buffer) => T): T {
  const sub = subkey(key, label);
  try {
    return work(sub);
  } finally {
    sub.fill(0);
  }
}
const canonical = (value: unknown) => Buffer.from(JSON.stringify(value));
const base64url = (text: string, prefix: string) => {
  if (!text.startsWith(prefix)) return undefined;
  const bytes = Buffer.from(text.slice(prefix.length), 'base64url');
  return bytes.toString('base64url') === text.slice(prefix.length) ? bytes : undefined;
};

/** The id of the account's key for this user and generation (64 hex). */
export const syncKeyId = (key: Uint8Array, userId: string, generation: number) =>
  withSubkey(key, SYNC_LABELS.keyId, sub => createHmac('sha256', sub).update(canonical([userId, generation])).digest('hex'));

export const possessionProof = (key: Uint8Array, message: Uint8Array) =>
  withSubkey(key, SYNC_LABELS.possession, sub => createHmac('sha256', sub).update(message).digest('base64'));

export type EntityContext = {userId: string; generation: number; kind: 'project' | 'routine'; id: string; bound?: string};
const entityAad = (context: EntityContext) => canonical([SYNC_LABELS.entity, context.userId, context.generation, context.kind, context.id, context.bound ?? null]);

export function sealEntity(key: Uint8Array, context: EntityContext, value: unknown): string {
  return withSubkey(key, SYNC_LABELS.entity, sub => {
    const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', sub, nonce).setAAD(entityAad(context));
    const sealed = Buffer.concat([nonce, cipher.update(canonical(value)), cipher.final(), cipher.getAuthTag()]);
    return `s1.${sealed.toString('base64url')}`;
  });
}
/** The value sealed for exactly this account, generation, kind and id; throws for anything else. */
export function openEntity(key: Uint8Array, context: EntityContext, sealed: unknown): unknown {
  const bytes = typeof sealed === 'string' && SEALED_ENTITY.test(sealed) ? base64url(sealed, 's1.') : undefined;
  if (!bytes || bytes.length < 29) throw new Error('Invalid sealed sync record.');
  return withSubkey(key, SYNC_LABELS.entity, sub => {
    const decipher = createDecipheriv('aes-256-gcm', sub, bytes.subarray(0, 12)).setAAD(entityAad(context)).setAuthTag(bytes.subarray(-16));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8')) as unknown;
  });
}

export type DriveContext = {userId: string; generation: number};
const pathAad = (context: DriveContext) => canonical([SYNC_LABELS.drivePath, context.userId, context.generation]);
const SIV_BYTES = 16;
type PathKeys = {mac: Buffer; ctr: Buffer; aad: Buffer};
const pathKeys = (key: Uint8Array, context: DriveContext): PathKeys => ({mac: subkey(key, SYNC_LABELS.drivePath), ctr: subkey(key, SYNC_LABELS.drivePathCtr), aad: pathAad(context)});
const wipe = (keys: PathKeys) => (keys.mac.fill(0), keys.ctr.fill(0));
const synthetic = (keys: PathKeys, path: Buffer) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(keys.aad.length);
  return createHmac('sha256', keys.mac).update(length).update(keys.aad).update(path).digest().subarray(0, SIV_BYTES);
};
const ctr = (keys: PathKeys, iv: Buffer, bytes: Buffer) => {
  const cipher = createCipheriv('aes-256-ctr', keys.ctr, iv);
  return Buffer.concat([cipher.update(bytes), cipher.final()]);
};
const sealPathWith = (keys: PathKeys, path: string) => {
  const plain = Buffer.from(path, 'utf8'), iv = synthetic(keys, plain);
  return `p1.${Buffer.concat([iv, ctr(keys, iv, plain)]).toString('base64url')}`;
};
const openPathWith = (keys: PathKeys, name: string): string | undefined => {
  const bytes = OPAQUE_PATH.test(name) ? base64url(name, 'p1.') : undefined;
  if (!bytes || bytes.length <= SIV_BYTES) return undefined;
  const iv = bytes.subarray(0, SIV_BYTES), plain = ctr(keys, iv, bytes.subarray(SIV_BYTES));
  return timingSafeEqual(iv, synthetic(keys, plain)) ? plain.toString('utf8') : undefined;
};

/** The path's opaque name on the service: the same path always gives the same name for this account and generation. */
export function sealDrivePath(key: Uint8Array, context: DriveContext, path: string): string {
  const keys = pathKeys(key, context);
  try {
    return sealPathWith(keys, path);
  } finally {
    wipe(keys);
  }
}
/** The real path an opaque name stands for, or undefined when the name is not one this key sealed (a legacy plain path). */
export function openDrivePath(key: Uint8Array, context: DriveContext, name: string): string | undefined {
  const keys = pathKeys(key, context);
  try {
    return openPathWith(keys, name);
  } finally {
    wipe(keys);
  }
}

const blocks = (key: Uint8Array, hex: string, decrypt: boolean) => {
  if (!HEX64.test(hex)) throw new Error('A Drive hash is 64 hex digits.');
  return withSubkey(key, SYNC_LABELS.driveHash, sub => {
    const cipher = (decrypt ? createDecipheriv : createCipheriv)('aes-256-ecb', sub, null).setAutoPadding(false);
    return Buffer.concat([cipher.update(Buffer.from(hex, 'hex')), cipher.final()]).toString('hex');
  });
};
/** The service's token for a file's plaintext SHA-256 (64 hex), and back. */
export const sealDriveHash = (key: Uint8Array, sha256: string) => blocks(key, sha256, false);
export const openDriveHash = (key: Uint8Array, token: string) => blocks(key, token, true);

/** The Drive's name and hash ciphers for one head or write, each subkey derived once (a head can hold 100,000 rows) and
 * wiped when `work` ends. */
export function withDriveCiphers<T>(key: Uint8Array, context: DriveContext, work: (ciphers: {sealPath(path: string): string; openPath(name: string): string | undefined; sealHash(sha256: string): string; openHash(token: string): string}) => T): T {
  const keys = pathKeys(key, context), hashKey = subkey(key, SYNC_LABELS.driveHash);
  const block = (hex: string, decrypt: boolean) => {
    if (!HEX64.test(hex)) throw new Error('A Drive hash is 64 hex digits.');
    const cipher = (decrypt ? createDecipheriv : createCipheriv)('aes-256-ecb', hashKey, null).setAutoPadding(false);
    return Buffer.concat([cipher.update(Buffer.from(hex, 'hex')), cipher.final()]).toString('hex');
  };
  try {
    return work({
      sealPath: path => sealPathWith(keys, path),
      openPath: name => openPathWith(keys, name),
      sealHash: sha256 => block(sha256, false),
      openHash: token => block(token, true),
    });
  } finally {
    wipe(keys);
    hashKey.fill(0);
  }
}

