import {eq, sql} from 'drizzle-orm';
import type {BaseSQLiteDatabase} from 'drizzle-orm/sqlite-core';
import {SessionTable, SessionTurnTable} from './schema/state.ts';
import {updateOpenSessionTurnForNewMessage, type TranscriptRow} from './turns.ts';
import type {CommitPriority, ProviderCommitBatch} from './commit-batch.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Database = BaseSQLiteDatabase<'sync', any, any>;
type Message = Record<string, unknown> & {role?: string; timestamp?: number};

export interface StateChatStoreOptions {
  database: Database;
  sessionId: string;
  /** Appends one row to the chat's transcript and returns its id (Aux's stores/transcripts.mjs `append`),
   * or `{id, jsonlReadSize}` (its `appendWithSize`) to encode the row once. */
  append(message: Message): string | {id: string; jsonlReadSize: number};
  /** Optional shared SQLite commit batcher (coalesces <=64 concurrent subagent commits into 1 transaction). */
  commitBatch?: ProviderCommitBatch;
  /** Optional priority hint for batched commits ('active-visible' | 'normal' | 'background'). */
  commitPriority?: CommitPriority;
}

export function createStateChatStore({database, sessionId, append, commitBatch, commitPriority}: StateChatStoreOptions) {
  const update = (fields: Partial<typeof SessionTable.$inferInsert>) => database.update(SessionTable).set({...fields, updatedAt: new Date()}).where(eq(SessionTable.id, sessionId)).run();
  const applyMessageRow = (row: TranscriptRow, message: Message, db: Database) => {
    db.update(SessionTable).set({transcriptRevision: sql`${SessionTable.transcriptRevision} + 1`, updatedAt: new Date(),
      ...message.role === 'compaction' ? {latestCompactionMessageOffset: Number(row.id)} : {}}).where(eq(SessionTable.id, sessionId)).run();
    updateOpenSessionTurnForNewMessage(db, sessionId, row);
  };
  return {
    appendMessage(message: Message): string | Promise<string> {
      const appended = append(message);
      const id = typeof appended === 'string' ? appended : appended.id;
      const jsonlReadSize = typeof appended === 'string' ? Buffer.byteLength(`${JSON.stringify(message)}\n`) : appended.jsonlReadSize;
      const row: TranscriptRow = {id, jsonlReadSize, msg: message};
      if (commitBatch) {
        return commitBatch.enqueue(sessionId, () => {
          applyMessageRow(row, message, database);
          return id;
        }, commitPriority);
      }
      database.transaction(tx => applyMessageRow(row, message, tx as unknown as Database));
      return id;
    },
    setStatus: (status: string) => void update({status}),
    setQueues: ({queuedMessages, steeringMessages}: {queuedMessages: unknown[]; steeringMessages: unknown[]}) => void update({queuedMessages, steeringMessages}),
    setSuspension: (suspension: unknown) => void update({suspension}),
    setContextWindow: (contextWindow: {usedTokens: number; totalTokens: number}) => void update({contextWindow}),
    /** The turn opens with its `started` row (6.3); nothing to write before it. */
    startTurn: () => {},
    finishTurn: (turnId: string, {filesChanged}: {filesChanged: unknown[]}) => void database.update(SessionTurnTable).set({filesChanged})
      .where(sql`${SessionTurnTable.sessionId} = ${sessionId} AND ${SessionTurnTable.turnId} = ${turnId}`).run(),
  };
}

export const BOOKKEEPING_ROLES: ReadonlySet<string> = new Set(['turn-lifecycle', 'steering', 'goal-check', 'verify-evidence']);
const inContext = (message: Message) => !BOOKKEEPING_ROLES.has(message.role ?? '') && message.role !== 'compaction' && !(message.role === 'assistant' && message.stopReason === 'aborted');

export function chatContext(rows: readonly {id: string; msg: Message}[], pointer?: number): Message[] {
  const at = pointer === undefined ? rows.findLastIndex(row => row.msg.role === 'compaction') : pointer === 0 ? -1 : rows.findIndex(row => row.id === String(pointer) && row.msg.role === 'compaction');
  if (at < 0) return rows.map(row => row.msg).filter(inContext);
  const compaction = rows[at]!.msg, keptId = compaction.firstKeptEntryId, keptTime = compaction.firstKeptMessageTimestamp;
  let from: number;
  if (typeof keptId === 'string' || typeof keptId === 'number') {
    from = rows.findIndex(row => row.id === String(keptId));
    if (from < 0) throw Error(`Compaction row ${rows[at]!.id} keeps from ${keptId}, which the transcript does not have`);
  } else if (typeof keptTime === 'number') {
    from = rows.findIndex(row => row.msg.role !== 'compaction' && typeof row.msg.timestamp === 'number' && row.msg.timestamp >= keptTime);
    if (from < 0) throw Error(`Compaction row ${rows[at]!.id} keeps from ${keptTime}, and no row is that late`);
  } else from = at + 1;
  return [compaction, ...rows.slice(from).map(row => row.msg).filter(inContext)];
}

export const sameMessage = (a: Message, b: Message) => {
  const id = (message: Message) => (message.metadata as {steeringMessageId?: string} | undefined)?.steeringMessageId;
  if (id(a) || id(b)) return id(a) === id(b);
  return a.timestamp === b.timestamp && JSON.stringify(a.content) === JSON.stringify(b.content);
};
/** The queues as restored at load (9.4): minus what the context already holds. */
export function restoredQueues(context: readonly Message[], stored: {queuedMessages: unknown; steeringMessages: unknown}) {
  const keep = (list: unknown) => (Array.isArray(list) ? list as Message[] : []).filter(message => !context.some(other => sameMessage(other, message)));
  return {queuedMessages: keep(stored.queuedMessages), steeringMessages: keep(stored.steeringMessages)};
}
