import type {AuxChrome} from '../platform/chrome.ts';
import type {DeskBinding} from './chat.ts';
import {arrive} from '../kit/arrive.ts';
import {pauseHover} from '../kit/pause-hover.ts';
import {isSection, newMenu, sectionName, type Creation, type NativeItem, type Section} from './new-menu.ts';
import {icon, type Icon} from './icons.ts';
import {chatGroups, minimize, parseGroup, project, type Group, type Snapshot, type Tab, type Workspace} from './workspace.ts';

type EventSource = {addListener(handler: () => void): void};
type Browser = {
  runtime: {getURL(path: string): string};
  tabs: Record<'onActivated'|'onRemoved'|'onUpdated'|'onMoved'|'onDetached'|'onAttached'|'onReplaced'|'onCreated', EventSource>;
  auxBrowserPreferences: Pick<AuxChrome['auxBrowserPreferences'], 'onOrganizationSyncChanged'> & {
    commitCommand(request: Record<string, unknown>): Promise<Snapshot & {items?: NativeItem[]; available?: boolean; dismissed?: boolean; success?: boolean; error?: string}>;
    openInSplitView(request: {tabId: number; url: string}): Promise<{tabId: number; split: boolean}>;
  };
};
const browser = (globalThis as unknown as {chrome: Browser}).chrome;
const root = document.getElementById('root')!;
const [route, parameter, owner, flyoutOwner] = location.hash.slice(1).split(':');
const flyout = route === 'flyout' && isSection(owner) ? owner : undefined;
const windowId = Number(flyout ? flyoutOwner : owner ?? parameter);
const theme = () => {
  const choice = localStorage.getItem('theme');
  if (choice === 'light' || choice === 'dark') document.documentElement.dataset.auxScheme = choice;
  else delete document.documentElement.dataset.auxScheme;
};
theme();
window.addEventListener('storage', event => { if (event.key === 'theme') theme(); });
const command = (operation: 'snapshot'|'park'|'join'|'focus', active?: number, target?: number) =>
  browser.auxBrowserPreferences.commitCommand({kind: 'desk', operation, windowId, ...(operation === 'snapshot' && (route === 'add' || flyout) ? {menu: true} : {}),
    ...(active === undefined ? {} : {active}), ...(target === undefined ? {} : {target})});
const storageKey = (space: string, key: string) => 'aux.desk.v1:' + encodeURIComponent(space) + ':' + key;
let space = '';
const changed = new BroadcastChannel('aux.desk');
const notify = () => changed.postMessage(windowId);

function remember(group: Group) {
  // A tab detached by the user lives on its own. Do not let a saved label
  // implicitly reattach another page, even if its address is identical.
  const saved = JSON.stringify(group);
  for (const key of group.visible) {
    const slot = storageKey(space, key);
    if (localStorage.getItem(slot) !== saved) localStorage.setItem(slot, saved);
  }
}

const savedGroup = (key: string) => parseGroup(localStorage.getItem(storageKey(space, key)));
const contexts = new Map<string, {signature: string; chat: Tab}>();

function syncGroups(state: Snapshot, binding: DeskBinding) {
  const live = new Set(state.tabs.map(tab => tab.url));
  for (const [key, old] of contexts) {
    if (!live.has(old.chat.url)) {
      // syncPanes skips a draft already handed off to a real session.
      void import('./chat.ts').then(module => module.syncPanes([old.chat], binding, {closed: true})).catch(failure);
      contexts.delete(key);
    }
  }
  const next = new Set<string>();
  for (const panes of chatGroups(state, savedGroup, chat)) {
    const chats = panes.filter(chat);
    if (!chats.length) continue;
    const signature = JSON.stringify(panes.map(row => [row.id, row.url, row.title]));
    const pending = chats.some(row => contexts.get(row.key)?.signature !== signature);
    for (const row of chats) {
      next.add(row.key);
      contexts.set(row.key, {signature, chat: row});
    }
    if (pending) void import('./chat.ts').then(module => module.syncPanes(panes, binding)).catch(error => {
      for (const row of chats) if (contexts.get(row.key)?.signature === signature) contexts.delete(row.key);
      failure(error);
    });
  }
  for (const key of contexts.keys()) if (!next.has(key)) contexts.delete(key);
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
}
function failure(error: unknown) {
  const status = el('div', 'error', error instanceof Error ? error.message : String(error));
  status.role = 'alert';
  root.querySelector('.error')?.remove();
  root.append(status);
  setTimeout(() => status.remove(), 4800);
}
let busy = false;
function button(label: string, name: string, action: () => unknown) {
  const b = el('button', name);
  b.type = 'button';
  b.setAttribute('aria-label', label);
  b.title = label;
  b.onclick = async () => {
    if (busy) return;
    busy = true;
    try { await action(); } catch (error) { failure(error); }
    finally { busy = false; }
  };
  return b;
}
const note = (tab: Tab) => tab.url.startsWith(browser.runtime.getURL('aux-desk.html#note:'));
const chat = (tab: Tab) => tab.url.startsWith(browser.runtime.getURL('aux-app.html')) && tab.url.includes('/tasks/');
const name = (tab: Tab) => tab.title || (note(tab) ? 'New note' : chat(tab) ? 'Chat' : tab.url || 'New Tab');
function mark(tab: Tab) {
  if (note(tab)) return icon('note');
  if (chat(tab)) return icon('chat');
  if (!/^https?:/.test(tab.url)) return icon('tab');
  const image = el('img', 'site');
  image.alt = '';
  image.src = browser.runtime.getURL('_favicon/?size=32&pageUrl=' + encodeURIComponent(tab.url));
  image.onerror = () => image.replaceWith(icon('tab'));
  return image;
}
async function act(desk: Workspace, op: 'park'|'join'|'focus', tab: Tab) {
  const result = await command(op, desk.active.id, tab.id);
  if (!result.success) throw new Error(result.error || 'The tabs changed. Reopen the menu.');
  if (op === 'park') {
    remember(minimize(desk.group, tab.key));
    localStorage.removeItem(storageKey(space, tab.key));
  }
  notify();
  window.close();
}

async function runCommand(desk: Workspace, item: NativeItem) {
  const result = await browser.auxBrowserPreferences.commitCommand({
    kind: 'desk', operation: 'new', action: item.key, active: desk.active.id, windowId,
  });
  if (!result.success) throw new Error(result.error || 'This command is no longer available.');
  window.close();
}

async function open(desk: Workspace, action: Creation) {
  if (action === 'meeting') {
    const {openMeetingBrain} = await import('./chat.ts');
    await openMeetingBrain(windowId, desk.active.id, space);
    window.close();
    return;
  }
  const panes = [...desk.visible, ...desk.parked];
  const url = action === 'note' ? browser.runtime.getURL('aux-desk.html#note:' + crypto.randomUUID())
    : action === 'blank' ? 'chrome://newtab/'
    : await import('./chat.ts').then(module => module.chatURL(panes, action, windowId, space));
  const current = await command('snapshot');
  if (current.active !== desk.active.id || current.space !== space) throw new Error('The active tab changed. Reopen the menu.');
  const result = await browser.auxBrowserPreferences.openInSplitView({tabId: desk.active.id, url});
  notify();
  if (desk.canAppend && !result.split) throw new Error('Opened in its own tab. This page can’t join the split.');
  window.close();
}
function row(title: string, glyph: Icon | Tab, action: () => unknown, detail?: string) {
  const item = button(title, 'row', action);
  item.removeAttribute('title');
  item.append(typeof glyph === 'string' ? icon(glyph) : mark(glyph), el('span', 'label', title));
  if (detail) item.append(el('small', '', detail));
  return item;
}

function sourceRow(desk: Workspace, tab: Tab) {
  const parked = desk.parked.includes(tab);
  const line = el('div', 'line');
  const item = button(name(tab), 'row source', () => {
    if (tab.id === desk.active.id) return window.close();
    return act(desk, parked ? 'join' : 'focus', tab);
  });
  item.append(mark(tab), el('span', 'label', name(tab)));
  if (parked) {
    item.append(el('small', '', 'Restore'));
    item.setAttribute('aria-label', 'Restore ' + name(tab));
  }
  if (tab.id === desk.active.id) {
    item.setAttribute('aria-current', 'page');
    item.append(icon('check'));
  } else if (!parked) {
    item.append(el('small', '', 'Show'));
  }
  item.title = name(tab) + '\n' + tab.url;
  line.append(item);
  if (!parked && desk.visible.length > 1) {
    const minimize = button('Minimize ' + name(tab), 'minimize', () => act(desk, 'park', tab));
    minimize.append(icon('park'));
    line.append(minimize);
  }
  return line;
}

// Hover previews a group beside its row. A click or keyboard selection still
// drills into the group with a focused search field.
function hoverMenu(body: HTMLElement, desk: Workspace, items: NativeItem[]) {
  let generation = 0;
  let current: HTMLButtonElement | undefined;
  let pending: HTMLButtonElement | undefined;
  let timer: number | undefined;
  function cancel() {
    window.clearTimeout(timer);
    timer = undefined;
    pending = undefined;
  }
  function show(link?: HTMLButtonElement) {
    cancel();
    if (link === current) return;
    current?.setAttribute('aria-expanded', 'false');
    current = link;
    const request = ++generation;
    const section = link?.dataset.section;
    const rows = isSection(section)
      ? newMenu(items, desk.choices, desk.canAppend, '', section, desk)[0]?.entries.length ?? 0 : 0;
    const top = link ? Math.max(0, Math.round(link.getBoundingClientRect().top)) : 0;
    link?.setAttribute('aria-expanded', 'true');
    void browser.auxBrowserPreferences.commitCommand({
      kind: 'desk', operation: 'submenu', windowId, active: desk.active.id,
      section: section ?? '', top, rows,
    }).then(result => {
      // A native child can close while the pointer is in another window.
      // Its reply must not clear a newer visit to the very same row.
      if (request === generation && (!result.success || result.dismissed)) {
        link?.setAttribute('aria-expanded', 'false');
        current = undefined;
      }
    }).catch(error => {
      if (request === generation) {
        link?.setAttribute('aria-expanded', 'false');
        current = undefined;
        failure(error);
      }
    });
  }
  // Opening or resizing the popup can put a row under a stationary pointer.
  // Only actual pointer travel should start a hover or replace a panel.
  body.addEventListener('pointermove', event => {
    if (event.pointerType === 'touch' || !(event.target instanceof Element)) return;
    const link = event.target.closest<HTMLButtonElement>('button[data-section]') ?? undefined;
    // A long diagonal from the label can spend a full dwell on a sibling.
    // Count from the last horizontal movement, as the native flyout does.
    const crossing = current && Math.abs(event.movementX) > Math.abs(event.movementY);
    if (timer !== undefined && pending === link && !crossing) return;
    cancel();
    if (link === current) return;
    pending = link;
    timer = window.setTimeout(() => show(link), 120);
  });
  body.addEventListener('pointerleave', cancel);
  const close = () => show();
  // In a short window the outer document can scroll as well as the list.
  window.addEventListener('scroll', close, true);
  body.addEventListener('pointerdown', close);
  window.addEventListener('pagehide', cancel);
  return () => {
    const wasOpen = Boolean(current);
    close();
    return wasOpen;
  };
}

function menu(desk: Workspace, items: NativeItem[]) {
  if (desk.active.id !== Number(parameter)) return window.close();
  const body = el('div', 'menu');
  const list = el('div', 'list');
  const closeHover = route === 'add' ? hoverMenu(body, desk, items) : undefined;
  const filter = el('label', 'filter');
  const search = el('input', '');
  search.type = 'search';
  filter.append(icon('search'), search);

  let section: Section | undefined = flyout;
  const back = button('Back to Add', 'back', () => navigate());
  back.append(icon('back'), el('span', 'label'));
  let toggle: HTMLButtonElement | undefined;
  if (flyout) {
    body.classList.add('flyout');
    body.setAttribute('role', 'dialog');
    body.setAttribute('aria-label', sectionName(flyout));
    body.append(list);
  } else {
    // The same + stays at the point of the click, inside the panel.
    const foot = el('div', 'add-foot');
    toggle = button('Close Add menu', 'toggle', () => window.close());
    toggle.append(icon('add'));
    foot.append(toggle, filter);
    body.append(back, list, foot);
  }

  function navigate(to?: Section) {
    const last = section;
    section = to;
    search.value = '';
    draw();
    for (const part of [back, list]) arrive(part, to ? 1 : -1);
    const previous = last && list.querySelector<HTMLButtonElement>('[data-section="' + last + '"]');
    (previous || search).focus();
  }

  function draw() {
    closeHover?.();
    // The native popover grows up from the footer. Hold its current height
    // while filtering so the field stays under the pointer as results change.
    if (!search.value) body.style.height = '';
    else if (!body.style.height) body.style.height = body.getBoundingClientRect().height + 'px';
    back.hidden = !section;
    if (section) back.lastElementChild!.textContent = sectionName(section);
    search.placeholder = section ? 'Search ' + sectionName(section).toLocaleLowerCase()
      : window.innerWidth < 300 ? 'Search actions and tabs' : 'Search actions and open tabs';
    search.setAttribute('aria-label', search.placeholder);
    list.replaceChildren();
    list.scrollTop = 0;
    for (const group of newMenu(items, desk.choices, desk.canAppend, search.value, section, desk)) {
      const block = el('div', 'group');
      if (group.label) block.append(el('h2', '', group.label));
      for (const entry of group.entries) {
        if (entry.type === 'create') {
          block.append(row(entry.label, entry.key, () => open(desk, entry.key), entry.detail));
        } else if (entry.type === 'native') {
          const {item} = entry;
          const native = row(item.label, entry.icon, () => runCommand(desk, item), item.shortcut);
          native.disabled = !item.enabled;
          block.append(native);
        } else if (entry.type === 'pane') {
          block.append(sourceRow(desk, entry.tab));
        } else if (entry.type === 'section') {
          const link = row(entry.label, entry.icon, () => navigate(entry.key), entry.count?.toString());
          link.dataset.section = entry.key;
          link.setAttribute('aria-haspopup', 'dialog');
          link.setAttribute('aria-expanded', 'false');
          link.append(icon('forward'));
          block.append(link);
        } else {
          const tab = entry.tab;
          const join = row(name(tab), tab, () => act(desk, 'join', tab));
          join.title = name(tab) + '\n' + tab.url;
          block.append(join);
        }
      }
      list.append(block);
    }
    if (!list.childElementCount) list.append(el('p', 'empty', 'No matches'));
    if (search.value) list.querySelector('.row:enabled')?.setAttribute('data-default', '');
  }

  search.oninput = draw;
  draw();
  root.replaceChildren(body);
  if (toggle) {
    // In short windows the initial native frame is already clamped to
    // available space. Scroll only the rows, keeping the footer in place.
    // Measure before first focus, while auto-sizing has not yet started.
    if (window.innerHeight && body.offsetHeight > window.innerHeight)
      body.style.maxHeight = window.innerHeight + 'px';
    pauseHover(body, toggle);
    search.focus();
  }
  window.addEventListener('keydown', event => {
    if (event.isComposing || event.defaultPrevented) return;
    const target = event.target;
    const wasOpen = closeHover?.();
    if (event.key === 'Escape') {
      event.preventDefault();
      if (wasOpen) return;
      if (flyout) return window.close();
      if (search.value) { search.value = ''; draw(); search.focus(); }
      else if (section) navigate();
      else window.close();
      return;
    }
    if (target === search && event.key === 'Enter') {
      event.preventDefault();
      list.querySelector<HTMLButtonElement>('.row:enabled')?.click();
      return;
    }
    if (event.key === 'ArrowRight' && target instanceof HTMLButtonElement && target.dataset.section) {
      event.preventDefault();
      target.click();
      return;
    }
    if (event.key === 'ArrowLeft' && section && !flyout && (target !== search || !search.value)) {
      event.preventDefault();
      navigate();
      return;
    }
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    const rows = [...(flyout ? [] : [search]), ...body.querySelectorAll<HTMLButtonElement>('.row:enabled')];
    const at = rows.findIndex(row => row === document.activeElement);
    rows[(at + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length]?.focus();
  });
}

let generation = 0;
async function refresh() {
  const revision = ++generation;
  const state = await command('snapshot');
  if (revision !== generation) return;
  // Switching Spaces hides its tabs. It does not close them or detach
  // the previous Space's note context from a running turn.
  if (space !== state.space) contexts.clear();
  space = state.space;
  const desk = state.available && state.tabs ? project(state, savedGroup) : undefined;
  if (!desk) {
    if (route !== 'sidebar') window.close();
    return;
  }
  if (route === 'sidebar') {
    // The native folder tree owns grouping. Only retain split membership
    // for minimized panes and for chats already attached to the split.
    if (desk.visible.length > 1 || desk.parked.length || savedGroup(desk.active.key))
      remember(desk.group);
    if (contexts.size || state.tabs.some(chat)) {
      const {deskBinding} = await import('./chat.ts');
      const binding = await deskBinding({windowId});
      if (revision === generation && binding.spaceId === state.space) syncGroups(state, binding);
    }
  } else menu(desk, state.items ?? []);
}

async function main() {
  if (route === 'notes' && Number.isInteger(windowId)) {
    document.body.className = 'notes';
    document.title = 'Notes';
    const {mountLibrary} = await import('./library-view.ts');
    let unmount = mountLibrary(root, {windowId});
    browser.auxBrowserPreferences.onOrganizationSyncChanged?.addListener(change => {
      if (change.kind !== 'chatSpace' || change.windowId !== windowId) return;
      unmount();
      unmount = mountLibrary(root, {windowId});
    });
    return;
  }
  if (route === 'note' && parameter) {
    document.body.className = 'note';
    const {mountNote} = await import('./note.ts');
    return mountNote(parameter);
  }
  if ((!flyout && !['sidebar','add'].includes(route ?? '')) || !Number.isInteger(windowId)) return;
  document.body.className = route === 'sidebar' ? 'sidebar' : 'popup';
  if (route === 'sidebar') {
    let queued = false;
    const schedule = () => {
      if (queued) return;
      queued = true;
      // Hidden sidebar webviews do not receive animation frames. Chat and
      // note context still have to follow tab changes while it's tucked away.
      queueMicrotask(() => { queued = false; void refresh().catch(failure); });
    };
    for (const event of ['onActivated','onUpdated','onMoved','onRemoved','onAttached','onDetached','onCreated','onReplaced'] as const)
      browser.tabs[event]?.addListener(schedule);
    browser.auxBrowserPreferences.onOrganizationSyncChanged?.addListener(change => {
      if (change.kind === 'chatSpace' && change.windowId === windowId) schedule();
    });
    changed.onmessage = event => { if (event.data === windowId) schedule(); };
    document.addEventListener('visibilitychange', schedule);
  }
  await refresh();
}
void main().catch(failure);
