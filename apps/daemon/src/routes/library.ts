import type {Context} from 'hono';
import {realpath, stat} from 'node:fs/promises';
import path from 'node:path';
import type {Daemon} from '../daemon.ts';
import {chatSpace, type ChatSpace} from '../chat-space.ts';
import {DaemonError} from '../errors.ts';
import {capture} from '../launch.ts';
import {chats} from '../namespaces/chat-stores.ts';
import {isInside} from '../namespaces/meta.ts';
import type {Env} from '../server/app.ts';
import type {RouteHandler, RouteServices} from './index.ts';

const EXTENSION = 'chrome-extension://gokkffaiccpmoeodpmeamcjajcagjmkm';
type Chat = {id: string; status?: string; archivedAt?: Date | null; title?: string | null; ephemeral?: boolean; model?: {provider?: string} | null;
  suspension?: {id?: string; kind?: string; toolCallId?: string; request?: {scope?: {type?: string}} | null; response?: unknown; error?: unknown} | null};
interface Store {
  get(accountId: number, sessionId: string): Chat | undefined;
  listPreviewItems(accountId: number, options: object): Chat[];
  update(accountId: number, sessionId: string, changes: Record<string, unknown>): unknown;
  archiveAll(accountId: number, options: object, at?: Date): Chat[];
}
const storeOf = async (daemon: Daemon, services: RouteServices): Promise<Store> => chats(daemon, await services.bindings());
const accountOf = (c: Context<Env>) => c.get('accountId') as number;
/** The chats the list actions act on: top level, not a routine's, not ephemeral, not archived (the store's defaults). */
const listed = (store: Store, accountId: number, statuses: string[], chatSpace?: ChatSpace) => store.listPreviewItems(accountId, {parent: 'root', chatSpace, ...statuses ? {statuses} : {}});
const WAITING = ['running', 'suspended'];

/** A procedure on one chat; its refusal is thrown as the route's. */
async function onChat(c: Context<Env>, services: RouteServices, procedure: string, sessionId: string) {
  const reply = await services.procedure(procedure, c, {}, {sessionId});
  if (!reply.ok) {
    const {error} = (await reply.json().catch(() => ({}))) as {error?: {code?: string; message?: string}};
    throw new DaemonError((error?.code ?? 'INTERNAL_SERVER_ERROR') as 'INTERNAL_SERVER_ERROR', error?.message ?? `${procedure} failed`);
  }
}

/** Reads a JSON object body; an empty body is `{}`, anything else that is not an object is undefined. */
const bodyOf = async (c: Context<Env>): Promise<Record<string, unknown> | undefined> => {
  const text = await c.req.text();
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
};

/** The chat's own task folder, or a folder inside it, in Finder: `{ok: true, path}` relative to the task folder. */
export const openFolder: RouteHandler = async (c, daemon, services) => {
  const accountId = accountOf(c), sessionId = c.req.param('sessionId')!;
  const space = chatSpace(daemon, accountId, c.req.query('chatSpace'));
  if ((space && !space.includes(sessionId)) || !(await storeOf(daemon, services)).get(accountId, sessionId)) throw new DaemonError('NOT_FOUND', 'Session not found');
  const body = await bodyOf(c);
  const asked = body?.path;
  if (!body || (asked !== undefined && (typeof asked !== 'string' || !asked.trim()))) throw new DaemonError('BAD_REQUEST', 'Invalid session open-folder request');
  const root = path.join(daemon.data.paths.accountTaskRoot(accountId), 'sessions', sessionId);
  const folder = path.resolve(root, typeof asked === 'string' ? asked.trim() : '.');
  if (!isInside(root, folder)) throw new DaemonError('FORBIDDEN', 'Folder is outside the session directory');
  const found = await stat(folder).catch(() => null);
  if (!found) throw new DaemonError('NOT_FOUND', 'Folder not found');
  if (!found.isDirectory()) throw new DaemonError('BAD_REQUEST', 'Path is not a folder');
  // A link inside that leads out is refused as well.
  if (!isInside(await realpath(root), await realpath(folder))) throw new DaemonError('FORBIDDEN', 'Folder is outside the session directory');
  const {exitCode} = await capture(daemon, '/usr/bin/open', [folder], {timeoutMs: 30_000});
  if (exitCode !== 0) throw new DaemonError('INTERNAL_SERVER_ERROR', 'Failed to open folder');
  return c.json({ok: true, path: path.relative(root, folder) || '.'});
};

/** Stops every running or waiting chat of the list, each as its own Stop does: `{stopped}`. */
export const stopAll: RouteHandler = async (c, daemon, services) => {
  const store = await storeOf(daemon, services), accountId = accountOf(c);
  const space = chatSpace(daemon, accountId, c.req.query('chatSpace'));
  const stopping = listed(store, accountId, WAITING, space);
  for (const chat of stopping) await onChat(c, services, 'sessions.interrupt', chat.id);
  return c.json({stopped: stopping.length});
};

/** Archives every chat of the list, pinned and Project chats included, running and waiting ones aborted first, all at one
 * time: `{count, sessions}` with the full records. One statement archives them, and each chat's `session:updated` is the store's. */
export const archiveAll: RouteHandler = async (c, daemon, services) => {
  const store = await storeOf(daemon, services), accountId = accountOf(c);
  const space = chatSpace(daemon, accountId, c.req.query('chatSpace'));
  for (const chat of listed(store, accountId, WAITING, space)) await onChat(c, services, 'sessions.abort', chat.id);
  const sessions = store.archiveAll(accountId, {parent: 'root', chatSpace: space}, new Date());
  return c.json({count: sessions.length, sessions});
};

/** A button of the sidebar's popover. Review and Answer are finished in the chat; Approve and Deny answer the waiting request.
 * Always `{clientAction: "open-url", granted, url}`, the chat's page for the Library to open. */
export const resolvePopoverAction: RouteHandler = async (c, daemon, services) => {
  const body = await bodyOf(c);
  const text = (value: unknown) => typeof value === 'string' && value.length > 0;
  const given = body?.accountId;
  if (!body || !text(body.sessionId) || !text(body.popoverId) || !text(body.actionId) || (given !== undefined && !(Number.isSafeInteger(given) && (given as number) >= 0))) {
    throw new DaemonError('BAD_REQUEST', 'Invalid popover action request');
  }
  // The query's account (checked by the shell), else the body's.
  const fromQuery = c.req.query('accountId') !== undefined;
  if (!fromQuery && given === undefined) throw new DaemonError('BAD_REQUEST', 'accountId is required');
  const accountId = fromQuery ? accountOf(c) : given as number;
  if (!daemon.data.accounts.getAccount(accountId)) throw new DaemonError('NOT_FOUND', 'Account not found');
  const sessionId = body.sessionId as string, space = chatSpace(daemon, accountId, c.req.query('chatSpace'));
  const chat = space && !space.includes(sessionId) ? undefined : (await storeOf(daemon, services)).get(accountId, sessionId);
  if (!chat) throw new DaemonError('NOT_FOUND', 'Session not found');
  const answer = (granted: boolean) => c.json({clientAction: 'open-url', granted, url: `${EXTENSION}/main.html#/u/${accountId}/tasks/${sessionId}`});
  if (body.actionId === 'review' || body.actionId === 'answer') return answer(false);
  const {chatPopover} = await import('../engine/popover.ts'), popover = chatPopover(chat);
  if (!popover || popover.id !== body.popoverId) throw new DaemonError('NOT_FOUND', 'Popover not found');
  if (!popover.actions.some(action => action.id === body.actionId)) throw new DaemonError('BAD_REQUEST', 'Invalid popover action');
  const [{isReadOnlyScope}, {DAEMON_PROVIDERS}, {loadAgentServer}] = await Promise.all([import('../agent/approvals.ts'),
    import('../provider-cli/aux-daemon.mjs') as Promise<{DAEMON_PROVIDERS: Readonly<Record<string, string>>}>, import('../namespaces/chat-stores.ts')]);
  const waiting = chat.suspension!, viaCli = !!chat.ephemeral && !!chat.model?.provider && Object.hasOwn(DAEMON_PROVIDERS, chat.model.provider);
  const allow = body.actionId === 'approve' && (!viaCli || isReadOnlyScope(waiting.request?.scope));
  const server = await loadAgentServer(daemon, await services.bindings()), response = {verdict: allow ? 'allow' : 'deny'};
  const agent = server.isLoading(accountId, sessionId) ? undefined : await server.getLoadedAgent(accountId, sessionId)?.catch(() => undefined);
  if (agent?.suspension) agent.resolveSuspension(waiting.toolCallId!, response, waiting.id);
  else (await storeOf(daemon, services)).update(accountId, sessionId, {suspension: {...waiting, response, resolvedAt: new Date().toISOString()}});
  if (!agent?.suspension || agent.reentryDue) void server.reenter(accountId, sessionId).catch(error => daemon.logger.warn('[Library] The answered chat could not continue', {accountId, sessionId, error}));
  return answer(allow);
};
