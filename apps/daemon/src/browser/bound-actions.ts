import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {AccountRegistry} from '../data/accounts.ts';
import type {BridgeRoute, BrowserActionEvent, ExtensionBridge} from '../bridge.ts';
import {isHeldBrowserAction, markSettledBrokerError} from '../boundary.ts';
import {tabClosed} from '../lifecycle/tab-route.ts';
import {CdpError, type BrowserCdp} from './browser-cdp.ts';

/** The commands a bound task may carry (12b.1); anything else is "This browser action is unavailable.". */
export const BOUND_COMMANDS: ReadonlySet<string> = new Set(['Aux.debuggerAttach', 'Aux.debuggerDispatch', 'Aux.debuggerDetach', 'Aux.debuggerCloseTask',
  'Aux.waitBoundDownload', 'Aux.resolveBindingWindow', 'Aux.listTabs', 'Aux.ownsTarget', 'Aux.openProfileUrl', 'Aux.createAgentTab', 'Aux.controlTab', 'Aux.liveTab',
  'Aux.ensureTabInAiTabsGroup', 'Aux.validateTabReferences', 'Aux.showNotification', 'Aux.playNotificationSound', 'Aux.searchHistory', 'Aux.clearAiTabsGroup',
  'Aux.readPick', 'Aux.uiLanguage', 'Aux.fetchCookies', 'Aux.deskNote']);
export const UNAVAILABLE_ACTION = 'This browser action is unavailable.';
export const DOWNLOAD_WAIT_MS = 30_000;
export const NO_WINDOW_COMMANDS: ReadonlySet<string> = new Set(['Aux.resolveBindingWindow', 'Aux.listTabs', 'Aux.showNotification', 'Aux.playNotificationSound', 'Aux.searchHistory',
  'Aux.clearAiTabsGroup', 'Aux.readPick', 'Aux.uiLanguage', 'Aux.fetchCookies', 'Aux.deskNote']);
const DEBUGGER_COMMANDS = new Set(['Aux.debuggerAttach', 'Aux.debuggerDispatch', 'Aux.debuggerDetach', 'Aux.debuggerCloseTask']);
export const WINDOW_REQUIRED = 'An explicit regular profile, account and task window are required.';

/** What the worker computes for a task's route and the daemon sends with every command (12b.1). */
export interface BrowserActionContext {
  accountId: number;
  profileId: string;
  browserContextId: string;
  cookieBindingEpoch: string;
  cookieRestoreEpoch: string;
  hasAccountSession: boolean;
  windowId: number | null;
  userAgent?: string;
}
/** The seven fields the worker compares, in its order: a task's key. */
export const contextKey = (context: BrowserActionContext) =>
  JSON.stringify([context.accountId, context.profileId, context.browserContextId, context.cookieBindingEpoch, context.cookieRestoreEpoch, context.hasAccountSession, context.windowId]);
const sameContext = (a: BrowserActionContext | undefined, b: BrowserActionContext) =>
  !!a && a.accountId === b.accountId && a.profileId === b.profileId && a.browserContextId === b.browserContextId
  && a.cookieBindingEpoch === b.cookieBindingEpoch && a.cookieRestoreEpoch === b.cookieRestoreEpoch
  && a.hasAccountSession === b.hasAccountSession && (a.windowId ?? null) === (b.windowId ?? null);

/** A chat's browser task, as a route carries it to the bridge. */
export interface BoundTask {
  taskId: string;
  /** `<account>:<chat id>`: the chat whose tabs the task remembers. */
  owner: string;
  context: BrowserActionContext;
  persistent?: boolean;
}
/** A page command's limit when its caller waits a set time: the caller's deadline, and `release`, which fires when the caller
 * stops waiting. The command's own limit is that deadline plus `DISPATCH_MARGIN_MS` (a bound action past its limit is
 * cancelled, and the worker answers a cancel by closing the chat's whole browser task); a released one is no longer
 * waited for, and is not cancelled. */
export interface DispatchOptions {timeoutMs?: number; release?: AbortSignal}
export const DISPATCH_MARGIN_MS = 5000;
/** The options for a caller that waits `ms` (finite) and gives up when `release` fires. */
export const dispatchWithin = (ms: number, release?: AbortSignal): DispatchOptions => ({timeoutMs: Math.max(0, ms) + DISPATCH_MARGIN_MS, ...release ? {release} : {}});
export type TaskRoute = BridgeRoute & {auxTask?: BoundTask; auxOwner?: string; timeoutMs?: number; signal?: AbortSignal; auxBoundBrowserAction?: boolean};
type Command = {method: string; params?: Record<string, unknown>};
type Send = (command: Command, route: TaskRoute) => Promise<unknown>;

export async function runOwnedBrowserAction(_server: unknown, command: Command, route: TaskRoute, send: Send): Promise<unknown> {
  const {auxTask, auxOwner, ...rest} = route;
  if (!BOUND_COMMANDS.has(command.method) || (!auxTask && command.method === 'Aux.openProfileUrl')) return send(command, rest);
  const task = auxTask ?? {taskId: randomUUID(), owner: auxOwner ?? '', context: await send({method: 'Aux.getBrowserActionContext', params: {}}, rest) as BrowserActionContext};
  const windowId = task.context.windowId ?? (rest.windowId === undefined ? null : rest.windowId);
  if (!DEBUGGER_COMMANDS.has(command.method) && !NO_WINDOW_COMMANDS.has(command.method) && windowId === null)
    throw Object.assign(new Error(WINDOW_REQUIRED), {code: 'AUX_BROWSER_ACTION_UNAVAILABLE'});
  return send({method: 'Aux.runBoundBrowserAction', params: {taskId: task.taskId, context: {...task.context, windowId}, command: {method: command.method, params: command.params ?? {}},
    ...task.owner ? {owner: task.owner} : {}, ...task.persistent ? {persistent: true} : {}}}, {...rest, browserMode: 'default', ...windowId === null ? {} : {windowId}, auxBoundBrowserAction: true});
}

/** `ensureProfileWindow(account, profile id, url?, shouldFocus?)`: the browser opens or reuses the profile's window, with the
 * URL in it when given. `Browser.ensureChromiumProfile` first; a browser without it is asked `Browser.ensureProfile` by the
 * profile's index in its binding to this account. */
export function profileWindows({cdp, registry}: {cdp: () => BrowserCdp | Promise<BrowserCdp>; registry: AccountRegistry}) {
  return async function ensureProfileWindow(accountId: number, profileId: string, url?: string, shouldFocus?: boolean) {
    const account = registry.getAccount(accountId);
    if (!account) throw refusal('unavailable');
    const extra = {...url === undefined ? {} : {url}, ...shouldFocus === undefined ? {} : {shouldFocus}};
    try {
      return await (await cdp()).send('Browser.ensureChromiumProfile', {chromiumProfileId: profileId, auxUserId: account.userId ?? '', ...extra});
    } catch (error) {
      // The browser's own answer is a known outcome; a call that got none is unknown work.
      if (!(error instanceof CdpError)) throw error;
      if (error.code !== -32601) throw markSettledBrokerError(error);
      const binding = registry.getAll().profileAccountBindings[profileId];
      if (!binding || binding.accountId !== accountId || binding.profileIndex === undefined) throw refusal('unavailable');
      // Its refusal is the browser's own answer too: the action has settled, and the next quit has nothing left of it.
      return await (await cdp()).send('Browser.ensureProfile', {profileIndex: binding.profileIndex, ...extra}).catch((fallback: unknown) => {
        if (!(fallback instanceof CdpError)) throw fallback;
        throw markSettledBrokerError(fallback);
      });
    }
  };
}

interface ListedTab {
  targetId: string;
  title?: string;
  url?: string;
  [key: string]: unknown;
}
const askFirstOpen = new Map<string, number>();
export const askFirstCard = (owner: string) => {
  askFirstOpen.set(owner, (askFirstOpen.get(owner) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (askFirstOpen.get(owner) ?? 1) - 1;
    if (left > 0) askFirstOpen.set(owner, left);
    else askFirstOpen.delete(owner);
  };
};
export const askFirstWaiting = (owner: unknown) => typeof owner === 'string' && askFirstOpen.has(owner);
export const TASK_CHANGED = 'The browser task\'s account, chat or route changed.';
export const ROUTE_CHANGED = 'A page command cannot change its task route.';
export const TASK_CLOSED = 'The browser task is closed.';
export const EXTENSION_CONNECTION_LOST = 'AUX_EXTENSION_CONNECTION_LOST';
/** Chromium's own refusal of every extension function once the browser process is quitting (ExtensionFunction::PreRunValidation,
 * `g_browser_process->IsShuttingDown()`); the worker passes it on as the failure of whatever it was asked. Aux asks its daemon
 * to drain only after that point (BrowserPlatform::Shutdown, after the main loop), so every task closure of a quit meets it. */
export const BROWSER_QUITTING = 'The browser is shutting down.';
/** The worker's answer for a task whose profile or window is no longer the one it began in (tasks.ts `ERRORS.changed`): it
 * closes such a task itself before it answers, or holds no such task. */
export const TASK_GONE = 'The original browser task profile or window changed.';
/** The worker's refusal of a tab the task may not attach as it stands (tasks.ts `ERRORS.tab`): not one it opened, not the
 * person's front tab, not one they chose in a message. */
export const NOT_TASK_TAB = 'The target is outside its original task window or is not owned by this task.';
/** A tab of the person's the agent named that shows no attachable page (a browser page or an extension's). */
export const PERSON_TAB_PAGES = 'Only the user\'s web or file pages (http, https, or file) can be attached.';
/** The worker's answer for a task it is closing or has fenced (tasks.ts and relay.ts `closing`): it closed the task itself
 * (a cancelled step, too many frames, a lost bridge), and takes no more work for it until the daemon's closure finishes it. */
export const TASK_CLOSING = 'The browser task is closing.';
/** What the agent is told when the worker closed the chat's task: this client runs nothing more, and the chat's next call
 * opens a fresh task (chat-host.ts `interrupted`, engine/toolset.ts `openRepl`). */
export const TASK_ENDED = 'The browser closed this chat\'s browser task, so this call did not run. The next call starts a fresh one: attach or open the tabs you need again.';
const refusal = (message: string) => Object.assign(new Error(message), {code: 'AUX_BROWSER_ACTION_UNAVAILABLE'});

export interface BoundCdpOptions {
  bridge: ExtensionBridge;
  /** The account registry, to hold the task to the account and the profile's binding it began with. */
  registry?: Pick<AccountRegistry, 'getAccount' | 'getAll'> & Partial<Pick<AccountRegistry, 'onChange'>>;
  /** The chat as it is now (its row): the task holds to its creation time and its browser binding. */
  chat?: () => {createdAt: Date | number; browserBinding: unknown} | undefined;
  accountId: number;
  profileId: string;
  /** The chat (its id): the task's owner is `<account>:<chat>`. */
  chatId: string;
  /** A reference already issued to this chat by the user's native tab selection; the browser still validates it. */
  referenceFor?: (targetId: string) => Promise<unknown>;
  /** Whether the target is one of the chat's own agent tabs that this task did not open (a tab `browser_open` made: the
   * chat's owned row in session_tabs). Attached as the chat's own (`agentTab`), as its REPL may drive any tab the chat opened. */
  agentTabFor?: (targetId: string) => boolean | Promise<boolean>;
  personTabFor?: (tab: {targetId: string; url: string; title: string}) => Promise<void>;
  windowId?: number | null;
  /** Optional labeled Chrome tab-group folder title for tabs this task opens (e.g. "Grok Build tabs"). */
  groupTitle?: string | undefined;
  timeoutMs?: number;
  /** The write boundary's `noteUntracked`: a close the browser refused may leave the task's work running in the browser
   * (write-boundary.md, "noteUntracked"). */
  noteUntracked?: () => void;
  /** Tells the client when the chat's row may have changed (`bump`); the account registry's own changes it follows itself.
   * With it, what the task holds to is read again only after a change, and at least every `HELD_RECHECK_MS`. */
  chatChanges?: (bump: () => void) => () => void;
  now?: () => number;
}
/** How long a held check stands without a change event: the longest a change no event told of goes unseen. */
export const HELD_RECHECK_MS = 1000;

/** The bound CDP client of one chat's browser task (12d.1): CDP calls in, bridge commands out, the task's events back. */
export async function createBoundCdp({bridge, registry, chat, accountId, profileId, chatId, referenceFor, agentTabFor, personTabFor, windowId = null, groupTitle, timeoutMs, noteUntracked = () => {}, chatChanges, now = Date.now}: BoundCdpOptions) {
  const route: BridgeRoute = {accountId, profileId, browserMode: 'default', ...windowId === null ? {} : {windowId}};
  const context = {...await bridge.runCommand({method: 'Aux.getBrowserActionContext', params: {}}, route) as BrowserActionContext};
  if (context.windowId === undefined) context.windowId = windowId;
  const task: BoundTask = {taskId: randomUUID(), owner: `${accountId}:${chatId}`, context, persistent: true};
  const connectionId = bridge.listConnectedProfiles(accountId).find(profile => profile.profileId === profileId)?.connectionId;
  const accountKey = () => {
    const account = registry?.getAccount(accountId);
    return account ? JSON.stringify([account.createdAt, account.incarnationId]) : null;
  };
  // Snap the original value once: a refreshed binding can have a different key order,
  // while a mutation of any field (including its tab anchor) must invalidate this task.
  const chatKey = () => {
    const row = chat?.();
    return row ? [new Date(row.createdAt).getTime(), row.browserBinding] : null;
  };
  const bindingKey = () => JSON.stringify(registry?.getAll().profileAccountBindings[profileId]?.accountId ?? null);
  const held = {account: accountKey(), chat: structuredClone(chatKey()), binding: bindingKey()};
  const roots = new Set<string>();
  let closed = false;
  let closure: Promise<unknown> | undefined;
  const connected = () => bridge.listConnectedProfiles(accountId).some(profile => profile.profileId === profileId && profile.connectionId === connectionId);
  /** Whether a command's failure leaves nothing of the task in the browser: it is quitting, the worker closed the task, or
   * the connection the task opened on is gone (the worker closes every task of a connection that ends). */
  const isOver = (error: unknown) => [BROWSER_QUITTING, TASK_GONE].includes((error as Error)?.message) || !connected();
  // The chat's row and the registry are read again only when they may have changed: a version bumped by their change
  // events (and every HELD_RECHECK_MS whatever they say), not on every command and event. Without the chat's events the
  // row and the registry are read every time.
  let version = 0, checkedVersion = -1, checkedAt = -Infinity;
  const bump = () => void version++;
  const watched = !!chatChanges && (!registry || !!registry.onChange);
  const unwatch = watched ? [registry?.onChange?.(bump), chatChanges!(bump)] : [];
  const assertHeld = () => {
    if (closed || closure) throw refusal(TASK_CLOSED);
    if (!connected()) throw refusal(TASK_CHANGED);
    if (watched && checkedVersion === version && now() - checkedAt < HELD_RECHECK_MS) return;
    if ((registry && accountKey() !== held.account) || (chat && !isDeepStrictEqual(chatKey(), held.chat)) || (registry && bindingKey() !== held.binding)) throw refusal(TASK_CHANGED);
    [checkedVersion, checkedAt] = [version, now()];
  };
  const run = async (method: string, params: Record<string, unknown> = {}, {timeoutMs: limit = timeoutMs, release}: DispatchOptions = {}) => {
    assertHeld();
    if (params.accountId !== undefined && params.accountId !== accountId) throw refusal(ROUTE_CHANGED);
    try {
      return await bridge.runCommand({method, params}, {...route, auxTask: task} as BridgeRoute, {...limit === undefined ? {} : {timeoutMs: limit}, ...release ? {release} : {}});
    } catch (error) {
      if ((error as Error)?.message !== TASK_CLOSING) throw error;
      end();
      throw refusal(TASK_ENDED);
    }
  };
  const listTabs = async () => ((await run('Aux.listTabs', {accountId})) as {items?: ListedTab[]}).items ?? [];
  const asTarget = (tab: ListedTab) => ({
    id: tab.targetId,
    targetId: tab.targetId,
    type: 'page',
    title: tab.title ?? '',
    url: tab.url ?? '',
    browserContextId: context.browserContextId,
    active: tab.active === true,
    ...typeof tab.windowId === 'number' ? {windowId: tab.windowId} : {},
    ...typeof tab.focusedWindow === 'boolean' ? {focusedWindow: tab.focusedWindow} : {},
    ...(tab.pane === 'left' || tab.pane === 'right' ? {pane: tab.pane} : {}),
    ...(typeof tab.ghost === 'boolean' ? {ghost: tab.ghost} : {}),
    ...(typeof tab.splitId === 'string' && tab.splitId ? {splitId: tab.splitId} : {}),
    ...(typeof tab.partnerTargetId === 'string' && tab.partnerTargetId ? {partnerTargetId: tab.partnerTargetId} : {}),
  });
  const listeners = new Set<(event: {method: string; params: unknown; sessionId?: string}) => void>();
  const detachAll = () => {
    const attached = [...roots];
    roots.clear();
    const current = [...listeners];
    listeners.clear();
    for (const sessionId of attached) {
      for (const listener of current) {
        try { listener({method: 'Target.detachedFromTarget', params: {sessionId}, sessionId}); } catch {}
      }
    }
  };
  // Only this task's events, with its context, from the connection it was opened on; a binding check that fails on an
  // event closes the task's client.
  const stop = bridge.onBrowserActionEvent(({message, connection}: BrowserActionEvent) => {
    if (closed || message.taskId !== task.taskId || !sameContext(message.context as unknown as BrowserActionContext | undefined, context) || (connectionId && connection.connectionId !== connectionId)) return;
    try {
      assertHeld();
    } catch {
      end();
      return;
    }
    const {method, params, sessionId} = message.event as {method: string; params?: unknown; sessionId?: string};
    // A root session the browser detached retires its page.
    if (method === 'Target.detachedFromTarget' && typeof (params as {sessionId?: unknown})?.sessionId === 'string') roots.delete((params as {sessionId: string}).sessionId);
    for (const listener of [...listeners]) listener({method, params: params ?? {}, ...sessionId ? {sessionId} : {}});
  });

  /** This client runs nothing more: its event stream stops and its pages are told their sessions are gone. */
  const end = () => {
    closed = true;
    stop();
    for (const off of unwatch) off?.();
    detachAll();
  };

  return {
    task,
    /** One CDP call for the task; `options` carry its caller's deadline to a page command (`DispatchOptions`). */
    async send(method: string, params: Record<string, unknown> = {}, sessionId?: string, options?: DispatchOptions): Promise<unknown> {
      switch (method) {
        case 'Target.getTargets':
          return {targetInfos: (await listTabs()).map(asTarget)};
        case 'Target.getTargetInfo': {
          const tab = (await listTabs()).find(item => item.targetId === params.targetId);
          if (!tab) throw refusal('The task tab is unavailable.');
          return {targetInfo: asTarget(tab)};
        }
        case 'Target.setDiscoverTargets':
          return {};
        case 'Target.attachToTarget': {
          assertHeld();
          const targetId = String(params.targetId);
          const reference = params.reference ?? await referenceFor?.(targetId);
          const agentTab = !reference && await agentTabFor?.(targetId) === true;
          let attached: {sessionId: string};
          try {
            attached = await run('Aux.debuggerAttach', {targetId: params.targetId, ...reference ? {reference} : {}, ...agentTab ? {agentTab} : {}}) as {sessionId: string};
          } catch (error) {
            // A tab of the person's that is neither in front, nor chosen in a message, nor the chat's own — or whose
            // earlier composer attachment reference expired — falls back to the chat's access mode (`personTabFor`),
            // and the worker mints a fresh profile reference for that live tab.
            const message = error instanceof Error ? error.message : String(error ?? '');
            const staleReference = Boolean(reference) && (
              (error as {name?: unknown} | null)?.name === 'ReferenceLost'
              || /The tab the user attached changed|Tab context expired|Select the original tab document again|The selected tab document changed/i.test(message)
            );
            const canMintPersonTab = !agentTab && Boolean(personTabFor) && ((!reference && message === NOT_TASK_TAB) || staleReference);
            const listed = canMintPersonTab ? (await listTabs()).find(tab => tab.targetId === targetId) : undefined;
            if (!listed) throw error;
            if (!/^(?:https?|file):\/\//i.test(listed.url ?? '')) throw refusal(PERSON_TAB_PAGES);
            await personTabFor!({targetId, url: listed.url ?? '', title: listed.title ?? ''});
            assertHeld();
            attached = await run('Aux.debuggerAttach', {targetId: params.targetId, personTab: true}) as {sessionId: string};
          }
          roots.add(attached.sessionId);
          // Said back, so the page attached is the chat's own tab (world.ts `Page.open`), not one the person lent.
          return agentTab ? {...attached, agentTab} : attached;
        }
        case 'Target.detachFromTarget':
          await run('Aux.debuggerDetach', {sessionId: params.sessionId});
          roots.delete(String(params.sessionId));
          return {};
        case 'Browser.getVersion':
          await listTabs();
          return {userAgent: context.userAgent ?? ''};
      }
      if (!sessionId) throw refusal(`A task-owned page session is required: ${method}`);
      return run('Aux.debuggerDispatch', {method, params, sessionId}, options);
    },
    /** The tab controller's calls (12d.5, 12d.6). */
    createAgentTab: (url: string, options?: {groupTitle?: string}) => {
      const title = options?.groupTitle?.trim() || groupTitle?.trim();
      return run('Aux.createAgentTab', {url, ...title ? {groupTitle: title} : {}}) as Promise<{tabId: number; targetId: string; windowId: number}>;
    },
    controlTab: (params: Record<string, unknown>) => run('Aux.controlTab', params),
    extensionApi: (method: string, args: unknown[]) => run('Aux.callExtensionMV3Api', {method, args}),
    ensureTabInAiTabsGroup: (params: Record<string, unknown>) => {
      const explicit = typeof params.groupTitle === 'string' && params.groupTitle.trim() ? params.groupTitle.trim() : undefined;
      const title = explicit ?? groupTitle?.trim();
      return run('Aux.ensureTabInAiTabsGroup', {...params, ...title ? {groupTitle: title} : {}});
    },
    waitBoundDownload: (params: {targetId: string; startedAfterMs: number; guid?: string; expectedFilename?: string; timeoutMs?: number;
      range?: {offset: number; maxBytes: number; snapshot?: string}}) =>
      run('Aux.waitBoundDownload', params, {timeoutMs: (params.timeoutMs ?? DOWNLOAD_WAIT_MS) + 1000}) as Promise<{downloadId: number; guid: string; filename: string; size: number; chunks: string[];
        snapshot?: string; offset?: number; nextOffset?: number; eof?: boolean}>,
    cookiesFor: async (url: string, crossSite = false) => ((await run('Aux.fetchCookies', {url, ...crossSite ? {crossSite: true} : {}})) as {cookie?: string}).cookie ?? '',
    ownsTarget: async (targetId: string, reference?: unknown) => ((await run('Aux.ownsTarget', {targetId, ...reference ? {reference} : {}})) as {owned?: boolean}).owned === true,
    onEvent(listener: (event: {method: string; params: unknown; sessionId?: string}) => void) {
      if (closed || closure) return () => {};
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    get closed() {
      // A replacement connection cannot run this task. The next REPL call opens a fresh task and keeps the chat's tabs.
      return closed || closure !== undefined || !connected();
    },
    isOver,
    /** A tab this task opened, closed once the task is over (`isOver`) but the browser is not quitting: by its target, through
     * the profile's connection now, as a task of the same chat, whose tabs the worker remembers (as the ephemeral purge closes
     * a chat's tabs). A tab already gone is answered as gone. With no connection now, it is closed as soon as the profile's
     * extension connects again (N7). */
    async closeAfterOver(targetId: string) {
      const closeNow = async () => tabClosed(await bridge.runCommand({method: 'Aux.controlTab', params: {action: 'close', targetId}}, {...route, auxOwner: task.owner} as BridgeRoute));
      if (bridge.listConnectedProfiles(accountId).some(profile => profile.profileId === profileId)) return closeNow();
      const off = bridge.onConnect?.(connected => {
        if (connected.accountId !== accountId || connected.profileId !== profileId || connected.browserMode !== 'default') return;
        off?.();
        void closeNow().catch(() => undefined);
      });
      return false;
    },
    /** Ends the task through the connection it opened on, never a replacement: every debugger it holds is detached. The
     * closure is sent whatever has changed about the chat since (a task that changed still has to end), and the task is
     * over, with nothing noted as untracked, in each case where nothing of it can still run in the browser:
     * - the connection is gone, before the closure or by the time it failed: the worker closes every task of a connection
     *   that ends (its `onDisconnected`), and a browser that is gone holds nothing;
     * - the browser answers that it is quitting (641's first quit: three chats' closures were refused this way), or that
     *   the task's profile or window changed, which the worker closes itself.
     * A closure the browser never answers while its connection stays open is held by the write boundary until it does
     * (boundary.ts `holdUntilBrowserActionEnds`); only a closure the browser refused is untracked work. */
    close() {
      return closure ??= (async () => {
        end();
        try {
          if (!connected()) return {closed: true};
          return await bridge.runCommand({method: 'Aux.debuggerCloseTask', params: {}}, {...route, auxTask: task} as BridgeRoute, timeoutMs === undefined ? {} : {timeoutMs});
        } catch (error) {
          if (isOver(error)) return {closed: true};
          if (!isHeldBrowserAction(error)) noteUntracked();
          throw error;
        }
      })();
    },
  };
}
export type BoundCdp = Awaited<ReturnType<typeof createBoundCdp>>;
