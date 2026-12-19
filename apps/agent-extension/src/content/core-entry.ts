// The entry of the content script that runs on every page: core.ts over the real page.
import {startCore} from './core.ts';
import type {ContentChrome} from './registry.ts';

declare const chrome: ContentChrome;

const doc = document;
const isDocs = /^https:\/\/docs\.google\.com\/document\//.test(location.href);
const isInput = (element: unknown): element is HTMLInputElement => element instanceof HTMLInputElement;
const isTextField = (element: unknown): element is HTMLInputElement | HTMLTextAreaElement => isInput(element) || element instanceof HTMLTextAreaElement;
const isPassword = (target: unknown) => isInput(target) && target.type === 'password';

startCore(chrome, {
  isTopFrame: window.top === window,
  isDocs,
  isPasswordField: target => isPassword(target === undefined ? doc.activeElement : target),
  hasSelection() {
    const active = doc.activeElement;
    // Some input types have no selection and say so by returning null.
    if (isTextField(active)) return active.selectionStart !== active.selectionEnd;
    if (isDocs) return doc.querySelector('.kix-selection-overlay') !== null;
    return getSelection()?.isCollapsed === false;
  },
  focusAt(x, y) {
    const target = doc.elementFromPoint(x, y);
    const field = target?.closest<HTMLElement>('input, textarea, [contenteditable]:not([contenteditable="false"])');
    const focusable = field ?? target?.closest<HTMLElement>('a[href], area[href], button, select, iframe, summary, [tabindex], audio[controls], video[controls]');
    if (!focusable) return void (doc.activeElement as HTMLElement | null)?.blur();
    focusable.focus({preventScroll: true});
    const at = doc.caretPositionFromPoint(x, y);
    if (!field || !at) return;
    // A text field gives itself and the offset in its value; editable content, the text node and the offset in it.
    if (isTextField(field)) {
      if (at.offsetNode === field && field.selectionStart !== null) field.setSelectionRange(at.offset, at.offset);
    } else if (field.contains(at.offsetNode)) getSelection()?.collapse(at.offsetNode, at.offset);
  },
  listen(type, listener, {isPassive = true, onDocument = false} = {}) {
    const host: EventTarget = onDocument ? doc : window;
    // Window listeners capture; document listeners (selectionchange, pointerenter/pointerleave) stay non-capturing so
    // pointerenter fires only on viewport entry, never on internal child hover.
    const options = {capture: !onDocument, passive: isPassive};
    host.addEventListener(type, listener as EventListener, options);
    return () => host.removeEventListener(type, listener as EventListener, options);
  },
  timer(fire, ms) {
    const id = setTimeout(fire, ms);
    return () => clearTimeout(id);
  },
  now: Date.now,
});
