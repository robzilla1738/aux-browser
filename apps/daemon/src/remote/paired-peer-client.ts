// Sealed peer client for daemon-to-daemon ThreadHandoff over Aux's existing Remote Control protocol.
// Reads pairings stored in ~/.aux/cli/pairings.json (and committed PQ v3 custody in ~/.aux/cli/pq-remote/),
// dials paired Macs using LAN -> Tailscale -> Relay automatic failover, authenticates via PQ v3 resume
// (when migrated) or sealed v2 hybrid resume, and sends `chats.receiveHandoff` (chunked for >2 MiB
// bundles up to 50 MiB so every frame stays well under the 8 MiB direct-peer ceiling) / `chats.rollbackHandoff`.
import nodeCrypto, {
  createECDH,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  ECDH,
  hkdfSync,
  randomBytes,
  randomUUID,
  sign,
  timingSafeEqual,
  verify,
  type KeyObject,
} from 'node:crypto';
import {readdirSync, readFileSync} from 'node:fs';
import net from 'node:net';
import {homedir} from 'node:os';
import path from 'node:path';
import {WebSocket} from 'ws';
import {deriveRemotePqSessionKeys, remoteIdentityMessage} from './pq-transcript.ts';
import {classifyRouteAddress, type RouteCandidate, type RouteFailoverManager} from './route-failover.ts';
import {SealedSession, SEALED_VERSION} from './sealed-session.ts';
import {
  HANDOFF_CHUNK_RAW_BYTES,
  MAX_HANDOFF_BUNDLE_BYTES,
  type HandoffBundleChunk,
  type HandoffTarget,
  type PairedHostTransport,
  type ThreadHandoffBundle,
} from './thread-handoff.ts';

interface StoredPairingMac {
  macId: string;
  publicKey: string;
  accountId: number;
  name: string;
  pairedAt?: string;
  local?: boolean;
  direct?: {hosts: string[]; port: number};
  tailscaleUrl?: string;
}

interface StoredPairingsFile {
  deviceId: string;
  privateKey: string;
  macs?: Record<string, StoredPairingMac>;
}

export interface CommittedPqV3Binding {
  hostId: string;
  deviceId: string;
  relayHostId?: string;
  accountId: number;
  scope: string;
  generation: number;
  clientP256: string;
  hostP256: string;
  clientMlDsa: string;
  hostMlDsa: string;
  clientMlDsaPrivateKey: KeyObject;
}

const MAX_FRAME = 8 * 1024 * 1024;
const MAX_V3_HANDSHAKE_FRAME = 8192;
const ML_KEM_768_SPKI = Buffer.from('308204b2300b0609608648016503040402038204a100', 'hex');
const ML_DSA_65_SPKI = Buffer.from('308207b2300b0609608648016503040312038207a100', 'hex');
const ML_DSA_65_SEED_PKCS8 = Buffer.from('3034020100300b060960864801650304031204228020', 'hex');
const ML_KEM_768_PUBLIC_KEY = 1184;
const ML_KEM_768_CIPHERTEXT = 1088;
const ML_DSA_65_PUBLIC_KEY = 1952;
const ML_DSA_65_SIGNATURE = 3309;

export interface FrameTransport {
  send(frame: Buffer): void;
  receive(timeoutMs: number): Promise<Buffer>;
  close(): void;
}

function readPairings(pairingsPath: string): StoredPairingsFile | undefined {
  try {
    const parsed = JSON.parse(readFileSync(pairingsPath, 'utf8')) as StoredPairingsFile;
    return parsed?.deviceId && parsed?.privateKey ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function mlDsaPublicKey(raw: Buffer): KeyObject {
  return createPublicKey({key: Buffer.concat([ML_DSA_65_SPKI, raw]), format: 'der', type: 'spki'});
}

function mlDsaPrivateKeyFromSeed(seed: Buffer): KeyObject {
  return createPrivateKey({key: Buffer.concat([ML_DSA_65_SEED_PKCS8, seed]), format: 'der', type: 'pkcs8'});
}

function mlDsaRawPublic(key: KeyObject): Buffer {
  const der = (key.type === 'public' ? key : createPublicKey(key)).export({format: 'der', type: 'spki'});
  if (der.length !== ML_DSA_65_SPKI.length + ML_DSA_65_PUBLIC_KEY || !der.subarray(0, ML_DSA_65_SPKI.length).equals(ML_DSA_65_SPKI)) {
    throw new Error('Unexpected ML-DSA-65 key encoding.');
  }
  return der.subarray(ML_DSA_65_SPKI.length);
}

function decodeExactBase64Url(text: unknown, length: number, name: string): Buffer {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) {
    throw Object.assign(new Error(`Invalid ${name}.`), {code: 'PAIRING_FAILED'});
  }
  const bytes = Buffer.from(text, 'base64url');
  if (bytes.length !== length || bytes.toString('base64url') !== text) {
    throw Object.assign(new Error(`Invalid ${name}.`), {code: 'PAIRING_FAILED'});
  }
  return bytes;
}

/** Loads a committed PQ v3 binding from `<dirname(pairingsPath)>/pq-remote/` matching `apps/remote-cli/pq-remote.mjs`. */
export function loadCommittedPqV3Binding(
  pairingsPath: string,
  routeKey: string,
  own: {deviceId: string; privateKey: string},
  mac: StoredPairingMac,
): CommittedPqV3Binding | undefined {
  const pqDir = path.join(path.dirname(pairingsPath), 'pq-remote');
  try {
    const routeHash = createHash('sha256').update(routeKey, 'utf8').digest('hex');
    const prefix = `pairing.${routeHash}.`;
    const instances = readdirSync(pqDir)
      .flatMap(name => {
        const num = name.startsWith(prefix) && name.endsWith('.json') ? name.slice(prefix.length, -5) : '';
        return /^[1-9][0-9]{0,8}$/.test(num) ? [Number(num)] : [];
      })
      .sort((a, b) => a - b);
    const latest = instances.at(-1);
    if (latest === undefined) return undefined;

    const pairingRaw = readFileSync(path.join(pqDir, `pairing.${routeHash}.${latest}.json`), 'utf8');
    const pairing = JSON.parse(pairingRaw) as Record<string, unknown>;
    if (
      pairing.instance !== latest
      || pairing.route !== routeKey
      || pairing.deviceId !== own.deviceId.toLowerCase()
      || pairing.hostId !== mac.macId.toLowerCase()
      || pairing.accountId !== mac.accountId
      || pairing.local !== (mac.local === true)
      || pairing.hostP256 !== mac.publicKey
      || (mac.pairedAt !== undefined && pairing.pairedAt !== mac.pairedAt)
    ) {
      return undefined;
    }

    const pendingText = readFileSync(path.join(pqDir, `binding.${routeHash}.${latest}.pending.json`), 'utf8');
    const committedText = readFileSync(path.join(pqDir, `binding.${routeHash}.${latest}.committed.json`), 'utf8');
    if (committedText !== pendingText) return undefined;
    const binding = JSON.parse(committedText) as Record<string, unknown>;
    if (
      binding.hostId !== mac.macId.toLowerCase()
      || binding.deviceId !== own.deviceId.toLowerCase()
      || binding.accountId !== mac.accountId
      || typeof binding.scope !== 'string'
      || !Number.isSafeInteger(binding.generation)
      || typeof binding.clientP256 !== 'string'
      || typeof binding.hostP256 !== 'string'
      || typeof binding.clientMlDsa !== 'string'
      || typeof binding.hostMlDsa !== 'string'
    ) {
      return undefined;
    }

    const identityText = readFileSync(path.join(pqDir, `identity.${own.deviceId.toLowerCase()}.json`), 'utf8');
    const identity = JSON.parse(identityText) as {deviceId?: string; seed?: string; publicKey?: string};
    const seed = typeof identity.seed === 'string' ? Buffer.from(identity.seed, 'base64url') : Buffer.alloc(0);
    if (identity.deviceId !== own.deviceId.toLowerCase() || seed.length !== 32) return undefined;
    const clientMlDsaPrivateKey = mlDsaPrivateKeyFromSeed(seed);
    seed.fill(0);
    if (mlDsaRawPublic(clientMlDsaPrivateKey).toString('base64url') !== binding.clientMlDsa) return undefined;

    return {
      hostId: binding.hostId,
      deviceId: binding.deviceId,
      ...(typeof binding.relayHostId === 'string' ? {relayHostId: binding.relayHostId} : {}),
      accountId: binding.accountId as number,
      scope: binding.scope,
      generation: binding.generation as number,
      clientP256: binding.clientP256,
      hostP256: binding.hostP256,
      clientMlDsa: binding.clientMlDsa,
      hostMlDsa: binding.hostMlDsa,
      clientMlDsaPrivateKey,
    };
  } catch {
    return undefined;
  }
}

function createFrameQueue() {
  const ready: Buffer[] = [];
  const waiting: {resolve(frame: Buffer): void; reject(error: Error): void}[] = [];
  let ended: Error | undefined;
  return {
    push(frame: Buffer) {
      if (ended) return;
      const waiter = waiting.shift();
      if (waiter) waiter.resolve(frame);
      else ready.push(frame);
    },
    end(error: Error) {
      if (ended) return;
      ended = error;
      for (const waiter of waiting.splice(0)) waiter.reject(error);
    },
    receive(timeoutMs: number): Promise<Buffer> {
      if (ready.length) return Promise.resolve(ready.shift()!);
      if (ended) return Promise.reject(ended);
      return new Promise((resolve, reject) => {
        const entry = {
          resolve: (frame: Buffer) => { clearTimeout(timer); resolve(frame); },
          reject: (error: Error) => { clearTimeout(timer); reject(error); },
        };
        const timer = setTimeout(() => {
          const idx = waiting.indexOf(entry);
          if (idx >= 0) waiting.splice(idx, 1);
          reject(Object.assign(new Error('Remote Mac did not respond in time.'), {code: 'PAIRING_TIMEOUT'}));
        }, timeoutMs);
        timer.unref?.();
        waiting.push(entry);
      });
    },
  };
}

async function dialTcpFrames(host: string, port: number, timeoutMs = 4_000): Promise<FrameTransport> {
  const socket = net.connect({host, port});
  const queue = createFrameQueue();
  let buffered: Buffer = Buffer.alloc(0);
  const fail = (message: string, code: string) => queue.end(Object.assign(new Error(message), {code}));
  socket.on('error', err => fail(err.message, 'DIRECT_UNAVAILABLE'));
  socket.on('close', () => fail('Direct peer connection closed.', 'DIRECT_UNAVAILABLE'));
  socket.on('data', chunk => {
    buffered = Buffer.concat([buffered, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    while (buffered.length >= 4) {
      const len = buffered.readUInt32BE(0);
      if (!len || len > MAX_FRAME) { socket.destroy(); return; }
      if (buffered.length < 4 + len) break;
      queue.push(buffered.subarray(4, 4 + len));
      buffered = buffered.subarray(4 + len);
    }
  });
  const connected = await new Promise<boolean>(resolve => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
    socket.once('connect', () => { clearTimeout(timer); resolve(true); });
    socket.once('close', () => { clearTimeout(timer); resolve(false); });
  });
  if (!connected) {
    socket.destroy();
    throw Object.assign(new Error(`Could not reach ${host}:${port}.`), {code: 'DIRECT_UNAVAILABLE'});
  }
  socket.setNoDelay(true);
  return {
    send(frame) {
      const header = Buffer.alloc(4);
      header.writeUInt32BE(frame.length);
      socket.write(Buffer.concat([header, frame]));
    },
    receive: queue.receive,
    close: () => socket.destroy(),
  };
}

async function dialWebSocketFrames(url: string, headers: Record<string, string> = {}, timeoutMs = 6_000): Promise<FrameTransport> {
  const ws = new WebSocket(url, {headers});
  const queue = createFrameQueue();
  ws.on('message', data => queue.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data))));
  ws.on('error', err => queue.end(Object.assign(new Error(err.message), {code: 'RELAY_UNAVAILABLE'})));
  ws.on('close', (code, reason) => {
    const text = reason.toString('utf8');
    const errCode = text === 'not paired' || code === 1012 ? 'PAIRING_REQUIRED'
      : text === 'update required' ? 'UPDATE_REQUIRED' : 'RELAY_UNAVAILABLE';
    queue.end(Object.assign(new Error(text || 'Remote WebSocket closed.'), {code: errCode}));
  });
  const opened = await new Promise<boolean>(resolve => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
    ws.once('open', () => { clearTimeout(timer); resolve(true); });
    ws.once('close', () => { clearTimeout(timer); resolve(false); });
  });
  if (!opened) {
    ws.terminate();
    throw Object.assign(new Error(`Could not open sealed socket to ${url}.`), {code: 'RELAY_UNAVAILABLE'});
  }
  return {
    send: frame => ws.send(frame.toString('utf8')),
    receive: queue.receive,
    close: () => ws.close(1000),
  };
}

function generateHybridKem() {
  if (typeof nodeCrypto.decapsulate !== 'function') return undefined;
  try {
    const {publicKey, privateKey} = nodeCrypto.generateKeyPairSync('ml-kem-768');
    const der = publicKey.export({format: 'der', type: 'spki'});
    if (der.length !== ML_KEM_768_SPKI.length + ML_KEM_768_PUBLIC_KEY || !der.subarray(0, ML_KEM_768_SPKI.length).equals(ML_KEM_768_SPKI)) {
      return undefined;
    }
    return {privateKey, raw: der.subarray(ML_KEM_768_SPKI.length)};
  } catch {
    return undefined;
  }
}

function loadStaticP256(privateKeyB64: string) {
  const scalar = Buffer.from(privateKeyB64, 'base64url');
  const ecdh = createECDH('prime256v1');
  try {
    if (!scalar.length || scalar.length > 32) {
      throw Object.assign(new Error('Invalid stored P-256 device key.'), {code: 'PAIRING_FAILED'});
    }
    ecdh.setPrivateKey(Buffer.concat([Buffer.alloc(32 - scalar.length), scalar]));
  } finally {
    scalar.fill(0);
  }
  return ecdh;
}

/** Runs the post-quantum version 3 resume handshake (ML-DSA-65 + ML-KEM-768 + P-256) matching `pq-v3-client.mjs` & `pq-v3-host.ts`. */
export async function resumeSealedClientV3(
  transport: FrameTransport,
  own: {deviceId: string; privateKey: string},
  binding: CommittedPqV3Binding,
): Promise<SealedSession> {
  const staticKey = loadStaticP256(own.privateKey);
  if (staticKey.getPublicKey().toString('base64url') !== binding.clientP256) {
    throw Object.assign(new Error('Version 3 device key does not match committed binding.'), {code: 'PAIRING_FAILED'});
  }
  const kem = generateHybridKem();
  if (!kem) {
    throw Object.assign(new Error('Post-quantum ML-KEM-768 is unavailable on this runtime.'), {code: 'UPDATE_REQUIRED'});
  }
  const ephemeral = createECDH('prime256v1');
  ephemeral.generateKeys();
  const isLocal = JSON.parse(binding.scope)[0] === 'local';
  const clientHello = Buffer.from(JSON.stringify({
    type: 'hello',
    v: 3,
    mode: 'resume',
    accountId: binding.accountId,
    deviceId: binding.deviceId,
    phonePub: binding.clientP256,
    mlDsaPub: binding.clientMlDsa,
    ephPub: ephemeral.getPublicKey().toString('base64url'),
    nonce: randomBytes(16).toString('base64url'),
    kemPub: kem.raw.toString('base64url'),
    ...(isLocal ? {scope: 'local'} : {}),
  }));
  transport.send(clientHello);

  const hostHello = await transport.receive(10_000);
  if (hostHello.length > MAX_V3_HANDSHAKE_FRAME) {
    throw Object.assign(new Error('Remote Mac hello exceeds v3 handshake limit.'), {code: 'PAIRING_FAILED'});
  }
  const hostText = hostHello.toString('utf8');
  const theirs = JSON.parse(hostText) as Record<string, unknown>;
  if (theirs.type === 'reject') {
    const reason = String(theirs.reason ?? '');
    if (reason === 'not paired') throw Object.assign(new Error('This Mac is no longer paired with the remote Mac.'), {code: 'PAIRING_REQUIRED'});
    if (reason === 'local only') throw Object.assign(new Error('Local pairing is private-network only.'), {code: 'LOCAL_ONLY'});
    if (reason === 'update required') throw Object.assign(new Error('Remote Mac requires post-quantum resume.'), {code: 'UPDATE_REQUIRED'});
    throw Object.assign(new Error(`Remote Mac rejected v3 handshake: ${reason}`), {code: 'PAIRING_FAILED'});
  }
  if (
    JSON.stringify(theirs) !== hostText
    || Object.keys(theirs).length !== 8
    || theirs.type !== 'hello'
    || theirs.v !== 3
    || theirs.hostId !== binding.hostId
    || theirs.deviceId !== binding.deviceId
    || theirs.mlDsaPub !== binding.hostMlDsa
  ) {
    throw Object.assign(new Error('Remote Mac sent an invalid v3 handshake hello.'), {code: 'PAIRING_FAILED'});
  }

  const hostEph = decodeExactBase64Url(theirs.ephPub, 65, 'Mac ephemeral key');
  decodeExactBase64Url(theirs.nonce, 16, 'Mac nonce');
  const kemCt = decodeExactBase64Url(theirs.kemCt, ML_KEM_768_CIPHERTEXT, 'Mac ML-KEM ciphertext');
  const hostP256 = decodeExactBase64Url(binding.hostP256, 65, 'host P-256 key');
  const clientP256 = decodeExactBase64Url(binding.clientP256, 65, 'client P-256 key');
  ECDH.convertKey(hostEph, 'prime256v1');
  ECDH.convertKey(hostP256, 'prime256v1');

  const clientMsg = remoteIdentityMessage({
    role: 'client',
    clientHello,
    hostHello,
    clientP256,
    hostP256,
    accountId: binding.accountId,
    scope: binding.scope,
    generation: binding.generation,
  });
  const clientSignature = sign(null, clientMsg, binding.clientMlDsaPrivateKey);

  const ephShared = ephemeral.computeSecret(hostEph);
  const staticShared = staticKey.computeSecret(hostP256);
  const kemShared = nodeCrypto.decapsulate(kem.privateKey, kemCt);
  let keys: ReturnType<typeof deriveRemotePqSessionKeys>;
  try {
    keys = deriveRemotePqSessionKeys(ephShared, staticShared, kemShared, clientHello, hostHello);
  } finally {
    ephShared.fill(0);
    staticShared.fill(0);
    kemShared.fill(0);
  }

  const clientProof = createHmac('sha256', keys.confirm).update('client').update(keys.salt).digest('base64url');
  transport.send(Buffer.from(JSON.stringify({
    type: 'auth',
    v: 3,
    proof: clientProof,
    signature: clientSignature.toString('base64url'),
  })));

  const welcomeRaw = await transport.receive(10_000);
  if (welcomeRaw.length > MAX_V3_HANDSHAKE_FRAME) {
    keys.clientToHost.fill(0);
    keys.hostToClient.fill(0);
    keys.confirm.fill(0);
    throw Object.assign(new Error('Remote Mac welcome exceeds v3 limit.'), {code: 'PAIRING_FAILED'});
  }
  const welcomeText = welcomeRaw.toString('utf8');
  const welcome = JSON.parse(welcomeText) as Record<string, unknown>;
  const expectedProof = createHmac('sha256', keys.confirm).update('host').update(keys.salt).digest();
  keys.confirm.fill(0);

  try {
    const receivedProof = decodeExactBase64Url(welcome.proof, 32, 'welcome proof');
    const hostSignature = decodeExactBase64Url(welcome.signature, ML_DSA_65_SIGNATURE, 'host ML-DSA signature');
    const hostMsg = remoteIdentityMessage({
      role: 'host',
      clientHello,
      hostHello,
      clientP256,
      hostP256,
      accountId: binding.accountId,
      scope: binding.scope,
      generation: binding.generation,
    });
    const hostMlDsaKey = mlDsaPublicKey(decodeExactBase64Url(binding.hostMlDsa, ML_DSA_65_PUBLIC_KEY, 'host ML-DSA key'));
    if (
      JSON.stringify(welcome) !== welcomeText
      || Object.keys(welcome).length !== 5
      || welcome.type !== 'welcome'
      || welcome.v !== 3
      || welcome.hostId !== binding.hostId
      || !timingSafeEqual(receivedProof, expectedProof)
      || !verify(null, hostMsg, hostMlDsaKey, hostSignature)
    ) {
      throw Object.assign(new Error('Remote Mac failed v3 authentication.'), {code: 'PAIRING_FAILED'});
    }
    return new SealedSession(
      {hostId: binding.hostId, deviceId: binding.deviceId, accountId: binding.accountId},
      keys.clientToHost,
      keys.hostToClient,
      'client',
      3,
    );
  } catch (error) {
    keys.clientToHost.fill(0);
    keys.hostToClient.fill(0);
    throw error;
  }
}

/** Runs the sealed v2 hybrid resume handshake as a client against a paired Aux Mac peer. */
export async function resumeSealedClient(transport: FrameTransport, own: {deviceId: string; privateKey: string}, mac: StoredPairingMac): Promise<SealedSession> {
  const staticKey = loadStaticP256(own.privateKey);
  const ephemeral = createECDH('prime256v1');
  ephemeral.generateKeys();
  const kem = generateHybridKem();

  const hello = Buffer.from(JSON.stringify({
    type: 'hello',
    v: SEALED_VERSION,
    mode: 'resume',
    ...(mac.local ? {scope: 'local'} : {}),
    accountId: mac.accountId,
    deviceId: own.deviceId,
    phoneName: 'Aux Handoff',
    phonePub: staticKey.getPublicKey().toString('base64url'),
    ephPub: ephemeral.getPublicKey().toString('base64url'),
    nonce: randomBytes(16).toString('base64url'),
    ...(kem ? {kemPub: kem.raw.toString('base64url')} : {}),
  }));
  transport.send(hello);

  const hostHello = await transport.receive(10_000);
  const theirs = JSON.parse(hostHello.toString('utf8')) as Record<string, unknown>;
  if (theirs.type === 'reject') {
    const reason = String(theirs.reason ?? '');
    if (reason === 'not paired') throw Object.assign(new Error('This Mac is no longer paired with the remote Mac.'), {code: 'PAIRING_REQUIRED'});
    if (reason === 'update required') throw Object.assign(new Error('Remote Mac requires post-quantum hybrid key exchange.'), {code: 'UPDATE_REQUIRED'});
    throw Object.assign(new Error(`Remote Mac rejected handshake: ${reason}`), {code: 'PAIRING_FAILED'});
  }
  if (theirs.type !== 'hello' || theirs.v !== SEALED_VERSION || theirs.hostId !== mac.macId || theirs.deviceId !== own.deviceId) {
    throw Object.assign(new Error('Remote Mac sent an invalid handshake hello.'), {code: 'PAIRING_FAILED'});
  }

  let kemShared: Buffer | undefined;
  if (typeof theirs.kemCt === 'string') {
    const ciphertext = Buffer.from(theirs.kemCt, 'base64url');
    if (!kem || ciphertext.length !== ML_KEM_768_CIPHERTEXT) {
      throw Object.assign(new Error('Remote Mac returned an invalid hybrid ciphertext.'), {code: 'PAIRING_FAILED'});
    }
    kemShared = nodeCrypto.decapsulate(kem.privateKey, ciphertext);
  }

  const macPub = Buffer.from(mac.publicKey, 'base64url');
  const theirEph = Buffer.from(String(theirs.ephPub ?? ''), 'base64url');
  ECDH.convertKey(macPub, 'prime256v1');
  ECDH.convertKey(theirEph, 'prime256v1');
  const ephShared = ephemeral.computeSecret(theirEph);
  const staticShared = staticKey.computeSecret(macPub);
  const salt = createHash('sha256').update(hello).update(hostHello).digest();
  const ikm = Buffer.concat([ephShared, staticShared, ...(kemShared ? [kemShared] : [])]);
  let material: Buffer;
  try {
    material = Buffer.from(hkdfSync('sha256', ikm, salt, kemShared ? 'aux remote v2 hybrid keys' : 'aux remote v2 keys', 96));
  } finally {
    ikm.fill(0);
    ephShared.fill(0);
    staticShared.fill(0);
    kemShared?.fill(0);
  }
  const clientToHost = material.subarray(0, 32);
  const hostToClient = material.subarray(32, 64);
  const confirm = material.subarray(64, 96);
  const proof = (side: 'client' | 'host') => createHmac('sha256', confirm).update(side).update(salt).digest();
  transport.send(Buffer.from(JSON.stringify({type: 'auth', proof: proof('client').toString('base64url')})));

  const welcomeRaw = await transport.receive(10_000);
  const welcome = JSON.parse(welcomeRaw.toString('utf8')) as Record<string, unknown>;
  const expected = proof('host');
  const received = Buffer.from(String(welcome.proof ?? ''), 'base64url');
  confirm.fill(0);
  if (welcome.type !== 'welcome' || welcome.v !== SEALED_VERSION || welcome.hostId !== mac.macId
    || received.length !== expected.length || !timingSafeEqual(received, expected)) {
    throw Object.assign(new Error('Remote Mac could not prove its identity.'), {code: 'PAIRING_FAILED'});
  }
  return new SealedSession({hostId: mac.macId, deviceId: own.deviceId, accountId: mac.accountId}, clientToHost, hostToClient, 'client');
}

/** Splits a serialized ThreadHandoffBundle into UTF-8-safe chunks (each <= `chunkSizeBytes`, default 2 MiB)
 * so bundles up to 50 MiB stay strictly under the 8 MiB `direct-peer` sealed frame cap. */
export function splitBundleIntoChunks(bundle: ThreadHandoffBundle, chunkSizeBytes = HANDOFF_CHUNK_RAW_BYTES): HandoffBundleChunk[] {
  const json = JSON.stringify(bundle);
  const raw = Buffer.from(json, 'utf8');
  if (raw.length > MAX_HANDOFF_BUNDLE_BYTES) {
    throw new Error(`Thread handoff bundle exceeds the 50 MiB limit (${(raw.length / (1024 * 1024)).toFixed(1)} MiB).`);
  }
  const digest = createHash('sha256').update(raw).digest('hex');
  const slices: string[] = [];
  for (let offset = 0; offset < raw.length;) {
    let end = Math.min(offset + chunkSizeBytes, raw.length);
    // Avoid splitting multi-byte UTF-8 sequences.
    while (end < raw.length && end > offset && (raw[end]! & 0xc0) === 0x80) end--;
    slices.push(raw.subarray(offset, end).toString('utf8'));
    offset = end;
  }
  return slices.map((data, index) => ({
    handoffId: bundle.handoffId,
    index,
    total: slices.length,
    data,
    totalBytes: raw.length,
    sha256: digest,
  }));
}

async function sealedRpcCall<T>(transport: FrameTransport, session: SealedSession, procedure: string, payload: unknown, timeoutMs = 60_000): Promise<T> {
  const id = randomUUID();
  const header = {ch: 'rpc' as const, id, dir: 'req' as const, path: procedure};
  const frame = session.seal(header, {...header, payload}, MAX_FRAME - 1024);
  transport.send(Buffer.from(JSON.stringify({...header, frame})));
  const raw = await transport.receive(timeoutMs);
  const wire = JSON.parse(raw.toString('utf8')) as {ch: 'rpc' | 'ws'; id: string; dir: string; path: string; frame: string};
  const envelope = session.open({ch: wire.ch, id: wire.id, dir: wire.dir, path: wire.path}, wire.frame) as {
    id: string;
    payload?: T;
    error?: {code?: string; message?: string};
  };
  if (envelope.error) {
    throw Object.assign(new Error(envelope.error.message || 'Remote RPC failed.'), {code: envelope.error.code ?? 'INTERNAL_SERVER_ERROR'});
  }
  return envelope.payload as T;
}

/** Sends a ThreadHandoffBundle over an already-authenticated `SealedSession`, automatically chunking bundles >2 MiB. */
export async function sendSealedHandoffBundle(
  transport: FrameTransport,
  session: SealedSession,
  bundle: ThreadHandoffBundle,
  options?: {remotePath?: string; chunkSizeBytes?: number},
): Promise<{handoffId: string; sessionId: string; cwd?: string}> {
  const chunkSize = options?.chunkSizeBytes ?? HANDOFF_CHUNK_RAW_BYTES;
  const serializedBytes = Buffer.byteLength(JSON.stringify(bundle), 'utf8');
  if (serializedBytes <= chunkSize) {
    return sealedRpcCall(transport, session, 'chats.receiveHandoff', {
      bundle,
      ...(options?.remotePath ? {targetCwd: options.remotePath} : {}),
    });
  }
  const chunks = splitBundleIntoChunks(bundle, chunkSize);
  let lastReply: {handoffId: string; sessionId?: string; cwd?: string; complete?: boolean} | undefined;
  for (const chunk of chunks) {
    lastReply = await sealedRpcCall(transport, session, 'chats.receiveHandoff', {
      chunk,
      ...(options?.remotePath ? {targetCwd: options.remotePath} : {}),
    });
  }
  if (!lastReply?.sessionId) {
    throw new Error('Remote Mac did not finalize chunked thread handoff.');
  }
  return {
    handoffId: lastReply.handoffId,
    sessionId: lastReply.sessionId,
    ...(lastReply.cwd ? {cwd: lastReply.cwd} : {}),
  };
}

export function candidatesForPairedMac(hostKey: string, mac: StoredPairingMac, relayOrigin = 'https://relay.withaux.com'): RouteCandidate[] {
  const candidates: RouteCandidate[] = [];
  if (mac.direct?.port && Array.isArray(mac.direct.hosts)) {
    for (const host of mac.direct.hosts) {
      const route = classifyRouteAddress(host);
      candidates.push({route, endpoint: `${host}:${mac.direct.port}`, host, port: mac.direct.port});
    }
  }
  if (mac.tailscaleUrl) {
    let wsUrl: string;
    try {
      const parsed = new URL(mac.tailscaleUrl);
      parsed.protocol = parsed.protocol === 'http:' || parsed.protocol === 'ws:' ? 'ws:' : 'wss:';
      if (!parsed.pathname || parsed.pathname === '/') parsed.pathname = '/remote/sealed';
      wsUrl = parsed.toString();
    } catch {
      wsUrl = mac.tailscaleUrl.replace(/^http/i, 'ws').replace(/\/$/, '') + '/remote/sealed';
    }
    candidates.push({route: 'tailscale', endpoint: wsUrl});
  }
  if (!mac.local) {
    candidates.push({route: 'relay', endpoint: `${relayOrigin.replace(/^http/i, 'ws').replace(/\/$/, '')}/remote/hosts/${encodeURIComponent(hostKey)}/v2`});
  }
  return candidates;
}

export function createPairedPeerClient(options: {
  pairingsPath?: string;
  relayOrigin?: string;
  failover?: RouteFailoverManager;
  failoverFor?: (accountId: number) => RouteFailoverManager;
  relayBearerToken?: (accountId: number) => Promise<string | undefined>;
} = {}): PairedHostTransport {
  const pairingsPath = options.pairingsPath ?? path.join(homedir(), '.aux', 'cli', 'pairings.json');
  const relayOrigin = options.relayOrigin ?? 'https://relay.withaux.com';

  async function withSealedPeer<T>(
    accountId: number,
    hostId: string,
    work: (transport: FrameTransport, session: SealedSession) => Promise<T>,
  ): Promise<T> {
    const pairings = readPairings(pairingsPath);
    const mac = pairings?.macs?.[hostId];
    if (!pairings || !mac) {
      throw Object.assign(new Error('This Mac is not paired with that remote host.'), {code: 'PAIRING_REQUIRED'});
    }
    const v3Binding = loadCommittedPqV3Binding(pairingsPath, hostId, pairings, mac);
    const candidates = candidatesForPairedMac(hostId, mac, relayOrigin);
    const dialAndAuth = async (candidate: RouteCandidate) => {
      let transport: FrameTransport;
      if (candidate.route === 'relay') {
        const token = await options.relayBearerToken?.(accountId);
        if (!token) throw Object.assign(new Error('Sign in to Aux to reach this host over the relay.'), {code: 'RELAY_UNAVAILABLE'});
        transport = await dialWebSocketFrames(candidate.endpoint, {authorization: `Bearer ${token}`});
      } else if (candidate.endpoint.startsWith('ws://') || candidate.endpoint.startsWith('wss://')) {
        transport = await dialWebSocketFrames(candidate.endpoint);
      } else {
        transport = await dialTcpFrames(candidate.host!, candidate.port!);
      }
      try {
        const session = v3Binding
          ? await resumeSealedClientV3(transport, pairings, v3Binding)
          : await resumeSealedClient(transport, pairings, mac);
        return {transport, session};
      } catch (error) {
        transport.close();
        throw error;
      }
    };

    const activeFailover = options.failoverFor?.(accountId) ?? options.failover;
    const connected = activeFailover
      ? (await activeFailover.connectWithFailover(hostId, candidates, dialAndAuth, {localOnly: mac.local === true})).connection
      : await (async () => {
        let lastError: unknown;
        for (const candidate of candidates) {
          try { return await dialAndAuth(candidate); } catch (error) { lastError = error; }
        }
        throw lastError ?? new Error('Could not reach paired host.');
      })();

    try {
      return await work(connected.transport, connected.session);
    } finally {
      connected.transport.close();
    }
  }

  return {
    listTargets(): HandoffTarget[] {
      const pairings = readPairings(pairingsPath);
      if (!pairings?.macs) return [];
      return Object.entries(pairings.macs).map(([hostId, mac]) => {
        const candidates = candidatesForPairedMac(hostId, mac, relayOrigin);
        const primaryRoute = candidates[0]?.route ?? 'relay';
        return {
          id: hostId,
          kind: 'paired-host',
          name: mac.name,
          detail: mac.local ? 'Private network' : 'Paired Aux host',
          available: true,
          route: primaryRoute,
        };
      });
    },
    sendBundle(accountId, hostId, bundle, opts) {
      return withSealedPeer(accountId, hostId, (transport, session) =>
        sendSealedHandoffBundle(transport, session, bundle, opts),
      );
    },
    rollbackRemote(accountId, hostId, handoffId) {
      return withSealedPeer(accountId, hostId, (transport, session) =>
        sealedRpcCall(transport, session, 'chats.rollbackHandoff', {handoffId}),
      );
    },
  };
}
