// Smart Paste (`⌘⇧V`) content feature: applies mapped form values with framework-compatible
// native setters + input/change events (React/Vue/Angular/vanilla), subtle Space-accent field tint,
// and a compact floating Undo (`⌘Z`) pill that reverts every filled field in one atomic beat.
// Strictly CSP & Trusted Types safe: adoptedStyleSheets + Shadow DOM, ZERO innerHTML. NEVER auto-submits.
import {defineFeature} from './registry.ts';

const ATTR_FILLED = 'data-aux-smart-paste-filled';
const DEFAULT_ACCENT = '#0071E8';
const PILL_TIMEOUT_MS = 14_000;

export interface SmartPasteFillPayload {
  fieldId: string;
  domNodeId?: number;
  controlType: string;
  name: string;
  label: string;
  placeholder: string;
  index: number;
  bounds?: {x: number; y: number; width: number; height: number};
  value: string | boolean;
}

export interface SmartPasteStrings {
  filledOne: string;
  filledMany: string;
  undo: string;
  dismiss: string;
  reverted: string;
}

const DEFAULT_STRINGS: SmartPasteStrings = {
  filledOne: 'Filled 1 field',
  filledMany: 'Filled {1} fields',
  undo: 'Undo',
  dismiss: 'Dismiss',
  reverted: 'Reverted',
};

const PAGE_STYLE_TEMPLATE = (accent: string) => `
:root{--aux-smart-paste-accent:${accent};}
[${ATTR_FILLED}="true"]{
  background-color:color-mix(in srgb,var(--aux-smart-paste-accent) 10%,transparent) !important;
  box-shadow:inset 0 0 0 1.5px color-mix(in srgb,var(--aux-smart-paste-accent) 55%,transparent) !important;
  transition:background-color 180ms ease,box-shadow 180ms ease !important;
}
@media (prefers-reduced-motion:reduce){
  [${ATTR_FILLED}="true"]{transition:none !important;}
}
`;

const PILL_STYLES = (accent: string) => `
:host{
  all:initial;
  position:fixed;
  inset-block-end:14px;
  inset-inline-end:14px;
  z-index:2147483647;
  font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Inter",system-ui,sans-serif;
  color-scheme:light dark;
}
.bar{
  box-sizing:border-box;
  display:inline-flex;
  align-items:center;
  gap:6px;
  height:28px;
  padding-block:0;
  padding-inline:10px 4px;
  border-radius:999px;
  border:1px solid light-dark(rgba(15,23,42,0.12),rgba(241,245,249,0.14));
  background:light-dark(rgba(255,255,255,0.88),rgba(24,24,27,0.86));
  backdrop-filter:blur(16px);
  -webkit-backdrop-filter:blur(16px);
  color:light-dark(#0f172a,#f4f4f5);
  box-shadow:0 4px 14px rgba(0,0,0,0.10);
  font-size:12px;
  line-height:16px;
  animation:aux-sp-in 140ms cubic-bezier(0.2,0.8,0.2,1);
}
@keyframes aux-sp-in{
  from{opacity:0;transform:translateY(4px);}
  to{opacity:1;transform:translateY(0);}
}
.dot{
  width:6px;
  height:6px;
  border-radius:50%;
  background:${accent};
  flex:0 0 auto;
}
.status{
  white-space:nowrap;
  font-weight:500;
}
.undo{
  box-sizing:border-box;
  display:inline-flex;
  align-items:center;
  gap:4px;
  height:20px;
  padding-inline:7px;
  border-radius:999px;
  border:1px solid light-dark(rgba(15,23,42,0.12),rgba(241,245,249,0.16));
  background:light-dark(rgba(15,23,42,0.04),rgba(241,245,249,0.08));
  color:light-dark(#0f172a,#f4f4f5);
  font:inherit;
  font-size:11.5px;
  font-weight:500;
  cursor:pointer;
}
.undo:hover{
  background:light-dark(rgba(15,23,42,0.08),rgba(241,245,249,0.14));
}
.undo:focus-visible,.close:focus-visible{
  outline:2px solid ${accent};
  outline-offset:1px;
}
.kbd{
  font-size:10.5px;
  color:light-dark(#64748b,#a1a1aa);
  direction:ltr;
  unicode-bidi:isolate;
}
.close{
  box-sizing:border-box;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  width:20px;
  height:20px;
  border:none;
  border-radius:999px;
  background:transparent;
  color:light-dark(#64748b,#a1a1aa);
  font:inherit;
  font-size:14px;
  line-height:1;
  cursor:pointer;
}
.close:hover{
  background:light-dark(rgba(15,23,42,0.06),rgba(241,245,249,0.10));
  color:light-dark(#0f172a,#f4f4f5);
}
@media (prefers-reduced-motion:reduce){
  .bar{animation:none;}
}
`;

interface UndoRecord {
  element: HTMLElement;
  controlType: string;
  previousValue: string;
  previousChecked: boolean;
  previousCheckedSibling?: HTMLInputElement;
  previousSelectedIndex: number;
  previousText: string;
}

const SKIP_INPUT_TYPES = new Set(['button', 'submit', 'reset', 'image', 'file', 'hidden', 'password', 'range', 'color']);

function safeAccent(raw: string | undefined): string {
  if (typeof raw === 'string' && /^#[0-9a-f]{3,8}$/i.test(raw.trim())) return raw.trim();
  return DEFAULT_ACCENT;
}

function supportsAdoptedStyleSheets(target: Document | ShadowRoot): boolean {
  return typeof CSSStyleSheet === 'function' && 'replaceSync' in CSSStyleSheet.prototype && Array.isArray((target as {adoptedStyleSheets?: CSSStyleSheet[]}).adoptedStyleSheets);
}

const clean = (value: string | null | undefined): string => (value ?? '').replace(/\s+/g, ' ').trim();

function labelForElement(el: HTMLElement, doc: Document): string {
  const aria = clean(el.getAttribute('aria-label'));
  if (aria) return aria;
  const labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy) {
    const parts = labelledBy.split(/\s+/).map(id => clean(doc.getElementById(id)?.textContent)).filter(Boolean);
    if (parts.length) return parts.join(' ');
  }
  const id = el.getAttribute('id');
  if (id) {
    const matching = Array.from(doc.querySelectorAll('label')).find(label => label.getAttribute('for') === id);
    const text = clean(matching?.textContent);
    if (text) return text;
  }
  const wrapping = el.closest('label');
  if (wrapping) return clean(wrapping.textContent);
  return '';
}

function controlTypeOf(el: HTMLElement): string | null {
  if (el instanceof HTMLInputElement) {
    const type = (el.type || 'text').toLowerCase();
    if (SKIP_INPUT_TYPES.has(type) || el.disabled || el.readOnly) return null;
    return type;
  }
  if (el instanceof HTMLTextAreaElement) {
    if (el.disabled || el.readOnly) return null;
    return 'textarea';
  }
  if (el instanceof HTMLSelectElement) {
    if (el.disabled) return null;
    return 'select';
  }
  if (el.isContentEditable || el.getAttribute('contenteditable') === 'true' || el.getAttribute('contenteditable') === '') {
    return 'contenteditable';
  }
  return null;
}

function collectDomControls(doc: Document): HTMLElement[] {
  const active = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;
  const scope: ParentNode = active?.closest('form') ?? active?.closest('[role="dialog"], dialog') ?? doc.body ?? doc;
  const nodes = Array.from(scope.querySelectorAll('input, textarea, select, [contenteditable]:not([contenteditable="false"])'))
    .filter((node): node is HTMLElement => node instanceof HTMLElement);
  return nodes.filter(el => controlTypeOf(el) !== null);
}

/** Fallback form inspector used ONLY when native `AuxActor.observeTarget` is unavailable (never attaches DevTools). */
export function inspectFocusedFormFallback(doc: Document = document) {
  const controls = collectDomControls(doc);
  const active = doc.activeElement;
  return controls.map((el, index) => {
    const controlType = controlTypeOf(el) ?? 'text';
    const rect = el.getBoundingClientRect();
    const isSelect = el instanceof HTMLSelectElement;
    const isInput = el instanceof HTMLInputElement;
    const isTextarea = el instanceof HTMLTextAreaElement;
    return {
      fieldId: `dom:${index}`,
      controlType,
      name: clean(el.getAttribute('name') || el.getAttribute('id')),
      label: labelForElement(el, doc),
      placeholder: clean(el.getAttribute('placeholder')),
      autofillHints: clean(el.getAttribute('autocomplete')) ? [clean(el.getAttribute('autocomplete'))] : [],
      ...(isSelect ? {options: Array.from(el.options).map(opt => ({value: opt.value, text: clean(opt.textContent), ...(opt.disabled ? {disabled: true} : {})}))} : {}),
      ...(isInput || isTextarea || isSelect ? {currentValue: el.value} : {}),
      ...(isInput && (el.type === 'checkbox' || el.type === 'radio') ? {checked: el.checked} : {}),
      ...(el === active ? {focused: true} : {}),
      ...(el.hasAttribute('required') ? {required: true} : {}),
      bounds: {x: rect.x, y: rect.y, width: rect.width, height: rect.height},
      index,
    };
  });
}

function resolveTargetElement(fill: SmartPasteFillPayload, controls: readonly HTMLElement[], used: ReadonlySet<HTMLElement>, doc: Document): HTMLElement | null {
  const candidates = controls.filter(el => !used.has(el));
  if (!candidates.length) return null;

  // 1. Direct fallback index match (`dom:<index>`).
  const domMatch = /^dom:(\d+)$/.exec(fill.fieldId);
  if (domMatch) {
    const byIdx = controls[Number(domMatch[1])];
    if (byIdx && !used.has(byIdx)) return byIdx;
  }

  let best: {el: HTMLElement; score: number} | undefined;
  const wantName = clean(fill.name).toLowerCase();
  const wantLabel = clean(fill.label).toLowerCase();
  const wantPlaceholder = clean(fill.placeholder).toLowerCase();

  for (const el of candidates) {
    const type = controlTypeOf(el);
    if (!type) continue;
    let score = 0;
    if (type === fill.controlType) score += 20;
    else if (type === 'text' && ['email', 'tel', 'url', 'search'].includes(fill.controlType)) score += 6;

    const elName = clean(el.getAttribute('name') || el.getAttribute('id')).toLowerCase();
    const elLabel = labelForElement(el, doc).toLowerCase();
    const elPlaceholder = clean(el.getAttribute('placeholder')).toLowerCase();

    if (wantName && elName === wantName) score += 60;
    if (wantLabel && elLabel === wantLabel) score += 50;
    if (wantPlaceholder && elPlaceholder === wantPlaceholder) score += 35;

    if (fill.bounds) {
      const rect = el.getBoundingClientRect();
      const dist = Math.hypot(rect.x - fill.bounds.x, rect.y - fill.bounds.y);
      if (dist <= 6) score += 45;
      else if (dist <= 24) score += 20;
    }

    if (score === 0 && controls.indexOf(el) === fill.index) score += 10;
    if (score > 0 && (!best || score > best.score)) best = {el, score};
  }

  return best?.el ?? null;
}

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, nextValue: string) {
  const proto = el instanceof HTMLTextAreaElement
    ? HTMLTextAreaElement.prototype
    : el instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  const prevValue = el.value;
  if (descriptor?.set) descriptor.set.call(el, nextValue);
  else el.value = nextValue;
  // Reset React's internal value tracker so synthetic onChange fires reliably on controlled components.
  const tracker = (el as unknown as {_valueTracker?: {setValue?(value: string): void}})._valueTracker;
  tracker?.setValue?.(prevValue);
}

function setNativeChecked(el: HTMLInputElement, nextChecked: boolean) {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked');
  const prevChecked = el.checked;
  if (descriptor?.set) descriptor.set.call(el, nextChecked);
  else el.checked = nextChecked;
  const tracker = (el as unknown as {_valueTracker?: {setValue?(value: string): void}})._valueTracker;
  tracker?.setValue?.(String(prevChecked));
}

function dispatchFrameworkEvents(el: HTMLElement, data: string | null) {
  try {
    if (typeof InputEvent === 'function') {
      el.dispatchEvent(new InputEvent('beforeinput', {bubbles: true, cancelable: true, composed: true, inputType: 'insertFromPaste', data}));
      el.dispatchEvent(new InputEvent('input', {bubbles: true, composed: true, inputType: 'insertFromPaste', data}));
    } else {
      el.dispatchEvent(new Event('input', {bubbles: true, composed: true}));
    }
  } catch {
    el.dispatchEvent(new Event('input', {bubbles: true}));
  }
  el.dispatchEvent(new Event('change', {bubbles: true}));
}

function writeElementValue(el: HTMLElement, value: string | boolean): boolean {
  if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
    const boolVal = Boolean(value);
    if (el.checked === boolVal) return false;
    setNativeChecked(el, boolVal);
    dispatchFrameworkEvents(el, null);
    return true;
  }
  if (el instanceof HTMLSelectElement) {
    const wanted = String(value);
    const match = Array.from(el.options).find(opt => !opt.disabled && (opt.value === wanted || clean(opt.textContent).toLowerCase() === wanted.toLowerCase()));
    if (!match) return false;
    setNativeValue(el, match.value);
    dispatchFrameworkEvents(el, match.value);
    return true;
  }
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const str = String(value);
    setNativeValue(el, str);
    dispatchFrameworkEvents(el, str);
    return true;
  }
  if (el.isContentEditable || el.getAttribute('contenteditable') === 'true' || el.getAttribute('contenteditable') === '') {
    const str = String(value);
    el.textContent = str;
    dispatchFrameworkEvents(el, str);
    return true;
  }
  return false;
}

function restoreRecord(record: UndoRecord) {
  const {element} = record;
  if (!element.isConnected) return;
  if (element instanceof HTMLInputElement && (element.type === 'checkbox' || element.type === 'radio')) {
    setNativeChecked(element, record.previousChecked);
    dispatchFrameworkEvents(element, null);
    if (element.type === 'radio' && record.previousCheckedSibling?.isConnected) {
      setNativeChecked(record.previousCheckedSibling, true);
      dispatchFrameworkEvents(record.previousCheckedSibling, null);
    }
  } else if (element instanceof HTMLSelectElement) {
    element.selectedIndex = record.previousSelectedIndex;
    setNativeValue(element, record.previousValue);
    dispatchFrameworkEvents(element, record.previousValue);
  } else if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    setNativeValue(element, record.previousValue);
    dispatchFrameworkEvents(element, record.previousValue);
  } else {
    element.textContent = record.previousText;
    dispatchFrameworkEvents(element, record.previousText);
  }
  element.removeAttribute(ATTR_FILLED);
}

/** Creates an isolated Smart Paste page controller for one document. */
export function createSmartPasteController({doc = document, win = window}: {doc?: Document; win?: Window} = {}) {
  let pageSheet: CSSStyleSheet | null = null;
  let pillHost: HTMLElement | null = null;
  let dismissTimer: ReturnType<typeof setTimeout> | undefined;
  let undoRecords: UndoRecord[] = [];
  let keyListener: ((event: KeyboardEvent) => void) | null = null;

  function removePageStyles() {
    if (!pageSheet || !supportsAdoptedStyleSheets(doc)) return;
    doc.adoptedStyleSheets = doc.adoptedStyleSheets.filter(sheet => sheet !== pageSheet);
    pageSheet = null;
  }

  function installPageStyles(accent: string) {
    removePageStyles();
    if (!supportsAdoptedStyleSheets(doc)) return;
    pageSheet = new CSSStyleSheet();
    pageSheet.replaceSync(PAGE_STYLE_TEMPLATE(accent));
    doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, pageSheet];
  }

  function clearKeyListener() {
    if (!keyListener) return;
    win.removeEventListener('keydown', keyListener, true);
    keyListener = null;
  }

  function clearTimer() {
    if (dismissTimer !== undefined) {
      clearTimeout(dismissTimer);
      dismissTimer = undefined;
    }
  }

  function dismissPill(keepTints = false) {
    clearTimer();
    clearKeyListener();
    pillHost?.remove();
    pillHost = null;
    if (!keepTints) {
      for (const record of undoRecords) record.element.removeAttribute(ATTR_FILLED);
      removePageStyles();
    }
  }

  /** Reverts EVERY field touched by the last Smart Paste in one atomic beat. */
  function undo(): number {
    const records = undoRecords;
    undoRecords = [];
    for (const record of records) restoreRecord(record);
    dismissPill(false);
    return records.length;
  }

  function showUndoPill(count: number, accent: string, strings: SmartPasteStrings) {
    dismissPill(true);
    const host = doc.createElement('aux-smart-paste-pill');
    host.setAttribute('data-aux-smart-paste-pill', String(count));
    const shadow = host.attachShadow({mode: 'open'});
    if (supportsAdoptedStyleSheets(shadow)) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(PILL_STYLES(accent));
      shadow.adoptedStyleSheets = [sheet];
    }

    const bar = doc.createElement('div');
    bar.className = 'bar';
    bar.setAttribute('role', 'status');
    bar.setAttribute('aria-live', 'polite');
    const docDir = (doc.dir || doc.documentElement?.dir || win.getComputedStyle?.(doc.documentElement)?.direction) === 'rtl' ? 'rtl' : 'ltr';
    bar.setAttribute('dir', docDir);

    const dot = doc.createElement('span');
    dot.className = 'dot';
    dot.setAttribute('aria-hidden', 'true');

    const status = doc.createElement('span');
    status.className = 'status';
    status.textContent = count === 1 ? strings.filledOne : strings.filledMany.replace('{1}', String(count));

    const undoButton = doc.createElement('button');
    undoButton.type = 'button';
    undoButton.className = 'undo';
    undoButton.append(doc.createTextNode(strings.undo));
    const kbd = doc.createElement('span');
    kbd.className = 'kbd';
    kbd.textContent = '⌘Z';
    undoButton.append(kbd);
    undoButton.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      undo();
    });

    const closeButton = doc.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'close';
    closeButton.setAttribute('aria-label', strings.dismiss);
    closeButton.textContent = '×';
    closeButton.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      dismissPill(false);
    });

    bar.append(dot, status, undoButton, closeButton);
    shadow.append(bar);
    (doc.documentElement ?? doc.body)?.append(host);
    pillHost = host;

    const armTimer = () => {
      clearTimer();
      dismissTimer = setTimeout(() => dismissPill(false), PILL_TIMEOUT_MS);
    };
    bar.addEventListener('pointerenter', clearTimer);
    bar.addEventListener('pointerleave', armTimer);
    armTimer();

    keyListener = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        dismissPill(false);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'z' && undoRecords.length > 0) {
        event.preventDefault();
        event.stopImmediatePropagation();
        undo();
      }
    };
    win.addEventListener('keydown', keyListener, true);
  }

  function apply(fills: readonly SmartPasteFillPayload[], options: {accent?: string; strings?: Partial<SmartPasteStrings>} = {}): {applied: number; autoSubmitted: false} {
    const controls = collectDomControls(doc);
    if (!controls.length || !fills.length) return {applied: 0, autoSubmitted: false};
    const accent = safeAccent(options.accent);
    const strings: SmartPasteStrings = {...DEFAULT_STRINGS, ...options.strings};
    const used = new Set<HTMLElement>();
    const nextRecords: UndoRecord[] = [];

    // Clear previous fill tints cleanly before applying a new Smart Paste batch.
    for (const prev of undoRecords) prev.element.removeAttribute(ATTR_FILLED);
    installPageStyles(accent);

    for (const fill of fills) {
      const target = resolveTargetElement(fill, controls, used, doc);
      if (!target) continue;
      let previousCheckedSibling: HTMLInputElement | undefined;
      if (target instanceof HTMLInputElement && target.type === 'radio' && target.name) {
        const scope: ParentNode = target.form ?? doc;
        for (const candidate of scope.querySelectorAll('input[type="radio"]')) {
          if (candidate instanceof HTMLInputElement && candidate !== target && candidate.name === target.name && candidate.checked) {
            previousCheckedSibling = candidate;
            break;
          }
        }
      }
      const snapshot: UndoRecord = {
        element: target,
        controlType: fill.controlType,
        previousValue: target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement ? target.value : '',
        previousChecked: target instanceof HTMLInputElement ? target.checked : false,
        ...(previousCheckedSibling ? {previousCheckedSibling} : {}),
        previousSelectedIndex: target instanceof HTMLSelectElement ? target.selectedIndex : -1,
        previousText: target.textContent ?? '',
      };
      if (writeElementValue(target, fill.value)) {
        used.add(target);
        target.setAttribute(ATTR_FILLED, 'true');
        nextRecords.push(snapshot);
      }
    }

    undoRecords = nextRecords;
    if (nextRecords.length > 0) {
      showUndoPill(nextRecords.length, accent, strings);
    } else {
      removePageStyles();
    }
    return {applied: nextRecords.length, autoSubmitted: false};
  }

  function message(raw: unknown) {
    const payload = (raw ?? {}) as {
      type?: string;
      fills?: SmartPasteFillPayload[];
      accent?: string;
      strings?: Partial<SmartPasteStrings>;
    };
    if (payload.type === 'smart-paste:inspect-fallback') {
      return {ok: true, fields: inspectFocusedFormFallback(doc), url: win.location?.href ?? '', title: doc.title ?? ''};
    }
    if (payload.type === 'smart-paste:apply') {
      const outcome = apply(Array.isArray(payload.fills) ? payload.fills : [], {accent: payload.accent, strings: payload.strings});
      return {ok: true, ...outcome};
    }
    if (payload.type === 'smart-paste:undo') {
      return {ok: true, reverted: undo()};
    }
    return {ok: false};
  }

  return {
    apply,
    undo,
    dismiss: () => dismissPill(false),
    message,
    filledCount: () => undoRecords.length,
    dispose() {
      dismissPill(false);
      undoRecords = [];
    },
  };
}

defineFeature('smart-paste', () => createSmartPasteController());
