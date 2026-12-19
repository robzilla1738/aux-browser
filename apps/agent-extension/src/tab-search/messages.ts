// The bar's "In messages": chats whose messages hold the words typed, from the daemon's full-text index
// (`chats.search`), each with the passage that matched and the words lit in it; and a chat or Project named by a pasted
// link or ID (platform/aux-links.ts), shown only once the daemon knows it.
import type {Daemon} from '../platform/daemon.ts';
import {auxAddress} from '../platform/pages.ts';

/** `role`: whose message matched; `activity` is the agent's work (a command's output, a file it read), which the chat
 * opens to without a message to go to. */
export type MessageHit = {chatId: string; title: string; turnId: string; role: 'user' | 'assistant' | 'activity'; snippet: string; updatedAt: number};
const ROLES = new Set<unknown>(['user', 'assistant', 'activity']);
export type Pasted = {kind: 'chat' | 'project'; id: string; title: string};

/** Fewer letters than this find nearly every message. */
export const MESSAGE_QUERY_MIN = 2;

type Found = {chats?: {sessionId?: unknown; title?: unknown; updatedAt?: unknown; match?: {turnId?: unknown; role?: unknown; snippet?: unknown} | null}[]};

export async function searchMessages(daemon: Daemon, accountId: number, query: string, limit: number, signal: AbortSignal): Promise<MessageHit[]> {
  const found = (await daemon.query('chats.search', {accountId, q: query, limit}, signal)) as Found | null;
  return (found?.chats ?? []).flatMap(chat => {
    const {sessionId, title, updatedAt, match} = chat;
    if (typeof sessionId !== 'string' || !match || typeof match.turnId !== 'string' || typeof match.snippet !== 'string' || !ROLES.has(match.role)) return [];
    return [{chatId: sessionId, title: typeof title === 'string' ? title : '', turnId: match.turnId, role: match.role as MessageHit['role'], snippet: match.snippet.replace(/\s+/g, ' ').trim(), updatedAt: new Date(typeof updatedAt === 'string' || typeof updatedAt === 'number' ? updatedAt : 0).getTime()}];
  });
}

/** Where each word of the query stands in `text`, without regard to case, as [start, end) ranges in order, overlaps joined. */
export function highlights(text: string, query: string): [number, number][] {
  const haystack = text.toLocaleLowerCase();
  const ranges: [number, number][] = [];
  for (const word of new Set(query.toLocaleLowerCase().split(/\s+/).filter(Boolean))) {
    for (let at = haystack.indexOf(word); at !== -1; at = haystack.indexOf(word, at + word.length)) ranges.push([at, at + word.length]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  return ranges.reduce<[number, number][]>((joined, range) => {
    const last = joined.at(-1);
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else joined.push([...range]);
    return joined;
  }, []);
}

/** The chat's page, opened at the message (app/chat-row.ts `routeOf`: `turnId`, `role` and the words to find there). */
export function messageAddress(extensionId: string, accountId: number, hit: MessageHit, query: string): string {
  const at = hit.role === 'activity' ? '' : `?${new URLSearchParams({turnId: hit.turnId, role: hit.role, q: query})}`;
  return `chrome-extension://${extensionId}/${auxAddress(`/u/${accountId}/tasks/${encodeURIComponent(hit.chatId)}${at}`)}`;
}

export const pastedAddress = (extensionId: string, accountId: number, pasted: Pasted): string =>
  `chrome-extension://${extensionId}/${auxAddress(`/u/${accountId}/${pasted.kind === 'chat' ? 'tasks' : 'projects'}/${encodeURIComponent(pasted.id)}`)}`;

/** What a pasted link or ID names, if the daemon has it: a chat by its title, a Project by its name. */
export async function resolvePasted(daemon: Daemon, accountId: number, named: {kind: 'chat' | 'project'; id: string}, signal: AbortSignal): Promise<Pasted | undefined> {
  if (named.kind === 'chat') {
    const chat = (await daemon.query('sessions.get', {accountId, sessionId: named.id}, signal).catch(() => null)) as {id?: string; title?: string} | null;
    return chat?.id === named.id ? {...named, title: chat.title ?? ''} : undefined;
  }
  const project = (await daemon.query('projects.get', {accountId, projectId: named.id}, signal).catch(() => null)) as {id?: string; name?: string} | null;
  return project?.id === named.id ? {...named, title: project.name ?? ''} : undefined;
}
