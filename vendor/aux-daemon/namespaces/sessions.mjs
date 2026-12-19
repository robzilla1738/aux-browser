/** The `sessions` tRPC namespace: tasks and chats, their files, queue and turns. Creating a task
 * with a research request first checks that the model and browser can do the research (Aux's
 * local web search). The session store, agent server, sharing and channel delivery stay the
 * supplied ones. The `tabs` router is its own module (sessions.tabs.mjs). */
import {parseGitHubTask} from './code-github.mjs';
import {rename, rm, stat} from 'node:fs/promises';
import {createHash, randomUUID} from 'node:crypto';
import {basename, dirname, isAbsolute, relative, resolve} from 'node:path';
import {z} from '../own-layer/packages/zod.mjs';
import {TRPCError} from '../own-layer/packages/trpc.mjs';
import {branchOf, gitDirOf} from '../stores/recentSessions.mjs';

/** The most models one message goes to at once: side by side, each still readable. */
export const MAX_COMPARED = 4;
/** A model's id as part of a branch name. */
const branchSlug = text => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'model';

/** `aux ask` and `aux exec` can't answer a card. A new message from the command line replaces what
 * the chat was waiting on, or the message would sit behind a question nobody sees. */
export async function dropUnanswerableCard(s, accountId, session) {
  const {status, suspension} = session;
  if (!s.isCliSession(session) || status !== 'suspended' || !suspension || suspension.response || suspension.error) return;
  await s.rejectSuspension({accountId, sessionId: session.id, toolCallId: suspension.toolCallId, suspensionId: suspension.id ?? suspension.suspensionId, error: 'The user moved on with a new message.'});
}

/** A suspension error from the agent server, as the tRPC code a client acts on. */
const suspensionError = (TRPCError, error) => {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('No matching active suspension')) return new TRPCError({code: 'NOT_FOUND', message});
  if (message.includes('already resolved')) return new TRPCError({code: 'CONFLICT', message});
  return error;
};

/** A chat's working folder, when one is given: an existing folder, its path absolute. */
export const workingFolder = async cwd => {
  if (cwd === undefined) return;
  if (!isAbsolute(cwd) || !(await stat(cwd).catch(() => null))?.isDirectory())
    throw new TRPCError({code: 'BAD_REQUEST', message: `There is no folder at ${cwd}.`});
};
/** The first words of the person's message, as a branch name's middle. */
const wordsOf = message => [message].flat().flatMap(entry => Array.isArray(entry?.content) ? entry.content : []).find(part => part?.type === 'text')?.text ?? '';
const worktreeBranch = (message, id) => `aux/${branchSlug(wordsOf(message).split(/\s+/).slice(0, 5).join(' ')).replace(/^model$/, 'chat')}-${id.slice(-6).toLowerCase()}`;

/** New worktree, for a chat about to be made with `options`: its folder must be in git (refused plainly
 * otherwise), and the repository's ready worktree is claimed for it when there is one; the answer is the id the chat takes
 * then, or null. `w`: the session bindings (`ProjectStore`, `claimWorktree`). */
export async function claimWorktreeFor(w, accountId, options, {claims = true} = {}) {
  const folder = options.cwd ?? (options.projectId ? w.ProjectStore.require(accountId, options.projectId).workspacePath : undefined);
  if (!folder || !gitDirOf(folder)) throw new TRPCError({code: 'BAD_REQUEST', message: 'New worktree needs a folder in a git repository.'});
  return claims ? await w.claimWorktree(accountId, folder).catch(() => null) : null;
}
/** The chat just made goes onto its own branch, in its own worktree, before its first turn (`message`, when it has one,
 * names the branch). A worktree that couldn't be made takes the chat back and is said as itself (`WORKTREE_FAILED`), so
 * the composer offers Retry; the chat is never started in the folder instead. `w`: `newBranch`, `discardBranch`,
 * `deleteSession`. */
export async function startInWorktree(w, accountId, chat, {message, projectId} = {}) {
  try {
    await w.newBranch(accountId, chat.id, {...message ? {name: worktreeBranch(message, chat.id)} : {}, ...projectId ? {keepReady: projectId} : {}});
  } catch (error) {
    await w.discardBranch(accountId, chat.id).catch(() => {});
    await w.deleteSession(accountId, chat.id).catch(() => {});
    const said = `The worktree wasn’t made: ${error instanceof Error ? error.message : String(error)}`;
    throw new TRPCError({code: 'INTERNAL_SERVER_ERROR', message: said, cause: Object.assign(new Error(said), {code: 'WORKTREE_FAILED'})});
  }
}

export function create({accountProcedure, sessions: s}) {
  const bySession = s.sessionByIdProcedure, local = s.localSessionByIdProcedure;
  const current = ctx => s.SessionStore.get(ctx.accountId, ctx.session.id);
  const userMessage = text => ({role: 'user', content: [{type: 'text', text}], timestamp: Date.now()});
  const prompt = z.object({prompt: z.string().trim().min(1)});
  const queued = s.queuedUserMessageSchema;
  const remoteStarts = new Map();
  const workingFolderSchema = z.string().min(1).max(4096);
  const githubTaskSchema = z.string().max(2048).refine(url => !!parseGitHubTask(url), 'Choose a GitHub pull request or issue.');
  const taskPullRequest = (url, options) => {
    if (!url || parseGitHubTask(url)?.kind !== 'pull') return undefined;
    if (!options.projectId || options.incognito) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Choose a Project for this pull request.'});
    return url;
  };
  const removeUnstarted = async (accountId, id) => {
    if (s.GlobalAgentSessionServer.isRunning(accountId, id) || s.SessionStore.getLatestTurn(accountId, id)) return;
    await s.discardBranch(accountId, id).catch(() => {});
    await s.deleteSession(accountId, id).catch(() => {});
  };

  /** Applies a settings change to a task; a loaded agent picks up its new binding, policy or model. */
  const update = async ({input, ctx}) => {
    const {accountId} = ctx, {sessionId} = input, server = s.GlobalAgentSessionServer;
    const permissionChange = input.permissionMode !== undefined || input.permission !== undefined || input.runtimeConfig?.workingDirs !== undefined;
    const reloadsAgent = input.model !== undefined || input.incognito !== undefined || input.runtimeConfig !== undefined || input.permissionMode !== undefined || input.permission !== undefined;
    const blockedWhileRunning = input.incognito !== undefined || input.runtimeConfig?.workingDirs !== undefined;
    const session = s.SessionStore.get(accountId, sessionId);
    if (blockedWhileRunning && server.isRunning(accountId, sessionId)) throw new TRPCError({code: 'BAD_REQUEST',
      message: permissionChange ? 'Finish the current turn before changing this chat’s permissions.' : 'Finish the current turn before changing this chat’s runtime settings.'});
    const changes = {};
    let bindingChanged = false;
    if (input.title !== undefined) changes.title = input.title;
    if (input.status !== undefined) changes.status = input.status;
    if (input.activeTabTargetId !== undefined) changes.activeTabTargetId = input.activeTabTargetId;
    if (input.pinned !== undefined) {
      if (input.pinned && session.ephemeral) throw new TRPCError({code: 'BAD_REQUEST', message: 'Ephemeral sessions cannot be pinned'});
      changes.pinnedAt = input.pinned ? new Date() : null;
    }
    if (input.browserBinding !== undefined) {
      const bound = session.browserBinding, next = input.browserBinding;
      if (bound && bound.profileId !== next.profileId) throw new TRPCError({code: 'CONFLICT', message: 'This task belongs to a different browser profile.'});
      if (bound?.browserMode && bound.browserMode !== next.browserMode)
        throw new TRPCError({code: 'CONFLICT', message: 'Open this chat in the same kind of window it started in, regular or incognito.'});
      if (!bound || bound.browserMode !== next.browserMode || bound.windowId !== next.windowId || bound.anchorTargetId !== next.anchorTargetId) {
        const spaceId = bound?.spaceId ?? ctx.chatSpace?.spaceId;
        changes.browserBinding = spaceId ? {...next, spaceId} : next;
        bindingChanged = true;
      }
    }
    if (input.permissionMode !== undefined) changes.permissionMode = input.permissionMode;
    if (input.incognito !== undefined) {
      if ((await s.SessionStore.listMessageRows(accountId, sessionId)).length > 0) throw new TRPCError({code: 'BAD_REQUEST', message: 'Cannot change session mode after the first message.'});
      changes.incognito = input.incognito;
      changes.ephemeral = input.incognito;
      if (input.incognito !== session.incognito) changes.systemPrompt = '';
    }
    if (input.runtimeConfig !== undefined) changes.runtimeConfig = {...session.runtimeConfig, ...input.runtimeConfig};
    if (permissionChange) {
      const modePermission = s.permissionForMode(input.permissionMode ?? session.permissionMode, session.cwd, s.getSessionTaskDir(session, accountId), s.getAccountRoot(accountId),
        input.runtimeConfig?.workingDirs ?? session.runtimeConfig.workingDirs);
      changes.permission = s.mergePermissionConfig(s.mergePermissionConfig(s.settings(accountId).get('permission') ?? {}, modePermission), input.permission);
    }
    const modelChanged = input.model !== undefined && (input.model.provider !== session.model?.provider || input.model.modelId !== session.model?.modelId);
    if (input.model !== undefined) {
      changes.model = input.model;
      if (input.historyTransferFrom !== undefined) changes.historyTransferFrom = input.historyTransferFrom;
      if (modelChanged) {
        /* See THIRD_PARTY.md for applicable source credits. */
        changes.contextWindow = {};
        // Switching away from an errored/unavailable model recovers the chat to idle cleanly.
        if (session.status === 'errored' && input.status === undefined) changes.status = 'idle';
      }
    }
    if (Object.keys(changes).length === 0) return session;
    s.SessionStore.update(accountId, sessionId, changes);
    const updated = s.SessionStore.get(accountId, sessionId);
    if (!server.getLoadedAgent(accountId, sessionId)) return updated;
    if (bindingChanged && updated.browserBinding) server.refreshLoadedSessionBrowserBinding(accountId, sessionId, updated.browserBinding);
    if (!reloadsAgent) return updated;
    if (server.isRunning(accountId, sessionId)) {
      server.refreshLoadedSessionPolicy(accountId, sessionId, {permissionMode: updated.permissionMode, permission: updated.permission, runtimeConfig: updated.runtimeConfig});
      if (input.model !== undefined) await server.refreshLoadedSessionModel(accountId, sessionId, updated.model);
    } else {
      await server.reloadLoadedAgentSession(accountId, sessionId);
      server.prewarm(accountId, sessionId).catch(() => undefined);
    }
    return s.SessionStore.get(accountId, sessionId) ?? updated;
  };

  const bindSpace = (ctx, options) => {
    if (!ctx.chatSpace) return;
    const {spaceId, profileId} = ctx.chatSpace;
    options.browserBinding = {browserMode: options.incognito ? 'incognito' : 'default', ...options.browserBinding, profileId, spaceId};
  };

  const createAndPrompt = async ({ctx, input}) => {
    const {message, research, requestId, planMode, githubTask, worktree, ...options} = input;
    bindSpace(ctx, options);
    await workingFolder(options.cwd);
    // The native Project launcher verified the window for this exact Space. A later retry may
    // come from a different window showing the same Space without changing the task's identity.
    const space = ctx.cliProjectSpace;
    if (space) {
      options.harnessId = 'coder';
      options.browserBinding = {...options.browserBinding, spaceId: space};
    }
    const pullRequest = taskPullRequest(githubTask, options);
    let sessionId = null;
    try {
      const start = async (existing, identity = {}) => {
        if (existing) {
          if (existing.triggerIdempotencyKey !== identity.digest) throw new TRPCError({code: 'CONFLICT', message: 'Request ID already belongs to another task.'});
          if (s.GlobalAgentSessionServer.isRunning(ctx.accountId, existing.id) || s.SessionStore.getLatestTurn(ctx.accountId, existing.id)) return existing;
        }
        if (research) {
          const capability = await s.researchCapability(ctx.accountId, ctx.account, {model: existing?.model ?? options.model ?? s.settings(ctx.accountId).get('defaultModel'), browserBinding: options.browserBinding});
          if (!capability.available) throw Error(capability.reason);
        }
        // New worktree: the chat starts on a branch of its own in a worktree of its own, made before its
        // first turn, from the repository's ready worktree when there is one (its id is the chat's). A pull request task
        // already gets its own worktree.
        const branches = worktree && !pullRequest && !(existing && existing.cwd.split('/').includes('aux-worktrees'));
        const spare = branches && !existing ? await claimWorktreeFor(s, ctx.accountId, options, {claims: !identity.id}) : null;
        const create = pullRequest ? s.SessionStore.insert : s.createSession;
        let session;
        try {
          session = existing ?? await create(ctx.accountId, {...options, ...spare ? {id: spare} : {}, ...identity.id ? {id: identity.id, triggerIdempotencyKey: identity.digest,
            ...research ? {trigger: {...options.trigger, auxRemoteResearch: true}} : {}} : {},
            queuedMessages: s.captureInitialPrompt(ctx.accountId, ctx.account, message)});
        } catch (error) {
          if (spare) s.releaseWorktree(spare);
          throw error;
        }
        sessionId = session.id;
        if (branches) await startInWorktree(s, ctx.accountId, session, {message, projectId: options.projectId});
        try {
          if (pullRequest) await s.prepareGitHubTask(ctx.accountId, session.id, pullRequest);
          // A recovered start may have made its worktree before the user’s first message.
          if (planMode && (!existing || pullRequest)) await s.GlobalAgentSessionServer.setPlan(ctx.accountId, session.id, true);
          await s.GlobalAgentSessionServer.startRun(ctx.accountId, session.id, agent => research ? s.runResearchSession(agent, message, research) : agent.prompt(message), !!requestId);
          return s.SessionStore.get(ctx.accountId, session.id) ?? session;
        } catch (error) {
          if (pullRequest || branches) await removeUnstarted(ctx.accountId, session.id);
          throw error;
        }
      };
      if (requestId) {
        const id = `r_${createHash('sha256').update(requestId).digest('base64url').slice(0, 19)}`;
        const identityOptions = space ? {...options, browserBinding: {...options.browserBinding, windowId: undefined}} : options;
        const digest = createHash('sha256').update(JSON.stringify({message, research, options: identityOptions, ...githubTask ? {githubTask} : {}, ...planMode ? {planMode} : {}})).digest('hex');
        sessionId = id;
        const startKey = `${ctx.accountId}:${id}`;
        const pending = remoteStarts.get(startKey);
        if (pending) {
          if (pending.digest !== digest) throw new TRPCError({code: 'CONFLICT', message: 'Request ID already belongs to another task.'});
          return await pending.promise;
        }
        const promise = start(s.SessionStore.get(ctx.accountId, id), {id, digest});
        remoteStarts.set(startKey, {digest, promise});
        try { return await promise; }
        finally { remoteStarts.delete(startKey); }
      }
      return await start();
    } catch (error) {
      s.logger.alert('[Sessions] createAndPrompt failed', {accountId: ctx.accountId, sessionId, error});
      throw error;
    }
  };

  /* See THIRD_PARTY.md for applicable source credits. */
  const compare = async ({ctx, input}) => {
    const {message, models, planMode, requestId, githubTask, ...options} = input, {accountId} = ctx;
    bindSpace(ctx, options);
    await workingFolder(options.cwd);
    const pullRequest = taskPullRequest(githubTask, options);
    const hash = text => createHash('sha256').update(text).digest('base64url');
    const id = requestId ? `cmp_${hash(`compare:${requestId}`).slice(0, 20)}` : `cmp_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
    const digest = requestId && createHash('sha256').update(JSON.stringify({message, models, planMode, options, ...githubTask ? {githubTask} : {}})).digest('hex');
    const project = options.projectId ? s.ProjectStore.require(accountId, options.projectId) : undefined, folder = options.cwd ?? project?.workspacePath;
    // ── SSH Projects: begin ── A Project on a host has git when the host's git says so (the code namespace's
    // `projectHasGit`, undefined for a Project here).
    const onHost = project ? await s.projectHasGit?.(accountId, project) : undefined;
    const hasGit = cwd => onHost !== undefined && cwd === project?.workspacePath ? onHost : !!gitDirOf(cwd);
    // ── SSH Projects: end ──
    const access = options.permissionMode ?? s.settings(accountId).get('defaultPermissionMode');
    const plans = !pullRequest && !!folder && access !== 'read-only' && !hasGit(folder);
    const start = async (model, index) => {
      const chatId = requestId ? `r_${hash(`${requestId}:${index}`).slice(0, 19)}` : undefined, existing = chatId && s.SessionStore.get(accountId, chatId);
      if (existing) {
        if (existing.triggerIdempotencyKey !== digest) throw new TRPCError({code: 'CONFLICT', message: 'Request ID already belongs to another task.'});
        return {sessionId: existing.id, model};
      }
      let chat, branched = false;
      try {
        chat = s.SessionStore.insert(accountId, {...options, ...chatId ? {id: chatId, triggerIdempotencyKey: digest} : {}, model,
          trigger: {...options.trigger, compare: {id, index, ...plans ? {plans: true} : {}}}, queuedMessages: s.captureInitialPrompt(accountId, ctx.account, message)});
        if (pullRequest) {
          await s.prepareGitHubTask(accountId, chat.id, pullRequest);
          branched = true;
        } else if (chat.permissionMode !== 'read-only' && hasGit(chat.cwd)) {
          await s.newBranch(accountId, chat.id, {name: `aux/${branchSlug(model.modelId)}-${chat.id.slice(-6).toLowerCase()}`});
          branched = true;
        }
        if (planMode || plans) await s.GlobalAgentSessionServer.setPlan(accountId, chat.id, true);
        await s.GlobalAgentSessionServer.startRun(accountId, chat.id, agent => agent.prompt(message));
        return {sessionId: chat.id, model};
      } catch (error) {
        if (error instanceof TRPCError && error.code === 'CONFLICT') throw error;
        s.logger.warn('[Sessions] a compared model did not start', {accountId, sessionId: chat?.id, error});
        if (chat && !s.GlobalAgentSessionServer.isRunning(accountId, chat.id)) {
          if (branched) await s.discardBranch(accountId, chat.id).catch(() => {});
          await s.deleteSession(accountId, chat.id).catch(() => {});
        }
        return {model, error: error instanceof Error ? error.message : String(error)};
      }
    };
    const send = async () => {
      const chats = await Promise.all(models.map(start));
      if (chats.every(chat => chat.error)) throw new TRPCError({code: 'BAD_REQUEST', message: chats[0].error});
      return {id, chats};
    };
    if (!requestId) return send();
    const startKey = `${accountId}:${id}`, pending = remoteStarts.get(startKey);
    if (pending) {
      if (pending.digest !== digest) throw new TRPCError({code: 'CONFLICT', message: 'Request ID already belongs to another task.'});
      return pending.promise;
    }
    const promise = send();
    remoteStarts.set(startKey, {digest, promise});
    try { return await promise; }
    finally { remoteStarts.delete(startKey); }
  };
  /** A compare group's chats not archived, in the order their models were chosen, each with its branch where it has one. */
  const compareGroup = ({ctx, input}) => s.SessionStore.listPreviewItems(ctx.accountId, {parent: 'root', routines: 'include', ephemeral: 'include', chatSpace: ctx.chatSpace, compareIds: [input.groupId]})
    .sort((a, b) => a.trigger.compare.index - b.trigger.compare.index)
    .map(chat => ({...chat, branch: chat.cwd ? branchOf(chat.cwd) ?? null : null}));

  const editUserMessage = async ({input, ctx}) => {
    const {accountId, session} = ctx, server = s.GlobalAgentSessionServer;
    const project = session.projectId ? s.ProjectStore.require(accountId, session.projectId) : undefined;
    if (project?.archivedAt || current(ctx)?.archivedAt) throw new TRPCError({code: 'BAD_REQUEST', message: 'Cannot edit an archived task.'});
    if ((await s.SessionStore.listMessageRows(accountId, session.id)).find(row => row.id === input.messageId)?.role !== 'user')
      throw new TRPCError({code: 'BAD_REQUEST', message: 'Only user messages can be edited.'});
    await server.abort(accountId, session.id);
    const edited = await s.SessionStore.editUserMessage(accountId, {sessionId: session.id, messageId: input.messageId, content: input.content});
    const overview = s.SessionStore.listTurnOverviews(accountId, edited.id);
    const {messages} = await s.SessionStore.listTurnMessages(accountId, edited.id, overview.turns.at(-1).id, overview.transcriptRevision);
    await server.reloadLoadedAgentSession(accountId, edited.id);
    await server.startRun(accountId, edited.id, async agent => { await agent.continue(); });
    return {session: s.SessionStore.get(accountId, edited.id), messages, overview};
  };

  const channelTaskSnapshot = async ({ctx}) => {
    const {accountId, session} = ctx;
    if (session.harnessId !== 'worker' || session.trigger?.type !== 'v2-channel') throw new TRPCError({code: 'FORBIDDEN'});
    const messages = await s.SessionStore.listAllMessages(accountId, session.id), publication = s.publicationState(messages).lastPublication;
    const result = messages.slice(messages.findLastIndex(message => message.role === 'user'))
      .findLast(message => message.role === 'assistant' && !message.content.some(part => part.type === 'toolCall'));
    return {preview: s.channelTaskPreview(accountId, session.id), status: session.status, title: session.title, model: session.model, updatedAt: session.updatedAt,
      suspension: session.suspension, turnId: s.SessionStore.getLatestTurn(accountId, session.id)?.turnId ?? null,
      publication: publication?.role === 'published-message' ? publication : null,
      result: result?.role === 'assistant' && (s.textContent(result) || result.errorMessage) || null};
  };

  const files = {
    list: local.output(z.array(z.string())).query(async ({ctx}) => {
      try {
        return (await s.listSessionFiles(s.getSessionTaskDir(ctx.session, ctx.accountId))).sort((a, b) => a.localeCompare(b));
      } catch (error) {
        if (typeof error === 'object' && error && 'code' in error && error.code === 'ENOENT') return [];
        throw error;
      }
    }),
    metadata: local.meta({method: 'GET', path: '/sessions/:sessionId/files/metadata'}).input(s.fileQuerySchema).output(s.fileMetadataSchema)
      .query(async ({ctx, input}) => (await s.resolveSessionFile(ctx.accountId, ctx.session, input.path, {allowDirectory: true})).metadata),
    uploadAttachment: local.input(z.object({attachment: s.fileAttachmentSchema})).output(s.fileAttachmentSchema.extend({path: z.string()})).mutation(async ({ctx, input}) => {
      const attachment = await s.prepareFileAttachment(s.getSessionTaskDir(ctx.session, ctx.accountId), input.attachment);
      if (!attachment.path) throw new TRPCError({code: 'INTERNAL_SERVER_ERROR', message: 'Attachment upload did not return a path'});
      await s.cloudBackupAttachment(ctx.accountId, ctx.session, attachment)
        .catch(() => s.logger.warn('[Aux cloud] Attachment remains local; backup failed', {accountId: ctx.accountId, sessionId: ctx.session.id}));
      return {...attachment, path: attachment.path};
    }),
    content: local.meta({method: 'GET', path: '/sessions/:sessionId/files/content'}).input(s.fileQuerySchema).query(async ({ctx, input}) => {
      const file = await s.resolveSessionFile(ctx.accountId, ctx.session, input.path);
      return await s.buildSessionFileResponse(file.realPath ?? file.filePath, file.fileStat.size, file.fileStat.mtimeMs, file.metadata.mimeType, ctx.req.headers.get('range'),
        {maxBytes: input.previewMaxBytes, maxHeight: input.previewMaxHeight, maxWidth: input.previewMaxWidth});
    }),
    rename: local.input(z.object({path: z.string().trim().min(1), name: z.string().trim().min(1).max(255)})).output(z.object({path: z.string()})).mutation(async ({ctx, input}) => {
      const file = await s.resolveSessionFile(ctx.accountId, ctx.session, input.path, {allowDirectory: true}), name = input.name.trim();
      if (name !== basename(name) || name === '.' || name === '..') throw new TRPCError({code: 'BAD_REQUEST', message: 'Invalid file name'});
      const target = resolve(dirname(file.filePath), name), targetPath = relative(s.getSessionTaskDir(ctx.session, ctx.accountId), target);
      if (targetPath.startsWith('..') || isAbsolute(targetPath) || targetPath === '') throw new TRPCError({code: 'FORBIDDEN', message: 'File is outside the session directory'});
      if (target === file.filePath) return {path: targetPath};
      // On a volume that ignores case, a name that differs only by case is this file, not another one in the way.
      const taken = await stat(target).catch(() => undefined);
      if (taken && !(taken.dev === file.fileStat.dev && taken.ino === file.fileStat.ino)) throw new TRPCError({code: 'CONFLICT', message: 'A file with that name already exists'});
      await rename(file.filePath, target);
      return {path: targetPath};
    }),
    delete: local.input(z.object({path: z.string().trim().min(1)})).mutation(async ({ctx, input}) => {
      const file = await s.resolveSessionFile(ctx.accountId, ctx.session, input.path, {allowDirectory: true});
      await s.cloudForgetAttachment(ctx.accountId, ctx.session, input.path);
      await rm(file.filePath, {recursive: true, force: true});
    }),
  };

  const turns = {
    activeMessages: bySession.query(async ({ctx}) => {
      const latest = s.SessionStore.getLatestTurn(ctx.accountId, ctx.session.id);
      if (!latest || latest.finishedAt) return [];
      const revision = s.SessionStore.listTurnOverviews(ctx.accountId, ctx.session.id, undefined, 1).transcriptRevision, messages = [];
      for (let cursor = 0; cursor !== undefined;) {
        const page = await s.SessionStore.listTurnMessages(ctx.accountId, ctx.session.id, latest.turnId, revision, cursor, 500);
        messages.push(...page.messages);
        cursor = page.nextCursor;
      }
      return messages;
    }),
    list: bySession.input(z.object({cursor: z.number().int().optional(), limit: z.number().int().min(1).max(100).default(50),
      includeActivity: z.boolean().optional(), includeRows: z.boolean().optional(), replyOffset: z.number().int().nonnegative().optional()}))
      .query(async ({ctx, input}) => {
        if (input.replyOffset !== undefined) return s.SessionStore.readLatestReply(ctx.accountId, ctx.session.id, input.replyOffset);
        const page = input.includeActivity
          ? await s.SessionStore.listTurnOverviewsWithActivity(ctx.accountId, ctx.session.id, input.cursor, input.limit)
          : s.SessionStore.listTurnOverviews(ctx.accountId, ctx.session.id, input.cursor, input.limit);
        if (!input.includeRows) return page;
        // A damaged or rewritten transcript must not prevent the stored overview from opening.
        try {
          const messageRows = await s.SessionStore.listMessageRows(ctx.accountId, ctx.session.id, undefined, page);
          return messageRows ? {...page, messageRows} : page;
        } catch {
          s.logger.warn('[Sessions] Page metadata unavailable', {accountId: ctx.accountId, sessionId: ctx.session.id});
          return page;
        }
      }),
    messages: bySession.input(z.object({turnId: z.string(), revision: z.number().int(), cursor: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(500).default(100)}))
      .query(({ctx, input}) => s.SessionStore.listTurnMessages(ctx.accountId, ctx.session.id, input.turnId, input.revision, input.cursor, input.limit)),
  };

  return {
    researchCapability: accountProcedure.input(z.object({browserBinding: s.browserBindingSchema,
      model: z.object({provider: z.string().min(1).max(256), modelId: z.string().min(1).max(512)}).passthrough()}))
      .query(({ctx, input}) => s.researchCapability(ctx.accountId, ctx.account, input)),
    deliverChannelTask: accountProcedure.input(s.channelDeliverySchema).mutation(async ({ctx, input}) => {
      s.registerDeviceTaskPreviews(ctx.accountId);
      const browserBinding = s.SessionStore.get(ctx.accountId, input.sessionId)?.browserBinding ?? await s.resolveCliBrowserBinding(ctx.accountId);
      return {accepted: await s.deliverChannelInput(ctx.accountId, input, 'worker', {browserBinding})};
    }),
    channelTaskSnapshot: bySession.query(channelTaskSnapshot),
    create: accountProcedure.input(s.createSessionInputSchema).mutation(async ({ctx, input}) => {
      // A CLI chat that names only its browser profile (the native `aux ask` and `aux exec`) is bound
      // to that profile's window here, which also checks the profile is this account's. Without a
      // name, several open profiles (an isolated Space has its own) can't be told apart.
      const fromCli = s.isCliSession(input), named = input.browserBinding;
      const binding = fromCli && named?.windowId === undefined
        ? await s.resolveCliBrowserBinding(ctx.accountId, named?.profileId)
        : named;
      const session = await s.createSession(ctx.accountId, {...input, ...binding ? {browserBinding: binding} : {},
        ...fromCli && input.activeTabTargetId === undefined && binding?.anchorTargetId ? {activeTabTargetId: binding.anchorTargetId} : {}});
      s.GlobalAgentSessionServer.prewarm(ctx.accountId, session.id).catch(() => undefined);
      return session;
    }),
    createAndPrompt: accountProcedure.input(s.createSessionInputSchema.extend({message: z.custom(),
      requestId: z.string().uuid().optional(), planMode: z.boolean().optional(), githubTask: githubTaskSchema.optional(), cwd: workingFolderSchema.optional(), worktree: z.boolean().optional(),
      research: z.object({kind: z.literal('web-search'), query: z.string().trim().min(1).max(65_536)}).strict().optional()})).mutation(createAndPrompt),
    compare: accountProcedure.input(s.createSessionInputSchema.omit({model: true, id: true, triggerIdempotencyKey: true}).extend({message: z.custom(),
      models: z.array(s.modelSelectionSchema).min(2).max(MAX_COMPARED), planMode: z.boolean().optional(), requestId: z.string().uuid().optional(), githubTask: githubTaskSchema.optional(),
      cwd: workingFolderSchema.optional()})).mutation(compare),
    githubTaskProjects: accountProcedure.input(z.object({url: githubTaskSchema})).query(({ctx, input}) =>
      s.projectsForGitHubTask(input.url, s.ProjectStore.list(ctx.accountId).filter(project => !project.archivedAt && (!ctx.chatSpace || ctx.chatSpace.hasProject(project.id))), ctx.accountId)),
    compareGroup: accountProcedure.input(z.object({groupId: z.string().min(1).max(64)})).query(compareGroup),
    branch: bySession.input(z.object({messageId: z.string()})).mutation(async ({input, ctx}) => {
      if ((await s.SessionStore.listMessageRows(ctx.accountId, ctx.session.id)).find(row => row.id === input.messageId)?.role !== 'assistant')
        throw new TRPCError({code: 'BAD_REQUEST', message: 'Only assistant messages can be branched.'});
      return {session: await s.SessionStore.branch(ctx.accountId, {sessionId: ctx.session.id, messageId: input.messageId})};
    }),
    editUserMessage: bySession.input(z.object({messageId: z.string(), content: z.string()})).mutation(editUserMessage),
    clearMessages: bySession.mutation(async ({ctx}) => {
      if (s.GlobalAgentSessionServer.isRunning(ctx.accountId, ctx.session.id)) throw new TRPCError({code: 'BAD_REQUEST', message: 'Cannot clear messages while the session is running.'});
      const session = await s.SessionStore.clearMessages(ctx.accountId, ctx.session.id);
      await s.GlobalAgentSessionServer.reloadLoadedAgentSession(ctx.accountId, session.id);
      return {session};
    }),
    list: accountProcedure.input(s.listOptionsSchema.extend({projection: z.literal('preview').optional()})).query(({ctx, input}) => {
      s.startCloudSessionDiscovery(ctx.accountId);
      // Earlier Macs strip the projection and return the lightweight list. The detailed legacy
      // preview route can exceed the paired frame limit with legitimate long turns.
      if (input.projection === 'preview') {
        const rows = s.SessionStore.listPreviewItems(ctx.accountId, {...input, chatSpace: ctx.chatSpace, compact: true, library: true});
        return s.enrichPreviewItems ? s.enrichPreviewItems(ctx.accountId, rows) : rows;
      }
      return s.SessionStore.list(ctx.accountId, {...input, chatSpace: ctx.chatSpace});
    }),
    // `compare: 'lead'` lists a compare group as one row with its size (stores/sessions.mjs), as the Library does.
    listPreviewItems: accountProcedure.input(s.previewItemsOptionsSchema.extend({compare: z.literal('lead').optional(), compact: z.boolean().optional()})).query(({ctx, input}) => {
      s.startCloudSessionDiscovery(ctx.accountId);
      const rows = s.SessionStore.listPreviewItems(ctx.accountId, {...input, chatSpace: ctx.chatSpace, library: !input.sessionIds?.length}).map(item => {
        if (input.compact) return {...item, waiting: item.status === 'idle' && item.waiting};
        const toolState = item.trigger?.type === 'agent' && item.status === 'idle' ? s.SessionStore.get(ctx.accountId, item.id)?.toolState : undefined;
        return {...item, waiting: !!(toolState && s.hasPendingCoderWork(ctx.accountId, item.id, toolState))};
      });
      return s.enrichPreviewItems ? s.enrichPreviewItems(ctx.accountId, rows) : rows;
    }),
    liveToolCalls: accountProcedure.input(z.object({sessionId: z.string().min(1)})).query(({ctx, input}) => s.GlobalAgentSessionServer.getRecentToolCalls(ctx.accountId, input.sessionId, 3)),
    get: bySession.query(({ctx}) => (s.enrichSession ? s.enrichSession(ctx.accountId, ctx.session) : ctx.session)),
    markRead: bySession.mutation(({ctx}) => ({readAt: s.SessionStore.markRead(ctx.accountId, ctx.session.id).toISOString()})),
    markUnread: bySession.mutation(({ctx}) => ({readAt: s.SessionStore.markUnread(ctx.accountId, ctx.session.id).toISOString()})),
    files,
    update: bySession.input(z.object({title: z.string().optional(), status: s.statusSchema.optional(), activeTabTargetId: z.string().nullable().optional(),
      browserBinding: s.browserBindingSchema.optional(), incognito: z.boolean().optional(), pinned: z.boolean().optional(), runtimeConfig: s.runtimeConfigPatchSchema.optional(),
      model: s.modelSelectionSchema.optional(), historyTransferFrom: z.string().min(1).max(128).optional(),
      permissionMode: s.permissionModeSchema.optional(), permission: s.optionalPermissionConfigSchema})).mutation(update),
    moveToProject: bySession.input(z.object({projectId: z.string().min(1).nullable()})).mutation(({input, ctx}) => s.moveSessionToProject(ctx.accountId, ctx.session.id, input.projectId)),
    // A chat's public share page (build-index.md S9): its link, publishing it, taking it down.
    shareStatus: local.query(({ctx}) => s.getSharedSessionLink(ctx.accountId, ctx.session.id)),
    // `tools`: what the agent's tools were given and returned (screenshots too) goes up as well; left out unless asked.
    share: local.input(z.object({tools: z.boolean().optional()})).mutation(({ctx, input}) => s.publishSharedSession(ctx.accountId, ctx.session.id, {tools: input.tools === true})),
    unshare: local.mutation(({ctx}) => s.unpublishSharedSession(ctx.accountId, ctx.session.id)),
    removeQueuedMessage: bySession.input(z.object({message: queued})).mutation(async ({ctx, input}) => {
      await s.GlobalAgentSessionServer.removeQueuedMessage(ctx.accountId, input.sessionId, input.message);
      return s.SessionStore.get(ctx.accountId, input.sessionId);
    }),
    updateQueuedMessage: bySession.input(z.object({message: queued, text: z.string().trim().min(1)})).mutation(async ({ctx, input}) => {
      if (!await s.GlobalAgentSessionServer.updateQueuedMessage(ctx.accountId, input.sessionId, input.message, input.text))
        throw new TRPCError({code: 'CONFLICT', message: 'This queued message has already been sent, removed, or changed.'});
      return s.SessionStore.get(ctx.accountId, input.sessionId);
    }),
    moveQueuedMessage: bySession.input(z.object({message: queued, beforeTimestamp: z.number().nullable()})).mutation(async ({ctx, input}) => {
      if (!await s.GlobalAgentSessionServer.moveQueuedMessage(ctx.accountId, input.sessionId, input.message, input.beforeTimestamp))
        throw new TRPCError({code: 'CONFLICT', message: 'The queue changed. Please try moving the message again.'});
      return s.SessionStore.get(ctx.accountId, input.sessionId);
    }),
    resolveSuspension: bySession.input(z.object({toolCallId: z.string(), suspensionId: z.string().optional(), response: z.unknown()})).mutation(async ({input, ctx}) => {
      try {
        return await s.resolveSuspension({accountId: ctx.accountId, sessionId: ctx.session.id, toolCallId: input.toolCallId, suspensionId: input.suspensionId, response: input.response});
      } catch (error) {
        throw suspensionError(TRPCError, error);
      }
    }),
    rejectSuspension: bySession.input(z.object({toolCallId: z.string(), suspensionId: z.string().optional(), error: z.string()})).mutation(async ({input, ctx}) => {
      try {
        return await s.rejectSuspension({accountId: ctx.accountId, sessionId: ctx.session.id, toolCallId: input.toolCallId, suspensionId: input.suspensionId, error: input.error});
      } catch (error) {
        throw suspensionError(TRPCError, error);
      }
    }),
    abort: bySession.mutation(async ({ctx}) => {
      await s.GlobalAgentSessionServer.abort(ctx.accountId, ctx.session.id);
      return current(ctx);
    }),
    interrupt: bySession.mutation(async ({ctx}) => {
      await s.GlobalAgentSessionServer.interrupt(ctx.accountId, ctx.session.id);
      return current(ctx);
    }),
    steer: bySession.input(prompt).mutation(async ({ctx, input}) => {
      await s.GlobalAgentSessionServer.steer(ctx.accountId, ctx.session.id, userMessage(input.prompt));
      return current(ctx);
    }),
    queue: bySession.input(prompt).mutation(async ({ctx, input}) => {
      await dropUnanswerableCard(s, ctx.accountId, ctx.session);
      await s.GlobalAgentSessionServer.queue(ctx.accountId, ctx.session.id, userMessage(input.prompt));
      return current(ctx);
    }),
    compact: bySession.input(z.object({instructions: z.string().trim().min(1).max(2e3).optional()})).mutation(async ({input, ctx}) => {
      await s.GlobalAgentSessionServer.compact(ctx.accountId, ctx.session.id, input.instructions);
      return current(ctx);
    }),
    reportFeedback: bySession.input(s.reportFeedbackInputSchema).mutation(async ({input, ctx}) => s.submitSessionFeedback(ctx.accountId, ctx.session, input.comment)),
    delete: bySession.mutation(({ctx}) => s.deleteSession(ctx.accountId, ctx.session.id)),
    archive: bySession.mutation(({ctx}) => s.archiveSession(ctx.accountId, ctx.session.id)),
    unarchive: bySession.mutation(({ctx}) => {
      const session = s.SessionStore.unarchive(ctx.accountId, ctx.session.id);
      if (!session) throw new TRPCError({code: 'NOT_FOUND', message: 'Session not found.'});
      return session;
    }),
    // Without the turns a staged rewind hides (stores/rewind.mjs).
    messages: bySession.query(({ctx}) => s.SessionStore.listVisibleMessages(ctx.accountId, ctx.session.id)),
    turns,
    messageRows: bySession.input(z.object({turnIds: z.array(z.string()).optional()})).query(({ctx, input}) => s.SessionStore.listMessageRows(ctx.accountId, ctx.session.id, input.turnIds)),
    listRuns: bySession.query(({ctx}) => s.SessionStore.listRuns(ctx.accountId, ctx.session.id)),
    childSessions: accountProcedure.input(z.object({parentId: z.string(), triggeredBy: z.string().optional(), archived: z.literal('exclude').optional()}))
      .query(({ctx, input}) => input.triggeredBy ? s.SessionStore.listByTriggeredBy(ctx.accountId, input.parentId, input.triggeredBy)
        : s.SessionStore.listByParentId(ctx.accountId, input.parentId, input.archived)),
  };
}
