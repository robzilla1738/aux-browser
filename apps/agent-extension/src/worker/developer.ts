import type {WorkerChrome} from './chrome.ts';
import type {Lease} from './lease.ts';
import type {Pick} from './picks.ts';

export type DeveloperEvidence = {
  accountId: number;
  url: string;
  targetId?: string | undefined;
  capturedAt: number;
  data: Record<string, unknown>;
  image?: string | undefined;
};

export function devToolsRecord(json: string) {
  const row = JSON.parse(json);
  if (!row || !['console', 'network', 'element'].includes(row.kind)) throw Error('Unknown DevTools selection.');
  return row as Record<string, unknown>;
}

// A draft carries only a random reference in its URL. Never promote page or console strings to a command.
export function developerDrafts(chrome: WorkerChrome, lease: Lease, account: () => Promise<number>, uuid: () => string, now: () => number) {
  type Draft = {url: string; id: string; packets: DeveloperEvidence[]};
  const key = (tabId: number) => 'aux.devtools.tab.' + tabId;
  const opening = new Map<number, Draft>();
  const direct = new Map<string, {tabId: number; url: string; packet: DeveloperEvidence}>();
  const recipientFor = new Map<number, {tabId: number; origin: string; url: string}>();

  // The new page can request its first item before openInSplitView resolves. Route and
  // claim in order. A ready chat acknowledges the notification before asking for data.
  let queue = Promise.resolve();
  function ordered<T>(work: () => Promise<T>) {
    const result = queue.then(work);
    queue = result.then(() => {}, () => {});
    return result;
  }
  async function open(tabId: number, windowId: number, url: string) {
    const split = chrome.auxBrowserPreferences.openInSplitView;
    if (split) {
      const opened = await lease.physical('chrome-open-split', () => split({tabId, url})).catch(() => null);
      if (opened && typeof opened === 'object' && 'tabId' in opened && typeof opened.tabId === 'number') return opened.tabId;
    }
    const created = await lease.physical('chrome-tabs-create', () => chrome.tabs.create({url, windowId}));
    if (created.id === undefined) throw Error('Could not open developer draft.');
    return created.id;
  }
  async function read(tabId: number): Promise<Draft | undefined> {
    return opening.get(tabId) ?? (await chrome.storage.session.get(key(tabId)))[key(tabId)] as Draft | undefined;
  }
  async function clear(tabId: number) {
    opening.delete(tabId);
    await lease.physical('chrome-session-remove', () => chrome.storage.session.remove(key(tabId)));
  }
  async function save(tabId: number, draft: Draft) {
    opening.set(tabId, draft);
    try {
      await lease.physical('chrome-session-set', () => chrome.storage.session.set({[key(tabId)]: draft}));
    } catch {
      // A network body may exceed session quota. Keep the live queue and retire
      // any older snapshot so a later wake cannot replay a consumed selection.
      await lease.physical('chrome-session-remove', () => chrome.storage.session.remove(key(tabId)));
    }
  }
  function discard(tabId: number, url?: string) {
    return ordered(async () => {
      if (url === undefined) recipientFor.delete(tabId);
      for (const [source, recipient] of recipientFor) {
        if (recipient.tabId === tabId && recipient.url !== url) recipientFor.delete(source);
      }
      for (const [id, item] of direct) if (item.tabId === tabId && item.url !== url) direct.delete(id);
      // A close can wake the worker. Avoid a storage read on ordinary navigations.
      const draft = url === undefined ? await read(tabId) : opening.get(tabId);
      if (draft && draft.url !== url) await clear(tabId);
    });
  }
  return {
    deliver(tabId: number, chatTabId: number, targetId: string | undefined, data: Record<string, unknown>, image?: string) {
      const capturedAt = now();
      const source = chrome.tabs.get(tabId).catch(() => undefined);
      return ordered(async () => {
        const tab = await source;
        if (!tab?.url || tab.pendingUrl) throw Error('The inspected page changed.');
        const origin = new URL(tab.url).origin;
        const id = uuid();
        const accountId = await account();
        const packet = {accountId, targetId, capturedAt, url: tab.url, data, image};
        const base = chrome.runtime.getURL('aux-app.html') + '#/u/' + accountId + '/tasks/';
        const previous = recipientFor.get(tabId);
        const remembered = !chatTabId && previous?.origin === origin ? previous : undefined;
        if (remembered) chatTabId = remembered.tabId;
        if (!chatTabId) {
          const panes = await chrome.auxBrowserPreferences.getTabPaneMetadata?.({tabId}).catch(() => undefined);
          chatTabId = panes?.find(pane => pane.tabId === tabId)?.partnerTabId ?? 0;
        }
        if (chatTabId > 0) {
          const recipient = await chrome.tabs.get(chatTabId).catch(() => undefined);
          const url = recipient?.pendingUrl || recipient?.url;
          if (recipient?.windowId === tab.windowId && !!recipient.incognito === !!tab.incognito &&
              url?.startsWith(base) && (!remembered || url === remembered.url)) {
            const draft = await read(chatTabId);
            if (draft?.url === url) {
              draft.packets.push(packet);
              return save(chatTabId, draft);
            }
            if (!recipient.pendingUrl) {
              const accepted = await chrome.runtime.sendMessage({type: 'developer:ready', chatTabId, id, accountId}).catch(() => false);
              if (accepted === true) {
                direct.set(id, {tabId: chatTabId, url, packet});
                return;
              }
            }
          }
        }
        const url = base + 'new?developer=' + id;
        const opened = await open(tabId, tab.windowId, url);
        recipientFor.set(tabId, {tabId: opened, origin, url});
        await save(opened, {id, url, packets: [packet]});
      });
    },
    take(id: string, tabId: number) {
      return ordered(async () => {
        const item = direct.get(id);
        const draft = item ? undefined : await read(tabId);
        if (item ? item.tabId !== tabId : draft?.id !== id) return;
        const packet = item?.packet ?? draft?.packets[0];
        if (!packet || packet.accountId !== await account()) return;
        const tab = await chrome.tabs.get(tabId);
        if (tab.pendingUrl || tab.url !== (item?.url ?? draft?.url)) return;
        if (draft) {
          draft.packets.shift();
          if (draft.packets.length) {
            await save(tabId, draft);
            return {...packet, more: true};
          }
          await clear(tabId);
        } else {
          direct.delete(id);
        }
        return packet;
      });
    },
    navigated(tabId: number, url: string) {
      if (!opening.has(tabId) && !direct.size && !recipientFor.size) return Promise.resolve();
      return discard(tabId, url);
    },
    closed: (tabId: number) => discard(tabId),
  };
}

// A debugger owned by DevTools or another agent must keep its emulation and overlay.
// This function runs on demand in an isolated world, without taking the debugger.
export function pickInDocument(): Promise<Record<string, unknown> | undefined> {
  return new Promise(resolve => {
    const world = globalThis as typeof globalThis & {auxEndPick?: () => void};
    if (world.auxEndPick) {
      world.auxEndPick();
      return resolve(undefined);
    }
    const overlay = document.createElement('div');
    overlay.popover = 'manual';
    overlay.style.cssText = 'all:initial;position:fixed;inset:auto;margin:0;pointer-events:none;box-sizing:border-box;outline:2px solid Highlight;background:color-mix(in srgb,Highlight 12%,transparent);border-radius:3px';
    document.documentElement.append(overlay);
    overlay.showPopover();
    const controller = new AbortController();
    const options = {capture: true, signal: controller.signal};
    function finish(result?: Record<string, unknown>) {
      delete world.auxEndPick;
      controller.abort();
      overlay.remove();
      // The native view read must see pixels from after the highlight was removed.
      if (result && !document.hidden) requestAnimationFrame(() => requestAnimationFrame(() => resolve(result)));
      else resolve(result);
    }
    world.auxEndPick = finish;
    function point(event: MouseEvent) {
      return event.composedPath().find((item): item is Element => item instanceof Element);
    }
    window.addEventListener('pointermove', event => {
      if (!event.isTrusted) return;
      const rect = point(event)?.getBoundingClientRect();
      if (rect) Object.assign(overlay.style, {left: rect.x+'px', top: rect.y+'px', width: rect.width+'px', height: rect.height+'px'});
    }, options);
    window.addEventListener('keydown', event => {
      if (event.isTrusted && event.key === 'Escape') {
        event.stopImmediatePropagation();
        event.preventDefault();
        finish();
      }
    }, options);
    window.addEventListener('pagehide', () => finish(), options);
    const consume = (event: MouseEvent) => {
      if (!event.isTrusted || event.button !== 0) return;
      event.stopImmediatePropagation();
      event.preventDefault();
    };
    window.addEventListener('pointerdown', consume, options);
    window.addEventListener('pointerup', consume, options);
    window.addEventListener('click', event => {
      if (!event.isTrusted || event.button !== 0) return;
      consume(event);
      const element = point(event);
      if (!element) return finish();
      const rect = element.getBoundingClientRect().toJSON();
      const selector = [];
      for (let node: Element | null = element; node; node = node.parentElement) {
        if (node.id) {selector.unshift('#' + CSS.escape(node.id)); break;}
        selector.unshift(CSS.escape(node.localName) + ':nth-child(' + (Array.from(node.parentNode!.children).indexOf(node) + 1) + ')');
      }
      const css = getComputedStyle(element);
      const styles = Object.fromEntries(Array.from(css, key => [key, css.getPropertyValue(key)]));
      finish({label: element.localName, selector: selector.join(' > '), text: element.textContent, role: element.getAttribute('role'),
        name: element.getAttribute('aria-label'), styles, rect, viewport: {width: innerWidth, height: innerHeight}, url: location.href});
    }, options);
  });
}

export function viewportFraction(item: Record<string, unknown>) {
  const rect = item.rect as DOMRectReadOnly | undefined;
  const viewport = item.viewport as {width: number; height: number} | undefined;
  if (!rect || !viewport || !viewport.width || !viewport.height) return;
  const left = Math.max(0, rect.x / viewport.width);
  const top = Math.max(0, rect.y / viewport.height);
  const right = Math.min(1, (rect.x + rect.width) / viewport.width);
  const bottom = Math.min(1, (rect.y + rect.height) / viewport.height);
  return left < right && top < bottom ? {left, top, right, bottom} : undefined;
}

export function pickedEvidence(pick: Pick) {
  const {cropPng, owner: _owner, ...record} = pick;
  return {data: {kind: 'element', ...record}, image: cropPng?.split(',')[1]};
}
