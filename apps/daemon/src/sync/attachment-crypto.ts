import {createCipheriv, createDecipheriv, createHmac, randomBytes} from 'node:crypto';
import {subkey} from './sync-crypto.ts';

export const ATTACHMENT_LABELS = Object.freeze({content: 'aux.sync.attachment.v1', name: 'aux.sync.attachment-name.v1'});
/** The level of private Sync sealing this build does, reported with its device at sign-in and each refresh (`sealing`): 1,
 * chat attachments and tool pictures sealed. The next format change takes 2. A Mac reporting none reads only the readable
 * copies a build before it left, so those stay while one is signed in (auth.ts `/auth/devices/sealing`). */
export const SEALING_LEVEL = 1;
/** The content type of every sealed upload; the service admits no other for a new chat attachment or picture. */
export const SEALED_TYPE = 'application/vnd.aux.sealed';
export const SEALED_TOKEN = /^sealed-[a-f0-9]{64}$/;
const MAGIC = Buffer.from('AXS1'), NONCE = 12, TAG = 16;
/** A header is at most this long; with the magic, nonce, length and tag it is all a seal adds to the bytes. */
export const MAX_HEADER_BYTES = 16_384, SEAL_OVERHEAD = MAGIC.length + NONCE + 4 + MAX_HEADER_BYTES + TAG;

export type AttachmentContext = {userId: string; generation: number; family: string; kind: 'file' | 'picture' | 'snapshot'; ident: string};
export type FileHeader = {id?: string; name?: string; type?: string};
const bound = (context: AttachmentContext, label: string) =>
  Buffer.from(JSON.stringify([label, context.userId, context.generation, context.family, context.kind, context.ident]));

function withSubkey<T>(key: Uint8Array, label: string, work: (sub: Buffer) => T): T {
  const sub = subkey(key, label);
  try {
    return work(sub);
  } finally {
    sub.fill(0);
  }
}

/** The binding's token for this file or picture: `sealed-<64 hex>`. */
export const attachmentToken = (key: Uint8Array, context: AttachmentContext) =>
  `sealed-${withSubkey(key, ATTACHMENT_LABELS.name, sub => createHmac('sha256', sub).update(bound(context, ATTACHMENT_LABELS.name)).digest('hex'))}`;

/** GCM passes this much at a time into one buffer made up front, so a seal or an open holds the file and its result, not
 * copies of each (a 100 MiB file peaks near 200 MiB). */
const SLICE = 1024 * 1024;
const pass = (cipher: {update(data: Uint8Array): Buffer}, from: Uint8Array, into: Buffer, at: number) => {
  for (let offset = 0; offset < from.byteLength; offset += SLICE) at += cipher.update(from.subarray(offset, offset + SLICE)).copy(into, at);
  return at;
};

export function sealAttachment(key: Uint8Array, context: AttachmentContext, header: FileHeader, bytes: Uint8Array): Buffer {
  const head = Buffer.from(JSON.stringify(header));
  if (head.length > MAX_HEADER_BYTES) throw Error('Sealed attachment header too large.');
  const out = Buffer.allocUnsafe(MAGIC.length + NONCE + 4 + head.length + bytes.byteLength + TAG), nonce = randomBytes(NONCE);
  MAGIC.copy(out, 0);
  nonce.copy(out, MAGIC.length);
  return withSubkey(key, ATTACHMENT_LABELS.content, sub => {
    const cipher = createCipheriv('aes-256-gcm', sub, nonce).setAAD(bound(context, ATTACHMENT_LABELS.content)), length = Buffer.alloc(4);
    length.writeUInt32BE(head.length);
    let at = pass(cipher, bytes, out, pass(cipher, head, out, pass(cipher, length, out, MAGIC.length + NONCE)));
    at += cipher.final().copy(out, at);
    cipher.getAuthTag().copy(out, at);
    return out;
  });
}

/** The header and bytes sealed for exactly this account, generation, family, kind and file or picture; throws for anything
 * else (another key or context, a changed byte, a readable blob). */
export function openAttachment(key: Uint8Array, context: AttachmentContext, sealed: Uint8Array): {header: FileHeader; bytes: Buffer} {
  const blob = Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength);
  if (blob.length < MAGIC.length + NONCE + 4 + TAG || !blob.subarray(0, MAGIC.length).equals(MAGIC)) throw Error('Not a sealed attachment.');
  const plain = withSubkey(key, ATTACHMENT_LABELS.content, sub => {
    const decipher = createDecipheriv('aes-256-gcm', sub, blob.subarray(MAGIC.length, MAGIC.length + NONCE))
      .setAAD(bound(context, ATTACHMENT_LABELS.content)).setAuthTag(blob.subarray(-TAG));
    const out = Buffer.allocUnsafe(blob.length - MAGIC.length - NONCE - TAG), at = pass(decipher, blob.subarray(MAGIC.length + NONCE, -TAG), out, 0);
    decipher.final().copy(out, at);
    return out;
  });
  const length = plain.readUInt32BE(0);
  if (length > MAX_HEADER_BYTES || 4 + length > plain.length) throw Error('Invalid sealed attachment header.');
  const header = JSON.parse(plain.subarray(4, 4 + length).toString('utf8')) as unknown;
  if (!header || typeof header !== 'object' || Array.isArray(header)) throw Error('Invalid sealed attachment header.');
  return {header: header as FileHeader, bytes: plain.subarray(4 + length)};
}
