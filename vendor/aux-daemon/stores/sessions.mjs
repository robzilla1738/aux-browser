/** The task store: the `sessions` table and its turns (`session_turns`, the memory extraction rows
 * and the tabs a task borrows), with each task's transcript in the transcript store. A turn is the
 * span of transcript between a `turn-lifecycle` start and finish; turn rows are a projection of the
 * transcript, rebuilt from it when a transcript is rewritten. Writes a signed-in account backs up
 * are queued for its cloud backup (Aux's edit), as the supplied store did.
 *
 * Queries go through the supplied query builder and table definitions, so column encodings (JSON,
 * timestamps, booleans) and the SQLite schema stay the supplied ones. */
import {rmSync} from 'node:fs';
import {REWIND_TIMEOUT_MS, initialRewind, persistedRewind, restoredRewind, rewindView, stepRewind} from './rewind.mjs';
import {createNotificationGate} from '../notification-gate.mjs';
import {nanoid} from '../own-layer/packages/aux.mjs';
import {CHAT_STATES, chatState, libraryChat, storedRead} from './chatState.mjs';

/** `null` → `undefined`, through plain objects and arrays, in place. */
function nullToUndefined(value) {
  if (value == null) return undefined;
  if (value.constructor.name === 'Object' || Array.isArray(value)) for (const key in value) value[key] = nullToUndefined(value[key]);
  return value;
}

const STATEMENT_CACHE_LIMIT = 64;
const preparedByClient = new WeakMap();
const preparedArraysByClient = new WeakMap();
function prepareCached(client, sqlText) {
  let cache = preparedByClient.get(client);
  if (!cache) {
    cache = new Map();
    preparedByClient.set(client, cache);
  }
  let stmt = cache.get(sqlText);
  if (!stmt) {
    stmt = client.prepare(sqlText);
    if (cache.size >= STATEMENT_CACHE_LIMIT) cache.delete(cache.keys().next().value);
    cache.set(sqlText, stmt);
  }
  return stmt;
}
function prepareArrayCached(client, sqlText) {
  let cache = preparedArraysByClient.get(client);
  if (!cache) {
    cache = new Map();
    preparedArraysByClient.set(client, cache);
  }
  let entry = cache.get(sqlText);
  if (!entry) {
    const stmt = client.prepare(sqlText);
    const asArray = typeof stmt.setReturnArrays === 'function';
    if (asArray) stmt.setReturnArrays(true);
    entry = {stmt, asArray};
    if (cache.size >= STATEMENT_CACHE_LIMIT) cache.delete(cache.keys().next().value);
    cache.set(sqlText, entry);
  }
  return entry;
}
function parseJsonNullToUndefined(raw) {
  if (raw == null) return undefined;
  if (raw === '[]') return [];
  if (raw === '{}') return {};
  return nullToUndefined(typeof raw === 'string' ? JSON.parse(raw) : raw);
}
function parseJsonRaw(raw) {
  if (raw == null) return null;
  if (raw === '[]') return [];
  if (raw === '{}') return {};
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}
const unixSecDate = value => value == null ? undefined : new Date(value * 1000);
const SESSION_GET_SQL = 'select "id", "project_id", "parent_id", "branched_from", "title", "trigger", "trigger_idempotency_key", "routine_id", "channel_route_key", "status", "harness_id", "system_prompt", "model", "permission_mode", "permission", "context_window", "queued_messages", "steering_messages", "cwd", "suspension", "tool_state", "active_tab_target_id", "browser_binding", "incognito", "ephemeral", "runtime_config", "read_at", "latest_compaction_message_offset", "archived_at", "pinned_at", "created_at", "updated_at", "transcript_revision" from "sessions" where "sessions"."id" = ?';
const SESSION_LIST_SELECT = 'select "id", "project_id", "parent_id", "branched_from", "title", "trigger", "routine_id", "status", "suspension", "incognito", "ephemeral", "read_at", "pinned_at", "created_at", "updated_at" from "sessions"';
const SESSION_LIST_ORDER_WAITING = `CASE WHEN "sessions"."status" = 'suspended' AND json_extract("sessions"."suspension", '$.kind') IN ('approval', 'ask-user-question', 'action-confirmation', 'secret-request') AND json_extract("sessions"."suspension", '$.response') IS NULL AND json_extract("sessions"."suspension", '$.error') IS NULL THEN 0 ELSE 1 END`;
const SESSION_LIST_LATEST_START = '(SELECT "started_at" FROM "session_turns" WHERE "session_turns"."session_id" = "sessions"."id" ORDER BY "session_turns"."id" DESC LIMIT 1)';
const SESSION_STATUS_REV_SQL = 'select "status", "transcript_revision" from "sessions" where "sessions"."id" = ?';
const TURN_OVERVIEW_COLS = '"id", "turn_id", "user_message", "final_assistant_message", "files_changed", "started_at", "finished_at", "abort_reason", "final_started_at", "body_version", "steering_messages", "has_body", "trailing_messages"';
const TURN_ACTIVITY_COLS = `${TURN_OVERVIEW_COLS}, "activity_messages"`;

function buildSqlFilters(options) {
  const clauses = [];
  const params = [];
  if (options?.projectId !== undefined) {
    if (options.projectId === null) clauses.push('"sessions"."project_id" is null');
    else { clauses.push('"sessions"."project_id" = ?'); params.push(options.projectId); }
  }
  if (options?.routineId) {
    clauses.push('"sessions"."routine_id" = ?');
    params.push(options.routineId);
  } else if (options?.routines !== 'include') {
    clauses.push('"sessions"."routine_id" is null');
  }
  if (!options?.routineId && (options?.parent ?? 'root') === 'root') clauses.push('"sessions"."parent_id" is null');
  if (options?.library) clauses.push(libraryChat('sessions'));
  if (options?.coders === 'exclude') clauses.push(`coalesce(json_extract("sessions"."trigger", '$.type'), '') != 'agent'`);
  if (options?.standaloneRoutines === 'only') clauses.push(`json_extract("sessions"."trigger", '$.type') = 'standalone-routine'`);
  else if (options?.standaloneRoutines === 'exclude') clauses.push(`coalesce(json_extract("sessions"."trigger", '$.type'), '') != 'standalone-routine'`);
  if ((options?.archived ?? 'exclude') === 'exclude') clauses.push('"sessions"."archived_at" is null');
  else if (options?.archived === 'only') clauses.push('"sessions"."archived_at" is not null');
  if (options?.pinned === 'only') clauses.push('"sessions"."pinned_at" is not null');
  else if (options?.pinned === 'exclude') clauses.push('"sessions"."pinned_at" is null');
  if ((options?.ephemeral ?? 'exclude') === 'exclude') clauses.push('"sessions"."ephemeral" = 0');
  else if (options?.ephemeral === 'only') clauses.push('"sessions"."ephemeral" = 1');
  if (options?.statuses?.length) {
    clauses.push(`"sessions"."status" in (${options.statuses.map(() => '?').join(', ')})`);
    params.push(...options.statuses);
  }
  return {where: clauses.length ? ` where ${clauses.join(' and ')}` : '', params};
}

function mapRawListItem(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    parentId: row.parent_id ?? undefined,
    branchedFrom: row.branched_from ?? undefined,
    title: row.title,
    trigger: parseJsonNullToUndefined(row.trigger),
    routineId: row.routine_id ?? undefined,
    status: row.status,
    suspension: parseJsonNullToUndefined(row.suspension),
    incognito: Boolean(row.incognito),
    ephemeral: Boolean(row.ephemeral),
    readAt: unixSecDate(row.read_at),
    pinnedAt: unixSecDate(row.pinned_at),
    createdAt: unixSecDate(row.created_at),
    updatedAt: unixSecDate(row.updated_at),
  };
}

function mapRawListArray(row) {
  return {
    id: row[0],
    projectId: row[1],
    parentId: row[2] ?? undefined,
    branchedFrom: row[3] ?? undefined,
    title: row[4],
    trigger: parseJsonNullToUndefined(row[5]),
    routineId: row[6] ?? undefined,
    status: row[7],
    suspension: parseJsonNullToUndefined(row[8]),
    incognito: Boolean(row[9]),
    ephemeral: Boolean(row[10]),
    readAt: unixSecDate(row[11]),
    pinnedAt: unixSecDate(row[12]),
    createdAt: unixSecDate(row[13]),
    updatedAt: unixSecDate(row[14]),
  };
}

/** A chat's run status (SM-02). A run starts from any resting status; a live one (running or suspended)
 * finishes, waits on the user, or stops. A stopped chat keeps the stop that came first, and a later stop
 * only closes a turn left open. The agent writes most moves through the supplied AgentSession; the store's
 * own one is `stopSession`. */
export const RUN_STATUSES = Object.freeze(['idle', 'running', 'suspended', 'interrupted', 'aborted', 'errored']);
const RUN_MOVES = Object.freeze({
  idle: {start: 'running'},
  running: {suspend: 'suspended', finish: 'idle', interrupt: 'interrupted', abort: 'aborted', fail: 'errored'},
  suspended: {resume: 'running', finish: 'idle', interrupt: 'interrupted', abort: 'aborted', fail: 'errored'},
  interrupted: {start: 'running', interrupt: 'interrupted', abort: 'interrupted', fail: 'interrupted'},
  aborted: {start: 'running', interrupt: 'aborted', abort: 'aborted', fail: 'aborted'},
  errored: {start: 'running', interrupt: 'errored', abort: 'errored', fail: 'errored'},
});
const STOPS = new Set(['interrupt', 'abort', 'fail']);
/** `{status, effects}` after `event`; an illegal move keeps the status and says so. A stop closes the open
 * turn, and from a suspended chat also answers its open request with an error. */
export function stepRunStatus(status, event) {
  const next = RUN_MOVES[status]?.[event];
  if (!next) return {status, effects: [], illegal: true};
  return {status: next, effects: STOPS.has(event) ? ['close-turn', ...status === 'suspended' ? ['reject-request'] : []] : []};
}
const STOP_EVENTS = Object.freeze({interrupted: 'interrupt', aborted: 'abort', errored: 'fail'});
const STOP_ERRORS = Object.freeze({interrupted: 'Session interrupted by user.', aborted: 'Session aborted.', errored: 'Session failed.'});

/** Pages of a turn being read, at most this many turns at once. */
const MAX_PAGED_TURNS = 4;
/** A transcript page (transcripts.mjs pageTurns): the latest 20 turns whole whatever their size, more while within 192 KB,
 * and no further turns past 16 MB (only so one page of screenshot-heavy turns can't run away; its newest turn is always
 * whole). One exchange with a large tool output is one page, not "Load earlier messages". */
const TRANSCRIPT_PAGE = Object.freeze({minTurns: 20, maxBytes: 192 * 1024, ceilingBytes: 16 * 1024 * 1024});
/** A transcript's generation: its file, and where a staged rewind hides its later turns. Row ids hold within one. */
const transcriptStamp = (identity, hidden) => `${identity}:${hidden?.offset ?? '-'}`;
/** Tools whose output a folded turn still shows: a question keeps its answer in the conversation. */
const SHOWN_OUTPUT = new Set(['ask_user_question']);
function foldedResult(msg) {
  if (msg?.role !== 'toolResult' || msg.isError || SHOWN_OUTPUT.has(msg.toolName) || msg.details?.cliAgent || !Array.isArray(msg.content)) return msg;
  if (msg.toolName === 'websearch' && !Array.isArray(msg.details?.sources)) return msg;
  if ((msg.toolName === 'bash' || msg.toolName === 'bash_interact') && typeof msg.details?.exitCode !== 'number') return msg;
  if (!msg.content.some(block => block?.type === 'text')) return msg;
  return {...msg, content: msg.content.filter(block => block?.type !== 'text'), outputOmitted: true};
}
/** Where the last turn of `rows` starts (transcripts.mjs pageTurns counts turns the same way). */
function lastTurnStart(rows) {
  for (let at = rows.length - 1; at > 0; at--) {
    const role = rows[at].msg?.role;
    if (role === 'user-message-metadata' || (role === 'user' && rows[at - 1].msg?.role !== 'user-message-metadata')) return at;
  }
  return 0;
}
/** Ephemeral CLI chats whose visit is remembered (auxMarkSeen). */
const SEEN_LIMIT = 512;
const COMPACT_PREVIEW_CHARACTERS = 600;

function compactPreviewText(text) {
  if (typeof text !== 'string' || text.length <= COMPACT_PREVIEW_CHARACTERS) return text;
  let count = 0, end = 0;
  for (const character of text) {
    if (count++ === COMPACT_PREVIEW_CHARACTERS) break;
    end += character.length;
  }
  return text.slice(0, end);
}

export function create({stateDb, stores: {sessions: b}}) {
  const {SessionTable: sessions, SessionTurnTable: turns} = b.tables;
  const {eq, and, or, isNull, isNotNull, inArray, sql, desc, lt, gte} = b.operators;
  const transcript = accountId => b.sessionMessageStore(accountId);
  const emitUpdated = (accountId, session) => b.EventBus.emit('session:updated', {accountId, sessionId: session.id, session});
  const purgeLease = (accountId, sessionId) => b.purgeLeaseKey(accountId, sessionId);

  const fromRow = ({stagedRewind: _staged, ...row}) => {
    // A staged rewind is the store's own (rewindOf), never part of the chat a caller is given or copies.
    const session = {...nullToUndefined({...row}), projectId: row.projectId};
    const meter = session.contextWindow;
    return {...session, contextWindow: {usedTokens: meter?.usedTokens ?? b.defaultContextWindow.usedTokens,
      totalTokens: meter?.totalTokens ?? b.defaultContextWindow.totalTokens,
      ...meter?.provider ? {provider: meter.provider} : {}, ...meter?.modelId ? {modelId: meter.modelId} : {}, ...meter?.estimated === true ? {estimated: true} : {}},
    queuedMessages: session.queuedMessages ?? [], steeringMessages: session.steeringMessages ?? []};
  };
  const listItemFromRow = row => ({...nullToUndefined({...row}), projectId: row.projectId});
  const runFromRow = row => nullToUndefined(row);

  /** Cached per DB revision: session IDs shadowed by a better unarchived sibling in the same (project_id, compare.id) group.
   * Replaces an O(N^2) correlated NOT EXISTS json_extract scan with one O(K) pass over compare rows only. */
  const nonLeadCompareIds = accountId => {
    const database = stateDb(accountId).$client;
    return storedRead(database, 'non-lead-compare-ids', () => {
      const rows = database.prepare(`
        SELECT id, project_id, archived_at, pinned_at,
          json_extract(trigger, '$.compare.id') AS cmp_id,
          json_extract(trigger, '$.compare.index') AS cmp_idx
        FROM sessions
        WHERE trigger IS NOT NULL AND instr(trigger, 'compare') > 0
          AND json_extract(trigger, '$.compare.id') IS NOT NULL
      `).all();
      if (rows.length < 2) return [];
      const groups = new Map();
      for (const row of rows) {
        if (row.cmp_idx !== null && typeof row.cmp_idx !== 'number') return null;
        if (row.archived_at !== null) continue;
        const key = `${row.project_id === null ? 'N' : `S:${row.project_id}`}\0${typeof row.cmp_id}:${String(row.cmp_id)}`;
        let group = groups.get(key);
        if (!group) groups.set(key, group = {hasPinned: false, minPinnedIdx: Infinity, minUnpinnedIdx: Infinity});
        if (row.pinned_at !== null) {
          group.hasPinned = true;
          if (typeof row.cmp_idx === 'number' && row.cmp_idx < group.minPinnedIdx) group.minPinnedIdx = row.cmp_idx;
        } else if (typeof row.cmp_idx === 'number' && row.cmp_idx < group.minUnpinnedIdx) {
          group.minUnpinnedIdx = row.cmp_idx;
        }
      }
      if (groups.size === 0) return [];
      const shadowed = [];
      for (const row of rows) {
        const key = `${row.project_id === null ? 'N' : `S:${row.project_id}`}\0${typeof row.cmp_id}:${String(row.cmp_id)}`;
        const group = groups.get(key);
        if (!group) continue;
        const unpinnedBeatenByPinned = row.pinned_at === null && group.hasPinned;
        const idx = typeof row.cmp_idx === 'number' ? row.cmp_idx : undefined;
        const pinnedBeatenByIdx = row.pinned_at !== null && idx !== undefined && group.minPinnedIdx < idx;
        const unpinnedBeatenByIdx = row.pinned_at === null && !group.hasPinned && idx !== undefined && group.minUnpinnedIdx < idx;
        if (unpinnedBeatenByPinned || pinnedBeatenByIdx || unpinnedBeatenByIdx) shadowed.push(row.id);
      }
      return shadowed.length > 500 ? null : shadowed;
    });
  };

  /** The list filters every listing shares; defaults leave out routines, children, archived and ephemeral tasks. */
  const filters = (options, accountId) => {
    const conditions = options?.chatSpace ? [options.chatSpace.condition] : [];
    if (options?.projectId !== undefined) conditions.push(options.projectId === null ? isNull(options.chatSpace?.projectColumn ?? sessions.projectId) : eq(sessions.projectId, options.projectId));
    if (options?.routineId) conditions.push(eq(sessions.routineId, options.routineId));
    else if (options?.routines !== 'include') conditions.push(isNull(sessions.routineId));
    if (!options?.routineId && (options?.parent ?? 'root') === 'root') conditions.push(isNull(sessions.parentId));
    if (options?.library) conditions.push(sql.raw(libraryChat('sessions')));
    if (options?.coders === 'exclude') conditions.push(sql`(${sessions.trigger} is null or instr(${sessions.trigger}, 'agent') = 0 or coalesce(json_extract(${sessions.trigger}, '$.type'), '') != 'agent')`);
    if (options?.standaloneRoutines === 'only') conditions.push(sql`(${sessions.trigger} is not null and instr(${sessions.trigger}, 'standalone-routine') > 0 and json_extract(${sessions.trigger}, '$.type') = 'standalone-routine')`);
    else if (options?.standaloneRoutines === 'exclude') conditions.push(sql`(${sessions.trigger} is null or instr(${sessions.trigger}, 'standalone-routine') = 0 or coalesce(json_extract(${sessions.trigger}, '$.type'), '') != 'standalone-routine')`);
    if ((options?.archived ?? 'exclude') === 'exclude') conditions.push(isNull(sessions.archivedAt));
    else if (options?.archived === 'only') conditions.push(isNotNull(sessions.archivedAt));
    if (options?.pinned === 'only') conditions.push(isNotNull(sessions.pinnedAt));
    else if (options?.pinned === 'exclude') conditions.push(isNull(sessions.pinnedAt));
    if ((options?.ephemeral ?? 'exclude') === 'exclude') conditions.push(eq(sessions.ephemeral, false));
    else if (options?.ephemeral === 'only') conditions.push(eq(sessions.ephemeral, true));
    if (options?.statuses?.length) conditions.push(inArray(sessions.status, options.statuses));
    if (options?.compareIds?.length) conditions.push(sql`(${sessions.trigger} is not null and instr(${sessions.trigger}, 'compare') > 0 and json_extract(${sessions.trigger}, '$.compare.id') in (${sql.join(options.compareIds.map(id => sql`${id}`), sql`, `)}))`);
    // Chats sent to several models at once (namespaces/sessions.mjs `compare`) are listed as one per Project: the group's
    // pinned chat, else its first, of those not archived there. A chat kept from its group, the rest archived, lists as
    // itself, and so does one moved to another Project.
    if (options?.compare === 'lead') {
      const shadowed = accountId !== undefined ? nonLeadCompareIds(accountId) : null;
      if (shadowed === null) {
        conditions.push(sql`(json_extract(${sessions.trigger}, '$.compare.id') is null or not exists (select 1 from "sessions" as "sibling"
          where json_extract("sibling"."trigger", '$.compare.id') = json_extract(${sessions.trigger}, '$.compare.id') and "sibling"."archived_at" is null
          and "sibling"."project_id" is ${sessions.projectId}
          and ("sibling"."pinned_at" is not null and ${sessions.pinnedAt} is null or ("sibling"."pinned_at" is null) = (${sessions.pinnedAt} is null)
            and json_extract("sibling"."trigger", '$.compare.index') < json_extract(${sessions.trigger}, '$.compare.index'))))`);
      } else if (shadowed.length > 0) {
        conditions.push(sql`${sessions.id} not in (${sql.join(shadowed.map(id => sql`${id}`), sql`, `)})`);
      }
    }
    return conditions;
  };
  const page = (query, options) => {
    if (options?.cursor !== undefined) query.offset(options.cursor);
    if (options?.limit !== undefined) query.limit(options.limit);
    return query.all();
  };
  const rebuildTurns = (database, sessionId, rows) => {
    database.delete(turns).where(eq(turns.sessionId, sessionId)).run();
    const inserts = b.buildSessionTurnInserts(sessionId, rows);
    if (inserts.length > 0) database.insert(turns).values(inserts).run();
  };
  const bumpRevision = (database, sessionId) =>
    database.update(sessions).set({transcriptRevision: sql`${sessions.transcriptRevision} + 1`}).where(eq(sessions.id, sessionId)).run();
  const revisionOf = (database, sessionId) => database.select({revision: sessions.transcriptRevision}).from(sessions).where(eq(sessions.id, sessionId)).get();

  const fromRawRow = row => {
    const meter = parseJsonNullToUndefined(row.context_window);
    return {
      id: row.id,
      projectId: row.project_id,
      parentId: row.parent_id ?? undefined,
      branchedFrom: row.branched_from ?? undefined,
      title: row.title,
      trigger: parseJsonNullToUndefined(row.trigger),
      triggerIdempotencyKey: row.trigger_idempotency_key ?? undefined,
      routineId: row.routine_id ?? undefined,
      channelRouteKey: row.channel_route_key ?? undefined,
      status: row.status,
      harnessId: row.harness_id,
      systemPrompt: row.system_prompt,
      model: parseJsonNullToUndefined(row.model),
      permissionMode: row.permission_mode,
      permission: parseJsonNullToUndefined(row.permission),
      contextWindow: {
        usedTokens: meter?.usedTokens ?? b.defaultContextWindow.usedTokens,
        totalTokens: meter?.totalTokens ?? b.defaultContextWindow.totalTokens,
        ...meter?.provider ? {provider: meter.provider} : {},
        ...meter?.modelId ? {modelId: meter.modelId} : {},
        ...meter?.estimated === true ? {estimated: true} : {},
      },
      queuedMessages: parseJsonNullToUndefined(row.queued_messages) ?? [],
      steeringMessages: parseJsonNullToUndefined(row.steering_messages) ?? [],
      cwd: row.cwd,
      suspension: parseJsonNullToUndefined(row.suspension),
      toolState: parseJsonNullToUndefined(row.tool_state),
      activeTabTargetId: row.active_tab_target_id ?? undefined,
      browserBinding: parseJsonNullToUndefined(row.browser_binding),
      incognito: Boolean(row.incognito),
      ephemeral: Boolean(row.ephemeral),
      runtimeConfig: parseJsonNullToUndefined(row.runtime_config),
      readAt: unixSecDate(row.read_at),
      latestCompactionMessageOffset: row.latest_compaction_message_offset,
      archivedAt: unixSecDate(row.archived_at),
      pinnedAt: unixSecDate(row.pinned_at),
      createdAt: unixSecDate(row.created_at),
      updatedAt: unixSecDate(row.updated_at),
      transcriptRevision: row.transcript_revision,
    };
  };

  const get = (accountId, sessionId) => {
    const database = stateDb(accountId);
    const client = database?.$client;
    if (typeof client?.prepare === 'function') {
      const row = prepareCached(client, SESSION_GET_SQL).get(sessionId);
      return row ? fromRawRow(row) : undefined;
    }
    const row = database.select().from(sessions).where(eq(sessions.id, sessionId)).get();
    return row ? fromRow(row) : undefined;
  };
  const requireSession = (accountId, sessionId) => {
    const session = get(accountId, sessionId);
    if (!session) throw Error(`Session not found: ${sessionId}`);
    return session;
  };
  const assertNotPurging = (session, sessionId) => {
    if (b.isEphemeralPurgePending(session)) throw Error(`Session is pending purge: ${sessionId}`);
  };

  /** A new task. A child inherits its parent's Project, working directory, harness and ephemerality;
   * its permissions start from the mode's and the account's. */
  const insert = (accountId, options) => {
    const database = stateDb(accountId), id = b.sessionIdSchema.parse(options.id ?? nanoid()), createdAt = options.createdAt ?? new Date();
    const parent = options.parentId ? get(accountId, options.parentId) : undefined;
    if (options.parentId && !parent) throw Error(`Parent session not found: ${options.parentId}`);
    const projectId = parent ? parent.projectId : options.projectId ?? null;
    if (options.projectId !== undefined && parent && options.projectId !== parent.projectId)
      throw Error(`Project ${options.projectId} does not match parent Project ${parent.projectId}`);
    const project = projectId ? b.ProjectStore.require(accountId, projectId) : undefined;
    if (project?.archivedAt) throw Error(`Project is archived: ${projectId}`);
    if (b.findSessionStorageDirById(accountId, id)) throw Error(`Session storage already exists for id: ${id}`);
    const taskRoot = b.getAccountTaskRoot(accountId), sessionDir = b.getSessionTaskDir({id}, accountId), directory = b.ensureSessionDir({id, createdAt}, accountId);
    const cwd = parent?.cwd ?? options.cwd ?? project?.workspacePath ?? sessionDir;
    const requestedConfig = options.runtimeConfig ?? parent?.runtimeConfig ?? {};
    const runtimeConfig = b.sessionRuntimeConfigSchema.parse(project?.additionalFolders?.length
      ? {...requestedConfig, workingDirs: [...new Set([...(requestedConfig.workingDirs ?? []), ...project.additionalFolders])]}
      : requestedConfig);
    const permissionMode = options.permissionMode ?? parent?.permissionMode ?? b.settings(accountId).get('defaultPermissionMode');
    const modePermission = b.mergePermissionConfig(b.permissionForMode(permissionMode, cwd, sessionDir, taskRoot, runtimeConfig.workingDirs),
      b.settings(accountId).get('permission'));
    const permission = options.permissionMode === undefined && options.permission !== undefined ? options.permission : b.mergePermissionConfig(modePermission, options.permission);
    const initial = options.toolState ?? (options.planMode ? {...b.createDefaultToolState(cwd), plan: true} : b.createDefaultToolState(cwd));
    const space = options.browserBinding?.spaceId ?? parent?.browserBinding?.spaceId ?? parent?.toolState?.memory?.space;
    const toolState = space ? {...initial, memory: {...initial.memory, space}} : initial;
    try {
      database.insert(sessions).values({id, projectId, harnessId: (options.routineId ? undefined : parent?.harnessId) ?? options.harnessId ?? 'v1',
        systemPrompt: options.systemPrompt, parentId: options.parentId ?? null, branchedFrom: options.branchedFrom ?? null, title: options.title ?? 'New Session',
        trigger: options.trigger ?? null, triggerIdempotencyKey: options.triggerIdempotencyKey ?? null, routineId: options.routineId ?? null,
        channelRouteKey: options.channelRouteKey ?? null, status: options.status ?? 'idle', model: options.model, permissionMode, permission,
        contextWindow: options.contextWindow ?? {usedTokens: 0, totalTokens: 0}, queuedMessages: options.queuedMessages ?? [], steeringMessages: options.steeringMessages ?? [],
        cwd, toolState,
        activeTabTargetId: options.activeTabTargetId ?? null, browserBinding: options.browserBinding ?? null,
        incognito: options.incognito ?? false, ephemeral: options.ephemeral ?? parent?.ephemeral ?? options.incognito ?? false, runtimeConfig,
        readAt: options.readAt ?? options.updatedAt ?? createdAt, createdAt, updatedAt: options.updatedAt ?? createdAt}).run();
    } catch (error) {
      rmSync(directory, {recursive: true, force: true});
      throw error;
    }
    if (projectId) b.ProjectStore.touchLastActive(accountId, projectId, createdAt);
    const session = get(accountId, id);
    b.EventBus.emit('session:created', {accountId, sessionId: id, session});
    if (session.routineId) b.EventBus.emit('routine:changed', {accountId, routineId: session.routineId});
    return session;
  };

  /** Appends to the transcript and answers the row's id; the open turn and the task's update time follow. */
  const appendMessage = (accountId, sessionId, message) => {
    const database = stateDb(accountId), session = requireSession(accountId, sessionId);
    assertNotPurging(session, sessionId);
    const store = transcript(accountId);
    const {id, jsonlReadSize} = store.appendWithSize
      ? store.appendWithSize(session, message)
      : {id: store.append(session, message), jsonlReadSize: Buffer.byteLength(`${JSON.stringify(message)}\n`)};
    const row = {id, jsonlReadSize, msg: message};
    if (message.role === 'compaction') database.update(sessions).set({latestCompactionMessageOffset: Number(id)}).where(eq(sessions.id, sessionId)).run();
    b.updateOpenSessionTurnForNewMessage(database, sessionId, row);
    b.EventBus.emit('message:added', {accountId, sessionId, messageId: id, messageRole: message.role});
    touch(accountId, sessionId);
    return id;
  };
  /** Appends rows that came from elsewhere (a CLI's own session file) to the transcript at once, and answers them. The turns
   * are rebuilt from the whole transcript, as a rewrite of it would, keeping each turn's files changed; the revision moves, as
   * the engine's appends move it, so a Turn overview read across the rebuild is read again. No row is said as a new message
   * (they were said where they were written): `session:transcript-changed` has an open chat read them. The caller says the
   * chat's new update time. */
  const appendMessages = async (accountId, sessionId, messages) => {
    const store = transcript(accountId);
    for (;;) {
      const read = store.fileStamp(requireSession(accountId, sessionId)), rows = await store.listRows(requireSession(accountId, sessionId));
      const session = requireSession(accountId, sessionId);
      assertNotPurging(session, sessionId);
      // Rows of a transcript that moved while they were read are read again, as is one that moves before the write.
      const appended = store.fileStamp(session) === read ? store.appendRows(session, messages, {stamp: read}) : undefined;
      if (!appended) continue;
      const compaction = appended.findLast(row => row.msg.role === 'compaction');
      stateDb(accountId).transaction(tx => {
        const kept = new Map(tx.select({turnId: turns.turnId, filesChanged: turns.filesChanged}).from(turns).where(eq(turns.sessionId, sessionId)).all()
          .filter(turn => turn.filesChanged?.length).map(turn => [turn.turnId, turn.filesChanged]));
        tx.delete(turns).where(eq(turns.sessionId, sessionId)).run();
        const inserts = b.buildSessionTurnInserts(sessionId, [...rows, ...appended]);
        if (inserts.length) tx.insert(turns).values(inserts.map(turn => kept.has(turn.turnId) ? {...turn, filesChanged: kept.get(turn.turnId)} : turn)).run();
        tx.update(sessions).set({transcriptRevision: sql`${sessions.transcriptRevision} + 1`, ...compaction ? {latestCompactionMessageOffset: Number(compaction.id)} : {}})
          .where(eq(sessions.id, sessionId)).run();
      });
      b.EventBus.emit('session:transcript-changed', {accountId, sessionId});
      return appended;
    }
  };

  const getLatestTurn = (accountId, sessionId) => {
    const row = stateDb(accountId).select().from(turns).where(eq(turns.sessionId, sessionId)).orderBy(desc(turns.id)).limit(1).get();
    return row ? runFromRow(row) : undefined;
  };
  const finalizeLatestTurn = (accountId, sessionId, at = new Date(), filesChanged) => {
    const latest = stateDb(accountId).select({id: turns.id, turnId: turns.turnId, finishedAt: turns.finishedAt}).from(turns)
      .where(eq(turns.sessionId, sessionId)).orderBy(desc(turns.id)).limit(1).get();
    if (!latest || latest.finishedAt) return;
    appendMessage(accountId, sessionId, {role: 'turn-lifecycle', event: 'finished', turnId: latest.turnId, timestamp: at.getTime()});
    stateDb(accountId).update(turns).set({finishedAt: at, ...filesChanged ? {filesChanged} : {}}).where(eq(turns.id, latest.id)).run();
  };
  /** Starts a turn, finishing an open one first, unless an open one is being resumed. */
  const startLatestTurn = async (accountId, sessionId, at = new Date(), options = {}) => {
    const session = requireSession(accountId, sessionId);
    assertNotPurging(session, sessionId);
    const latest = getLatestTurn(accountId, sessionId), open = latest && !latest.finishedAt;
    if (open && options.resume) return;
    if (open) finalizeLatestTurn(accountId, sessionId, at);
    appendMessage(accountId, sessionId, {role: 'turn-lifecycle', event: 'started', turnId: crypto.randomUUID(), timestamp: at.getTime()});
  };

  const titleWatches = new Map();
  const titleKey = (accountId, sessionId) => `${accountId}:${sessionId}`;
  function watchTitle(accountId, sessionId) {
    const key = titleKey(accountId, sessionId), watch = {};
    titleWatches.set(key, watch);
    const unchanged = () => titleWatches.get(key) === watch;
    return {unchanged, close: () => { if (unchanged()) titleWatches.delete(key); }};
  }

  const update = (accountId, sessionId, changes) => {
    const session = requireSession(accountId, sessionId);
    if (b.isEphemeralPurgePending(session) && changes.status && b.hasLiveTodoState(changes.status)) throw Error(`Session is pending purge: ${sessionId}`);
    const status = changes.status ?? session.status;
    // An ephemeral task's update time moves only when it stops having live work, so purge can find it.
    const touchesEphemeral = (changes.ephemeral ?? session.ephemeral) && !b.hasLiveTodoState(status)
      && (changes.status !== undefined && session.status !== status || changes.ephemeral === true && session.ephemeral === false);
    let applied = changes;
    if (changes.status && changes.status !== session.status) {
      const toolState = changes.toolState ?? session.toolState;
      const tracked = b.trackExecutionStatusChange(toolState, {wasRunning: session.status === 'running', isRunning: changes.status === 'running'});
      if (tracked !== toolState) applied = {...changes, toolState: tracked};
    }
    stateDb(accountId).update(sessions).set({...applied, ...touchesEphemeral ? {updatedAt: new Date()} : {}}).where(eq(sessions.id, sessionId)).run();
    if (applied.title !== undefined) titleWatches.delete(titleKey(accountId, sessionId));
    const updated = get(accountId, sessionId);
    b.EventBus.emit('session:updated', {accountId, sessionId, session: updated});
    // What a chat kept in its old folder's repository (a staged rewind) is let go there (namespaces/code.mjs).
    if (applied.cwd !== undefined && applied.cwd !== session.cwd) b.EventBus.emit('session:moved', {accountId, sessionId, from: session.cwd ?? null, to: applied.cwd});
    if (applied.status && session.status !== applied.status) b.EventBus.emit('session:status-changed', {accountId, sessionId, from: session.status, to: applied.status});
  };

  const touch = (accountId, sessionId) => {
    stateDb(accountId).update(sessions).set({updatedAt: new Date()}).where(eq(sessions.id, sessionId)).run();
    const session = get(accountId, sessionId);
    if (session) emitUpdated(accountId, session);
  };

  const listFull = (accountId, options) => page(stateDb(accountId).select().from(sessions).where(and(...filters(options, accountId)))
    .orderBy((options?.order ?? 'desc') === 'asc' ? sessions.updatedAt : desc(sessions.updatedAt)).$dynamic(), options).map(fromRow);

  /** A copy of the task up to an assistant message, with the tabs it borrowed and a note of where it came from. */
  const branch = async (accountId, {sessionId, messageId}) => {
    const source = get(accountId, sessionId);
    if (!source) throw Error(`Session not found: ${sessionId}`);
    const rows = await transcript(accountId).listRows(source), index = rows.findIndex(row => row.id === messageId);
    if (index === -1) throw Error(`Message not found in session ${sessionId}: ${messageId}`);
    if (rows[index].msg.role !== 'assistant') throw Error(`Message ${messageId} is not an assistant message.`);
    return copyHistory(accountId, source, rows, index, {type: 'user', source: 'branch'});
  };
  /** A new task holding `rows[0..last]` of `source` (an open turn there is closed at the last row), in the same
   * Project with the same settings, the tabs it borrowed, and a note of where it came from. */
  const copyHistory = async (accountId, source, rows, last, trigger) => {
    const database = stateDb(accountId), at = rows[last] ?? {msg: {timestamp: Date.now()}};
    const tabs = database.select().from(b.tables.SessionTabTable).where(eq(b.tables.SessionTabTable.sessionId, source.id)).all()
      .filter(tab => tab.ownership === 'borrowed' || tab.targetId === source.activeTabTargetId);
    const activeTabTargetId = tabs.some(tab => tab.targetId === source.activeTabTargetId) ? source.activeTabTargetId : undefined;
    const copy = insert(accountId, {projectId: source.projectId, harnessId: source.harnessId, systemPrompt: source.systemPrompt, branchedFrom: source.id,
      trigger, title: source.title, model: source.model, cwd: source.cwd, permissionMode: source.permissionMode,
      permission: source.permission, runtimeConfig: source.runtimeConfig, contextWindow: source.contextWindow, activeTabTargetId, browserBinding: source.browserBinding,
      incognito: source.incognito, ephemeral: source.ephemeral});
    if (source.permission) {
      database.update(sessions).set({permission: source.permission}).where(eq(sessions.id, copy.id)).run();
      copy.permission = source.permission;
    }
    if (tabs.length > 0) {
      const now = new Date();
      database.insert(b.tables.SessionTabTable).values(tabs.map(tab => ({id: nanoid(), sessionId: copy.id, ownership: 'borrowed', source: tab.source,
        targetId: tab.targetId, url: tab.url, data: tab.data, createdAt: now, updatedAt: now}))).run();
      b.EventBus.emit('session:tabs-updated', {accountId, sessionId: copy.id});
    }
    let compactionOffset = 0, openTurn;
    const offsets = new Map();
    for (const row of rows.slice(0, last + 1)) {
      const message = row.msg.role === 'compaction' && typeof row.msg.firstKeptEntryId === 'string'
        ? {...row.msg, firstKeptEntryId: offsets.get(row.msg.firstKeptEntryId) ?? row.msg.firstKeptEntryId} : row.msg;
      const id = transcript(accountId).append(copy, message);
      offsets.set(row.id, id);
      if (row.msg.role === 'compaction') compactionOffset = Number(id);
      if (row.msg.role === 'turn-lifecycle') {
        if (row.msg.event === 'started') openTurn = row.msg.turnId;
        if (row.msg.event === 'finished') openTurn = undefined;
      }
    }
    if (openTurn) transcript(accountId).append(copy, {role: 'turn-lifecycle', event: 'finished', turnId: openTurn, timestamp: at.msg.timestamp});
    if (compactionOffset > 0) stateDb(accountId).update(sessions).set({latestCompactionMessageOffset: compactionOffset}).where(eq(sessions.id, copy.id)).run();
    const note = {role: 'session-branch', parentSession: {id: source.id, title: source.title}, timestamp: Date.now()}, noteId = transcript(accountId).append(copy, note);
    b.EventBus.emit('message:added', {accountId, sessionId: copy.id, messageId: noteId, messageRole: note.role});
    const copied = await transcript(accountId).listRows(copy);
    database.delete(turns).where(eq(turns.sessionId, copy.id)).run();
    const inserts = b.buildSessionTurnInserts(copy.id, copied);
    if (inserts.length > 0) stateDb(accountId).insert(turns).values(inserts).run();
    return copy;
  };

  /** The code checkpoints of messages a cut or a clear removed go (code-checkpoints.mjs `messagesMoved`): `kept` are the rows
   * left, at the ids they had. Only with the code module loaded, which every user message loads. */
  const forgetCheckpoints = (accountId, sessionId, kept, before) => globalThis.__auxCode?.messagesMoved?.(accountId, sessionId,
    {moved: new Map(), present: new Set(kept.map(row => String(row.id))), dropped: new Set(), before})?.catch(() => {});
  /** Cuts the transcript before `turn`: that turn and every later one go, with their memory extraction rows, and an
   * open turn left last is closed. */
  const cutAtTurn = async (accountId, session, rows, turn) => {
    // A checkpoint move a crash left for the chat (chat sync's) is made first, against the transcript it was for.
    await globalThis.__auxSettleCheckpointMoves?.(accountId, session.id)?.catch(() => {});
    const database = stateDb(accountId), sessionId = session.id, kept = rows.filter(row => Number(row.id) < turn.jsonlReadOffset);
    await b.forgetComputerHistory(accountId, sessionId);
    bumpRevision(database, sessionId);
    const before = Date.now();
    await transcript(accountId).rewrite(session, kept);
    b.updateLatestCompactionOffset(accountId, sessionId, kept);
    // The messages cut take their code checkpoints with them; the kept ones keep their ids.
    await forgetCheckpoints(accountId, sessionId, kept, before);
    database.transaction(tx => {
      const extractions = b.tables.SessionTurnMemoryExtractionTable;
      tx.delete(extractions).where(and(eq(extractions.sessionId, sessionId), gte(extractions.jsonlReadOffset, turn.jsonlReadOffset))).run();
      tx.delete(turns).where(and(eq(turns.sessionId, sessionId), gte(turns.id, turn.id))).run();
      const last = tx.select().from(turns).where(eq(turns.sessionId, sessionId)).orderBy(desc(turns.id)).limit(1).get();
      if (last && !last.finishedAt && last.jsonlReadSize > 0) tx.update(turns).set({finishedAt: last.lastMessageTimestamp}).where(eq(turns.id, last.id)).run();
    });
  };
  /** The turn a transcript row belongs to, rebuilding the turn rows from the transcript when none holds it. */
  const turnOfRow = (accountId, sessionId, rows, rowId) => {
    const database = stateDb(accountId), offset = Number(rowId);
    const find = () => database.select().from(turns).where(eq(turns.sessionId, sessionId)).all()
      .find(turn => offset >= turn.jsonlReadOffset && offset < turn.jsonlReadOffset + turn.jsonlReadSize);
    let turn = find();
    if (!turn) {
      rebuildTurns(database, sessionId, rows);
      turn = find();
    }
    return turn;
  };

  /** Replaces a user message: the transcript is cut at its turn, and the message (with its metadata) is sent again. */
  const editUserMessage = async (accountId, {sessionId, messageId, content}) => {
    const session = requireSession(accountId, sessionId);
    const rows = await transcript(accountId).listRows(session), edited = rows.find(row => row.id === messageId);
    if (!edited || edited.msg.role !== 'user') throw Error(`Message ${messageId} is not an editable user message.`);
    const offset = Number(edited.id), turn = turnOfRow(accountId, sessionId, rows, edited.id);
    if (!turn) throw Error(`Run not found for message ${messageId}.`);
    const metadata = rows.filter(row => Number(row.id) >= turn.jsonlReadOffset && Number(row.id) < offset && row.msg.role === 'user-message-metadata');
    await cutAtTurn(accountId, session, rows, turn);
    await startLatestTurn(accountId, sessionId);
    for (const row of metadata) appendMessage(accountId, sessionId, row.msg);
    appendMessage(accountId, sessionId, {...edited.msg, content, timestamp: Date.now()});
    return get(accountId, sessionId);
  };

  const clearMessages = async (accountId, sessionId) => {
    const session = requireSession(accountId, sessionId), database = stateDb(accountId);
    await globalThis.__auxSettleCheckpointMoves?.(accountId, sessionId)?.catch(() => {});
    await b.forgetComputerHistory(accountId, sessionId);
    dropRewind(accountId, sessionId);
    bumpRevision(stateDb(accountId), sessionId);
    const before = Date.now();
    await transcript(accountId).rewrite(session, []);
    await forgetCheckpoints(accountId, sessionId, [], before);
    database.transaction(tx => {
      tx.delete(b.tables.SessionTurnMemoryExtractionTable).where(eq(b.tables.SessionTurnMemoryExtractionTable.sessionId, sessionId)).run();
      tx.delete(turns).where(eq(turns.sessionId, sessionId)).run();
      tx.update(sessions).set({contextWindow: b.defaultContextWindow, latestCompactionMessageOffset: 0, queuedMessages: [], steeringMessages: [],
        // A cleared chat stays in its Space and in Plan mode: its memory record and the composer's switch are not part of the conversation.
        toolState: {...b.createDefaultToolState(session.cwd), ...session.toolState?.memory && {memory: session.toolState.memory}, ...session.toolState?.plan === true && {plan: true}},
        updatedAt: new Date()}).where(eq(sessions.id, sessionId)).run();
    });
    const cleared = get(accountId, sessionId);
    b.EventBus.emit('session:updated', {accountId, sessionId, session: cleared});
    return cleared;
  };

  const previewItem = ({session: row, latestRun, routine, channelName, preview, waiting}, compact) => {
    const {pinnedAt, ...session} = listItemFromRow(row);
    const previewText = session.suspension?.kind === 'ask-user-question' ? session.suspension.request.questions[0]?.question
      : session.suspension?.kind === 'action-confirmation' ? session.suspension.request.message
        : compact ? preview : b.textContent(latestRun?.finalAssistantMessage?.at(-1) ?? {content: []});
    const fields = {...session, readAt: session.readAt.toISOString(), createdAt: session.createdAt.toISOString(), updatedAt: session.updatedAt.toISOString(),
      unread: session.status === 'idle' && b.isSessionUnread(session), pinned: pinnedAt !== undefined, channel: channelName ? {name: channelName} : undefined};
    if (compact) return {...fields, waiting: !!waiting, latestRun: {startedAt: (latestRun?.startedAt ?? session.createdAt).toISOString()},
      previewText: compactPreviewText(previewText), routine: routine ? {id: routine.id, name: routine.name} : undefined};
    const run = latestRun ? runFromRow(latestRun) : {id: 0, turnId: `empty:${session.id}`, bodyVersion: 0, hasBody: false, steeringMessages: [], trailingMessages: [],
      sessionId: session.id, userMessage: [], filesChanged: [], tokenUsage: b.createDefaultTokenUsage(), startedAt: session.createdAt, lastMessageTimestamp: session.createdAt,
      jsonlReadOffset: 0, jsonlReadSize: 0, resumeAttempts: 0};
    const {startedAt, lastMessageTimestamp, finishedAt, abortedAt, finalStartedAt, ...rest} = run;
    const runView = {...rest, startedAt: startedAt.toISOString(), finalStartedAt: finalStartedAt?.toISOString(), ...finishedAt ? {finishedAt: finishedAt.toISOString()} : {},
      ...abortedAt ? {abortedAt: abortedAt.toISOString()} : {}};
    return {...fields, activeTabTargetId: row.activeTabTargetId ?? undefined, latestRun: runView, previewText,
      routine: routine ? {id: routine.id, name: routine.name, scheduleLabel: b.formatRoutineSchedule(routine)} : undefined};
  };
  /** The sidebar rows: each task with its latest run, standalone routine and channel; `q` matches text in any
   * of them. `perProject` (the Library's, not the tRPC input's) keeps each Project's newest that many, in
   * the lists' order, so every Project's rows come from one query. `compareIds` and `compare` (neither the tRPC
   * input's) are the chats of those compare groups, and each group as one row. */
  const listPreviewItems = (accountId, options) => {
    const {LatestSessionTurnTable: latest, SessionRoutineTable: routines, ChannelConversationTable: channels} = b.tables;
    const conditions = filters(options, accountId);
    if (options?.projectIds?.length) conditions.push(inArray(sessions.projectId, options.projectIds));
    if (options?.sessionIds?.length) conditions.push(inArray(sessions.id, options.sessionIds));
    if (options?.starterId) conditions.push(sql`json_extract(${sessions.trigger}, '$.starterId') = ${options.starterId}`);
    if (options?.perProject) {
      const rank = sql`row_number() over (partition by ${options.chatSpace?.projectColumn ?? sessions.projectId} order by ${sql.join(b.sessionListOrderBy(options.order), sql`, `)})`;
      conditions.push(sql`${sessions.id} in (select "id" from (select ${sessions.id} as "id", ${rank} as "rank" from ${sessions} where ${and(...conditions)}) where "rank" <= ${options.perProject})`);
    }
    const query = options?.q?.trim().toLowerCase();
    if (query) {
      const contains = column => sql`instr(lower(coalesce(cast(${column} as text), '')), ${query}) > 0`;
      conditions.push(or(contains(sql`${sessions.title}`), contains(sql`${sessions.status}`), contains(sql`${sessions.trigger}`), contains(sql`${sessions.suspension}`),
        contains(sql`${latest.finalAssistantMessage}`), contains(sql`${routines.name}`)));
    }
    // The native Library and Project order use completion and quota
    // state, never prompts, answers, attachments or tool receipts.
    const activity = options?.activityOnly === true;
    const compact = !activity && options?.compact === true;
    // Extract only the text parts of the last final message. User prompts, receipts, and earlier final messages
    // stay on disk for chat history. SQLite's substr counts Unicode code points.
    const final = latest.finalAssistantMessage, content = '$[#-1].content';
    const preview = sql`coalesce(CASE WHEN json_valid(${final}) THEN substr(CASE json_type(${final}, ${content})
      WHEN 'text' THEN json_extract(${final}, ${content}) WHEN 'array' THEN
        (select group_concat(json_extract(part.value, '$.text'), '' order by part.key) from json_each(${final}, ${content}) as part
         where CASE WHEN part.type = 'object' THEN json_extract(part.value, '$.type') = 'text' AND json_type(part.value, '$.text') = 'text' ELSE 0 END)
      END, 1, ${COMPACT_PREVIEW_CHARACTERS}) END, '')`;
    // The list's waiting marker follows the saved subagent membership and current child status, without loading either chat's tool state into JavaScript.
    const waiting = sql`CASE WHEN ${sessions.status} = 'idle' AND json_extract(${sessions.trigger}, '$.type') = 'agent' AND json_valid(${sessions.toolState}) THEN
      exists (select 1 from json_each(${sessions.toolState}, '$.subagent.subagents') as member
        join "sessions" as child on child.id = cast(member.key as text) where child.status in ('running', 'suspended')) ELSE 0 END`;
    const source = stateDb(accountId).select({session: {...b.sessionListColumns, projectId: options?.chatSpace?.projectColumn ?? sessions.projectId, model: sessions.model, cwd: sessions.cwd,
      ...compact ? {harnessId: sessions.harnessId, permissionMode: sessions.permissionMode, contextWindow: sessions.contextWindow} : {activeTabTargetId: sessions.activeTabTargetId}},
      latestRun: activity ? {startedAt: latest.startedAt, finishedAt: latest.finishedAt, abortedAt: latest.abortedAt,
        abortReason: latest.abortReason} : compact ? {startedAt: latest.startedAt} : b.latestTurnColumns,
      ...activity ? {failure: sql`CASE WHEN json_valid(${final}) THEN json_extract(${final}, '$[#-1].failure.class') END`,
        reset: sql`CASE WHEN json_valid(${final}) THEN json_extract(${final}, '$[#-1].failure.resetAt') END`} : {},
      ...activity ? {} : {routine: {id: routines.id, name: routines.name, ...compact ? {} : {rrule: routines.rrule, nextRunAt: routines.nextRunAt}}, channelName: channels.title},
      ...compact ? {preview, waiting} : {}}).from(sessions)
      .leftJoin(latest, and(eq(latest.sessionId, sessions.id), eq(latest.id, sql`(select max(${turns.id}) from ${turns} where ${turns.sessionId} = ${sessions.id})`))).$dynamic();
    // Activity rows never display routine or channel metadata. Only an
    // explicit text search needs the routine name for matching.
    if (!activity || query) source.leftJoin(routines, and(sql`json_extract(${sessions.trigger}, '$.type') = 'standalone-routine'`, eq(routines.id, sql`json_extract(${sessions.trigger}, '$.routineId')`), isNull(routines.deletedAt)));
    if (!activity) source.leftJoin(channels, eq(channels.routeKey, sessions.channelRouteKey));
    const rows = source.where(and(...conditions))
      .orderBy(...options?.pinnedFirst === false ? [] : [sql`${sessions.pinnedAt} IS NULL`], ...b.sessionListOrderBy(options?.order, sql`${latest.startedAt}`));
    const items = page(rows, options).map(row => {
      if (!activity) return previewItem(row, compact);
      const {pinnedAt, ...session} = listItemFromRow(row.session);
      const run = row.latestRun;
      return {...session, pinned: pinnedAt !== undefined, unread: session.status === 'idle' && b.isSessionUnread(session),
        latestRun: {startedAt: run?.startedAt ?? session.createdAt, finishedAt: run?.finishedAt, abortedAt: run?.abortedAt,
          abortReason: run?.abortReason, ...row.failure === 'usage_limit' ?
            {finalAssistantMessage: [{failure: {class: row.failure, resetAt: row.reset}}]} : {}}};
    });
    return options?.compare === 'lead' ? withGroups(accountId, items, compact, activity, options.chatSpace) : items;
  };
  /** Each listed compare group's row says how many of its chats it stands for, and shows the state of the one that most
   * needs the person, so a sibling waiting on an approval is not hidden behind it. Opening the row opens the group. */
  const withGroups = (accountId, items, compact, activityOnly, chatSpace) => {
    const ids = [...new Set(items.map(item => item.trigger?.compare?.id).filter(Boolean))];
    if (!ids.length) return items;
    const siblings = listPreviewItems(accountId, {parent: 'root', routines: 'include', ephemeral: 'include', compareIds: ids, compact, activityOnly, chatSpace});
    const rank = item => CHAT_STATES.indexOf(chatState(item));
    return items.map(item => {
      const group = item.trigger?.compare?.id, same = group ? siblings.filter(each => each.trigger?.compare?.id === group && (each.projectId ?? null) === (item.projectId ?? null)) : [];
      if (same.length < 2) return item;
      const urgent = [...same].sort((a, b) => rank(a) - rank(b))[0], compared = {id: group, count: same.length};
      if (rank(urgent) >= rank(item)) return {...item, compared};
      const {status, suspension, latestRun, readAt, updatedAt, unread, previewText} = urgent;
      return {...item, status, suspension, latestRun, readAt, updatedAt, unread, previewText, compared};
    });
  };

  const listTurnOverviews = (accountId, sessionId, cursor, limit = 50, includeActivity = false) => {
    const database = stateDb(accountId);
    const client = database?.$client;
    if (typeof client?.prepare === 'function') {
      const head = prepareCached(client, SESSION_STATUS_REV_SQL).get(sessionId);
      if (!head) throw Error('Session not found');
      const hidden = hiddenFrom(accountId, sessionId);
      const cols = includeActivity ? TURN_ACTIVITY_COLS : TURN_OVERVIEW_COLS;
      let rows;
      if (cursor === undefined && !hidden) {
        rows = prepareCached(client, `select ${cols} from "session_turns" where "session_id" = ? order by "id" desc limit ?`).all(sessionId, limit + 1);
      } else if (cursor !== undefined && hidden) {
        rows = prepareCached(client, `select ${cols} from "session_turns" where "session_id" = ? and "id" < ? and "id" < ? order by "id" desc limit ?`).all(sessionId, cursor, hidden.turnRowId, limit + 1);
      } else {
        rows = prepareCached(client, `select ${cols} from "session_turns" where "session_id" = ? and "id" < ? order by "id" desc limit ?`).all(sessionId, cursor !== undefined ? cursor : hidden.turnRowId, limit + 1);
      }
      const nextCursor = rows.length > limit ? rows[limit - 1]?.id : undefined;
      const count = Math.min(rows.length, limit);
      const result = new Array(count);
      const isSuspended = head.status === 'suspended';
      for (let i = 0; i < count; i++) {
        const turn = rows[count - 1 - i];
        const finishedAt = turn.finished_at == null ? undefined : turn.finished_at * 1000;
        const finalStartedAt = turn.final_started_at == null ? undefined : turn.final_started_at;
        const abortReason = parseJsonRaw(turn.abort_reason);
        const trailingRaw = parseJsonRaw(turn.trailing_messages);
        const trailing = Array.isArray(trailingRaw) ? trailingRaw : [];
        const imageResults = trailing.length ? trailing.filter(message => message?.role === 'toolResult') : [];
        const trailingMessages = imageResults.length ? trailing.filter(message => message?.role !== 'toolResult') : trailing;
        const status = finishedAt !== undefined ? (abortReason ? 'interrupted' : 'completed') : (isSuspended ? 'waiting' : 'working');
        const error = abortReason ? (abortReason.kind === 'error' ? abortReason.error ?? 'This Turn failed.' : 'This Turn was interrupted.') : undefined;
        result[i] = {
          id: turn.turn_id,
          error,
          ordinal: turn.id,
          status,
          startedAt: turn.started_at * 1000,
          finalStartedAt,
          finishedAt,
          input: parseJsonRaw(turn.user_message),
          steeringMessages: parseJsonRaw(turn.steering_messages),
          trailingMessages,
          ...(imageResults.length ? {imageResults} : {}),
          finalMessage: finishedAt !== undefined || finalStartedAt !== undefined ? parseJsonRaw(turn.final_assistant_message) : undefined,
          hasBody: Boolean(turn.has_body),
          bodyVersion: turn.body_version,
          filesChanged: parseJsonRaw(turn.files_changed),
          abortReason,
          ...(includeActivity && finishedAt !== undefined ? {activityMessages: parseJsonRaw(turn.activity_messages)} : {}),
        };
      }
      return {transcriptRevision: head.transcript_revision, nextCursor, turns: result};
    }
    const session = get(accountId, sessionId);
    if (!session) throw Error('Session not found');
    const hidden = hiddenFrom(accountId, sessionId);
    const rows = database.select(includeActivity ? b.turnColumns : b.turnOverviewColumns).from(turns).where(and(eq(turns.sessionId, sessionId), cursor === undefined ? undefined : lt(turns.id, cursor),
      hidden ? lt(turns.id, hidden.turnRowId) : undefined)).orderBy(desc(turns.id)).limit(limit + 1).all();
    const status = turn => turn.finishedAt ? turn.abortReason ? 'interrupted' : 'completed' : session.status === 'suspended' ? 'waiting' : 'working';
    const error = turn => turn.abortReason ? turn.abortReason.kind === 'error' ? turn.abortReason.error ?? 'This Turn failed.' : 'This Turn was interrupted.' : undefined;
    return {transcriptRevision: revisionOf(database, sessionId).revision, nextCursor: rows.length > limit ? rows[limit - 1]?.id : undefined,
      turns: rows.slice(0, limit).reverse().map(turn => {
        const trailing = Array.isArray(turn.trailingMessages) ? turn.trailingMessages : [];
        const imageResults = trailing.filter(message => message?.role === 'toolResult');
        return {id: turn.turnId, error: error(turn), ordinal: turn.id, status: status(turn), startedAt: turn.startedAt.getTime(),
          finalStartedAt: turn.finalStartedAt?.getTime(), finishedAt: turn.finishedAt?.getTime(), input: turn.userMessage, steeringMessages: turn.steeringMessages,
          trailingMessages: trailing.filter(message => message?.role !== 'toolResult'), ...(imageResults.length ? {imageResults} : {}),
          finalMessage: turn.finishedAt || turn.finalStartedAt ? turn.finalAssistantMessage : undefined, hasBody: turn.hasBody,
          bodyVersion: turn.bodyVersion, filesChanged: turn.filesChanged, abortReason: turn.abortReason,
          ...includeActivity && turn.finishedAt ? {activityMessages: turn.activityMessages} : {}};
      })};
  };

  /** The newest visible turn's complete text, without shipping its prompt, tools or earlier turns to the CLI. */
  const readLatestReply = async (accountId, sessionId, offset) => {
    const database = stateDb(accountId), session = requireSession(accountId, sessionId), hidden = hiddenFrom(accountId, sessionId);
    const turn = database.select({rowId: turns.id, turnId: turns.turnId, offset: turns.jsonlReadOffset, size: turns.jsonlReadSize,
      finishedAt: turns.finishedAt, abortReason: turns.abortReason}).from(turns).where(and(eq(turns.sessionId, sessionId),
      hidden ? lt(turns.id, hidden.turnRowId) : undefined)).orderBy(desc(turns.id)).limit(1).get();
    const revision = revisionOf(database, sessionId).revision;
    if (!turn) return {reply: '', finished: false, revision};
    const store = transcript(accountId);
    const rows = store.readRange ? await store.readRange(session, turn.offset, turn.size)
      : (await store.listRows(session)).filter(row => Number(row.id) >= turn.offset && Number(row.id) < turn.offset + turn.size);
    if (revisionOf(database, sessionId).revision !== revision || turn.rowId >= (hiddenFrom(accountId, sessionId)?.turnRowId ?? Infinity))
      throw Error('Transcript changed; reload Turn overview');
    const assistant = rows.findLast(row => row.msg.role === 'assistant')?.msg;
    const text = assistant ? b.textContent(assistant) : '';
    // 256K UTF-16 units plus JSON escaping is below the sealed frame ceiling, even for the largest escaped result.
    let end = Math.min(text.length, offset + 256_000);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    const error = assistant?.errorMessage ?? (turn.abortReason?.kind === 'error' ? turn.abortReason.error : undefined);
    return {reply: text.slice(offset, end), finished: !!turn.finishedAt, turnId: turn.turnId, revision, error,
      ...end < text.length ? {nextReplyOffset: end} : {}};
  };

  // Old columns are null until the first overview reads those turns. Recover only the requested ranges and retain
  // the derived result without replacing an activity projection for a different transcript or body version.
  const listTurnOverviewsWithActivity = async (accountId, sessionId, cursor, limit) => {
    const page = listTurnOverviews(accountId, sessionId, cursor, limit, true);
    const oldTurns = page.turns.filter(turn => turn.activityMessages === null);
    if (!oldTurns.length) return page;
    const database = stateDb(accountId), session = requireSession(accountId, sessionId), store = transcript(accountId);
    const ranges = database.select({id: turns.id, offset: turns.jsonlReadOffset, size: turns.jsonlReadSize})
      .from(turns).where(and(eq(turns.sessionId, sessionId), inArray(turns.id, oldTurns.map(turn => turn.ordinal)))).all();
    const byId = new Map(ranges.map(range => [range.id, range]));
    const allRows = store.readRange ? undefined : await store.listRows(session);
    const activity = await Promise.all(oldTurns.map(async turn => {
      const range = byId.get(turn.ordinal);
      if (!range) throw Error('Transcript changed; reload Turn overview');
      const {offset, size} = range;
      const rows = allRows ? allRows.filter(row => Number(row.id) >= offset && Number(row.id) < offset + size)
        : await store.readRange(session, offset, size);
      return {turn, messages: b.projectTurnActivity(rows)};
    }));
    const latestHidden = hiddenFrom(accountId, sessionId);
    if (revisionOf(database, sessionId)?.revision !== page.transcriptRevision
      || latestHidden && page.turns.some(turn => turn.ordinal >= latestHidden.turnRowId)) throw Error('Transcript changed; reload Turn overview');
    for (const {turn, messages} of activity) {
      database.update(turns).set({activityMessages: messages})
        .where(and(eq(turns.sessionId, sessionId), eq(turns.id, turn.ordinal), eq(turns.bodyVersion, turn.bodyVersion), isNull(turns.activityMessages))).run();
      turn.activityMessages = messages;
    }
    return page;
  };
  const generatedImageReceipt = async (accountId, sessionId, path) => {
    const database = stateDb(accountId), session = get(accountId, sessionId);
    if (!session) return undefined;
    const hidden = hiddenFrom(accountId, sessionId);
    const find = messages => messages.flatMap(b.codexImageReceipts).find(receipt => receipt.path === path);
    const row = database.select({messages: turns.trailingMessages}).from(turns).where(and(eq(turns.sessionId, sessionId),
      hidden ? lt(turns.id, hidden.turnRowId) : undefined,
      sql`EXISTS (SELECT 1 FROM json_each(${turns.trailingMessages}) AS message, json_each(message.value, '$.details.images') AS image
        WHERE json_extract(image.value, '$.path') = ${path})`)).limit(1).get();
    const projected = Array.isArray(row?.messages) && find(row.messages);
    if (projected) return projected;
    // Images retained before the overview included receipts are still readable when the person opens that Turn's activity.
    const revision = revisionOf(database, sessionId)?.revision;
    const rows = await transcript(accountId).listRows(session);
    if (revisionOf(database, sessionId)?.revision !== revision) return undefined;
    const current = hiddenFrom(accountId, sessionId);
    for (const row of rows) {
      if (current && Number(row.id) >= current.offset) break;
      const receipt = find([row.msg]);
      if (receipt) return receipt;
    }
    return undefined;
  };

  /** The rows of a turn whose pages are still being read, so a long turn is read once rather than once per
   * page; an entry holds while its turn, revision and size are unchanged, and goes with the last page. */
  const pagedTurns = new Map();
  /** A page of one turn's messages, refused if the transcript was rewritten since `revision`. */
  const listTurnMessages = async (accountId, sessionId, turnId, revision, cursor = 0, limit = 100) => {
    const database = stateDb(accountId), assertRevision = () => {
      if (revisionOf(database, sessionId)?.revision !== revision) throw Error('Transcript changed; reload Turn overview');
    };
    assertRevision();
    const turn = database.select().from(turns).where(and(eq(turns.sessionId, sessionId), eq(turns.turnId, turnId))).get(), session = get(accountId, sessionId);
    if (!turn || !session || turn.id >= (hiddenFrom(accountId, sessionId)?.turnRowId ?? Infinity)) throw Error('Turn not found');
    const key = `${accountId}:${sessionId}:${turnId}`, stamp = `${revision}:${turn.jsonlReadOffset}:${turn.jsonlReadSize}:${turn.bodyVersion}`;
    let rows = pagedTurns.get(key)?.stamp === stamp ? pagedTurns.get(key).rows : undefined;
    if (!rows) {
      const store = transcript(accountId);
      rows = store.readRange ? await store.readRange(session, turn.jsonlReadOffset, turn.jsonlReadSize)
        : (await store.listRows(session)).filter(row => Number(row.id) >= turn.jsonlReadOffset && Number(row.id) < turn.jsonlReadOffset + turn.jsonlReadSize);
    }
    assertRevision();
    const nextCursor = rows.length > cursor + limit ? cursor + limit : undefined;
    pagedTurns.delete(key);
    if (nextCursor !== undefined) {
      pagedTurns.set(key, {stamp, rows});
      if (pagedTurns.size > MAX_PAGED_TURNS) pagedTurns.delete(pagedTurns.keys().next().value);
    }
    return {messages: rows.slice(cursor, cursor + limit).map(row => row.msg), nextCursor, revision, bodyVersion: turn.bodyVersion};
  };
  const listRuns = (accountId, sessionId, range) => {
    const extractions = b.tables.SessionTurnMemoryExtractionTable;
    return stateDb(accountId).select({id: turns.id, turnId: turns.turnId, filesChanged: turns.filesChanged, finishedAt: turns.finishedAt, jsonlReadOffset: turns.jsonlReadOffset,
      jsonlReadSize: turns.jsonlReadSize, memoryExtractionSummary: extractions.summary, memoryExtractionFiles: extractions.files}).from(turns)
      .leftJoin(extractions, and(eq(extractions.sessionId, turns.sessionId), eq(extractions.jsonlReadOffset, turns.jsonlReadOffset)))
      .where(and(eq(turns.sessionId, sessionId), range ? sql`${turns.jsonlReadOffset} + ${turns.jsonlReadSize} > ${range.start} and ${turns.jsonlReadOffset} < ${range.end}` : undefined))
      .orderBy(turns.id).all()
      .map(run => ({id: run.id, turnId: run.turnId ?? `row:${run.id}`, filesChanged: Array.isArray(run.filesChanged) ? run.filesChanged : [], finishedAt: run.finishedAt ? run.finishedAt.toISOString() : undefined,
        jsonlReadOffset: run.jsonlReadOffset, jsonlReadSize: run.jsonlReadSize,
        memoryExtraction: run.memoryExtractionSummary ? {summary: run.memoryExtractionSummary, files: Array.isArray(run.memoryExtractionFiles) ? run.memoryExtractionFiles : []} : undefined}));
  };

  /** The one stop transition (SM-02): a live chat takes `status`, its open turn closes with `reason`, and a
   * request it still waits on is answered with an error. A chat already stopped keeps its status, and only a
   * turn left open closes: an interrupted suspended chat has no run whose end would close it. Returns
   * whether anything changed. `running` limits it to a running chat, as the daemon's restart abort is. */
  const stop = (accountId, sessionId, status, reason, {running = false, touched = true} = {}) => {
    const session = get(accountId, sessionId), event = STOP_EVENTS[status];
    if (!session || !event || running && session.status !== 'running') return false;
    const move = stepRunStatus(session.status, event);
    if (move.illegal) return false;
    const latest = getLatestTurn(accountId, sessionId), open = latest && !latest.finishedAt;
    if (move.status === session.status && !open) return false;
    const at = new Date(Math.floor(Date.now() / 1e3) * 1e3), {suspension} = session;
    if (open) stateDb(accountId).update(turns).set({abortedAt: at, finishedAt: at, abortReason: reason}).where(eq(turns.id, latest.id)).run();
    const rejected = move.effects.includes('reject-request') && suspension && !suspension.response && !suspension.error;
    if (move.status !== session.status) update(accountId, sessionId, {status: move.status,
      ...rejected ? {suspension: {...suspension, error: STOP_ERRORS[status], resolvedAt: new Date().toISOString()}} : {}});
    if (touched) touch(accountId, sessionId);
    return true;
  };
  const stopSession = (accountId, sessionId, status, reason = {kind: 'aborted-by-user'}) => stop(accountId, sessionId, status, reason);
  const abortRunningSession = (accountId, sessionId, reason = {kind: 'daemon-restart'}, status = 'aborted') =>
    stop(accountId, sessionId, status, reason, {running: true, touched: false});
  /** A chat and the chats below it by `parent_id` (sub-agents, side chats, routine runs), deepest first, the chat last. */
  const lineage = (accountId, sessionId) => {
    const ids = [sessionId];
    for (let index = 0; index < ids.length; index++)
      ids.push(...stateDb(accountId).select({id: sessions.id}).from(sessions).where(eq(sessions.parentId, ids[index])).all().map(row => row.id).filter(id => !ids.includes(id)));
    return ids.reverse();
  };
  const remove = (accountId, sessionId) => {
    b.ephemeralPurgeLeases.delete(purgeLease(accountId, sessionId));
    const removed = stateDb(accountId).delete(sessions).where(eq(sessions.id, sessionId)).returning({routineId: sessions.routineId, cwd: sessions.cwd}).get();
    // Its staged rewind went with its row.
    rewinds.delete(`${accountId}:${sessionId}`);
    if (removed?.routineId) b.EventBus.emit('routine:changed', {accountId, routineId: removed.routineId});
    // Its folder goes with it, so the code module finds the chat's checkpoints however long ago it last saw the chat.
    b.EventBus.emit('session:deleted', {accountId, sessionId, ...removed?.cwd ? {cwd: removed.cwd} : {}});
  };
  const unarchive = (accountId, sessionId) => {
    if (b.ephemeralPurgeLeases.has(purgeLease(accountId, sessionId))) throw Error(`Session is pending purge: ${sessionId}`);
    const session = get(accountId, sessionId);
    stateDb(accountId).update(sessions).set({archivedAt: null, ...session?.ephemeral ? {updatedAt: new Date()} : {}}).where(eq(sessions.id, sessionId)).run();
    const unarchived = get(accountId, sessionId);
    if (unarchived) emitUpdated(accountId, unarchived);
    return unarchived;
  };
  /** Every row of the chat; `{keep: false}` for a one-off read that keeps no parsed copy (the transcript store's `listRows`). */
  const listAllMessageRows = (accountId, sessionId, options) => transcript(accountId).listRows(requireSession(accountId, sessionId), options);
  const listContextMessageRows = (accountId, sessionId) => {
    const session = requireSession(accountId, sessionId), store = transcript(accountId), offset = session.latestCompactionMessageOffset;
    return offset > 0 && store.contextRows ? store.contextRows(session, offset) : store.listRows(session);
  };
  /** The transcript the agent sees: from the latest compaction's first kept entry, without bookkeeping or aborted replies. */
  const messagesForAgentContext = (rows, compaction) => {
    const start = compaction ? rows.findIndex(row => row.id === b.resolveCompactionFirstKeptEntryId(rows, compaction)) : 0;
    if (compaction && start === -1) throw Error(`Compaction boundary not found: ${compaction.firstKeptEntryId}`);
    const messages = rows.slice(start).filter(row => row.msg.role !== 'compaction' && row.msg.role !== 'steering' && row.msg.role !== 'turn-lifecycle').map(row => row.msg);
    return [...compaction ? [compaction] : [], ...messages].filter(message => message.role !== 'assistant' || message.stopReason !== 'aborted');
  };
  /** Light rows for the transcript view; a created routine is marked on the tool result that made it. */
  const listMessageRows = async (accountId, sessionId, turnIds, page) => {
    const session = get(accountId, sessionId);
    if (!session) throw Error('Session not found');
    const store = transcript(accountId);
    if (page && !page.turns.length) return [];
    const database = stateDb(accountId);
    // The page already has the SQLite row IDs. Resolve offsets without loading any message bodies from SQLite.
    const match = page ? inArray(turns.id, page.turns.map(turn => turn.ordinal)) : turnIds && inArray(turns.turnId, turnIds);
    const selected = match ? database.select({turnId: turns.turnId, jsonlReadOffset: turns.jsonlReadOffset, jsonlReadSize: turns.jsonlReadSize})
      .from(turns).where(and(eq(turns.sessionId, sessionId), match)).orderBy(turns.id).all() : undefined;
    const changed = () => page && revisionOf(database, sessionId)?.revision !== page.transcriptRevision;
    if (page && (!store.readRange || selected.length !== page.turns.length || changed())) return;
    const rows = selected && store.readRange ? (await Promise.all(selected.map(turn => store.readRange(session, turn.jsonlReadOffset, turn.jsonlReadSize)))).flat()
      : (await listAllMessageRows(accountId, sessionId)).filter(row => !selected || selected.some(turn => Number(row.id) >= turn.jsonlReadOffset && Number(row.id) < turn.jsonlReadOffset + turn.jsonlReadSize));
    if (changed()) return;
    let pageIndex = -1;
    const routineCalls = new Set(), hidden = hiddenFrom(accountId, sessionId);
    let turnId;
    return (hidden ? rows.filter(row => Number(row.id) < hidden.offset) : rows).map((row, index) => {
      const message = row.msg;
      // Imports may not have lifecycle rows. Attach each ID by durable byte offset, even for tied timestamps.
      while (page && pageIndex + 1 < selected.length && Number(row.id) >= selected[pageIndex + 1].jsonlReadOffset) {
        turnId = selected[++pageIndex].turnId;
        routineCalls.clear();
      }
      if (!page && message.role === 'turn-lifecycle' && message.event === 'started') {
        turnId = message.turnId;
        routineCalls.clear();
      }
      if (message.role === 'assistant') for (const part of message.content)
        if (part.type === 'toolCall' && (part.name === 'routine_update' || part.name === 'routine.update') && part.arguments.mode === 'create') routineCalls.add(part.id);
      const created = message.role === 'toolResult' && !message.isError && routineCalls.has(message.toolCallId) ? b.createdRoutineResultSchema.safeParse(message.details) : undefined;
      return {id: row.id, ...page ? {turnId} : {}, messageKey: b.buildMessageKey(message, page ? Number(row.id) : index), role: message.role, timestamp: message.timestamp,
        ...message.role === 'toolResult' ? {citationSources: b.getCitationSources(message)} : {},
        ...created?.success ? {createdRoutine: {...created.data.routine, turnId}} : {}};
    });
  };

  /** Rewind (stores/rewind.mjs has the contract): one staged boundary per chat, kept in the chat's row and read from it
   * once, on the chat's first use after a start. */
  const rewinds = new Map();
  const keepRewind = (accountId, sessionId, kept) => stateDb(accountId).update(sessions).set({stagedRewind: kept}).where(eq(sessions.id, sessionId)).run();
  /** The rewind the chat's row keeps, each boundary found again among the chat's runs (by turn id and where it starts, so a
   * row id that changed is followed). One that no longer fits the chat is dropped: its turns show, and nothing is lost. */
  const keptRewind = (accountId, sessionId) => {
    const database = stateDb(accountId), kept = database.select({kept: sessions.stagedRewind}).from(sessions).where(eq(sessions.id, sessionId)).get()?.kept;
    if (kept === null || kept === undefined) return initialRewind();
    const state = restoredRewind(kept);
    const runs = state ? database.select({id: turns.id, turnId: turns.turnId, offset: turns.jsonlReadOffset}).from(turns).where(eq(turns.sessionId, sessionId)).all() : [];
    const found = state ? [...state.priors, state.boundary].map(boundary => {
      const run = runs.find(candidate => candidate.turnId === boundary.turnId && candidate.offset === boundary.offset);
      return run && Object.freeze({...boundary, turnRowId: run.id});
    }) : [];
    if (!state || found.some(boundary => !boundary)) {
      keepRewind(accountId, sessionId, null);
      return initialRewind();
    }
    return Object.freeze({...state, boundary: found.at(-1), priors: Object.freeze(found.slice(0, -1))});
  };
  const rewindOf = (accountId, sessionId) => {
    const key = `${accountId}:${sessionId}`;
    if (!rewinds.has(key)) rewinds.set(key, keptRewind(accountId, sessionId));
    return rewinds.get(key);
  };
  const dropRewind = (accountId, sessionId) => {
    rewinds.set(`${accountId}:${sessionId}`, initialRewind());
    keepRewind(accountId, sessionId, null);
  };
  const hiddenFrom = (accountId, sessionId) => {
    const state = rewindOf(accountId, sessionId);
    return state.phase !== 'idle' ? state.boundary : null;
  };
  /** Visits to an ephemeral CLI chat, by chat (stores/chatState.mjs `seenAt`): in memory only. */
  const seen = new Map();
  const auxMarkSeen = (accountId, sessionId) => {
    const session = get(accountId, sessionId);
    if (!session) return;
    seen.delete(sessionId);
    seen.set(sessionId, new Date().toISOString());
    for (const key of seen.keys()) {
      if (seen.size <= SEEN_LIMIT) break;
      seen.delete(key);
    }
    emitUpdated(accountId, session);
  };
  /** Moves the chat's rewind; a staged or undone boundary moves the transcript revision, so clients read again. */
  const moveRewind = (accountId, sessionId, event) => {
    const key = `${accountId}:${sessionId}`, before = rewindOf(accountId, sessionId), move = stepRewind(before, event);
    if (move.effects.includes('refuse')) return move;
    rewinds.set(key, move.state);
    const kept = persistedRewind(move.state);
    if (JSON.stringify(kept) !== JSON.stringify(persistedRewind(before))) keepRewind(accountId, sessionId, kept);
    if (move.effects.includes('hide') || move.effects.includes('show')) {
      bumpRevision(stateDb(accountId), sessionId);
      emitUpdated(accountId, get(accountId, sessionId));
    }
    return move;
  };
  const stageRewind = async (accountId, sessionId, messageId, {files = false} = {}) => {
    const session = requireSession(accountId, sessionId);
    if (b.hasLiveTodoState(session.status)) throw Error('This chat is working. Stop it before you rewind.');
    const rows = await transcript(accountId).listRows(session), row = rows.find(candidate => candidate.id === messageId);
    if (row?.msg.role !== 'user') throw Error(`Message ${messageId} is not a user message.`);
    const turn = turnOfRow(accountId, sessionId, rows, messageId);
    if (!turn) throw Error(`Run not found for message ${messageId}.`);
    const boundary = {messageId, turnRowId: turn.id, turnId: turn.turnId, offset: turn.jsonlReadOffset, stagedAt: Date.now(), files};
    if (moveRewind(accountId, sessionId, {type: 'stage', boundary}).effects.includes('refuse')) throw Error('That message isn’t one this chat can rewind to now.');
    await b.forgetComputerHistory(accountId, sessionId);
    return {rewind: viewOfRewind(accountId, sessionId), draft: row.msg.content};
  };
  /** The code lane couldn't read back the files a kept rewind put back (namespaces/code-checkpoints.mjs `stagedOf`): its
   * steps are the conversation's alone now, so Redo brings back their turns without asking for files. */
  const forgetRewindFiles = (accountId, sessionId) => {
    const state = rewindOf(accountId, sessionId);
    if (state.phase === 'idle') return;
    const plain = boundary => Object.freeze({...boundary, files: false});
    const next = Object.freeze({...state, boundary: plain(state.boundary), priors: Object.freeze(state.priors.map(plain))});
    rewinds.set(`${accountId}:${sessionId}`, next);
    keepRewind(accountId, sessionId, persistedRewind(next));
    const session = get(accountId, sessionId);
    if (session) emitUpdated(accountId, session);
  };
  const undoRewind = async (accountId, sessionId) => {
    requireSession(accountId, sessionId);
    const move = moveRewind(accountId, sessionId, {type: 'undo'});
    if (!move.effects.includes('refuse')) await b.forgetComputerHistory(accountId, sessionId);
    return {rewind: viewOfRewind(accountId, sessionId)};
  };
  /** The staged rewind as the procedures return it, with how many turns it hides. */
  const viewOfRewind = (accountId, sessionId) => {
    const state = rewindOf(accountId, sessionId), view = rewindView(state);
    return view && {...view, turns: stateDb(accountId).select({offset: turns.jsonlReadOffset}).from(turns).where(eq(turns.sessionId, sessionId)).all()
      .filter(turn => turn.offset >= state.boundary.offset).length};
  };
  /** Commits a staged rewind before a run: cuts the hidden turns. Returns whether it cut. A commit under way is
   * waited for; a hung one gives up after REWIND_TIMEOUT_MS and stays staged. */
  const committing = new Map();
  const commitRewind = async (accountId, sessionId) => {
    const key = `${accountId}:${sessionId}`;
    if (committing.has(key)) return committing.get(key);
    const move = moveRewind(accountId, sessionId, {type: 'commit'});
    if (!move.effects.includes('cut')) return false;
    const {attempt, boundary} = move.state;
    let timer, timedOut = false;
    const cut = (async () => {
      const session = requireSession(accountId, sessionId), rows = await transcript(accountId).listRows(session);
      if (timedOut) return;
      const turn = stateDb(accountId).select().from(turns).where(and(eq(turns.sessionId, sessionId), eq(turns.id, boundary.turnRowId))).get();
      if (turn && !timedOut) await cutAtTurn(accountId, session, rows, turn);
    })();
    const done = Promise.race([cut, new Promise((_, reject) => { timer = setTimeout(() => { timedOut = true; reject(Object.assign(Error('Rewinding took too long.'), {timedOut: true})); }, REWIND_TIMEOUT_MS); timer.unref?.(); })])
      .then(() => (moveRewind(accountId, sessionId, {type: 'committed', attempt}), b.cloudQueueSessionBackup(accountId, sessionId), true),
        error => { moveRewind(accountId, sessionId, {type: error?.timedOut ? 'timed-out' : 'failed', attempt}); throw error; })
      .finally(() => { clearTimeout(timer); void cut.catch(() => {}).finally(() => { if (committing.get(key) === done) committing.delete(key); }); });
    committing.set(key, done);
    return done;
  };
  /** A new chat from the history above a message (stores/rewind.mjs). */
  const fork = async (accountId, {sessionId, messageId}) => {
    const source = requireSession(accountId, sessionId), rows = await transcript(accountId).listRows(source);
    const index = rows.findIndex(row => row.id === messageId), at = rows[index];
    if (!at) throw Error(`Message not found in session ${sessionId}: ${messageId}`);
    const trigger = {type: 'user', source: 'fork'};
    if (at.msg.role === 'assistant') return {session: await copyHistory(accountId, source, rows, index, trigger), draft: null};
    if (at.msg.role !== 'user') throw Error(`Message ${messageId} is not one a chat can fork from.`);
    const turn = turnOfRow(accountId, sessionId, rows, messageId);
    const last = rows.findLastIndex(row => Number(row.id) < (turn?.jsonlReadOffset ?? Number(messageId)));
    return {session: await copyHistory(accountId, source, rows, last, trigger), draft: at.msg.content};
  };

  /** Attention notifications (notification-gate.mjs): a run's start is the chat's prior observation, and the two
   * supplied cues ask before they deliver. */
  const gate = createNotificationGate(), observed = new Map();
  const observeRun = (accountId, sessionId) => { observed.set(`${accountId}:${sessionId}`, {attention: null, settled: false, completedAt: null}); };
  const attentionCue = (accountId, sessionId, kind, detail) => {
    const key = `${accountId}:${sessionId}`, session = get(accountId, sessionId);
    if (!session) return false;
    const next = kind === 'input' ? {attention: `${detail?.kind}:${detail?.toolCallId ?? detail?.id ?? ''}`, settled: false, completedAt: null}
      : {attention: null, settled: true, completedAt: detail?.id ?? getLatestTurn(accountId, sessionId)?.id ?? null};
    const decision = gate.observe(key, observed.get(key), next, {archived: !!session.archivedAt});
    observed.set(key, next);
    return decision === kind;
  };

  /** Signed-in accounts back up these writes (Aux's cloud backup); the store's own internal calls do not queue. */
  const backedUp = (write, sessionIdOf) => (...args) => {
    const result = write(...args);
    b.cloudQueueSessionBackup(args[0], sessionIdOf(args, result));
    return result;
  };
  const backedUpAsync = (write, sessionIdOf) => async (...args) => {
    const result = await write(...args);
    b.cloudQueueSessionBackup(args[0], sessionIdOf(args, result));
    return result;
  };
  const bySessionArgument = args => args[1];

  return {
    insert: backedUp(insert, (args, session) => session.id),
    branch,
    editUserMessage: backedUpAsync(editUserMessage, args => args[1].sessionId),
    clearMessages: backedUpAsync(clearMessages, bySessionArgument),
    get,
    getByChannelRouteKey(accountId, routeKey) {
      const row = stateDb(accountId).select().from(sessions).where(eq(sessions.channelRouteKey, routeKey)).get();
      return row ? fromRow(row) : undefined;
    },
    list: (accountId, options) => {
      const database = stateDb(accountId);
      const client = database?.$client;
      if (!options?.chatSpace && typeof client?.prepare === 'function' && options?.compare !== 'lead' && !options?.compareIds?.length) {
        const {where, params} = buildSqlFilters(options);
        const dir = options?.order === 'asc' ? 'ASC' : 'DESC';
        let paging = '';
        if (options?.limit !== undefined && options?.cursor !== undefined) {
          paging = ' limit ? offset ?';
          params.push(options.limit, options.cursor);
        } else if (options?.limit !== undefined) {
          paging = ' limit ?';
          params.push(options.limit);
        } else if (options?.cursor !== undefined) {
          paging = ' limit -1 offset ?';
          params.push(options.cursor);
        }
        const sqlText = `${SESSION_LIST_SELECT}${where} order by ${SESSION_LIST_ORDER_WAITING}, COALESCE(${SESSION_LIST_LATEST_START}, "sessions"."created_at") ${dir}, "sessions"."id" ${dir}${paging}`;
        const {stmt, asArray} = prepareArrayCached(client, sqlText);
        const rows = stmt.all(...params);
        const out = new Array(rows.length);
        if (asArray) {
          for (let i = 0; i < rows.length; i++) out[i] = mapRawListArray(rows[i]);
        } else {
          for (let i = 0; i < rows.length; i++) out[i] = mapRawListItem(rows[i]);
        }
        return out;
      }
      return page(database.select({...b.sessionListColumns, projectId: options?.chatSpace?.projectColumn ?? sessions.projectId}).from(sessions).where(and(...filters(options, accountId)))
        .orderBy(...b.sessionListOrderBy(options?.order)).$dynamic(), options).map(listItemFromRow);
    },
    listPreviewItems,
    /** Minimal metadata (`id`, `title`, `projectId`, `updatedAt`) for `chats.search` hits without the 4-table preview join. */
    listSearchHeaders(accountId, sessionIds, archived = false) {
      if (!sessionIds.length) return [];
      const database = stateDb(accountId);
      const client = database?.$client;
      if (typeof client?.prepare !== 'function') {
        return listPreviewItems(accountId, {parent: 'root', archived: archived ? 'include' : 'exclude', ephemeral: 'exclude', routines: 'include', sessionIds, compact: true});
      }
      const placeholders = sessionIds.map(() => '?').join(', ');
      const sqlText = `select "id", "title", "project_id", "updated_at" from "sessions" where "parent_id" is null and "ephemeral" = 0${archived ? '' : ' and "archived_at" is null'} and "id" in (${placeholders})`;
      const {stmt, asArray} = prepareArrayCached(client, sqlText);
      const rows = stmt.all(...sessionIds);
      const out = new Array(rows.length);
      if (asArray) {
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          out[i] = {id: row[0], title: row[1], projectId: row[2] ?? null, updatedAt: new Date(row[3] * 1000).toISOString()};
        }
      } else {
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          out[i] = {id: row.id, title: row.title, projectId: row.project_id ?? null, updatedAt: new Date(row.updated_at * 1000).toISOString()};
        }
      }
      return out;
    },
    search(accountId, text, options) {
      const escaped = text.trim().replace(/[\\%_]/g, '\\$&');
      if (!escaped) return [];
      return stateDb(accountId).select().from(sessions).where(and(...filters(options, accountId), sql`${sessions.title} like ${`%${escaped}%`} escape '\\'`))
        .orderBy(...b.sessionListOrderBy(options?.order)).limit(options?.limit ?? 50).all().map(row => options?.chatSpace ? options.chatSpace.present(fromRow(row)) : fromRow(row));
    },
    listFull,
    getLatestTurn,
    listTurnOverviews, listTurnOverviewsWithActivity, readLatestReply,
    listTurnMessages,
    listRuns,
    listTurnsForFeedback: (accountId, sessionId) => stateDb(accountId).select().from(turns).where(eq(turns.sessionId, sessionId)).orderBy(turns.id).all().map(runFromRow),
    startLatestTurn,
    finalizeLatestTurn,
    listByParentId(accountId, parentId, archived) {
      const isChild = eq(sessions.parentId, parentId);
      return stateDb(accountId).select(b.sessionListColumns).from(sessions).where(archived === 'exclude' ? and(isChild, isNull(sessions.archivedAt)) : isChild)
        .orderBy(sessions.createdAt).all().map(listItemFromRow);
    },
    listCoders: accountId => stateDb(accountId).select().from(sessions).where(and(eq(sessions.harnessId, 'coder'), isNull(sessions.parentId), isNull(sessions.archivedAt),
      sql`json_extract(${sessions.toolState}, '$.coder') is not null`)).all().map(fromRow),
    listByTriggeredBy: (accountId, parentId, toolCallId) => stateDb(accountId).select(b.sessionListColumns).from(sessions)
      .where(and(eq(sessions.parentId, parentId), sql`json_extract(${sessions.trigger}, '$.toolCallId') = ${toolCallId}`)).orderBy(sessions.createdAt).all().map(listItemFromRow),
    update: backedUp(update, bySessionArgument),
    watchTitle,
    /** A task as another device or a backup has it; an existing one is left alone. */
    restore(accountId, session) {
      b.ensureSessionDir(session, accountId);
      stateDb(accountId).insert(sessions).values({id: session.id, projectId: session.projectId ?? null, harnessId: session.harnessId ?? 'v1', systemPrompt: session.systemPrompt ?? '',
        parentId: session.parentId ?? null, branchedFrom: session.branchedFrom ?? null, title: session.title, trigger: session.trigger ?? null,
        triggerIdempotencyKey: session.triggerIdempotencyKey ?? null, routineId: session.routineId ?? null, channelRouteKey: session.channelRouteKey ?? null, status: session.status,
        suspension: session.suspension ?? null, model: session.model, permissionMode: session.permissionMode, permission: session.permission,
        contextWindow: session.contextWindow ?? {usedTokens: 0, totalTokens: 0}, queuedMessages: session.queuedMessages ?? [], steeringMessages: session.steeringMessages ?? [],
        cwd: session.cwd, toolState: session.toolState ?? b.createDefaultToolState(session.cwd), activeTabTargetId: session.activeTabTargetId ?? null,
        browserBinding: session.browserBinding ?? null, incognito: session.incognito ?? false, ephemeral: session.ephemeral ?? false,
        runtimeConfig: b.sessionRuntimeConfigSchema.parse(session.runtimeConfig ?? {}), readAt: session.readAt ?? session.updatedAt,
        latestCompactionMessageOffset: session.latestCompactionMessageOffset ?? 0, archivedAt: session.archivedAt ?? null, pinnedAt: session.pinnedAt ?? null,
        createdAt: session.createdAt, updatedAt: session.updatedAt}).onConflictDoNothing().run();
      return get(accountId, session.id);
    },
    /** Turn rows from a backup; returns how many were new. */
    restoreTurns(accountId, sessionId, restored) {
      if (restored.length === 0) return 0;
      const database = stateDb(accountId);
      let added = 0;
      for (const turn of restored) added += Number(database.insert(turns).values({...b.normalizeSessionTurnProjection(turn), sessionId}).onConflictDoNothing().run().changes ?? 0);
      return added;
    },
    adoptMirrorState(accountId, sessionId, state) {
      stateDb(accountId).update(sessions).set({readAt: state.readAt, archivedAt: state.archivedAt ?? null}).where(eq(sessions.id, sessionId)).run();
    },
    abortRunningSession,
    stopSession,
    rewindState: (accountId, sessionId) => ({rewind: viewOfRewind(accountId, sessionId)}),
    stageRewind,
    undoRewind,
    forgetRewindFiles,
    commitRewind,
    fork,
    auxObserveRun: observeRun,
    auxMarkSeen,
    auxSeenAt: sessionId => seen.get(sessionId),
    auxAttentionCue: attentionCue,
    /** The transcript as the chat shows it: without the turns a staged rewind hides. `cursor` pages back from an older
     * page; `after` reads what was appended after a page's last row (a run's rows once it ends), in the same generation.
     * `withoutToolOutput` leaves out finished turns' tool output (`foldedResult`): every turn's but the transcript's
     * newest, which may still be running; `toolOutput` reads it.
     * @param {{after?: {id: string; generation: string} | undefined; withoutToolOutput?: boolean | undefined}} [options] */
    async transcriptPage(accountId, sessionId, cursor, options = {}) {
      const {after, withoutToolOutput = false} = options;
      const session = requireSession(accountId, sessionId), store = transcript(accountId);
      const hidden = hiddenFrom(accountId, sessionId), generation = transcriptStamp(store.identity(session), hidden);
      if ((cursor ?? after) && (cursor ?? after).generation !== generation) return {changed: true};
      const before = hidden ? Math.min(cursor?.before ?? hidden.offset, hidden.offset) : cursor?.before;
      const read = after ? await store.rowsAfter(session, Number(after.id)) : await store.pageTurns(session, {before, ...TRANSCRIPT_PAGE});
      if (!read.rows || transcriptStamp(read.identity, hidden) !== generation || transcriptStamp(store.identity(session), hiddenFrom(accountId, sessionId)) !== generation) return {changed: true};
      const rows = after && hidden ? read.rows.filter(row => Number(row.id) < hidden.offset) : read.rows;
      const first = rows[0], last = rows.at(-1);
      const runs = first && last ? listRuns(accountId, sessionId, {start: after ? Number(after.id) : Number(first.id), end: Number(last.id) + last.jsonlReadSize}) : [];
      const whole = withoutToolOutput ? (cursor ? rows.length : lastTurnStart(rows)) : 0;
      return {generation, rows: rows.map(({id, msg}, at) => ({id, msg: at < whole ? foldedResult(msg) : msg})), runs, ...read.nextBefore !== undefined ? {nextBefore: read.nextBefore} : {}};
    },
    /** The rows at `ids` whole, as `transcriptPage` with `withoutToolOutput` left their output out: a folded turn being opened. */
    async toolOutput(accountId, sessionId, {ids, generation}) {
      const session = requireSession(accountId, sessionId), store = transcript(accountId);
      const {identity, rows} = await store.rowsAt(session, ids);
      if (transcriptStamp(identity, hiddenFrom(accountId, sessionId)) !== generation) return {changed: true};
      return {rows: rows.map(({id, msg}) => ({id, msg}))};
    },
    async listVisibleMessages(accountId, sessionId) {
      const rows = await listAllMessageRows(accountId, sessionId), hidden = hiddenFrom(accountId, sessionId);
      return (hidden ? rows.filter(row => Number(row.id) < hidden.offset) : rows).map(row => row.msg);
    },
    /** Chats with an armed automation (tools/session.mjs), which wake on their own when it is due. */
    listWaitingForEvents: accountId => stateDb(accountId).select({id: sessions.id}).from(sessions)
      .where(and(isNull(sessions.archivedAt), sql`json_array_length(${sessions.toolState}, '$.coder.automations') > 0`)).all().map(row => row.id),
    abortRunningSessions(accountId) {
      const running = stateDb(accountId).select({id: sessions.id}).from(sessions).where(eq(sessions.status, 'running')).all().map(row => row.id);
      for (const sessionId of running) abortRunningSession(accountId, sessionId);
      return running.length;
    },
    recordTurnResumeAttempt(accountId, sessionId) {
      const latest = getLatestTurn(accountId, sessionId);
      if (!latest || latest.finishedAt) return null;
      const attempts = latest.resumeAttempts + 1;
      stateDb(accountId).update(turns).set({resumeAttempts: attempts}).where(eq(turns.id, latest.id)).run();
      return attempts;
    },
    lineage,
    /** Deletes a chat and its lineage (data-layer.md `deleteSession`: `parent_id` has no foreign key to cascade by), deepest
     * first, each told as deleted. Returns the ids removed, the chat's last. */
    remove(accountId, sessionId) {
      const ids = lineage(accountId, sessionId);
      for (const id of ids) {
        b.cloudQueueSessionDelete(accountId, id);
        remove(accountId, id);
      }
      return ids;
    },
    /** Archives an idle ephemeral task untouched for 15 minutes with no open turn, and leases it for purge. */
    claimEphemeralForPurge(accountId, sessionId, at = new Date()) {
      const claimed = stateDb(accountId).update(sessions).set({archivedAt: at}).where(and(eq(sessions.id, sessionId), eq(sessions.ephemeral, true), isNull(sessions.archivedAt),
        lt(sessions.updatedAt, new Date(at.getTime() - 9e5)), inArray(sessions.status, b.terminalStatuses), sql`NOT EXISTS (
            SELECT 1 FROM ${turns}
            WHERE ${turns.sessionId} = ${sessions.id}
              AND ${turns.finishedAt} IS NULL
              AND ${turns.abortedAt} IS NULL
          )`)).run().changes === 0 ? undefined : get(accountId, sessionId);
      if (claimed) {
        b.ephemeralPurgeLeases.add(purgeLease(accountId, sessionId));
        emitUpdated(accountId, claimed);
      }
      return claimed;
    },
    archive: backedUp((accountId, sessionId) => { update(accountId, sessionId, {archivedAt: new Date()}); }, bySessionArgument),
    unarchive: backedUp(unarchive, bySessionArgument),
    releaseEphemeralPurge(accountId, sessionId) {
      b.ephemeralPurgeLeases.delete(purgeLease(accountId, sessionId));
      return unarchive(accountId, sessionId);
    },
    touch,
    markRead(accountId, sessionId, at = new Date()) {
      const session = requireSession(accountId, sessionId);
      if (session.readAt.getTime() >= session.updatedAt.getTime()) return session.readAt;
      const readAt = b.readAtAfterLatestUpdatedAt(at, [session]);
      stateDb(accountId).update(sessions).set({readAt}).where(eq(sessions.id, sessionId)).run();
      b.EventBus.emit('session:updated', {accountId, sessionId, session: get(accountId, sessionId)});
      return readAt;
    },
    markAllRead(accountId, options, at = new Date()) {
      const unread = listFull(accountId, options).filter(session => session.readAt.getTime() < session.updatedAt.getTime());
      if (unread.length === 0) return {readAt: at, count: 0};
      const readAt = b.readAtAfterLatestUpdatedAt(at, unread), ids = unread.map(session => session.id);
      stateDb(accountId).update(sessions).set({readAt}).where(inArray(sessions.id, ids)).run();
      const updated = ids.map(id => get(accountId, id)).filter(session => session !== undefined);
      for (const session of updated) emitUpdated(accountId, session);
      return {readAt, count: updated.length};
    },
    markUnread(accountId, sessionId) {
      requireSession(accountId, sessionId);
      const readAt = new Date(0);
      stateDb(accountId).update(sessions).set({readAt}).where(eq(sessions.id, sessionId)).run();
      b.EventBus.emit('session:updated', {accountId, sessionId, session: get(accountId, sessionId)});
      return readAt;
    },
    archiveAll(accountId, options, at = new Date()) {
      const matching = listFull(accountId, options);
      if (matching.length === 0) return [];
      const ids = matching.map(session => session.id);
      stateDb(accountId).update(sessions).set({archivedAt: at}).where(inArray(sessions.id, ids)).run();
      const archived = ids.map(id => get(accountId, id)).filter(session => session !== undefined);
      for (const session of archived) emitUpdated(accountId, session);
      return archived;
    },
    listAllMessages: async (accountId, sessionId, options) => (await listAllMessageRows(accountId, sessionId, options)).map(row => row.msg),
    listAllMessageRows,
    listContextMessageRows,
    generatedImageReceipt,
    listRecentMessageRows: (accountId, sessionId, maxBytes) => transcript(accountId).recentRows(requireSession(accountId, sessionId), maxBytes),
    listMessageRows,
    async listMessagesForAgentContext(accountId, sessionId) {
      const session = requireSession(accountId, sessionId), rows = await listContextMessageRows(accountId, sessionId);
      const compaction = session.latestCompactionMessageOffset > 0
        ? rows.find(row => row.id === String(session.latestCompactionMessageOffset) && row.msg.role === 'compaction')?.msg : undefined;
      return messagesForAgentContext(rows, compaction);
    },
    messagesForAgentContext,
    appendMessage: backedUp(appendMessage, bySessionArgument),
    appendMessages: backedUpAsync(appendMessages, bySessionArgument),
  };
}
