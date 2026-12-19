import type {Box} from './geometry.ts';

/** The computed styles that decide where a character falls. */
export const MIRRORED = [
  'boxSizing', 'width', 'height', 'overflowX', 'overflowY', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'borderStyle',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'fontStyle', 'fontVariant', 'fontWeight', 'fontStretch', 'fontSize', 'fontSizeAdjust',
  'lineHeight', 'fontFamily', 'textAlign', 'textTransform', 'textIndent', 'textDecoration', 'letterSpacing', 'wordSpacing', 'tabSize', 'direction',
] as const;

type Field = HTMLInputElement | HTMLTextAreaElement;

/** The copy, not yet in the page: positioned off screen, with the text before `index` and a marker at it. */
export function buildMirror(field: Field, index: number, style: CSSStyleDeclaration, document: Document): {mirror: HTMLElement; marker: HTMLElement} {
  const mirror = document.createElement('div');
  for (const property of MIRRORED) mirror.style[property] = style[property];
  const isInput = field.tagName === 'INPUT';
  // A one-line field does not wrap; a text area wraps as the field does.
  mirror.style.whiteSpace = isInput ? 'pre' : 'pre-wrap';
  mirror.style.overflowWrap = isInput ? 'normal' : 'break-word';
  Object.assign(mirror.style, {position: 'fixed', top: '0', left: '-99999px', visibility: 'hidden', pointerEvents: 'none'});
  mirror.setAttribute('aria-hidden', 'true');
  mirror.textContent = field.value.slice(0, index);
  const marker = document.createElement('span');
  // Something to measure even at the end of a line.
  marker.textContent = field.value.slice(index) || '.';
  mirror.append(marker);
  return {mirror, marker};
}

/** The rectangle of the character at `index`, in viewport coordinates; undefined when the copy cannot be measured. */
export function caretBox(field: Field, index: number, window: Window): Box | undefined {
  const document = field.ownerDocument;
  const {mirror, marker} = buildMirror(field, index, window.getComputedStyle(field), document);
  document.documentElement.append(mirror);
  try {
    const at = marker.getBoundingClientRect();
    const origin = mirror.getBoundingClientRect();
    const box = field.getBoundingClientRect();
    const lineHeight = parseFloat(window.getComputedStyle(field).lineHeight) || at.height;
    if (!(lineHeight > 0)) return undefined;
    // The marker's place inside the copy, moved onto the field and back by how far the field is scrolled.
    const left = box.left + (at.left - origin.left) - field.scrollLeft;
    const top = box.top + (at.top - origin.top) - field.scrollTop;
    // Kept inside the field: a scrolled-away caret is anchored at the field's nearest edge.
    const clampedLeft = Math.min(Math.max(left, box.left), box.right);
    const clampedTop = Math.min(Math.max(top, box.top), box.bottom - lineHeight);
    return {left: clampedLeft, top: clampedTop, right: clampedLeft + 1, bottom: clampedTop + lineHeight};
  } finally {
    mirror.remove();
  }
}
