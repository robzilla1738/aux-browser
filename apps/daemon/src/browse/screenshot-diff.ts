
export interface DiffPage {
  screenshot(options?: {fullPage?: boolean}): Promise<Uint8Array>;
  inWorld<T>(fn: (...args: never[]) => unknown, arg?: unknown): Promise<T>;
}
export interface DiffOptions {baseline?: unknown; path?: string; threshold?: number; fullPage?: boolean; page?: DiffPage}
type Compared = {width: number; height: number; changedPixels: number; sameSize: boolean; image?: string; error?: string};

export const NEEDS_BASELINE = 'screenshotDiff needs { baseline }: the bytes (or base64) an earlier page.screenshot() returned';
export const BYTES_ONLY = 'Here screenshotDiff compares with screenshot bytes: pass { baseline: await page.screenshot() } from earlier.';

/** The picture of the changes, shown by `display()` and kept out of printed output. */
export class DiffImage {
  readonly data: Uint8Array;
  readonly mimeType = 'image/png';
  constructor(data: Uint8Array) {
    this.data = data;
  }
  describe() {
    return '[screenshotDiff image: display(result.image) to see it]';
  }
}

/** In the isolated world: both pictures decoded, compared pixel by pixel, and the changes drawn. Self-contained. */
export async function comparePictures(_script: unknown, {before, after, threshold}: {before: string; after: string; threshold: number}): Promise<Compared> {
  const decode = async (base64: string) => {
    const native = Uint8Array as typeof Uint8Array & {fromBase64?: (text: string) => Uint8Array<ArrayBuffer>};
    const bytes = typeof native.fromBase64 === 'function'
      ? native.fromBase64(base64)
      : Uint8Array.from(atob(base64), char => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], {type: 'image/png'}));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height), context = canvas.getContext('2d')!;
    context.drawImage(bitmap, 0, 0);
    return {width: bitmap.width, height: bitmap.height, pixels: context.getImageData(0, 0, bitmap.width, bitmap.height).data};
  };
  let a, b;
  try {
    [a, b] = await Promise.all([decode(before), decode(after)]);
  } catch (error) {
    return {width: 0, height: 0, changedPixels: 0, sameSize: false, error: `the pictures could not be read (${(error as Error).message})`};
  }
  const width = Math.max(a.width, b.width), height = Math.max(a.height, b.height), limit = threshold * 255;
  const canvas = new OffscreenCanvas(width, height), context = canvas.getContext('2d')!, out = context.createImageData(width, height);
  let changed = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const inA = x < a.width && y < a.height, inB = x < b.width && y < b.height, at = (y * width + x) * 4;
    const ia = (y * a.width + x) * 4, ib = (y * b.width + x) * 4;
    let differs = !inA || !inB;
    if (!differs) for (let channel = 0; channel < 4 && !differs; channel++) differs = Math.abs(a.pixels[ia + channel]! - b.pixels[ib + channel]!) > limit;
    if (differs) {
      changed++;
      out.data.set([255, 0, 0, 255], at);
    } else {
      // The rest faded toward white.
      for (let channel = 0; channel < 3; channel++) out.data[at + channel] = Math.round(255 - (255 - b.pixels[ib + channel]!) * 0.3);
      out.data[at + 3] = 255;
    }
  }
  context.putImageData(out, 0, 0);
  const blob = await canvas.convertToBlob({type: 'image/png'}), view = new Uint8Array(await blob.arrayBuffer()) as Uint8Array & {toBase64?: () => string};
  let image: string;
  if (typeof view.toBase64 === 'function') {
    image = view.toBase64();
  } else {
    let binary = '';
    for (let index = 0; index < view.length; index += 0x8000) binary += String.fromCharCode(...view.subarray(index, index + 0x8000));
    image = btoa(binary);
  }
  return {width, height, changedPixels: changed, sameSize: a.width === b.width && a.height === b.height, image};
}

const isImageBytes = (bytes: Uint8Array): boolean =>
  (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a)
  || (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
  || (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61)
  || (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50)
  || (bytes.length >= 14 && bytes[0] === 0x42 && bytes[1] === 0x4d)
  || (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00)
  || (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70);

const asBytes = (value: unknown): Uint8Array | undefined => {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (value instanceof DiffImage) return value.data;
  if (typeof value !== 'string') return undefined;
  const dataUri = /^data:image\/[^;,]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(value.trim());
  if (dataUri) return Buffer.from(dataUri[1]!.replace(/\s+/g, ''), 'base64');
  const compact = value.replace(/\s+/g, '');
  if (compact.length > 32 && compact.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    const decoded = Buffer.from(compact, 'base64');
    if (isImageBytes(decoded)) return decoded;
  }
  return undefined;
};

/** The REPL's `screenshotDiff`. `load` reads a saved PNG where the REPL may read files; `save` writes the picture to `path`. */
export function createScreenshotDiff({currentPage, load, save}: {currentPage(): DiffPage | null; load?: (path: string) => Promise<Uint8Array>; save?: (path: string, bytes: Uint8Array) => Promise<unknown>}) {
  return async (options: DiffOptions = {}) => {
    const page = options.page ?? currentPage();
    if (!page) throw new Error('No page is attached. Use attachBrowserTab(targetId) or openTab(url).');
    if (options.baseline === undefined || options.baseline === null || options.baseline === '') throw new Error(NEEDS_BASELINE);
    let baseline = asBytes(options.baseline);
    if (!baseline && typeof options.baseline === 'string') {
      if (!load) throw new Error(BYTES_ONLY);
      baseline = await load(options.baseline);
    }
    if (!baseline) throw new Error(`${NEEDS_BASELINE}.`);
    const threshold = Math.min(1, Math.max(0, Number(options.threshold ?? 0.1)));
    const fresh = await page.screenshot(options.fullPage ? {fullPage: true} : {});
    const compared = await page.inWorld<Compared>(comparePictures as never, {before: Buffer.from(baseline).toString('base64'), after: Buffer.from(fresh).toString('base64'), threshold});
    if (compared.error) throw new Error(`screenshotDiff: ${compared.error}`);
    const image = new DiffImage(Buffer.from(compared.image ?? '', 'base64'));
    let savedPath = options.path;
    if (options.path) {
      if (!save) throw new Error('Here screenshotDiff cannot save its picture; display(result.image) shows it.');
      const written = await save(options.path, image.data);
      if (typeof written === 'string' && written) savedPath = written;
    }
    const total = compared.width * compared.height;
    return {matches: compared.sameSize && compared.changedPixels === 0, changedPixels: compared.changedPixels, changedRatio: total ? Math.round(compared.changedPixels / total * 1e4) / 1e4 : 0,
      width: compared.width, height: compared.height, ...savedPath ? {path: savedPath} : {}, image};
  };
}
