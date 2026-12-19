
export const DSA = 'ML-DSA-65', KEM = 'ML-KEM-768';
export const SIGNATURE_BYTES = 3309, DSA_SPKI_BYTES = 1974, KEM_SPKI_BYTES = 1206, KEM_CIPHERTEXT_BYTES = 1088;
export const NONCE_BYTES = 32, ID_BYTES = 16, CHUNK_BYTES = 65536;
/** The Worker takes an offer's ciphertext for this long after signing it (by its own clock). */
export const OFFER_LIFETIME_MS = 60_000;
/** The longest body a request or response may declare: 2^53 - 1, so no product limit lives here. */
export const MAX_BODY_BYTES = Number.MAX_SAFE_INTEGER;
const MAX_HEAD_BYTES = 256 * 1024;
export const PRODUCTION_AUDIENCES = ['api.withaux.com', 'relay.withaux.com'] as const;

const utf8 = new TextEncoder(), strict = new TextDecoder('utf-8', {fatal: true});
const domain = (text: string) => utf8.encode(`${text}\0`);
const SIGNER = domain('Aux service signer v2'), OFFER = domain('Aux service offer v1'), UNSTARTED = domain('Aux service unstarted v1');
const SESSION_INFO = domain('Aux service session v1'), REQUEST_INFO = domain('Aux service request v1'), RESPONSE_INFO = domain('Aux service response v1');
const FRAME = domain('Aux service frame v2'), REQUEST_HEAD = domain('Aux service request head v1'), RESPONSE_HEAD = domain('Aux service response head v1');
// DER prefixes of the only SPKI wrappers accepted: SEQUENCE { AlgorithmIdentifier { OID }, BIT STRING }.
const KEM_SPKI_PREFIX = Uint8Array.of(0x30, 0x82, 0x04, 0xb2, 0x30, 0x0b, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x04, 0x02, 0x03, 0x82, 0x04, 0xa1, 0x00);
const DSA_SPKI_PREFIX = Uint8Array.of(0x30, 0x82, 0x07, 0xb2, 0x30, 0x0b, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x03, 0x12, 0x03, 0x82, 0x07, 0xa1, 0x00);

/** Bytes in an ArrayBuffer, as WebCrypto and fetch take them. */
export type Bytes = Uint8Array<ArrayBuffer>;

/** WebCrypto with the FIPS 203 operations, which TypeScript's DOM library does not describe yet. */
export type Subtle = SubtleCrypto & {
  encapsulateBits(algorithm: string, key: CryptoKey): Promise<{sharedKey: ArrayBuffer; ciphertext: ArrayBuffer}>;
  decapsulateBits(algorithm: string, key: CryptoKey, ciphertext: BufferSource): Promise<ArrayBuffer>;
  generateKey(algorithm: {name: typeof KEM}, extractable: boolean, usages: ('encapsulateBits' | 'decapsulateBits')[]): Promise<CryptoKeyPair>;
  importKey(format: 'spki', keyData: BufferSource, algorithm: {name: typeof KEM}, extractable: boolean, usages: 'encapsulateBits'[]): Promise<CryptoKey>;
};

export class ChannelFormatError extends Error {
  override name = 'ChannelFormatError';
}
const fail = (what: string): never => { throw new ChannelFormatError(`Invalid ${what}`); };

export const concat = (...parts: Bytes[]) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
};
const u8 = (value: number) => Uint8Array.of(value);
const u16 = (value: number) => (value >= 0 && value <= 0xffff && Number.isInteger(value) ? Uint8Array.of(value >> 8, value & 0xff) : fail('16-bit length'));
const u32 = (value: number) => {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) fail('32-bit value');
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
};
const u64 = (value: number) => {
  if (!Number.isSafeInteger(value) || value < 0) fail('64-bit value');
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value));
  return out;
};
const exact = (value: Bytes, length: number, what: string) => (value instanceof Uint8Array && value.length === length ? value : fail(what));
const sized = (value: Bytes) => concat(u16(value.length), value);
export const equalBytes = (a: Bytes, b: Bytes) => {
  if (a.length !== b.length) return false;
  let different = 0;
  for (let i = 0; i < a.length; i++) different |= a[i]! ^ b[i]!;
  return different === 0;
};

/** Reads one encoded value front to back; `end()` refuses trailing bytes. */
export class Reader {
  #at = 0;
  readonly #bytes: Bytes;
  constructor(bytes: Bytes) { this.#bytes = bytes; }
  take(length: number) {
    if (this.#at + length > this.#bytes.length) fail('truncated value');
    return this.#bytes.slice(this.#at, this.#at += length);
  }
  u8() { return this.take(1)[0]!; }
  u16() { const b = this.take(2); return (b[0]! << 8) | b[1]!; }
  u32() { const b = this.take(4); return new DataView(b.buffer).getUint32(0); }
  u64() {
    const value = new DataView(this.take(8).buffer).getBigUint64(0);
    return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : fail('64-bit value');
  }
  sized() { return this.take(this.u16()); }
  text() { try { return strict.decode(this.sized()); } catch { return fail('text'); } }
  magic(expected: Bytes, what: string) { if (!equalBytes(this.take(expected.length), expected)) fail(what); }
  end() { if (this.#at !== this.#bytes.length) fail('trailing bytes'); }
}

export function base64url(bytes: Bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
export function fromBase64url(text: string) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) fail('base64url');
  let bytes: Bytes;
  try { bytes = Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0)); } catch { return fail('base64url'); }
  return base64url(bytes) === text ? bytes : fail('base64url');
}

const rawOf = (spki: Bytes, prefix: Bytes, length: number, what: string) => {
  exact(spki, prefix.length + length, what);
  return equalBytes(spki.subarray(0, prefix.length), prefix) ? spki.slice(prefix.length) : fail(what);
};
/** The FIPS 204 public key inside an ML-DSA-65 SPKI, for a client whose crypto takes raw keys (iOS CryptoKit). */
export const mlDsaRawFromSpki = (spki: Bytes) => rawOf(spki, DSA_SPKI_PREFIX, 1952, 'ML-DSA-65 SPKI');
export const mlKemRawFromSpki = (spki: Bytes) => rawOf(spki, KEM_SPKI_PREFIX, 1184, 'ML-KEM-768 SPKI');
export const mlDsaSpkiFromRaw = (raw: Bytes) => concat(DSA_SPKI_PREFIX, exact(raw, 1952, 'ML-DSA-65 key'));
export const mlKemSpkiFromRaw = (raw: Bytes) => concat(KEM_SPKI_PREFIX, exact(raw, 1184, 'ML-KEM-768 key'));

// ---- audiences ----------------------------------------------------------------------------------------------------

/** What a signer names for a service address: the bare host for Aux's two production hosts, else the exact
 * canonical origin and path prefix (`https://dev-cloud.withaux.com`, `http://127.0.0.1:8787/team`). */
export function audienceOf(base: string) {
  const url = new URL(base);
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.search || url.hash) fail('service address');
  const canonical = `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  return url.protocol === 'https:' && url.pathname === '/' && (PRODUCTION_AUDIENCES as readonly string[]).includes(url.hostname) ? url.hostname : canonical;
}
const validAudience = (value: string) => {
  try { return value.length > 0 && value.length <= 512 && ((PRODUCTION_AUDIENCES as readonly string[]).includes(value) || audienceOf(value) === value); } catch { return false; }
};
const SIGNER_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

// ---- delegation: the root's signature over an online signer ---------------------------------------------------------

export type Delegation = {signerId: string; epoch: number; notAfter: number; audiences: string[]; signerSpki: Bytes};

export function encodeDelegation({signerId, epoch, notAfter, audiences, signerSpki}: Delegation) {
  if (!SIGNER_ID.test(signerId) || !Number.isSafeInteger(epoch) || epoch < 1 || !Number.isSafeInteger(notAfter) || notAfter < 1) fail('delegation');
  if (!Array.isArray(audiences) || audiences.length < 1 || audiences.length > 16 || new Set(audiences).size !== audiences.length || !audiences.every(validAudience)) fail('delegation audiences');
  mlDsaRawFromSpki(signerSpki);
  return concat(SIGNER, sized(utf8.encode(signerId)), u64(epoch), u64(notAfter), u8(audiences.length), ...audiences.map(each => sized(utf8.encode(each))), signerSpki);
}
export function decodeDelegation(bytes: Bytes): Delegation {
  const read = new Reader(bytes);
  read.magic(SIGNER, 'delegation');
  const signerId = read.text(), epoch = read.u64(), notAfter = read.u64(), count = read.u8();
  const audiences = Array.from({length: count}, () => read.text());
  const delegation = {signerId, epoch, notAfter, audiences, signerSpki: read.take(DSA_SPKI_BYTES)};
  read.end();
  return equalBytes(encodeDelegation(delegation), bytes) ? delegation : fail('delegation encoding');
}

// ---- offer: the signer's key for one client nonce -------------------------------------------------------------------

export type Offer = {audience: string; clientNonce: Bytes; serverNonce: Bytes; offerId: Bytes; epoch: number; expiresAt: number; signerId: string; kemSpki: Bytes};

export function encodeOffer({audience, clientNonce, serverNonce, offerId, epoch, expiresAt, signerId, kemSpki}: Offer) {
  if (!validAudience(audience) || !SIGNER_ID.test(signerId) || !Number.isSafeInteger(epoch) || epoch < 1) fail('offer');
  mlKemRawFromSpki(kemSpki);
  return concat(OFFER, sized(utf8.encode(audience)), exact(clientNonce, NONCE_BYTES, 'client nonce'), exact(serverNonce, NONCE_BYTES, 'server nonce'),
    exact(offerId, ID_BYTES, 'offer ID'), u64(epoch), u64(expiresAt), sized(utf8.encode(signerId)), kemSpki);
}
export function decodeOffer(bytes: Bytes): Offer {
  const read = new Reader(bytes);
  read.magic(OFFER, 'offer');
  const offer = {audience: read.text(), clientNonce: read.take(NONCE_BYTES), serverNonce: read.take(NONCE_BYTES), offerId: read.take(ID_BYTES),
    epoch: read.u64(), expiresAt: read.u64(), signerId: read.text(), kemSpki: read.take(KEM_SPKI_BYTES)};
  read.end();
  return equalBytes(encodeOffer(offer), bytes) ? offer : fail('offer encoding');
}

/** The answer to `GET <base>/pq/offer`: the delegation and its root signature, the offer and the signer's signature. */
export type SignedBundle = {delegation: Bytes; delegationSignature: Bytes; signed: Bytes; signature: Bytes};
export const encodeBundle = ({delegation, delegationSignature, signed, signature}: SignedBundle) =>
  concat(sized(delegation), exact(delegationSignature, SIGNATURE_BYTES, 'root signature'), sized(signed), exact(signature, SIGNATURE_BYTES, 'signature'));
export function decodeBundle(bytes: Bytes): SignedBundle {
  const read = new Reader(bytes);
  const bundle = {delegation: read.sized(), delegationSignature: read.take(SIGNATURE_BYTES), signed: read.sized(), signature: read.take(SIGNATURE_BYTES)};
  read.end();
  return bundle;
}

/** What the signer signs when a request it was sent never started: the client may then send it again on a new session. */
export const encodeUnstarted = (audience: string, offerId: Bytes, requestId: Bytes) =>
  validAudience(audience) ? concat(UNSTARTED, sized(utf8.encode(audience)), exact(offerId, ID_BYTES, 'offer ID'), exact(requestId, ID_BYTES, 'request ID')) : fail('audience');

// ---- verification: what a client checks before any private byte leaves it --------------------------------------------

export class ServiceTrustError extends TypeError {
  override name = 'ServiceTrustError';
}
const untrusted = (why: string): never => { throw new ServiceTrustError(`The Aux service's post-quantum identity could not be verified: ${why}.`); };
/** A delegation from the pinned root that is older than one this device already took. It is never accepted, but it is no
 * impostor either: while a rotation rolls out, some of the service's locations still run the older signer. Nothing private
 * was sent, so a client treats it as a dropped connection and its caller retries as it always has. */
export class OlderSignerError extends Error {
  override name = 'OlderSignerError';
}

const verifyKey = (subtle: Subtle, spki: Bytes) => subtle.importKey('spki', spki, {name: DSA}, false, ['verify']);
const signedBy = (subtle: Subtle, key: CryptoKey, signature: Bytes, bytes: Bytes) =>
  subtle.verify({name: DSA}, key, exact(signature, SIGNATURE_BYTES, 'signature'), bytes);

/** A delegation the pinned root signed, for this audience, at or above the epoch floor and not yet expired. */
export async function verifyDelegation(subtle: Subtle, rootSpki: Bytes, bundle: SignedBundle, {audience, minimumEpoch, now}: {audience: string; minimumEpoch: number; now: number}) {
  // The configured root, checked when it was configured: a runtime without ML-DSA fails here, and that is no verdict on
  // the service (a client that never pinned keeps its plain connection: client.ts).
  const root = await verifyKey(subtle, rootSpki);
  let delegation: Delegation;
  try {
    if (!await signedBy(subtle, root, bundle.delegationSignature, bundle.delegation)) untrusted('the signer is not the pinned root\'s');
    delegation = decodeDelegation(bundle.delegation);
  } catch (error) { return error instanceof ServiceTrustError ? Promise.reject(error) : untrusted('the signer delegation is malformed'); }
  if (!delegation.audiences.includes(audience)) untrusted(`the signer does not serve ${audience}`);
  if (delegation.notAfter <= now) untrusted('the signer delegation has expired');
  if (delegation.epoch < minimumEpoch) throw new OlderSignerError(`The Aux service answered with signer epoch ${delegation.epoch}, older than epoch ${minimumEpoch} this device already trusts.`);
  return {delegation, signer: await verifyKey(subtle, delegation.signerSpki)};
}

/** An offer the delegated signer made for exactly this client nonce and audience. The nonce makes it fresh: the client's
 * clock is not compared with the offer's expiry, so a Mac whose clock is off connects as it does over TLS (only the
 * delegation's months-long validity is read against it, as a certificate's is). */
export async function verifyOffer(subtle: Subtle, rootSpki: Bytes, bundle: SignedBundle, expected: {audience: string; clientNonce: Bytes; minimumEpoch: number; now: number}) {
  const {delegation, signer} = await verifyDelegation(subtle, rootSpki, bundle, expected);
  if (!await signedBy(subtle, signer, bundle.signature, bundle.signed).catch(() => false)) untrusted('the offer signature is invalid');
  let offer: Offer;
  try { offer = decodeOffer(bundle.signed); } catch { return untrusted('the offer is malformed'); }
  if (offer.audience !== expected.audience || !equalBytes(offer.clientNonce, expected.clientNonce)) untrusted('the offer is for another request');
  if (offer.signerId !== delegation.signerId || offer.epoch !== delegation.epoch || offer.expiresAt > delegation.notAfter) untrusted('the offer does not match its signer');
  return {offer, delegation, signer};
}

/** The signed word that a request never started, checked against the pinned root and this request. */
export async function verifyUnstarted(subtle: Subtle, rootSpki: Bytes, bundle: SignedBundle, expected: {audience: string; offerId: Bytes; requestId: Bytes; minimumEpoch: number; now: number}) {
  const {signer} = await verifyDelegation(subtle, rootSpki, bundle, expected);
  return equalBytes(bundle.signed, encodeUnstarted(expected.audience, expected.offerId, expected.requestId)) &&
    await signedBy(subtle, signer, bundle.signature, bundle.signed).catch(() => false);
}

// ---- keys -----------------------------------------------------------------------------------------------------------

export type SessionKeys = {offerHash: Bytes; clientToServer: Bytes; serverToClient: Bytes};
export type Direction = 'request' | 'response';
export type MessageKey = {key: CryptoKey; noncePrefix: Bytes; direction: Direction};

const hkdf = async (subtle: Subtle, ikm: Bytes, salt: Bytes, info: Bytes, bytes: number) =>
  new Uint8Array(await subtle.deriveBits({name: 'HKDF', hash: 'SHA-256', salt, info}, await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), bytes * 8));

/** One key per direction for the session, from the ML-KEM secret and the exact offer and ciphertext. */
export async function deriveSession(subtle: Subtle, sharedSecret: Bytes, offer: Bytes, kemCiphertext: Bytes): Promise<SessionKeys> {
  exact(sharedSecret, 32, 'ML-KEM shared secret');
  exact(kemCiphertext, KEM_CIPHERTEXT_BYTES, 'ML-KEM ciphertext');
  const salt = new Uint8Array(await subtle.digest('SHA-256', concat(offer, kemCiphertext)));
  const material = await hkdf(subtle, sharedSecret, salt, SESSION_INFO, 64);
  return {offerHash: new Uint8Array(await subtle.digest('SHA-256', offer)), clientToServer: material.slice(0, 32), serverToClient: material.slice(32)};
}

/** A request's or response's 32-byte AES key and 8-byte nonce prefix: 40 bytes, bound to the session and request ID. */
export async function messageKeyBytes(subtle: Subtle, session: SessionKeys, requestId: Bytes, direction: Direction) {
  exact(requestId, ID_BYTES, 'request ID');
  return hkdf(subtle, direction === 'request' ? session.clientToServer : session.serverToClient, concat(session.offerHash, requestId),
    direction === 'request' ? REQUEST_INFO : RESPONSE_INFO, 40);
}
export async function importMessageKey(subtle: Subtle, bytes: Bytes, direction: Direction): Promise<MessageKey> {
  exact(bytes, 40, 'message key');
  return {key: await subtle.importKey('raw', bytes.slice(0, 32), 'AES-GCM', false, ['encrypt', 'decrypt']), noncePrefix: bytes.slice(32), direction};
}

// ---- frames ---------------------------------------------------------------------------------------------------------

/** A message is a head, then 0..n data frames of 1..65,536 bytes, then an end frame carrying the body length. */
export const HEAD = 0, DATA = 1, END = 2;
export type FrameKind = typeof HEAD | typeof DATA | typeof END;
const frameAad = (direction: Direction, sequence: number, kind: FrameKind) => concat(FRAME, u8(direction === 'request' ? 1 : 2), u32(sequence), u8(kind));
const nonceOf = (key: MessageKey, sequence: number) => concat(key.noncePrefix, u32(sequence));

/** One frame on the wire: kind, ciphertext length, AES-256-GCM ciphertext and tag. */
export async function sealFrame(subtle: Subtle, key: MessageKey, sequence: number, kind: FrameKind, plaintext: Bytes) {
  const ciphertext = new Uint8Array(await subtle.encrypt({name: 'AES-GCM', iv: nonceOf(key, sequence), additionalData: frameAad(key.direction, sequence, kind), tagLength: 128}, key.key, plaintext));
  return concat(u8(kind), u32(ciphertext.length), ciphertext);
}
export async function openFrame(subtle: Subtle, key: MessageKey, sequence: number, kind: FrameKind, ciphertext: Bytes) {
  try {
    return new Uint8Array(await subtle.decrypt({name: 'AES-GCM', iv: nonceOf(key, sequence), additionalData: frameAad(key.direction, sequence, kind), tagLength: 128}, key.key, ciphertext));
  } catch { return fail('sealed frame'); }
}
const MAX_FRAME = Math.max(CHUNK_BYTES, MAX_HEAD_BYTES) + 16;

/** Pulls bytes from a stream as the frames and prefixes that need them, never holding more than one frame. */
export class ByteSource {
  #buffered: Bytes[] = [];
  #size = 0;
  #done = false;
  readonly #reader: ReadableStreamDefaultReader<Bytes>;
  constructor(stream: ReadableStream<Bytes>) { this.#reader = stream.getReader(); }
  async #fill(length: number) {
    while (this.#size < length && !this.#done) {
      const {done, value} = await this.#reader.read();
      if (done) this.#done = true;
      else if (value.length) { this.#buffered.push(value); this.#size += value.length; }
    }
    return this.#size >= length;
  }
  async read(length: number) {
    if (!await this.#fill(length)) fail('truncated stream');
    const out = new Uint8Array(length);
    let at = 0;
    while (at < length) {
      const head = this.#buffered[0]!, take = Math.min(head.length, length - at);
      out.set(head.subarray(0, take), at);
      at += take;
      if (take === head.length) this.#buffered.shift(); else this.#buffered[0] = head.subarray(take);
    }
    this.#size -= length;
    return out;
  }
  async atEnd() { return !await this.#fill(1); }
  cancel(reason?: unknown) { return this.#reader.cancel(reason).catch(() => {}); }
}

export async function readFrame(source: ByteSource) {
  const header = new Reader(await source.read(5));
  const kind = header.u8(), length = header.u32();
  if (kind > END || length < 16 || length > MAX_FRAME) fail('frame header');
  return {kind: kind as FrameKind, ciphertext: await source.read(length)};
}

// ---- heads ----------------------------------------------------------------------------------------------------------

export type HeaderList = [name: string, value: string][];
const TOKEN = /^[!#$%&'*+.^_`|~0-9a-z-]+$/;
// Hop-by-hop and framing fields: the channel carries the body length itself, and never a cookie.
const NOT_CARRIED = new Set(['host', 'connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'content-length', 'cookie', 'set-cookie', 'expect']);
export const carried = (name: string) => !NOT_CARRIED.has(name) && !name.startsWith('proxy-');

/** Header values are byte strings (ISO-8859-1), as HTTP has them. */
const latin1 = (value: string) => {
  if (/[\0\r\n]/.test(value) || [...value].some(char => char.charCodeAt(0) > 0xff)) fail('header value');
  return Uint8Array.from(value, char => char.charCodeAt(0));
};
const fromLatin1 = (bytes: Bytes) => {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return text;
};
/** A Headers object as the channel carries it: lowercase names, in order, each once, the carried fields only. */
export const headerList = (headers: Headers): HeaderList => [...headers].filter(([name]) => carried(name)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
const encodeHeaders = (headers: HeaderList) => {
  if (headers.length > 512) fail('header count');
  return concat(u16(headers.length), ...headers.map(([name, value], i) => {
    if (!TOKEN.test(name) || !carried(name) || (i > 0 && headers[i - 1]![0] >= name)) fail('header name');
    return concat(sized(utf8.encode(name)), sized(latin1(value)));
  }));
};
const decodeHeaders = (read: Reader): HeaderList => Array.from({length: read.u16()}, () => [fromLatin1(read.sized()), fromLatin1(read.sized())] as [string, string]);
const encodeLength = (length: number | undefined) => (length === undefined ? u8(0) : concat(u8(1), u64(length)));
const decodeLength = (read: Reader) => { const flag = read.u8(); return flag === 0 ? undefined : flag === 1 ? read.u64() : fail('length flag'); };

export type RequestHead = {method: string; target: string; headers: HeaderList; length: number | undefined};
export type ResponseHead = {status: number; headers: HeaderList; length: number | undefined};
const METHOD = /^[A-Z]{1,16}$/;
const canonicalTarget = (target: string) => {
  if (!target.startsWith('/') || target.startsWith('//')) return false;
  const url = new URL(target, 'https://aux.invalid');
  return url.origin === 'https://aux.invalid' && `${url.pathname}${url.search}` === target;
};

export function encodeRequestHead({method, target, headers, length}: RequestHead) {
  if (!METHOD.test(method) || !canonicalTarget(target) || target.length > 16_384) fail('request target');
  const bytes = concat(REQUEST_HEAD, sized(utf8.encode(method)), sized(utf8.encode(target)), encodeHeaders(headers), encodeLength(length));
  return bytes.length <= MAX_HEAD_BYTES ? bytes : fail('request head size');
}
export function decodeRequestHead(bytes: Bytes): RequestHead {
  const read = new Reader(bytes);
  read.magic(REQUEST_HEAD, 'request head');
  const head = {method: read.text(), target: read.text(), headers: decodeHeaders(read), length: decodeLength(read)};
  read.end();
  return equalBytes(encodeRequestHead(head), bytes) ? head : fail('request head encoding');
}
export function encodeResponseHead({status, headers, length}: ResponseHead) {
  if (!Number.isInteger(status) || status < 100 || status > 599) fail('response status');
  const bytes = concat(RESPONSE_HEAD, u16(status), encodeHeaders(headers), encodeLength(length));
  return bytes.length <= MAX_HEAD_BYTES ? bytes : fail('response head size');
}
export function decodeResponseHead(bytes: Bytes): ResponseHead {
  const read = new Reader(bytes);
  read.magic(RESPONSE_HEAD, 'response head');
  const head = {status: read.u16(), headers: decodeHeaders(read), length: decodeLength(read)};
  read.end();
  return equalBytes(encodeResponseHead(head), bytes) ? head : fail('response head encoding');
}

// ---- messages -------------------------------------------------------------------------------------------------------

/** Seals one message: its head, the body in chunks of at most 64 KiB, and the end frame with the body's length. Frames
 * are made as the body is read, so a large body is never held. A body shorter or longer than its declared length fails. */
export function sealMessage(subtle: Subtle, key: MessageKey, head: Bytes, body: ReadableStream<Bytes> | null, declared: number | undefined): ReadableStream<Bytes> {
  const reader = body?.getReader();
  let sequence = 0, total = 0, pending: Bytes | undefined, stage: 'head' | 'body' | 'done' = 'head';
  return new ReadableStream<Bytes>({
    async pull(controller) {
      if (stage === 'head') {
        stage = 'body';
        return controller.enqueue(await sealFrame(subtle, key, sequence++, HEAD, head));
      }
      if (stage === 'done') return controller.close();
      if (!pending?.length) {
        const next = reader ? await reader.read() : {done: true as const, value: undefined};
        if (next.done) {
          if (declared !== undefined && total !== declared) throw new ChannelFormatError('The body did not match its declared length');
          stage = 'done';
          return controller.enqueue(await sealFrame(subtle, key, sequence++, END, u64(total)));
        }
        pending = next.value;
        if (!pending.length) return;
      }
      const chunk = pending.subarray(0, CHUNK_BYTES);
      pending = pending.subarray(chunk.length);
      total += chunk.length;
      if (declared !== undefined && total > declared) throw new ChannelFormatError('The body is longer than its declared length');
      controller.enqueue(await sealFrame(subtle, key, sequence++, DATA, chunk));
    },
    cancel(reason) { return reader?.cancel(reason); },
  }, {highWaterMark: 0});
}

export type Frame = Awaited<ReturnType<typeof readFrame>>;
/** Opens one message's head from `source`, or from `first` when its head frame was already read; `body` then yields each
 * data chunk as it authenticates. The end frame authenticates the body's length, so a cut-off body errors instead of ending. */
export async function openMessage<Head>(subtle: Subtle, key: MessageKey, source: ByteSource, decodeHead: (bytes: Bytes) => Head & {length: number | undefined}, first?: Frame) {
  let sequence = 0;
  const opening = first ?? await readFrame(source);
  if (opening.kind !== HEAD) fail('message start');
  const head = decodeHead(await openFrame(subtle, key, sequence++, HEAD, opening.ciphertext));
  let total = 0, finished = false;
  const body = new ReadableStream<Bytes>({
    async pull(controller) {
      if (finished) return controller.close();
      const frame = await readFrame(source);
      const plaintext = await openFrame(subtle, key, sequence++, frame.kind, frame.ciphertext);
      if (frame.kind === DATA) {
        if (!plaintext.length || plaintext.length > CHUNK_BYTES) fail('data frame');
        total += plaintext.length;
        if (head.length !== undefined && total > head.length) fail('body length');
        return controller.enqueue(plaintext);
      }
      if (frame.kind !== END) fail('frame order');
      const read = new Reader(plaintext), length = read.u64();
      read.end();
      if (length !== total || (head.length !== undefined && length !== head.length)) fail('body length');
      finished = true;
      controller.close();
    },
    cancel(reason) { return source.cancel(reason); },
  }, {highWaterMark: 0});
  return {head, body};
}

// ---- dispatch prefix ------------------------------------------------------------------------------------------------

/** Before a request's frames: 1 and the ML-KEM ciphertext on a session's first requests, or 2 once it is established;
 * then the 16-byte request ID. */
export const encodeDispatchPrefix = (requestId: Bytes, kemCiphertext?: Bytes) =>
  kemCiphertext ? concat(u8(1), exact(kemCiphertext, KEM_CIPHERTEXT_BYTES, 'ML-KEM ciphertext'), exact(requestId, ID_BYTES, 'request ID'))
    : concat(u8(2), exact(requestId, ID_BYTES, 'request ID'));
export async function readDispatchPrefix(source: ByteSource) {
  const kind = (await source.read(1))[0];
  if (kind !== 1 && kind !== 2) fail('dispatch prefix');
  const kemCiphertext = kind === 1 ? await source.read(KEM_CIPHERTEXT_BYTES) : undefined;
  return {kemCiphertext, requestId: await source.read(ID_BYTES)};
}

export const bytesStream = (bytes: Bytes) => new ReadableStream<Bytes>({start(controller) { controller.enqueue(bytes); controller.close(); }});
export async function collect(stream: ReadableStream<Bytes>) {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
