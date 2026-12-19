import {TRPCError} from '@trpc/server';
import {z} from 'zod';
import {createHash, randomUUID} from 'node:crypto';
import {statSync} from 'node:fs';
import {createProjectStore} from '../aux-modules.ts';
import {isHostIdentity} from '../ssh/identity.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {accountThinkingLevel, allowsProjectProvider, projectModelPolicyOf} from '../models/project-models.ts';
import type {ApiContext, Core} from '../trpc/core.ts';
import {chats, loadedAgentServer} from './chat-stores.ts';
import {cursorAt, cursorOf, PAGE_BYTES, pageRows, pageText, wireBytes} from './cli-project-pages.ts';

const identity = z.string().min(1).max(256);
// `windowId`: a window of the profile that shows the Space, when one does; a task starts without one.
const scope = z.object({profileId: identity, spaceId: identity, windowId: z.number().int().min(1).optional()});
const paged = {cursor: z.string().min(1).max(512).optional()};
const project = scope.extend({projectId: identity});
const task = project.extend({sessionId: identity});
// A launch given no request id and time gets its own: a retry that gives them back is the same launch.
const launch = project.extend({
  prompt: z.string().trim().min(1).max(8192),
  requestId: z.uuid().optional(),
  requestedAt: z.iso.datetime().optional(),
  model: z.object({provider: identity, modelId: z.string().min(1).max(512)}).optional(),
});
/** The MCP client never holds the daemon token. Aux resolves the Space and calls this with its native token. */
export function projectTaskProcedures(core: Core, daemon: Daemon, bindings: Bindings) {
  const projects = createProjectStore(bindings);
  const sessions = chats(daemon, bindings);
  const native = core.accountProcedure.input(scope).use(({ctx, input, next}) => {
    if (ctx.clientKind !== 'chromium' || daemon.data.accounts.getAccountIdForProfile(input.profileId) !== ctx.accountId)
      throw new TRPCError({code: 'FORBIDDEN', message: 'Only Aux’s own aux command works with this account’s Projects.'});
    return next();
  });
  const activeProject = (accountId: number, id: string) => {
    const row = projects.get(accountId, id);
    if (!row || row.archivedAt) throw new TRPCError({code: 'NOT_FOUND', message: 'Project unavailable in this Aux account.'});
    return row;
  };
  const currentTask = (accountId: number, input: z.infer<typeof task>) => {
    activeProject(accountId, input.projectId);
    const chat = sessions.get(accountId, input.sessionId);
    const browser = chat?.browserBinding as {profileId?: string; spaceId?: string} | undefined;
    if (!chat || chat.projectId !== input.projectId || browser?.profileId !== input.profileId || browser.spaceId !== input.spaceId ||
        chat.incognito || chat.archivedAt)
      throw new TRPCError({code: 'NOT_FOUND', message: 'That task is unavailable in this Project and Space.'});
    return chat;
  };
  /** A task started with no window of its Space takes the first one a call brings (5b: the toolset browses only in a window). */
  const bindWindow = (accountId: number, chat: NonNullable<ReturnType<typeof sessions.get>>, windowId: number | undefined) => {
    const binding = chat.browserBinding as Record<string, unknown> | null | undefined;
    if (!windowId || !binding || Number.isInteger(binding.windowId)) return chat;
    sessions.update(accountId, chat.id, {browserBinding: {...binding, windowId}});
    void loadedAgentServer(daemon)?.refreshLoadedSessionBrowserBinding(accountId, chat.id);
    return sessions.get(accountId, chat.id) ?? chat;
  };
  /** A Project's folder, there to work in: here, or on its SSH host, reached and checked there. */
  const workspaceReady = async (accountId: number, target: {id: string; workspacePath?: string}) => {
    if (isHostIdentity(target.workspacePath)) {
      const {sshRuntime} = await import('../ssh/index.ts'), onHost = sshRuntime(daemon).workspaceFor(accountId, target);
      if (!onHost) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'This Project’s SSH host isn’t saved in Aux any more.'});
      try {
        await onHost.ready();
      } catch (error) {
        throw new TRPCError({code: 'PRECONDITION_FAILED', message: `Couldn’t reach ${onHost.label}: ${error instanceof Error ? error.message : String(error)}`});
      }
      return;
    }
    if (!target.workspacePath || !statSync(target.workspacePath, {throwIfNoEntry: false})?.isDirectory())
      throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Set a local workspace for this Project in Aux.'});
  };
  /** The time a launch with this request id was first asked: its chat's first message's, so a retry is the same launch. */
  const firstAsked = async (accountId: number, requestId: string) => {
    const id = `r_${createHash('sha256').update(requestId).digest('base64url').slice(0, 19)}`;
    if (!sessions.get(accountId, id)) return undefined;
    const first = (await sessions.listAllMessageRows(accountId, id)).find(row => row.msg.role === 'user')?.msg.timestamp;
    return typeof first === 'number' ? new Date(first).toISOString() : undefined;
  };
  const caller = async (ctx: ApiContext) => {
    const api = await daemon.api();
    return api.core.createCallerFactory(api.router)(ctx) as unknown as {sessions: {
      createAndPrompt(options: object): Promise<{id: string; status: string; title: string}>;
      abort(options: {accountId: number; sessionId: string}): Promise<unknown>;
      turns: {list(options: {accountId: number; sessionId: string; limit: number}): Promise<{turns: {
        id: string; status: string; error?: string;
        finalMessage?: {content?: {type: string; text?: string}[]}[];
      }[]}>};
    }};
  };

  return {
    projectTaskProjects: native.input(z.object(paged)).query(({ctx, input}) => {
      const rows = (projects.list(ctx.accountId) as {id: string; name: string; archivedAt?: unknown}[]).filter(row => !row.archivedAt);
      const {values, ...more} = pageRows(rows.map(({id, name}) => ({id, name})), input.cursor);
      return {projects: values, ...more};
    }),
    projectTaskModels: native.input(project.extend(paged)).query(async ({ctx, input}) => {
      activeProject(ctx.accountId, input.projectId);
      const policy = projectModelPolicyOf(bindings, ctx.accountId, input.projectId);
      const {modelManagers, providerCli} = await import('./models.ts');
      const [models, cli] = await Promise.all([modelManagers(daemon, bindings), providerCli(daemon)]);
      await cli.status();
      const rows = (await models(ctx.accountId).listAvailable()).filter(row => allowsProjectProvider(policy, row));
      const {values, ...more} = pageRows(rows.map(({provider, id, name}) => ({provider, modelId: id, name})), input.cursor);
      return {preferred: policy?.preferred ?? null, models: values, ...more};
    }),
    projectTaskLaunch: native.input(launch).mutation(async ({ctx, input}) => {
      const target = activeProject(ctx.accountId, input.projectId) as {id: string; workspacePath?: string};
      await workspaceReady(ctx.accountId, target);
      const {profileId, spaceId, windowId, projectId, prompt, model} = input;
      const requestId = input.requestId ?? randomUUID();
      const requestedAt = input.requestedAt ?? await firstAsked(ctx.accountId, requestId) ?? new Date().toISOString();
      const chat = await (await caller({...ctx, cliProjectSpace: spaceId})).sessions.createAndPrompt({
        accountId: ctx.accountId, projectId, requestId, permissionMode: 'guard',
        trigger: {type: 'user', source: 'cli'}, browserBinding: {profileId, ...windowId ? {windowId} : {}, browserMode: 'default'},
        message: {role: 'user', content: prompt, timestamp: Date.parse(requestedAt)},
        ...model ? {model: {...model, thinkingLevel: accountThinkingLevel(bindings, ctx.accountId), fastMode: false}, runtimeConfig: {strictModelSelection: true}} : {},
      });
      bindWindow(ctx.accountId, currentTask(ctx.accountId, {...input, sessionId: chat.id}), windowId);
      return {sessionId: chat.id, status: chat.status, title: chat.title, requestId, requestedAt};
    }),
    projectTaskRead: native.input(task.extend(paged)).query(async ({ctx, input}) => {
      bindWindow(ctx.accountId, currentTask(ctx.accountId, input), input.windowId);
      const {sessionId} = input;
      const {turns} = await (await caller(ctx)).sessions.turns.list({accountId: ctx.accountId, sessionId, limit: 1});
      const chat = currentTask(ctx.accountId, input), latest = turns.at(-1), turnId = latest?.id ?? null;
      const [from, turn, errorFrom = 0] = cursorAt(input.cursor);
      if (input.cursor && turn !== (turnId ?? ''))
        throw new TRPCError({code: 'CONFLICT', message: 'A newer reply has started. Read again without a cursor.'});
      // The reply, then the turn's error, from where the last page stopped, as much as a page holds.
      const text = latest?.finalMessage?.at(-1)?.content?.filter(part => part.type === 'text').map(part => part.text ?? '').join('') ?? '';
      const reply = pageText(text, from, PAGE_BYTES - wireBytes(JSON.stringify(chat.title ?? '')));
      const failure = latest?.error ?? '', error = failure && reply.end === text.length ? pageText(failure, errorFrom, PAGE_BYTES - reply.bytes) : undefined;
      const more = reply.end < text.length || (!!failure && (error?.end ?? errorFrom) < failure.length);
      return {sessionId, title: chat.title, status: chat.status, turnId, turnStatus: latest?.status ?? null,
        reply: reply.text, error: error ? error.text : null, ...more ? {nextCursor: cursorOf(reply.end, turnId ?? '', error?.end ?? errorFrom)} : {}};
    }),
    projectTaskStop: native.input(task).mutation(async ({ctx, input}) => {
      const api = await caller(ctx);
      bindWindow(ctx.accountId, currentTask(ctx.accountId, input), input.windowId);
      await api.sessions.abort({accountId: ctx.accountId, sessionId: input.sessionId});
      return {sessionId: input.sessionId, status: currentTask(ctx.accountId, input).status};
    }),
  };
}
