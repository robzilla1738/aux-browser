import type {PageDiff} from '../worker/since-visit-diff.ts';
import {defineFeature} from './registry.ts';
import {rangesOf, readPage, type Reading} from './since-visit-read.ts';

/** The page is read once nothing has changed for this long, or after the longer wait whatever it does. */
const QUIET_MS = 800;
const SETTLE_MAX_MS = 8_000;
/** Looking at the page this long (visible, in front) counts as having seen what changed. */
const LOOK_MS = 10_000;
/** Coming back to a tab after this long is a new visit. */
const AWAY_MS = 5 * 60_000;
const HIGHLIGHT = 'aux-since-visit';
/** The overlay's fade, in and out (STYLE). */
const FADE_MS = 160;
const FALLBACK_ACCENT = '#0a84ff';

// The overlay keeps the page's colour scheme, so the veil's Canvas is the colour the browser paints this page on.
const STYLE = `
:host{all:initial;color-scheme:inherit;position:fixed;inset:0;pointer-events:none;z-index:2147483646;contain:strict}
svg{position:absolute;inset:0;width:100%;height:100%;opacity:0;transition:opacity ${FADE_MS}ms ease}
svg[data-shown]{opacity:1}
@media (prefers-reduced-motion:reduce){svg{transition:none}}`;

type Box = {left: number; top: number; right: number; bottom: number};
const SVG = 'http://www.w3.org/2000/svg';
const PAD = 6;
const RADIUS = 8;

const pageAddress = (href: string) => href.split('#')[0]!;
const reducedMotion = () => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;

/** Whether a computed CSS background color is fully transparent (legacy comma syntax or CSS Color 4 slash-alpha). */
export function isTransparentColor(color: string): boolean {
  if (!color || color === 'transparent') return true;
  if (/^(?:rgba|hsla)\([^,]+,[^,]+,[^,]+,\s*(?:0+(?:\.0+)?|\.0+)%?\)$/i.test(color)) return true;
  return /\/\s*(?:0+(?:\.0+)?|\.0+)%?\)$/.test(color);
}

/**
 * The page's own background, which the veil fades unchanged content towards. A page that sets none shows the
 * browser's canvas for its colour scheme (dark for a dark page), which `Canvas` names in the overlay's own scheme.
 */
function pageBackground(): string {
  for (const element of [document.body, document.documentElement]) {
    if (!element) continue;
    const color = getComputedStyle(element).backgroundColor;
    if (!isTransparentColor(color)) return color;
  }
  return 'Canvas';
}

function roundedRect({left, top, right, bottom}: Box): string {
  const r = Math.min(RADIUS, (right - left) / 2, (bottom - top) / 2);
  return `M${left + r} ${top}H${right - r}A${r} ${r} 0 0 1 ${right} ${top + r}V${bottom - r}A${r} ${r} 0 0 1 ${right - r} ${bottom}H${left + r}A${r} ${r} 0 0 1 ${left} ${bottom - r}V${top + r}A${r} ${r} 0 0 1 ${left + r} ${top}Z`;
}

defineFeature('since-visit', ({send}) => {
  const cleanups: Array<() => void> = [];
  let tracking = false;
  let generation = 0;
  let url = '';
  let reading: Reading | null = null;
  let diff: PageDiff | null = null;
  let active = false;
  let current = 0;
  let accent = FALLBACK_ACCENT;
  let looked = false;
  let dirty = false;
  let lookedFor = 0;
  let visibleSince: number | undefined;
  let hiddenAt: number | undefined;
  let lookTimer: ReturnType<typeof setTimeout> | undefined;
  let saving: {generation: number; done: Promise<void>} | undefined;
  let rechecking: ReturnType<typeof setTimeout> | undefined;

  // ---- The overlay: one fixed layer, never in the way of the page (no pointer events, hidden from assistive tech).
  let host: HTMLElement | null = null;
  let drawing: SVGSVGElement | null = null;
  let style: HTMLStyleElement | null = null;
  let veil = 'Canvas';
  let frame = 0;
  let watching: Array<() => void> = [];
  /** Stops a fade-out under way, leaving the overlay up: a show during it fades back in from where it was. */
  let stopLeaving: (() => void) | undefined;

  const report = () => send({type: 'since-visit:state', changes: diff?.groups ?? 0, active, current, url});

  /** Each stop's on-screen box: its blocks, neighbours that touch joined into one. */
  function stops(): Box[][] {
    const boxes: Box[][] = Array.from({length: diff?.groups ?? 0}, () => []);
    for (const change of diff?.changes ?? []) {
      const element = reading?.elements[change.index];
      if (!element?.isConnected) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      const box = {left: rect.left - PAD, top: rect.top - PAD, right: rect.right + PAD, bottom: rect.bottom + PAD};
      const group = boxes[change.group]!;
      const last = group.at(-1);
      if (last && box.top - last.bottom < 2 * PAD + 12 && box.left < last.right && box.right > last.left) {
        last.left = Math.min(last.left, box.left);
        last.right = Math.max(last.right, box.right);
        last.bottom = Math.max(last.bottom, box.bottom);
      } else group.push(box);
    }
    return boxes;
  }

  function draw() {
    frame = 0;
    if (!drawing || !active) return;
    const width = innerWidth;
    const height = innerHeight;
    const onScreen = (box: Box) => box.bottom > 0 && box.top < height && box.right > 0 && box.left < width;
    let shape = `M0 0H${width}V${height}H0Z`;
    const marks: SVGElement[] = [];
    stops().forEach((group, index) => {
      for (const box of group) {
        if (!onScreen(box)) continue;
        shape += roundedRect(box);
        const fill = document.createElementNS(SVG, 'path');
        fill.setAttribute('d', roundedRect(box));
        fill.setAttribute('fill', accent);
        fill.setAttribute('fill-opacity', index === current ? '0.12' : '0.06');
        if (index === current) {
          fill.setAttribute('stroke', accent);
          fill.setAttribute('stroke-opacity', '0.45');
          fill.setAttribute('stroke-width', '1.5');
        }
        const bar = document.createElementNS(SVG, 'rect');
        for (const [name, value] of Object.entries({x: box.left + 2, y: box.top + 6, width: 3, height: Math.max(0, box.bottom - box.top - 12), rx: 1.5, fill: accent})) bar.setAttribute(name, String(value));
        marks.push(fill, bar);
      }
    });
    const shade = document.createElementNS(SVG, 'path');
    shade.setAttribute('d', shape);
    shade.setAttribute('fill', veil);
    shade.setAttribute('fill-opacity', '0.62');
    shade.setAttribute('fill-rule', 'evenodd');
    drawing.replaceChildren(shade, ...marks);
  }
  const redraw = () => void (frame ||= requestAnimationFrame(draw));

  /** The new words inside edited blocks, marked in place so they follow the text wherever it moves. */
  function markWords() {
    const highlights = (globalThis as {CSS?: {highlights?: Map<string, unknown>}}).CSS?.highlights;
    const HighlightType = (globalThis as {Highlight?: new (...ranges: Range[]) => unknown}).Highlight;
    if (!highlights || !HighlightType || !reading || !diff) return;
    const ranges = diff.changes.flatMap(change => rangesOf(document, reading!.segments[change.index] ?? [], change.ranges));
    highlights.set(HIGHLIGHT, new HighlightType(...ranges));
    style ??= document.createElement('style');
    style.textContent = `::highlight(${HIGHLIGHT}){background-color:color-mix(in srgb,${accent} 26%,transparent);color:inherit}`;
    if (!style.isConnected) (document.head ?? document.documentElement).append(style);
  }

  function show() {
    if (!diff || diff.groups === 0) return;
    if (!host) {
      host = document.createElement('aux-since-visit');
      host.setAttribute('aria-hidden', 'true');
      const sheet = document.createElement('style');
      sheet.textContent = STYLE;
      drawing = document.createElementNS(SVG, 'svg') as SVGSVGElement;
      host.attachShadow({mode: 'open'}).append(sheet, drawing);
    }
    stopLeaving?.();
    if (!host.isConnected) document.documentElement.append(host);
    veil = pageBackground();
    markWords();
    active = true;
    const listen = <K extends keyof WindowEventMap>(type: K, listener: (event: WindowEventMap[K]) => void, options: AddEventListenerOptions) => {
      addEventListener(type, listener, options);
      watching.push(() => removeEventListener(type, listener, options));
    };
    listen('scroll', redraw, {capture: true, passive: true});
    listen('resize', redraw, {passive: true});
    listen('keydown', event => event.key === 'Escape' && (hide(), void report()), {capture: true});
    const moved = new MutationObserver(redraw);
    moved.observe(document.body ?? document.documentElement, {subtree: true, childList: true, attributes: true, characterData: true});
    watching.push(() => moved.disconnect());
    draw();
    requestAnimationFrame(() => active && drawing?.toggleAttribute('data-shown', true));
  }

  /** The overlay fades out as it faded in, and leaves the page once it has (at once with reduced motion, or when it
   * never came in); a timer stands in for a `transitionend` that never fires. */
  function hide() {
    active = false;
    for (const stop of watching.splice(0)) stop();
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    (globalThis as {CSS?: {highlights?: Map<string, unknown>}}).CSS?.highlights?.delete(HIGHLIGHT);
    style?.remove();
    const svg = drawing;
    const layer = host;
    if (!svg || !layer?.isConnected || stopLeaving) return;
    const leave = () => {
      stopLeaving?.();
      svg.replaceChildren();
      layer.remove();
    };
    if (reducedMotion() || !svg.hasAttribute('data-shown')) return leave();
    const timer = setTimeout(leave, FADE_MS + 100);
    svg.addEventListener('transitionend', leave);
    stopLeaving = () => {
      clearTimeout(timer);
      svg.removeEventListener('transitionend', leave);
      stopLeaving = undefined;
    };
    svg.toggleAttribute('data-shown', false);
  }

  function goTo(index: number) {
    current = index;
    draw();
    const change = diff?.changes.find(candidate => candidate.group === index && reading?.elements[candidate.index]?.isConnected);
    reading?.elements[change?.index ?? -1]?.scrollIntoView({block: 'center', behavior: reducedMotion() ? 'instant' : 'smooth'});
  }

  /**
   * A page that re-renders (a feed recycling its rows, an inbox redrawn) replaces the elements a change was read from:
   * each such change is found again in a fresh reading, as the block of the same kind and text. One the page no longer
   * holds is dropped, and the pill told, so it never counts a change the page cannot show.
   */
  async function refind(): Promise<void> {
    const held = diff;
    const was = reading;
    if (!held?.groups || !was || held.changes.every(change => was.elements[change.index]?.isConnected)) return;
    const mine = generation;
    const latest = await read();
    if (mine !== generation || diff !== held || !latest) return;
    const indexOf = new Map(latest.elements.map((element, index) => [element, index]));
    const used = new Set<number>();
    const found = held.changes.map(change => {
      const index = indexOf.get(was.elements[change.index]!);
      if (index !== undefined) used.add(index);
      return index;
    });
    const sameBlocks = new Map<string, number[]>();
    latest.blocks.forEach((block, index) => {
      const key = `${block.kind}\n${block.text}`;
      const list = sameBlocks.get(key);
      if (list) list.push(index);
      else sameBlocks.set(key, [index]);
    });
    const groups = new Map<number, number>();
    const changes = held.changes.flatMap((change, at) => {
      const block = was.blocks[change.index]!;
      const index = found[at] ?? sameBlocks.get(`${block.kind}\n${block.text}`)?.find(candidate => !used.has(candidate));
      if (index === undefined) return [];
      used.add(index);
      if (!groups.has(change.group)) groups.set(change.group, groups.size);
      return [{...change, index, group: groups.get(change.group)!}];
    });
    reading = latest;
    diff = {...held, changes, groups: groups.size};
    if (current >= diff.groups) current = 0;
    if (!diff.groups) hide();
    else if (active) {
      markWords();
      redraw();
    }
    void report();
  }

  /** While there are changes, checks after the page settles a moment that it still holds them. */
  function recheck() {
    if (rechecking || !diff?.groups) return;
    rechecking = setTimeout(() => {
      rechecking = undefined;
      void refind();
    }, QUIET_MS);
  }

  // ---- The visit: settle, read, compare; look; keep the reading the person last saw.

  const settled = (mine: number) =>
    new Promise<void>(resolve => {
      let quiet: ReturnType<typeof setTimeout>;
      const done = () => (clearTimeout(quiet), clearTimeout(limit), observer.disconnect(), resolve());
      const observer = new MutationObserver(() => {
        clearTimeout(quiet);
        quiet = setTimeout(done, QUIET_MS);
      });
      const limit = setTimeout(done, SETTLE_MAX_MS);
      quiet = setTimeout(done, QUIET_MS);
      observer.observe(document.documentElement, {subtree: true, childList: true, characterData: true});
      if (mine !== generation) done();
    });

  const read = () => readPage(document, {ignore: host});

  /** Makes the page as it is now its last reading. One the page moved on from while it was read is not this page's. */
  function save(): Promise<void> {
    const mine = generation;
    const address = url;
    if (saving?.generation === mine) return saving.done;
    const done: Promise<void> = (async () => {
      const latest = await read();
      if (mine !== generation || pageAddress(location.href) !== address || !latest || !tracking) return;
      await send({type: 'since-visit:seen', url: address, blocks: latest.blocks});
      dirty = false;
    })().finally(() => {
      if (saving?.done === done) saving = undefined;
    });
    saving = {generation: mine, done};
    return done;
  }

  function markLooked() {
    clearTimeout(lookTimer);
    if (looked) return;
    looked = true;
    void save();
  }

  /** Counts time in front; ten seconds of it is a look. */
  function followLooking() {
    clearTimeout(lookTimer);
    if (looked || !diff) return;
    if (document.visibilityState === 'visible') {
      visibleSince = Date.now();
      lookTimer = setTimeout(markLooked, Math.max(0, LOOK_MS - lookedFor));
    } else if (visibleSince !== undefined) {
      lookedFor += Date.now() - visibleSince;
      visibleSince = undefined;
    }
  }

  async function begin() {
    const mine = ++generation;
    hide();
    clearTimeout(rechecking);
    rechecking = undefined;
    const shown = (diff?.groups ?? 0) > 0;
    url = pageAddress(location.href);
    reading = diff = null;
    current = 0;
    looked = dirty = false;
    lookedFor = 0;
    visibleSince = undefined;
    // The pill showed the last visit's changes; until this visit is read there are none to show.
    if (shown) void report();
    if (document.visibilityState !== 'visible') return;
    await settled(mine);
    if (mine !== generation) return;
    const latest = await read();
    if (mine !== generation || !latest) return;
    const answer = (await send({type: 'since-visit:visit', url, blocks: latest.blocks})) as PageDiff | {tracked: false} | undefined;
    if (mine !== generation || !answer) return;
    if (!('changes' in answer)) return stop();
    reading = latest;
    diff = answer;
    void report();
    followLooking();
  }

  function stop() {
    tracking = false;
    generation++;
    clearTimeout(lookTimer);
    clearTimeout(rechecking);
    rechecking = undefined;
    hide();
    for (const cleanup of cleanups.splice(0)) cleanup();
    reading = diff = null;
  }

  function onVisibility() {
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now();
      if (looked && dirty) void save();
    } else {
      const away = hiddenAt !== undefined && Date.now() - hiddenAt >= AWAY_MS;
      hiddenAt = undefined;
      if (!diff || away) {
        void begin();
        return;
      }
    }
    followLooking();
  }

  /**
   * The page moved to another address without loading (a single-page app): that is a new visit. The old page's content
   * is already gone by then, so its reading stays the one from the look.
   */
  function onAddress() {
    if (tracking && pageAddress(location.href) !== url) void begin();
  }

  function track() {
    if (tracking) return;
    tracking = true;
    const changed = new MutationObserver(() => {
      dirty = true;
      onAddress();
      recheck();
    });
    changed.observe(document.documentElement, {subtree: true, childList: true, characterData: true});
    document.addEventListener('visibilitychange', onVisibility);
    addEventListener('popstate', onAddress);
    const navigation = (globalThis as {navigation?: EventTarget}).navigation;
    navigation?.addEventListener('navigatesuccess', onAddress);
    cleanups.push(
      () => changed.disconnect(),
      () => document.removeEventListener('visibilitychange', onVisibility),
      () => removeEventListener('popstate', onAddress),
      () => navigation?.removeEventListener('navigatesuccess', onAddress),
    );
    void begin();
  }

  async function command(name: unknown, given: unknown): Promise<{ok: boolean}> {
    if (!tracking || !diff?.groups) return {ok: false};
    await refind();
    if (!tracking || !diff?.groups) return {ok: false};
    if (typeof given === 'string' && /^#[0-9a-f]{6}$/i.test(given)) accent = given;
    const groups = diff.groups;
    if (name === 'toggle') {
      if (active) hide();
      else {
        show();
        // Start at the first change on screen or below; bring it into view when none is visible.
        const boxes = stops();
        const visible = boxes.findIndex(group => group.some(box => box.bottom > 0 && box.top < innerHeight));
        const below = boxes.findIndex(group => group.some(box => box.top >= 0));
        if (visible >= 0) {
          current = visible;
          draw();
        } else goTo(below >= 0 ? below : 0);
        markLooked();
      }
    } else if (name === 'next' || name === 'previous') {
      if (!active) {
        show();
        markLooked();
        goTo(name === 'next' ? 0 : groups - 1);
      } else goTo((current + (name === 'next' ? 1 : groups - 1)) % groups);
    } else return {ok: false};
    void report();
    return {ok: true};
  }

  return {
    message(message: {type?: string; command?: unknown; accent?: unknown}) {
      if (message.type === 'since-visit:track') track();
      else if (message.type === 'since-visit:untrack') stop();
      else if (message.type === 'since-visit:command') return command(message.command, message.accent);
      return {ok: true};
    },
    dispose: stop,
  };
});
