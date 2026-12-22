// Background worker coordinator for On-Device Neural Web Filter ("Semantic Adblock").
// - Syncs cached rule summary (including normalized labels, engine availability, and add errors)
//   & per-tab muted counts with Chromium's Site Panel (`setNeuralFilterState`)
// - Handles Site Panel requests (`onNeuralFilterRequested`: add, remove, toggle, open-settings)
// - Sends ZERO messages to pages when no enabled rules exist (zero idle-page overhead)
// - Respects site-level adblock pauses (`auxAdblock.getPausedSites`) and marks Ghost tabs `ephemeral: true`
import type {NeuralFilterStrings} from '../content/neural-filter.ts';

export interface NeuralRuleSummary {
  id: string;
  text: string;
  label?: string;
  scope: 'space' | 'global';
  spaceId?: string;
  enabled: boolean;
}

export interface NeuralFilterDaemonState {
  enabled: boolean;
  sensitivity: 'relaxed' | 'balanced' | 'strict';
  rules: NeuralRuleSummary[];
  engineAvailable?: boolean;
}

export interface NeuralFilterRequest {
  kind: 'add' | 'remove' | 'toggle' | 'open-settings';
  tabId?: number;
  spaceId?: string;
  ruleId?: string;
  text?: string;
  scope?: 'space' | 'global';
  enabled?: boolean;
}

export interface NativeNeuralFilterState {
  enabled: boolean;
  engineAvailable?: boolean;
  addError?: boolean;
  rules: Array<{id: string; text: string; label?: string; scope: 'space' | 'global'; spaceId?: string; enabled: boolean}>;
  tabId?: number;
  mutedCount?: number;
}

export interface NeuralFilterDeps {
  accountId(): Promise<number>;
  query(path: string, input: object): Promise<unknown>;
  mutate(path: string, input: object): Promise<unknown>;
  sendToTab(tabId: number, message: object): Promise<unknown>;
  tabs(): Promise<Array<{id?: number; url?: string; incognito?: boolean}>>;
  tabUrl(tabId: number): Promise<string | undefined>;
  spaceIdForTab(tabId?: number): Promise<string | undefined>;
  isGhostTab(tabId: number): Promise<boolean>;
  pausedSites(): Promise<string[]>;
  syncNativeState(state: NativeNeuralFilterState): Promise<void>;
  openSettings(): Promise<void>;
  strings(): NeuralFilterStrings;
  warn(message: string, detail?: unknown): void;
}

const isHttpUrl = (url: string | undefined): url is string =>
  typeof url === 'string' && /^https?:\/\//i.test(url);

const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
};

export function createNeuralFilterWorker(deps: NeuralFilterDeps) {
  let cachedState: NeuralFilterDaemonState | null = null;
  let pendingState: Promise<NeuralFilterDaemonState | null> | undefined;
  let version = 1;
  const activeTabs = new Set<number>();
  const tabCounts = new Map<number, number>();
  const tabSpaces = new Map<number, string>();
  const tabSyncKey = new Map<number, string>();

  const toNativeRules = (rules: readonly NeuralRuleSummary[]) =>
    rules.map(rule => ({
      id: rule.id,
      text: rule.text,
      ...(rule.label ? {label: rule.label} : {}),
      scope: rule.scope,
      ...(rule.spaceId ? {spaceId: rule.spaceId} : {}),
      enabled: rule.enabled,
    }));

  const hasEnabledRuleFor = (state: NeuralFilterDaemonState | null, spaceId: string | undefined): boolean => {
    if (!state?.enabled) return false;
    return state.rules.some(rule => rule.enabled && (rule.scope === 'global' || (spaceId && rule.spaceId === spaceId)));
  };

  async function resolveSpaceId(tabId: number | undefined, preferLive: boolean): Promise<string | undefined> {
    if (!preferLive && tabId !== undefined && tabSpaces.has(tabId)) {
      return tabSpaces.get(tabId);
    }
    const live = await deps.spaceIdForTab(tabId).catch(() => undefined);
    if (live && tabId !== undefined) tabSpaces.set(tabId, live);
    return live ?? (tabId !== undefined ? tabSpaces.get(tabId) : undefined);
  }

  async function syncNative(
    state: NeuralFilterDaemonState,
    extra: {tabId?: number; mutedCount?: number; addError?: boolean} = {},
  ) {
    await deps.syncNativeState({
      enabled: state.enabled,
      engineAvailable: state.engineAvailable !== false,
      rules: toNativeRules(state.rules),
      ...(extra.tabId !== undefined ? {tabId: extra.tabId} : {}),
      ...(extra.mutedCount !== undefined ? {mutedCount: extra.mutedCount} : {}),
      ...(extra.addError ? {addError: true} : {}),
    }).catch(() => undefined);
  }

  async function fetchState(generation: number): Promise<NeuralFilterDaemonState | null> {
    const raw = await deps.query('neuralFilter.getState', {accountId: await deps.accountId()}) as Partial<NeuralFilterDaemonState> | null;
    if (generation !== version) return pendingState ?? cachedState;
    if (!raw || typeof raw !== 'object') return cachedState;
    cachedState = {
      enabled: raw.enabled !== false,
      sensitivity: raw.sensitivity === 'strict' || raw.sensitivity === 'relaxed' ? raw.sensitivity : 'balanced',
      rules: Array.isArray(raw.rules) ? raw.rules : [],
      engineAvailable: raw.engineAvailable !== false,
    };
    await syncNative(cachedState);
    return cachedState;
  }

  // Startup and restored tabs can request the same rules before any response
  // arrives. An edit always starts a new read, even if its predecessor is slow.
  function readState() {
    const generation = version;
    return pendingState ??= fetchState(generation).finally(() => {
      if (generation === version) pendingState = undefined;
    });
  }

  const refreshState = () => readState().catch(() => cachedState);
  const hasRules = (state: NeuralFilterDaemonState | null) => state?.enabled && state.rules.some(rule => rule.enabled);

  async function pushToTab(
    tabId: number,
    url: string | undefined,
    state: NeuralFilterDaemonState | null,
    paused: ReadonlySet<string>,
    {preferLiveSpace = false, force = false}: {preferLiveSpace?: boolean; force?: boolean} = {},
  ) {
    if (!isHttpUrl(url)) return;
    const host = hostOf(url);
    const spaceId = await resolveSpaceId(tabId, preferLiveSpace);
    const shouldFilter = hasEnabledRuleFor(state, spaceId) && !paused.has(host);
    if (!shouldFilter) {
      if (activeTabs.has(tabId)) {
        activeTabs.delete(tabId);
        tabCounts.delete(tabId);
        tabSyncKey.delete(tabId);
        await deps.sendToTab(tabId, {type: 'neural-filter:disable'}).catch(() => undefined);
        if (state) await syncNative(state, {tabId, mutedCount: 0});
      }
      return;
    }
    const key = `${version}:${spaceId ?? ''}:${host}`;
    if (!force && activeTabs.has(tabId) && tabSyncKey.get(tabId) === key) return;
    activeTabs.add(tabId);
    tabSyncKey.set(tabId, key);
    await deps.sendToTab(tabId, {type: 'neural-filter:sync', version, strings: deps.strings()}).catch(() => undefined);
  }

  const pausedSet = async () =>
    new Set((await deps.pausedSites().catch(() => [])).map(h => h.toLowerCase().replace(/^www\./, '')));

  async function syncOpenTabs(state: NeuralFilterDaemonState | null, force: boolean) {
    if (!hasRules(state) && !activeTabs.size) return;
    const [paused, open] = await Promise.all([pausedSet(), deps.tabs().catch(() => [])]);
    await Promise.all(
      open.flatMap(tab => (
        typeof tab.id === 'number' && tab.incognito !== true
          ? [pushToTab(tab.id, tab.url, state, paused, {force})]
          : []
      )),
    );
  }

  async function broadcastAll() {
    const generation = ++version;
    pendingState = undefined;
    const state = await refreshState();
    if (generation === version) await syncOpenTabs(state, true);
  }

  return {
    /** Called on tab load complete or SPA URL update: zero IPC when no rules apply. */
    async consider(tabId: number, url: string | undefined, {force = false}: {force?: boolean} = {}) {
      if (!isHttpUrl(url)) return;
      const state = cachedState ?? await refreshState();
      if (!hasRules(state)) {
        if (activeTabs.has(tabId)) {
          await pushToTab(tabId, url, state, new Set(), {preferLiveSpace: true});
        }
        return;
      }
      await pushToTab(tabId, url, state, await pausedSet(), {preferLiveSpace: true, force});
    },

    /** Called when a tab becomes active (including switching Spaces): reconciles Space-scoped rules with zero idle IPC. */
    async onTabActivated(tabId: number) {
      if (!hasRules(cachedState)) return;
      const url = await deps.tabUrl(tabId);
      if (!isHttpUrl(url)) return;
      const paused = await pausedSet();
      await pushToTab(tabId, url, cachedState, paused, {preferLiveSpace: true});
    },

    /** Called by the content script to score a visible batch strictly locally via daemon → memory-helper. */
    async score(tabId: number, host: string, items: Array<{id: string; text: string}>) {
      const [accountId, spaceId, ghost] = await Promise.all([
        deps.accountId(),
        resolveSpaceId(tabId, false),
        deps.isGhostTab(tabId).catch(() => false),
      ]);
      return deps.mutate('neuralFilter.scoreBatch', {
        accountId,
        ...(spaceId ? {spaceId} : {}),
        ...(host ? {host} : {}),
        ...(ghost ? {ephemeral: true} : {}),
        items,
      });
    },

    /** Called when the content script reports a new muted pill count for the tab. */
    async reportCount(tabId: number, mutedCount: number) {
      const clean = Math.max(0, Math.floor(mutedCount));
      tabCounts.set(tabId, clean);
      const state = cachedState ?? await refreshState();
      if (!state) return;
      await syncNative(state, {tabId, mutedCount: clean});
    },

    /** Handles native Site Panel actions (`onNeuralFilterRequested`). */
    async handleNativeRequest(raw: unknown) {
      const req = (raw ?? {}) as Partial<NeuralFilterRequest>;
      if (req.kind === 'open-settings') {
        await deps.openSettings();
        return;
      }
      if (typeof req.tabId === 'number' && typeof req.spaceId === 'string' && req.spaceId) {
        tabSpaces.set(req.tabId, req.spaceId);
      }
      const accountId = await deps.accountId();
      if (req.kind === 'add' && typeof req.text === 'string' && req.text.trim()) {
        const scope = req.scope === 'space' ? 'space' : 'global';
        const spaceId = scope === 'space'
          ? (req.spaceId || await resolveSpaceId(req.tabId, true))
          : undefined;
        try {
          await deps.mutate('neuralFilter.addRule', {
            accountId,
            text: req.text.trim(),
            scope: spaceId ? 'space' : 'global',
            ...(spaceId ? {spaceId} : {}),
          });
          await broadcastAll();
        } catch (error) {
          deps.warn('Could not add neural filter rule', error);
          const state = cachedState ?? {enabled: true, sensitivity: 'balanced', rules: [], engineAvailable: true};
          await syncNative(state, {addError: true});
        }
        return;
      }
      if (req.kind === 'remove' && typeof req.ruleId === 'string' && req.ruleId) {
        await deps.mutate('neuralFilter.removeRule', {accountId, id: req.ruleId});
        await broadcastAll();
        return;
      }
      if (req.kind === 'toggle') {
        if (typeof req.ruleId === 'string' && req.ruleId) {
          const current = (cachedState ?? await refreshState())?.rules.find(rule => rule.id === req.ruleId);
          const enabled = typeof req.enabled === 'boolean' ? req.enabled : !(current?.enabled ?? true);
          await deps.mutate('neuralFilter.updateRule', {accountId, id: req.ruleId, enabled});
        } else if (typeof req.enabled === 'boolean') {
          await deps.mutate('neuralFilter.setEnabled', {accountId, enabled: req.enabled});
        }
        await broadcastAll();
      }
    },

    /** Called after Settings edits any rule or toggles filtering. */
    syncFromSettings: broadcastAll,

    /** Called once per browser session on worker startup to warm Site Panel's cached rules and sync open tabs only if enabled rules exist. */
    async warm(): Promise<boolean> {
      try {
        const state = await readState();
        if (hasRules(state)) await syncOpenTabs(state, false);
        return true;
      } catch {
        return false;
      }
    },

    tabClosed(tabId: number) {
      activeTabs.delete(tabId);
      tabCounts.delete(tabId);
      tabSpaces.delete(tabId);
      tabSyncKey.delete(tabId);
    },

    mutedCountOf(tabId: number): number {
      return tabCounts.get(tabId) ?? 0;
    },
  };
}
