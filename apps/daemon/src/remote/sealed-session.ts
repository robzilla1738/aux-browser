import {createCipheriv, createDecipheriv, createECDH, createHash, createHmac, createPublicKey, ECDH, encapsulate, hkdfSync, randomBytes, timingSafeEqual, type KeyObject} from 'node:crypto';

export const SEALED_VERSION = 2;
export const SEALED_TAG_BYTES = 16;
/** Base64url ciphertext length (unpadded) for a plaintext of `rawBytes` bytes. */
export const sealedEncodedBytes = (rawBytes: number) => Math.ceil((rawBytes + SEALED_TAG_BYTES) * 4 / 3);
/** HKDF info: the P-256-only schedule keeps its label so every older phone and CLI still agrees; a hybrid one (ML-KEM-768
 * secret in the input) has its own, so the two schedules never yield the same keys. */
const KEY_INFO = 'aux remote v2 keys', HYBRID_KEY_INFO = 'aux remote v2 hybrid keys';
/** ML-KEM-768 sizes (FIPS 203): the encapsulation key a client's hello carries (`kemPub`), the ciphertext the Mac's hello
 * answers with (`kemCt`), and the shared secret. */
export const ML_KEM_768 = {publicKey: 1184, ciphertext: 1088, secret: 32} as const;
/** Whether the Mac refuses a hello without `kemPub`. True since the hybrid phone build (1.0.12) went public on
 * November 30, 2026: a phone older than 1.0.12 and a CLI on Node before 24.7 are told to update (portable CLI 1.3.0 and
 * its Linux binaries send the key). */
export const REQUIRE_HYBRID = true;

export type PublicIdentity = {id: string; publicKey: Buffer};
export type PrivateIdentity = PublicIdentity & {privateKey: Buffer};
export type Route = {hostId: string; deviceId: string; accountId: number};
export type Header = {ch: 'rpc' | 'ws'; id: string; dir: string; path: string};

const key = (privateKey?: Uint8Array) => {
  const ecdh = createECDH('prime256v1');
  if (privateKey) ecdh.setPrivateKey(privateKey);
  else ecdh.generateKeys();
  const scalar = ecdh.getPrivateKey();
  return {
    privateKey: Buffer.concat([Buffer.alloc(32 - scalar.length), scalar]),
    publicKey: ecdh.getPublicKey(undefined, 'uncompressed'),
    agree: (publicKey: Uint8Array) => ecdh.computeSecret(publicKey),
  };
};

export function newIdentity(id: string): PrivateIdentity {
  const pair = key();
  return {id, privateKey: pair.privateKey, publicKey: pair.publicKey};
}

export function identityFromPrivate(id: string, privateKey: Uint8Array): PrivateIdentity {
  if (privateKey.length !== 32) throw new Error('Invalid P-256 private key');
  const pair = key(privateKey);
  return {id, privateKey: pair.privateKey, publicKey: pair.publicKey};
}

export function validatePublicKey(publicKey: Uint8Array): Buffer {
  if (publicKey.length !== 65 || publicKey[0] !== 4) throw new Error('Invalid P-256 public key');
  return ECDH.convertKey(publicKey, 'prime256v1', undefined, undefined, 'uncompressed') as Buffer;
}

export type HandshakeKeys = {clientToHost: Buffer; hostToClient: Buffer; confirm: Buffer; salt: Buffer};

/** Exact transcript bytes bind the two ephemeral keys, the approved static identities and, when the hellos carry them, the
 * ML-KEM key and ciphertext. Input key material: ECDH(ephemeral) ‖ ECDH(static) ‖ ML-KEM secret (hybrid) ‖ invitation
 * secret (pairing), each 32 bytes; a hybrid schedule uses HYBRID_KEY_INFO. */
export function deriveHandshakeKeys(ephemeralShared: Uint8Array, staticShared: Uint8Array, clientHello: Uint8Array, hostHello: Uint8Array, secret?: Uint8Array, kemShared?: Uint8Array): HandshakeKeys {
  const salt = createHash('sha256').update(clientHello).update(hostHello).digest();
  const input = Buffer.concat([ephemeralShared, staticShared, ...(kemShared ? [kemShared] : []), ...(secret ? [secret] : [])]);
  let material: Buffer;
  try { material = Buffer.from(hkdfSync('sha256', input, salt, kemShared ? HYBRID_KEY_INFO : KEY_INFO, 96)); }
  finally { input.fill(0); }
  return {clientToHost: material.subarray(0, 32), hostToClient: material.subarray(32, 64), confirm: material.subarray(64, 96), salt};
}

/** A hello's `kemPub`: unpadded base64url, in its one canonical spelling, of a 1184-byte key that ML-KEM-768 accepts as an
 * encapsulation key (OpenSSL's import runs FIPS 203's length and modulus checks). Anything else fails the handshake. */
export function kemPublicKey(text: unknown): KeyObject {
  const bytes = typeof text === 'string' && /^[A-Za-z0-9_-]+$/.test(text) ? Buffer.from(text, 'base64url') : undefined;
  if (!bytes || bytes.length !== ML_KEM_768.publicKey || bytes.toString('base64url') !== text) throw new Error('Invalid ML-KEM-768 key');
  try { return createPublicKey({key: bytes, format: 'raw-public', asymmetricKeyType: 'ml-kem-768'}); }
  catch { throw new Error('Invalid ML-KEM-768 key'); }
}

export function confirmation(keys: HandshakeKeys, side: 'client' | 'host'): Buffer {
  return createHmac('sha256', keys.confirm).update(side).update(keys.salt).digest();
}

export function verifyConfirmation(keys: HandshakeKeys, side: 'client' | 'host', proof: Uint8Array): boolean {
  const expected = confirmation(keys, side);
  return proof.length === expected.length && timingSafeEqual(expected, proof);
}

/** A hello without `kemPub` while REQUIRE_HYBRID is on: the device is told to update (direct-peer.ts `UPDATE_REQUIRED`). */
export class HybridRequired extends Error {
  constructor() { super('This Mac requires the hybrid key exchange'); }
}

/** The Mac's answer to `clientHello`, the exact bytes received. With `kem` (the hello's `kemPub`) it encapsulates to it and
 * answers with `kemCt`; without, it answers as every Mac before did, unless `requireHybrid`. `pqUpgrade` (hybrid only) tells
 * the device this session takes the post-quantum migration (pq-admission.ts); in the hello, both sides' keys are derived
 * over it, so nothing between can add or remove it. The agreed secrets are wiped once the keys are derived. */
export function hostHandshake(host: PrivateIdentity, phone: PublicIdentity, clientHello: Uint8Array, phoneEphemeral: Uint8Array,
  {secret, kem, requireHybrid = REQUIRE_HYBRID, pqUpgrade = false}: {secret?: Uint8Array | undefined; kem?: KeyObject | undefined; requireHybrid?: boolean | undefined; pqUpgrade?: boolean} = {}) {
  if (!kem && requireHybrid) throw new HybridRequired();
  const ephemeral = key(), sealedKem = kem && encapsulate(kem);
  const hostHello = Buffer.from(JSON.stringify({type: 'hello', v: SEALED_VERSION, hostId: host.id, deviceId: phone.id,
    ephPub: ephemeral.publicKey.toString('base64url'), nonce: randomBytes(16).toString('base64url'),
    ...sealedKem ? {kemCt: sealedKem.ciphertext.toString('base64url'), ...pqUpgrade ? {pqUpgrade: true} : {}} : {}}));
  const ephemeralShared = ephemeral.agree(validatePublicKey(phoneEphemeral)), staticShared = key(host.privateKey).agree(validatePublicKey(phone.publicKey));
  try { return {hostHello, keys: deriveHandshakeKeys(ephemeralShared, staticShared, clientHello, hostHello, secret, sealedKem?.sharedKey)}; }
  finally { for (const each of [ephemeralShared, staticShared, sealedKem?.sharedKey]) each?.fill(0); }
}

/** Every frame has a fresh implicit nonce; replay, reordering and route substitution fail closed. */
export class SealedSession {
  #sendCounter = 0n;
  #receiveCounter = 0n;
  readonly route: Route;
  readonly #sendKey: Buffer;
  readonly #receiveKey: Buffer;
  readonly #role: 'client' | 'host';
  readonly #version: 2 | 3;
  constructor(route: Route, sendKey: Buffer, receiveKey: Buffer, role: 'client' | 'host', version: 2 | 3 = SEALED_VERSION) {
    if (sendKey.length !== 32 || receiveKey.length !== 32) throw new Error('Invalid sealed-session key');
    this.route = route;
    this.#sendKey = sendKey;
    this.#receiveKey = receiveKey;
    this.#role = role;
    this.#version = version;
  }

  /** The counter the next sealed frame uses, and the one the next opened frame must use. */
  get sent() { return this.#sendCounter; }
  get received() { return this.#receiveCounter; }

  /** Moves both counters on, never back (reattach.ts): a frame lost with a transport is skipped, never sealed or opened
   * under a counter already used. */
  resume(sent: bigint, received: bigint) {
    if (sent < this.#sendCounter || received < this.#receiveCounter || sent >= 2n ** 64n || received >= 2n ** 64n)
      throw new Error('Sealed-session counters only move forward');
    this.#sendCounter = sent;
    this.#receiveCounter = received;
  }

  /** Zeroes both keys: nothing seals or opens with this session again. */
  wipe() {
    this.#sendKey.fill(0);
    this.#receiveKey.fill(0);
    this.#sendCounter = this.#receiveCounter = 2n ** 64n;
  }

  #nonce(counter: bigint): Buffer {
    if (counter >= 2n ** 64n) throw new Error('Sealed-session counter exhausted');
    const nonce = Buffer.alloc(12);
    nonce.writeBigUInt64BE(counter, 4);
    return nonce;
  }

  #aad(header: Header, direction: 'client' | 'host'): Buffer {
    if (!header.path || !header.id || !header.dir) throw new Error('Incomplete sealed-session header');
    return Buffer.from(JSON.stringify([this.#version, this.route.hostId, this.route.deviceId, this.route.accountId,
      direction, header.ch, header.id, header.dir, header.path]));
  }

  seal(header: Header, payload: unknown, maxEncodedBytes = Infinity): string {
    const bytes = Buffer.from(JSON.stringify(payload));
    // Base64url has no padding. A refused reply must leave the next nonce available.
    if (sealedEncodedBytes(bytes.length) > maxEncodedBytes)
      throw Object.assign(new Error('The Mac response is too large.'), {code: 'PAYLOAD_TOO_LARGE'});
    const cipher = createCipheriv('chacha20-poly1305', this.#sendKey, this.#nonce(this.#sendCounter), {authTagLength: SEALED_TAG_BYTES});
    cipher.setAAD(this.#aad(header, this.#role));
    const frame = Buffer.concat([cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
    this.#sendCounter++;
    return frame.toString('base64url');
  }

  open(header: Header, frame: string): unknown {
    if (!/^[A-Za-z0-9_-]+$/.test(frame)) throw new Error('Malformed sealed-session frame');
    const bytes = Buffer.from(frame, 'base64url');
    if (bytes.length < SEALED_TAG_BYTES) throw new Error('Sealed-session frame is too short');
    const decipher = createDecipheriv('chacha20-poly1305', this.#receiveKey, this.#nonce(this.#receiveCounter), {authTagLength: SEALED_TAG_BYTES});
    decipher.setAAD(this.#aad(header, this.#role === 'host' ? 'client' : 'host'));
    decipher.setAuthTag(bytes.subarray(-SEALED_TAG_BYTES));
    let opened: Buffer;
    try { opened = Buffer.concat([decipher.update(bytes.subarray(0, -SEALED_TAG_BYTES)), decipher.final()]); }
    catch { throw new Error('Sealed-session authentication failed'); }
    this.#receiveCounter++;
    return JSON.parse(opened.toString('utf8')) as unknown;
  }
}
