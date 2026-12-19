// A chat file's bytes as an HTTP answer (`sessions.files.content`): whole, or the one byte range asked for (206; 416 when it
// cannot be served). The body opens the file on its first read and reads only those bytes, so a body nobody reads (the
// client gone, a HEAD) holds no descriptor, and a cancelled one closes it. A preview (the request names `previewMaxBytes`,
// `previewMaxWidth` or `previewMaxHeight`, as a visual block does) is a picture within those limits: one over them is scaled
// down with sips, and a file that still can't fit `maxBytes` is refused (413). `filePath` is the real path the caller
// checked is the chat's.
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, open, readdir, readFile, rm, type FileHandle} from 'node:fs/promises';
import path from 'node:path';

export interface PreviewLimits {
  maxBytes?: number | undefined;
  maxWidth?: number | undefined;
  maxHeight?: number | undefined;
}
type Capture = (file: string, args: string[], options?: {timeoutMs?: number}) => Promise<{exitCode: number | null; stdout: string}>;
/** What a preview needs: the launcher's capture; a folder of the daemon's own for sips's output, each file removed as soon as
 * it is read; and the write boundary, which admits every write there. */
export interface PreviewTools {
  capture: Capture;
  scratch: string;
  admit: <R>(work: () => Promise<R>) => Promise<R>;
}
type Preview = {bytes: Buffer; mimeType: string} | 'original' | 'too-large';
/** A preview, and whether it is the picture's answer (kept) or sips failed and the next request tries again. */
type Made = {preview: Preview; final: boolean};

const SIPS = '/usr/bin/sips';
/** The pictures sips scales; an SVG or anything else is only held to `maxBytes`. */
const SCALABLE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/tiff']);
/** Tried in order until one fits `maxBytes`: the picture's own format first (a PNG keeps its transparency), then smaller
 * JPEGs, then smaller pictures. */
const ATTEMPTS = [{scale: 1, quality: 0}, {scale: 1, quality: 80}, {scale: 1, quality: 60}, {scale: 0.7, quality: 60}, {scale: 0.5, quality: 55}] as const;
const KEPT = 16, CHUNK = 64 * 1024;
/** sips's output as this module names it: the key, a UUID, the format. Nothing else in the folder is the module's. */
const SCRATCH_FILE = /^[0-9a-f]{64}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:png|jpg)$/;

/** Bytes `start` to `end` of the file, opened on the first read and closed at the end, on an error or when cancelled. */
export function fileBody(source: string | FileHandle, start: number, end: number): ReadableStream<Uint8Array> {
  let handle = typeof source === 'string' ? undefined : source, position = start;
  const close = async () => {
    const opened = handle;
    handle = undefined;
    await opened?.close().catch(() => {});
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const length = Math.min(CHUNK, end - position + 1);
        if (length > 0 && !handle && typeof source === 'string') handle = await open(source, 'r');
        const bytes = length > 0 ? Buffer.alloc(length) : undefined;
        const {bytesRead} = bytes && handle ? await handle.read(bytes, 0, length, position) : {bytesRead: 0};
        if (!bytes || bytesRead === 0) {
          await close();
          controller.close();
          return;
        }
        position += bytesRead;
        controller.enqueue(bytes.subarray(0, bytesRead));
      } catch (error) {
        await close();
        controller.error(error);
      }
    },
    cancel: close,
  }, {highWaterMark: 0});
}

export function sessionFileResponder(tools: PreviewTools) {
  const previews = new Map<string, Promise<Made>>();
  // What an earlier daemon left of sips's output, if it stopped mid-preview.
  const tidied = tools.admit(async () => {
    for (const name of await readdir(tools.scratch).catch(() => [])) if (SCRATCH_FILE.test(name)) await rm(path.join(tools.scratch, name), {force: true});
  }).catch(() => {});

  /** The picture as the limits allow it. A real answer is kept for the file's version and the limits, so a chat drawn again
   * scales nothing; when sips failed, the next request tries again. */
  const previewOf = async (filePath: string, size: number, mtimeMs: number, mimeType: string, limits: PreviewLimits): Promise<Preview> => {
    const key = createHash('sha256').update(JSON.stringify([filePath, size, mtimeMs, mimeType, limits.maxBytes, limits.maxWidth, limits.maxHeight])).digest('hex');
    let made = previews.get(key);
    if (made) previews.delete(key);
    else made = makePreview(key, filePath, size, mimeType, limits);
    previews.set(key, made);
    while (previews.size > KEPT) previews.delete(previews.keys().next().value!);
    const result = await made.catch(error => {
      if (previews.get(key) === made) previews.delete(key);
      throw error;
    });
    if (!result.final && previews.get(key) === made) previews.delete(key);
    return result.preview;
  };

  const makePreview = async (key: string, filePath: string, size: number, mimeType: string, {maxBytes = Infinity, maxWidth = Infinity, maxHeight = Infinity}: PreviewLimits): Promise<Made> => {
    const fits = size <= maxBytes, asIs: Preview = fits ? 'original' : 'too-large';
    if (!SCALABLE.has(mimeType)) return {preview: asIs, final: true};
    const probe = await tools.capture(SIPS, ['-g', 'pixelWidth', '-g', 'pixelHeight', filePath], {timeoutMs: 10_000});
    // Anchored to a line of its own: the first line is the path, which may hold anything.
    const width = Number(/^\s+pixelWidth:\s*(\d+)\s*$/m.exec(probe.stdout)?.[1]), height = Number(/^\s+pixelHeight:\s*(\d+)\s*$/m.exec(probe.stdout)?.[1]);
    if (probe.exitCode !== 0 || !(width > 0 && height > 0)) return {preview: asIs, final: false};
    const scale = Math.min(1, maxWidth / width, maxHeight / height);
    if (fits && scale === 1) return {preview: 'original', final: true};
    await tidied;
    return tools.admit(async () => {
      await mkdir(tools.scratch, {recursive: true, mode: 0o700});
      let failed = false;
      for (const attempt of ATTEMPTS) {
        const format = attempt.quality === 0 ? (mimeType === 'image/png' ? 'png' : 'jpeg') : 'jpeg';
        const fitted = scale * attempt.scale, output = path.join(tools.scratch, `${key}-${randomUUID()}.${format === 'png' ? 'png' : 'jpg'}`);
        try {
          const made = await tools.capture(SIPS, ['-s', 'format', format, ...format === 'jpeg' ? ['-s', 'formatOptions', String(attempt.quality || 85)] : [],
            ...fitted < 1 ? ['-z', String(Math.max(1, Math.round(height * fitted))), String(Math.max(1, Math.round(width * fitted)))] : [], filePath, '--out', output], {timeoutMs: 20_000});
          const bytes = made.exitCode === 0 ? await readFile(output).catch(() => undefined) : undefined;
          if (!bytes?.length) failed = true;
          else if (bytes.length <= maxBytes) return {preview: {bytes, mimeType: `image/${format}`}, final: true};
        } finally {
          await rm(output, {force: true}).catch(() => {});
        }
      }
      // Too large only when every conversion was made and none fit. When one failed, the picture as it is if its bytes are
      // allowed, and the next request tries again.
      return {preview: failed && fits ? 'original' as const : 'too-large' as const, final: !failed};
    });
  };

  return async function buildSessionFileResponse(filePath: string, size: number, mtimeMs: number, mimeType: string, range: string | null, limits: PreviewLimits = {}) {
    const headers = {'content-type': mimeType, 'accept-ranges': 'bytes', 'last-modified': new Date(mtimeMs).toUTCString(), 'cache-control': 'no-store'};
    if (limits.maxBytes !== undefined || limits.maxWidth !== undefined || limits.maxHeight !== undefined) {
      const preview = await previewOf(filePath, size, mtimeMs, mimeType, limits);
      if (preview === 'too-large') return new Response(null, {status: 413, headers: {'cache-control': 'no-store'}});
      if (preview !== 'original') {
        return new Response(new Uint8Array(preview.bytes), {headers: {...headers, 'content-type': preview.mimeType, 'accept-ranges': 'none', 'content-length': String(preview.bytes.length)}});
      }
    }
    const asked = range?.match(/^bytes=(\d*)-(\d*)$/);
    // The whole file is the bytes `stat` counted, though it grows meanwhile: the body never passes its content-length.
    if (!asked || (!asked[1] && !asked[2])) return new Response(fileBody(filePath, 0, size - 1), {headers: {...headers, 'content-length': String(size)}});
    const start = asked[1] ? Number(asked[1]) : Math.max(0, size - Number(asked[2])), end = asked[1] && asked[2] ? Math.min(Number(asked[2]), size - 1) : size - 1;
    if (start > end || start >= size) return new Response(null, {status: 416, headers: {...headers, 'content-range': `bytes */${size}`}});
    return new Response(fileBody(filePath, start, end), {status: 206, headers: {...headers, 'content-length': String(end - start + 1), 'content-range': `bytes ${start}-${end}/${size}`}});
  };
}
