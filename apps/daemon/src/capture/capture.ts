import type {BrowserCdp} from '../browser/browser-cdp.ts';
import {DaemonError} from '../errors.ts';
import {decodePng, encodePng, type Image} from './png.ts';

export type CaptureInput = {targetId: string; documentCapability: string};
type Session = <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;

const SHOT_TIMEOUT_MS = 15_000, SETTLE_MS = 150, MAX_SIDE = 16_384, MAX_PIXELS = 32 * 1024 * 1024, OVERLAP_CSS = 200;
const PARTS = 'aux-capture-toolbar, aux-capture-backdrop, aux-capture-anchor';
const STYLE_ID = 'aux-capture-full-page-style', MARK = 'data-aux-capture-hidden', POPOVER = 'data-aux-capture-popover';

const missingTargetMessages = ['not found', 'no longer available', 'invalid target', 'target closed'];
const gone = (message: string) => {
  const detail = message.toLowerCase();
  return missingTargetMessages.some(marker => detail.includes(marker));
};

/** Runs `work` on the target's session; always detaches. */
export async function onTarget<T>(cdp: BrowserCdp, {targetId, documentCapability}: CaptureInput, work: (send: Session) => Promise<T>): Promise<T> {
  let sessionId: string;
  try {
    ({sessionId} = await cdp.send<{sessionId: string}>('Target.attachToTarget', {targetId, flatten: true}));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new DaemonError(gone(message) ? 'NOT_FOUND' : 'INTERNAL_SERVER_ERROR', message);
  }
  const send: Session = (method, params = {}) => cdp.send(method, params, sessionId);
  try {
    await send('Page.enable', {documentCapability});
    await send('Runtime.enable');
    return await work(send);
  } finally {
    await cdp.send('Target.detachFromTarget', {sessionId}).catch(() => {});
  }
}

/** Evaluates `expression` in the page and answers its value. */
const evaluate = async <T>(send: Session, expression: string): Promise<T> =>
  ((await send<{result?: {value?: T}}>('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true})).result?.value) as T;
const SETTLE = `new Promise(done => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => done(true))), ${SETTLE_MS}))`;

async function shot(send: Session, empty: string): Promise<Buffer> {
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new DaemonError('INTERNAL_SERVER_ERROR', empty)), SHOT_TIMEOUT_MS).unref());
  const {data} = await Promise.race([send<{data?: string}>('Page.captureScreenshot', {format: 'png'}), timeout]);
  if (!data) throw new DaemonError('INTERNAL_SERVER_ERROR', empty);
  return Buffer.from(data, 'base64');
}
const dataUrl = (png: Buffer) => ({dataUrl: `data:image/png;base64,${png.toString('base64')}`});

/** The visible area, with the toolbar's own parts hidden (an open popover closed) and always put back. */
export const viewport = (cdp: BrowserCdp, input: CaptureInput) => onTarget(cdp, input, async send => {
  await evaluate(send, `(() => { for (const part of document.querySelectorAll(${JSON.stringify(PARTS)})) {
    if (part.matches?.(':popover-open')) { part.setAttribute('${POPOVER}', ''); part.hidePopover(); }
    part.setAttribute('${MARK}', part.style.visibility); part.style.visibility = 'hidden'; } return ${SETTLE}; })()`);
  try {
    return dataUrl(await shot(send, 'Viewport capture returned no image data.'));
  } finally {
    await evaluate(send, `(() => { for (const part of document.querySelectorAll('[${MARK}]')) { part.style.visibility = part.getAttribute('${MARK}'); part.removeAttribute('${MARK}');
      if (part.hasAttribute('${POPOVER}')) { part.removeAttribute('${POPOVER}'); part.showPopover?.(); } } })()`).catch(() => {});
  }
});

export const TOO_SHORT = 'This window is too short to capture the whole page. Make it taller and try again.';
/** Where each tile starts, in CSS pixels: one viewport each, overlapping by `overlap`, the last at the page's foot. A viewport
 * no taller than the overlap would never move down the page, so it is refused; each tile starts at least a pixel lower. */
export function tileTops(height: number, view: number, overlap: number): number[] {
  // A page no taller than the window is one tile, whatever the window.
  if (view > 0 && height <= view) return [0];
  if (!(view > overlap)) throw new DaemonError('BAD_REQUEST', TOO_SHORT);
  const tops = [0], step = Math.max(1, view - overlap);
  while (tops.at(-1)! + view < height) tops.push(Math.min(tops.at(-1)! + step, height - view));
  return tops;
}

/** The tiles joined: each drawn from the first row the earlier ones did not fill, at the first image's scale. */
export function joinTiles(tiles: Image[], tops: number[], cssWidth: number, cssHeight: number): Image {
  const scale = tiles[0]!.width / cssWidth, width = tiles[0]!.width, height = Math.round(cssHeight * scale), out = Buffer.alloc(width * height * 4);
  let filled = 0;
  tiles.forEach((tile, index) => {
    const offset = Math.round(tops[index]! * scale), copyWidth = Math.min(width, tile.width) * 4;
    for (let row = Math.max(filled, offset); row < Math.min(height, offset + tile.height); row++) {
      tile.pixels.copy(out, row * width * 4, (row - offset) * tile.width * 4, (row - offset) * tile.width * 4 + copyWidth);
      filled = row + 1;
    }
  });
  return {width, height, pixels: out};
}

/** The whole page, in tiles joined into one PNG. */
export const fullPage = (cdp: BrowserCdp, input: CaptureInput) => onTarget(cdp, input, async send => {
  const metrics = await send<{cssContentSize?: {width: number; height: number}; contentSize?: {width: number; height: number}}>('Page.getLayoutMetrics');
  const content = metrics.cssContentSize ?? metrics.contentSize;
  if (!content) throw new DaemonError('INTERNAL_SERVER_ERROR', 'Full-page capture could not read layout metrics.');
  const view = await evaluate<{width?: number; height?: number; x?: number; y?: number; ratio?: number}>(send, '({width: innerWidth, height: innerHeight, x: scrollX, y: scrollY, ratio: devicePixelRatio})') ?? {};
  // A page that answers no viewport can't be tiled: refused, not taken as one pixel tall.
  if (!(Number(view.height) > 0) || !(Number(view.width) > 0)) throw new DaemonError('INTERNAL_SERVER_ERROR', 'Full-page capture could not read the window size.');
  const ratio = view.ratio || 1, viewHeight = view.height!, cap = MAX_SIDE / ratio;
  const width = Math.min(content.width, cap), height = Math.min(content.height, cap);
  if (width * height * ratio * ratio > MAX_PIXELS) throw new DaemonError('BAD_REQUEST', 'This page is too large; capture a smaller area.');
  const tops = tileTops(height, viewHeight, OVERLAP_CSS + Math.ceil(ratio)), tiles: Image[] = [];
  // No smooth scrolling and no toolbar while tiling; the page undoes it itself if it is hidden or closed mid-capture.
  await evaluate(send, `(() => { const style = document.createElement('style'); style.id = '${STYLE_ID}';
    style.textContent = 'html, body { scroll-behavior: auto !important } ${PARTS} { visibility: hidden !important }';
    document.documentElement.append(style);
    const undo = () => { style.remove(); for (const each of document.querySelectorAll('[${MARK}]')) { each.style.visibility = each.getAttribute('${MARK}'); each.removeAttribute('${MARK}'); } };
    addEventListener('pagehide', undo, {once: true}); document.addEventListener('visibilitychange', () => document.hidden && undo(), {once: true}); })()`);
  try {
    for (const [index, top] of tops.entries()) {
      await evaluate(send, `(() => { scrollTo(0, ${top}); return ${SETTLE}; })()`);
      tiles.push(decodePng(await shot(send, 'Full-page capture returned no image data.')));
      // Fixed and sticky parts once, in the first tile.
      if (index === 0 && tops.length > 1) await evaluate(send, `(() => { for (const each of document.querySelectorAll('body *')) { const position = getComputedStyle(each).position;
        if ((position === 'fixed' || position === 'sticky') && !each.hasAttribute('${MARK}')) { each.setAttribute('${MARK}', each.style.visibility); each.style.visibility = 'hidden'; } } })()`);
    }
  } finally {
    await evaluate(send, `(() => { document.getElementById('${STYLE_ID}')?.remove(); for (const each of document.querySelectorAll('[${MARK}]')) { each.style.visibility = each.getAttribute('${MARK}'); each.removeAttribute('${MARK}'); }
      scrollTo(${view.x ?? 0}, ${view.y ?? 0}); })()`).catch(() => {});
  }
  return dataUrl(encodePng(joinTiles(tiles, tops, view.width || width, height)));
});
