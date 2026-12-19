import type {TaskTabs} from '../platform/panel-state.ts';
export {TASK_TABS_KEY, type TaskTabs} from '../platform/panel-state.ts';
import type {CommandContext, Route} from './bridge.ts';
import type {Command} from './commands.ts';
import type {Slot} from './state.ts';
import {ReferenceLost} from './relay.ts';

export const DEBUGGER_METHODS = ['Aux.debuggerAttach', 'Aux.debuggerDispatch', 'Aux.debuggerDetach', 'Aux.debuggerCloseTask'];
export const TASK_METHODS = ['Aux.waitBoundDownload', 'Aux.resolveBindingWindow', 'Aux.listTabs', 'Aux.ownsTarget', 'Aux.openProfileUrl', 'Aux.createAgentTab', 'Aux.controlTab', 'Aux.liveTab', 'Aux.ensureTabInAiTabsGroup', 'Aux.validateTabReferences', 'Aux.showNotification', 'Aux.playNotificationSound', 'Aux.searchHistory', 'Aux.clearAiTabsGroup', 'Aux.readPick', 'Aux.uiLanguage', 'Aux.fetchCookies', 'Aux.deskNote'];
const NO_WINDOW_NEEDED = new Set(['Aux.resolveBindingWindow', 'Aux.listTabs', 'Aux.showNotification', 'Aux.playNotificationSound', 'Aux.searchHistory', 'Aux.clearAiTabsGroup', 'Aux.readPick', 'Aux.uiLanguage', 'Aux.fetchCookies', 'Aux.deskNote', 'Aux.debuggerDispatch', 'Aux.debuggerDetach', 'Aux.debuggerCloseTask']);
const OWN_TABS_ONLY = new Set(['Aux.controlTab', 'Aux.ensureTabInAiTabsGroup']);
const OPENS_A_TAB = new Set(['Aux.openProfileUrl', 'Aux.createAgentTab']);
export const LIMIT = 256;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const ERRORS = {
  unavailable: 'This browser action is unavailable.',
  changed: 'The original browser task profile or window changed.',
  window: 'Choose the task browser window first.',
  tab: 'The target is outside its original task window or is not owned by this task.',
  owner: 'The exact browser task owner is required.',
  closing: 'The browser task is closing.',
  bound: 'Too many browser tasks are open.',
  /** The six checks in order; a paused sign-in (the fourth) is named, since the person can end it. */
  binding: (checks: boolean[]) => `${checks[3] ? 'The native browser profile binding changed.' : 'Aux sign-in is paused for this Space, so browser tasks are off. Sign in again in Settings › Account.'} [checks=${checks.map(Number).join('')}]`,
};

/** What the browser says of the profile this worker runs in, as the context needs it. */
export type ProfileFacts = {
  profileId?: string;
  boundAccountId?: number;
  isRegular: boolean;
  isOffTheRecord: boolean;
  isSignInPaused: boolean;
  isCookieRestorePending: boolean;
  browserContextId?: string;
  cookieBindingEpoch?: string;
  cookieRestoreEpoch?: string;
  hasAccountSession: boolean;
};
export type TaskContext = {accountId: number; profileId: string; browserContextId: string; cookieBindingEpoch: string; cookieRestoreEpoch: string; hasAccountSession: boolean; windowId: number | null; userAgent: string};

/** The first seven fields, in order, as one JSON list: what is compared. The user agent is not. */
export const contextKey = (context: Partial<TaskContext> | null | undefined) => JSON.stringify([context?.accountId, context?.profileId, context?.browserContextId, context?.cookieBindingEpoch, context?.cookieRestoreEpoch, context?.hasAccountSession, context?.windowId ?? null]);

type Task = {closing?: boolean; key: string; context: TaskContext; owner?: string; windowId: number | null; /** The tabs this task opened, by target id. */ created: Record<string, number>};
export type Tasks = Record<string, Task>;
type TaskTab = {id?: number; windowId: number; url?: string; pendingUrl?: string; title?: string; incognito?: boolean};
/** A tab's address: until its page commits Chromium gives `url` as "" and the address as `pendingUrl`. */
const addressOf = (tab: TaskTab) => tab.url || tab.pendingUrl || 'about:blank';
const isWebAddress = (address: string) => /^https?:\/\//i.test(address) || address === 'about:blank';
const isOwnFile = (address: string) => /^file:\/\//i.test(address);

export type TasksDeps = {
  facts(): Promise<ProfileFacts>;
  /** A window's type and whether it is private; undefined when it is gone. */
  window(windowId: number): Promise<{type?: string; incognito?: boolean} | undefined>;
  userAgent: string;
  tasks: Slot<Tasks>;
  taskTabs: Slot<TaskTabs>;
  /** The target's tab by the retrying read (12d.2); throws when it never resolves or is of the other browser mode. */
  tabOfTarget(targetId: string): Promise<TaskTab>;
  /** One read of the browser's targets, tab id to target id (claiming saved tabs, 12d.4). */
  targetsNow(): Promise<Record<string, string>>;
  /** A new tab's target by the retrying read; throws after five reads. */
  targetFor(tabId: number): Promise<string>;
  /** The debugger's four commands; undefined for any other method. */
  debug(taskId: string, context: unknown, method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> | undefined;
  closeDebugger(taskId: string): Promise<void>;
  /** `Aux.waitBoundDownload` for a tab the task attached. */
  waitBoundDownload(taskId: string, tabId: number, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
  /** Whether a chosen tab's reference holds (validateTabReferences). */
  validates(reference: unknown): Promise<boolean>;
  /** chrome.auxBrowserPreferences.rebindTabReference({active: true, windowId}): a fresh reference to the tab in front of
   * that window (else the owner's last used one), captured by the browser by the owner's focus; undefined when there is
   * none it can attach. */
  captureActive?(windowId: number | null): Promise<{targetId: string; url: string; documentCapability: string} | undefined>;
  /** chrome.auxBrowserPreferences.rebindTabReference({named: true, targetId}): a fresh reference to one of the owner's open
   * tabs the agent named, which the browser mints only for the profile's own web tab; throws with the browser's refusal. */
  captureNamed?(targetId: string): Promise<{targetId: string; url: string; documentCapability: string}>;
  /** Whether `targetId` is the visible split-view partner of the window's active tab (e.g. Split with Ghost). */
  isActiveSplitPartner?(targetId: string, windowId: number | null): Promise<boolean>;
  /** The sixteen, by name; one that is absent is not built and answers "unavailable". */
  commands: Record<string, Command>;
  /** Best-effort tab removal when an OPENS_A_TAB command aborts or fails post-create checks. */
  closeTab?(tabId: number): Promise<void>;
  /** Monotonic epoch bumped whenever profile context or windows change; skips redundant mid-command re-reads when unchanged. */
  contextEpoch?(): number;
  emit(message: object): boolean;
};

export function createTasks(deps: TasksDeps) {
  const pending = new Map<string, Set<Promise<void>>>(), closing = new Map<string, Promise<void>>();
  /** Each task's download reads in flight: they need their tab's debugger. A close stops their waiting for a download to
   * appear (`stops`), and waits only for a chunk already being read. */
  const reads = new Map<string, Set<Promise<unknown>>>(), stops = new Map<string, AbortController>();
  const stopOf = (taskId: string) => {
    let stop = stops.get(taskId);
    if (!stop) stops.set(taskId, stop = new AbortController());
    return stop.signal;
  };
  function reading<Result>(taskId: string, work: Promise<Result>) {
    let held = reads.get(taskId);
    if (!held) reads.set(taskId, held = new Set());
    const done: Promise<unknown> = work.catch(() => undefined).finally(() => {
      held.delete(done);
      if (!held.size) reads.delete(taskId);
    });
    held.add(done);
    return work;
  }
  function begin(taskId: string) {
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    let work = pending.get(taskId);
    if (!work) pending.set(taskId, work = new Set());
    work.add(done);
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      work.delete(done);
      if (!work.size) pending.delete(taskId);
      finish();
    };
  }
  /** The context for a route and window, or the error that says which check failed. */
  async function contextFor(route: Route, windowId: number | undefined): Promise<TaskContext> {
    if (route.browserMode !== 'default') throw new Error(ERRORS.unavailable);
    const facts = await deps.facts();
    const checks = [facts.profileId === route.profileId, facts.boundAccountId === route.accountId, facts.isRegular && !facts.isOffTheRecord, !facts.isSignInPaused, !facts.isCookieRestorePending, Boolean(facts.browserContextId && facts.cookieBindingEpoch && facts.cookieRestoreEpoch)];
    if (checks.includes(false)) throw new Error(ERRORS.binding(checks));
    if (windowId !== undefined) {
      const window = await deps.window(windowId);
      if (window?.type !== 'normal' || window.incognito) throw new Error(ERRORS.changed);
    }
    return {accountId: route.accountId, profileId: route.profileId, browserContextId: facts.browserContextId!, cookieBindingEpoch: facts.cookieBindingEpoch!, cookieRestoreEpoch: facts.cookieRestoreEpoch!, hasAccountSession: facts.hasAccountSession, windowId: windowId ?? null, userAgent: deps.userAgent};
  }

  const without = <Value>(record: Record<string, Value>, key: string) => Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));

  const fence = (taskId: string) => deps.tasks.update(all => all[taskId] ? {...all, [taskId]: {...all[taskId], closing: true}} : all).then(() => {});
  function close(taskId: string): Promise<void> {
    const existing = closing.get(taskId);
    if (existing) return existing;
    const work = (async () => {
      await fence(taskId);
      // A download being read keeps its tab's debugger until the read ends, by its own limit. Then detaching fails the page
      // commands still waiting on the browser, which a page can hold for ever (a script that never settles, an open dialog);
      // then the task's other commands end, and what they attached meanwhile goes too.
      stops.get(taskId)?.abort(new Error(ERRORS.closing));
      await Promise.all(reads.get(taskId) ?? []);
      await deps.closeDebugger(taskId);
      await Promise.all(pending.get(taskId) ?? []);
      await deps.closeDebugger(taskId);
      await deps.tasks.update(all => (taskId in all ? without(all, taskId) : all));
    })().finally(() => {
      closing.delete(taskId);
      stops.delete(taskId);
    });
    closing.set(taskId, work);
    return work;
  }

  async function remember(task: Task, targetId: string, tabId: number) {
    if (!task.owner) return;
    const owner = task.owner;
    await deps.taskTabs.update(all => {
      // The newest 256 owners are kept; writing an owner makes it the newest.
      const next = {...without(all, owner), [owner]: {...all[owner], [targetId]: tabId}};
      return Object.fromEntries(Object.entries(next).slice(-LIMIT));
    });
  }

  /** The target check (12d.6): the tab resolves, is at a web address or about:blank (a loading tab by the address
   * it is loading), is not private, and is in the task's window unless the task opened it or the person chose it.
   * Owned-only commands need a tab the task opened. */
  async function usable(task: Task, targetId: unknown, {isChosen = false, isOwnOnly = false} = {}) {
    if (targetId === undefined) return;
    if (typeof targetId !== 'string') throw new Error(ERRORS.tab);
    const tab = await deps.tabOfTarget(targetId);
    const isOwn = task.created[targetId] === tab.id;
    if (tab.incognito || (!isOwn && !isChosen && tab.windowId !== task.windowId) || !(isWebAddress(addressOf(tab)) || (isChosen && isOwnFile(addressOf(tab)))) || (isOwnOnly && !isOwn)) throw new Error(ERRORS.tab);
  }

  /** `Aux.ownsTarget` inside a task (12d.6): a tab the person chose, by its reference; else one the task opened that
   * still resolves to the same tab and passes the target check. Never an error for a tab that is not the task's, and never
   * the task's end: a reference the browser no longer validates names no tab of the task's now (it once closed the task). */
  async function owns(task: Task, targetId: string, reference: unknown): Promise<boolean> {
    if (reference !== undefined) return (reference as {targetId?: unknown} | null)?.targetId === targetId && deps.validates(reference);
    if (!(targetId in task.created)) return false;
    return usable(task, targetId).then(() => true, () => false);
  }

  async function run(params: Record<string, unknown>, context: CommandContext): Promise<unknown> {
    const {taskId, context: sent, command, owner, persistent} = params as {taskId?: unknown; context?: Partial<TaskContext>; command?: {method?: unknown; params?: Record<string, unknown>}; owner?: unknown; persistent?: unknown};
    if (typeof taskId !== 'string' || !UUID_V4.test(taskId) || typeof command?.method !== 'string') throw new Error('Browser task command is invalid.');
    // A task belongs to the connection and context it came with, and needs that connection to send its events
    // (12d.4). The chat (`owner`, `<account>:<chat id>`) is optional (12b point 1): the daemon names it only for a
    // chat's own work, to remember the chat's tabs, and sends the CLI binding and start-up commands without one.
    if (typeof sent !== 'object' || sent === null || !context.emit || (owner !== undefined && (typeof owner !== 'string' || !owner))) throw new Error(ERRORS.owner);
    const method = command.method;
    const inner = command.params ?? {};
    const isOwnHere = method === 'Aux.waitBoundDownload' || method === 'Aux.ownsTarget';
    if (!DEBUGGER_METHODS.includes(method) && !(TASK_METHODS.includes(method) && (isOwnHere || method in deps.commands))) throw new Error(ERRORS.unavailable);

    const issued = (await deps.tasks.read())[taskId];
    if (method !== 'Aux.debuggerCloseTask' && (issued?.closing || closing.has(taskId))) throw new Error(ERRORS.closing);
    const epochAtEntry = deps.contextEpoch?.();
    const computed = await contextFor(context.route, context.windowId);
    const key = contextKey(computed);
    let task = (await deps.tasks.read())[taskId];
    let didAsyncPrework = false;
    if (issued && (!task || issued.key !== task.key || issued.owner !== task.owner)) throw new Error(ERRORS.changed);
    // A task never changes profile or window: one whose profile or window has, is over.
    if (task && task.key !== key) {
      await close(taskId);
      throw new Error(ERRORS.changed);
    }
    if (contextKey(sent) !== key) throw new Error(ERRORS.changed);
    if (!task) {
      didAsyncPrework = true;
      if (Object.keys(await deps.tasks.read()).length >= LIMIT) throw new Error(ERRORS.bound);
      const made: Task = {key, context: computed, windowId: computed.windowId, created: {}, ...(typeof owner === 'string' ? {owner} : {})};
      // A new task of the same chat takes back the tabs its earlier tasks opened that the browser still shows as
      // that target on that tab (one read of its targets).
      const saved = typeof owner === 'string' ? Object.entries((await deps.taskTabs.read())[owner] ?? {}) : [];
      const now = saved.length ? await deps.targetsNow() : {};
      for (const [targetId, tabId] of saved) if (now[tabId] === targetId) made.created[targetId] = tabId;
      task = (await deps.tasks.update(all => {
        if (all[taskId]) return all;
        if (closing.has(taskId)) throw new Error(ERRORS.closing);
        return {...all, [taskId]: made};
      }))[taskId]!;
    }
    const mine = task;
    if (method !== 'Aux.debuggerCloseTask' && (mine.closing || closing.has(taskId))) throw new Error(ERRORS.closing);
    if (mine.key !== key) throw new Error(ERRORS.changed);
    const finish = method === 'Aux.debuggerCloseTask' ? () => {} : begin(taskId);
    let verifiedEpoch = epochAtEntry;
    /** Checked before and after every step: a change closes the task. When an event-driven contextEpoch is
     * supplied and unchanged since `contextFor` ran at entry, skips redundant Chrome IPC re-reads. */
    const check = async (needsFresh = false) => {
      const held = (await deps.tasks.read())[taskId];
      if (held?.closing || closing.has(taskId)) throw new Error(ERRORS.closing);
      if (!held || held.key !== mine.key || held.owner !== mine.owner) throw new Error(ERRORS.changed);
      const currentEpoch = deps.contextEpoch?.();
      if (!needsFresh && currentEpoch !== undefined && currentEpoch === verifiedEpoch) return;
      const now = await contextFor(context.route, context.windowId).catch(() => undefined);
      const latest = (await deps.tasks.read())[taskId];
      if (latest?.closing || closing.has(taskId)) throw new Error(ERRORS.closing);
      if (!latest || latest.key !== mine.key || latest.owner !== mine.owner) throw new Error(ERRORS.changed);
      if (contextKey(now) === key) {
        verifiedEpoch = currentEpoch;
        return;
      }
      finish();
      await close(taskId);
      throw new Error(ERRORS.changed);
    };

    try {
      if (method === 'Aux.debuggerCloseTask') {
        await close(taskId);
        return {closed: true};
      }
      if (!NO_WINDOW_NEEDED.has(method) && mine.windowId === null) throw new Error(ERRORS.window);
      // A tab the person chose is checked by its reference instead (the relay validates it); ownsTarget answers, never refuses.
      let isChosen = method === 'Aux.debuggerAttach' && inner.reference !== undefined;
      let captured: Awaited<ReturnType<NonNullable<TasksDeps['captureActive']>>>;
      /** The chat's window's front tab, else the front tab of the window the person is in, when it is `targetId`. */
      const front = async (targetId: string) => {
        for (const windowId of mine.windowId === null ? [null] : [mine.windowId, null]) {
          const reference = await deps.captureActive?.(windowId).catch(() => undefined);
          if (reference?.targetId === targetId) return reference;
        }
        // In a native Split View (including Split with Ghost), both panes are visibly in front side-by-side.
        if (await deps.isActiveSplitPartner?.(targetId, mine.windowId).catch(() => false)) {
          return deps.captureNamed?.(targetId).catch(() => undefined);
        }
        return undefined;
      };
      if (method === 'Aux.debuggerAttach' && !isChosen && inner.agentTab !== true && typeof inner.targetId === 'string' && !(inner.targetId in mine.created)) {
        didAsyncPrework = true;
        captured = inner.personTab === true ? await deps.captureNamed?.(inner.targetId) : await front(inner.targetId);
        if (captured?.targetId === inner.targetId) {
          inner.reference = captured;
          isChosen = true;
        } else {
          captured = undefined;
        }
      }
      // A tab already gone is as closed as it can be: nothing of it is left to close, or to own (N1). Gone means a read of the
      // browser's targets that succeeded and lacks it; a read that failed is that failure, never "gone".
      if (method === 'Aux.controlTab' && inner.action === 'close' && typeof inner.targetId === 'string' && !Object.values(await deps.targetsNow()).includes(inner.targetId))
        return {action: 'close', closed: false, gone: true, targetId: inner.targetId};
      // controlTab, ensureTabInAiTabsGroup, and attaching without a reference: only a tab the task opened.
      // A tab the daemon names as one of the chat's own agent tabs that no task of it opened (`agentTab`: the native actor's tab
      // browser_open made for this chat, by the chat's own record) is this task's from now on, as one it opened: attached,
      // controlled and closed, and taken back by the chat's later tasks. Only for a chat's own task, and only a tab at a web
      // address that is not private: never the person's tab without their choice, which the daemon never names so.
      if (method === 'Aux.debuggerAttach' && !isChosen && inner.agentTab === true && mine.owner && typeof inner.targetId === 'string' && !(inner.targetId in mine.created)) {
        didAsyncPrework = true;
        const targetId = inner.targetId, tab = await deps.tabOfTarget(targetId);
        if (typeof tab.id !== 'number' || tab.incognito || !isWebAddress(addressOf(tab))) throw new Error(ERRORS.tab);
        if (Object.keys(mine.created).length >= LIMIT) throw new Error(ERRORS.bound);
        const tabId = tab.id;
        mine.created = {...mine.created, [targetId]: tabId};
        await deps.tasks.update(all => (all[taskId] ? {...all, [taskId]: {...all[taskId], created: {...all[taskId].created, [targetId]: tabId}}} : all));
        await remember(mine, targetId, tabId);
      }
      if (method !== 'Aux.ownsTarget' && inner.targetId !== undefined) {
        didAsyncPrework = true;
        await usable(mine, inner.targetId, {isChosen, isOwnOnly: OWN_TABS_ONLY.has(method) || (method === 'Aux.debuggerAttach' && !isChosen)});
      }
      // createAgentTab's anchor is not checked (12d.5): in a task the tab opens in the task window whatever it names,
      // and the CLI binding's anchor is often the window's front tab, an Aux or browser page.
      if (didAsyncPrework || deps.contextEpoch === undefined) await check(didAsyncPrework && deps.contextEpoch === undefined);
      else await check();
      const taskContext: CommandContext = {...context, windowId: mine.windowId ?? undefined};
      const given = method === 'Aux.listTabs' && mine.windowId !== null ? {...inner, groupWindowId: mine.windowId} : inner;
      const perform = async () => method === 'Aux.ownsTarget'
        ? {owned: await owns(mine, String(inner.targetId), inner.reference)}
        : method === 'Aux.waitBoundDownload'
          ? reading(taskId, deps.waitBoundDownload(taskId, (await deps.tabOfTarget(String(inner.targetId)).catch(() => undefined))?.id ?? -1, inner, AbortSignal.any([context.signal, stopOf(taskId)])))
          : (deps.debug(taskId, computed, method, inner, context.signal) ?? deps.commands[method]!(given, taskContext));
      let result: unknown;
      try {
        result = await perform();
      } catch (failure) {
        // A tab the person attached in a message whose reference the browser will no longer follow: when it is the tab they
        // have in front, it is theirs by their focus now, as attachActiveBrowserTab would take it, so it attaches by the
        // reference the browser captures for it. Any other tab stays refused, in words that say what to do (relay.ts).
        if (!(failure instanceof ReferenceLost) || method !== 'Aux.debuggerAttach' || captured || typeof inner.targetId !== 'string') throw failure;
        captured = await front(inner.targetId);
        if (!captured) throw failure;
        inner.reference = captured;
        await check();
        result = await perform();
      }
      if (OPENS_A_TAB.has(method)) {
        const {tabId, targetId} = (result ?? {}) as {tabId?: number; targetId?: string};
        if (typeof tabId === 'number' && targetId) {
          if (context.signal.aborted || Object.keys(mine.created).length >= LIMIT) {
            await deps.closeTab?.(tabId).catch(() => {});
            if (context.signal.aborted) throw context.signal.reason ?? new Error('The command was cancelled.');
            throw new Error(ERRORS.bound);
          }
          await deps.tasks.update(all => (all[taskId] ? {...all, [taskId]: {...all[taskId], created: {...all[taskId].created, [targetId]: tabId}}} : all));
          await remember(mine, targetId, tabId);
          const tab = await deps.tabOfTarget(targetId).catch(() => undefined);
          tell(taskId, mine, {method: 'Target.targetCreated', params: {targetInfo: {targetId, type: 'page', url: tab ? addressOf(tab) : '', title: tab?.title ?? ''}}});
        }
      }
      await check();
      if (method === 'Aux.openProfileUrl') return {success: true};
      // The captured tab's reference goes back with its session, so the daemon attaches it again by that reference.
      if (captured) return {...(result as object), reference: captured};
      // The list is the owner's tabs, every window of the profile: attaching one still takes the person's choice or focus.
      return result;
    } finally {
      finish();
      // Kept open only when the daemon says so; otherwise a failed cleanup must fail the command.
      if (persistent !== true && method !== 'Aux.debuggerCloseTask') await close(taskId);
    }
  }

  /** The task's own events on the bridge, with its context. They are browser-level (no debugger session), so they
   * name none: an empty one would name a session the daemon does not have. */
  function tell(taskId: string, task: Task, event: {method: string; params: object}) {
    deps.emit({method: 'aux.browserActionEvent', taskId, context: task.context, event});
  }

  return {
    run,
    fence,
    async adopt(tab: TaskTab, opener: {taskId: string; targetId: string | undefined; reference?: unknown; current(): Promise<boolean>}): Promise<string | undefined> {
      if (!opener.targetId || tab.id === undefined || tab.incognito || !isWebAddress(addressOf(tab))) return;
      const task = (await deps.tasks.read())[opener.taskId];
      if (!task || task.closing || closing.has(opener.taskId)) return;
      const finish = begin(opener.taskId);
      try {
        // window.open can create a separate window. The navigation's live source,
        // not the destination window, establishes provenance in either case.
        if (opener.reference !== undefined ? !(await deps.validates(opener.reference)) : !(opener.targetId in task.created)) return;
        if (Object.keys(task.created).length >= LIMIT) return;
        // A tab a link just opened often has no target on the first read (12d.5): without it the daemon never hears of it.
        const targetId = await deps.targetFor(tab.id).catch(() => undefined);
        if (!targetId || !(await opener.current())) return;
        let adopted = false;
        await deps.tasks.update(all => {
          const held = all[opener.taskId];
          if (!held || held.closing || closing.has(opener.taskId) || held.key !== task.key || held.owner !== task.owner) return all;
          if (held.created[targetId] !== undefined || Object.keys(held.created).length >= LIMIT) return all;
          adopted = true;
          return {...all, [opener.taskId]: {...held, created: {...held.created, [targetId]: tab.id!}}};
        });
        if (!adopted) return;
        await remember(task, targetId, tab.id);
        tell(opener.taskId, task, {method: 'Target.targetCreated', params: {targetInfo: {targetId, type: 'page', title: tab.title ?? '', url: addressOf(tab), openerId: opener.targetId, browserContextId: task.context.browserContextId}}});
        return targetId;
      } finally {
        finish();
      }
    },
    /** A tab closed: every task and saved taskTabs record holding it forgets it, and returns all removed target IDs. */
    async closed(tabId: number): Promise<string[]> {
      const removedTargets = new Set<string>();
      for (const [taskId, task] of Object.entries(await deps.tasks.read())) {
        const targetId = Object.entries(task.created).find(([, id]) => id === tabId)?.[0];
        if (!targetId) continue;
        removedTargets.add(targetId);
        await deps.tasks.update(all => {
          const held = all[taskId];
          return held ? {...all, [taskId]: {...held, created: Object.fromEntries(Object.entries(held.created).filter(([id]) => id !== targetId))}} : all;
        });
        tell(taskId, task, {method: 'Target.targetDestroyed', params: {targetId}});
      }
      await deps.taskTabs.update(all => {
        let changed = false;
        const next: TaskTabs = {};
        for (const [owner, owned] of Object.entries(all)) {
          const keptEntries: [string, number][] = [];
          for (const [targetId, id] of Object.entries(owned)) {
            if (id === tabId) {
              removedTargets.add(targetId);
              changed = true;
            } else {
              keptEntries.push([targetId, id]);
            }
          }
          if (keptEntries.length) next[owner] = Object.fromEntries(keptEntries);
        }
        return changed ? next : all;
      });
      return [...removedTargets];
    },
    /** `Aux.getBrowserActionContext`: the context the daemon is to send back with a task's commands. */
    context: (_: Record<string, unknown>, context: CommandContext) => contextFor(context.route, context.windowId),
    /** The profile's context changed, or the bridge is gone: every task closes. */
    async closeAll() {
      const open = Object.keys(await deps.tasks.read());
      await Promise.all(open.map(close));
    },
    /** Whether a tab is one a task opened, or one a task works in. */
    async holds(tabId: number) {
      return Object.values(await deps.tasks.read()).some(task => Object.values(task.created).includes(tabId));
    },
  };
}
