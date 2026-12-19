import {createCipheriv, createDecipheriv, createHash} from 'node:crypto';
import type {Snapshot} from './chats.ts';

/** Cloudflare Free and Pro admit 100 MB per request. The old service admits 100 MiB and old Macs read that much. */
export const LEGACY_ENVELOPE_BYTES = 100_000_000;
export const SESSION_PART_BYTES = 16 * 1024 * 1024;

export type SnapshotPart = {id: string; size: number; sha256: string; digest: string};
export type SnapshotManifest = {version: 2; snapshot: Omit<Snapshot, 'rows' | 'turns'>; parts: SnapshotPart[]};

/** Exact legacy JSON, without concatenating the entire transcript for a size check or a digest. */
export function* snapshotJson(snapshot: Omit<Snapshot, 'session'> & {session: object}): Generator<string> {
  yield '{';
  let first = true;
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) continue;
    yield (first ? '' : ',') + JSON.stringify(key) + ':';
    first = false;
    if (key === 'rows' || key === 'turns') {
      yield '[';
      for (const [index, row] of (value as unknown[]).entries()) yield (index ? ',' : '') + (JSON.stringify(row) ?? 'null');
      yield ']';
    } else yield JSON.stringify(value);
  }
  yield '}';
}

export function snapshotDigest(snapshot: Parameters<typeof snapshotJson>[0]) {
  const digest = createHash('sha256');
  for (const piece of snapshotJson(snapshot)) digest.update(piece);
  return digest.digest('hex');
}

export function legacyEnvelopeSize(plainBytes: number, generation: number) {
  const fixed = JSON.stringify({version: 1, alg: 'aes-256-gcm', generation, nonce: 'A'.repeat(16), ciphertext: '', tag: 'A'.repeat(22) + '=='}).length;
  return fixed + Math.ceil(plainBytes / 3) * 4;
}

/** The sealed envelope `{version: 1, alg, generation, nonce, ciphertext, tag}` exactly as `JSON.stringify` writes it, the
 * plaintext (`plainBytes` of UTF-8 in all) sealed and base64-encoded piece by piece into one buffer of the envelope's size:
 * the text, its bytes, the ciphertext and its base64 are never each held whole. Base64 needs no escaping in JSON, so the
 * envelope is its JSON with the two values written in place. */
export function sealedEnvelope(pieces: Iterable<string>, plainBytes: number, key: Buffer, nonce: Buffer, aad: Buffer, generation: number) {
  const cipher = createCipheriv('aes-256-gcm', key, nonce).setAAD(aad);
  const [head = '', middle = '', end = ''] = JSON.stringify({version: 1, alg: 'aes-256-gcm', generation, nonce: nonce.toString('base64'), ciphertext: '\0', tag: '\0'}).split('\\u0000');
  const envelope = Buffer.allocUnsafe(head.length + Math.ceil(plainBytes / 3) * 4 + middle.length + 24 + end.length);
  let at = envelope.write(head, 'latin1'), sealedBytes = 0, carry = Buffer.alloc(0);
  // Whole 3-byte groups are encoded as they come; the 0 to 2 bytes left over wait for the next piece, or the end.
  const encode = (sealed: Buffer, last = false) => {
    sealedBytes += sealed.length;
    if (sealedBytes > plainBytes) throw Error('Chat backup changed while it was sealed.');
    const bytes = carry.length ? Buffer.concat([carry, sealed]) : sealed, whole = last ? bytes.length : bytes.length - bytes.length % 3;
    at += envelope.write(bytes.toString('base64', 0, whole), at, 'latin1');
    carry = Buffer.from(bytes.subarray(whole));
  };
  for (const piece of pieces) encode(cipher.update(piece, 'utf8'));
  encode(cipher.final(), true);
  if (sealedBytes !== plainBytes) throw Error('Chat backup changed while it was sealed.');
  envelope.write(`${middle}${cipher.getAuthTag().toString('base64')}${end}`, at, 'latin1');
  return envelope;
}

/** The plaintext of a sealed envelope (the caller zeroes it): an envelope laid out as `sealedEnvelope` writes it is opened
 * from its bytes a piece at a time; any other is read as JSON, as every envelope was before, so both accept and refuse the
 * same envelopes with the same words. */
export function openedEnvelope(bytes: Buffer, key: Buffer, aad: Buffer, generation: number): Buffer {
  return openedInPlace(bytes, key, aad, generation) ?? openedAsJson(bytes, key, aad, generation);
}

const INVALID_ENVELOPE = 'Invalid encrypted session envelope.';
function openedAsJson(bytes: Buffer, key: Buffer, aad: Buffer, generation: number) {
  const envelope = JSON.parse(bytes.toString('utf8')) as {version?: unknown; alg?: unknown; generation?: unknown; nonce?: string; tag?: string; ciphertext?: string};
  if (envelope.version !== 1 || envelope.alg !== 'aes-256-gcm' || envelope.generation !== generation || !/^[A-Za-z0-9+/]{16}$/.test(envelope.nonce ?? '')
    || !/^[A-Za-z0-9+/]{22}==$/.test(envelope.tag ?? '') || typeof envelope.ciphertext !== 'string') throw Error(INVALID_ENVELOPE);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.nonce!, 'base64')).setAAD(aad).setAuthTag(Buffer.from(envelope.tag!, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]);
}

/** The envelope's JSON before and after its ciphertext, exactly as `sealedEnvelope` writes them: matched, the fields read
 * here are what JSON.parse would give. */
const ENVELOPE_HEAD = /^\{"version":1,"alg":"aes-256-gcm","generation":(-?(?:0|[1-9]\d*)),"nonce":"([A-Za-z0-9+/]{16})","ciphertext":"/;
const ENVELOPE_TAIL = /","tag":"([A-Za-z0-9+/]{22}==)"\}$/, OPEN_CHUNK = 1 << 16;
/** The plaintext, read straight from the envelope's bytes into one buffer of its size, 64 KiB of base64 at a time; undefined
 * for an envelope laid out any other way, or of another generation, which JSON then reads (or refuses) in its own words.
 * Node's base64 decoder skips any byte outside the alphabet and stops at `=`, so a run of whole groups that decodes to
 * exactly ¾ of its length held nothing JSON would unescape or refuse, and decodes the same in pieces as whole. Nothing
 * throws before the last piece is read (GCM checks only at the end), so no envelope gets other words than JSON would give. */
function openedInPlace(bytes: Buffer, key: Buffer, aad: Buffer, generation: number) {
  const head = ENVELOPE_HEAD.exec(bytes.toString('latin1', 0, 128)), tail = ENVELOPE_TAIL.exec(bytes.toString('latin1', Math.max(0, bytes.length - 40)));
  if (!head || !tail || Number(head[1]) !== generation) return undefined;
  const from = head[0].length, to = bytes.length - tail[0].length;
  if (to < from || (to - from) % 4) return undefined;
  const padding = to > from && bytes[to - 1] === 61 ? bytes[to - 2] === 61 ? 2 : 1 : 0;
  const plain = Buffer.allocUnsafe((to - from) / 4 * 3 - padding), sealed = Buffer.allocUnsafe(OPEN_CHUNK / 4 * 3);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(head[2]!, 'base64')).setAAD(aad).setAuthTag(Buffer.from(tail[1]!, 'base64'));
  try {
    let at = 0;
    for (let start = from; start < to; start += OPEN_CHUNK) {
      const end = Math.min(to, start + OPEN_CHUNK), length = sealed.write(bytes.toString('latin1', start, end), 'base64');
      if (length !== (end - start) / 4 * 3 - (end === to ? padding : 0)) {
        plain.fill(0);
        return undefined;
      }
      const opened = decipher.update(sealed.subarray(0, length));
      at += opened.copy(plain, at);
      opened.fill(0);
    }
    // AES-GCM gives nothing more here: final checks the tag.
    decipher.final();
    return plain;
  } catch (error) {
    plain.fill(0);
    throw error;
  }
}

function* serializedRows(snapshot: Snapshot) {
  for (const row of snapshot.rows) yield Buffer.from('R' + JSON.stringify(row) + '\n');
  for (const turn of snapshot.turns) yield Buffer.from('T' + JSON.stringify(turn) + '\n');
}

/** Metadata is in the manifest. A rename changes no parts, and appending normally only changes the last part. */
export function* snapshotParts(snapshot: Snapshot): Generator<Buffer> {
  let part = Buffer.allocUnsafe(SESSION_PART_BYTES), at = 0;
  for (const line of serializedRows(snapshot)) {
    for (let offset = 0; offset < line.length;) {
      const taken = line.copy(part, at, offset, offset + part.length - at);
      at += taken;
      offset += taken;
      if (at === part.length) {
        yield part;
        part = Buffer.allocUnsafe(SESSION_PART_BYTES);
        at = 0;
      }
    }
  }
  if (at) yield part.subarray(0, at);
}

export function readSnapshotParts(header: SnapshotManifest['snapshot']) {
  const snapshot: Snapshot = {...header, rows: [], turns: []};
  let pending: Buffer[] = [];
  return {
    push(bytes: Buffer) {
      let from = 0;
      for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, from)) {
        const last = bytes.subarray(from, end);
        const line = pending.length ? Buffer.concat([...pending, last]) : last;
        const value: unknown = JSON.parse(line.subarray(1).toString('utf8'));
        if (line[0] === 82) snapshot.rows.push(value as Snapshot['rows'][number]);
        else if (line[0] === 84) snapshot.turns.push(value as Snapshot['turns'][number]);
        else throw Error('Invalid chat backup part record.');
        pending = [];
        from = end + 1;
      }
      if (from < bytes.length) pending.push(Buffer.from(bytes.subarray(from)));
    },
    finish() {
      if (pending.length) throw Error('Incomplete chat backup part record.');
      return snapshot;
    },
  };
}
