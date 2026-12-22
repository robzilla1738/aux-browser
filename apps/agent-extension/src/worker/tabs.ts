import type {Slot} from './state.ts';

export type Targets = Record<string, string>;
type Target = {id: string; type: string; tabId?: number};

export type TabsDeps = {
  forTab?(tabId: number): Promise<Pick<TabsDeps, 'query' | 'mutate'>>;
  /** chrome.debugger.getTargets. */
  readTargets(): Promise<Target[]>;
  /** Every tab's last known target, kept across restarts and until the tab's close is handled, so a closed tab's target is
   * still known. Never read in place of the browser for explicit bridge/task lookups. */
  targets: Slot<Targets>;
  accountId(): Promise<number>;
  query(path: string, input: object): Promise<unknown>;
  mutate(path: string, input: object): Promise<unknown>;
  /** Whether the tab is still the active tab of the focused window, and its address. */
  activeTab(): Promise<{id: number; url: string} | undefined>;
  /** Whether a tab is an isolated Ghost pane (never reported to Context Awareness). */
  isGhostTab?(tabId: number): Promise<boolean>;
  now(): number;
  timer(fire: () => void, ms: number): () => void;
  warn(message: string, detail?: unknown): void;
};

export const REFRESH_DELAY_MS = 100;
export const PERSIST_DELAY_MS = 250;
export const NO_CHAT_BACKOFF_MS = 5_000;
export const CONTEXT_SETTINGS_TTL_MS = 60_000;
export const DWELL_MS = 2_000;
/** A just-created tab often has no target on the first read: four more after these waits (12d.2), about 750 ms. */
export const TARGET_RETRY_MS = [50, 100, 200, 400];

/** Tab id to the id of its first page target. */
export const pageTargets = (targets: Target[]): Targets => {
  const map: Targets = {};
  for (const target of targets) if (target.type === 'page' && target.tabId !== undefined && !(target.tabId in map)) map[target.tabId] = target.id;
  return map;
};

type Owner = {sessionId: string; sessionTabId: string};
type Backoff = {until: number; confirmed: boolean};
type ContextCaptureCache = {enabled: boolean; pausedUntil: number | null; at: number};

const isCaptureActive = (cache: ContextCaptureCache, now: number) =>
  cache.enabled && !(cache.pausedUntil !== null && cache.pausedUntil > now);

export function createTabs(deps: TabsDeps) {
  let cancelRefresh: (() => void) | undefined;
  let cancelPersist: (() => void) | undefined;
  let latestActivation = 0;
  let signalSequence = 0;
  let cancelDwell: (() => void) | undefined;
  // Tabs lately found to belong to no chat (or whose check failed). A cache: losing it on a restart costs one question.
  const askAgainAt = new Map<number, Backoff>();
  // In-memory target mirror hydrated lazily from session storage so tab switches avoid repeated getTargets() scans
  // and burst tab closes coalesce into a single session storage write.
  let memTargets: Targets | undefined;
  const memTabsByTarget = new Map<string, number>();
  let hydrating: Promise<Targets> | undefined;
  const pendingDeletes = new Set<number>();
  const closedTabs = new Set<number>();
  const syncReverseIndex = (map: Targets) => {
    memTabsByTarget.clear();
    for (const [id, targetId] of Object.entries(map)) {
      const tabId = Number(id);
      if (Number.isInteger(tabId) && targetId && !closedTabs.has(tabId)) memTabsByTarget.set(targetId, tabId);
    }
  };
  // Cached Context Awareness switch/pause state so ordinary tab switches skip no-op daemon HTTP signals when capture is off.
  let contextCache: ContextCaptureCache | undefined;
  let contextRead: Promise<boolean> | undefined;
  let contextGen = 0;

  const markClosed = (tabId: number) => {
    closedTabs.add(tabId);
    if (closedTabs.size > 4096) {
      for (const id of closedTabs) {
        closedTabs.delete(id);
        if (closedTabs.size <= 2048) break;
      }
    }
  };

  const rememberBackoff = (tabId: number, confirmed: boolean) => {
    const now = deps.now();
    if (askAgainAt.size > 1024) {
      for (const [id, entry] of askAgainAt) if (entry.until <= now) askAgainAt.delete(id);
    }
    askAgainAt.set(tabId, {until: now + NO_CHAT_BACKOFF_MS, confirmed});
  };

  function loadTargets(): Promise<Targets> {
    if (memTargets) return Promise.resolve(memTargets);
    return (hydrating ??= deps.targets.read().then(stored => {
      hydrating = undefined;
      if (!memTargets) {
        const copy: Targets = {...stored};
        for (const id of closedTabs) delete copy[id];
        memTargets = copy;
        syncReverseIndex(copy);
      }
      return memTargets;
    }, failure => {
      hydrating = undefined;
      throw failure;
    }));
  }

  function flushDeletes() {
    cancelPersist = undefined;
    if (!pendingDeletes.size) return;
    const batch = [...pendingDeletes];
    void deps.targets.update(before => {
      let next: Targets | undefined;
      for (const id of batch) {
        if (id in before) {
          next ??= {...before};
          delete next[id];
        }
      }
      return next ?? before;
    }).then(() => {
      for (const id of batch) pendingDeletes.delete(id);
    }, () => undefined);
  }

  function queueDelete(tabId: number) {
    pendingDeletes.add(tabId);
    cancelPersist ??= deps.timer(flushDeletes, PERSIST_DELAY_MS);
  }

  let lastCount = 0;
  type Read = {targets: Target[]; map: Targets};
  // One read of the browser's list at a time. A caller who arrives while one is under way shares the next read, which
  // starts as soon as that one ends, never the read already running: it may have begun before the caller's tab opened or
  // its page process changed. Everyone who arrives meanwhile shares that same next read.
  let running: Promise<Read> | undefined;
  let next: Promise<Read> | undefined;
  async function readOnce(): Promise<Read> {
    const targets = await deps.readTargets();
    lastCount = targets.length;
    const map = pageTargets(targets);
    // Kept, not replaced: a tab's entry goes only when its close is handled (`removed`). Shallow key comparison avoids
    // serializing the entire target map twice with JSON.stringify on every read and folds any pending deletes into the same write.
    cancelPersist?.();
    cancelPersist = undefined;
    const deleteBatch = [...pendingDeletes];
    let updated: Targets;
    try {
      updated = await deps.targets.update(before => {
        let changed: Targets | undefined;
        for (const id of deleteBatch) {
          if (id in before) {
            changed ??= {...before};
            delete changed[id];
          }
        }
        for (const id in map) {
          if (closedTabs.has(Number(id))) continue;
          const targetId = map[id]!;
          if ((changed ?? before)[id] !== targetId) {
            changed ??= {...before};
            changed[id] = targetId;
          }
        }
        return changed ?? before;
      });
      for (const id of deleteBatch) pendingDeletes.delete(id);
    } catch (failure) {
      if (pendingDeletes.size) cancelPersist ??= deps.timer(flushDeletes, PERSIST_DELAY_MS);
      throw failure;
    }
    const fresh: Targets = {...updated};
    for (const id of closedTabs) delete fresh[id];
    memTargets = fresh;
    syncReverseIndex(fresh);
    return {targets, map};
  }
  function start(): Promise<Read> {
    const reading: Promise<Read> = readOnce().finally(() => {
      if (running === reading) running = undefined;
    });
    return (running = reading);
  }
  function read(): Promise<Read> {
    if (!running) return start();
    return (next ??= running.then(
      () => undefined,
      () => undefined,
    ).then(() => {
      next = undefined;
      return start();
    }));
  }
  const wait = (ms: number) => new Promise<void>(resolve => deps.timer(resolve, ms));

  function scheduleRefresh() {
    cancelRefresh?.();
    cancelRefresh = deps.timer(() => {
      cancelRefresh = undefined;
      void read().catch(failure => deps.warn('Debugger targets were not read', failure));
    }, REFRESH_DELAY_MS);
  }

  /** One live read of the browser's target map. Explicit callers may attach or list tabs, so cached non-owner backoffs clear. */
  async function refresh(): Promise<Targets> {
    askAgainAt.clear();
    return (await read()).map;
  }

  /** The tab's target now, from one live read of the browser's list. */
  async function targetOf(tabId: number): Promise<string | undefined> {
    askAgainAt.delete(tabId);
    return (await read()).map[tabId];
  }

  /** The tab's cached target when already known (a tab's page target id is immutable until replaced/removed),
   * falling back to one live read on miss and scheduling one retry only if Chromium has not listed the tab yet. */
  async function knownTarget(tabId: number): Promise<string | undefined> {
    const map = await loadTargets();
    if (map[tabId]) return map[tabId];
    const found = (await read()).map[tabId];
    if (!found) scheduleRefresh();
    return found;
  }

  /** Fast O(1) cached reverse lookup (`targetId -> tabId`), returning undefined on cache miss or closed target. */
  async function knownTabFor(targetId: string): Promise<number | undefined> {
    if (closedTargets.has(targetId)) return undefined;
    await loadTargets();
    const cached = memTabsByTarget.get(targetId);
    if (cached === undefined || closedTabs.has(cached)) return undefined;
    return cached;
  }

  /** Clears the cached mapping for `tabId` after debugger detach (e.g. renderer swap) without marking the tab closed. */
  function debuggerDetached(tabId: number) {
    if (!memTargets) return;
    const prev = memTargets[tabId];
    if (prev !== undefined) {
      delete memTargets[tabId];
      if (memTabsByTarget.get(prev) === tabId) memTabsByTarget.delete(prev);
    }
  }

  const MAX_CLOSED_TARGETS = 500;
  const closedTargets = new Set<string>();
  const noteClosedTarget = (targetId: string) => {
    closedTargets.delete(targetId);
    closedTargets.add(targetId);
    if (closedTargets.size > MAX_CLOSED_TARGETS) {
      const oldest = closedTargets.values().next().value;
      if (oldest !== undefined) closedTargets.delete(oldest);
    }
  };

  /** The target of the first of `tabIds` that has one, read up to five times (today's tabs-to-target). */
  async function targetFor(tabIds: number[]): Promise<{tabId: number; targetId: string}> {
    for (const delay of [0, ...TARGET_RETRY_MS]) {
      if (delay) await wait(delay);
      const map = (await read()).map;
      const tabId = tabIds.find(id => map[id]);
      if (tabId !== undefined) {
        askAgainAt.delete(tabId);
        closedTargets.delete(map[tabId]!);
        return {tabId, targetId: map[tabId]!};
      }
    }
    throw new Error(`No debugger target found for ${tabIds.length} Chrome tab(s) after 5 attempts (${lastCount} debugger targets)`);
  }

  /** The tab of a page target, read up to five times (today's target-to-tab); fails fast for already-closed targets. */
  async function tabFor(targetId: string): Promise<number> {
    if (closedTargets.has(targetId)) {
      const found = (await read()).targets.find(target => target.id === targetId && target.tabId !== undefined && target.type === 'page');
      if (found) {
        closedTargets.delete(targetId);
        askAgainAt.delete(found.tabId!);
        return found.tabId!;
      }
      throw new Error('The tab is closed.');
    }
    for (const delay of [0, ...TARGET_RETRY_MS]) {
      if (delay) await wait(delay);
      const found = (await read()).targets.find(target => target.id === targetId && target.tabId !== undefined && target.type === 'page');
      if (found) {
        closedTargets.delete(targetId);
        askAgainAt.delete(found.tabId!);
        return found.tabId!;
      }
    }
    throw new Error(`No Chrome tab found for target ${targetId} after 5 attempts (${lastCount} debugger targets)`);
  }

  function isContextCaptureOn(): boolean | Promise<boolean> {
    const now = deps.now();
    if (contextCache && now - contextCache.at < CONTEXT_SETTINGS_TTL_MS) {
      return isCaptureActive(contextCache, now);
    }
    if (!contextRead) {
      const gen = contextGen;
      contextRead = (async () => {
        try {
          const setting = await deps.query('settings.get', {accountId: await deps.accountId(), key: 'contextAwareness'});
          // Fail open when a stand-in daemon does not answer `settings.get`; the real daemon always returns an object with `enabled`.
          const enabled = !setting || typeof setting !== 'object' ? true : (setting as {enabled?: unknown}).enabled !== false;
          const rawPaused = setting && typeof setting === 'object' ? (setting as {pausedUntil?: unknown}).pausedUntil : null;
          const pausedUntil = typeof rawPaused === 'number' ? rawPaused : null;
          const cached: ContextCaptureCache = {enabled, pausedUntil, at: deps.now()};
          if (gen === contextGen) contextCache = cached;
          return isCaptureActive(cached, cached.at);
        } catch {
          const cached: ContextCaptureCache = {enabled: false, pausedUntil: null, at: deps.now() - CONTEXT_SETTINGS_TTL_MS + NO_CHAT_BACKOFF_MS};
          if (gen === contextGen) contextCache = cached;
          return false;
        } finally {
          contextRead = undefined;
        }
      })();
    }
    return contextRead;
  }

  async function ownerOf(targetId: string, client: Pick<TabsDeps, 'query'> = deps): Promise<Owner | undefined> {
    const owner = (await client.query('sessions.tabs.resolveByTarget', {accountId: await deps.accountId(), targetId})) as Partial<Owner> | null | undefined;
    return owner?.sessionId && owner.sessionTabId ? {sessionId: owner.sessionId, sessionTabId: owner.sessionTabId} : undefined;
  }

  async function recordActiveTab(tabId: number, target: Promise<string | undefined>, mine: number) {
    if ((askAgainAt.get(tabId)?.until ?? 0) > deps.now()) return;
    try {
      const targetId = await target;
      const client = await deps.forTab?.(tabId) ?? deps;
      const owner = targetId ? await ownerOf(targetId, client) : undefined;
      if (!owner) return void rememberBackoff(tabId, Boolean(targetId));
      // Only the latest activation counts, and only while its tab is still the one in front.
      if (mine !== latestActivation || (await deps.activeTab())?.id !== tabId) return;
      await client.mutate('sessions.update', {accountId: await deps.accountId(), sessionId: owner.sessionId, activeTabTargetId: targetId});
    } catch (failure) {
      rememberBackoff(tabId, false);
      deps.warn('The active tab of a chat was not recorded', failure);
    }
  }

  async function signal(target: Promise<string | undefined>, url: string, dwelled: boolean) {
    const targetId = await target;
    if (!targetId) return;
    await deps.mutate('contextAwareness.reportTabSignal', {accountId: await deps.accountId(), targetId, url, kind: 'activation', dwelled, observedAt: deps.now(), sequence: ++signalSequence});
  }

  return {
    targetOf,
    knownTarget,
    knownTabFor,
    debuggerDetached,
    targetFor,
    tabFor,
    refresh,
    scheduleRefresh,
    /** Settings changed Context Awareness on/off/pause/resume: re-read on next activation. */
    invalidateContextAwareness() {
      contextGen++;
      contextCache = undefined;
      contextRead = undefined;
    },
    /** Profile or account changed: drop cached Context Awareness state and per-tab non-owner backoffs. */
    profileChanged() {
      contextGen++;
      contextCache = undefined;
      contextRead = undefined;
      askAgainAt.clear();
    },
    /** A tab became active in the focused window, or finished loading there. */
    async activated(tabId: number, url: string) {
      cancelDwell?.();
      cancelDwell = undefined;
      const mine = ++latestActivation;
      const needsOwner = (askAgainAt.get(tabId)?.until ?? 0) <= deps.now();
      // Skip the all-tabs pane lookup on a known off/paused setting. On a cold
      // read, keep both requests in parallel so enabled capture never waits twice.
      const capture = isContextCaptureOn();
      const pane = capture === false ? false : deps.isGhostTab?.(tabId).catch(() => false);
      const allowCapture = await capture && !(await pane);
      if (mine !== latestActivation || (!needsOwner && !allowCapture)) return;
      // One cached (or lazy single-read) target lookup serves the whole activation: both reports and the chat's active tab.
      const target = knownTarget(tabId);
      target.catch(() => {});
      const work: Promise<unknown>[] = [];
      if (allowCapture) {
        const report = (dwelled: boolean) => signal(target, url, dwelled).catch(failure => deps.warn('A tab signal was not reported', failure));
        // Reported at once, and again after two seconds if the person is still there and capture is still on.
        cancelDwell = deps.timer(async () => {
          if (mine !== latestActivation || !(await isContextCaptureOn())) return;
          if (mine === latestActivation && (await deps.activeTab().catch(() => undefined))?.id === tabId) await report(true);
        }, DWELL_MS);
        work.push(report(false));
      }
      if (needsOwner) work.push(recordActiveTab(tabId, target, mine));
      await Promise.all(work);
    },
    /** The window lost focus: the person is no longer dwelling on the tab. */
    blurred() {
      latestActivation++;
      cancelDwell?.();
      cancelDwell = undefined;
    },
    /** A tab's WebContents was swapped (prerender/discard): drop cached target ids for both ids. */
    replaced(addedTabId: number, removedTabId: number) {
      askAgainAt.delete(addedTabId);
      askAgainAt.delete(removedTabId);
      markClosed(removedTabId);
      if (memTargets) {
        if (removedTabId in memTargets) {
          const prev = memTargets[removedTabId];
          delete memTargets[removedTabId];
          if (prev !== undefined && memTabsByTarget.get(prev) === removedTabId) memTabsByTarget.delete(prev);
          queueDelete(removedTabId);
        }
        if (addedTabId in memTargets) {
          const prev = memTargets[addedTabId];
          delete memTargets[addedTabId];
          if (prev !== undefined && memTabsByTarget.get(prev) === addedTabId) memTabsByTarget.delete(prev);
          queueDelete(addedTabId);
        }
      } else {
        queueDelete(removedTabId);
        queueDelete(addedTabId);
      }
    },
    /** A tab closed: its chat tab record goes. `knownTargets` ensures task/attached tabs are always removed even if target cache missed or non-owner backoff was warm. */
    async removed(tabId: number, knownTargets: readonly string[] = []) {
      markClosed(tabId);
      const backoff = askAgainAt.get(tabId);
      askAgainAt.delete(tabId);
      const hasKnown = knownTargets.some(id => typeof id === 'string' && id.length > 0);
      const skipResolve = !hasKnown && backoff?.confirmed === true && backoff.until > deps.now();
      const map = await loadTargets();
      const cached = map[tabId];
      if (cached !== undefined) {
        delete map[tabId];
        if (memTabsByTarget.get(cached) === tabId) memTabsByTarget.delete(cached);
        // Coalesced without waiting: while the browser quits its session storage may not answer before the worker stops,
        // and burst closes collapse into a single session storage write.
        queueDelete(tabId);
      }
      const targetIds = new Set<string>();
      if (cached) targetIds.add(cached);
      for (const id of knownTargets) if (typeof id === 'string' && id) targetIds.add(id);
      for (const targetId of targetIds) noteClosedTarget(targetId);
      if (!targetIds.size || skipResolve) return;
      for (const targetId of targetIds) {
        try {
          const owner = await ownerOf(targetId);
          if (owner) await deps.mutate('sessions.tabs.remove', {accountId: await deps.accountId(), ...owner});
        } catch (failure) {
          deps.warn("A closed tab's chat record was not removed", failure);
        }
      }
    },
  };
}

/** Whether a zoom change should show the indicator: at least 0.01, on a web page (docs section 14). */
export function showsZoom(change: {oldZoomFactor: number; newZoomFactor: number}, tab: {active?: boolean; url?: string}, extensionOrigin: string): boolean {
  if (Math.abs(change.newZoomFactor - change.oldZoomFactor) < 0.01 || !tab.active || !tab.url) return false;
  return !tab.url.startsWith(extensionOrigin) && !/^(?:chrome|about|chrome-extension):/.test(tab.url);
}
