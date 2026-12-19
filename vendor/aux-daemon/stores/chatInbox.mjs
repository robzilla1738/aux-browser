/* See THIRD_PARTY.md for applicable source credits. */
import {chatState, storedRead} from './chatState.mjs';

export const INBOX_STATUSES = Object.freeze(['approval', 'question', 'failed', 'working', 'plan', 'done']);
/** Urgency for non-running inbox rows, with unseen completions last. */
export const NEEDS_YOU_ORDER = Object.freeze(['approval', 'question', 'failed', 'plan', 'done']);
/** The statuses the menu bar's count and badge stand for: the chat can't go on without the person. */
export const BLOCKING = Object.freeze(['approval', 'question', 'failed']);

const ms = value => {
  const at = value === undefined || value === null ? NaN : typeof value === 'number' ? value : new Date(value).getTime();
  return Number.isFinite(at) && at > 0 ? at : 0;
};

/** A chat's inbox entry from chatState's facts (`status`, `suspension`, `latestRun`, `readAt`, `seenAt`, `updatedAt`,
 * `waitingForEvents`) plus `planning` (plan mode is on) and `background` (sub-chats, queued messages or live work it
 * waits on); undefined when it asks nothing. */
export function inboxOf(chat) {
  const state = chatState(chat), run = chat.latestRun ?? {};
  const ended = ms(run.finishedAt) || ms(run.abortedAt) || ms(chat.updatedAt);
  if (state === 'approval' || state === 'answer') return {status: state === 'approval' ? 'approval' : 'question', since: ms(chat.suspension?.createdAt) || ms(chat.updatedAt)};
  if (state === 'failed' || state === 'limited') return {status: 'failed', since: ended};
  if (state === 'working') return {status: 'working', since: ms(run.startedAt) || ms(chat.updatedAt)};
  if (chat.background || state === 'waiting') return {status: 'working', since: ended || ms(run.startedAt), waiting: true};
  if (chat.planning && chat.status === 'idle' && run.finishedAt && !run.abortReason && run.finalAssistantMessage?.at?.(-1)?.stopReason === 'stop')
    return {status: 'plan', since: ms(run.finishedAt)};
  if (state === 'done') return {status: 'done', since: ended};
  return undefined;
}

/** The Library and menu keep unread completions in Recent, with their status and notifications intact. */
export const needsAttention = inbox => inbox.status !== 'working' && inbox.status !== 'done';

/** The newest first within each priority. */
export const byUrgency = (a, b) => NEEDS_YOU_ORDER.indexOf(a.status) - NEEDS_YOU_ORDER.indexOf(b.status) || b.since - a.since;

/** The feeds' shelves from rows carrying `inbox` and `settled`: Working (newest start first) and Needs you, by id, each
 * only when it has any; undefined when both are empty, so a feed with nothing to say keeps its recorded shape. A settled
 * chat is done for now and is on neither (the daemon unsettles it when it runs, asks or fails again). */
export function shelvesOf(rows) {
  const seen = new Set(), listed = rows.filter(row => row?.inbox && !row.settled && !seen.has(row.id) && seen.add(row.id));
  const working = listed.filter(row => row.inbox.status === 'working').sort((a, b) => b.inbox.since - a.inbox.since).map(row => row.id);
  const needsYou = listed.filter(row => needsAttention(row.inbox)).sort((a, b) => byUrgency(a.inbox, b.inbox)).map(row => row.id);
  return working.length || needsYou.length ? {working, needsYou} : undefined;
}

// Every chat's facts in one read: its request, its latest run's ends and reply, plan mode, and what it still waits on.
const SQL = `
WITH RECURSIVE busy_parent(id) AS (
  SELECT parent_id FROM sessions WHERE parent_id IS NOT NULL AND archived_at IS NULL AND status IN ('running','suspended')
  UNION
  SELECT s.parent_id FROM sessions s JOIN busy_parent p ON s.id = p.id WHERE s.parent_id IS NOT NULL
)
SELECT s.id, s.status, s.read_at * 1000 AS readAt, s.updated_at * 1000 AS updatedAt,
  json_extract(s.suspension,'$.kind') AS requestKind, json_extract(s.suspension,'$.createdAt') AS requestAt,
  json_extract(s.suspension,'$.response') IS NOT NULL AS answered, json_extract(s.suspension,'$.error') IS NOT NULL AS refused,
  coalesce(json_extract(s.tool_state,'$.plan'), 0) = 1 AS planning,
  json_array_length(s.tool_state,'$.coder.automations') > 0 AS armed,
  (s.id IN busy_parent OR CASE WHEN s.queued_messages != '[]' AND json_valid(s.queued_messages) THEN json_array_length(s.queued_messages) > 0 ELSE 0 END
    OR CASE WHEN s.steering_messages != '[]' AND json_valid(s.steering_messages) THEN json_array_length(s.steering_messages) > 0 ELSE 0 END) AS busy,
  r.started_at * 1000 AS startedAt, r.finished_at * 1000 AS finishedAt, r.aborted_at * 1000 AS abortedAt,
  json_extract(r.abort_reason,'$.kind') AS abortReason, json_extract(r.final_assistant_message,'$[#-1].failure.class') AS failureClass,
  json_extract(r.final_assistant_message,'$[#-1].stopReason') AS stopReason
FROM sessions s
LEFT JOIN session_turns r ON r.id = (SELECT t.id FROM session_turns t WHERE t.session_id = s.id ORDER BY t.id DESC LIMIT 1)
WHERE s.archived_at IS NULL AND s.status IN ('running','suspended','errored','aborted','idle')`;

// Only materialize the facts a feed will display. The recursive parent
// query still sees every descendant, even those outside the feed. Menu and
// account-wide callers still get all rows. Share overlaps within one revision.
function inboxRows(database, ids) {
  const memo = storedRead(database, 'inbox', () => ({rows: new Map(), complete: false}));
  if (!ids) {
    if (!memo.complete) {
      memo.rows = new Map(database.prepare(SQL).all().map(row => [row.id, row]));
      memo.complete = true;
    }
    return memo.rows.values();
  }
  const wanted = new Set(ids);
  if (!memo.complete) {
    const missing = [...wanted].filter(id => !memo.rows.has(id));
    if (missing.length) {
      const rows = database.prepare(SQL + ' AND s.id IN (SELECT value FROM json_each(?))').all(JSON.stringify(missing));
      for (const row of rows) memo.rows.set(row.id, row);
    }
  }
  return [...wanted].map(id => memo.rows.get(id)).filter(Boolean);
}

/** Visits and live work are evaluated again even for cached database rows. */
export function inboxIndex(database, {seenAt = () => undefined, background = () => false, ids} = {}) {
  const index = new Map();
  for (const row of inboxRows(database, ids)) {
    const entry = inboxOf({
      status: row.status, readAt: row.readAt, updatedAt: row.updatedAt, seenAt: seenAt(row.id), waitingForEvents: !!row.armed,
      suspension: row.requestKind ? {kind: row.requestKind, createdAt: row.requestAt, ...row.answered ? {response: true} : {}, ...row.refused ? {error: true} : {}} : null,
      latestRun: {startedAt: row.startedAt, finishedAt: row.finishedAt, abortedAt: row.abortedAt, abortReason: row.abortReason ? {kind: row.abortReason} : undefined,
        finalAssistantMessage: [{stopReason: row.stopReason, ...row.failureClass ? {failure: {class: row.failureClass}} : {}}]},
      planning: !!row.planning, background: !!row.busy || (row.status === 'idle' && !!background(row.id)),
    });
    if (entry) index.set(row.id, entry);
  }
  return index;
}

/** Rows with their `inbox` and, when settled, `settled: true`, each added only when it applies (a row with neither is
 * returned as it was). `settledOf(id)` says whether the person settled the chat. */
export const withInbox = (rows, index, settledOf) => (Array.isArray(rows) ? rows : []).map(row => {
  if (!row || typeof row !== 'object') return row;
  const inbox = index.get(row.id), settled = settledOf?.(row.id) === true;
  return inbox || settled ? {...row, ...inbox ? {inbox} : {}, ...settled ? {settled: true} : {}} : row;
});
