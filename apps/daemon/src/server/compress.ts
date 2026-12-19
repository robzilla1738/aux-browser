// Streaming-safe Node 26 native HTTP response compression (zstd / br / gzip, >= 512 B).
// Loaded lazily from server/app.ts on the first eligible request so zero compression code loads before ready.
import {promisify} from 'node:util';
import {brotliCompress, constants as zlibConstants, gzip, zstdCompress} from 'node:zlib';

const zstdCompressAsync = promisify(zstdCompress);
const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

export const HTTP_COMPRESS_MIN_BYTES = 512;
export const HTTP_COMPRESS_MAX_BYTES = 16 * 1024 * 1024;
export type SupportedEncoding = 'zstd' | 'br' | 'gzip';

/** Negotiate best supported HTTP response encoding (`zstd` > `br` > `gzip`), respecting `q=0` exclusions. */
export function negotiateEncoding(acceptEncoding: string | undefined): SupportedEncoding | undefined {
  if (!acceptEncoding) return undefined;
  const weights = new Map<string, number>();
  for (const part of acceptEncoding.split(',')) {
    const [rawName, ...params] = part.trim().split(';');
    const name = rawName?.trim().toLowerCase();
    if (!name) continue;
    let q = 1;
    for (const p of params) {
      const [k, v] = p.trim().split('=');
      if (k?.trim().toLowerCase() === 'q' && v !== undefined) {
        const parsed = Number(v.trim());
        if (Number.isFinite(parsed)) q = Math.max(0, Math.min(1, parsed));
      }
    }
    const prev = weights.get(name);
    if (prev === undefined || q > prev) weights.set(name, q);
  }
  const star = weights.get('*');
  const scoreOf = (enc: SupportedEncoding): number => {
    const explicit = weights.get(enc);
    if (explicit !== undefined) return explicit;
    return star !== undefined ? star : 0;
  };
  let best: SupportedEncoding | undefined;
  let bestScore = 0;
  for (const enc of ['zstd', 'br', 'gzip'] as const) {
    const score = scoreOf(enc);
    if (score > bestScore) {
      bestScore = score;
      best = enc;
    }
  }
  return bestScore > 0 ? best : undefined;
}

export async function compressBuffer(data: Buffer, encoding: SupportedEncoding): Promise<Buffer> {
  if (encoding === 'zstd') {
    return zstdCompressAsync(data, {params: {[zlibConstants.ZSTD_c_compressionLevel]: 5}});
  }
  if (encoding === 'br') {
    return brotliCompressAsync(data, {params: {[zlibConstants.BROTLI_PARAM_QUALITY]: 4}});
  }
  return gzipAsync(data, {level: 6});
}

export function isCompressibleContentType(contentType: string | null | undefined): boolean {
  if (!contentType) return false;
  const mime = contentType.split(';', 1)[0]!.trim().toLowerCase();
  if (!mime || mime === 'text/event-stream' || mime === 'application/jsonl' || mime === 'application/x-ndjson') return false;
  return mime === 'application/json'
    || mime === 'application/javascript'
    || mime === 'application/xml'
    || mime === 'image/svg+xml'
    || mime.startsWith('text/')
    || mime.endsWith('+json')
    || mime.endsWith('+xml');
}

export function appendVary(existing: string | null | undefined, token: string): string {
  if (!existing) return token;
  const parts = existing.split(',').map(p => p.trim()).filter(Boolean);
  if (parts.some(p => p.toLowerCase() === token.toLowerCase())) return existing;
  return [...parts, token].join(', ');
}

/** Compress a buffered Hono `Response` if eligible, never touching SSE, JSONL, keep-alive, chunked, or range streams. */
export async function maybeCompressResponse(
  res: Response,
  acceptEncoding: string | undefined,
  options: {trpcAccept?: string | undefined} = {},
): Promise<Response> {
  if (!res.body || res.status === 204 || res.status === 304 || res.status < 200) return res;
  if (options.trpcAccept?.includes('jsonl')) return res;
  const encoding = negotiateEncoding(acceptEncoding);
  if (!encoding) return res;
  const resHeaders = res.headers;
  const ct = resHeaders.get('content-type');
  const cc = resHeaders.get('cache-control') ?? '';
  const clHeader = resHeaders.get('content-length');
  const knownLen = clHeader !== null && /^\d+$/.test(clHeader) ? Number(clHeader) : undefined;
  if (
    !isCompressibleContentType(ct)
    || resHeaders.has('content-encoding')
    || resHeaders.has('content-range')
    || resHeaders.has('accept-ranges')
    || resHeaders.has('transfer-encoding')
    || resHeaders.get('connection')?.toLowerCase() === 'keep-alive'
    || resHeaders.get('x-accel-buffering')?.toLowerCase() === 'no'
    || /no-transform/i.test(cc)
    || (knownLen !== undefined && (knownLen < HTTP_COMPRESS_MIN_BYTES || knownLen > HTTP_COMPRESS_MAX_BYTES))
  ) {
    return res;
  }
  const rawBuf = Buffer.from(await res.arrayBuffer());
  const nextHeaders = new Headers(resHeaders);
  nextHeaders.delete('transfer-encoding');
  if (rawBuf.byteLength >= HTTP_COMPRESS_MIN_BYTES && rawBuf.byteLength <= HTTP_COMPRESS_MAX_BYTES) {
    nextHeaders.set('vary', appendVary(nextHeaders.get('vary'), 'Accept-Encoding'));
    const compressed = await compressBuffer(rawBuf, encoding);
    if (compressed.byteLength < rawBuf.byteLength) {
      nextHeaders.set('content-encoding', encoding);
      nextHeaders.set('content-length', String(compressed.byteLength));
      const etag = nextHeaders.get('etag');
      if (etag && !etag.startsWith('W/')) nextHeaders.set('etag', `W/${etag}`);
      return new Response(new Uint8Array(compressed), {status: res.status, statusText: res.statusText, headers: nextHeaders});
    }
  }
  nextHeaders.set('content-length', String(rawBuf.byteLength));
  return new Response(new Uint8Array(rawBuf), {status: res.status, statusText: res.statusText, headers: nextHeaders});
}

/** Compress a buffered fast-tRPC UTF-8 payload if `>= 512 B` and the client accepts `zstd`/`br`/`gzip`. */
export async function maybeCompressFastPayload(
  rawBuf: Buffer,
  acceptEncoding: string | undefined,
): Promise<{body: Buffer; encoding?: SupportedEncoding}> {
  if (rawBuf.byteLength < HTTP_COMPRESS_MIN_BYTES || rawBuf.byteLength > HTTP_COMPRESS_MAX_BYTES) {
    return {body: rawBuf};
  }
  const encoding = negotiateEncoding(acceptEncoding);
  if (!encoding) return {body: rawBuf};
  const compressed = await compressBuffer(rawBuf, encoding);
  if (compressed.byteLength < rawBuf.byteLength) {
    return {body: compressed, encoding};
  }
  return {body: rawBuf};
}
