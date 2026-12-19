// Live "Teach" recorder content feature: loaded lazily ONLY while Teach mode is active.
// Captures real browser interactions (clicks, text inputs, selects, key presses) with semantic
// role/name/within locators, skips password & sensitive fields, and shows a calm unobtrusive
// recording pill ("Recording · N steps · Stop & save") inside a closed ShadowRoot using
// adoptedStyleSheets and zero innerHTML (strictly CSP & Trusted Types safe, Light/Dark/RTL/Reduce Motion).
import {defineFeature} from './registry.ts';

const HOST_TAG = 'aux-teach-pill';
const STYLE = `
:host{all:initial;color-scheme:light dark;position:fixed!important;inset-block-end:16px!important;inset-inline-end:16px!important;z-index:2147483646!important;pointer-events:auto!important;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",Inter,system-ui,sans-serif!important;-webkit-font-smoothing:antialiased}
*,*::before,*::after{box-sizing:border-box}
.pill{display:inline-flex;align-items:center;gap:8px;height:32px;padding-inline:12px 4px;border-radius:999px;border:1px solid light-dark(rgba(0,0,0,.08),rgba(255,255,255,.1));background:light-dark(rgba(255,255,255,.82),rgba(30,30,32,.8));color:light-dark(#18181b,#f4f4f5);box-shadow:inset 0 1px 0 light-dark(rgba(255,255,255,.6),rgba(255,255,255,.06)),0 8px 24px rgba(0,0,0,.14),0 1px 3px rgba(0,0,0,.08);backdrop-filter:blur(20px) saturate(1.6);-webkit-backdrop-filter:blur(20px) saturate(1.6);font-size:12px;line-height:16px;letter-spacing:-.003em;user-select:none}
.dot{width:8px;height:8px;border-radius:999px;background:light-dark(#e5372b,#ff453a);flex:none;animation:aux-teach-pulse 1.8s ease-in-out infinite}
@keyframes aux-teach-pulse{0%,100%{opacity:1}50%{opacity:.35}}
.label{font-weight:500;white-space:nowrap;unicode-bidi:isolate}
.sep{color:light-dark(#a1a1aa,#71717a)}
.count{font-variant-numeric:tabular-nums;color:light-dark(#52525b,#a1a1aa);white-space:nowrap;unicode-bidi:isolate}
.btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;height:24px;margin-inline-start:4px;padding-inline:10px;border-radius:999px;border:0;background:light-dark(#18181b,#f4f4f5);color:light-dark(#fafafa,#18181b);font:inherit;font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;transition:opacity .15s ease}
.btn:hover{opacity:.86}
.cancel{appearance:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;margin-inline-start:-4px;padding:0;border-radius:999px;border:0;background:transparent;color:light-dark(#52525b,#a1a1aa);font:inherit;font-size:16px;line-height:1;cursor:pointer;transition:background-color .15s ease,color .15s ease}
.cancel:hover{background:light-dark(rgba(0,0,0,.06),rgba(255,255,255,.1));color:light-dark(#18181b,#f4f4f5)}
.btn:focus-visible,.cancel:focus-visible{outline:2px solid light-dark(rgba(0,0,0,.32),rgba(255,255,255,.36));outline-offset:1px}
@media (prefers-reduced-motion:reduce){.dot{animation:none}.btn,.cancel{transition:none}}
@media (prefers-reduced-transparency:reduce),(prefers-contrast:more){.pill{background:light-dark(#fff,#1e1e20);backdrop-filter:none;-webkit-backdrop-filter:none}}
`;

// Exact DOM & HTML autocomplete specification tokens only (zero substring/regex name heuristics).
const SENSITIVE_AUTOCOMPLETE_TOKENS = new Set([
  'current-password',
  'new-password',
  'one-time-code',
  'cc-number',
  'cc-csc',
  'cc-exp',
  'cc-exp-month',
  'cc-exp-year',
]);

function isSensitiveElement(el: Element): boolean {
  if (el instanceof HTMLInputElement) {
    if (el.type === 'password') return true;
    const auto = el.getAttribute('autocomplete');
    if (auto) {
      for (const token of auto.trim().toLowerCase().split(/\s+/)) {
        if (SENSITIVE_AUTOCOMPLETE_TOKENS.has(token)) return true;
      }
    }
  }
  return false;
}

function roleOf(el: Element): string {
  const explicit = el.getAttribute('role')?.trim();
  if (explicit) return explicit;
  const tag = el.tagName.toLowerCase();
  if (tag === 'button') return 'button';
  if (tag === 'a' && el.hasAttribute('href')) return 'link';
  if (tag === 'select') return 'combobox';
  if (tag === 'textarea') return 'textbox';
  if (tag === 'input') {
    const type = (el.getAttribute('type') ?? 'text').toLowerCase();
    if (type === 'submit' || type === 'button' || type === 'reset') return 'button';
    if (type === 'checkbox') return 'checkbox';
    if (type === 'radio') return 'radio';
    if (type === 'search') return 'searchbox';
    return 'textbox';
  }
  if ((el as HTMLElement).isContentEditable) return 'textbox';
  return 'button';
}

function accessibleName(el: Element): string {
  const aria = el.getAttribute('aria-label')?.trim();
  if (aria) return aria;
  const labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy) {
    const joined = labelledBy
      .split(/\s+/)
      .map(id => document.getElementById(id)?.textContent?.trim() ?? '')
      .filter(Boolean)
      .join(' ');
    if (joined) return joined.slice(0, 120);
  }
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
    const label = el.labels?.[0]?.textContent?.trim();
    if (label) return label.slice(0, 120);
    if ('placeholder' in el && el.placeholder?.trim()) return el.placeholder.trim().slice(0, 120);
    if (el.type === 'submit' || el.type === 'button') {
      if (el.value?.trim()) return el.value.trim().slice(0, 120);
    }
    if (el.name?.trim()) return el.name.trim().slice(0, 80);
  }
  const title = el.getAttribute('title')?.trim();
  if (title) return title.slice(0, 120);
  const text = el.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  return text.slice(0, 120);
}

function withinOf(el: Element): {role?: string; text?: string} | undefined {
  const container = el.closest('dialog,[role="dialog"],form,nav,main,tr,[role="row"],section,aside');
  if (!container || container === el) return undefined;
  const role = container.getAttribute('role') || container.tagName.toLowerCase();
  const heading = container.querySelector('h1,h2,h3,legend')?.textContent?.replace(/\s+/g, ' ').trim();
  const label = container.getAttribute('aria-label')?.trim() || heading;
  return label ? {role, text: label.slice(0, 80)} : undefined;
}

function interactiveTarget(raw: EventTarget | null): Element | null {
  if (!(raw instanceof Element)) return null;
  return raw.closest('button,a[href],input,textarea,select,summary,[role="button"],[role="link"],[role="menuitem"],[role="tab"],[role="checkbox"],[role="radio"],[role="option"],[contenteditable="true"]') ?? raw;
}

defineFeature('teach', ({send}) => {
  let active = false;
  let stepCount = 0;
  let host: HTMLElement | null = null;
  let countNode: HTMLElement | null = null;
  let labels = {
    recording: 'Recording Fast Action',
    steps: '{1} steps',
    stepOne: '1 step',
    stopAndSave: 'Stop & save',
    cancel: 'Cancel recording',
  };
  const listeners: (() => void)[] = [];

  const stepsText = (n: number) => (n === 1 ? labels.stepOne : labels.steps.replace('{1}', String(n)));

  function updatePill() {
    if (countNode) countNode.textContent = stepsText(stepCount);
  }

  function mountPill() {
    if (host?.isConnected) {
      updatePill();
      return;
    }
    host = document.createElement(HOST_TAG);
    host.setAttribute('data-aux-overlay', 'true');
    host.setAttribute('data-aux-teach', 'true');
    const root = host.attachShadow({mode: 'closed'});
    if (typeof CSSStyleSheet !== 'undefined' && 'adoptedStyleSheets' in root) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(STYLE);
      root.adoptedStyleSheets = [sheet];
    } else {
      const style = document.createElement('style');
      style.textContent = STYLE;
      root.appendChild(style);
    }

    const pill = document.createElement('div');
    pill.className = 'pill';
    pill.setAttribute('role', 'status');
    pill.setAttribute('aria-live', 'polite');
    pill.setAttribute('aria-label', 'Aux Fast Action recording');
    pill.setAttribute('dir', document.documentElement.dir || 'auto');

    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.setAttribute('aria-hidden', 'true');

    const label = document.createElement('bdi');
    label.className = 'label';
    label.setAttribute('dir', 'auto');
    label.textContent = labels.recording;

    const sep = document.createElement('span');
    sep.className = 'sep';
    sep.setAttribute('aria-hidden', 'true');
    sep.textContent = '·';

    countNode = document.createElement('bdi');
    countNode.className = 'count';
    countNode.setAttribute('dir', 'auto');
    countNode.textContent = stepsText(stepCount);

    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.className = 'btn';
    stopBtn.textContent = labels.stopAndSave;
    stopBtn.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      void send({type: 'aux-teach:stop'});
    });

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'cancel';
    cancelBtn.setAttribute('aria-label', labels.cancel);
    cancelBtn.title = labels.cancel;
    cancelBtn.textContent = '×';
    cancelBtn.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      void send({type: 'aux-teach:cancel'});
    });

    pill.append(dot, label, sep, countNode, stopBtn, cancelBtn);
    root.appendChild(pill);
    (document.documentElement || document.body).appendChild(host);
  }

  function unmountPill() {
    host?.remove();
    host = null;
    countNode = null;
  }

  function isFromPill(event: Event): boolean {
    if (host && (event.target === host || event.composedPath().includes(host))) return true;
    const raw = event.target;
    return raw instanceof Element && (raw.hasAttribute('data-aux-overlay') || raw.closest('[data-aux-overlay]') !== null);
  }

  function emitStep(step: Record<string, unknown>) {
    stepCount += 1;
    updatePill();
    void send({type: 'aux-teach:step', step});
  }

  function attachListeners() {
    if (listeners.length) return;
    const on = (type: string, handler: EventListener) => {
      window.addEventListener(type, handler, {capture: true, passive: true});
      listeners.push(() => window.removeEventListener(type, handler, true));
    };

    on('click', event => {
      if (!active || !event.isTrusted || isFromPill(event)) return;
      const target = interactiveTarget(event.target);
      if (!target || isSensitiveElement(target)) return;
      // Typing into a text field is captured on change/input; don't spam focus clicks on empty inputs.
      if (target instanceof HTMLInputElement && !['button', 'submit', 'reset', 'checkbox', 'radio'].includes(target.type)) return;
      if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return;
      const role = roleOf(target);
      const name = accessibleName(target);
      if (!name) return;
      const within = withinOf(target);
      emitStep({
        domain: 'browser',
        action: 'click',
        url: location.href,
        target: {role, name, ...(within ? {within} : {})},
        intent: `Click "${name}"`,
      });
    });

    on('change', event => {
      if (!active || !event.isTrusted || isFromPill(event)) return;
      const target = event.target;
      if (!(target instanceof Element) || isSensitiveElement(target)) return;
      const role = roleOf(target);
      const name = accessibleName(target);
      const within = withinOf(target);
      if (target instanceof HTMLSelectElement) {
        const optionText = target.selectedOptions[0]?.textContent?.trim() || target.value;
        emitStep({
          domain: 'browser',
          action: 'select',
          url: location.href,
          target: {role, name: name || 'select', ...(within ? {within} : {})},
          value: optionText,
          intent: `Select "${optionText}" in "${name || 'menu'}"`,
        });
        return;
      }
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        if (target instanceof HTMLInputElement && ['checkbox', 'radio', 'button', 'submit'].includes(target.type)) return;
        const text = target.value;
        if (!text.trim()) return;
        emitStep({
          domain: 'browser',
          action: 'type',
          url: location.href,
          target: {role, name: name || target.placeholder || 'field', ...(within ? {within} : {})},
          text,
          intent: `Type into "${name || target.placeholder || 'field'}"`,
        });
      }
    });

    on('keydown', event => {
      const keyEvent = event as KeyboardEvent;
      if (!active || !keyEvent.isTrusted || isFromPill(keyEvent)) return;
      if (keyEvent.key !== 'Enter') return;
      const target = keyEvent.target;
      if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) || isSensitiveElement(target)) return;
      const name = accessibleName(target) || target.placeholder || 'field';
      const within = withinOf(target);
      if (target.value.trim()) {
        emitStep({
          domain: 'browser',
          action: 'type',
          url: location.href,
          target: {role: roleOf(target), name, ...(within ? {within} : {})},
          text: target.value,
          intent: `Type into "${name}"`,
        });
      }
      emitStep({
        domain: 'browser',
        action: 'press',
        url: location.href,
        key: 'Enter',
        intent: 'Press Enter',
      });
    });
  }

  function detachListeners() {
    for (const stop of listeners.splice(0)) stop();
  }

  function start(nextCount: number, nextLabels?: Partial<typeof labels>) {
    active = true;
    stepCount = nextCount;
    if (nextLabels) labels = {...labels, ...nextLabels};
    attachListeners();
    mountPill();
  }

  function stop() {
    active = false;
    detachListeners();
    unmountPill();
  }

  return {
    message(given: unknown) {
      const msg = (given ?? {}) as {type?: string; stepCount?: number; labels?: Partial<typeof labels>};
      if (msg.type === 'aux-teach:activate') {
        start(typeof msg.stepCount === 'number' ? msg.stepCount : stepCount, msg.labels);
        return {ok: true, active: true};
      }
      if (msg.type === 'aux-teach:sync') {
        if (typeof msg.stepCount === 'number') stepCount = msg.stepCount;
        if (active) updatePill();
        return {ok: true};
      }
      if (msg.type === 'aux-teach:deactivate') {
        stop();
        return {ok: true, active: false};
      }
      return {ok: false};
    },
    dispose() {
      stop();
    },
  };
});
