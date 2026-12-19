// Cache-safe preparation of user images for provider requests: one resize/read for a file version, then the same bytes.
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, open, readFile, realpath, rm, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import type {ImageContent} from '@earendil-works/pi-ai';
import {captureWith, type Captured} from '../launch.ts';
import {sniffImage} from './files.ts';
import type {Launcher} from './shell.ts';

export interface PreparedImage extends ImageContent {
  bytes: number;
  resized: boolean;
}
export type ModelImagePreparer = (file: string, mimeType?: string, maxBytes?: number) => Promise<PreparedImage | undefined>;

const MEMORY_LIMIT = 64, MEMORY_MAX_BYTES = 32 * 1024 * 1024;
/** The steps a large image is re-encoded through until it fits its cap. Resolution goes first, down to 1568 px on the long
 * edge, which is about what the providers scale an image to anyway (Anthropic fits 1568 px; OpenAI's high detail ends at
 * 768 px on the short side), at the same quality; only then does quality drop, so text in a screenshot stays legible. */
const PROFILES = [
  {size: 2000, quality: 80},
  {size: 1568, quality: 80},
  {size: 1568, quality: 70},
  {size: 1280, quality: 55},
  {size: 1024, quality: 45},
] as const;
export const MAX_MODEL_IMAGE_BYTES = 4_718_592;
const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1', 'heif']);

export function isHeicHeader(head: Uint8Array): boolean {
  if (head.length < 12) return false;
  const ftyp = Buffer.from(head.subarray(4, 8)).toString('latin1');
  if (ftyp !== 'ftyp') return false;
  const brand = Buffer.from(head.subarray(8, 12)).toString('latin1').toLowerCase();
  return HEIC_BRANDS.has(brand);
}

const dimensions = (output: string) => {
  const width = Number(output.match(/pixelWidth:\s*(\d+)/)?.[1]), height = Number(output.match(/pixelHeight:\s*(\d+)/)?.[1]);
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? {width, height} : undefined;
};

async function sniffFileHeader(file: string): Promise<string | undefined> {
  const handle = await open(file, 'r').catch(() => undefined);
  if (!handle) return undefined;
  try {
    const head = Buffer.alloc(16);
    const {bytesRead} = await handle.read(head, 0, head.length, 0);
    if (bytesRead < 4) return undefined;
    const slice = head.subarray(0, bytesRead);
    return sniffImage(slice) ?? (isHeicHeader(slice) ? 'image/heic' : undefined);
  } finally {
    await handle.close().catch(() => {});
  }
}

/** The daemon's image preparation pipeline. A cache entry is keyed by the real path, size, modification time and byte cap,
 * so a changed file is read again while an unchanged one is not read or base64-encoded again. Temporary resize outputs are
 * always deleted after reading so private/incognito images are never left unencrypted on disk. */
export function createModelImagePreparer({launcher, cacheDir, maxBytes = MAX_MODEL_IMAGE_BYTES}: {launcher: Launcher; cacheDir: string; maxBytes?: number}): ModelImagePreparer {
  const memory = new Map<string, {promise: Promise<PreparedImage | undefined>; bytes: number}>();
  let cachedBytes = 0;
  const capture = captureWith(launcher);
  const evict = () => {
    while (memory.size > MEMORY_LIMIT || (cachedBytes > MEMORY_MAX_BYTES && memory.size > 1)) {
      const oldest = memory.keys().next().value;
      if (oldest === undefined) break;
      const entry = memory.get(oldest)!;
      memory.delete(oldest);
      cachedBytes = Math.max(0, cachedBytes - entry.bytes);
    }
  };
  const remember = (key: string, work: Promise<PreparedImage | undefined>): Promise<PreparedImage | undefined> => {
    const entry = {promise: work, bytes: 0};
    const tracked = work.then(result => {
      if (memory.get(key) !== entry) return result;
      if (result === undefined) {
        memory.delete(key);
        return undefined;
      }
      entry.bytes = result.bytes;
      cachedBytes += result.bytes;
      evict();
      return result;
    });
    entry.promise = tracked;
    memory.set(key, entry);
    evict();
    return tracked;
  };
  const prepare = async (file: string, _mimeType?: string, limit?: number): Promise<PreparedImage | undefined> => {
    const effectiveMaxBytes = limit !== undefined && Number.isFinite(limit) ? Math.min(maxBytes, Math.max(0, Math.floor(limit))) : maxBytes;
    if (effectiveMaxBytes <= 0) return undefined;
    const [real, found] = await Promise.all([realpath(file).catch(() => undefined), stat(file).catch(() => undefined)]);
    if (!real || !found?.isFile()) return undefined;
    const key = createHash('sha256').update(JSON.stringify([real, found.size, found.mtimeMs, effectiveMaxBytes])).digest('hex');
    const cached = memory.get(key);
    if (cached) {
      // Refresh LRU position.
      memory.delete(key);
      memory.set(key, cached);
      return cached.promise;
    }
    return remember(key, (async () => {
      const actualMime = await sniffFileHeader(real);
      if (!actualMime) return undefined;
      const probe: Captured = await capture('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', real], {timeoutMs: 10_000});
      if (probe.exitCode !== 0) return undefined;
      const size = dimensions(probe.stdout);
      if (!size) return undefined;
      const maxDim = Math.max(size.width, size.height);
      if (found.size <= effectiveMaxBytes && maxDim <= PROFILES[0].size && actualMime !== 'image/heic') {
        const data = await readFile(real).catch(() => undefined);
        if (!data || data.length > effectiveMaxBytes) return undefined;
        const confirmedMime = sniffImage(data);
        if (!confirmedMime) return undefined;
        return {type: 'image' as const, data: data.toString('base64'), mimeType: confirmedMime, bytes: data.length, resized: false};
      }
      return reencoded(capture, cacheDir, real, key, maxDim, effectiveMaxBytes);
    })().catch(() => undefined));
  };
  return (file, mimeType, limit) => prepare(file, mimeType, limit);
}

/** The image re-encoded as JPEG, each profile in turn until one fits; the outputs are removed at once. */
async function reencoded(capture: ReturnType<typeof captureWith>, folder: string, source: string, key: string, maxDim: number, maxBytes: number): Promise<PreparedImage | undefined> {
  await mkdir(folder, {recursive: true, mode: 0o700});
  for (const profile of PROFILES) {
    const output = path.join(folder, `${key}-${randomUUID()}.jpg`);
    try {
      const resizeArgs = maxDim > profile.size ? ['-Z', String(profile.size)] : [];
      const made = await capture('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', String(profile.quality), ...resizeArgs, source, '--out', output], {timeoutMs: 20_000});
      const data = made.exitCode === 0 ? await readFile(output).catch(() => undefined) : undefined;
      if (data && data.length <= maxBytes && sniffImage(data) === 'image/jpeg') {
        return {type: 'image' as const, data: data.toString('base64'), mimeType: 'image/jpeg', bytes: data.length, resized: true};
      }
    } finally {
      await rm(output, {force: true}).catch(() => {});
    }
  }
  return undefined;
}

/** A PNG's size from its header, or undefined for anything else. */
const pngSize = (bytes: Buffer) => sniffImage(bytes) === 'image/png' && bytes.length >= 24 ? {width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20)} : undefined;

/** Images held in memory (a REPL step's `display`), prepared as files are, with nothing kept: no cache, since each is seen
 * once, and on disk only while `sips` re-encodes one that is too large (a private file, removed at once). A PNG that fits
 * (the long edge and the byte cap) goes as it is without touching the disk. */
export function createImageBytesPreparer({launcher, tmpDir, maxBytes = MAX_MODEL_IMAGE_BYTES}: {launcher: Launcher; tmpDir: string; maxBytes?: number}) {
  const capture = captureWith(launcher);
  return async (bytes: Buffer): Promise<PreparedImage | undefined> => {
    const mimeType = sniffImage(bytes);
    if (!mimeType) return undefined;
    const size = pngSize(bytes);
    if (size && bytes.length <= maxBytes && Math.max(size.width, size.height) <= PROFILES[0].size)
      return {type: 'image', data: bytes.toString('base64'), mimeType, bytes: bytes.length, resized: false};
    await mkdir(tmpDir, {recursive: true, mode: 0o700});
    const key = randomUUID(), source = path.join(tmpDir, `${key}.${mimeType.slice('image/'.length)}`);
    try {
      await writeFile(source, bytes, {mode: 0o600, flag: 'wx'});
      const probe = size ?? dimensions((await capture('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', source], {timeoutMs: 10_000})).stdout);
      if (!probe) return undefined;
      const maxDim = Math.max(probe.width, probe.height);
      if (bytes.length <= maxBytes && maxDim <= PROFILES[0].size) return {type: 'image', data: bytes.toString('base64'), mimeType, bytes: bytes.length, resized: false};
      return await reencoded(capture, tmpDir, source, key, maxDim, maxBytes);
    } catch {
      return undefined;
    } finally {
      await rm(source, {force: true}).catch(() => {});
    }
  };
}
