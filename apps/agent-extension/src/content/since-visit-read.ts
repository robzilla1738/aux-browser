import type {BlockKind, PageBlock} from '../worker/since-visit-diff.ts';

/** Where each part of a block's text came from, so a character range maps back to the page. */
export type Segment = {node: Text | null; start: number; length: number};
export type Reading = {blocks: PageBlock[]; elements: Element[]; segments: Segment[][]};

/** A crash guard only: far past any real page. */
const MAX_BLOCKS = 20_000;
const MAX_CHARS = 4_000_000;
const SLICE_MS = 8;

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'VIDEO', 'AUDIO', 'IFRAME', 'OBJECT', 'EMBED', 'SELECT', 'TEXTAREA', 'INPUT', 'BUTTON', 'OPTION', 'DATALIST', 'NAV', 'ASIDE', 'DIALOG', 'MENU']);
const SKIP_ROLES = new Set(['navigation', 'complementary', 'search', 'status', 'timer', 'marquee', 'progressbar', 'alert', 'menu', 'menubar', 'toolbar', 'tablist', 'dialog', 'alertdialog', 'banner', 'contentinfo']);
const AD_CLASSES = ['ad', 'ads', 'advert', 'advertisement', 'ad-slot', 'ad-container', 'ad-unit', 'adsbygoogle', 'sponsored', 'dfp-ad'];
const BLOCK_TAGS = new Set(['P', 'LI', 'DT', 'DD', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TD', 'TH', 'CAPTION', 'BLOCKQUOTE', 'PRE', 'FIGCAPTION', 'SUMMARY', 'LEGEND', 'DIV', 'SECTION', 'ARTICLE', 'MAIN', 'HEADER', 'FOOTER', 'BODY', 'TABLE', 'TR', 'UL', 'OL', 'DL', 'FORM', 'FIELDSET', 'DETAILS', 'FIGURE', 'ADDRESS', 'HR']);
const INLINE_TAGS = new Set(['A', 'ABBR', 'B', 'BDI', 'BDO', 'CITE', 'CODE', 'DATA', 'DEL', 'DFN', 'EM', 'I', 'INS', 'KBD', 'LABEL', 'MARK', 'Q', 'S', 'SAMP', 'SMALL', 'SPAN', 'STRONG', 'SUB', 'SUP', 'TIME', 'U', 'VAR', 'WBR', 'FONT', 'RELATIVE-TIME', 'TIME-AGO', 'LOCAL-TIME']);

function kindOf(element: Element): BlockKind {
  const tag = element.tagName;
  const role = element.getAttribute('role');
  if (/^H[1-6]$/.test(tag) || role === 'heading') return 'heading';
  if (tag === 'LI' || tag === 'DT' || tag === 'DD' || role === 'listitem') return 'item';
  if (tag === 'TD' || tag === 'TH' || role === 'cell' || role === 'gridcell') return 'cell';
  if (tag === 'PRE') return 'code';
  if (tag === 'BLOCKQUOTE') return 'quote';
  return 'text';
}

/** Page chrome: a header or footer of the page itself, not of an article inside it. */
const pageChrome = (element: Element) => (element.tagName === 'HEADER' || element.tagName === 'FOOTER') && !element.parentElement?.closest('article, main, [role="main"]');

function isAd(element: Element): boolean {
  if (element.hasAttribute('data-ad') || element.hasAttribute('data-ad-slot') || element.hasAttribute('data-ad-client') || element.id.startsWith('google_ads')) return true;
  const label = element.getAttribute('aria-label');
  if (label === 'Advertisement' || label === 'Sponsored') return true;
  for (const name of AD_CLASSES) if (element.classList.contains(name)) return true;
  return false;
}

/** The part of the page to read: its one main region when it has one with real text, else the whole body. */
function rootOf(document: Document): Element | null {
  const mains = [...document.querySelectorAll('main, [role="main"]')].filter(main => !main.parentElement?.closest('main, [role="main"]'));
  const main = mains.length === 1 ? mains[0]! : null;
  return main && (main.textContent ?? '').trim().length >= 200 ? main : document.body;
}

export type ReadOptions = {
  /** Gives the page its turn; the worker-free default waits for the scheduler. */
  pause?: () => Promise<void>;
  now?: () => number;
  /** Elements Aux added itself (the highlight overlay), never read. */
  ignore?: Element | null;
};

const defaultPause = () => {
  const scheduler = (globalThis as {scheduler?: {yield?: () => Promise<void>}}).scheduler;
  return scheduler?.yield ? scheduler.yield() : new Promise<void>(resolve => setTimeout(resolve, 0));
};

/** Reads the page; a page that keeps replacing itself under the reading is read again, at most three times. */
export async function readPage(document: Document, options: ReadOptions = {}): Promise<Reading | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const reading = await readOnce(document, options);
    if (reading) return reading;
  }
  return null;
}

async function readOnce(document: Document, {pause = defaultPause, now = () => performance.now(), ignore = null}: ReadOptions): Promise<Reading | null> {
  const view = document.defaultView;
  const reading: Reading = {blocks: [], elements: [], segments: []};
  const root = rootOf(document);
  if (!root) return reading;

  const blockOf = new Map<Element, number>();
  const isBlock = new Map<Element, boolean>();
  const visible = new Map<Element, boolean>();
  const separate = new Set<number>();
  let chars = 0;

  const blockElement = (start: Element): Element => {
    for (let element: Element | null = start; element; element = element.parentElement) {
      if (element === root) return root;
      let known = isBlock.get(element);
      if (known === undefined) {
        if (BLOCK_TAGS.has(element.tagName)) known = true;
        else if (INLINE_TAGS.has(element.tagName)) known = false;
        else {
          const display = view?.getComputedStyle(element).display ?? 'block';
          known = !display.startsWith('inline') && display !== 'contents';
        }
        isBlock.set(element, known);
      }
      if (known) return element;
    }
    return root;
  };
  const shown = (element: Element) => {
    let known = visible.get(element);
    if (known === undefined) {
      const check = (element as Element & {checkVisibility?: (options: object) => boolean}).checkVisibility;
      known = check ? check.call(element, {visibilityProperty: true, opacityProperty: true}) : true;
      visible.set(element, known);
    }
    return known;
  };

  const walker = document.createTreeWalker(root, 1 | 4, {
    acceptNode(node) {
      if (node.nodeType !== 1) return 1;
      const element = node as Element;
      if (element === ignore || SKIP_TAGS.has(element.tagName.toUpperCase()) || element.hasAttribute('hidden') || element.getAttribute('aria-hidden') === 'true') return 2;
      if (element.matches('[contenteditable]:not([contenteditable="false"])')) return 2;
      const role = element.getAttribute('role');
      if ((role && SKIP_ROLES.has(role)) || pageChrome(element) || isAd(element)) return 2;
      return 1;
    },
  });

  let sliceStarted = now();
  let steps = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (++steps % 256 === 0 && now() - sliceStarted > SLICE_MS) {
      await pause();
      sliceStarted = now();
      // The page replaced the part being read while it had its turn: the walk would stop short, so start over.
      if (!node.isConnected) return null;
    }
    if (node.nodeType === 1) {
      if ((node as Element).tagName === 'BR') {
        const index = blockOf.get(blockElement((node as Element).parentElement ?? root));
        if (index !== undefined) separate.add(index);
      }
      continue;
    }
    const text = node as Text;
    if (!/\S/.test(text.data)) continue;
    const parent = text.parentElement;
    if (!parent) continue;
    const element = blockElement(parent);
    if (!shown(parent === element ? element : parent) || !shown(element)) continue;
    let index = blockOf.get(element);
    if (index === undefined) {
      if (reading.blocks.length >= MAX_BLOCKS) break;
      index = reading.blocks.length;
      blockOf.set(element, index);
      reading.blocks.push({kind: kindOf(element), text: ''});
      reading.elements.push(element);
      reading.segments.push([]);
    }
    const block = reading.blocks[index]!;
    const segments = reading.segments[index]!;
    if (separate.delete(index) && block.text) {
      segments.push({node: null, start: block.text.length, length: 1});
      block.text += '\n';
    }
    const start = block.text.length;
    segments.push({node: text, start, length: text.data.length});
    block.text += text.data;
    const time = parent.closest('time, relative-time, time-ago, local-time');
    if (time && element.contains(time)) (block.times ??= []).push([start, start + text.data.length]);
    chars += text.data.length;
    if (chars > MAX_CHARS) break;
  }
  return reading;
}

/** The page ranges for character ranges of one block. */
export function rangesOf(document: Document, segments: Segment[], ranges: Array<[number, number]>): Range[] {
  const found: Range[] = [];
  for (const [start, end] of ranges) {
    for (const segment of segments) {
      if (!segment.node || !segment.node.isConnected) continue;
      const from = Math.max(start, segment.start);
      const to = Math.min(end, segment.start + segment.length);
      if (from >= to) continue;
      const range = document.createRange();
      range.setStart(segment.node, from - segment.start);
      range.setEnd(segment.node, Math.min(to - segment.start, segment.node.data.length));
      found.push(range);
    }
  }
  return found;
}
