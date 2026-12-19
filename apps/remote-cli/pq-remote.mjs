// The portable CLI's post-quantum Remote Control: the shared byte encoders (Mac: apps/daemon/src/remote/pq-transcript.ts and
// pq-migration.ts) and this machine's custody of its ML-DSA-65 key, pairing instances and bindings.
import nodeCrypto, {createHash, createPrivateKey, createPublicKey, ECDH, hkdfSync, randomBytes, randomUUID, verify} from 'node:crypto';
import {accessSync, closeSync, constants, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync} from 'node:fs';
import path from 'node:path';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOMAIN = Buffer.from('Aux remote identity v3\0', 'ascii');
const MIGRATION_DOMAIN = Buffer.from('Aux remote PQ migration v1\0', 'ascii');
const ML_DSA_PUBLIC_BYTES = 1952;
/** ML-DSA-65 keys as every Node with ML-DSA reads and writes them (Node 24.6 and later, OpenSSL 3.5): the SPKI header before the
 * 1952-byte public key, and the PKCS #8 header before the 32-byte seed. (`raw-public` and `raw-seed` came later: Node 24.15.) */
const ML_DSA_65_SPKI = Buffer.from('308207b2300b0609608648016503040312038207a100', 'hex');
const ML_DSA_65_SEED_PKCS8 = Buffer.from('3034020100300b060960864801650304031204228020', 'hex');
const ML_KEM_768_SPKI = Buffer.from('308204b2300b0609608648016503040402038204a100', 'hex');

/** A KeyObject for a raw ML-DSA-65 public key. */
export const mlDsaPublicKey = raw => createPublicKey({key: Buffer.concat([ML_DSA_65_SPKI, raw]), format: 'der', type: 'spki'});
/** A KeyObject for a raw ML-KEM-768 public key. */
export const mlKemPublicKey = raw => createPublicKey({key: Buffer.concat([ML_KEM_768_SPKI, raw]), format: 'der', type: 'spki'});
function raw(key, header, size, name) {
  const der = (key.type === 'public' ? key : createPublicKey(key)).export({format: 'der', type: 'spki'});
  if (der.length !== header.length + size || !der.subarray(0, header.length).equals(header)) throw new Error(`Unexpected ${name} key encoding`);
  return der.subarray(header.length);
}
/** The raw public key of an ML-DSA-65 key (public or private). */
export const mlDsaRaw = key => raw(key, ML_DSA_65_SPKI, ML_DSA_PUBLIC_BYTES, 'ML-DSA-65');
/** The raw public key of an ML-KEM-768 key (public or private). */
export const mlKemRaw = key => raw(key, ML_KEM_768_SPKI, 1184, 'ML-KEM-768');
const mlDsaPrivateKey = seed => createPrivateKey({key: Buffer.concat([ML_DSA_65_SEED_PKCS8, seed]), format: 'der', type: 'pkcs8'});

let works;
/** Whether this Node does all post-quantum Remote Control uses, in the encodings used here: an ML-DSA-65 key from a seed, its
 * raw public key, a signature and its check; an ML-KEM-768 key's raw public key and a decapsulation. Tried once per process
 * (Node 24.7 and later, with OpenSSL 3.5 or later, has all of it). */
export function remotePqWorks() {
  works ??= (() => {
    try {
      const message = randomBytes(32), seed = randomBytes(32), privateKey = mlDsaPrivateKey(seed);
      const signed = verify(null, message, mlDsaPublicKey(mlDsaRaw(privateKey)), nodeCrypto.sign(null, message, privateKey));
      const kem = nodeCrypto.generateKeyPairSync('ml-kem-768'), {sharedKey, ciphertext} = nodeCrypto.encapsulate(mlKemPublicKey(mlKemRaw(kem.publicKey)));
      return signed && nodeCrypto.decapsulate(kem.privateKey, ciphertext).equals(sharedKey);
    } catch { return false; }
  })();
  return works;
}

function keyBytes(text, size, name) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) throw new Error(`Invalid ${name}`);
  const bytes = Buffer.from(text, 'base64url');
  if (bytes.length !== size || bytes.toString('base64url') !== text) throw new Error(`Invalid ${name}`);
  return bytes;
}

function p256(text, name) {
  const bytes = keyBytes(text, 65, name);
  if (bytes[0] !== 4) throw new Error(`Invalid ${name}`);
  try { ECDH.convertKey(bytes, 'prime256v1'); }
  catch { throw new Error(`Invalid ${name}`); }
  return bytes;
}

function mlDsa(text, name) {
  const bytes = keyBytes(text, ML_DSA_PUBLIC_BYTES, name);
  try { mlDsaPublicKey(bytes); }
  catch { throw new Error(`Invalid ${name}`); }
  return bytes;
}

function safeInteger(value, minimum, name) {
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error(`Invalid ${name}`);
  return value;
}

function safeScope(scope) {
  if (typeof scope !== 'string' || !scope || Buffer.from(scope, 'utf8').toString('utf8') !== scope) {
    throw new Error('Invalid approval scope');
  }
  return scope;
}

function storedScope(scope, hostKey, relayHostId) {
  safeScope(scope);
  let parts;
  try { parts = JSON.parse(scope); } catch { throw new Error('Invalid stored approval scope'); }
  if (!Array.isArray(parts) || parts.length !== 3 || parts.some(part => typeof part !== 'string' || !part) || JSON.stringify(parts) !== scope) {
    throw new Error('Invalid stored approval scope');
  }
  if (parts[0] === 'local') {
    if (relayHostId !== undefined || parts[2] !== createHash('sha256').update(hostKey).digest('base64url')) {
      throw new Error('Local approval scope does not match the pinned Mac');
    }
  } else if (typeof relayHostId !== 'string' || !UUID.test(relayHostId) || relayHostId !== relayHostId.toLowerCase() || parts[2] !== relayHostId) {
    throw new Error('Account approval scope does not match the relay host');
  }
  return scope;
}

function uint64(value) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(value));
  return bytes;
}

function sized(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length > 0xffffffff) throw new Error('Invalid hello bytes');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

/** Independent CLI encoder for the shared Mac/CLI/phone byte vector. Parsed hello fields must be checked separately. */
export function remotePqMessage({role, clientHello, hostHello, clientP256, hostP256, accountId, scope, generation}) {
  if (role !== 'client' && role !== 'host') throw new Error('Invalid Remote Control role');
  const clientKey = p256(clientP256, 'client P-256 key');
  const hostKey = p256(hostP256, 'host P-256 key');
  return Buffer.concat([DOMAIN, Buffer.from([role === 'client' ? 1 : 2]), sized(clientHello), sized(hostHello),
    clientKey, hostKey, uint64(safeInteger(accountId, 0, 'account ID')),
    sized(Buffer.from(safeScope(scope), 'utf8')), uint64(safeInteger(generation, 1, 'approval generation'))]);
}

/** The version 3 schedule never omits ML-KEM or reuses version 2's HKDF label. */
export function remotePqSessionKeys({ephemeralShared, staticShared, kemShared, clientHello, hostHello}) {
  if ([ephemeralShared, staticShared, kemShared].some(secret => !(secret instanceof Uint8Array) || secret.length !== 32)) {
    throw new Error('Version 3 requires P-256 and ML-KEM shared secrets');
  }
  const salt = createHash('sha256').update(clientHello).update(hostHello).digest();
  const input = Buffer.concat([ephemeralShared, staticShared, kemShared]);
  let material;
  try { material = Buffer.from(hkdfSync('sha256', input, salt, 'aux remote v3 hybrid keys', 96)); }
  finally { input.fill(0); }
  return {clientToHost: material.subarray(0, 32), hostToClient: material.subarray(32, 64), confirm: material.subarray(64, 96), salt};
}

function fixedBytes(value, size, name) {
  if (!(value instanceof Uint8Array) || value.length !== size) throw new Error(`Invalid ${name}`);
  return Buffer.from(value);
}

function migrationId(value, name) {
  if (typeof value !== 'string' || !UUID.test(value) || value !== value.toLowerCase()) throw new Error(`Invalid ${name}`);
  return value;
}

function migrationOfferBody(fields) {
  const deviceId = migrationId(fields.deviceId, 'device ID');
  const hostId = migrationId(fields.hostId, 'Mac ID');
  const relayHostId = fields.relayHostId === undefined ? '' : migrationId(fields.relayHostId, 'relay host ID');
  return Buffer.concat([
    fixedBytes(fields.v2Salt, 32, 'version 2 transcript salt'),
    p256(fields.clientP256, 'client P-256 key'),
    p256(fields.hostP256, 'host P-256 key'),
    sized(Buffer.from(deviceId, 'ascii')),
    sized(Buffer.from(hostId, 'ascii')),
    sized(Buffer.from(relayHostId, 'ascii')),
    uint64(safeInteger(fields.accountId, 0, 'account ID')),
    mlDsa(fields.clientMlDsa, 'client ML-DSA key'),
    fixedBytes(fields.clientNonce, 32, 'client nonce'),
  ]);
}

function migrationFullBody(fields) {
  return Buffer.concat([
    migrationOfferBody(fields),
    sized(Buffer.from(storedScope(fields.scope, p256(fields.hostP256, 'host P-256 key'), fields.relayHostId), 'utf8')),
    uint64(safeInteger(fields.generation, 1, 'approval generation')),
    mlDsa(fields.hostMlDsa, 'host ML-DSA key'),
    fixedBytes(fields.hostNonce, 32, 'host nonce'),
  ]);
}

function migrationStage(stage, body, digests) {
  return Buffer.concat([MIGRATION_DOMAIN, Buffer.from([stage]), body,
    ...digests.map((digest, index) => fixedBytes(digest, 32, `prior signed message digest ${index + 1}`))]);
}

export const remotePqUpgradeOffer = fields => migrationStage(1, migrationOfferBody(fields), []);
export const remotePqUpgradeAccept = (fields, offerDigest) => migrationStage(2, migrationFullBody(fields), [offerDigest]);
export const remotePqUpgradeAck = (fields, offerDigest, acceptDigest) => migrationStage(3, migrationFullBody(fields), [offerDigest, acceptDigest]);
export const remotePqUpgradeCommit = (fields, offerDigest, acceptDigest, ackDigest) => migrationStage(4, migrationFullBody(fields), [offerDigest, acceptDigest, ackDigest]);

/** The next stage signs a digest of the exact preceding signed message, not a reserialized control frame. */
export function remotePqUpgradeDigest(message, signature) {
  if (!(message instanceof Uint8Array) || !(signature instanceof Uint8Array) || signature.length !== 3309) {
    throw new Error('Invalid signed migration message');
  }
  return createHash('sha256').update(message).update(signature).digest();
}

function candidate(value) {
  if (!value || typeof value !== 'object' || typeof value.hostId !== 'string' || !UUID.test(value.hostId)
      || typeof value.deviceId !== 'string' || !UUID.test(value.deviceId)) throw new Error('Invalid pairing IDs');
  p256(value.clientP256, 'client P-256 key');
  const hostKey = p256(value.hostP256, 'host P-256 key');
  mlDsa(value.clientMlDsa, 'client ML-DSA key');
  mlDsa(value.hostMlDsa, 'host ML-DSA key');
  return {
    hostId: value.hostId.toLowerCase(), deviceId: value.deviceId.toLowerCase(),
    relayHostId: value.relayHostId,
    accountId: safeInteger(value.accountId, 0, 'account ID'), scope: storedScope(value.scope, hostKey, value.relayHostId),
    generation: safeInteger(value.generation, 1, 'approval generation'),
    clientP256: value.clientP256, hostP256: value.hostP256,
    clientMlDsa: value.clientMlDsa, hostMlDsa: value.hostMlDsa,
  };
}

// ---- custody --------------------------------------------------------------------------------------
// <home>/pq-remote holds only add-only files, each written whole beside its name and linked into place: a crash leaves the
// old state or the new one, and two aux processes at once agree on the first writer's bytes. Nothing here is replaced or
// removed. pairings.json (aux.mjs) stays the mutable list of Macs: it says which pairing is current, never which keys or
// approval a binding holds.
//   identity.<device>.json          this machine's ML-DSA-65 seed for one device ID, made once
//   pairing.<route>.<n>.json        instance n of the pairing kept under one route (a relay host ID, or a Mac's ID alone):
//                                   one for each pairing pairings.json has held there since this custody began
//   binding.<route>.<n>.<phase>.json   the binding agreed with the Mac for instance n: pending, then committed
//   paired.<route>.<n>.json         instance n was made by a pairing session the Mac approved (`aux pair`), not by a resume
// <route> is the route's SHA-256 in hex. A pairing made again is a new instance with no binding, as on the Mac, where it is a
// new approval generation: an older committed binding stays with the instance it was made for.

/** Why this user's custody can't be kept here, in words for the person (`openRemotePqCustody`). */
const unusable = reason => Object.assign(new Error(`Post-quantum custody can't be kept here: ${reason}`), {code: 'PQ_CUSTODY_UNUSABLE', reason});

function privateEntry(status, kind) {
  if (!(kind === 'directory' ? status.isDirectory() : status.isFile())) {
    throw unusable(status.isSymbolicLink() ? 'it is a link, not a folder of its own' : `it is not a ${kind === 'directory' ? 'folder' : 'file'}`);
  }
  if (process.getuid?.() !== undefined && status.uid !== process.getuid()) throw unusable(`it belongs to another user (uid ${status.uid})`);
  if (status.mode & 0o077) throw unusable(`other users can open it (mode ${(status.mode & 0o777).toString(8)}), or its filesystem ignores permissions`);
}

/** The filesystem's answer, in the person's words. */
const fsReason = (error, what) => ({
  EROFS: 'its filesystem is read-only', EACCES: `this user can't ${what} it`, EPERM: `this user can't ${what} it`,
  ENOTDIR: 'a file is in the way of its path', EEXIST: 'a file is in the way of its path', ENOSPC: 'its disk is full',
}[error.code] ?? `${what === 'create' ? 'creating' : 'writing'} it failed (${error.code})`);

function readOnce(directory, name) {
  let descriptor;
  try { descriptor = openSync(path.join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  try {
    privateEntry(lstatSync(path.join(directory, name)), 'file');
    return readFileSync(descriptor, 'utf8');
  } finally { closeSync(descriptor); }
}

/** 'added', 'same' (it was already there with these bytes) or 'changed' (with others, which stay). */
function addOnce(directory, name, text) {
  const temporary = path.join(directory, `.${name}.${randomUUID()}.tmp`);
  const descriptor = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    try { writeSync(descriptor, text); fsyncSync(descriptor); }
    finally { closeSync(descriptor); }
    try { linkSync(temporary, path.join(directory, name)); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      return readOnce(directory, name) === text ? 'same' : 'changed';
    }
    const folder = openSync(directory, constants.O_RDONLY);
    try { fsyncSync(folder); } finally { closeSync(folder); }
    return 'added';
  } finally { rmSync(temporary, {force: true}); }
}

const canonical = (text, name) => {
  let value;
  try { value = JSON.parse(text); } catch { throw new Error(`Post-quantum ${name} is damaged`); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value) !== text) throw new Error(`Post-quantum ${name} is damaged`);
  return value;
};

/** A pairing's facts as this machine authenticated them: its device, the Mac's ID and P-256 key, the account and route, and
 * when it was made (pairings.json `pairedAt`, which every CLI writes on each pairing). */
function pairingFacts(route, value) {
  if (typeof route !== 'string' || !route || !value || typeof value !== 'object') throw new Error('Invalid pairing');
  const deviceId = migrationId(value.deviceId, 'device ID'), hostId = migrationId(value.hostId, 'Mac ID');
  const local = value.local;
  if (typeof local !== 'boolean' || (local ? value.relayHostId !== undefined || route !== hostId
    : migrationId(value.relayHostId, 'relay host ID') !== route)) throw new Error('Invalid pairing route');
  p256(value.hostP256, 'host P-256 key');
  if (typeof value.pairedAt !== 'string' || !value.pairedAt || value.pairedAt.length > 64) throw new Error('Invalid pairing time');
  return {route, deviceId, hostId, ...(local ? {} : {relayHostId: value.relayHostId}), accountId: safeInteger(value.accountId, 0, 'account ID'),
    local, hostP256: value.hostP256, pairedAt: value.pairedAt};
}

/** This machine's post-quantum custody in `home` (the CLI's own folder): its `pq-remote` folder, made if missing, which must be
 * this user's, open to no one else, and writable. */
export function remotePqCustody(home) {
  const directory = path.join(home, 'pq-remote');
  try { mkdirSync(directory, {recursive: true, mode: 0o700}); }
  catch (error) { throw typeof error?.code === 'string' ? unusable(fsReason(error, 'create')) : error; }
  privateEntry(lstatSync(directory), 'directory');
  // Every write links a finished file into place. A folder whose filesystem has no hard links (some shared or mounted ones)
  // can't keep that promise, so it holds no custody.
  const probe = path.join(directory, `.link.${randomUUID()}`);
  try {
    accessSync(directory, constants.W_OK);
    closeSync(openSync(probe, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600));
    try { linkSync(probe, `${probe}.linked`); }
    catch (error) { throw typeof error?.code === 'string' ? unusable('its filesystem has no hard links') : error; }
  } catch (error) {
    throw typeof error?.code === 'string' && error.code !== 'PQ_CUSTODY_UNUSABLE' ? unusable(fsReason(error, 'write')) : error;
  } finally { rmSync(probe, {force: true}); rmSync(`${probe}.linked`, {force: true}); }
  const routeName = route => createHash('sha256').update(route, 'utf8').digest('hex');
  const instances = route => {
    const prefix = `pairing.${routeName(route)}.`;
    return readdirSync(directory).flatMap(name => {
      const n = name.startsWith(prefix) && name.endsWith('.json') ? name.slice(prefix.length, -5) : '';
      return /^[1-9][0-9]{0,8}$/.test(n) ? [Number(n)] : [];
    }).sort((a, b) => a - b);
  };
  const readPairing = (route, instance) => {
    const text = readOnce(directory, `pairing.${routeName(route)}.${instance}.json`);
    const value = text && canonical(text, 'pairing');
    if (!value || value.instance !== instance) throw new Error('Post-quantum pairing is damaged');
    const {instance: _instance, ...facts} = value;
    if (JSON.stringify({...pairingFacts(route, facts), instance}) !== text) throw new Error('Post-quantum pairing is damaged');
    return Object.freeze(value);
  };
  const identity = deviceId => {
    migrationId(deviceId, 'device ID');
    const name = `identity.${deviceId}.json`;
    if (readOnce(directory, name) === undefined) {
      const seed = randomBytes(32);
      try {
        addOnce(directory, name, JSON.stringify({deviceId, seed: seed.toString('base64url'),
          publicKey: mlDsaRaw(mlDsaPrivateKey(seed)).toString('base64url')}));
      } finally { seed.fill(0); }
    }
    const saved = canonical(readOnce(directory, name), 'device identity');
    const seed = typeof saved.seed === 'string' ? Buffer.from(saved.seed, 'base64url') : Buffer.alloc(0);
    try {
      if (saved.deviceId !== deviceId || seed.length !== 32 || seed.toString('base64url') !== saved.seed) throw new Error('damaged');
      const privateKey = mlDsaPrivateKey(seed), publicKey = mlDsaRaw(privateKey);
      if (publicKey.toString('base64url') !== saved.publicKey) throw new Error('damaged');
      return {deviceId, privateKey, publicKey};
    } catch { throw new Error('Post-quantum device identity is damaged'); }
    finally { seed.fill(0); }
  };
  const pairedName = pairing => `paired.${routeName(pairing.route)}.${pairing.instance}.json`;
  const pairedText = pairing => JSON.stringify({instance: pairing.instance});
  const markedPaired = pairing => {
    const text = readOnce(directory, pairedName(pairing));
    if (text !== undefined && text !== pairedText(pairing)) throw new Error('Post-quantum pairing is damaged');
    return text !== undefined;
  };
  const bindingName = (pairing, phase) => `binding.${routeName(pairing.route)}.${pairing.instance}.${phase}.json`;
  /** The candidate, checked against this exact pairing instance and this machine's own key. */
  const own = (pairing, proposed) => {
    const value = candidate(proposed);
    if (value.deviceId !== pairing.deviceId || value.hostId !== pairing.hostId || value.relayHostId !== pairing.relayHostId ||
        value.accountId !== pairing.accountId || value.hostP256 !== pairing.hostP256 ||
        (JSON.parse(value.scope)[0] === 'local') !== pairing.local) throw new Error('Post-quantum binding does not name this pairing');
    if (identity(value.deviceId).publicKey.toString('base64url') !== value.clientMlDsa) {
      throw new Error('Post-quantum binding does not name this device identity');
    }
    return value;
  };
  const stored = (pairing, phase) => {
    const text = readOnce(directory, bindingName(pairing, phase));
    if (text === undefined) return undefined;
    const value = own(pairing, canonical(text, 'binding'));
    if (JSON.stringify(value) !== text) throw new Error('Post-quantum binding is damaged');
    return text;
  };
  const binding = pairing => {
    const pending = stored(pairing, 'pending'), committed = stored(pairing, 'committed');
    if (committed !== undefined && committed !== pending) throw new Error('Post-quantum binding is damaged');
    return pending === undefined ? undefined : Object.freeze({phase: committed ? 'committed' : 'pending', ...JSON.parse(pending)});
  };
  return {
    identity,
    /** The instance of the pairing pairings.json keeps under `route` now: the latest one if it has these exact facts, else a
     * new one after it. A pairing made again (its `pairedAt` changes, whichever CLI made it) is a new instance, as on the
     * Mac it is a new approval generation: no older binding carries over to it. */
    pairing(route, facts) {
      const checked = pairingFacts(route, facts);
      for (let instance = instances(route).at(-1) ?? 1; ; instance++) {
        if (instances(route).includes(instance)) {
          const current = readPairing(route, instance);
          const {instance: _instance, ...kept} = current;
          if (JSON.stringify(kept) === JSON.stringify(checked)) return current;
          continue;
        }
        if (addOnce(directory, `pairing.${routeName(route)}.${instance}.json`, JSON.stringify({...checked, instance})) !== 'changed') {
          return readPairing(route, instance);
        }
      }
    },
    /** The instance `pairing` would return for these facts if it exists already, else undefined (it would add one). Reads
     * only, so a resume can look before it dials and add the instance once a migration starts. */
    current(route, facts) {
      const checked = pairingFacts(route, facts), latest = instances(route).at(-1);
      if (latest === undefined) return undefined;
      const value = readPairing(route, latest), {instance: _instance, ...kept} = value;
      return JSON.stringify(kept) === JSON.stringify(checked) ? value : undefined;
    },
    binding,
    /** The Mac ML-DSA key that pins `current`, the route's latest instance: that of the route's latest committed binding,
     * whichever instance holds it. A Mac's key never changes: a migration over a resume must present this one, and a pairing
     * pinned to one never runs calls over version 2. Only a pairing session, which its invitation's secret authenticates and
     * the Mac approves, may bind another: an instance it made (`paired`) and that has no binding of its own is pinned to none. */
    hostKey(route, current) {
      for (const instance of instances(route).reverse()) {
        const pairing = readPairing(route, instance);
        if (stored(pairing, 'committed') !== undefined) return binding(pairing).hostMlDsa;
        // The owner paired this instance again with the Mac's approval (after reinstalling an older Aux, say): that choice
        // supersedes the route's earlier pin for this instance only. Instances from before it, or made after it, stay pinned.
        if (instance === current?.instance && markedPaired(pairing)) return undefined;
      }
      return undefined;
    },
    /** Records that `pairing` was made by a pairing session the Mac approved. Once, never undone. */
    paired(pairing) {
      if (addOnce(directory, pairedName(pairing), pairedText(pairing)) === 'changed') throw new Error('Post-quantum pairing is damaged');
    },
    /** Pending, then committed: only after the exchange authenticated the Mac and its approval. Never a different value. */
    advance(pairing, proposed, phase) {
      if (phase !== 'pending' && phase !== 'committed') throw new Error('Invalid binding phase');
      const text = JSON.stringify(own(pairing, proposed));
      if (phase === 'committed' && stored(pairing, 'pending') !== text) throw new Error('Cannot commit an absent post-quantum binding');
      if (addOnce(directory, bindingName(pairing, phase), text) === 'changed') throw new Error('Post-quantum pairing key or approval changed');
      return binding(pairing);
    },
  };
}

/** This machine's custody in `home`, as `{custody}`, or `{unusable: {folder, reason}}` when its folder can't be made, isn't
 * this user's private folder, can't be written or has no hard links (a read-only home, a container, a folder another user
 * controls, a shared folder that ignores permissions). Without custody every pairing stays on version 2 with no migration,
 * as on a Node without post-quantum, and the Mac goes on refusing version 2 calls of any pairing it bound. */
export function openRemotePqCustody(home) {
  try { return {custody: remotePqCustody(home)}; }
  catch (error) {
    if (error?.code !== 'PQ_CUSTODY_UNUSABLE') throw error;
    return {unusable: {folder: path.join(home, 'pq-remote'), reason: error.reason}};
  }
}

export function verifyRemotePqIdentity(fields, publicKey, signature) {
  const key = mlDsaPublicKey(mlDsa(publicKey, 'ML-DSA key'));
  return Buffer.isBuffer(signature) && signature.length === 3309 && verify(null, remotePqMessage(fields), key, signature);
}
