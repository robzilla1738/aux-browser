import {uiDirection} from '../strings/dir.ts';
import {t} from '../strings/t.ts';
import {selectors} from './selectors.ts';

export function cancelPick(): void {
  (globalThis as typeof globalThis & {__auxCancelPick?: () => void}).__auxCancelPick?.();
}

type Pick = {selector: string; label: string; count: number; pathname: string};
export async function pickElement(origin: string): Promise<Pick | null> {
  const world = globalThis as typeof globalThis & {__auxCancelPick?: () => void};
  world.__auxCancelPick?.();
  if (location.origin !== origin || origin === 'null' || !document.body) return null;

  const host = document.createElement('div');
  const shadow = host.attachShadow({mode: 'closed'});
  const previous = document.activeElement;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    :host {
      all: initial !important; position: fixed !important; inset: 0 !important;
      width: 100% !important; height: 100% !important; z-index: 2147483647 !important;
      color-scheme: light dark !important; user-select: none !important; direction: ${uiDirection()} !important;
    }
    :host::before, :host::after, :host::backdrop { content: none !important }
    [hidden] { display: none !important }
    .shield, .marks { position: absolute; inset: 0; overflow: hidden }
    .shield { cursor: crosshair }
    .marks { pointer-events: none }
    .marks i {
      position: absolute; box-sizing: border-box; border: 2px solid #1684ff;
      border-radius: 6px; box-shadow: 0 0 0 1px #ffffffb3; background: #1684ff29;
    }
    .bar {
      --wash: light-dark(#0001, #fff2);
      display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
      position: absolute; bottom: 24px; left: 50%; transform: translateX(-50%);
      width: max-content; max-width: calc(100% - 40px); padding: 7px;
      color: light-dark(#18191c, #f6f6f8); background: light-dark(#fafafbeb, #252528eb);
      box-shadow: 0 0 0 1px #0003, inset 0 1px #fff3, 0 8px 28px #0003;
      border-radius: 18px; backdrop-filter: saturate(155%) blur(26px);
      font: 500 13px/18px -apple-system, BlinkMacSystemFont, sans-serif;
    }
    .bar.top { top: 24px; bottom: auto }
    .label { padding: 0 6px; max-width: min(205px, 61vw); text-overflow: ellipsis; overflow: hidden; white-space: nowrap }
    button {
      display: grid; place-items: center; font: inherit; color: inherit;
      height: 32px; min-width: 32px; padding: 0 10px; border-radius: 11px;
      border: none; background: transparent; cursor: pointer;
    }
    button.icon { padding: 0 }
    button:hover:enabled, button[aria-pressed=true] { background: var(--wash) }
    button:disabled { opacity: .35; cursor: default }
    button:focus-visible { outline: 2px solid #1684ff; outline-offset: 1px }
    button.primary { color: white; background: #0869d8 }
    button.primary:hover:enabled { background: #055bbc }
    button:active:enabled { opacity: .8 }
  `);
  shadow.adoptedStyleSheets = [sheet];

  const shield = document.createElement('div');
  shield.className = 'shield';
  const marks = document.createElement('div');
  marks.className = 'marks';
  const bar = document.createElement('div');
  bar.className = 'bar';
  bar.setAttribute('role', 'dialog');
  bar.setAttribute('aria-label', t('Pick an element to hide'));
  bar.tabIndex = -1;
  const status = document.createElement('span');
  status.className = 'label';
  status.setAttribute('role', 'status');
  shadow.append(shield, marks, bar);

  const {matches, unique, related, label} = selectors(host);

  return new Promise(resolve => {
    const lifetime = new AbortController();
    const {signal} = lifetime;
    let selected: Element | null = null;
    let pointer: {x: number; y: number} | null = null;
    let descendants: Element[] = [];
    let single = '';
    let group = '';
    let all = false;
    let elements: Element[] = [];
    let frame = 0;

    function finish(result: Pick | null = null) {
      if (signal.aborted) return;
      lifetime.abort();
      cancelAnimationFrame(frame);
      observer.disconnect();
      resize.disconnect();
      delete world.__auxCancelPick;
      host.remove();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({preventScroll: true});
      resolve(result);
    }
    function button(title: string, action: () => void, path?: string) {
      const control = document.createElement('button');
      control.type = 'button';
      if (path) {
        control.className = 'icon';
        control.title = title;
        control.setAttribute('aria-label', title);
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('width', '17');
        svg.setAttribute('height', '17');
        svg.setAttribute('viewBox', '0 0 24 24');
        const line = document.createElementNS(svg.namespaceURI, 'path');
        line.setAttribute('d', path);
        line.setAttribute('fill', 'none');
        line.setAttribute('stroke', 'currentColor');
        line.setAttribute('stroke-width', '2');
        line.setAttribute('stroke-linecap', 'round');
        line.setAttribute('stroke-linejoin', 'round');
        svg.append(line);
        control.append(svg);
      } else control.textContent = title;
      control.addEventListener('click', event => { if (event.isTrusted) action(); }, {signal});
      bar.append(control);
      return control;
    }

    button(t('Move controls'), () => { bar.classList.toggle('top'); }, 'M6 8L12 2L18 8M6 16L12 22L18 16');
    bar.append(status);
    const up = button(t('Select parent (↑)'), () => move(true), 'M5 15L12 8L19 15');
    const down = button(t('Select child (↓)'), () => move(false), 'M5 9L12 16L19 9');
    const one = button(t('Only this'), () => preview(false));
    const many = button(t('All'), () => preview(true));
    const hide = button(t('Hide selection'), confirm);
    hide.className = 'primary';
    button(t('Cancel (Esc)'), () => finish(), 'M6 6L18 18M6 18L18 6');

    function paint() {
      frame = 0;
      if (selected && !selected.isConnected) select(null);
      const hover = pointer && !selected ? target(pointer.x, pointer.y) : null;
      const nodes = selected ? elements : hover ? [hover] : [];
      const visible = nodes.map(node => node.getBoundingClientRect()).filter(box =>
        box.width && box.height && box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth);
      while (marks.childElementCount > visible.length) marks.lastElementChild?.remove();
      visible.forEach((box, index) => {
        const rect = (marks.children.item(index) as HTMLElement | null) ?? marks.appendChild(document.createElement('i'));
        rect.style.left = box.left + 'px';
        rect.style.top = box.top + 'px';
        rect.style.width = box.width + 'px';
        rect.style.height = box.height + 'px';
      });
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(paint);
    }
    function preview(multiple: boolean) {
      all = multiple && !!group;
      const relatedNodes = group ? matches(group) : [];
      elements = all ? relatedNodes : selected ? [selected] : [];
      status.textContent = selected ? label(selected) : t('Click an element to hide');
      up.hidden = down.hidden = hide.hidden = !selected;
      up.disabled = !selected?.parentElement || selected.parentElement === document.body;
      down.disabled = !descendants.length;
      one.hidden = many.hidden = relatedNodes.length < 2;
      one.setAttribute('aria-pressed', String(!all));
      many.setAttribute('aria-pressed', String(all));
      many.textContent = t('All {1}', relatedNodes.length);
      resize.disconnect();
      if (selected) resize.observe(selected);
      schedule();
    }
    function select(node: Element | null) {
      selected = node;
      single = node ? unique(node) : '';
      group = node ? related(node) : '';
      preview(false);
    }
    function move(parent: boolean) {
      if (!selected) return;
      if (parent && !up.disabled) {
        descendants.push(selected);
        select(selected.parentElement);
      } else if (!parent && descendants.length) {
        const next = descendants.pop();
        if (next?.parentElement === selected) select(next);
      }
    }
    function confirm() {
      if (!selected || location.origin !== origin) return;
      const selector = all ? group : single;
      const current = matches(selector);
      // A live feed can replace or reorder nodes while the picker is up.
      // Preview changes before accepting any newly matched elements.
      if (current.length !== elements.length || current.some((node, i) => node !== elements[i])) {
        select(selected.isConnected ? selected : null);
        return;
      }
      finish({selector, label: label(selected), count: current.length, pathname: location.pathname});
    }

    function target(x: number, y: number) {
      return document.elementsFromPoint(x, y)
        .find(node => node !== document.body && document.body?.contains(node)) ?? null;
    }
    const observer = new MutationObserver(() => {
      if (!host.isConnected || !host.matches(':popover-open')) finish();
    });
    const resize = new ResizeObserver(schedule);
    world.__auxCancelPick = () => finish();
    window.addEventListener('pagehide', () => finish(), {signal});
    window.addEventListener('resize', schedule, {signal});
    window.addEventListener('scroll', schedule, {signal, capture: true});
    window.addEventListener('keydown', event => {
      if (!event.isTrusted || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'Escape') finish();
      else if (event.key === 'ArrowUp') move(true);
      else if (event.key === 'ArrowDown') move(false);
      else if (event.key === 'Enter' && shadow.activeElement === bar) confirm();
      else if (event.key === 'Tab') {
        const buttons = [...bar.querySelectorAll('button')].filter(item => !item.hidden && !item.disabled);
        const i = buttons.findIndex(item => item === shadow.activeElement);
        buttons[(i + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length]?.focus();
      } else return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, {signal, capture: true});
    shield.addEventListener('pointermove', event => {
      if (!event.isTrusted || selected) return;
      pointer = {x: event.clientX, y: event.clientY};
      schedule();
    }, {signal});
    shield.addEventListener('pointerleave', () => {
      pointer = null;
      schedule();
    }, {signal});
    shield.addEventListener('click', event => {
      if (!event.isTrusted) return;
      descendants = [];
      pointer = null;
      select(target(event.clientX, event.clientY));
      bar.focus({preventScroll: true});
    }, {signal});
    for (const type of ['pointerdown', 'pointerup', 'click', 'mousedown', 'mouseup', 'contextmenu', 'keydown']) {
      shadow.addEventListener(type, event => {
        event.stopPropagation();
        if (type === 'contextmenu') event.preventDefault();
      }, {signal});
    }
    select(null);
    host.popover = 'manual';
    document.documentElement.append(host);
    observer.observe(document.documentElement, {childList: true});
    host.addEventListener('toggle', () => {
      if (!host.matches(':popover-open')) finish();
    }, {signal});
    try {
      host.showPopover();
      if (!host.matches(':popover-open')) return finish();
      bar.focus({preventScroll: true});
    } catch {
      finish();
    }
  });
}
