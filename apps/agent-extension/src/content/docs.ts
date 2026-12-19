import type {Box} from './geometry.ts';

export const DOCS_PAGE = /^https:\/\/docs\.google\.com\/document\//;
export const WAITS = {clickGapMs: 50, findOpenMs: 500, findTypedMs: 300, findStepMs: 200, focusMs: 100, pasteMs: 100, afterMs: 100};
export const ERRORS = {
  notReady: 'Google Docs editor is not ready.',
  relocate: 'Aux lost track of the selection in Google Docs. Select the text again and retry.',
  replace: 'Google Docs did not accept the replacement. Select the text again and retry.',
};
// Written as escapes and as alternatives: the four are invisible, and a zero-width joiner inside a
// character class reads as part of a joined sequence.
const ZERO_WIDTH = /​|‌|‍|﻿/g;
const PIECE = /"s":"((?:[^"\\]|\\.)*)"/g;
const ESCAPE = /\\(u[0-9a-fA-F]{4}|.)/gs;
const TOUCHING = 0.01;
const SKIP_WITHIN = 3;

export type Positions = {startIndex: number; endIndex: number};
export type DocsSelection = {text: string; rects: Box[]; positions?: Positions; canApply: boolean};
/** One drawn rectangle of text, placed in the document's text. */
export type Mapped = {element: Element; label: string; start: number; end: number};

/** Line ends made `\n` and zero-width characters out: the text and the selection are compared in this form. */
export const normalise = (text: string) => text.replace(/\r\n?/g, '\n').replace(ZERO_WIDTH, '');

/** The copied text as a selection's text; blank is none. */
export function cleanText(text: string): string | undefined {
  const cleaned = normalise(text);
  return cleaned.trim() ? cleaned : undefined;
}

/** One `"s"` value of Docs' model as text: `\t` four spaces, `\n` a line end, `\f` nothing, `\uXXXX` its character. */
export const unescapePiece = (piece: string) =>
  piece.replace(ESCAPE, (_, escaped: string) =>
    escaped === 't' ? '    ' : escaped === 'n' ? '\n' : escaped === 'f' ? '' : escaped.length === 5 ? String.fromCharCode(parseInt(escaped.slice(1), 16)) : escaped);

/** The text of one model script: every `"s"` value in order. */
export const modelPieces = (script: string) => [...script.matchAll(PIECE)].map(([, piece]) => unescapePiece(piece!)).join('');

/** Where `needle` starts in `text`, overlapping matches counted. */
export function matchesOf(text: string, needle: string): number[] {
  const found = [];
  for (let at = text.indexOf(needle); needle && at !== -1; at = text.indexOf(needle, at + 1)) found.push(at);
  return found;
}

const skip = (text: string, cursor: number, character: string) => {
  const next = text.indexOf(character, cursor);
  return next !== -1 && next - cursor <= SKIP_WITHIN ? next + 1 : cursor;
};

/** The drawn text placed in the document's text: paragraphs of `rect[aria-label]`, each label found from a running cursor. */
export function mapDrawn(text: string, paragraphs: Element[][]): Mapped[] {
  const map: Mapped[] = [];
  let cursor = 0;
  for (const rects of paragraphs) {
    rects.forEach((element, index) => {
      const label = normalise(element.getAttribute('aria-label') ?? '');
      const start = label ? text.indexOf(label, cursor) : -1;
      if (start === -1) return;
      map.push({element, label, start, end: start + label.length});
      cursor = start + label.length;
      const next = rects[index + 1];
      const number = (of: Element, name: string) => Number.parseFloat(of.getAttribute(name) ?? '0');
      if (next && Math.abs(number(element, 'x') + number(element, 'width') - number(next, 'x')) > TOUCHING) cursor = skip(text, cursor, ' ');
    });
    cursor = skip(text, cursor, '\n');
  }
  return map;
}

const overlaps = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** Steps 3 of 7a: the match of `needle` that best fits the drawn text under the selection's boxes. */
export function pickByOverlap(text: string, needle: string, map: Mapped[], boxes: Box[], boxOf: (element: Element) => Box): Positions | undefined {
  const under = map.filter(entry => boxes.some(selected => overlaps(boxOf(entry.element), selected)));
  if (!under.length) return undefined;
  const spanStart = Math.min(...under.map(entry => entry.start));
  const spanEnd = Math.max(...under.map(entry => entry.end));
  let best: {score: number; at: number} | undefined;
  for (const at of matchesOf(text, needle)) {
    const end = at + needle.length;
    const score = Math.max(0, Math.min(end, spanEnd) - Math.max(at, spanStart)) * 1000 - Math.abs(at - spanStart) - Math.abs(end - spanEnd);
    if (!best || score > best.score) best = {score, at};
  }
  return best && {startIndex: best.at, endIndex: best.at + needle.length};
}

export type DocsDeps = {
  document: Document;
  timer(fire: () => void, ms: number): () => void;
  url(): string;
  /** The width of `text` drawn in `font` (a 2D canvas). */
  measure(text: string, font: string): number;
  isMac: boolean;
};

const boxOf = (element: Element): Box => {
  const rect = element.getBoundingClientRect();
  return {left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom};
};

export function createDocs({document, timer, url, measure, isMac}: DocsDeps) {
  const wait = (ms: number) => new Promise<void>(resolve => timer(resolve, ms));
  // Each model script's text, kept while the script is: Docs adds chunks as a long document loads.
  const pieces = new WeakMap<Element, string>();
  let map: Mapped[] | undefined;

  /** The document's loaded text, from every script carrying `DOCS_modelChunk`. */
  function documentText(): string {
    const scripts = [...document.querySelectorAll('script')].filter(script => script.textContent?.includes('DOCS_modelChunk'));
    return normalise(scripts.map(script => pieces.get(script) ?? (pieces.set(script, modelPieces(script.textContent ?? '')), pieces.get(script)!)).join(''));
  }

  const drawn = () => [...document.querySelectorAll('.kix-canvas-tile-content svg')].flatMap(svg => [...svg.querySelectorAll('g[role="paragraph"]')].map(paragraph => [...paragraph.querySelectorAll('rect[aria-label]')]));
  const mapNow = (text: string) => (map ??= mapDrawn(text, drawn()));

  const frame = () => document.querySelector<HTMLIFrameElement>('.docs-texteventtarget-iframe');
  /** The editable element inside Docs' hidden text-event frame. */
  const editable = () => frame()?.contentDocument?.querySelector<HTMLElement>('[contenteditable="true"]') ?? undefined;

  /** The selected text: Docs fills its editable element when it is sent a copy. */
  function text(): string | undefined {
    const target = editable();
    if (!target) return undefined;
    const DataTransferType = (target.ownerDocument.defaultView as (typeof globalThis) | null)?.DataTransfer;
    target.dispatchEvent(new ClipboardEvent('copy', {bubbles: true, cancelable: true, ...(DataTransferType ? {clipboardData: new DataTransferType()} : {})}));
    return cleanText(target.innerText ?? target.textContent ?? '');
  }

  /** The selection's boxes: the overlay's, else the instant bubble's. */
  function rects(): Box[] {
    const overlays = [...document.querySelectorAll('.kix-selection-overlay')].map(boxOf).filter(box => box.right > box.left && box.bottom > box.top);
    if (overlays.length) return overlays;
    const bubble = document.querySelector('#docs-instant-bubble');
    return bubble ? [boxOf(bubble)] : [];
  }

  /** Mouse down, up and click at the character `index`'s left edge, with Shift for the far end. */
  function clickAt(index: number, isShift: boolean, isEnd: boolean): boolean {
    const entry = map?.find(mapped => (isEnd ? mapped.start < index && index <= mapped.end : mapped.start <= index && index < mapped.end));
    if (!entry) return false;
    const font = (entry.element.getAttribute('data-font-css') ?? '').replaceAll('"', '').replaceAll("'", '') || '11pt Arial';
    const box = boxOf(entry.element);
    const x = box.left + measure(entry.label.slice(0, index - entry.start), font);
    const y = (box.top + box.bottom) / 2;
    const target = document.elementFromPoint(x, y) ?? entry.element;
    for (const type of ['mousedown', 'mouseup', 'click']) target.dispatchEvent(new MouseEvent(type, {bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, shiftKey: isShift}));
    return true;
  }

  const key = (target: Element, init: KeyboardEventInit) => target.dispatchEvent(new KeyboardEvent('keydown', {bubbles: true, cancelable: true, ...init}));

  /** Step 4 of Apply: Docs' find bar selects the text (its first match, so only used for text found once). */
  async function selectByFind(selected: string): Promise<boolean> {
    const canvas = document.querySelector('.kix-canvas-tile-content') ?? document.body;
    key(canvas, {key: 'f', code: 'KeyF', ...(isMac ? {metaKey: true} : {ctrlKey: true})});
    await wait(WAITS.findOpenMs);
    const field = document.querySelector<HTMLInputElement>('[aria-label="Find in document"]') ?? document.querySelector<HTMLInputElement>('input[name="findInput"]') ?? document.querySelector<HTMLInputElement>('.docs-findinput-input input');
    if (!field) return false;
    field.focus();
    field.value = '';
    field.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'deleteContentBackward'}));
    field.value = selected;
    field.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'insertText', data: selected}));
    await wait(WAITS.findTypedMs);
    key(field, {key: 'Enter', code: 'Enter'});
    await wait(WAITS.findStepMs);
    key(field, {key: 'Escape', code: 'Escape'});
    await wait(WAITS.findStepMs);
    editable()?.focus();
    await wait(WAITS.focusMs);
    return true;
  }

  async function paste(replacement: string): Promise<boolean> {
    await wait(WAITS.pasteMs);
    const target = editable();
    const DataTransferType = (target?.ownerDocument.defaultView as (typeof globalThis) | null | undefined)?.DataTransfer;
    if (!target || !DataTransferType) return false;
    const data = new DataTransferType();
    data.setData('text/plain', replacement);
    return target.dispatchEvent(new ClipboardEvent('paste', {bubbles: true, cancelable: true, clipboardData: data}));
  }

  return {
    isDocsPage: () => DOCS_PAGE.test(url()),
    /** Docs' selection now, or undefined when there is none. Its positions are a single match in the text. */
    read(): DocsSelection | undefined {
      const selected = text();
      const boxes = rects();
      if (!selected || !boxes.length) return undefined;
      const matches = matchesOf(documentText(), selected);
      const positions = matches.length === 1 ? {startIndex: matches[0]!, endIndex: matches[0]! + selected.length} : undefined;
      // Without a single match only the drawn text can place it; the find bar would pick Docs' first match.
      const canApply = positions !== undefined || drawn().some(paragraph => paragraph.length > 0);
      return {text: selected, rects: boxes, ...(positions ? {positions} : {}), canApply};
    },
    /** Apply: find the range, select it by clicks on the drawn text (else the find bar), paste the new text. */
    async replace(selection: DocsSelection, replacement: string): Promise<{success: boolean; error?: string}> {
      if (!frame()) return {success: false, error: ERRORS.notReady};
      const whole = documentText();
      const at = selection.positions ?? pickByOverlap(whole, selection.text, mapNow(whole), selection.rects, boxOf);
      if (!at) return {success: false, error: ERRORS.relocate};
      mapNow(whole);
      // Clicks need the map; a selection placed by its single match builds it here.
      let isSelected = clickAt(at.startIndex, false, false);
      if (isSelected) {
        await wait(WAITS.clickGapMs);
        isSelected = clickAt(at.endIndex, true, true);
      }
      if (!isSelected) {
        const isUnique = matchesOf(whole, selection.text).length === 1;
        if (!isUnique || !(await selectByFind(selection.text))) return {success: false, error: isUnique ? ERRORS.notReady : ERRORS.relocate};
      }
      const isPasted = await paste(replacement);
      await wait(WAITS.afterMs);
      map = undefined;
      return isPasted ? {success: true} : {success: false, error: ERRORS.replace};
    },
  };
}
