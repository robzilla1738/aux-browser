import {existsSync} from 'node:fs';
import path from 'node:path';
import {tabClosed, tabCloseRoute, type TabBinding} from './tab-route.ts';
import type {Bindings} from '../bindings.ts';
import {SERVICE_API} from '../auth/service.ts';
import type {Daemon} from '../daemon.ts';
import {createSessionTabs, type SessionTab} from '../browser/tabs.ts';
import {EventPollClient, POLLED_TOPICS, type AuxEvent} from './events.ts';
import {createRefreshKeys} from './refresh-keys.ts';
import {hasLiveRepl} from './live.ts';
import {managedProducers} from './producers.ts';
import {IDLE_TAB_RETRY_MS, scheduleIdleTabs} from './idle-tabs.ts';
import {formatAgentList} from '../engine/agent-list.ts';
import type {SavedWorkflow} from '../engine/workflow.ts';
import {nativeBinding} from '../native.ts';
import {ensureRoutineDeviceAsync} from '../startup/routine-device.ts';

const SWEEP_MS = 5 * 60_000, TERMINAL = ['idle', 'errored', 'interrupted', 'aborted'];
const AGENT_RECOVERY_WORK = `SELECT 1 FROM sessions
  WHERE status IN ('running', 'suspended')
     OR json_extract(tool_state, '$.goal.status') = 'active'
  LIMIT 1`;
// Match listCoders' eligible top-level chats without materializing idle chats and their tool state.
export const HAS_CODER_WORK = `SELECT 1 FROM sessions
  WHERE harness_id = 'coder' AND parent_id IS NULL AND archived_at IS NULL
    AND (json_array_length(tool_state, '$.coder.automations') > 0
      OR json_array_length(tool_state, '$.coder.pendingReports') > 0
      OR EXISTS (SELECT 1 FROM json_each(tool_state, '$.coder.workflows')))
  LIMIT 1`;

export interface Lifecycle {
  /** The account chat store (stores/sessions.mjs on this data layer). */
  sessions: ReturnType<typeof import('../namespaces/chat-stores.ts')['chats']> & ChatStoreLifecycle;
  recoverRuns(accountId: number): Promise<{resumed: string[]; skipped: string[]; exhausted: string[]}>;
  waitForIdle(accountId: number, chatId: string): Promise<void>;
  purgeEphemeral(): Promise<void>;
  flushIdleTabs(): Promise<void>;
  reconcileTabs(route: {accountId: number; profileId: string; browserMode: 'default' | 'incognito'}): Promise<void>;
  EventPollClient: typeof EventPollClient;
}

/** The chat store's members the lifecycle uses (stores/sessions.mjs). */
type ChatStoreLifecycle = {
  claimEphemeralForPurge(accountId: number, chatId: string, at?: Date): {browserBinding?: unknown} | undefined;
  releaseEphemeralPurge(accountId: number, chatId: string): unknown;
};

export async function startLifecycle(daemon: Daemon, bindings: () => Promise<Bindings>, built: () => void = () => {}, {tabReconciliation = true, contextAwarenessPasses = true, deferBackground}: {tabReconciliation?: boolean; contextAwarenessPasses?: boolean; deferBackground?: (work: () => void) => void} = {}): Promise<void> {
  const [made, {chats, loadAgentServer, loadedAgentServer, settledAgentServer, startupPruned}] = await Promise.all([bindings(), import('../namespaces/chat-stores.ts')]);
  const store = chats(daemon, made) as ReturnType<typeof chats> & ChatStoreLifecycle, {logger} = daemon, producers = managedProducers(daemon);
  const ensureServer = async () => {
    const server = await loadAgentServer(daemon, made);
    const {automationsOf} = await import('../namespaces/agent-server.ts');
    return {server, automations: automationsOf(daemon)};
  };
  const currentServer = () => loadedAgentServer(daemon);
  const accounts = () => daemon.data.accounts.getAll().accounts.map(account => account.id);
  const tabs = createSessionTabs({database: accountId => made.stateDb(accountId).$client, bus: daemon.bus});
  const live = (accountId: number, chatId: string) => {
    const server = currentServer();
    return (server ? server.isRunning(accountId, chatId) || server.isLoading(accountId, chatId) : false) || hasLiveRepl(daemon, accountId, chatId);
  };
  const stopping = () => daemon.shuttingDown || producers.closing;

  /** 8.2, the ephemeral purge: every account's quiet ephemeral chats, claimed, their owned tabs closed, then removed. */
  async function purgeEphemeral() {
    for (const accountId of accounts()) {
      const quiet = made.stateDb(accountId).$client
        .prepare(`SELECT id FROM sessions WHERE ephemeral = 1 AND archived_at IS NULL AND status IN (${TERMINAL.map(() => '?').join(', ')})`).all(...TERMINAL) as {id: string}[];
      let purged = 0;
      for (const {id} of quiet) {
        // The chats below it go with it (the store's remove), so none of them may be at work either.
        if (store.lineage(accountId, id).some(chatId => live(accountId, chatId))) continue;
        // One update archives it only if it still qualifies (15 minutes quiet, no open turn) and leases it for purge.
        const claimed = store.claimEphemeralForPurge(accountId, id);
        if (!claimed) continue;
        try {
          const lineage = store.lineage(accountId, id);
          if (lineage.some(chatId => live(accountId, chatId))) {
            store.releaseEphemeralPurge(accountId, id);
            continue;
          }
          // Its sub-chats share its browser binding (engine/subagents.ts).
          for (const chatId of lineage) await closeChatTabs(accountId, chatId, claimed.browserBinding as TabBinding, tabs.list(accountId, chatId));
          if (lineage.some(chatId => tabs.list(accountId, chatId).some(tab => tab.ownership === 'owned'))) throw new Error('The chat still owns an open tab.');
          // Then it leaves as any deleted chat does (namespaces/sessions.ts): the chats below it stopped and held, the records,
          // their transcripts and task folders (an incognito chat's summary among their files) and their background logs.
          await (await import('../namespaces/sessions.ts')).deleteChat(daemon, accountId, id);
          purged++;
        } catch (error) {
          try {
            store.releaseEphemeralPurge(accountId, id);
          } catch {}
          logger.warn('[SessionLifecycle] Ephemeral purge failed; claim released', {accountId, sessionId: id, error});
        }
      }
      if (purged) logger.info(`[SessionLifecycle] Purged ${purged} ephemeral session(s) for account ${accountId}`);
    }
  }
  const closingTabs = new Map<string, Promise<boolean>>();
  async function closeChatTabs(accountId: number, chatId: string, binding: TabBinding, rows: SessionTab[]) {
    const key = `${accountId}:${chatId}`, current = closingTabs.get(key);
    if (current) return current;
    const close = async () => {
      const route = tabCloseRoute(accountId, binding);
      const computer = currentServer() ? await (await import('../computer/tools.ts')).loadedComputerTools(daemon) : undefined;
      const others = computer ? await computer.closeChatTabs(accountId, chatId, rows) as SessionTab[] : rows;
      let allClosed = true;
      for (const tab of others) {
        // A tab whose close fails stays. Tabs merely lent by the user are left open.
        // As the chat's own task, which the worker lets close the tabs the chat's tasks opened and nothing else.
        const closed = tab.ownership !== 'owned' || !!route && await daemon.bridge.runCommand({method: 'Aux.controlTab', params: {action: 'close', targetId: tab.targetId}},
          {...route, auxOwner: `${accountId}:${chatId}`} as never).then(tabClosed, () => false);
        if (closed) tabs.remove(accountId, tab.id);
        else allClosed = false;
      }
      return allClosed;
    };
    const pending = close();
    closingTabs.set(key, pending);
    try {
      return await pending;
    } finally {
      closingTabs.delete(key);
    }
  }

  /** Close due tabs and return the next deadline using the same persisted status and clock. */
  async function checkIdleTabs() {
    const computer = currentServer() ? await (await import('../computer/tools.ts')).loadedComputerTools(daemon) : undefined;
    let next = Infinity;
    const retry = () => { next = Math.min(next, Date.now() + IDLE_TAB_RETRY_MS); };
    for (const accountId of accounts()) {
      if (stopping()) break;
      const configured = (made.settings(accountId).get('agentTabs') as {closeAfterIdleMinutes?: number} | undefined)?.closeAfterIdleMinutes ?? 15;
      const minutes = Number.isFinite(configured) && configured >= 0 ? configured : 15;
      // SQLite stores the last update in whole seconds. Wait through the end of that second.
      const deadline = (updated: number) => (updated + 1) * 1000 + minutes * 60_000;
      const database = made.stateDb(accountId).$client;
      const quiet = database.prepare(`SELECT s.id, s.updated_at AS updated FROM sessions s
        WHERE s.status IN ('idle', 'interrupted', 'aborted', 'errored')
        AND (s.id IN (SELECT value FROM json_each(?)) OR s.id IN (SELECT session_id FROM session_tabs WHERE ownership = 'owned'))`)
        .all(JSON.stringify(computer?.ownedBrowserChats(accountId) ?? [])) as {id: string; updated: number}[];
      for (const {id, updated} of quiet) {
        if (stopping()) return next;
        const due = deadline(updated);
        if (due > Date.now()) {
          next = Math.min(next, due);
          continue;
        }
        try {
          // Another chat's browser close can yield. Recheck this one just before dispatch.
          const current = database.prepare(`SELECT browser_binding AS binding, updated_at AS updated FROM sessions
            WHERE id = ? AND status IN ('idle', 'interrupted', 'aborted', 'errored')`).get(id) as {binding: string | null; updated: number} | undefined;
          if (!current) continue;
          const currentDue = deadline(current.updated);
          if (currentDue > Date.now()) {
            next = Math.min(next, currentDue);
            continue;
          }
          if (live(accountId, id)) {
            retry();
            continue;
          }
          const {binding} = current;
          const route = binding ? JSON.parse(binding) as TabBinding : null;
          if (!await closeChatTabs(accountId, id, route, tabs.list(accountId, id).filter(tab => tab.ownership === 'owned'))) retry();
        } catch (error) {
          logger.warn('[SessionLifecycle] Idle tab cleanup will retry', {accountId, sessionId: id, error});
          retry();
        }
      }
    }
    return next;
  }
  const idleTabs = scheduleIdleTabs({timer: producers.timer, stopping, scan: checkIdleTabs});
  const flushIdleTabs = idleTabs.flush;

  // 13.1: a report wakes an idle starter when it says to; otherwise it is steered into a running turn, else kept in the
  // starter's transcript for its next one.
  // The store's view this code reads, checked against the store (no cast).
  const chatStore: {listAllMessageRows(accountId: number, id: string): Promise<{msg: Record<string, unknown>}[]>;
    appendMessage(accountId: number, id: string, message: unknown): void} = store;
  const loadCoderReports = async () => (await import('../engine/coder-reports.ts')).createCoderReports({
    get: (accountId, id) => store.get(accountId, id) as never,
    update: (accountId, id, fields) => store.update(accountId, id, fields),
    transcript: async (accountId, id) => (await chatStore.listAllMessageRows(accountId, id)).map(row => row.msg),
    async send(accountId, starterId, message, wake) {
      if (wake || currentServer()?.isRunning(accountId, starterId)) await (await ensureServer()).server.steer(accountId, starterId, message as never);
      else chatStore.appendMessage(accountId, starterId, message);
    },
    whenRecovered: accountId => daemon.whenRecovered(accountId),
    admitted: () => !producers.closing && !daemon.shuttingDown,
    later: (work, ms) => void producers.timer(work, ms),
    log: (message, fields) => logger.warn(message, fields),
  });

  const settleWorkflows = (accountId: number, coders: ReturnType<typeof store.listCoders>, formatRestarted: (runId: string) => string) => {
    const notices: {chatId: string; runId: string; checkpoint?: SavedWorkflow['checkpoint']}[] = [];
    for (const coder of coders) {
      const coding = coder.toolState?.coder as {workflows?: Record<string, SavedWorkflow>} | undefined;
      if (!coding?.workflows || !Object.keys(coding.workflows).length) continue;
      for (const [runId, run] of Object.entries(coding.workflows)) {
        for (const taskId of run.taskIds ?? []) if (['running', 'suspended'].includes(String((store.get(accountId, taskId) as {status?: string} | undefined)?.status)))
          store.update(accountId, taskId, {status: 'interrupted', suspension: null});
        if (run.background) notices.push({chatId: coder.id, runId, ...(run.checkpoint ? {checkpoint: run.checkpoint} : {})});
        const held = (store.get(accountId, coder.id) as {status?: string; suspension?: {kind?: string; resolvedAt?: string; request?: {source?: {taskId?: string}}} | null} | undefined);
        if (!run.background && held?.status === 'suspended' && held.suspension?.kind === 'approval' && !held.suspension.resolvedAt && (run.taskIds ?? []).includes(held.suspension.request?.source?.taskId ?? ''))
          store.update(accountId, coder.id, {suspension: {...held.suspension, error: formatRestarted(runId), resolvedAt: new Date().toISOString()}});
      }
      store.update(accountId, coder.id, {toolState: {...coder.toolState, coder: {...coding, workflows: {}}}});
    }
    return notices;
  };
  const reconciled = new Set<string>(), reconciling = new Map<string, Promise<void>>();
  const ORPHAN_TAB_CLOSE_RETRY_MS = 2000;
  type TabRow = {id: string; chatId: string; targetId: string; data: string; binding: string | null; activeTab: string | null};
  const rowsOf = (accountId: number, profileId: string) => (made.stateDb(accountId).$client
    .prepare(`SELECT t.id, t.session_id AS chatId, t.target_id AS targetId, t.data, s.browser_binding AS binding, s.active_tab_target_id AS activeTab
      FROM session_tabs t JOIN sessions s ON s.id = t.session_id`).all() as TabRow[])
    .filter(row => (JSON.parse(row.binding ?? 'null') as {profileId?: string} | null)?.profileId === profileId);
  async function reconcileSessionTabs({accountId, profileId, browserMode}: {accountId: number; profileId: string; browserMode: 'default' | 'incognito'}) {
    const route = {accountId, profileId, browserMode};
    const snapshot = rowsOf(accountId, profileId);
    const clear = () => daemon.bridge.runCommand({method: 'Aux.clearAiTabsGroup', params: {keepTargetIds: rowsOf(accountId, profileId).map(row => row.targetId)}}, route as never);
    await clear();
    await new Promise(resolve => setTimeout(resolve, ORPHAN_TAB_CLOSE_RETRY_MS));
    await clear();
    const {items = []} = await daemon.bridge.runCommand({method: 'Aux.listTabs', params: {accountId}}, route as never) as {items?: {targetId?: string}[]};
    const open = new Set(items.map(item => item.targetId));
    const detached = snapshot.filter(row => ((JSON.parse(row.binding ?? 'null') as {browserMode?: string} | null)?.browserMode ?? 'default') === browserMode && !open.has(row.targetId));
    const byChat = Map.groupBy(detached, row => row.chatId);
    const detachedTabsText = byChat.size ? (await import('../prompts/conversion.ts')).detachedTabsText : undefined;
    for (const [chatId, rows] of byChat) {
      for (const row of rows) tabs.remove(accountId, row.id);
      const chat = store.get(accountId, chatId) as {activeTabTargetId?: string | null} | undefined;
      if (chat?.activeTabTargetId && !open.has(chat.activeTabTargetId)) store.update(accountId, chatId, {activeTabTargetId: null});
      const list = rows.map(row => {
        let data: {title?: string; url?: string} = {};
        try {
          data = JSON.parse(row.data);
        } catch {}
        return `${data.title || 'Unknown'} (${data.url ?? ''})`;
      }).join(', ');
      store.appendMessage(accountId, chatId,
        {role: 'system-message', kind: 'recovery', content: detachedTabsText!(list), metadata: {}, timestamp: Date.now()});
    }
    if (detached.length) logger.debug?.(`removed ${detached.length} detached tab(s) for account ${accountId}`);
    await flushIdleTabs();
  }
  const reconcile = (route: {accountId: number; profileId: string; browserMode: 'default' | 'incognito'}) => {
    const key = `${route.accountId}:${route.profileId}`;
    if (reconciled.has(key)) return Promise.resolve();
    let running = reconciling.get(key);
    if (!running) reconciling.set(key, running = reconcileSessionTabs(route).then(() => void reconciled.add(key), error => {
      logger.warn('[SessionLifecycle] Session tab reconciliation skipped', {accountId: route.accountId, profileId: route.profileId, error});
    }).finally(() => reconciling.delete(key)));
    return running;
  };

  daemon.lifecycle = {
    sessions: store,
    recoverRuns: async accountId => (await ensureServer()).server.recoverInterruptedRuns(accountId),
    waitForIdle: async (accountId, chatId) => {
      await (await settledAgentServer(daemon))?.waitForIdle(accountId, chatId);
    },
    purgeEphemeral,
    flushIdleTabs,
    reconcileTabs: reconcile,
    EventPollClient,
  };
  const isNative = !!nativeBinding();
  if (!daemon.historySearch) {
    const helpers = isNative ? undefined : await import('../history/helpers.ts');
    daemon.historySearch = {
      ...(helpers as typeof import('../history/helpers.ts')),
      async runSeeded(cases) {
        await ensureServer();
        return daemon.historySearch!.runSeeded(cases);
      },
    };
  }
  daemon.agentTools ??= {
    async createChat(accountId, options) {
      await ensureServer();
      return daemon.agentTools!.createChat(accountId, options);
    },
    async toolsOf(accountId, chatId) {
      await ensureServer();
      return daemon.agentTools!.toolsOf(accountId, chatId);
    },
    formatAgentList,
    async settled(accountId) {
      await ensureServer();
      return daemon.agentTools!.settled(accountId);
    },
  };
  if (!Object.prototype.hasOwnProperty.call(daemon, 'channels')) {
    let channelHook: Daemon['channels'];
    Object.defineProperty(daemon, 'channels', {
      configurable: true,
      enumerable: false,
      get() {
        if (!channelHook && !daemon.shuttingDown) void ensureServer().catch(() => {});
        return channelHook;
      },
      set(value: Daemon['channels']) {
        channelHook = value;
      },
    });
  }
  // Register before recovery can yield, including profiles that connected while the lifecycle loaded.
  if (tabReconciliation && daemon.bridge.onConnect) {
    producers.subscribe<Parameters<typeof reconcile>[0]>(listener => {
      const stop = daemon.bridge.onConnect!(listener);
      for (const accountId of accounts()) {
        for (const mode of ['default', 'incognito'] as const) {
          for (const route of daemon.bridge.listConnectedProfiles(accountId, mode)) listener(route);
        }
      }
      return stop;
    }, async route => {
      await daemon.whenRecovered(route.accountId);
      if (!stopping()) await reconcile(route);
    });
  }
  built();

  // 8.1, as one piece of managed work: every account at once, each recovering its interrupted runs.
  // When an account has no running/suspended chats, no active goals, and no coder work, skip loading
  // the agent server (`pi-ai`, MCP SDK, tools) at boot and initialize it on first chat/agent demand.
  await producers.run(async () => {
    const failures: unknown[] = [];
    await Promise.all(accounts().map(async accountId => {
      let notices: ReturnType<typeof settleWorkflows> = [];
      let coders: ReturnType<typeof store.listCoders> = [];
      let formatWorkflowRestarted: ((runId: string) => string) | undefined;
      try {
        await ensureRoutineDeviceAsync(made.settings(accountId)).catch(error =>
          logger.warn('[RoutineScheduler] The local routine device could not be initialized', {accountId, error}));
        const database = made.stateDb(accountId).$client;
        if (database.prepare(HAS_CODER_WORK).get()) coders = store.listCoders(accountId);
        const hasWorkflows = coders.some((coder: {toolState?: Record<string, unknown> | null}) => Object.keys((coder.toolState?.coder as {workflows?: object} | undefined)?.workflows ?? {}).length);
        if (hasWorkflows) {
          formatWorkflowRestarted = (await import('../engine/workflow.ts')).workflowRestarted;
          notices = settleWorkflows(accountId, coders, formatWorkflowRestarted);
        }
        const hasAutomations = coders.some((coder: {toolState?: Record<string, unknown> | null}) =>
          ((coder.toolState?.coder as {automations?: unknown[]} | undefined)?.automations?.length ?? 0) > 0);
        const hasRecovery = !!database.prepare(AGENT_RECOVERY_WORK).get();
        if (hasAutomations || hasRecovery) {
          const {server, automations} = await ensureServer();
          // Step 7: each coding chat's saved automations armed again.
          if (hasAutomations) automations?.rearm(accountId, coders);
          if (hasRecovery) {
            await server.recoverInterruptedRuns(accountId);
            await server.recoverSuspended(accountId);
          }
        }
      } catch (error) {
        logger.warn(`[SessionLifecycle] Run recovery failed (account ${accountId})`, {error});
      } finally {
        daemon.markRecovered(accountId);
      }
      if (notices.length) {
        const [{server}, {workflowRestarted}] = await Promise.all([ensureServer(), formatWorkflowRestarted ? Promise.resolve({workflowRestarted: formatWorkflowRestarted}) : import('../engine/workflow.ts')]);
        for (const {chatId, runId, checkpoint} of notices) {
          if (checkpoint) {
            try {
              await server.resumeWorkflowCheckpoint(accountId, chatId, checkpoint);
              continue;
            } catch (error) {
              logger.warn('[Workflow] The saved run could not be resumed', {accountId, chatId, error});
            }
          }
          await server.steer(accountId, chatId, {role: 'system-message', kind: 'workflow', content: workflowRestarted(runId),
            metadata: {runId, status: 'interrupted'}, timestamp: Date.now()} as never).catch(error => logger.warn('[Workflow] The interrupted run could not be reported', {accountId, chatId, error}));
        }
      }
      if (!producers.closing && coders.some((coder: {toolState?: Record<string, unknown> | null}) => (coder.toolState?.coder as {pendingReports?: unknown[]} | undefined)?.pendingReports?.length))
        await (await loadCoderReports()).resumeAll(accountId, coders);
    }).map(work => work.catch(error => void failures.push(error))));
    if (failures.length) throw new AggregateError(failures, 'Aux session recovery failed');
  }).finally(() => daemon.markRecovered());
  // 8.5: shutdown begun meanwhile stops here.
  if (daemon.shuttingDown || producers.closing) return;

  const startBackgroundServices = async () => {
    if (daemon.shuttingDown || producers.closing) return;
    if (!startupPruned.has(daemon) && isNative) {
      startupPruned.add(daemon);
      if (existsSync(path.join(daemon.config.controlHome, 'cache', 'dev-servers.json')))
        void daemon.api().then(api => api.warm(['code'])).catch(error => logger.warn('[code] dev servers left running were not ended', {error}));
      const hasCliSessions = existsSync(path.join(daemon.config.controlHome, 'agent-shared', 'provider-cli-sessions.json')) || existsSync(daemon.config.agentCliRunRoot);
      const hasChatFolders = existsSync(daemon.config.chatFolders);
      if (hasCliSessions || hasChatFolders) {
        void (async () => {
          const ids = daemon.data.accounts.allAccountIds();
          if (!ids.every(accountId => existsSync(daemon.data.paths.stateDb(accountId)))) return;
          if (hasCliSessions) {
            const liveIds = ids.flatMap(accountId => (made.stateDb(accountId).$client.prepare('SELECT id FROM sessions').all() as {id: string}[]).map(row => row.id));
            const cli = await (await import('../namespaces/models.ts')).providerCli(daemon);
            await cli.keepChats(liveIds);
          }
          if (hasChatFolders) {
            const worksIn = new Set(ids.flatMap(accountId => (made.stateDb(accountId).$client.prepare('SELECT cwd FROM sessions').all() as {cwd: string}[]).map(row => row.cwd)));
            const swept = (await import('../namespaces/chat-folders.ts')).chatFolders(daemon, made).sweep(worksIn);
            if (swept.length) logger.info('[chat-folders] empty chat folders removed', {count: swept.length});
          }
        })().catch(error => logger.warn('[provider-cli] kept CLI sessions were not pruned', {error}));
      }
    }

    // 8.2, every 5 minutes: the ephemeral purge. Each failure waits for the next round.
    producers.timer(() => purgeEphemeral().catch(() => {}), SWEEP_MS, true);
    for (const event of ['session:tabs-updated', 'session:status-changed', 'session:deleted'])
      producers.subscribe(listener => daemon.bus.on(event, listener), idleTabs.changed);
    producers.subscribe<{data?: {key?: string}}>(listener => daemon.bus.on('settings:changed', listener), ({data}) => {
      if (data?.key === 'agentTabs') idleTabs.changed();
    });
    producers.subscribe<number[]>(listener => daemon.data.accounts.onChange(listener), idleTabs.changed);
    idleTabs.changed();

    const routineRuntime = (await import('../namespaces/routines.ts')).routineStore(daemon, made);
    routineRuntime.store.startRoutineScheduler();
    routineRuntime.startProactive();
    // Dormant accounts have no Widgets database. The first save starts its own schedule.
    if (accounts().some(id => existsSync(path.join(daemon.data.paths.accountRoot(id), 'widgets.db')))) {
      (await import('../namespaces/widgets.ts')).widgets(daemon, made);
    }
    const {reconcileContextAwareness} = await import('../context-awareness/capture-runtime.ts');
    await reconcileContextAwareness(daemon, made).catch(error => logger.warn('[ContextAwareness] Capture did not start', {error}));
    let currentAccount = daemon.data.accounts.getCurrentAccountId();
    producers.subscribe<number[]>(listener => daemon.data.accounts.onChange(listener), () => {
      const now = daemon.data.accounts.getCurrentAccountId();
      if (now === currentAccount) return;
      currentAccount = now;
      return reconcileContextAwareness(daemon, made);
    });
    if (contextAwarenessPasses) {
      const [retention, comprehension] = await Promise.all([import('../context-awareness/retention.ts'), import('../context-awareness/comprehension.ts')]);
      retention.startContextAwarenessRetention(daemon, async () => made);
      comprehension.startContextAwarenessComprehension(daemon, async () => made, async () => comprehension.comprehensionHelpers(daemon, made));
    }
    const sync = await (await import('../namespaces/sync.ts')).agentSync(daemon, made);
    sync.start();
    // `drive`: agent files pulled, routines excluded (8.4a).
    onAuxEvent(daemon, 'drive', accountId => sync.enabled(accountId) ? sync.pass(accountId, {push: false}) : Promise.resolve());
    const chatSync = await (await import('../namespaces/sync.ts')).chatSync(daemon, made);
    await (await import('../namespaces/sync.ts')).startOrganizationSync(daemon, made);
    await (await import('../namespaces/collections.ts')).startCollections(daemon, made);
    await (await import('../namespaces/live-folders.ts')).startLiveFolders(daemon, made);
    onAuxEvent(daemon, 'sessions', accountId => sync.enabled(accountId) ? chatSync.discover(accountId) : Promise.resolve());
    // 8.4's devices, user settings and routines (8.4a).
    const {routines, service} = await serviceRefreshes(daemon, made);
    onAuxEvent(daemon, 'devices', accountId => service.devices(accountId));
    onAuxEvent(daemon, 'sync', accountId => service.userSettings(accountId));
    onAuxEvent(daemon, 'routines', accountId => routines.syncRoutines(accountId, () => true, false));
    onAuxEvent(daemon, 'routine:', (accountId, event) => routines.refreshRoutine(accountId, String(event.payload?.routineId ?? '')));
    (await import('../namespaces/remote-control.ts')).remoteControl(daemon, made).start();
    // Open pages that show an account follow its changes on this Mac (lifecycle/account-events.ts).
    const {followAccountChanges} = await import('./account-events.ts');
    managedProducers(daemon).subscribe<number>(listener => followAccountChanges(daemon.data.accounts, listener), accountId => void daemon.bus.emit('account:updated', {accountId}));
    try {
      startEventPoll(daemon, made);
    } catch (error) {
      logger.warn('[Events] Subscription startup failed', {error});
    }
  };

  if (deferBackground) {
    deferBackground(() => {
      if (daemon.shuttingDown || producers.closing) return;
      void producers.run(startBackgroundServices).catch(error => logger.warn('[Lifecycle] Background startup failed', {error}));
    });
  } else {
    await startBackgroundServices();
  }
}

/** The service events' refreshes (8.4, 8.4a) on this daemon's agent sync, routine sync and cloud account; exported so the
 * wiring test sees the deps they are made with. */
export async function serviceRefreshes(daemon: Daemon, made: Bindings) {
  const [{cloudAccount}, {serviceEventRefreshes}, {agentSync}, {routineSync}] = await Promise.all([import('../auth/cloud.ts'), import('./service-events.ts'),
    import('../namespaces/sync.ts'), import('../namespaces/routines.ts')]);
  const sync = await agentSync(daemon, made), routines = routineSync(daemon, made), account = cloudAccount(daemon, made);
  const service = serviceEventRefreshes(daemon, {authenticated: (accountId, method, target) => account.authenticated(accountId, method, target),
    settings: accountId => made.settings(accountId) as never, sync, routines, registration: accountId => account.registration(accountId)});
  return {routines, service};
}

/** 8.4: one poller per signed-in cloud account, following every account's sign-in changes. */
function startEventPoll(daemon: Daemon, bindings: Bindings) {
  const {accounts} = daemon.data, producers = managedProducers(daemon), refresh = eventRefreshes(daemon, bindings);
  const pollers = new Map<number, {identity: string; client: EventPollClient}>();
  const identityOf = (id: number) => {
    const account = accounts.getAccount(id);
    return account?.mode === 'cloud' && (account.authStatus ?? 'active') === 'active' && account.userId && accounts.getSession(id)
      ? `${account.userId}:${account.createdAt}:${account.incarnationId}` : undefined;
  };
  const reconcile = async () => {
    const {cloudAccount} = await import('../auth/cloud.ts'), cloud = cloudAccount(daemon, bindings);
    const ids = new Set([...pollers.keys(), ...accounts.getAll().accounts.map(account => account.id)]);
    for (const id of ids) {
      const identity = identityOf(id), current = pollers.get(id);
      if (current?.identity === identity) continue;
      if (current) {
        pollers.delete(id);
        void current.client.stop();
      }
      if (!identity || producers.closing) continue;
      const client: EventPollClient = new EventPollClient({
        baseUrl: SERVICE_API, isCurrent: () => pollers.get(id)?.client === client,
        accessToken: () => cloud.accessTokenForRequest(id),
        onReady: () => refresh.ready(id),
        onError: error => daemon.logger.warn('[Events] Poll failed', {accountId: id, error: error.message}),
        registerStop: stop => daemon.boundary.registerProducerStop(stop),
      });
      pollers.set(id, {identity, client});
      client.subscribe(POLLED_TOPICS, event => refresh.event(id, event));
      client.start();
    }
  };
  void producers.run(reconcile).catch(error => daemon.logger.warn('[Events] Subscription startup failed', {error}));
  producers.subscribe<number[]>(listener => accounts.onChange(listener), reconcile);
}

/** What each event refreshes (8.4), per key (refresh-keys.ts: the debounce, one at a time, the back-off of a failing key).
 * Each refresh is managed work. The account's own refresh is here; the others are their owners', registered with
 * `onAuxEvent`. */
function eventRefreshes(daemon: Daemon, bindings: Bindings) {
  const producers = managedProducers(daemon), lastUser = new Map<number, string>();
  const handlers: Record<string, (accountId: number, event: AuxEvent) => Promise<unknown>> = {
    async account(accountId) {
      const {cloudAccount} = await import('../auth/cloud.ts'), user = await cloudAccount(daemon, bindings).fetchCurrentUser(accountId), text = JSON.stringify(user);
      if (lastUser.get(accountId) !== text) {
        lastUser.set(accountId, text);
        await daemon.bus.emit('account:updated', {accountId, user: user as never});
      }
    },
  };
  // 8.4a's keys: the user-settings event is `sync`; a routine's own change is `routine:<id>`.
  const KEY_OF: Record<string, string> = {'account.updated': 'account', 'devices.changed': 'devices', 'devices.removed': 'devices', 'drive.files-changed': 'drive',
    'drive.projects-changed': 'drive', 'sessions.changed': 'sessions', 'routines.invalidated': 'routines', 'routines.changed': 'routines', 'routines.removed': 'routines',
    'user-settings.updated': 'sync'};
  const keyOf = (event: AuxEvent) => {
    const routineId = event.payload?.routineId;
    return (event.type === 'routines.changed' || event.type === 'routines.removed') && typeof routineId === 'string' && routineId ? `routine:${routineId}` : KEY_OF[event.type];
  };
  const keys = createRefreshKeys({
    timer: (fire, ms) => producers.timer(fire, ms), isClosing: () => producers.closing,
    handler: key => handlers[key] ?? ownerHandler(daemon, key.startsWith('routine:') ? 'routine:' : key),
    warn: (message, fields) => daemon.logger.warn(message, fields), info: (message, fields) => daemon.logger.info(message, fields),
  });
  return {
    event(accountId: number, event: AuxEvent) {
      const key = keyOf(event);
      if (key) keys.event(accountId, key, event);
    },
    ready: keys.ready,
  };
}

const owners = new WeakMap<Daemon, Map<string, (accountId: number, event: AuxEvent) => Promise<unknown>>>();
export function onAuxEvent(daemon: Daemon, key: string, refresh: (accountId: number, event: AuxEvent) => Promise<unknown>) {
  (owners.get(daemon) ?? owners.set(daemon, new Map()).get(daemon)!).set(key, refresh);
}
const ownerHandler = (daemon: Daemon, key: string) => owners.get(daemon)?.get(key);
