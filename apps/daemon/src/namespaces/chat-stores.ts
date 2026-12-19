// The chat stores, one each per daemon: Aux's chat store (vendor/aux-daemon/stores/sessions.mjs) on this data layer, with
// Aux's transcript store under it and the helpers of data/session-helpers.ts; and Aux's recent-chats store
// (stores/recentSessions.mjs: the Library's feed and full-text search) over it. Every namespace that makes, lists or
// changes chats uses them.
import {createHash} from 'node:crypto';
import {isCanonicalId} from '../../../../vendor/aux-daemon/stores/organizationSyncMerge.mjs';
import path from 'node:path';
import {eq, getTableColumns, sql} from 'drizzle-orm';
import {createProjectStore, createRecentSessionsStore, createSessionStoreModule, createTranscriptStore} from '../aux-modules.ts';
import {isRetiredModelChoice} from '../models/selection.ts';
import {isNamedCodex} from '../provider-cli/codex-logins.mjs';
import {projectModelPolicyOf, requireProjectProvider, selectProjectModel} from '../models/project-models.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {chatOwner} from '../chat-space.ts';
import {codexImageReceipts} from '../data/codex-image-receipts.ts';
import {projectTurnActivity} from '../data/turn-activity.ts';
import * as helpers from '../data/session-helpers.ts';
import {SessionTable, SessionTurnTable} from '../data/schema/state.ts';
import {createSessionTabs} from '../browser/tabs.ts';
import {mergePermissionConfig, createPermissions} from '../engine/permissions.ts';
import {createProviderCommitBatch, type ProviderCommitBatch} from '../data/commit-batch.ts';
import {liveSurfaces} from './ui-attention.ts';
import {FileJsonStoreBackend} from '../data/json-file.ts';
import type {ThreadLifecycleFile} from '../lifecycle/thread-lifecycle.ts';

/** Aux's chat store: the methods stores/sessions.mjs defines (their shapes inferred from it), with these four typed here. */
type Store = Omit<ReturnType<typeof createSessionStoreModule>, 'get' | 'insert' | 'update' | 'remove' | 'listAllMessageRows' | 'appendMessage'> & {
  /** Appends a row. A person's message answers once its turn's checkpoint is recorded (below), unless `{asyncCheckpoint: true}`
   * lets the engine overlap checkpoint capture with LLM TTFT and join via `awaitTurnCheckpoint` before the first mutating tool. */
  appendMessage(accountId: number, sessionId: string, message: Parameters<ReturnType<typeof createSessionStoreModule>['appendMessage']>[2], options?: {asyncCheckpoint?: boolean; batched?: boolean}): string | Promise<string>;
  /** Every transcript row of the chat, oldest first; `{keep: false}` for a one-off read that keeps no parsed copy. */
  listAllMessageRows(accountId: number, sessionId: string, options?: {keep?: boolean}): Promise<{id: string; msg: Record<string, unknown>}[]>;
  get(accountId: number, sessionId: string): ChatRow | undefined;
  insert(accountId: number, options: Record<string, unknown>): ChatRow;
  update(accountId: number, sessionId: string, changes: Record<string, unknown>): unknown;
  /** The chat and the chats below it by `parent_id`, deepest first, the chat last. */
  lineage(accountId: number, sessionId: string): string[];
  /** Deletes the chat and its lineage: the ids removed. */
  remove(accountId: number, sessionId: string): string[];
};
export interface ChatRow {
  id: string;
  createdAt: Date;
  cwd: string;
  incognito: boolean;
  ephemeral: boolean;
  browserBinding: unknown;
  status?: string;
  [key: string]: unknown;
}
export type SessionStore = Store;

const made = new WeakMap<Daemon, Store>();
const commitBatches = new WeakMap<Daemon, Map<number, ProviderCommitBatch>>();
const pendingCheckpoints = new WeakMap<Daemon, Map<string, Promise<unknown>>>();

/** Joins a cold-start background checkpoint (including lazy `api.warm(['code'])`) before a mutating tool executes. */
export async function awaitPendingTurnCheckpoint(daemon: Daemon, accountId: number, sessionId: string, timeoutMs = 10_000): Promise<void> {
  const pending = pendingCheckpoints.get(daemon)?.get(`${accountId}:${sessionId}`);
  if (!pending) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pending,
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Shared per-account SQLite commit batcher (coalesces <=64 concurrent subagent commits into 1 transaction,
 * prioritizing active visible threads reported by `uiAttention`). Flushes cleanly on daemon stop. */
export function commitBatchOf(daemon: Daemon, accountId: number): ProviderCommitBatch {
  let perAccount = commitBatches.get(daemon);
  if (!perAccount) {
    perAccount = new Map();
    commitBatches.set(daemon, perAccount);
    daemon.onStop('provider-cli', () => {
      const batches = [...(commitBatches.get(daemon)?.values() ?? [])];
      for (const batch of batches) batch.flushNow();
    });
  }
  let batch = perAccount.get(accountId);
  if (!batch) {
    batch = createProviderCommitBatch({
      sqlite: daemon.data.stateSqlite(accountId),
      isActiveVisible: sessionId => liveSurfaces(daemon, accountId).some(surface => (surface.focused || surface.visible) && surface.sessionId === sessionId),
    });
    perAccount.set(accountId, batch);
  }
  return batch;
}
type Transcript = {
  rewrite(session: object, rows: {id: string; msg: object}[]): Promise<Map<string, string>>;
  rewriteWithRows(session: object, rows: {id: string; msg: object}[]): {id: string; jsonlReadSize: number; msg: object}[];
  fileStamp(session: object): string;
};
const transcriptsOf = new WeakMap<Store, (accountId: number) => Transcript>();
export function chats(daemon: Daemon, bindings: Bindings): Store {
  let store = made.get(daemon);
  if (store) return store;
  const {paths} = daemon.data;
  const Transcripts = createTranscriptStore(bindings) as new (accountId: number) => object;
  const transcripts = new Map<number, object>();
  const permissions = createPermissions({controlHome: daemon.config.controlHome, taskHome: daemon.config.taskHome});
  const folders = helpers.sessionFolders(accountId => path.join(paths.accountRoot(accountId), 'sessions'), work => daemon.boundary.sync(work));
  const {operators} = bindings.stores.sessions;
  const {activityMessages: _activity, ...latestTurnColumns} = getTableColumns(helpers.LatestSessionTurnTable);
  const turnColumns = getTableColumns(SessionTurnTable);
  const {activityMessages: _turnActivity, ...turnOverviewColumns} = turnColumns;
  const sessions = {
    tables: {...bindings.stores.sessions.tables, LatestSessionTurnTable: helpers.LatestSessionTurnTable, SessionRoutineTable: helpers.SessionRoutineTable},
    operators,
    sessionMessageStore: (accountId: number) => transcripts.get(accountId) ?? transcripts.set(accountId, new Transcripts(accountId)).get(accountId)!,
    EventBus: daemon.bus, ProjectStore: createProjectStore(bindings), settings: bindings.settings,
    getAccountTaskRoot: paths.accountTaskRoot, getSessionTaskDir: ({id}: {id: string}, accountId: number) => path.join(paths.accountTaskRoot(accountId), 'sessions', id),
    ...folders,
    sessionIdSchema: bindings.schema('sessionIdSchema'), sessionRuntimeConfigSchema: bindings.schema('sessionRuntimeConfigSchema'), createdRoutineResultSchema: bindings.schema('createdRoutineResultSchema'),
    mergePermissionConfig, permissionForMode: permissions.permissionForMode,
    defaultContextWindow: helpers.DEFAULT_SESSION_CONTEXT_WINDOW, createDefaultToolState: helpers.createDefaultToolState, createDefaultTokenUsage: helpers.createDefaultTokenUsage,
    trackExecutionStatusChange: helpers.trackExecutionStatusChange, hasLiveTodoState: helpers.hasLiveTodoState, terminalStatuses: helpers.TERMINAL_STATUSES,
    isSessionUnread: helpers.isSessionUnread, isEphemeralPurgePending: helpers.isEphemeralPurgePending, purgeLeaseKey: helpers.purgeLeaseKey, ephemeralPurgeLeases: new Set<string>(),
    readAtAfterLatestUpdatedAt: helpers.readAtAfterLatestUpdatedAt, textContent: helpers.textContent, buildMessageKey: helpers.buildMessageKey, getCitationSources: helpers.getCitationSources,
    resolveCompactionFirstKeptEntryId: helpers.resolveCompactionFirstKeptEntryId, sessionListColumns: helpers.sessionListColumns, sessionListOrderBy: helpers.sessionListOrderBy,
    formatRoutineSchedule: helpers.formatRoutineSchedule, codexImageReceipts, latestTurnColumns, turnColumns, turnOverviewColumns, projectTurnActivity,
    async forgetComputerHistory(accountId: number, sessionId: string) {
      const [{loadedComputerTools}, {forgetReplSeen}] = await Promise.all([
        import('../computer/tools.ts'),
        import('../repl/session.ts'),
      ]);
      forgetReplSeen(accountId, sessionId);
      const computer = await loadedComputerTools(daemon);
      computer?.forgetSeen(accountId, sessionId);
    },
    updateLatestCompactionOffset: (accountId: number, sessionId: string, rows: Parameters<typeof helpers.latestCompactionOffset>[0]) => {
      bindings.stateDb(accountId).update(SessionTable).set({latestCompactionMessageOffset: helpers.latestCompactionOffset(rows)}).where(eq(SessionTable.id, sessionId)).run();
    },
    buildSessionTurnInserts: bindings.stores.sessions.buildSessionTurnInserts, normalizeSessionTurnProjection: bindings.stores.sessions.normalizeSessionTurnProjection,
    updateOpenSessionTurnForNewMessage: bindings.stores.sessions.updateOpenSessionTurnForNewMessage,
    // Chat backup is sync/chats.ts's: it hears session:created, :updated and :deleted on the bus (namespaces/sync.ts), so
    // the store queues nothing itself.
    cloudQueueSessionBackup: () => {}, cloudQueueSessionDelete: () => {},
  };
  store = createSessionStoreModule({stateDb: bindings.stateDb, stores: {sessions}}) satisfies Store;
  transcriptsOf.set(store, sessions.sessionMessageStore as (accountId: number) => Transcript);
  // New chats and delegated sessions resolve a Project's default before the account default.
  const insert = store.insert.bind(store);
  store.insert = (accountId, options) => {
    const parent = typeof options.parentId === 'string' ? store.get(accountId, options.parentId) : undefined;
    return insert(accountId, {...options, model: selectProjectModel(bindings, accountId, parent ? parent.projectId : options.projectId, options.model)});
  };
  const update = store.update.bind(store);
  store.update = (accountId, id, changes) => {
    const {historyTransferFrom, ...fields} = changes;
    if (fields.model === undefined && fields.projectId === undefined) return update(accountId, id, fields);
    const before = store.get(accountId, id), projectId = changes.projectId === undefined ? before?.projectId : changes.projectId;
    const model = isRetiredModelChoice(fields.model) ? selectProjectModel(bindings, accountId, projectId) : fields.model;
    const prior = (before?.model as {provider?: string} | null)?.provider, selected = (model as {provider?: string} | null)?.provider;
    if (historyTransferFrom !== undefined && historyTransferFrom !== prior) throw Error('The chat’s provider changed. Choose the connection again.');
    if (selected && selected !== prior && (isNamedCodex(prior) || isNamedCodex(selected))) {
      if (before?.status === 'running' || before?.status === 'suspended') throw Error('Finish the current turn before changing the Codex connection.');
      if (prior && historyTransferFrom !== prior && store.getLatestTurn(accountId, id)) throw Error('Confirm sending the chat history to the new provider connection.');
    }
    requireProjectProvider(projectModelPolicyOf(bindings, accountId, projectId), model ?? before?.model);
    return update(accountId, id, {...fields, ...(model === undefined ? {} : {model})});
  };
  // A turn's checkpoint (code.md: This turn, Restore, Rewind) is the workspace as the person's message found it, so it is
  // recorded before the run goes on to its first model or tool call: the engine awaits what its store's append answers.
  // Aux's code module takes it, loaded here if no page has asked `code` for anything yet (namespaces load on first use, and
  // a message added before that was heard by nobody: such a turn had no checkpoint, so no This turn and no Restore). The
  // row is written first and at once, as every other caller expects; a failure is logged and never the append's.
  const append = store.appendMessage.bind(store) as (...args: Parameters<Store['appendMessage']>) => string;
  type Code = {
    startTurnCheckpoint?(message: {accountId: number; sessionId: string; messageId?: string; trigger?: string}): {started: boolean; promise: Promise<unknown>} | Promise<unknown> | void;
    awaitTurnCheckpoint?(accountId: number, sessionId: string, options?: {timeoutMs?: number}): Promise<unknown>;
    turnCaptured?(message: {accountId: number; sessionId: string; messageId: string; messageRole: string}): Promise<unknown>;
  };
  const checkpointPromiseOf = (started: ReturnType<NonNullable<Code['startTurnCheckpoint']>>) =>
    started && typeof started === 'object' && 'promise' in started ? started.promise : Promise.resolve(started);
  const finishCheckpoint = (accountId: number, sessionId: string, message: unknown, messageId: string, asyncCheckpoint: boolean): string | Promise<string> => {
    if ((message as {role?: string} | undefined)?.role !== 'user') return messageId;
    // Engine turns pass `asyncCheckpoint: true` so snapshot capture overlaps with LLM TTFT and joins in
    // `beforeToolCall` before the first local mutating tool; direct callers await completion before resolving.
    const existing = (globalThis as {__auxCode?: Code}).__auxCode;
    if (existing?.startTurnCheckpoint) {
      if (asyncCheckpoint) {
        try {
          void checkpointPromiseOf(existing.startTurnCheckpoint({accountId, sessionId, messageId, trigger: 'user'})).catch(error =>
            daemon.logger.warn('[code] the turn’s background checkpoint could not be taken', {sessionId, error}));
        } catch (error) {
          daemon.logger.warn('[code] the turn’s background checkpoint could not be started', {sessionId, error});
        }
        return messageId;
      }
      return Promise.resolve().then(() => checkpointPromiseOf(existing.startTurnCheckpoint!({accountId, sessionId, messageId, trigger: 'user'})))
        .then(() => messageId, error => (daemon.logger.warn('[code] the turn’s checkpoint could not be taken', {sessionId, error}), messageId));
    }
    const warmAndCapture = () => daemon.api().then(api => api.warm(['code'])).then(() => {
      const loadedCode = (globalThis as {__auxCode?: Code}).__auxCode;
      if (loadedCode?.startTurnCheckpoint) return checkpointPromiseOf(loadedCode.startTurnCheckpoint({accountId, sessionId, messageId, trigger: 'user'}));
      return loadedCode?.turnCaptured?.({accountId, sessionId, messageId, messageRole: 'user'});
    });
    if (asyncCheckpoint) {
      let map = pendingCheckpoints.get(daemon);
      if (!map) pendingCheckpoints.set(daemon, map = new Map());
      const ckKey = `${accountId}:${sessionId}`;
      const work = warmAndCapture()
        .catch(error => daemon.logger.warn('[code] the turn’s background checkpoint could not be taken', {sessionId, error}))
        .finally(() => { if (map.get(ckKey) === work) map.delete(ckKey); });
      map.set(ckKey, work);
      return messageId;
    }
    return warmAndCapture().then(() => messageId, error => (daemon.logger.warn('[code] the turn’s checkpoint could not be taken', {sessionId, error}), messageId));
  };
  store.appendMessage = (accountId, sessionId, message, options) => {
    const asyncCheckpoint = options?.asyncCheckpoint === true;
    if (options?.batched) {
      return commitBatchOf(daemon, accountId)
        .enqueue(sessionId, () => append(accountId, sessionId, message))
        .then(messageId => finishCheckpoint(accountId, sessionId, message, messageId, asyncCheckpoint));
    }
    const messageId = append(accountId, sessionId, message);
    return finishCheckpoint(accountId, sessionId, message, messageId, asyncCheckpoint);
  };
  // A chat whose folder moved (session:moved) lets go of the staged rewind it kept in the old folder's repository. Aux's
  // code module does that, loaded here when the chat has one with files and nothing has asked `code` for anything yet
  // (namespaces load on first use, so a move after a restart was otherwise heard by nobody and the old repository
  // kept it until the chat was deleted).
  const rewindOf = (store as unknown as {rewindState(accountId: number, sessionId: string): {rewind: {files?: boolean} | null}}).rewindState;
  daemon.bus.on('session:moved', event => {
    const data = event.data as {accountId: number; sessionId: string; from: string | null; to: string} | undefined;
    if (!data?.sessionId || !rewindOf(data.accountId, data.sessionId)?.rewind?.files) return;
    type Moved = {chatMoved?(accountId: number, sessionId: string, from: string | null, to: string): Promise<unknown>};
    const loaded = () => (globalThis as {__auxCode?: Moved}).__auxCode;
    void (loaded() ? Promise.resolve() : daemon.api().then(api => api.warm(['code'])))
      .then(() => loaded()?.chatMoved?.(data.accountId, data.sessionId, data.from, data.to))
      .catch(error => daemon.logger.warn('[code] a moved chat’s staged rewind was not let go', {sessionId: data.sessionId, error}));
  });
  made.set(daemon, store);
  return store;
}

export function compareSessionListOrder(a: ListRow, b: ListRow): number {
  const waiting = (row: ListRow) => row.status === 'suspended' && !!row.suspension && ['approval', 'ask-user-question', 'action-confirmation', 'secret-request'].includes(row.suspension.kind ?? '')
    && row.suspension.response === undefined && row.suspension.error === undefined ? 0 : 1;
  const started = (row: ListRow) => new Date(row.latestRun?.startedAt ?? row.createdAt).getTime();
  return waiting(a) - waiting(b) || started(b) - started(a) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}
interface ListRow {
  id: string;
  status?: string;
  suspension?: {kind?: string; response?: unknown; error?: unknown} | null;
  latestRun?: {startedAt?: string | Date};
  createdAt: string | Date;
  unread?: boolean;
  trigger?: {source?: string; client?: string} | null;
}
/** Whether an ephemeral chat the CLI started shows in lists: while it is running, suspended or unread. */
export const shouldSurfaceCliEphemeral = (row: ListRow) => row.status === 'running' || row.status === 'suspended' || !!row.unread;

type RecentStore = ReturnType<typeof createRecentSessionsStore>;
const recent = new WeakMap<Daemon, RecentStore>();
export function recentChats(daemon: Daemon, bindings: Bindings) {
  let made = recent.get(daemon);
  if (made) return made;
  // The account's recent and pinned lists are read again after any change to its chats, on the events Aux's module
  // refreshes its own feeds on (the module is handed these two caches and does not clear them itself).
  const cache = new Map<number, unknown>(), chatsCache = new Map<number, unknown>();
  for (const event of ['session:created', 'session:updated', 'session:deleted', 'session:tabs-updated', 'routine:changed']) daemon.bus.on(event, ({data}: {data?: {accountId?: number}}) => {
    if (data?.accountId === undefined) return;
    cache.delete(data.accountId);
    chatsCache.delete(data.accountId);
  });
  let tabStore: ReturnType<typeof createSessionTabs> | undefined;
  const tabsOf = () => tabStore ??= createSessionTabs({database: accountId => bindings.stateDb(accountId).$client, bus: daemon.bus});
  made = createRecentSessionsStore({stateDb: bindings.stateDb, stores: {recentSessions: {EventBus: daemon.bus, ProjectStore: createProjectStore(bindings), SessionStore: chats(daemon, bindings),
    hasLiveWork: (accountId: number, id: string) => loadingOrRunning(daemon, accountId, id) || liveServers.get(daemon)?.hasBackgroundWork(accountId, id),
    // The inbox's Working: a run or live processes, never a chat the engine is only loading (opening it is not work).
    hasRunningWork: (accountId: number, id: string) => !!liveServers.get(daemon)?.isRunning(accountId, id) || !!liveServers.get(daemon)?.hasBackgroundWork(accountId, id),
    cache, chatsCache, compareSessionListOrder, shouldSurfaceCliEphemeral, logger: daemon.logger, settings: bindings.settings,
    listSessionTabs: (accountId: number, sessionId: string, options?: {includeChildSessions?: boolean}) => tabsOf().list(accountId, sessionId, options)}}});
  recent.set(daemon, made);
  return made;
}

export function chatSyncStore(daemon: Daemon, bindings: Bindings): import('../sync/chats.ts').ChatStore {
  const store: Store & ChatSyncMembers = chats(daemon, bindings), transcript = transcriptsOf.get(store)!;
  const sessions = SessionTable, turns = SessionTurnTable;
  const permissions = createPermissions({controlHome: daemon.config.controlHome, taskHome: daemon.config.taskHome});
  const iso = (value: unknown) => value instanceof Date ? value.toISOString() : value === null || value === undefined ? null : String(value);
  const memorySpaceOf = (toolState: unknown) => {
    const space = (toolState as {memory?: {space?: unknown}} | undefined)?.memory?.space;
    return typeof space === 'string' && isCanonicalId(space) ? space : undefined;
  };
  const syncable = (chat: ChatRow | undefined): chat is ChatRow => !!chat && !chat.incognito && !chat.ephemeral;
  const writeTranscript = (accountId: number, chat: ChatRow, given: {id: string; msg: object}[], filesChanged: Map<string, string[]>) => {
    const rows = transcript(accountId).rewriteWithRows(chat, given);
    const database = bindings.stateDb(accountId);
    database.transaction(tx => {
      tx.delete(turns).where(eq(turns.sessionId, chat.id)).run();
      const inserts = bindings.stores.sessions.buildSessionTurnInserts(chat.id, rows as never) as {turnId: string}[];
      if (inserts.length) tx.insert(turns).values(inserts.map(insert => ({...insert, ...filesChanged.has(insert.turnId) ? {filesChanged: filesChanged.get(insert.turnId)} : {}})) as never).run();
      tx.update(sessions).set({latestCompactionMessageOffset: helpers.latestCompactionOffset(rows as never), transcriptRevision: sql`${sessions.transcriptRevision} + 1`}).where(eq(sessions.id, chat.id)).run();
    });
  };
  /** The code checkpoints of a rewritten chat follow their messages, through the code module; Rewind waits meanwhile
   * (`__auxCheckpointMoves`, set before this answers). */
  type Code = {messagesMoved?(accountId: number, sessionId: string, moves: import('../sync/chats.ts').CheckpointMoves): Promise<unknown>};
  const moves: Map<string, Promise<unknown>> = (globalThis as {__auxCheckpointMoves?: Map<string, Promise<unknown>>}).__auxCheckpointMoves ??= new Map();
  const moveCheckpoints = (accountId: number, id: string, moved: import('../sync/chats.ts').CheckpointMoves) => {
    const key = JSON.stringify([accountId, id]), after = moves.get(key) ?? Promise.resolve();
    const move: Promise<unknown> = after.catch(() => {}).then(() => daemon.api()).then(api => api.warm(['code']))
      .then(() => (globalThis as {__auxCode?: Code}).__auxCode?.messagesMoved?.(accountId, id, moved))
      .finally(() => void (moves.get(key) === move && moves.delete(key)));
    moves.set(key, move);
    return move.then(() => {});
  };
  const reloaded = (accountId: number, id: string) => {
    void loadedAgentServer(daemon)?.reloadLoadedAgentSession(accountId, id)?.catch(() => {});
    const chat = store.get(accountId, id);
    if (!chat) return;
    void daemon.bus.emit('session:updated', {accountId, sessionId: id, session: chat as never});
    void daemon.bus.emit('session:transcript-changed', {accountId, sessionId: id});
  };
  const snapshotMeta = (id: string, chat: ChatRow) => {
    const meta = chat as ChatRow & {title: string; projectId: string | null; parentId: string | null; harnessId: string; model: unknown; status: string; updatedAt: Date; readAt: Date; archivedAt: Date | null; pinnedAt: Date | null;
      trigger?: {source?: string; compare?: {id: string; index: number; plans?: boolean}} | null};
    const compare = meta.trigger?.compare, memorySpaceId = memorySpaceOf(chat.toolState);
    return {id, ...meta.trigger?.source === 'slipstream' ? {slipstream: true as const} : {}, title: meta.title, projectId: meta.projectId ?? null, parentId: meta.parentId ?? null, harnessId: meta.harnessId, model: meta.model,
      createdAt: iso(meta.createdAt)!, updatedAt: iso(meta.updatedAt)!, readAt: iso(meta.readAt)!, archivedAt: iso(meta.archivedAt), pinnedAt: iso(meta.pinnedAt),
      wasActive: meta.status === 'running' || meta.status === 'suspended', ...memorySpaceId ? {memorySpaceId} : {}, ...compare ? {compare: {id: compare.id, index: compare.index, ...compare.plans ? {plans: true} : {}}} : {}};
  };
  return {
    snapshotMeta(accountId, id) {
      const chat = store.get(accountId, id);
      if (!syncable(chat)) return null;
      const turnRows = store.listTurnsForFeedback(accountId, id) as {turnId: string; filesChanged?: string[] | null}[];
      return {
        session: snapshotMeta(id, chat),
        turns: turnRows.map(turn => ({turnId: turn.turnId, filesChanged: turn.filesChanged ?? []})),
      };
    },
    async snapshot(accountId, id) {
      const chat = store.get(accountId, id);
      if (!syncable(chat)) return null;
      // A backup passes once over every changed chat: it takes an open chat's parsed rows but keeps none of its own.
      const rows = (await store.listAllMessageRows(accountId, id, {keep: false})) as unknown as {id: string; msg: {role: string; timestamp: number}}[];
      const turnRows = store.listTurnsForFeedback(accountId, id) as {turnId: string; filesChanged?: string[] | null}[];
      return {
        session: snapshotMeta(id, chat),
        rows: rows.map(row => ({id: row.id, msg: row.msg})),
        turns: turnRows.map(turn => ({turnId: turn.turnId, filesChanged: turn.filesChanged ?? []})),
      };
    },
    list: accountId => (bindings.stateDb(accountId).$client.prepare('SELECT id FROM sessions WHERE ephemeral = 0 AND incognito = 0').all() as {id: string}[]).map(row => row.id),
    syncState(accountId, id) {
      const chat = store.get(accountId, id);
      if (!syncable(chat)) return null;
      const turnRows = bindings.stateDb(accountId).$client.prepare('SELECT turn_id AS turnId, files_changed AS filesChanged FROM session_turns WHERE session_id = ? ORDER BY id').all(id) as {turnId: string | null; filesChanged: string | null}[];
      // Marking it read, or a run starting or stopping, is no change for chat sync to back up (sync/chats.ts `contentOf`).
      const {readAt: _read, wasActive: _active, ...session} = snapshotMeta(id, chat);
      return createHash('sha256').update(JSON.stringify({
        session,
        transcriptRevision: chat.transcriptRevision ?? 0,
        turns: turnRows,
        transcript: transcript(accountId).fileStamp(chat),
      })).digest('hex');
    },
    exists: (accountId, id) => !!store.get(accountId, id),
    readAt(accountId, id) {
      const chat = store.get(accountId, id);
      return syncable(chat) ? iso(chat.readAt) : null;
    },
    // Read on another Mac: only the read time changes (the store's update moves nothing else and says session:updated).
    setReadAt: (accountId, id, at) => void store.update(accountId, id, {readAt: new Date(at)}),
    busy(accountId, id) {
      const chat = store.get(accountId, id) as (ChatRow & {status?: string; queuedMessages?: unknown[]}) | undefined;
      if (!chat) return false;
      return !syncable(chat) || chat.status === 'running' || chat.status === 'suspended' || !!chat.queuedMessages?.length
        || loadingOrRunning(daemon, accountId, id);
    },
    restore(accountId, snapshot, {existing}) {
      const meta = snapshot.session, at = (value: string | null) => value === null ? null : new Date(value);
      // A read here later than the backup's stays: a restore never moves the read time back.
      const readHere = existing ? (store.get(accountId, meta.id)?.readAt as Date | undefined)?.getTime() ?? 0 : 0;
      const fields = {...meta.slipstream === true ? {trigger: {type: 'user', source: 'slipstream'}} : {}, title: meta.title, projectId: meta.projectId, parentId: meta.parentId, harnessId: meta.harnessId, model: meta.model,
        updatedAt: new Date(meta.updatedAt), readAt: new Date(Math.max(Date.parse(meta.readAt), readHere)), archivedAt: at(meta.archivedAt), pinnedAt: at(meta.pinnedAt)};
      const held = existing ? store.get(accountId, meta.id)?.toolState : undefined;
      const space = typeof meta.memorySpaceId === 'string' && isCanonicalId(meta.memorySpaceId) ? meta.memorySpaceId : undefined;
      const folder = path.join(daemon.data.paths.accountTaskRoot(accountId), 'sessions', meta.id);
      const toolState = space && !memorySpaceOf(held)
        ? {...(held as Record<string, unknown> | undefined) ?? helpers.createDefaultToolState(folder), memory: {space}}
        : undefined;
      if (existing) bindings.stateDb(accountId).update(sessions).set({...fields, ...toolState ? {toolState} : {}} as never).where(eq(sessions.id, meta.id)).run();
      else {
        // A chat new to this Mac starts in its own session folder with the guarded access mode, as a new chat does here.
        store.restore(accountId, {...fields, id: meta.id, status: 'idle', createdAt: new Date(meta.createdAt), permissionMode: 'guard', cwd: folder,
          permission: permissions.permissionForMode('guard', folder, folder, accountId), ...toolState ? {toolState} : {}, ...meta.compare ? {trigger: {type: 'user', compare: meta.compare}} : {}});
      }
      const chat = store.get(accountId, meta.id)!;
      writeTranscript(accountId, chat, snapshot.rows, new Map(snapshot.turns.map(turn => [turn.turnId, turn.filesChanged])));
      reloaded(accountId, meta.id);
    },
    rewriteRows(accountId, id, rows, turns = []) {
      const chat = store.get(accountId, id);
      if (!chat) return;
      writeTranscript(accountId, chat, rows, new Map(turns.map(turn => [turn.turnId, turn.filesChanged])));
      reloaded(accountId, id);
    },
    remove: (accountId, id) => void store.remove(accountId, id),
    moveCheckpoints,
    hasProject: (accountId, projectId) => !!bindings.stateDb(accountId).$client.prepare('SELECT 1 FROM projects WHERE id = ?').get(projectId),
    projectChats: (accountId, projectId) => (bindings.stateDb(accountId).$client.prepare('SELECT id FROM sessions WHERE project_id = ? AND ephemeral = 0 AND incognito = 0')
      .all(projectId) as {id: string}[]).map(row => row.id),
    linkProject(accountId, id, projectId) {
      const linked = bindings.stateDb(accountId).$client.prepare('UPDATE sessions SET project_id = ? WHERE id = ? AND project_id IS NULL AND EXISTS (SELECT 1 FROM projects WHERE id = ?)')
        .run(projectId, id, projectId).changes > 0;
      const chat = store.get(accountId, id);
      if (linked && chat) void daemon.bus.emit('session:updated', {accountId, sessionId: id, session: chat as never});
      return !chat || chat.projectId !== null;
    },
  };
}
type ChatSyncMembers = {
  listAllMessageRows(accountId: number, id: string): Promise<unknown[]>;
  listTurnsForFeedback(accountId: number, id: string): unknown[];
  transcriptPage(accountId: number, id: string, cursor?: {before: number; generation: string}, options?: {after?: {id: string; generation: string}; withoutToolOutput?: boolean}): Promise<unknown>;
  toolOutput(accountId: number, id: string, read: {ids: string[]; generation: string}): Promise<unknown>;
  restore(accountId: number, session: Record<string, unknown>): unknown;
};
/** Whether the agent server holds the chat loading or running (chat sync never restores over live work). */
const loadingOrRunning = (daemon: Daemon, accountId: number, id: string) => {
  const server = liveServers.get(daemon);
  return !!server && (server.isLoading(accountId, id) || server.isRunning(accountId, id));
};
/** The agent server once made (agent-server.ts sets it), for the checks that cannot wait for it. */
export type LiveAgentServer = import('../engine/server.ts').AgentServer & {
  hasBackgroundWork(accountId: number, id: string): boolean;
};
export const liveServers = new WeakMap<Daemon, LiveAgentServer>();
/** The daemon's agent server if it has been made, without making it. */
export const loadedAgentServer = (daemon: Daemon) => liveServers.get(daemon);
/** In-flight `agentServer()` load/construction promise, registered synchronously before the dynamic import
 * begins so concurrent stop/abort/delete/waitForIdle callers never race past a cold chunk load. */
export const pendingAgentServers = new WeakMap<Daemon, Promise<unknown>>();
/** Lazily imports and builds the daemon's agent server, registering the in-flight promise synchronously
 * in `pendingAgentServers` before the chunk load resolves. */
export function loadAgentServer(daemon: Daemon, bindings: Bindings) {
  let pending = pendingAgentServers.get(daemon) as Promise<Awaited<ReturnType<typeof import('./agent-server.ts').agentServer>>> | undefined;
  if (!pending) {
    const run = import('./agent-server.ts').then(mod => mod.agentServer(daemon, bindings));
    pending = run;
    pendingAgentServers.set(daemon, run);
    const clear = () => {
      if (pendingAgentServers.get(daemon) === run) pendingAgentServers.delete(daemon);
    };
    void run.then(clear, clear);
  }
  return pending;
}
/** Returns the live agent server if loaded, awaiting any in-flight cold load without triggering a new one
 * or propagating load errors (callers fall back cleanly to stored state). */
export async function settledAgentServer(daemon: Daemon): Promise<LiveAgentServer | undefined> {
  const existing = liveServers.get(daemon);
  if (existing) return existing;
  const pending = pendingAgentServers.get(daemon);
  if (pending) await pending.catch(() => {});
  return liveServers.get(daemon);
}
/** The daemon's `stopCoderWork` once its agent server is made (a Project's deletion stops its chats' coding work). */
export const coderStops = new WeakMap<Daemon, (accountId: number, chatIds?: readonly string[], options?: {clearSaved?: boolean}) => Promise<void>>();
export const loadedCoderWork = (daemon: Daemon) => coderStops.get(daemon);
/** Each daemon's open chat REPLs, by `<account>:<chat>`. */
export const replsOf = new WeakMap<Daemon, Map<string, {accountId: number; chatId: string; repl: import('../repl/chat-host.ts').ChatRepl}>>();
export const openChatRepl = (daemon: Daemon, accountId: number, chatId: string) => replsOf.get(daemon)?.get(`${accountId}:${chatId}`)?.repl;
/** Marks daemons whose one-time native startup cleanup (orphaned dev servers, CLI sessions, empty chat folders) already ran. */
export const startupPruned = new WeakSet<Daemon>();

const references = new WeakMap<Daemon, Promise<import('../engine/chat-references.ts').ChatReferences>>();
/** The chats a chat may refer to and read (engine/chat-references.ts), one per daemon: on Aux's chat store, a chat's Space
 * being the memory folder it sees (memory/curation.ts). Loaded on first list/read so `typebox` stays off the startup path. */
export function chatReferencesOf(daemon: Daemon, bindings: Bindings): import('../engine/chat-references.ts').ChatReferences {
  const load = () => references.get(daemon) ?? references.set(daemon, import('../engine/chat-references.ts').then(({chatReferences}) =>
    chatReferences(chats(daemon, bindings) as never,
      async (accountId, chat) => {
        const owner = chatOwner(daemon, accountId, chat);
        if (owner.spaceId) return {prefix: 'space:' + owner.spaceId};
        return (await (await import('../memory/curation.ts')).memoryCuration(daemon, bindings)).scopeFor(accountId, chat);
      }))).get(daemon)!;
  return {
    list: async (accountId, from, chatSpace) => (await load()).list(accountId, from, chatSpace),
    read: async (accountId, readerId, input) => (await load()).read(accountId, readerId, input),
  };
}

/** Whether the person settled a chat, for readers outside the service (the native feeds): `settledReader(file)(accountId)(id)`.
 * Reads the file the service writes, which is read again only when it changed. */
export function settledReader(file: string) {
  const store = new FileJsonStoreBackend<ThreadLifecycleFile>(file, {version: 1, accounts: {}});
  return (accountId: number) => {
    const threads = store.read().accounts[String(accountId)]?.threads ?? {};
    return (sessionId: string) => Boolean(threads[sessionId]?.settledAt);
  };
}
