// Worker coordinator for Record clip: issues tabCapture stream IDs, activates the lazy
// content input tracker on the target tab, and forwards sanitized click/key events over a port.
import type {Port, Tab} from './chrome.ts';

export const REPRO_PORT = 'aux.repro.stream';
export const REPRO_PENDING_KEY = 'aux.repro.pending';

export type ReproWorkerDeps = {
  activeTab(windowId?: number): Promise<Tab | undefined>;
  getTab(tabId: number): Promise<Tab | undefined>;
  streamId(tabId: number): Promise<string>;
  sendToTab(tabId: number, message: object): Promise<unknown>;
  openSidePanel(tabId: number, windowId?: number): Promise<void>;
  savePending(entry: {tabId: number; title: string; url: string; at: number}): Promise<void>;
  notifyPages(message: object): Promise<void>;
  now(): number;
};

const isCapturableUrl = (url: string | undefined) => Boolean(url && /^https?:|^file:/i.test(url));

export function createReproController(deps: ReproWorkerDeps) {
  const watchers = new Map<number, Set<Port>>();

  function detachPort(port: Port) {
    for (const [tabId, set] of watchers) {
      if (!set.delete(port)) continue;
      if (!set.size) {
        watchers.delete(tabId);
        void deps.sendToTab(tabId, {type: 'aux-repro:stop'}).catch(() => {});
      }
    }
  }

  return {
    /** Called when a user clicks `Record clip` in the page's right-click Capture menu. */
    async startFromMenu(tab: Tab) {
      if (tab.id === undefined) return;
      const entry = {tabId: tab.id, title: tab.title ?? '', url: tab.url ?? '', at: deps.now()};
      await deps.savePending(entry);
      await deps.openSidePanel(tab.id, tab.windowId).catch(() => {});
      await deps.notifyPages({type: 'aux-repro:pending', ...entry}).catch(() => {});
    },

    /** Start capturing a tab (or the active web tab in `windowId`) and return its tabCapture streamId. */
    async startTab(request: {tabId?: number; windowId?: number}) {
      const tab = request.tabId !== undefined
        ? await deps.getTab(request.tabId).catch(() => undefined)
        : await deps.activeTab(request.windowId);
      if (!tab || tab.id === undefined) return {ok: false, error: 'No active browser tab to record.'};
      if (!isCapturableUrl(tab.url)) return {ok: false, error: 'Switch to a web page tab to record a clip.'};
      const streamId = await deps.streamId(tab.id);
      await deps.sendToTab(tab.id, {type: 'aux-repro:start'}).catch(() => {});
      return {ok: true, tabId: tab.id, streamId, title: tab.title ?? '', url: tab.url ?? ''};
    },

    /** Stop the content-script event tracker on `tabId`. */
    async stopTab(tabId: number) {
      watchers.delete(tabId);
      await deps.sendToTab(tabId, {type: 'aux-repro:stop'}).catch(() => {});
      return {ok: true};
    },

    /** Connect an extension page port to receive live click/key/nav events from `tabId`. */
    connect(port: Port) {
      port.onDisconnect.addListener(() => detachPort(port));
      port.onMessage.addListener(raw => {
        const message = (raw ?? {}) as {type?: string; tabId?: unknown};
        if (message.type === 'watch' && typeof message.tabId === 'number') {
          detachPort(port);
          let set = watchers.get(message.tabId);
          if (!set) watchers.set(message.tabId, (set = new Set()));
          set.add(port);
        } else if (message.type === 'unwatch') {
          detachPort(port);
        }
      });
    },

    /** Forward one event from the tab's content script to any extension page recording it. */
    forwardEvent(tabId: number | undefined, event: unknown) {
      if (tabId === undefined) return;
      const set = watchers.get(tabId);
      if (!set?.size) return;
      for (const port of set) {
        try { port.postMessage({type: 'event', tabId, event}); } catch {}
      }
    },

    /** Forward a tab URL navigation observed by chrome.tabs.onUpdated. */
    tabNavigated(tabId: number, url: string, title = '') {
      if (!watchers.has(tabId)) return;
      const parsed = URL.parse(url);
      const pathLabel = parsed ? `${parsed.pathname || '/'}${parsed.hash || ''}` : url;
      this.forwardEvent(tabId, {kind: 'navigate', at: deps.now(), url: pathLabel.slice(0, 200), title: title.slice(0, 80)});
    },

    /** Stop tracking if the recorded tab closes. */
    tabClosed(tabId: number) {
      const set = watchers.get(tabId);
      if (!set) return;
      watchers.delete(tabId);
      for (const port of set) {
        try { port.postMessage({type: 'closed', tabId}); } catch {}
      }
    },
  };
}
