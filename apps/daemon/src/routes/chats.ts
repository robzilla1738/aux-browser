import type {Context} from 'hono';
import {agentProfile} from '../agent/profile.ts';
import {chatFields, chatState} from '../aux-modules.ts';
import {createSessionTabs} from '../browser/tabs.ts';
import type {Daemon} from '../daemon.ts';
import {chatSpace, type ChatSpace} from '../chat-space.ts';
import {badRequest, DaemonError} from '../errors.ts';
import {chats, recentChats, settledReader, type ChatRow} from '../namespaces/chat-stores.ts';
import type {Env} from '../server/app.ts';
import type {RouteHandler, RouteServices} from './index.ts';

type Item = ChatRow & {title?: string | null; status?: string; unread?: boolean; pinned?: boolean; updatedAt?: Date | string; projectId?: string | null; archivedAt?: Date | null};
const ms = (value: Date | string | undefined) => (value === undefined ? 0 : new Date(value).getTime());
const iso = (value: Date | string | undefined) => new Date(value ?? 0).toISOString();

/** A chat as the browser's lists show it: the sidebar row (times in epoch milliseconds), with its state. An ephemeral chat
 * (the CLI's) is listed only while it runs, waits or is unread, so it cannot be pinned. */
export const toRow = (item: Item) => ({
  id: item.id, title: item.title ?? '', status: item.status ?? 'idle', ...chatFields(item), unread: item.unread === true, pinned: item.pinned === true,
  canPin: !item.ephemeral, createdAt: ms(item.createdAt), updatedAt: ms(item.updatedAt ?? item.createdAt), projectId: item.projectId ?? null,
});

/** What these routes use of Aux's chat store (stores/sessions.mjs) and recent-chats store (stores/recentSessions.mjs). */
interface ChatStore {
  get(accountId: number, sessionId: string): Item | undefined;
  list(accountId: number, options: object): Item[];
  search(accountId: number, text: string, options: {limit?: number; chatSpace?: ChatSpace | undefined}): Item[];
  markAllRead(accountId: number, options: object): {readAt: Date; count: number};
}
type FeedContext = {get(name: string): unknown; json(value: unknown): unknown};
interface RecentStore {
  list(accountId: number, chatSpace?: ChatSpace): Item[];
  listChats(accountId: number, options?: {activityOnly?: boolean; chatSpace?: ChatSpace | undefined}): {pinned: Item[]; recents: Item[]};
  chromeProjects(accountId: number, chatSpace?: ChatSpace): Record<string, unknown>[];
  chromeLibrary(accountId: number, row: typeof toRow, chatSpace?: ChatSpace): {projects: Record<string, unknown>[]};
  chromeSearch(accountId: number, query: string | undefined, limit: string | undefined, row: typeof toRow, archived: boolean, chatSpace?: ChatSpace): {chats: unknown[]};
  chromeFeed(c: Context<Env>, kind: 'chats' | 'library', build: (context: FeedContext) => unknown, settledOf?: (accountId: number) => (sessionId: string) => boolean, chatSpace?: ChatSpace): Promise<Response>;
}
/** Whether the person settled a chat, which the feeds' rows say (`settled: true`), read where the lifecycle keeps it. */
const settled = new WeakMap<Daemon, ReturnType<typeof settledReader>>();
const settledOf = (daemon: Daemon) => {
  let reader = settled.get(daemon);
  if (!reader) settled.set(daemon, reader = settledReader(daemon.data.paths.threadLifecycle));
  return reader;
};

const stores = async (daemon: Daemon, services: RouteServices, c: Context<Env>) => {
  const scope = chatSpace(daemon, accountOf(c), c.req.query('chatSpace'));
  const bindings = await services.bindings();
  const store = chats(daemon, bindings), chatStore: ChatStore = store, recent: RecentStore = recentChats(daemon, bindings);
  return {scope, chats: chatStore, recent, agent: agentProfile(daemon, store),
    tabs: createSessionTabs({database: accountId => bindings.stateDb(accountId).$client, bus: daemon.bus})};
};
const accountOf = (c: Context<Env>) => c.get('accountId') as number;

export const recents: RouteHandler = async (c, daemon, services) => {
  const {recent, scope} = await stores(daemon, services, c);
  return c.json(recent.list(accountOf(c), scope).map(toRow));
};

export const search: RouteHandler = async (c, daemon, services) => {
  const q = c.req.query('q');
  if (!q?.trim()) throw badRequest('q is required');
  const limit = Number(c.req.query('limit'));
  const {chats: store, scope} = await stores(daemon, services, c);
  return c.json(store.search(accountOf(c), q, {chatSpace: scope, ...Number.isInteger(limit) && limit > 0 ? {limit} : {}}).map(item => ({id: item.id, title: item.title ?? '', updatedAt: iso(item.updatedAt)})));
};

/** The chat store's own list items, newest first (the agent tools' and the CLI's recent chats). */
export const sessionRecents: RouteHandler = async (c, daemon, services) => {
  const {recent, scope} = await stores(daemon, services, c);
  return c.json(recent.list(accountOf(c), scope));
};

/** Whole chats whose title holds `q`; a search with no `q` is a bad request. */
export const sessionSearch: RouteHandler = async (c, daemon, services) => {
  const q = c.req.query('q');
  if (!q?.trim()) throw badRequest('q is required');
  const {chats: store, scope} = await stores(daemon, services, c);
  return c.json(store.search(accountOf(c), q, {chatSpace: scope}));
};

/** The chat's files, as `sessions.files.list` answers them; an unknown chat is 404 "Session not found". */
export const sessionFiles: RouteHandler = (c, _daemon, services) => services.procedure('sessions.files.list', c);

/** The Library's full-text search (Aux's chat-search.mjs): `{chats: [row]}`, each the Library's row with what matched; archived
 * chats only with `archived=1`. */
export const searchChats: RouteHandler = async (c, daemon, services) => {
  const {recent, scope} = await stores(daemon, services, c);
  return c.json(recent.chromeSearch(accountOf(c), c.req.query('q'), c.req.query('limit'), toRow, c.req.query('archived') === '1', scope));
};

const AGENT_STATUS: Record<string, string> = {approval: 'awaiting-approval', answer: 'awaiting-answer', working: 'running',
  done: 'finished-unread', failed: 'error', waiting: 'awaiting-for-inbox-events'};
const agentOf = (accountId: number, {chats: store, agent, tabs, scope}: Awaited<ReturnType<typeof stores>>, rows: readonly ReturnType<typeof toRow>[]) => {
  const {homeSessionId, avatarRevision} = agent.auxAgentView(accountId) as {homeSessionId: string | null; avatarRevision: string};
  const active = store.list(accountId, {chatSpace: scope, parent: 'all', archived: 'include', ephemeral: 'include', routines: 'include', statuses: ['running', 'suspended']});
  const waiting = new Set<string>();
  let working = false;
  for (const chat of active) {
    const current = chatState(chat);
    if (chat.status === 'suspended') waiting.add(current);
    if (!working && current === 'working' && !chat.parentId && !chat.archivedAt && !chat.ephemeral && !chat.routineId
      && (chat.trigger as {type?: string} | null | undefined)?.type !== 'standalone-routine') {
      working = true;
    }
  }
  const state = ['approval', 'answer'].find(asked => waiting.has(asked)) ?? (working ? 'working' : rows.find(row => row.id === homeSessionId)?.state ?? 'idle');
  return {name: 'Aux', homeSessionId: homeSessionId && scope && !scope.includes(homeSessionId) ? null : homeSessionId, status: AGENT_STATUS[state] ?? 'idle', avatarRevision, workingTargets: tabs.workingTargets(accountId, scope && new Set(active.map(chat => chat.id)))};
};

/** The newest recent chats the native task list shows (`kMaximumRecentTasks` in Aux's aux_native_task_feed.cc). Pinned
 * chats are all sent, however many, so pinning never pushes recents out of the list. */
export const MAXIMUM_RECENTS = 200;
/** Every pinned chat, then the newest `MAXIMUM_RECENTS` recents. */
export const withinTaskLimit = <T>(pinned: readonly T[], recents: readonly T[]) => ({pinned: [...pinned], recents: recents.slice(0, MAXIMUM_RECENTS)});

export const chatsFeed: RouteHandler = async (c, daemon, services) => {
  const used = await stores(daemon, services, c);
  return used.recent.chromeFeed(c, 'chats', context => {
    const accountId = context.get('accountId') as number, listed = used.recent.listChats(accountId, {activityOnly: true, chatSpace: used.scope});
    const shown = withinTaskLimit(listed.pinned, listed.recents), pinned = shown.pinned.map(toRow), recents = shown.recents.map(toRow);
    return context.json({pinned, recents, agent: agentOf(accountId, used, [...pinned, ...recents])});
  }, settledOf(daemon), used.scope);
};

export const library: RouteHandler = async (c, daemon, services) => {
  const {recent, scope} = await stores(daemon, services, c);
  return recent.chromeFeed(c, 'library', context => context.json(recent.chromeLibrary(context.get('accountId') as number, toRow, scope)), settledOf(daemon), scope);
};

/** The account's Projects, not archived, as the Library lists them. */
export const projects: RouteHandler = async (c, daemon, services) => {
  const {recent, scope} = await stores(daemon, services, c);
  return c.json(recent.chromeProjects(accountOf(c), scope));
};

/** A chat's state for the browser: `deleted` when there is no such chat. */
export const state: RouteHandler = async (c, daemon, services) => {
  const {chats: store, scope} = await stores(daemon, services, c);
  const item = scope && !scope.includes(c.req.param('sessionId')!) ? undefined : store.get(accountOf(c), c.req.param('sessionId')!) as Item | undefined;
  return c.json({state: item ? chatFields(item).state : 'deleted'});
};

/** A row action on a chat, done by its `sessions` procedure (which tells the lists and the feeds); an unknown chat is 404
 * "Session not found". `body` makes the procedure's input from the request's own. */
const action = (procedure: string, body: (sent: Record<string, unknown>) => Record<string, unknown> = () => ({})): RouteHandler => async (c, daemon, services) => {
  // The chat is looked for before the request is read, as today's routes do.
  const {chats: store, scope} = await stores(daemon, services, c);
  if ((scope && !scope.includes(c.req.param('sessionId')!)) || !store.get(accountOf(c), c.req.param('sessionId')!)) throw new DaemonError('NOT_FOUND', 'Session not found');
  const sent = (await c.req.json().catch(() => ({}))) as unknown;
  const reply = await services.procedure(procedure, c, body(sent && typeof sent === 'object' ? sent as Record<string, unknown> : {}));
  return reply.ok ? c.json({ok: true}) : reply;
};
export const rename = action('sessions.update', ({title}) => {
  if (typeof title !== 'string') throw badRequest('title is required');
  return {title};
});
export const archive = action('sessions.archive');
export const unarchive = action('sessions.unarchive');
export const remove = action('sessions.delete');
export const markRead = action('sessions.markRead');
export const pin = action('sessions.update', () => ({pinned: true}));
export const unpin = action('sessions.update', () => ({pinned: false}));
export const moveToProject = action('sessions.moveToProject', ({projectId}) => {
  if (projectId !== null && typeof projectId !== 'string') throw badRequest('projectId must be a string or null');
  return {projectId};
});

/** Every chat read now: `{readAt, count}`. */
export const markAllRead: RouteHandler = async (c, daemon, services) => {
  const {chats: store, scope} = await stores(daemon, services, c);
  const {readAt, count} = store.markAllRead(accountOf(c), {chatSpace: scope});
  return c.json({readAt: iso(readAt), count});
};
