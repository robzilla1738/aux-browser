// The browser's tabs as an extension page reaches them: the debugger's targets name each target's tab.
import type {BrowserTabs} from './agent-tabs.ts';

type Chrome = {
  debugger?: {getTargets(): Promise<{id: string; tabId?: number}[]>};
  tabs: {get(tabId: number): Promise<{id?: number; windowId: number}>; query(filter: object): Promise<{id?: number; windowId: number; url?: string}[]>; update(tabId: number, change: {active: true}): Promise<unknown>; create(tab: {url: string; active: true; windowId?: number}): Promise<{windowId?: number}>; remove(tabId: number): Promise<void>};
  windows: {update(windowId: number, change: {focused: true}): Promise<unknown>};
};

export function browserTabs(chrome: Chrome): BrowserTabs | undefined {
  const targets = chrome.debugger;
  if (!targets) return undefined;
  return {
    async tabOf(targetId) {
      const tabId = (await targets.getTargets()).find(target => target.id === targetId)?.tabId;
      if (tabId === undefined) return undefined;
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      return tab ? {tabId, windowId: tab.windowId} : undefined;
    },
    allTabs: async () => (await chrome.tabs.query({})).flatMap(tab => (tab.id === undefined ? [] : [{id: tab.id, windowId: tab.windowId, ...(tab.url ? {url: tab.url} : {})}])),
    async activate(tabId, windowId) {
      await chrome.tabs.update(tabId, {active: true});
      await chrome.windows.update(windowId, {focused: true});
    },
    async create(windowId, url) {
      const tab = await chrome.tabs.create({url, active: true, ...(windowId !== undefined ? {windowId} : {})});
      if (tab.windowId !== undefined) await chrome.windows.update(tab.windowId, {focused: true});
    },
    remove: tabId => chrome.tabs.remove(tabId),
  };
}
