// `aux code`, `aux .`, `aux continue` and `aux sessions`.
//   - `code` makes a coding chat in a folder, in the folder's Project (made silently when there is none), and opens it in
//     full view in the front Aux window; with `here` it stays closed there, for the terminal client to show.
//   - `continue` makes the newest session another tool left in a folder (or the one named) an Aux chat, through the
//     importer's `nativeSessions` procedures, and opens it the same way.
//   - `sessions` lists those sessions.
//   - `open` moves a chat to the Aux window (the terminal client's `/open`).
//   - `terminalSession` gives the browser a token for the person's own `aux --here` client (see its comment).
import {TRPCError} from '@trpc/server';
import {z} from 'zod';
import {realpathSync, statSync} from 'node:fs';
import path from 'node:path';
import type {Bindings} from '../bindings.ts';
import {cliBinding} from '../browser/cli-binding.ts';
import {EXTENSION_ORIGIN} from '../config.ts';
import type {Daemon} from '../daemon.ts';
import {isLoopback, type Core} from '../trpc/core.ts';
import {chats, loadAgentServer} from './chat-stores.ts';
import {ensureProjectForFolder} from './project-for-folder.ts';

/** How long a terminal client's token lasts. The native `aux` asks the browser for another before it ends, and after a
 * daemon restart, so a client open for days never stops; a token copied out of one is good for an hour at most. */
export const TERMINAL_TOKEN_SECONDS = 3600;

export const chatUrl = (accountId: number, chatId: string) => `${EXTENSION_ORIGIN}/main.html#/u/${accountId}/tasks/${encodeURIComponent(chatId)}`;
/** The link `aux` prints. */
export const chatLink = (chatId: string) => `aux://chat/${encodeURIComponent(chatId)}`;

const folderInput = z.string().min(1).max(4096).refine(path.isAbsolute, 'Give the folder as an absolute path.');
const tool = z.string().min(1).max(32).regex(/^[a-z0-9-]+$/);
const model = z.object({provider: z.string().min(1).max(128), modelId: z.string().min(1).max(512)});
/** The data group (browser profile) the command acts for: the native `aux` names the one `--profile` picked, else the front
 * window's, else the main one. */
const profileId = z.string().min(1).max(128).optional();

type SessionRow = {key: string; tool: string; nativeId: string; title: string; cwd: string; lastActive: string; state: 'none' | 'inAux' | 'openElsewhere' | 'running'; holder?: string; chatId?: string};
type Listed = {sessions: SessionRow[]; cursor?: string};
type Continued = {chats: {key: string; chatId: string; title: string}[]; failed: {key: string; reason: string}[]};

const realFolder = (folder: string) => {
  try {
    const real = realpathSync(folder);
    if (statSync(real).isDirectory()) return real;
  } catch { /* answered below */ }
  throw new TRPCError({code: 'NOT_FOUND', message: `No folder at ${folder}.`});
};

export function codeProcedures(core: Core, daemon: Daemon, bindings: Bindings) {
  const store = chats(daemon, bindings);
  const call = async <T>(procedure: string, input: object) => await (await daemon.api()).call(procedure, input) as T;

  /** The data group a command acts for: the one named, else the account's main one (tasks with no profile named run in
   * the main profile), so several Spaces with their own sign-ins never make it ambiguous. */
  const profileFor = (accountId: number, named?: string) => named
    ?? Object.values(daemon.data.accounts.getAll().profileAccountBindings).find(entry => entry.accountId === accountId && entry.profileIndex === 0)?.profileId;
  /** The window a chat works in: the data group's front window, when it has one. */
  const bindingFor = (accountId: number, named?: string) => cliBinding(daemon).resolveCliBrowserBinding(accountId, profileFor(accountId, named)).catch(() => undefined);

  /** The chat's page in the data group's front window: its tab when one shows it already, else a new tab there. With no
   * window of the group open, the group opens one with the chat in it. */
  async function openChat(accountId: number, chatId: string, named?: string) {
    const url = chatUrl(accountId, chatId);
    const front = await bindingFor(accountId, named);
    if (!front) {
      const profile = profileFor(accountId, named);
      if (!profile) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Open Aux to show the chat.'});
      await daemon.bridge.runCommand({method: 'Aux.openProfileUrl', params: {url}}, {accountId, profileId: profile, browserMode: 'default'} as never);
      return;
    }
    const route = {accountId, profileId: front.profileId, browserMode: 'default'} as never;
    const api = (method: string, ...args: unknown[]) => daemon.bridge.runCommand({method: 'Aux.callExtensionMV3Api', params: {method, args}}, route);
    const shows = (address: unknown) => typeof address === 'string' && (address === url || address.startsWith(`${url}/`) || address.startsWith(`${url}?`));
    const tabs = await api('chrome.tabs.query', {}) as {id?: number; windowId: number; url?: string; pendingUrl?: string}[];
    const open = tabs.find(tab => shows(tab.url) || shows(tab.pendingUrl));
    if (open?.id !== undefined) await api('chrome.tabs.update', open.id, {active: true});
    else await api('chrome.tabs.create', {url, active: true, windowId: front.windowId});
    await api('chrome.windows.update', open?.windowId ?? front.windowId, {focused: true});
  }

  /** What every command answers: the chat, where it is, and whether Aux shows it. */
  const answer = async (accountId: number, chatId: string, here: boolean | undefined, named: string | undefined, extra: object = {}) => {
    if (!here) await openChat(accountId, chatId, named);
    const chat = store.get(accountId, chatId);
    return {chatId, title: chat?.title ?? '', cwd: (chat as {cwd?: string} | undefined)?.cwd ?? null, projectId: chat?.projectId ?? null,
      url: chatUrl(accountId, chatId), link: chatLink(chatId), opened: !here, ...extra};
  };

  /** The session `continue` means: the one named by key; else, given an id (or its start), that session in any folder;
   * else the newest in the folder whose title or prompt has the words; else the newest in the folder. */
  async function chosenSession(accountId: number, input: {folder?: string | undefined; tool?: string | undefined; target?: string | undefined; key?: string | undefined}) {
    const list = (fields: object) => call<Listed>('nativeSessions.list', {accountId, ...input.tool ? {tool: input.tool} : {}, ...fields});
    if (input.key) {
      const nativeId = input.key.slice(input.key.indexOf(':') + 1), [tool] = input.key.split(':', 1);
      const found = (await list({tool, query: nativeId, limit: 50})).sessions.find(row => row.key === input.key);
      if (found) return found;
      throw new TRPCError({code: 'NOT_FOUND', message: `No ${tool} session ${nativeId}.`});
    }
    const target = input.target?.trim();
    if (target && /^[\w.-]{6,}$/.test(target)) {
      const byId = (await list({query: target, limit: 50})).sessions.find(row => row.nativeId === target || row.nativeId.startsWith(target));
      if (byId) return byId;
    }
    const inFolder = (await list({...input.folder ? {folder: input.folder} : {}, ...target ? {query: target} : {}, limit: 1})).sessions[0];
    if (inFolder) return inFolder;
    if (target && input.folder) {
      const anywhere = (await list({query: target, limit: 1})).sessions[0];
      if (anywhere) return anywhere;
    }
    const which = input.tool ? `${input.tool} session` : 'session from another tool';
    throw new TRPCError({code: 'NOT_FOUND', message: target ? `No ${which} matches “${target}”.` : `No ${which} in ${input.folder ?? 'any folder'}.`});
  }

  return {
    code: core.accountProcedure.input(z.object({
      folder: folderInput,
      prompt: z.string().max(65_536).optional(),
      here: z.boolean().optional(),
      model: model.optional(),
      profileId,
    })).mutation(async ({ctx, input}) => {
      daemon.boundary.assertOwner();
      const folder = realFolder(input.folder);
      const {project, created} = await ensureProjectForFolder(bindings, daemon, ctx.accountId, folder);
      const browserBinding = await bindingFor(ctx.accountId, input.profileId);
      const chat = store.insert(ctx.accountId, {
        projectId: project.id, cwd: folder, trigger: {type: 'user', source: 'cli'},
        ...browserBinding ? {browserBinding: {profileId: browserBinding.profileId, windowId: browserBinding.windowId, browserMode: 'default'}} : {},
        ...input.model ? {model: {...input.model, thinkingLevel: 'medium', fastMode: false}} : {},
      });
      const server = await loadAgentServer(daemon, bindings);
      const prompt = input.prompt?.trim();
      if (prompt) await server.begin(ctx.accountId, chat.id, {role: 'user', content: [{type: 'text', text: prompt}], timestamp: Date.now()} as never);
      else void server.prewarm(ctx.accountId, chat.id).catch((error: unknown) => daemon.logger.warn('[cli] a new chat did not load', {sessionId: chat.id, error}));
      return answer(ctx.accountId, chat.id, input.here, input.profileId, {project: {id: project.id, name: project.name, created}});
    }),

    continue: core.accountProcedure.input(z.object({
      folder: folderInput.optional(),
      tool: tool.optional(),
      target: z.string().min(1).max(512).optional(),
      key: z.string().min(3).max(512).optional(),
      mode: z.enum(['same', 'copy', 'follow']).optional(),
      here: z.boolean().optional(),
      profileId,
    })).mutation(async ({ctx, input}) => {
      daemon.boundary.assertOwner();
      const folder = input.folder ? realFolder(input.folder) : undefined;
      const row = await chosenSession(ctx.accountId, {...input, ...folder ? {folder} : {}});
      const source = {key: row.key, tool: row.tool, nativeId: row.nativeId, holder: row.holder ?? null};
      if (row.state === 'inAux' && row.chatId && !input.mode) return answer(ctx.accountId, row.chatId, input.here, input.profileId, {...source, mode: 'same', continued: false});
      // A session the tool still holds is followed, and Aux takes it over when the tool lets go (§1.3); Copy forks it now.
      const mode = input.mode ?? (row.state === 'openElsewhere' || row.state === 'running' ? 'follow' : 'same');
      const result = await call<Continued>('nativeSessions.continue', {accountId: ctx.accountId, keys: [row.key], mode});
      const made = result.chats[0];
      if (!made) throw new TRPCError({code: 'PRECONDITION_FAILED', message: result.failed[0]?.reason ?? 'That session could not be continued.'});
      return answer(ctx.accountId, made.chatId, input.here, input.profileId, {...source, mode, continued: true});
    }),

    sessions: core.accountProcedure.input(z.object({
      folder: folderInput.optional(),
      tool: tool.optional(),
      query: z.string().min(1).max(512).optional(),
      cursor: z.string().min(1).max(512).optional(),
      limit: z.number().int().min(1).max(500).optional(),
    })).query(async ({ctx, input}) => {
      const folder = input.folder ? realFolder(input.folder) : undefined;
      return call<Listed>('nativeSessions.list', {...input, accountId: ctx.accountId, ...folder ? {folder} : {}});
    }),

    open: core.accountProcedure.input(z.object({chatId: z.string().min(1).max(128), profileId})).mutation(async ({ctx, input}) => {
      if (!store.get(ctx.accountId, input.chatId)) throw new TRPCError({code: 'NOT_FOUND', message: 'That chat is not in this Aux account.'});
      return answer(ctx.accountId, input.chatId, false, input.profileId);
    }),

    // The person's own terminal client never holds the installation key. The native `aux` asks the browser over its
    // authenticated CLI port; the browser checks the caller is the person's terminal (not a process a chat started) and
    // calls this with its own session, over loopback HTTP. A phone's calls and the daemon's in-process ones have no
    // request of their own, so neither can mint one.
    terminalSession: core.accountProcedure.mutation(async ({ctx}) => {
      if (ctx.clientKind !== 'chromium' || !ctx.honoCtx || !isLoopback(ctx)) throw new TRPCError({code: 'FORBIDDEN', message: 'Only Aux itself can start a terminal session.'});
      const issued = await daemon.authority.issue('cli', TERMINAL_TOKEN_SECONDS);
      return {token: issued.access_token, expiresInSeconds: issued.expiresInSeconds, port: daemon.port, accountId: ctx.accountId};
    }),
  };
}
