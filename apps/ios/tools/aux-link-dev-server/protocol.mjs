// Aux Link v1 wire protocol: framing, key schedule and the encrypted channel.
// This protocol runs against the local fixture server. Production devices use Remote Control.
import crypto from 'node:crypto';

export const VERSION = 1;
export const DEFAULT_PORT = 21530;
export const SERVICE_TYPE = '_aux-link._tcp';
export const MAX_FRAME = 8 * 1024 * 1024;
export const HKDF_INFO = 'aux-link v1 keys';
export const TAG_LENGTH = 16;

export const b64u = {
  encode: (bytes) => Buffer.from(bytes).toString('base64url'),
  decode: (text, expectedLength) => {
    if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*={0,2}$/.test(text)) throw new Error('not base64url');
    const bytes = Buffer.from(text, 'base64url');
    if (expectedLength !== undefined && bytes.length !== expectedLength) {
      throw new Error(`expected ${expectedLength} bytes, got ${bytes.length}`);
    }
    return bytes;
  },
};

export function encodeFrame(payload) {
  const body = Buffer.from(payload);
  if (body.length === 0 || body.length > MAX_FRAME) throw new Error(`bad frame length ${body.length}`);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

export class FrameDecoder {
  #buffer = Buffer.alloc(0);

  /** Returns every complete frame in the stream so far. Throws on a length of 0 or over MAX_FRAME. */
  push(chunk) {
    this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : Buffer.from(chunk);
    const frames = [];
    while (this.#buffer.length >= 4) {
      const length = this.#buffer.readUInt32BE(0);
      if (length === 0 || length > MAX_FRAME) throw new Error(`bad frame length ${length}`);
      if (this.#buffer.length < 4 + length) break;
      frames.push(this.#buffer.subarray(4, 4 + length));
      this.#buffer = this.#buffer.subarray(4 + length);
    }
    return frames;
  }
}

/** A P-256 key pair. `privateKey` is the 32-byte scalar, `publicKey` the 65-byte X9.63 point. */
export function keyPair(privateKey) {
  const ecdh = crypto.createECDH('prime256v1');
  if (privateKey) ecdh.setPrivateKey(Buffer.from(privateKey));
  else ecdh.generateKeys();
  const scalar = ecdh.getPrivateKey();
  return {
    privateKey: Buffer.concat([Buffer.alloc(32 - scalar.length), scalar]),
    publicKey: ecdh.getPublicKey(null, 'uncompressed'),
    agree: (peerPublicKey) => ecdh.computeSecret(Buffer.from(peerPublicKey)),
  };
}

export function deriveKeys({ ephemeralShared, staticShared, secret, clientHello, serverHello }) {
  const ikm = Buffer.concat([ephemeralShared, staticShared, ...(secret ? [secret] : [])]);
  const salt = crypto.createHash('sha256').update(clientHello).update(serverHello).digest();
  const okm = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, HKDF_INFO, 96));
  return {
    c2s: okm.subarray(0, 32),
    s2c: okm.subarray(32, 64),
    confirm: okm.subarray(64, 96),
    salt,
  };
}

export function proof(confirmKey, label, salt) {
  return crypto.createHmac('sha256', confirmKey).update(label).update(salt).digest();
}

export function nonceFor(counter) {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64BE(BigInt(counter), 4);
  return nonce;
}

export function seal(key, counter, plaintext) {
  const cipher = crypto.createCipheriv('chacha20-poly1305', key, nonceFor(counter), { authTagLength: TAG_LENGTH });
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

export function open(key, counter, frame) {
  if (frame.length < TAG_LENGTH) throw new Error('frame shorter than its tag');
  const decipher = crypto.createDecipheriv('chacha20-poly1305', key, nonceFor(counter), { authTagLength: TAG_LENGTH });
  decipher.setAuthTag(frame.subarray(frame.length - TAG_LENGTH));
  return Buffer.concat([decipher.update(frame.subarray(0, frame.length - TAG_LENGTH)), decipher.final()]);
}

/** One direction-aware encrypted channel. Counters are implicit, so a replayed or reordered frame fails to open. */
export class SecureChannel {
  #sendKey; #receiveKey; #sendCounter = 0n; #receiveCounter = 0n;

  constructor(sendKey, receiveKey) {
    this.#sendKey = sendKey;
    this.#receiveKey = receiveKey;
  }

  seal(plaintext) {
    return seal(this.#sendKey, this.#sendCounter++, Buffer.from(plaintext));
  }

  open(frame) {
    const plaintext = open(this.#receiveKey, this.#receiveCounter, frame);
    this.#receiveCounter++;
    return plaintext;
  }

  sealJSON(value) {
    return this.seal(JSON.stringify(value));
  }

  openJSON(frame) {
    return JSON.parse(this.open(frame).toString('utf8'));
  }
}

/** ISO-8601 in UTC without fractional seconds, the form both sides emit. */
export function isoDate(date = new Date()) {
  return new Date(date).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function invitationURL({ macID, name, publicKey, secret, hosts, port }) {
  const query = [
    ['v', String(VERSION)],
    ['id', macID],
    ['name', name],
    ['pk', b64u.encode(publicKey)],
    ['s', b64u.encode(secret)],
    ['h', hosts.join(',')],
    ['p', String(port)],
  ].map(([key, value]) => `${key}=${encodeURIComponent(value)}`);
  return `auxlink://pair?${query.join('&')}`;
}

export function parseInvitation(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'auxlink:' || parsed.hostname !== 'pair') throw new Error('not an auxlink://pair URL');
  const q = parsed.searchParams;
  const version = Number(q.get('v'));
  if (version !== VERSION) throw new Error(`unsupported version ${q.get('v')}`);
  return {
    version,
    macID: q.get('id'),
    name: q.get('name'),
    publicKey: b64u.decode(q.get('pk'), 65),
    secret: b64u.decode(q.get('s'), 32),
    hosts: (q.get('h') ?? '').split(',').map((h) => h.trim()).filter(Boolean),
    port: Number(q.get('p') ?? DEFAULT_PORT),
  };
}
