import {createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID} from 'node:crypto';
import type {AccountRegistry} from '../data/accounts.ts';
import type {InstallationIdentity} from './device-registration.ts';
import {DaemonError} from '../errors.ts';
import type {SecureStore} from '../secure-store.ts';
import {tokenGeneration} from '../sync/drive.ts';
import {possessionProof, syncKeyId} from '../sync/sync-crypto.ts';
import {isTransient, ServiceError} from './service.ts';

export const syncKeyItem = (accountId: number) => `aux.csk_${accountId}`;
/** The device-key subkey, HKDF info and AEAD associated data of the sync key's envelope (5.5). */
export const CSK_INFO = 'aux.dk.csk.v2';
const ENVELOPE_FORMAT = 'aux.dk.v2', REVOKED_FORMAT = 'aux.csk.revoked.v1', MAX_ROW = 16_384, FAILURE_MS = 60_000;
const PUBLISHED = new Set(['stored', 'same', 'conflict', 'unsupported']);

/** What the native host gives this store. Outside Aux there is none, and nothing is kept. */
export interface SyncKeyCustody {
  store: Pick<SecureStore, 'read'>;
  /** Whether `publish` can keep a key here at all (the binding has the accounts lock): without it nothing is claimed. */
  canKeep: boolean;
  /** The 32-byte `csk` subkey of the device key, derived once and held. */
  cskKey(): Uint8Array;
  /** `csk-publish-absent-or-same`: `stored`, `same`, `conflict` or `unsupported` (any other reply, or a throw). */
  publish(input: {accountId: number; owner: string; generation: number; keyB64: string}): string;
  /** `identity`'s signature of `bytes` (`identity-sign`; device-registration.ts), as its scheme makes it: DER-encoded P-256
   * over SHA-256 (`p256_v1`) or ML-DSA-65 over the bytes themselves (`pq_v1`). The service verifies either
   * (sync-recovery-crypto.ts) against the key the account's session is bound to. */
  sign(bytes: Uint8Array, identity: InstallationIdentity): Buffer;
  /** `csk-revoke-deleted-owner`: the reply's `status` ("revoked" when done). */
  revokeDeletedOwner(accountId: number, owner: string): string;
}

/** The custody the native host gives: its secure store, the `csk` subkey (`install-init` then `dk-unwrap`, until held), the
 * atomic publication when the binding has `withAccountRegistryLock` (5.5: without it, `unsupported` and no fallback), the
 * installation key's signature and the deleted-owner revocation. */
export function nativeCustody(run: (command: string, input?: object) => Record<string, unknown>, store: Pick<SecureStore, 'read'>, {atomic}: {atomic: boolean}): SyncKeyCustody {
  let held: Buffer | undefined;
  return {
    store,
    canKeep: atomic,
    cskKey() {
      if (held) return held;
      run('install-init');
      const {dk} = run('dk-unwrap'), deviceKey = typeof dk === 'string' ? Buffer.from(dk, 'base64') : undefined;
      if (deviceKey?.length !== 32) throw new Error('The device key is not 32 bytes');
      try {
        return held = Buffer.from(hkdfSync('sha256', deviceKey, Buffer.alloc(0), CSK_INFO, 32));
      } finally {
        deviceKey.fill(0);
      }
    },
    publish(input) {
      if (!atomic) return 'unsupported';
      try {
        const {status} = run('csk-publish-absent-or-same', input);
        return typeof status === 'string' && PUBLISHED.has(status) ? status : 'unsupported';
      } catch {
        return 'unsupported';
      }
    },
    sign(bytes, identity) {
      const {signature} = run('identity-sign', {identity, challenge: Buffer.from(bytes).toString('base64')});
      if (typeof signature !== 'string') throw new Error('The installation key gave no signature');
      return Buffer.from(signature, 'base64');
    },
    revokeDeletedOwner(accountId, owner) {
      return String(run('csk-revoke-deleted-owner', {accountId, owner}).status);
    },
  };
}

// ---- The row (5.4) and its envelope (5.5).

type SyncKeyEnvelope = {format: string; purpose: string; nonce: string; ciphertext: string};
/** The local key's state, judged from the row without decrypting, with the row's generation and its envelope. */
export type LocalKey = {status: 'missing' | 'mismatched' | 'usable_ownerless' | 'usable_owned'; generation: number | null; envelope?: unknown; key?: Buffer; revoked?: true};
const isAccount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const sameKeys = (value: object, names: string[]) => {
  const keys = Object.keys(value).sort();
  return keys.length === names.length && names.slice().sort().every((name, at) => keys[at] === name);
};
function record(value: Record<string, unknown>) {
  const names = ['schemaVersion', 'accountId', 'boundUserId', 'encryptedBlob', ...'syncGeneration' in value ? ['syncGeneration'] : []];
  if (!sameKeys(value, names) || value.schemaVersion !== 1 || !isAccount(value.accountId)) return undefined;
  if (value.boundUserId !== null && (typeof value.boundUserId !== 'string' || !value.boundUserId)) return undefined;
  if (!value.encryptedBlob || typeof value.encryptedBlob !== 'object') return undefined;
  if ('syncGeneration' in value && value.syncGeneration !== null && !isAccount(value.syncGeneration)) return undefined;
  return value as {accountId: number; boundUserId: string | null; encryptedBlob: unknown; syncGeneration?: number | null};
}
export function judge(text: string | undefined, accountId: number, userId: string): LocalKey {
  if (text === undefined || text === null) return {status: 'missing', generation: null};
  let value: unknown;
  try {
    value = text.length <= MAX_ROW ? JSON.parse(text) : undefined;
  } catch {
    value = undefined;
  }
  // Anything that doesn't parse as either shape is ownerless, not an error.
  if (!value || typeof value !== 'object') return {status: 'usable_ownerless', generation: null};
  const row = value as Record<string, unknown>;
  if (row.format === REVOKED_FORMAT) return {status: 'mismatched', generation: null, revoked: true};
  if (row.format === ENVELOPE_FORMAT) return {status: 'usable_ownerless', generation: null, envelope: row};
  const found = record(row);
  if (!found) return {status: 'usable_ownerless', generation: null};
  const generation = found.syncGeneration ?? null, envelope = found.encryptedBlob;
  if (found.accountId !== accountId || (found.boundUserId !== null && found.boundUserId !== userId)) return {status: 'mismatched', generation, envelope};
  return {status: found.boundUserId === null ? 'usable_ownerless' : 'usable_owned', generation, envelope};
}
const canonicalB64 = (text: unknown) => {
  if (typeof text !== 'string') return undefined;
  const bytes = Buffer.from(text, 'base64');
  return bytes.toString('base64') === text ? bytes : undefined;
};
const invalid = () => new Error('Invalid Aux CSK material');
export function openEnvelope(cskKey: Uint8Array, envelope: unknown): Buffer {
  const blob = envelope as SyncKeyEnvelope;
  if (!blob || typeof blob !== 'object' || !sameKeys(blob, ['format', 'purpose', 'nonce', 'ciphertext']) || blob.format !== ENVELOPE_FORMAT || blob.purpose !== 'csk') throw invalid();
  const nonce = canonicalB64(blob.nonce), sealed = canonicalB64(blob.ciphertext);
  if (nonce?.length !== 12 || !sealed || sealed.length < 16) throw invalid();
  let key: Buffer;
  try {
    const decipher = createDecipheriv('chacha20-poly1305', cskKey, nonce, {authTagLength: 16}).setAAD(Buffer.from(CSK_INFO, 'ascii')).setAuthTag(sealed.subarray(-16));
    key = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
  } catch {
    throw invalid();
  }
  if (key.length !== 32) throw (key.fill(0), invalid());
  return key;
}
export function sealEnvelope(cskKey: Uint8Array, key: Uint8Array): SyncKeyEnvelope {
  const nonce = randomBytes(12), cipher = createCipheriv('chacha20-poly1305', cskKey, nonce, {authTagLength: 16}).setAAD(Buffer.from(CSK_INFO, 'ascii'));
  return {format: ENVELOPE_FORMAT, purpose: 'csk', nonce: nonce.toString('base64'), ciphertext: Buffer.concat([cipher.update(key), cipher.final(), cipher.getAuthTag()]).toString('base64')};
}

// ---- Recovery (5.3): the envelope, sealed and opened here only; the service stores it by revision (sync-recovery-crypto.ts).

const RECOVERY_FORMAT = 'aux.sync-recovery.v2';
const canonical = (value: unknown) => Buffer.from(JSON.stringify(value));
export type Envelope = {format: string; alg: string; kdf: string; userId: string; generation: number; recoveryId: string; revision: number; saltB64: string; nonceB64: string; ciphertextB64: string};
const envelopeBinding = (envelope: Envelope) => canonical([RECOVERY_FORMAT, envelope.userId, envelope.generation, envelope.recoveryId, envelope.revision]);
const recoveryKey = (secret: Uint8Array, salt: Uint8Array) => Buffer.from(hkdfSync('sha256', secret, salt, 'aux.sync-recovery.csk.v2', 32));

export function sealRecovery(key: Uint8Array, secret: Uint8Array, owner: {userId: string; generation: number; revision: number}): Envelope {
  const salt = randomBytes(32), nonce = randomBytes(12), wrapping = recoveryKey(secret, salt);
  const envelope: Envelope = {format: RECOVERY_FORMAT, alg: 'chacha20-poly1305', kdf: 'hkdf-sha256', ...owner, recoveryId: randomUUID(), saltB64: salt.toString('base64'), nonceB64: nonce.toString('base64'), ciphertextB64: ''};
  try {
    const cipher = createCipheriv('chacha20-poly1305', wrapping, nonce, {authTagLength: 16}).setAAD(envelopeBinding(envelope));
    envelope.ciphertextB64 = Buffer.concat([cipher.update(key), cipher.final(), cipher.getAuthTag()]).toString('base64');
    return envelope;
  } finally {
    wrapping.fill(0);
  }
}
export function openRecovery(envelope: Envelope, secret: Uint8Array, owner: {userId: string; generation: number}): Buffer {
  if (envelope?.format !== RECOVERY_FORMAT || envelope.alg !== 'chacha20-poly1305' || envelope.kdf !== 'hkdf-sha256' || envelope.userId !== owner.userId || envelope.generation !== owner.generation)
    throw new DaemonError('CONFLICT', 'This recovery key belongs to another account or an older sync generation.', {appCode: 'RECOVERY_STATE_CHANGED'});
  const wrapping = recoveryKey(secret, Buffer.from(envelope.saltB64, 'base64')), bytes = Buffer.from(envelope.ciphertextB64, 'base64');
  try {
    const decipher = createDecipheriv('chacha20-poly1305', wrapping, Buffer.from(envelope.nonceB64, 'base64'), {authTagLength: 16}).setAAD(envelopeBinding(envelope)).setAuthTag(bytes.subarray(-16));
    const key = Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]);
    if (key.length !== 32) throw new Error('not a sync key');
    return key;
  } catch {
    throw new DaemonError('BAD_REQUEST', 'That recovery key does not open this account\'s browser data.', {appCode: 'RECOVERY_KEY_INVALID'});
  } finally {
    wrapping.fill(0);
  }
}
type Action = {operation: 'material'; generation: number} | {operation: 'enroll'; generation: number; expectedRevision: number; envelope: Envelope; keyId: string}
  | {operation: 'retire'; generation: number; keyId: string};
const sha256Hex = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');

// ---- The store.

export interface SyncKeysOptions {
  registry: AccountRegistry;
  /** An authenticated call to the service for the account (the cloud account's). */
  request<T>(accountId: number, method: string, path: string, body?: unknown): Promise<T>;
  custody?: SyncKeyCustody | undefined;
  /** The installation identity the account's session is bound to (cloud-account.ts `identity`), which signs its recovery
   * requests; undefined while this Mac cannot use it. Without this option, the primary. */
  identity?: (accountId: number) => InstallationIdentity | undefined;
  /** The key id this Mac is claiming, kept durably from before the claim until the key is kept: the one claim this Mac may
   * later free (`replaces`), as it provably never kept that key. Without it no claim is ever freed. */
  pendingClaims?: {get(accountId: number): PendingClaim | undefined; set(accountId: number, claim: PendingClaim | undefined): void};
  now?: () => number;
  logger?: {warn(message: string, fields?: object): void};
}
type Owner = {userId: string; generation: number; incarnationId: string | undefined; token: string};
export type PendingClaim = {userId: string; generation: number; keyId: string};
type KeyStatus = {state: string; syncGeneration: number; revision: number; keyId?: string | null; recoveryConfigured: boolean; recoveryRevision: number; [field: string]: unknown};
/** The service's answer to a claim: the id registered for the generation (null: none, or one from before ids), whether it is
 * the one sent, and whether this installation registered it. */
type Claim = {syncGeneration: number; keyId: string | null; claimed: boolean; claimedHere: boolean};
const written = (status: string) => status === 'stored' || status === 'same';
const KEY_CACHE_MS = 5 * 60_000;
const matchingOwner = (left: Owner | undefined, right: Owner) => !!left && left.userId === right.userId &&
  left.generation === right.generation && left.incarnationId === right.incarnationId;

export function createSyncKeys({registry, request, custody, identity = () => 'primary', pendingClaims, now = Date.now, logger}: SyncKeysOptions) {
  const deviceRequired = new Map<number, string>(), failures = new Map<number, {token: string; error: unknown; at: number; final: boolean}>();
  /** What is remembered for the account's current token, the rest dropped. */
  const remembered = (accountId: number, token: string) => {
    if (deviceRequired.get(accountId) !== token) deviceRequired.delete(accountId);
    if (failures.get(accountId)?.token !== token) failures.delete(accountId);
    return {deviceRequired: deviceRequired.has(accountId), failed: failures.get(accountId)};
  };
  const cached = new Map<number, {owner: Owner; bytes: Buffer; expiresAt: number; expiry: NodeJS.Timeout}>();
  const resolving = new Map<number, {owner: Owner; work: Promise<Buffer | undefined>}>();
  const unstamped = new Map<number, {userId: string; generation: number}>();
  let stopped = false;
  /** Kept keys already checked against the registered id: `<userId> <generation> <keyId>`. */
  const verified = new Set<string>();
  /** A prepared enrolment per account: the signed request and a hash of the words, so a lost reply is retried exactly. */
  const prepared = new Map<number, {wordsHash: string; userId: string; generation: number; expiresAt: number; body: object}>();

  /** The signed-in user and the token's sync generation, or none. */
  function owner(accountId: number): Owner | undefined {
    const account = registry.getAccount(accountId), token = registry.getSession(accountId)?.accessToken;
    if (account?.mode !== 'cloud' || account.authStatus === 'paused' || !account.userId || !token) return undefined;
    const generation = tokenGeneration(token);
    return generation === undefined ? undefined : {userId: account.userId, generation, incarnationId: account.incarnationId, token};
  }
  const same = (accountId: number, before: Owner) => !stopped && matchingOwner(owner(accountId), before);
  const revokedOwner = (accountId: number) => {
    const value = registry.getLocalBootstrap(accountId)?.revokedSyncKeyOwner;
    return typeof value === 'string' ? value : undefined;
  };
  const changed = () => new DaemonError('CONFLICT', 'The account or its sync generation changed. Try again.', {appCode: 'RECOVERY_STATE_CHANGED'});
  const noStore = () => new Error('This Mac has no key store, so a sync key cannot be kept here.');

  function readLocal(accountId: number, userId: string, generation: number): LocalKey {
    if (!custody || revokedOwner(accountId) === userId) return {status: 'missing', generation: null};
    const local = judge(custody.store.read(syncKeyItem(accountId)), accountId, userId);
    if ((local.status !== 'usable_owned' && local.status !== 'usable_ownerless') || local.envelope === undefined || (local.generation ?? 0) !== generation) return local;
    try {
      return {...local, key: openEnvelope(custody.cskKey(), local.envelope)};
    } catch (error) {
      logger?.warn(local.status === 'usable_ownerless' ? 'Legacy Sync key blob is unreadable' : 'The kept Sync key is unreadable', {accountId, error: (error as Error).message});
      return local;
    }
  }
  /** `csk-publish-absent-or-same` for this user and generation; only `stored` and `same` count as written. */
  function publish(accountId: number, who: {userId: string; generation: number}, key: Uint8Array) {
    if (!custody) throw noStore();
    return custody.publish({accountId, owner: who.userId, generation: who.generation, keyB64: Buffer.from(key).toString('base64')});
  }
  function keep(accountId: number, who: {userId: string; generation: number}, key: Uint8Array) {
    const status = publish(accountId, who, key);
    if (!written(status)) throw new Error(`Atomic Sync key publication ${status}`);
  }
  function stamp(accountId: number, who: {userId: string; generation: number}, key: Uint8Array) {
    const seen = unstamped.get(accountId);
    if (seen?.userId === who.userId && seen.generation === who.generation) return false;
    const status = publish(accountId, who, key);
    if (status === 'conflict') unstamped.set(accountId, {userId: who.userId, generation: who.generation});
    if (!written(status)) logger?.warn('Keeping legacy Sync key blob unstamped', {accountId, status});
    return written(status);
  }

  const claim = (accountId: number, generation: number, keyId: string, replaces?: string) =>
    request<Claim>(accountId, 'POST', '/sync/key/claim', {generation, keyId, ...replaces ? {replaces} : {}});
  /** The service's record of the account's key: `custodyMode` "escrow" for an account from before that no Mac of this
   * build has taken over yet, "device_only" otherwise. A service from before key ids (any other `custodyMode`) cannot tell
   * a Mac which key is the account's: that is said as such, never as "this Mac needs the words" (LEGACY: only between the
   * Mac release and the service deploy, docs/sync-e2e-rollout.md). */
  const keyStatus = async (accountId: number) => {
    const status = await request<KeyStatus>(accountId, 'GET', '/sync/key/status');
    if (status.custodyMode !== 'device_only' && status.custodyMode !== 'escrow') throw new DaemonError('CONFLICT', 'Aux’s sync service is being updated. Sync resumes once it is.', {appCode: 'SYNC_SERVICE_UPDATING'});
    return status;
  };
  /** The check-in of a kept key: whether its id is the one registered for the generation. The Mac sends its own key's id and
   * learns only yes or no (the registered id is never shown while the service still holds the key). It changes nothing. */
  type CheckIn = {syncGeneration: number; confirmed: boolean; custodyMode?: string; recoveryConfigured?: boolean};
  const confirm = (accountId: number, generation: number, keyId: string) =>
    request<CheckIn>(accountId, 'POST', '/sync/key/confirm', {generation, keyId});
  /** The last check-in per account, for what the sync path does next (`retireEscrow`). */
  const checkIns = new Map<number, CheckIn>();
  /** Whether a kept key is the account's (its check-in confirmed). Asked once per process for each user, generation and id.
   * `unverified`: the service cannot check it now (an escrowed row the backfill has not reached, without the wrapping key):
   * the key is used as on 717, and checked again next time; escrow machinery never stops a Mac that keeps its key. */
  async function isAccountKey(accountId: number, who: {userId: string; generation: number}, key: Uint8Array): Promise<boolean | 'unverified'> {
    const id = syncKeyId(key, who.userId, who.generation), seen = `${who.userId} ${who.generation} ${id}`;
    if (verified.has(seen)) return true;
    let answer: CheckIn;
    try {
      answer = await confirm(accountId, who.generation, id);
    } catch (error) {
      if (error instanceof ServiceError && error.code === 'SYNC_KEY_ESCROW_UNAVAILABLE') {
        logger?.warn('The kept Sync key could not be checked now; using it', {accountId});
        return 'unverified';
      }
      // A service from before has no check-in route (LEGACY, as `keyStatus`).
      throw error instanceof ServiceError && error.status === 404 ? new DaemonError('CONFLICT', 'Aux’s sync service is being updated. Sync resumes once it is.', {appCode: 'SYNC_SERVICE_UPDATING'}) : error;
    }
    if (answer.syncGeneration !== who.generation || !answer.confirmed) return false;
    checkIns.set(accountId, answer);
    verified.add(seen);
    return true;
  }
  /** Ends an account's escrow where its words now hold the key (an envelope enrolled at 717 or since): the sync path's
   * `retire`, with this Mac's proof that it holds the key. Once per process per account; a refusal waits for the next. */
  const retireTried = new Set<string>();
  async function retireEscrow(accountId: number, who: Owner, key: Uint8Array) {
    const answer = checkIns.get(accountId), seen = `${who.userId} ${who.generation}`;
    if (answer?.custodyMode !== 'escrow' || !answer.recoveryConfigured || retireTried.has(seen)) return;
    retireTried.add(seen);
    try {
      const {body} = await signed(accountId, who, {operation: 'retire', generation: who.generation, keyId: syncKeyId(key, who.userId, who.generation)}, key);
      const reply = await submit<{escrowRetired?: boolean}>(accountId, body);
      if (reply?.escrowRetired) checkIns.set(accountId, {...answer, custodyMode: 'device_only'});
    } catch (error) {
      logger?.warn('The sync key escrow was not retired yet', {accountId, error: (error as Error).message});
    }
  }
  /** LEGACY (with the service's escrow, sync-key-escrow.ts): an account from before that no Mac of this build has taken over
   * still has its key on the service, as on 717. A Mac without a key, whose store can keep one, takes it once, keeps it and
   * then checks it in. Neither changes the service's copy: it goes only when the words hold the key (an enrolment or
   * `retireEscrow`). Stopped between fetching and checking in, the next attempt takes it again (the store answers `same`). */
  async function handoff(accountId: number, who: Owner): Promise<Buffer | undefined> {
    if (!custody?.canKeep) throw new Error('This Mac\'s key store cannot keep a sync key, so none is taken here.');
    let answer: {syncGeneration?: unknown; keyId?: unknown; keyB64?: unknown};
    try {
      answer = await request(accountId, 'POST', '/sync/key/legacy-handoff', {});
    } catch (error) {
      if (!(error instanceof ServiceError) || error.code !== 'SYNC_KEY_DEVICE_REQUIRED') throw error;
      deviceRequired.set(accountId, who.token);
      return undefined;
    }
    const key = Buffer.from(typeof answer.keyB64 === 'string' ? answer.keyB64 : '', 'base64');
    try {
      if (!same(accountId, who) || answer.syncGeneration !== who.generation) return void key.fill(0);
      if (key.length !== 32 || syncKeyId(key, who.userId, who.generation) !== answer.keyId) throw new Error('The service handed over an invalid sync key.');
      const status = publish(accountId, who, key);
      if (!written(status)) {
        if (status !== 'conflict') throw new Error(`Atomic Sync key publication ${status}`);
        deviceRequired.set(accountId, who.token);
        return void key.fill(0);
      }
      if ((await isAccountKey(accountId, who, key)) === false) throw new Error('The handed-over sync key was not confirmed.');
      return key;
    } catch (error) {
      key.fill(0);
      throw error;
    }
  }
  /** The account's first key, made here: registered first, then kept, so a Mac that loses the first claim keeps nothing.
   * Any key already registered for the generation wins, and this Mac needs the words. The id being claimed is recorded here
   * before the claim and cleared once the key is kept, so a claim this Mac made and provably never kept (it stopped in
   * between) is the only one it frees. */
  async function provision(accountId: number, who: Owner): Promise<Buffer | undefined> {
    if (!custody?.canKeep) throw new Error('This Mac\'s key store cannot keep a sync key, so none is made here.');
    const earlier = pendingClaims?.get(accountId), key = randomBytes(32), id = syncKeyId(key, who.userId, who.generation);
    try {
      pendingClaims?.set(accountId, {userId: who.userId, generation: who.generation, keyId: id});
      let answer = await claim(accountId, who.generation, id);
      const unkept = earlier?.userId === who.userId && earlier.generation === who.generation && earlier.keyId === answer.keyId;
      if (!answer.claimed && answer.claimedHere && unkept && same(accountId, who)) answer = await claim(accountId, who.generation, id, answer.keyId!);
      if (!same(accountId, who) || answer.syncGeneration !== who.generation) return void key.fill(0);
      if (!answer.claimed) {
        pendingClaims?.set(accountId, undefined);
        deviceRequired.set(accountId, who.token);
        return void key.fill(0);
      }
      keep(accountId, who, key);
      pendingClaims?.set(accountId, undefined);
      verified.add(`${who.userId} ${who.generation} ${id}`);
      return key;
    } catch (error) {
      key.fill(0);
      throw error;
    }
  }

  async function loadKey(accountId: number, who: Owner): Promise<Buffer | undefined> {
    const local = readLocal(accountId, who.userId, who.generation);
    const memory = remembered(accountId, who.token);
    if (memory.deviceRequired) return local.key?.fill(0), undefined;
    if (memory.failed && (memory.failed.final || now() - memory.failed.at < FAILURE_MS)) throw (local.key?.fill(0), memory.failed.error);
    try {
      if (local.key) {
        // A kept key that is not the account's registered one never seals or opens anything: this Mac needs the words.
        if (!(await isAccountKey(accountId, who, local.key)) || !same(accountId, who)) {
          if (same(accountId, who)) deviceRequired.set(accountId, who.token);
          return local.key.fill(0), undefined;
        }
        if (local.status === 'usable_ownerless') stamp(accountId, who, local.key);
        // A claim recorded before this key was kept is done with.
        if (pendingClaims?.get(accountId)) pendingClaims.set(accountId, undefined);
        await retireEscrow(accountId, who, local.key);
        return local.key;
      }
      if (!custody) throw noStore();
      // No key here for this generation. A row the native would not replace (another account's, generation's, or unreadable),
      // or this user being the slot's deleted owner, means this Mac cannot keep one either: only an empty slot or a deleted
      // owner's tombstone can take the first key.
      if (revokedOwner(accountId) === who.userId || (local.status !== 'missing' && !local.revoked)) {
        deviceRequired.set(accountId, who.token);
        return undefined;
      }
      // An account from before still in escrow: taken over here, as on 717. One with no key at all, or one this Mac claimed
      // and recorded but never kept: made here. Otherwise the account's key is on its Macs only, and this one needs the words.
      if (!custody.canKeep) throw new Error('This Mac\'s key store cannot keep a sync key, so none is made or taken here.');
      const status = await keyStatus(accountId), recorded = pendingClaims?.get(accountId);
      if (!same(accountId, who)) return undefined;
      if (status.syncGeneration !== who.generation) {
        logger?.warn('Withholding a Sync key for a stale generation', {accountId});
        return undefined;
      }
      if (status.state === 'ready' && status.custodyMode === 'escrow') return await handoff(accountId, who);
      const unkept = status.state === 'ready' && !!status.keyId && recorded?.userId === who.userId && recorded.generation === who.generation && recorded.keyId === status.keyId;
      if (status.state === 'provisioning' || unkept) return await provision(accountId, who);
      deviceRequired.set(accountId, who.token);
      return undefined;
    } catch (error) {
      local.key?.fill(0);
      if (error instanceof ServiceError && error.code === 'SYNC_GENERATION_MISMATCH') {
        logger?.warn('Withholding a Sync key for a stale generation', {accountId});
        return undefined;
      }
      failures.set(accountId, {token: who.token, error, at: now(), final: !isTransient(error)});
      throw error;
    }
  }

  function evict(accountId: number) {
    const entry = cached.get(accountId);
    if (!entry) return;
    clearTimeout(entry.expiry);
    entry.bytes.fill(0);
    cached.delete(accountId);
  }

  /** Callers get their own copy to wipe. Concurrent operations share the stored or newly published key. */
  async function key(accountId: number): Promise<Buffer | undefined> {
    const who = owner(accountId), saved = cached.get(accountId);
    const canReuse = who && revokedOwner(accountId) !== who.userId;
    if (saved && (!canReuse || !matchingOwner(who, saved.owner) || saved.expiresAt <= now())) evict(accountId);
    if (!who || stopped) return undefined;
    const held = cached.get(accountId);
    if (held) return Buffer.from(held.bytes);
    let flight = resolving.get(accountId);
    if (!flight || !matchingOwner(who, flight.owner)) {
      const work = loadKey(accountId, who).then(bytes => {
        if (!bytes || !same(accountId, who)) { bytes?.fill(0); return undefined; }
        if (revokedOwner(accountId) !== who.userId) {
          evict(accountId);
          const expiry = setTimeout(() => evict(accountId), KEY_CACHE_MS).unref();
          cached.set(accountId, {owner: who, bytes, expiresAt: now() + KEY_CACHE_MS, expiry});
        }
        return bytes;
      }).finally(() => { if (resolving.get(accountId)?.work === work) resolving.delete(accountId); });
      flight = {owner: who, work};
      resolving.set(accountId, flight);
    }
    const bytes = await flight.work;
    return bytes && same(accountId, who) ? Buffer.from(bytes) : undefined;
  }

  /** A signed challenge for `action`: the submit body, signed by this Mac's installation key, and its expiry. */
  async function signed(accountId: number, who: Owner, action: Action, syncKey?: Uint8Array) {
    const signer = identity(accountId);
    if (!custody || !signer) throw new Error('This Mac\'s installation key is not available to sign a recovery request.');
    const {challenge, messageB64} = await request<{challenge: {id: string; expiresAt: string}; messageB64: string}>(accountId, 'POST', '/sync/recovery/v2/challenge', action);
    if (!same(accountId, who)) throw changed();
    const message = Buffer.from(messageB64, 'base64');
    // With the key: the proof the service checks against the escrowed key before it ends an escrow (sync-key-escrow.ts).
    return {body: {challengeId: challenge.id, signatureB64: custody.sign(message, signer).toString('base64'), action, ...syncKey ? {possessionB64: possessionProof(syncKey, message)} : {}}, expiresAt: Date.parse(challenge.expiresAt)};
  }
  const submit = <T>(accountId: number, body: object) => request<T>(accountId, 'POST', '/sync/recovery/v2/submit', body);
  const entropyOf = (entropyB64: string | undefined) => {
    const secret = Buffer.from(entropyB64 ?? '', 'base64');
    if (secret.length !== 16 || secret.toString('base64') !== entropyB64) throw new DaemonError('BAD_REQUEST', 'A recovery key is 12 words (16 bytes).');
    return secret;
  };
  const signedIn = (accountId: number) => {
    const who = owner(accountId);
    if (!who) throw new DaemonError('UNAUTHORIZED', 'Sign in to continue.', {appCode: 'ACCESS_TOKEN_INVALID'});
    return who;
  };
  /** The stored envelope and its revision; none configured is revision 0 (5.3, "Enrolling"). */
  async function material(accountId: number, who: Owner) {
    try {
      return await submit<{recoveryBackup: Envelope; keyId: string | null; recoveryId: string; recoveryRevision: number}>(accountId, (await signed(accountId, who, {operation: 'material', generation: who.generation})).body);
    } catch (error) {
      if (error instanceof ServiceError && error.code === 'RECOVERY_NOT_CONFIGURED') return undefined;
      throw error;
    }
  }

  return {
    key,
    reconcile(accountIds: number[]) {
      for (const id of accountIds) {
        const saved = cached.get(id);
        if (saved && (!same(id, saved.owner) || revokedOwner(id) === saved.owner.userId)) evict(id);
        // The owner changed or signed out: what was met for its token goes with it.
        const token = owner(id)?.token;
        if (token === undefined) [deviceRequired, failures].forEach(memory => memory.delete(id));
        else remembered(id, token);
      }
    },
    stop() {
      stopped = true;
      for (const id of cached.keys()) evict(id);
      resolving.clear();
      unstamped.clear();
      verified.clear();
      deviceRequired.clear();
      failures.clear();
    },

    async passphrase(accountId: number): Promise<string | undefined> {
      const who = owner(accountId), bytes = await key(accountId);
      try {
        return bytes && who && same(accountId, who) ? bytes.toString('base64') : undefined;
      } finally {
        bytes?.fill(0);
      }
    },

    /** `auth.syncKeyStatus` (5.4): the service's record of the account's key, this Mac's row judged (an ownerless key of the
     * generation stamped), and from both the state Settings shows: `ready` when this Mac keeps the account's registered key
     * (it may save the recovery words: `canEnroll`), `device_required` when it does not (it joins with the words), and
     * `provisioning` while the account has no key yet (one is made here when this Mac can keep it). */
    async status(accountId: number) {
      const account = registry.getAccount(accountId);
      if (account?.mode !== 'cloud' || account.authStatus === 'paused') throw new DaemonError('UNAUTHORIZED', 'Sign in to continue.', {appCode: 'ACCESS_TOKEN_INVALID'});
      let service = await keyStatus(accountId);
      const userId = account.userId;
      // As today's: without the native host this Mac's key cannot be read, and the call fails there (procedure-runs.json).
      if (!custody) throw new Error('This Mac\'s device key is not available, so its sync key cannot be read.');
      const judged = () => userId && revokedOwner(accountId) !== userId ? judge(custody.store.read(syncKeyItem(accountId)), accountId, userId) : {status: 'missing' as const, generation: null};
      const who = {userId: userId ?? '', generation: service.syncGeneration};
      // Read only, as at 717: this judges this Mac's row and asks the service, and never claims, takes over or retires a key
      // (that is the sync path's, `key`), so Settings changes nothing while sync is off.
      let local = judged(), holds = false;
      if (userId && (local.status === 'usable_owned' || local.status === 'usable_ownerless') && (local.generation ?? 0) === service.syncGeneration) {
        const opened = readLocal(accountId, userId, service.syncGeneration);
        if (opened.key) {
          try {
            if (local.status === 'usable_ownerless' && stamp(accountId, who, opened.key)) local = judged();
            holds = service.state === 'ready' && (await isAccountKey(accountId, who, opened.key)) !== false;
          } finally {
            opened.key.fill(0);
          }
        }
      }
      // A deleted owner's tombstone is a slot that takes the account's key at its first sync: shown as no key yet.
      const localKeyStatus = local.revoked ? 'missing' : local.status, slotFree = localKeyStatus === 'missing';
      // `provisioning` only while the account has no key and no envelope and this Mac's slot can take one; an envelope with no
      // key registered (`device_required` from the service) means the words hold the account's key. An account in escrow
      // whose key this Mac does not keep is `device_required` with `custodyMode` "escrow": its next sync takes the key over.
      const state = holds ? 'ready' : service.state === 'provisioning' && slotFree ? 'provisioning' : 'device_required';
      if (state === 'device_required' && !(slotFree && service.custodyMode === 'escrow')) logger?.warn('Sync key recovery cannot be enabled on this device', {accountId, localKeyStatus});
      return {...service, state, canEnroll: holds, localKeyStatus, localKeyGeneration: local.generation};
    },

    /** `auth.enrollSyncKeyRecovery` (5.3): seals this account's key under the user's confirmed 12 words, opens the envelope
     * again here before trusting it, and stores it on the service one revision above the current one, for the registered
     * key's id. The service never sees the key or the words. */
    async enroll(accountId: number, entropyB64: string | undefined, expected: {userId?: string | undefined; generation?: number | undefined}) {
      if (!entropyB64) throw new DaemonError('CONFLICT', 'Save and verify your 12-word Aux browser recovery key before enabling recovery.', {appCode: 'SYNC_RECOVERY_CONFIRMATION_REQUIRED'});
      const secret = entropyOf(entropyB64), who = signedIn(accountId);
      if ((expected.userId !== undefined && expected.userId !== who.userId) || (expected.generation !== undefined && expected.generation !== who.generation)) throw changed();
      const wordsHash = sha256Hex(secret), retry = prepared.get(accountId);
      try {
        // A lost reply: the same words, account and generation, and the challenge still good, send the same request again.
        if (retry && retry.wordsHash === wordsHash && retry.userId === who.userId && retry.generation === who.generation && retry.expiresAt > now()) {
          const reply = await submit(accountId, retry.body);
          prepared.delete(accountId);
          return reply;
        }
        prepared.delete(accountId);
        const current = await material(accountId, who);
        if (!same(accountId, who)) throw changed();
        const syncKey = await key(accountId);
        if (!syncKey) throw new DaemonError('CONFLICT', 'This device needs its current Sync key before a recovery key can be saved.', {appCode: 'SYNC_KEY_DEVICE_REQUIRED'});
        try {
          if (!same(accountId, who)) throw changed();
          const revision = current?.recoveryRevision ?? 0, envelope = sealRecovery(syncKey, secret, {userId: who.userId, generation: who.generation, revision: revision + 1});
          const reopened = openRecovery(envelope, secret, who);
          try {
            if (!reopened.equals(syncKey)) throw new Error('The recovery envelope did not open to this account\'s key.');
          } finally {
            reopened.fill(0);
          }
          const {body, expiresAt} = await signed(accountId, who, {operation: 'enroll', generation: who.generation, expectedRevision: revision, envelope, keyId: syncKeyId(syncKey, who.userId, who.generation)}, syncKey);
          prepared.set(accountId, {wordsHash, userId: who.userId, generation: who.generation, expiresAt, body});
          const reply = await submit(accountId, body);
          prepared.delete(accountId);
          return reply;
        } finally {
          syncKey.fill(0);
        }
      } catch (error) {
        // A refusal is final for this attempt; only a reply that never came keeps the prepared request.
        if (error instanceof ServiceError && !isTransient(error)) prepared.delete(accountId);
        throw error;
      } finally {
        secret.fill(0);
      }
    },

    /** `auth.recoverSyncKey` (5.3): opens the stored envelope here with the user's 12 words, checks that it holds the key the
     * account registered, and keeps it on this Mac (absent or the same: never replacing a different one). Nothing about the
     * key is sent: the service only ever served the envelope. */
    async recover(accountId: number, entropyB64: string) {
      const secret = entropyOf(entropyB64), who = signedIn(accountId);
      try {
        const current = await material(accountId, who);
        if (!current) throw new DaemonError('CONFLICT', 'Browser data recovery is not set up for this account.', {appCode: 'RECOVERY_NOT_CONFIGURED'});
        if (!same(accountId, who)) throw changed();
        const recovered = openRecovery(current.recoveryBackup, secret, who);
        try {
          const id = syncKeyId(recovered, who.userId, who.generation);
          const notTheKey = () => new DaemonError('CONFLICT', 'This recovery key opens an older Sync key, not the one this account uses now.', {appCode: 'RECOVERY_KEY_INVALID'});
          if (current.keyId && current.keyId !== id) throw notTheKey();
          // The key must be the one the account registered (its check-in confirmed, which also migrates an account still in
          // escrow). With no key registered but this envelope, it is claimed now: the service takes no claim but the key that
          // envelope was sealed for.
          const status = await keyStatus(accountId);
          // Checked first (a check-in changes nothing), then kept, then any escrow ended: the words just opened its envelope.
          if (status.state === 'ready' ? (await isAccountKey(accountId, who, recovered)) !== true : !(await claim(accountId, who.generation, id)).claimed) throw notTheKey();
          verified.add(`${who.userId} ${who.generation} ${id}`);
          if (!same(accountId, who)) throw changed();
          const published = publish(accountId, who, recovered);
          if (published === 'conflict') throw new DaemonError('CONFLICT', 'This Mac already holds a different sync key for this account.', {appCode: 'RECOVERY_KEY_CONFLICT'});
          if (!written(published)) throw new Error(`Atomic Sync key publication ${published}`);
          deviceRequired.delete(accountId);
          failures.delete(accountId);
          await retireEscrow(accountId, who, recovered);
          return {state: 'ready', syncGeneration: who.generation, keyId: id, recoveryId: current.recoveryId, recoveryRevision: current.recoveryRevision};
        } finally {
          recovered.fill(0);
        }
      } finally {
        secret.fill(0);
      }
    },
  };
}
export type SyncKeys = ReturnType<typeof createSyncKeys>;
