import {existsSync, mkdirSync, readdirSync} from 'node:fs';
import path from 'node:path';
import {sql, type SQL} from 'drizzle-orm';
import {alias} from 'drizzle-orm/sqlite-core';
import {rrulestr} from 'rrule';
import {RoutineTable, SessionTable, SessionTurnTable} from './schema/state.ts';
export {getCitationSources, textContent} from './citation-sources.ts';

/** A chat that has not run (data-layer.md: every insert writes it). */
export const DEFAULT_SESSION_CONTEXT_WINDOW = Object.freeze({usedTokens: 0, totalTokens: 0});
export const TERMINAL_STATUSES: readonly string[] = Object.freeze(['idle', 'errored', 'interrupted', 'aborted']);
/** Whether a status has a run owning the chat (its live work). */
export const hasLiveTodoState = (status: string | undefined) => status === 'running' || status === 'suspended';

export const createDefaultToolState = (cwd: string) => ({todo: {todos: []}, execution: {totalRunMs: 0}, bash: {cwd}, skills: {}, question: {}, subagent: {subagents: []}});
/** The all-zero usage object. */
export const createDefaultTokenUsage = () => ({input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}});

export function trackExecutionStatusChange<T extends {execution?: {totalRunMs?: number; startedAt?: number}}>(toolState: T, {wasRunning, isRunning}: {wasRunning: boolean; isRunning: boolean}, now = Date.now()): T {
  if (wasRunning === isRunning) return toolState;
  const execution = {totalRunMs: toolState?.execution?.totalRunMs ?? 0, ...toolState?.execution};
  if (isRunning) return {...toolState, execution: {...execution, startedAt: now}};
  const {startedAt, ...rest} = execution;
  return {...toolState, execution: {...rest, totalRunMs: rest.totalRunMs + (startedAt === undefined ? 0 : Math.max(0, now - startedAt))}};
}

/** `updated_at` is set and `read_at` is missing or earlier. */
export const isSessionUnread = (session: {updatedAt?: Date | null; readAt?: Date | null}) =>
  !!session.updatedAt && (!session.readAt || new Date(session.readAt).getTime() < new Date(session.updatedAt).getTime());
/** An ephemeral chat with `archived_at` set: claimed for deletion. */
export const isEphemeralPurgePending = (session: {ephemeral?: boolean | null; archivedAt?: Date | null}) => !!session.ephemeral && !!session.archivedAt;
export const purgeLeaseKey = (accountId: number, sessionId: string) => `${accountId}:${sessionId}`;

/** The `read_at` that marks chats read: `at` if its whole second is not before their newest `updated_at`, else that second plus one. */
export function readAtAfterLatestUpdatedAt(at: Date, sessions: readonly {updatedAt?: Date | null}[]): Date {
  const newest = Math.max(0, ...sessions.map(session => session.updatedAt ? Math.floor(new Date(session.updatedAt).getTime() / 1000) : 0));
  return Math.floor(at.getTime() / 1000) >= newest ? at : new Date((newest + 1) * 1000);
}

type Message = {role?: string; timestamp?: number; turnId?: string; event?: string; id?: string; steeringId?: string; toolCallId?: string; toolName?: string; content?: unknown; details?: unknown};
/** A stable key for a transcript message, for de-duplication: by turn id and event for lifecycle rows, by steering id for
 * steering rows, by tool-call id for tool results, else by role, timestamp and optionally index. */
export function buildMessageKey(message: Message, index?: number): string {
  if (message.role === 'turn-lifecycle') return `turn:${message.turnId}:${message.event}`;
  if (message.role === 'steering' && (message.steeringId ?? message.id)) return `steering:${message.steeringId ?? message.id}`;
  if (message.role === 'toolResult' && message.toolCallId) return `tool:${message.toolCallId}`;
  return `${message.role}:${message.timestamp}${index === undefined ? '' : `:${index}`}`;
}

type Row = {id: string | number; msg: {role?: string; timestamp?: number}};
/** The row id a compaction keeps from: its `firstKeptEntryId`, or for an old record the first row at or after its `firstKeptMessageTimestamp`. */
export function resolveCompactionFirstKeptEntryId(rows: readonly Row[], compaction: {firstKeptEntryId?: string; firstKeptMessageTimestamp?: number}) {
  if (compaction.firstKeptEntryId !== undefined) return compaction.firstKeptEntryId;
  const kept = compaction.firstKeptMessageTimestamp;
  return kept === undefined ? undefined : rows.find(row => (row.msg.timestamp ?? 0) >= kept)?.id;
}
/** The id of the last compaction row among `rows`, or 0 (what `latest_compaction_message_offset` is set to). */
export const latestCompactionOffset = (rows: readonly Row[]) => Number(rows.findLast(row => row.msg.role === 'compaction')?.id ?? 0);

/** The 15 columns a list row selects. */
export const sessionListColumns = Object.freeze({id: SessionTable.id, projectId: SessionTable.projectId, parentId: SessionTable.parentId, branchedFrom: SessionTable.branchedFrom,
  title: SessionTable.title, trigger: SessionTable.trigger, routineId: SessionTable.routineId, status: SessionTable.status, suspension: SessionTable.suspension,
  incognito: SessionTable.incognito, ephemeral: SessionTable.ephemeral, readAt: SessionTable.readAt, archivedAt: SessionTable.archivedAt, pinnedAt: SessionTable.pinnedAt, createdAt: SessionTable.createdAt,
  updatedAt: SessionTable.updatedAt});

/** ORDER BY of the chat list (data-layer.md, `compareSessionListOrder`): chats waiting on the user first (suspended with an
 * unanswered approval, question or action confirmation), then the latest turn's start (or creation), then id; `desc` puts
 * the newest first. `latestStartedAt` is the joined latest turn's start where the query has it. */
export function sessionListOrderBy(order: 'asc' | 'desc' = 'desc', latestStartedAt?: SQL): SQL[] {
  const waiting = sql`CASE WHEN ${SessionTable.status} = 'suspended' AND json_extract(${SessionTable.suspension}, '$.kind') IN ('approval', 'ask-user-question', 'action-confirmation', 'secret-request')
    AND json_extract(${SessionTable.suspension}, '$.response') IS NULL AND json_extract(${SessionTable.suspension}, '$.error') IS NULL THEN 0 ELSE 1 END`;
  const started = latestStartedAt ?? sql`(SELECT ${SessionTurnTable.startedAt} FROM ${SessionTurnTable} WHERE ${SessionTurnTable.sessionId} = ${SessionTable.id} ORDER BY ${SessionTurnTable.id} DESC LIMIT 1)`;
  const direction = order === 'asc' ? sql`ASC` : sql`DESC`;
  return [waiting, sql`COALESCE(${started}, ${SessionTable.createdAt}) ${direction}`, sql`${SessionTable.id} ${direction}`];
}

/** For each chat its `session_turns` row with the highest id (joined into list queries on that id), and a chat's routine. */
export const LatestSessionTurnTable = alias(SessionTurnTable, 'latest_session_run');
export const SessionRoutineTable = alias(RoutineTable, 'session_routine');

/** A recurrence rule as a short human phrase: the `rrule` package's own English, capitalised. */
export function formatRoutineSchedule({rrule}: {rrule?: string | null}): string | undefined {
  if (!rrule) return undefined;
  try {
    const text = rrulestr(rrule).toText();
    return text.charAt(0).toUpperCase() + text.slice(1);
  } catch {
    return undefined;
  }
}

const CHAT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const localDay = (at: Date) => `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
export function sessionFolders(sessionsRoot: (accountId: number) => string, write: <R>(work: () => R) => R = work => work()) {
  return {
    /** Returns a chat's control folder, creating it. */
    ensureSessionDir(session: {id: string; createdAt: Date | number | string}, accountId: number) {
      if (!CHAT_ID.test(session.id)) throw Error('Not a chat id');
      const folder = path.join(sessionsRoot(accountId), `${localDay(new Date(session.createdAt))}_${session.id}`);
      write(() => mkdirSync(folder, {recursive: true}));
      return folder;
    },
    /** A chat's control folder when its date prefix is not known, the one holding a transcript first; undefined when none. */
    findSessionStorageDirById(accountId: number, id: string) {
      if (!CHAT_ID.test(id)) return undefined;
      let names: string[] = [];
      try {
        names = readdirSync(sessionsRoot(accountId)).filter(name => name.length === 11 + id.length && /^\d{4}-\d\d-\d\d_/.test(name) && name.slice(11) === id);
      } catch {
        return undefined;
      }
      const found = names.find(name => existsSync(path.join(sessionsRoot(accountId), name, 'messages.jsonl'))) ?? names[0];
      return found ? path.join(sessionsRoot(accountId), found) : undefined;
    },
  };
}
