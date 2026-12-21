import {uiDirection} from '../strings/dir.ts';
import {t} from '../strings/t.ts';

// Lives in the extension's isolated world. No command or callback crosses the page DOM.
export function zapNotice(message: string, undo?: () => Promise<void>): void {
  const world = globalThis as typeof globalThis & {__auxCloseZapNotice?: () => void};
  world.__auxCloseZapNotice?.();
  const root = document.documentElement;
  if (!root) return;

  const host = document.createElement('div');
  host.popover = 'manual';
  const shadow = host.attachShadow({mode: 'closed'});
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    :host {
      all: initial !important; position: fixed !important; inset: auto 0 min(24px, 5vh) !important;
      width: max-content !important; max-width: calc(100vw - min(24px, 8vw)) !important;
      margin: 0 auto !important; direction: ${uiDirection()} !important; color-scheme: light dark !important;
    }
    :host::before, :host::after, :host::backdrop { content: none !important }
    .notice {
      display: flex; align-items: center; justify-content: center; gap: 8px; flex-wrap: wrap;
      max-height: 88vh; overflow: auto; box-sizing: border-box; border-radius: 22px; padding: 6px; padding-inline-start: 16px;
      color: light-dark(#1d1d21, #fafafd); background: light-dark(#fffffff2, #232325ee);
      box-shadow: 0 0 0 1px #0001, inset 0 1px #ffffff42, 0 2px 4px #0001, 0 10px 30px #0003;
      backdrop-filter: saturate(160%) blur(24px); user-select: none;
      font: 500 14px/20px -apple-system, BlinkMacSystemFont, sans-serif;
    }
    .notice span { padding-inline-end: 4px; overflow-wrap: anywhere }
    .actions { display: flex; align-items: center; gap: 2px; flex-wrap: wrap; justify-content: center }
    button {
      border: none; border-radius: 15px; background: transparent; color: inherit;
      font: inherit; font-weight: 600; cursor: pointer; height: 30px; padding: 0 10px;
    }
    .undo { color: light-dark(white, #19191b); background: light-dark(#202022, #f5f5f6); font-size: 13px; padding: 0 14px }
    .undo:enabled:hover { opacity: .85 }
    .dismiss { position: relative; width: 30px; padding: 0; opacity: .8 }
    .dismiss::before, .dismiss::after {
      content: ''; position: absolute; inset: 0; margin: auto; transform: rotate(45deg);
      width: 13px; height: 1.6px; border-radius: 2px; background: currentColor;
    }
    .dismiss::after { transform: rotate(-45deg) }
    .dismiss:enabled:hover { background: light-dark(#0001, #fff2) }
    button:enabled:active { opacity: .6 }
    button:disabled { cursor: progress; opacity: .6 }
    button:focus-visible { outline: 2px solid #1684ff; outline-offset: 1px }
    @media (prefers-reduced-motion: no-preference) {
      .notice { animation: arrive 180ms ease-out }
      @keyframes arrive { from { opacity: 0; transform: translateY(5px) } }
    }
    @media (forced-colors: active) {
      .notice, button { border: 1px solid ButtonText }
      .dismiss::before, .dismiss::after { background: ButtonText }
    }
  `);
  shadow.adoptedStyleSheets = [sheet];
  const notice = document.createElement('div');
  notice.className = 'notice';
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-atomic', 'true');
  const actions = document.createElement('div');
  actions.className = 'actions';
  notice.append(status, actions);
  shadow.append(notice);

  const lifetime = new AbortController();
  const {signal} = lifetime;
  let timer: ReturnType<typeof setTimeout>;
  let busy = false;
  let restored = false;
  const observer = new MutationObserver(check);
  function close() {
    if (signal.aborted) return;
    lifetime.abort();
    clearTimeout(timer);
    observer.disconnect();
    if (world.__auxCloseZapNotice === close) delete world.__auxCloseZapNotice;
    host.remove();
  }
  function check() {
    if (host.parentNode !== root || !host.matches(':popover-open')) close();
  }
  function schedule() {
    clearTimeout(timer);
    if (signal.aborted || busy || shadow.activeElement || notice.matches(':hover')) return;
    timer = setTimeout(close, restored ? 1800 : undo ? 7000 : 3500);
  }
  if (undo) {
    const action = document.createElement('button');
    action.type = 'button';
    action.className = 'undo';
    action.textContent = t('Undo');
    action.addEventListener('click', async event => {
      if (!event.isTrusted || busy) return;
      busy = action.disabled = true;
      clearTimeout(timer);
      try {
        await undo();
        if (signal.aborted) return;
        action.remove();
        status.textContent = t('Element restored');
        busy = false;
        restored = true;
        schedule();
      } catch {
        if (signal.aborted) return;
        busy = action.disabled = false;
        status.textContent = t('Couldn’t undo the change');
        action.textContent = t('Retry');
        schedule();
      }
    }, {signal});
    actions.append(action);
  }
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'dismiss';
  dismiss.setAttribute('aria-label', t('Dismiss'));
  dismiss.addEventListener('click', event => { if (event.isTrusted) close(); }, {signal});
  actions.append(dismiss);

  notice.addEventListener('pointerenter', () => clearTimeout(timer), {signal});
  notice.addEventListener('pointerleave', schedule, {signal});
  notice.addEventListener('focusin', () => clearTimeout(timer), {signal});
  notice.addEventListener('focusout', () => queueMicrotask(schedule), {signal});
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'keydown']) {
    shadow.addEventListener(type, event => event.stopPropagation(), {signal});
  }
  window.addEventListener('keydown', event => {
    if (!event.isTrusted || event.key !== 'Escape' || event.isComposing) return;
    if (shadow.activeElement) {
      event.preventDefault();
      event.stopPropagation();
    }
    close();
  }, {signal, capture: true});
  window.addEventListener('pagehide', close, {signal});
  host.addEventListener('toggle', check, {signal});
  world.__auxCloseZapNotice = close;
  root.append(host);
  observer.observe(root, {childList: true});
  try {
    host.showPopover();
    check();
    status.textContent = message;
    schedule();
  } catch {
    close();
  }
}
