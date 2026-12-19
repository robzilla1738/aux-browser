import {and, eq, isNull, or, sql} from 'drizzle-orm';
import type {ChatSpace} from '../chat-space.ts';
import type {Bindings} from '../bindings.ts';
import {ProjectTable, SessionTable as chat, SessionTurnTable as turn} from './schema/state.ts';

/** Local inventory for Settings. No transcripts, private windows or temporary chats. */
export function auxSessions(database: ReturnType<Bindings['stateDb']>, space?: ChatSpace) {
  return database.select({
    chatId: chat.id, title: chat.title, folder: ProjectTable.name, lastActive: chat.updatedAt,
    model: sql<string | null>`coalesce(json_extract(${chat.model}, '$.modelId'), json_extract(${chat.model}, '$.id'))`,
    turns: sql<number>`count(${turn.id})`,
    tokens: sql<number | null>`sum(json_extract(${turn.tokenUsage}, '$.totalTokens'))`,
  }).from(chat).leftJoin(ProjectTable, eq(ProjectTable.id, space?.projectColumn ?? chat.projectId))
    .leftJoin(turn, and(eq(turn.sessionId, chat.id), or(isNull(chat.branchedFrom), sql`${turn.startedAt} >= ${chat.createdAt}`)))
    .where(and(space?.condition, eq(chat.incognito, false), eq(chat.ephemeral, false)))
    .groupBy(chat.id).all().map(row => ({...row, lastActive: row.lastActive.getTime(), source: 'aux', key: row.chatId}));
}
