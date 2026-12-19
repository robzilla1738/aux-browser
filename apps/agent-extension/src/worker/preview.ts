import type {Port, Tab} from './chrome.ts';

export const PREVIEW_PORT = 'aux.tab-preview.stream';
// Each lookup already waits for Chromium's debugger target to appear. Allow a few such windows, then release the lease.
const MAX_MISSING_LOOKUPS = 3;

export type PreviewDeps = {
  tabOfTarget(targetId: string): Promise<Tab | undefined>;
  /** chrome.tabCapture.getMediaStreamId for a tab. */
  streamId(tabId: number): Promise<string>;
};

type Subscriber = {port: Port; targetId?: string; isVisible: boolean; tabId?: number; generation: number; missingLookups: number};

export function createPreview({tabOfTarget, streamId}: PreviewDeps) {
  const subscribers = new Set<Subscriber>();

  async function requestStream(subscriber: Subscriber) {
    const {port, targetId} = subscriber;
    const generation = ++subscriber.generation;
    if (!targetId) return;
    const refuse = (reason: string) => port.postMessage({type: 'fallback', reason});
    if (!subscriber.isVisible) return refuse('not-visible');
    // An open card may be hidden or showing its final frame; only a visible watcher owns capture.
    const owner = () => [...subscribers].find(other => other.targetId === targetId && other.isVisible);
    if (owner() !== subscriber) return refuse('capture-failed');
    try {
      const tab = await tabOfTarget(targetId);
      if (generation !== subscriber.generation || owner() !== subscriber) return;
      subscriber.tabId = tab?.id;
      if (tab?.id === undefined) {
        if (++subscriber.missingLookups < MAX_MISSING_LOOKUPS) return refuse('no-tab');
        subscriber.isVisible = false;
        return refuse('target-unavailable');
      }
      subscriber.missingLookups = 0;
      const id = await streamId(tab.id);
      if (generation === subscriber.generation && owner() === subscriber) port.postMessage({type: 'stream-id', streamId: id, ...(tab.width && tab.height ? {tabViewport: {width: Math.round(tab.width), height: Math.round(tab.height)}} : {})});
    } catch {
      if (generation === subscriber.generation && owner() === subscriber) refuse('capture-failed');
    }
  }

  return {
    /** A port named `aux.tab-preview.stream`. */
    connect(port: Port) {
      const subscriber: Subscriber = {port, isVisible: true, generation: 0, missingLookups: 0};
      subscribers.add(subscriber);
      port.onDisconnect.addListener(() => {
        subscriber.generation++;
        subscribers.delete(subscriber);
      });
      port.onMessage.addListener(message => {
        const {type, targetId, visible} = (message ?? {}) as {type?: string; targetId?: unknown; visible?: unknown};
        // The first message names the target: `{type: "subscribe", targetId}` or the player's `{parentOrigin, targetId, …}`.
        if ((type === 'subscribe' || (type === undefined && subscriber.targetId === undefined)) && typeof targetId === 'string') {
          if (subscriber.targetId === targetId) return;
          subscriber.targetId = targetId;
          subscriber.tabId = undefined;
          subscriber.missingLookups = 0;
          if (typeof visible === 'boolean') subscriber.isVisible = visible;
        } else if (type === 'visibility') {
          const isVisible = visible === true;
          if (subscriber.isVisible === isVisible) return;
          subscriber.isVisible = isVisible;
          subscriber.missingLookups = 0;
        } else if (type !== 'retry' || !subscriber.isVisible) return;
        void requestStream(subscriber);
      });
    },
    /** A stream follows the same tab across navigation. Only removal ends it. */
    tabClosed(tabId: number, targetIds: readonly string[] = []) {
      const targets = targetIds.length ? new Set(targetIds) : undefined;
      for (const subscriber of subscribers) {
        const matches = subscriber.tabId === tabId || (targets !== undefined && subscriber.targetId !== undefined && targets.has(subscriber.targetId));
        if (!matches) continue;
        subscriber.generation++;
        subscriber.tabId = undefined;
        subscriber.isVisible = false;
        subscriber.port.postMessage({type: 'fallback', reason: 'closed'});
      }
    },
    /** A card can hold a still picture without keeping the worker's capture lease. */
    isActive: () => [...subscribers].some(subscriber => subscriber.targetId && subscriber.isVisible),
  };
}
