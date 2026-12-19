
import {DaemonError} from '../platform/daemon.ts';

/**
 * Why there are no folders, as a code: the browser words each one in its own language (aux_tabs_actions.cc).
 * `unavailable` is anything else, a daemon failure or a missing scope token included.
 */
export const FAILURES = ['busy', 'tooFew', 'noChanges', 'changed', 'noProvider', 'unavailable'] as const;
export type Failure = (typeof FAILURES)[number];
export class TidyFailure extends Error {
  readonly code: Failure;
  constructor(code: Failure, options?: ErrorOptions) {
    super(code, options);
    this.code = code;
  }
}
/** The daemon's code for an account that can use no model of its own (models.productivityPlan). */
export const NO_PROVIDER = 'AUX_NO_OWN_PROVIDER';
export const LIMITS = {tabs: 128, titleChars: 512, promptChars: 300, groups: 32, groupTitleChars: 64, watchMs: 1_000};

export type Snapshot = {
  success: true;
  accountId: number;
  ownerGeneration: string;
  revision: string;
  windowId: number;
  spaceId: string;
  tabs: {id: string; title: string; parentId?: string; spaceId: string; url: string; pinned?: boolean; protected?: boolean}[];
  folders?: unknown[];
  scopeToken: string;
  scope: 'current-space' | 'selected-tabs';
};
export type Plan = {groups: {title: string; tabIds: string[]}[]};
export type Folder = {title: string; tabIds: string[]};

/** The tabs the plan may move: loose in the snapshot's Space (not pinned, in no folder, not protected), at a web address; ids unique; at most 128. */
export function eligibleTabs(snapshot: Snapshot): {id: string; title: string; origin: string}[] {
  const seen = new Set<string>();
  const tabs = [];
  for (const tab of snapshot.tabs) {
    const url = URL.parse(tab.url);
    if (tab.pinned || tab.protected || tab.parentId || tab.spaceId !== snapshot.spaceId || !url || !/^https?:$/.test(url.protocol) || seen.has(tab.id)) continue;
    seen.add(tab.id);
    tabs.push({id: tab.id, title: tab.title.slice(0, LIMITS.titleChars), origin: url.origin});
    if (tabs.length === LIMITS.tabs) break;
  }
  return tabs;
}

/**
 * What must stay the same while the model thinks: the window, its Space, the profile and the scope. Not the
 * revision: page titles, loads and activity advance it every few seconds, and the browser applies the
 * folders to the tabs as they are when the plan arrives.
 */
export const scopeKey = (snapshot: Pick<Snapshot, 'ownerGeneration' | 'spaceId' | 'windowId' | 'accountId' | 'scopeToken' | 'scope'>) =>
  JSON.stringify([snapshot.ownerGeneration, snapshot.spaceId, snapshot.windowId, snapshot.accountId, snapshot.scopeToken, snapshot.scope]);

/** One folder per named group with the offered tabs it holds, each tab once, in the plan's order. Throws when nothing would move. */
export function planFolders(snapshot: Snapshot, plan: Plan): Folder[] {
  const eligible = new Set(eligibleTabs(snapshot).map(tab => tab.id));
  const moved = new Set<string>();
  const folders: Folder[] = [];
  for (const group of plan.groups.slice(0, LIMITS.groups)) {
    const title = String(group.title ?? '').trim().slice(0, LIMITS.groupTitleChars).trim();
    // The daemon has checked the plan; the worker still moves only tabs it offered, each once.
    const tabIds = (Array.isArray(group.tabIds) ? group.tabIds : []).filter(id => eligible.has(id) && !moved.has(id));
    if (!title || !tabIds.length) continue;
    tabIds.forEach(id => moved.add(id));
    folders.push({title, tabIds});
  }
  if (!folders.length) throw new TidyFailure('noChanges');
  return folders;
}

export type TidyDeps = {
  snapshot(scopeToken: string): Promise<Snapshot | {success: false; error?: string}>;
  plan(input: {accountId: number; requestId: string; profileId: string; tabs: {id: string; title: string; origin: string}[]; customPrompt?: string}): Promise<Plan>;
  cancel(input: {accountId: number; requestId: string; profileId: string}): Promise<unknown>;
  profileId(): Promise<string>;
  customPrompt(): Promise<string | undefined>;
  uuid(): string;
  timer(fire: () => void, ms: number): () => void;
  warn(message: string, detail?: unknown): void;
};

export function createTidy(deps: TidyDeps) {
  let isRunning = false;

  async function run(scopeToken: string) {
    const snapshot = await deps.snapshot(scopeToken);
    // The browser refuses a scope that ended (its window, Space or profile changed).
    if (!snapshot.success) throw new TidyFailure('changed');
    const tabs = eligibleTabs(snapshot);
    if (tabs.length < 2) throw new TidyFailure('tooFew');
    const profileId = await deps.profileId();
    const requestId = deps.uuid();
    const ids = {accountId: snapshot.accountId, requestId, profileId};
    // At most 300 characters, trimmed (Settings refuses a longer one; the worker cuts rather than fails).
    const customPrompt = (await deps.customPrompt())?.trim().slice(0, LIMITS.promptChars).trim();
    const key = scopeKey(snapshot);
    // While the model thinks, the scope is checked every second; a scope that ended (its window closed or
    // moved to another Space) cancels the plan.
    let hasChanged = false;
    let isWatching = true;
    let stopWatching = () => {};
    const watch = () =>
      (stopWatching = deps.timer(() => {
        void deps.snapshot(scopeToken).then(
          now => {
            if (!isWatching) return;
            if (now.success && scopeKey(now) === key) return watch();
            hasChanged = true;
            void deps.cancel(ids).catch(() => {});
          },
          () => { if (isWatching) watch(); },
        );
      }, LIMITS.watchMs));
    watch();
    let plan: Plan;
    try {
      plan = await deps.plan({...ids, tabs, ...(customPrompt ? {customPrompt} : {})});
    } catch (failure) {
      if (hasChanged) throw new TidyFailure('changed', {cause: failure});
      if (failure instanceof DaemonError && failure.appCode === NO_PROVIDER) throw new TidyFailure('noProvider', {cause: failure});
      throw failure;
    } finally {
      isWatching = false;
      stopWatching();
    }
    if (hasChanged) throw new TidyFailure('changed');
    return {success: true as const, folders: planFolders(snapshot, plan)};
  }

  return {
    /** The external message `{type: "aux.verticalTabsTidy", scopeToken}`; the reply carries the folders to make, or why not as a code. */
    async request(scopeToken: unknown): Promise<{success: true; folders: Folder[]} | {success: false; code: Failure}> {
      if (typeof scopeToken !== 'string' || !scopeToken) return {success: false, code: 'unavailable'};
      if (isRunning) return {success: false, code: 'busy'};
      isRunning = true;
      try {
        return await run(scopeToken);
      } catch (failure) {
        if (failure instanceof TidyFailure) return {success: false, code: failure.code};
        deps.warn('Tidy had no plan', failure instanceof Error ? failure.message : String(failure));
        return {success: false, code: 'unavailable'};
      } finally {
        isRunning = false;
      }
    },
  };
}
