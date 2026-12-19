// Native Chromium/V8 Base64 encoding and decoding (Uint8Array.prototype.toBase64 / Uint8Array.fromBase64)
// with fallbacks for JS environments without TC39 Uint8Array Base64 methods.

type Base64Bytes = Uint8Array & {toBase64?: () => string};
type Base64BytesConstructor = typeof Uint8Array & {fromBase64?: (text: string) => Uint8Array<ArrayBuffer>};

/** Exact multiple of 3 safely under the JS argument spread limit, for the btoa fallback. */
const FALLBACK_PIECE_BYTES = 3 * 0x2000;

/** Exact multiple of 3 (768 KiB = 16 × 48 KiB) matching the main-thread yield cadence for large files,
 * so every non-final chunk encodes with zero `=` padding and joins byte-identically to encoding whole. */
export const BASE64_CHUNK_BYTES = 32 * FALLBACK_PIECE_BYTES;

const yieldMainThread = () => new Promise<void>(resolve => setTimeout(resolve));

const alignChunkBytes = (chunkBytes: number): number => {
  if (!Number.isFinite(chunkBytes) || chunkBytes < 3) return 3;
  return Math.floor(chunkBytes / 3) * 3;
};

/** Encodes bytes as standard Base64 via V8's native Uint8Array.prototype.toBase64() when available. */
export function bytesToBase64(bytes: Uint8Array): string {
  const native = bytes as Base64Bytes;
  if (typeof native.toBase64 === 'function') return native.toBase64();
  if (bytes.length <= FALLBACK_PIECE_BYTES) return btoa(String.fromCharCode(...bytes));
  const pieces: string[] = [];
  for (let at = 0; at < bytes.length; at += FALLBACK_PIECE_BYTES) {
    pieces.push(btoa(String.fromCharCode(...bytes.subarray(at, at + FALLBACK_PIECE_BYTES))));
  }
  return pieces.join('');
}

/** Decodes standard Base64 (padded or unpadded) via V8's native Uint8Array.fromBase64() when available. */
export function base64ToBytes(text: string): Uint8Array<ArrayBuffer> {
  const native = Uint8Array as Base64BytesConstructor;
  if (typeof native.fromBase64 === 'function') return native.fromBase64(text);
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Encodes a Uint8Array in multiple-of-3 chunks, yielding between chunks so large inputs never stall the page. */
export async function bytesToBase64Chunked(
  bytes: Uint8Array,
  chunkBytes = BASE64_CHUNK_BYTES,
  yieldTurn: () => Promise<void> = yieldMainThread,
): Promise<string> {
  const step = alignChunkBytes(chunkBytes);
  if (bytes.length <= step) return bytesToBase64(bytes);
  const pieces: string[] = [];
  for (let at = 0; at < bytes.length; at += step) {
    const end = Math.min(at + step, bytes.length);
    pieces.push(bytesToBase64(bytes.subarray(at, end)));
    if (end < bytes.length) await yieldTurn();
  }
  return pieces.join('');
}

/** Encodes a Blob/File as Base64 in multiple-of-3 slices, keeping only one slice's ArrayBuffer live at a time. */
export async function blobToBase64(
  blob: Blob,
  chunkBytes = BASE64_CHUNK_BYTES,
  yieldTurn: () => Promise<void> = yieldMainThread,
): Promise<string> {
  const step = alignChunkBytes(chunkBytes);
  if (blob.size <= step || typeof blob.slice !== 'function' || (Object.hasOwn(blob, 'arrayBuffer') && !Object.hasOwn(blob, 'slice'))) {
    return bytesToBase64Chunked(new Uint8Array(await blob.arrayBuffer()), step, yieldTurn);
  }
  const pieces: string[] = [];
  for (let at = 0; at < blob.size; at += step) {
    const end = Math.min(at + step, blob.size);
    const bytes = new Uint8Array(await blob.slice(at, end).arrayBuffer());
    if (bytes.length !== end - at) throw new Error('Blob size changed while reading.');
    pieces.push(bytesToBase64(bytes));
    if (end < blob.size) await yieldTurn();
  }
  return pieces.join('');
}
