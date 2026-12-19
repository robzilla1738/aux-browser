import {tabIconOf} from '../../platform/favicon.ts';
import {t} from '../../strings/t.ts';
import type {Tone} from '../live-view/capture-tones.ts';

/** A tab the chat holds, as `sessions.tabs.list` gives it (its page snapshot left out). */
export type ChatTab = {id: string; sessionId: string; ownership?: 'owned' | 'borrowed'; source?: string; targetId?: string; url?: string; data?: {title?: unknown; faviconUrl?: unknown}; createdAt?: number | string; updatedAt?: number | string};

/** The player page Aux builds (`build/worker/build.mjs`), under Aux's own name. */
export const PLAYER_PAGE = 'aux-tab-preview-player.html';
export const POLL_MS = 2_000;
/** Where the tab view's place and minimized state are kept, for every chat. */
export const TAB_VIEW_KEY = 'aux.agent.tabView.v1';
/** `browser:*` events that change what the list shows; a snapshot alone does not. */
export const BROWSER_EVENTS = ['browser:navigation', 'browser:popup'];

const time = (value: string | number | undefined): number => (typeof value === 'number' ? value : value ? Date.parse(value) || 0 : 0);
const isShown = (url: string | undefined): url is string => !!url && url !== 'about:blank' && url !== ':';

/** The tabs the agent opened, newest first. The daemon lists insertions oldest first, including timestamp ties. */
export const shownTabs = (tabs: readonly ChatTab[]): ChatTab[] => tabs.filter(tab => tab.ownership === 'owned' && tab.targetId && isShown(tab.url)).reverse().sort((a, b) => time(b.createdAt) - time(a.createdAt));

const hostOf = (url: string | undefined): string => (url && URL.canParse(url) ? new URL(url).host : '');

export function tabTitle(tab: ChatTab): string {
  const own = typeof tab.data?.title === 'string' ? tab.data.title.trim() : '';
  return own || tab.url || t('Loading tab');
}

/** The tab view's title (3.4a): the tab's own, else its host, else its address. */
export const cardTitle = (tab: ChatTab): string => (typeof tab.data?.title === 'string' && tab.data.title.trim()) || hostOf(tab.url) || tab.url || '';
export const cardHost = (tab: ChatTab): string => hostOf(tab.url);

/** A tab's favicon: the browser's own for its address, never the site's address (platform/favicon.ts). */
export const faviconSource = (tab: ChatTab, base?: string): string | undefined => tabIconOf({url: tab.url, faviconUrl: typeof tab.data?.faviconUrl === 'string' ? tab.data.faviconUrl : undefined}, 32, base);

/** The newest tab this chat's agent opened, for the tab view (3.4a), and how many others it has. */
export function newestTab(tabs: readonly ChatTab[], chatId: string): {tab: ChatTab; more: number} | undefined {
  const mine = shownTabs(tabs.filter(tab => tab.sessionId === chatId));
  const tab = mine[0];
  return tab ? {tab, more: mine.length - 1} : undefined;
}

/** The player page's address for a target (4.3a), at the extension's own address. */
export function playerAddress(getURL: (path: string) => string, given: {parentOrigin: string; targetId: string; title: string; wantsTone: boolean; fitViewport?: boolean}): string {
  const query = new URLSearchParams({parentOrigin: given.parentOrigin, targetId: given.targetId, title: given.title});
  if (given.wantsTone) query.set('analyzeTopTone', '1');
  if (given.fitViewport) query.set('fit', 'viewport');
  return `${getURL(`/${PLAYER_PAGE}`)}?${query}`;
}

/** The share of a preview's box that must be on screen for it to stream. */
export const LIVE_SHARE = 0.1;
/** Live only with a tenth of the box on screen: a visible sliver is not enough (4.3a). */
export const isOnScreenOf = (entries: readonly {intersectionRatio: number}[]): boolean => entries.some(entry => entry.intersectionRatio >= LIVE_SHARE);

/** What the player says: whether it has painted, its frame size and the tones at its edges. */
export function renderState(data: unknown): {visible: boolean; topTone: Tone | null; bottomTone?: Tone; frame?: {width: number; height: number}} | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const {type, visible, topTone, bottomTone, frame} = data as Record<string, unknown>;
  if (type !== 'aux.tab-preview.render-state') return undefined;
  const {width, height} = (frame ?? {}) as Record<string, unknown>;
  const size = typeof width === 'number' && Number.isFinite(width) && width > 0 && typeof height === 'number' && Number.isFinite(height) && height > 0 ? {width, height} : undefined;
  return {visible: visible === true, topTone: topTone === 'light' || topTone === 'dark' ? topTone : null, ...(bottomTone === 'light' || bottomTone === 'dark' ? {bottomTone} : {}), ...(size ? {frame: size} : {})};
}
export const isReady = (data: unknown): boolean => !!data && typeof data === 'object' && (data as {type?: unknown}).type === 'aux.tab-preview.ready';
export const closedTargetOf = (data: unknown): string | undefined => {
  if (!data || typeof data !== 'object' || (data as {type?: unknown}).type !== 'aux.tab-preview.closed') return undefined;
  const targetId = (data as {targetId?: unknown}).targetId;
  return typeof targetId === 'string' && targetId ? targetId : undefined;
};
export const visibility = (live: boolean) => ({type: 'aux.tab-preview.visibility', live});

/** The browser's tabs, as the page reaches them (absent where the page has no tabs API). */
export type BrowserTabs = {
  /** The tab showing a target, from the debugger's target list. */
  tabOf(targetId: string): Promise<{tabId: number; windowId: number} | undefined>;
  /** Every window's tabs. */
  allTabs(): Promise<{id: number; windowId: number; url?: string}[]>;
  activate(tabId: number, windowId: number): Promise<void>;
  create(windowId: number | undefined, url: string): Promise<void>;
  remove(tabId: number): Promise<void>;
};
export type TabActions = {tabs?: BrowserTabs; bridge?(method: string, input: object): Promise<unknown>; open(url: string): void};

const withoutHash = (url: string) => url.split('#')[0];

export async function openTab(actions: TabActions, tab: ChatTab, windowId: number | undefined): Promise<void> {
  const url = tab.url ?? '';
  if (actions.tabs) {
    try {
      const own = tab.targetId ? await actions.tabs.tabOf(tab.targetId) : undefined;
      if (own) return await actions.tabs.activate(own.tabId, own.windowId);
      const same = (await actions.tabs.allTabs()).filter(each => each.url && withoutHash(each.url) === withoutHash(url));
      const found = same.find(each => each.windowId === windowId) ?? same[0];
      if (found) return await actions.tabs.activate(found.id, found.windowId);
      return await actions.tabs.create(windowId, url);
    } catch {
      // On to the bridge.
    }
  }
  try {
    if (!actions.bridge) throw new Error('no bridge');
    await actions.bridge('Aux.controlTab', {action: 'open', targetId: tab.targetId, url});
  } catch {
    actions.open(url);
  }
}

/** Closing a tab (4.3a): a borrowed one only leaves the chat's list; an owned one is closed by the tabs API, else the bridge. */
export async function closeTab(actions: TabActions & {removeFromList(tab: ChatTab): Promise<unknown>}, tab: ChatTab): Promise<void> {
  if (tab.ownership === 'borrowed') return void (await actions.removeFromList(tab));
  const own = actions.tabs && tab.targetId ? await actions.tabs.tabOf(tab.targetId).catch(() => undefined) : undefined;
  if (own) return actions.tabs!.remove(own.tabId);
  await actions.bridge?.('Aux.controlTab', {action: 'close', targetId: tab.targetId, url: tab.url});
}

/** Pressing the tab view's picture (3.4a): that tab forward; a tab that has gone does nothing. */
export async function bringForward(tabs: BrowserTabs | undefined, tab: ChatTab): Promise<void> {
  const own = tabs && tab.targetId ? await tabs.tabOf(tab.targetId).catch(() => undefined) : undefined;
  if (own) await tabs!.activate(own.tabId, own.windowId);
}
