import {chatFields, libraryChat, storedRead} from './stores/chatState.mjs';

/** The last user send can precede an entire background turn. Look back through the indexed turn
 * summaries, stopping at the first turn with user input. Only timestamps leave SQLite.
 * Fast-paths empty arrays and single-element arrays (99%+ of rows) without instantiating `json_each`. */
const lastSend = (column, role) => `(CASE WHEN ${column} IS NULL OR ${column} = '[]' OR ${column} = '' THEN NULL
  WHEN json_valid(${column}) THEN
    CASE WHEN json_array_length(${column}) = 1
      THEN CASE WHEN json_extract(${column}, '$[0].role') = '${role}' AND coalesce(json_extract(${column}, '$[0].sourceRole'), 'user') = 'user'
        THEN json_extract(${column}, '$[0].timestamp') END
    ELSE (SELECT max(json_extract(m.value, '$.timestamp')) FROM json_each(${column}) m
      WHERE m.type = 'object' AND json_extract(m.value, '$.role') = '${role}' AND coalesce(json_extract(m.value, '$.sourceRole'), 'user') = 'user')
    END
  END)`;
const SQL = `
WITH RECURSIVE busy_parent(id) AS (
  SELECT parent_id FROM sessions WHERE parent_id IS NOT NULL AND archived_at IS NULL AND status IN ('running','suspended')
  UNION
  SELECT s.parent_id FROM sessions s JOIN busy_parent p ON s.id = p.id WHERE s.parent_id IS NOT NULL
)
SELECT s.id, s.title, s.project_id AS projectId, s.status, s.ephemeral, s.created_at * 1000 AS createdAt,
  s.updated_at * 1000 AS updatedAt, s.read_at * 1000 AS readAt, s.pinned_at IS NOT NULL AS pinned,
  json_extract(s.trigger,'$.source') AS triggerSource, json_extract(s.trigger,'$.client') AS triggerClient,
  json_extract(s.suspension,'$.kind') AS requestKind, json_extract(s.suspension,'$.createdAt') AS requestAt,
  json_extract(s.suspension,'$.id') AS requestId, json_extract(s.suspension,'$.toolCallId') AS toolCallId,
  json_extract(s.suspension,'$.response') IS NULL AND json_extract(s.suspension,'$.error') IS NULL AS requestPending,
  json_array_length(s.tool_state,'$.coder.automations') > 0 AS waiting,
  (s.id IN busy_parent OR CASE WHEN s.queued_messages != '[]' AND json_valid(s.queued_messages) THEN json_array_length(s.queued_messages) > 0 ELSE 0 END OR CASE WHEN s.steering_messages != '[]' AND json_valid(s.steering_messages) THEN json_array_length(s.steering_messages) > 0 ELSE 0 END) AS busy,
  r.started_at * 1000 AS startedAt, r.finished_at * 1000 AS finishedAt, r.aborted_at * 1000 AS abortedAt,
  CASE WHEN r.finished_at IS NOT NULL OR r.aborted_at IS NOT NULL
    THEN coalesce(json_extract(r.final_assistant_message,'$[#-1].completedAt'), json_extract(r.final_assistant_message,'$[#-1].timestamp')) END AS replyEndedAt,
  max(coalesce(${lastSend('s.queued_messages','user')},0), coalesce(${lastSend('s.steering_messages','user')},0)) AS queuedAt,
  json_extract(r.abort_reason,'$.kind') AS abortReason, json_extract(r.final_assistant_message,'$[#-1].failure.class') AS failureClass,
  json_extract(r.final_assistant_message,'$[#-1].failure.resetAt') AS resetAt,
  CASE WHEN r.id IS NULL THEN NULL ELSE coalesce(
    nullif(max(coalesce(${lastSend('r.user_message','user')},0), coalesce(${lastSend('r.steering_messages','steering')},0)), 0),
    (SELECT max(coalesce(${lastSend('t.user_message','user')},0), coalesce(${lastSend('t.steering_messages','steering')},0)) AS sent
     FROM session_turns t WHERE t.session_id = s.id AND t.id < r.id AND sent > 0 ORDER BY t.id DESC LIMIT 1)
  ) END AS lastUserAt
FROM sessions s
LEFT JOIN session_turns r ON r.id = (SELECT t.id FROM session_turns t WHERE t.session_id = s.id ORDER BY t.id DESC LIMIT 1)
WHERE s.parent_id IS NULL AND s.routine_id IS NULL AND s.archived_at IS NULL
  AND coalesce(json_extract(s.trigger,'$.type'),'') != 'agent'
  AND ${libraryChat('s')}
ORDER BY s.id`;

/** Enrich the classic Library, then append compact rows beyond its per-folder display budget.
 * The old project and loose arrays remain unchanged in size and order. */
export function withLibraryActivity(library, database, {seenAt, isVisibleCli, hasBackgroundWork, chatSpace}) {
  const listed = new Map([...library.pinned, ...library.projects.flatMap(project => project.chats), ...library.loose.chats]
    .map(row => [row.id, row]));
  const projects = new Set(library.projects.map(project => project.id));
  const activityChats = [], visible = chatSpace?.ids();
  // Read again only when the database changed: the Library's poll rebuilds it every few seconds for branches and pull requests.
  for (const row of storedRead(database, 'library-activity', () => database.prepare(SQL).all())) {
    if (visible && !visible.has(row.id)) continue;
    const item = chatSpace ? chatSpace.present(row) : row;
    const base = listed.get(item.id);
    const pending = item.status === 'suspended' && item.requestPending && item.requestKind;
    const requestTime = pending && Date.parse(item.requestAt);
    const completedAt = Math.max(item.finishedAt ?? 0, item.abortedAt ?? 0, item.replyEndedAt ?? 0);
    const lastUserAt = Math.max(item.lastUserAt ?? 0, item.queuedAt ?? 0);
    const facts = {
      ...lastUserAt > 0 && {lastUserAt},
      ...completedAt > 0 && {completedAt},
      ...pending && {pendingRequestId: item.requestId || item.toolCallId || undefined},
      ...requestTime > 0 && {pendingRequestAt: requestTime},
      ...(item.busy || item.waiting || hasBackgroundWork(item.id)) && {hasBackgroundWork: true},
    };
    if (base) {
      Object.assign(base, facts);
      continue;
    }
    if (item.projectId !== null && !projects.has(item.projectId)) continue;
    const unread = item.status === 'idle' && item.updatedAt > item.readAt;
    if (item.ephemeral && (!['running', 'suspended', 'idle'].includes(item.status) ||
        !isVisibleCli({status: item.status, unread, trigger: {source: item.triggerSource, client: item.triggerClient}}))) continue;
    const state = chatFields({
      status: item.status, readAt: item.readAt, updatedAt: item.updatedAt, seenAt: seenAt(item.id), waitingForEvents: !!item.waiting,
      suspension: pending ? {kind: item.requestKind} : null,
      latestRun: {finishedAt: item.finishedAt, abortedAt: item.abortedAt, abortReason: item.abortReason && {kind: item.abortReason},
        finalAssistantMessage: item.failureClass && [{failure: {class: item.failureClass, resetAt: item.resetAt}}]},
    });
    activityChats.push({id: item.id, title: item.title, projectId: item.projectId, status: item.status, ...state,
      createdAt: item.createdAt, updatedAt: item.updatedAt,
      pinned: !!item.pinned, canPin: !item.ephemeral, unread, activeAt: item.startedAt ?? item.createdAt, ...facts});
  }
  return {...library, activityChats};
}

/** Page at row boundaries. The native transport admits 4 MiB per reply. Leave space for the header
 * on page zero, which may already fill the budget with project rows. */
export function activityPage(feed, offset, limit = 0x400000) {
  const {activityChats, ...header} = feed;
  const first = offset === undefined;
  offset ??= 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > activityChats.length) return null;
  const page = first ? header : {revision: feed.revision};
  let bytes = Buffer.byteLength(JSON.stringify(page)) + 64;
  const rows = [];
  for (let i = offset; i < activityChats.length; i++) {
    const size = Buffer.byteLength(JSON.stringify(activityChats[i])) + 1;
    if (bytes + size > limit) {
      if (rows.length === 0 && !first) return null;
      return {...page, activityChats: rows, nextActivityOffset: i};
    }
    rows.push(activityChats[i]);
    bytes += size;
  }
  return {...page, activityChats: rows};
}
