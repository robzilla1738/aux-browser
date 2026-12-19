// Lazy content script for Record clip: forwards pointer clicks, non-sensitive keystrokes,
// and route navigations from the active browser tab while a recording is running.
import {defineFeature} from './registry.ts';

type ReproContentEvent =
  | {kind: 'click'; at: number; x: number; y: number; button: number; target: string}
  | {kind: 'key'; at: number; key: string; code: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; redacted?: boolean}
  | {kind: 'navigate'; at: number; url: string; title: string};

const SENSITIVE_AUTOCOMPLETE = new Set(['current-password', 'new-password', 'one-time-code', 'cc-number', 'cc-csc', 'cc-exp', 'cc-exp-month', 'cc-exp-year']);

function isSensitiveElement(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const input = target.closest('input, textarea') as HTMLInputElement | null;
  if (!input) return false;
  if (input.type?.toLowerCase() === 'password') return true;
  const auto = input.getAttribute('autocomplete')?.toLowerCase().trim() ?? '';
  if (auto && auto.split(/\s+/).some(token => SENSITIVE_AUTOCOMPLETE.has(token))) return true;
  return false;
}

function describeTarget(target: EventTarget | null): string {
  if (!(target instanceof Element)) return '';
  const interactive = target.closest('button, a, [role="button"], [role="link"], [role="tab"], [role="menuitem"], input, select, textarea, label') ?? target;
  if (isSensitiveElement(interactive)) return 'secure field';
  const aria = interactive.getAttribute('aria-label')?.trim() || interactive.getAttribute('title')?.trim();
  const placeholder = interactive.getAttribute('placeholder')?.trim();
  const rawText = interactive.tagName === 'INPUT' || interactive.tagName === 'TEXTAREA' || interactive.tagName === 'SELECT'
    ? (aria || placeholder || interactive.getAttribute('name') || '')
    : (aria || (interactive.textContent ?? '').replace(/\s+/g, ' ').trim());
  const clean = rawText.slice(0, 48).trim();
  const role = interactive.getAttribute('role') || interactive.tagName.toLowerCase();
  return clean ? `${role} "${clean}"` : role;
}

function safePathOf(loc: Location): string {
  return `${loc.pathname || '/'}${loc.hash || ''}`.slice(0, 200);
}

defineFeature('repro-recorder', context => {
  let active = false;
  const stops: (() => void)[] = [];

  const emit = (event: ReproContentEvent) => {
    if (!active) return;
    void context.send({type: 'aux-repro:event', event});
  };

  function listen(type: string, handler: EventListener) {
    window.addEventListener(type, handler, {capture: true, passive: true});
    stops.push(() => window.removeEventListener(type, handler, {capture: true}));
  }

  function stopListening() {
    active = false;
    for (const stop of stops.splice(0)) stop();
  }

  function startListening() {
    if (active) return;
    active = true;
    listen('pointerdown', raw => {
      const event = raw as PointerEvent;
      if (!event.isPrimary || event.button > 2) return;
      const vw = Math.max(1, window.innerWidth);
      const vh = Math.max(1, window.innerHeight);
      emit({
        kind: 'click',
        at: Date.now(),
        x: Math.min(1, Math.max(0, event.clientX / vw)),
        y: Math.min(1, Math.max(0, event.clientY / vh)),
        button: event.button,
        target: describeTarget(event.target),
      });
    });
    listen('keydown', raw => {
      const event = raw as KeyboardEvent;
      if (event.repeat || event.isComposing) return;
      if (event.key === 'Shift' || event.key === 'Control' || event.key === 'Alt' || event.key === 'Meta') return;
      if (isSensitiveElement(event.target)) {
        emit({
          kind: 'key',
          at: Date.now(),
          key: '•••',
          code: 'Redacted',
          metaKey: false,
          ctrlKey: false,
          altKey: false,
          shiftKey: false,
          redacted: true,
        });
        return;
      }
      emit({
        kind: 'key',
        at: Date.now(),
        key: event.key.slice(0, 32),
        code: event.code.slice(0, 32),
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
      });
    });
    const onNav = () => emit({kind: 'navigate', at: Date.now(), url: safePathOf(location), title: document.title.slice(0, 80)});
    listen('popstate', onNav);
    listen('hashchange', onNav);
  }

  return {
    message(given: unknown) {
      const {type} = (given ?? {}) as {type?: string};
      if (type === 'aux-repro:start') startListening();
      else if (type === 'aux-repro:stop') stopListening();
      return {ok: true, active};
    },
    dispose: stopListening,
  };
});
