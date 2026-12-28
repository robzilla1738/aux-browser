import {access, readdir, realpath, stat} from 'node:fs/promises';
import {existsSync, rmSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {TRPCError} from '@trpc/server';
import {z} from 'zod';
import {createProjectStore, createSessionsNamespace, createSessionTabsNamespace} from '../aux-modules.ts';
import {claimWorktreeFor, startInWorktree} from '../../../../vendor/aux-daemon/namespaces/sessions.mjs';
import {createSessionTabs} from '../browser/tabs.ts';
import {textContent} from '../data/session-helpers.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {createPermissions, mergePermissionConfig} from '../engine/permissions.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';
import {notAvailable} from '../errors.ts';
import type {AgentServer} from '../engine/server.ts';
import {chatReferencesOf, chats, loadAgentServer, loadedAgentServer, openChatRepl, recentChats, settledAgentServer, type ChatRow} from './chat-stores.ts';
import {inboxProcedures} from './sessions-inbox.ts';
import {isRetiredModelChoice} from '../models/selection.ts';
import {sessionSharing} from '../sync/share.ts';
import {prepareFileAttachment, storedAttachmentPath} from '../data/attachments.ts';
import {pendingQuestion, questionEvidenceUpload, questionResponse, validatedQuestionAnswers, writeQuestionEvidence} from '../data/question-evidence.ts';
import {isProviderQuestionId, providerQuestionIsPending} from '../engine/provider-questions.ts';
import {capture} from '../launch.ts';
import {FileJsonStoreBackend} from '../data/json-file.ts';
import {createThreadLifecycleService, SNOOZE_WAKE_TRIGGERS, type LifecycleSessionLike, type PrSummary, type SettleCleanupSummary, type ThreadLifecycleFile, type ThreadLifecycleSettings} from '../lifecycle/thread-lifecycle.ts';
import {sessionFileResponder} from './session-files.ts';
import type {MoaModelSelection} from '../engine/moa.ts';
import {hostFolderOf, hostPathOf, isHostIdentity} from '../ssh/identity.ts';

const isCliSession = ({trigger, title, ephemeral, incognito}: {trigger?: unknown; title?: string; ephemeral?: boolean; incognito?: boolean}): boolean => {
  const t = trigger as {type?: unknown; source?: unknown; client?: unknown} | undefined;
  return t?.type === 'user' && (t.source === 'cli' || t.client === 'cli')
    || trigger === undefined && title === 'Aux CLI' && ephemeral === true && incognito === false;
};
export {ATTACH_BY_PATH_REFUSED} from '../data/attachments.ts';

type AttachedChat = {id: string; incognito?: boolean; ephemeral?: boolean};

export const NEEDS_BINDINGS = true;
export const INITIAL_PROMPT_ACCOUNT_CHANGED = 'The original task account changed.';

/** Each daemon's one way a chat leaves (`deleteSession`), for the work outside this namespace that removes chats. */
const deleters = new WeakMap<Daemon, (accountId: number, sessionId: string) => Promise<null>>();
/** Deletes a chat as `sessions.delete` does, with the chats below it, their folders and logs; the namespace loads first. */
export async function deleteChat(daemon: Daemon, accountId: number, sessionId: string): Promise<void> {
  await (await daemon.api()).warm(['sessions']);
  await deleters.get(daemon)!(accountId, sessionId);
}
export const LEFT_CHATS_MARKER = '.chats-left-by-delete-removed';
export const CODER_NEEDS_FOLDER = 'A coding chat needs its working folder: give runtimeConfig.workingDirs, an existing folder first.';
const isFolder = (folder: string) => path.isAbsolute(folder) && statSync(folder, {throwIfNoEntry: false})?.isDirectory() === true;

/** The recorded input, with `coder` among the harnesses; a coding chat must name an existing absolute folder first. */
export function createInput(recorded: z.ZodType) {
  const base = recorded as z.ZodObject;
  // `cwd` and `worktree`: where a new chat works, as `createAndPrompt` takes them.
  return base.extend({planMode: z.boolean().optional(), harnessId: z.enum(['v1', 'orchestrator', 'worker', 'coder']).optional(), cwd: z.string().min(1).max(4096).optional(), worktree: z.boolean().optional()}).superRefine((input, context) => {
    const folder = (input.runtimeConfig as {workingDirs?: string[]} | undefined)?.workingDirs?.[0];
    if (input.harnessId === 'coder' && !(folder && isFolder(folder))) context.addIssue({code: 'custom', path: ['runtimeConfig', 'workingDirs'], message: CODER_NEEDS_FOLDER});
    if (typeof input.cwd === 'string' && !isFolder(input.cwd)) context.addIssue({code: 'custom', path: ['cwd'], message: `There is no folder at ${input.cwd}.`});
  });
}

const MIME = new Map(Object.entries({png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', pdf: 'application/pdf',
  html: 'text/html', htm: 'text/html', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', js: 'text/javascript', ts: 'text/plain', css: 'text/css', xml: 'application/xml'}));
const SOURCE_EXTENSIONS = new Set('py pyw pyi tsx jsx cjs mjs cts mts sh bash zsh fish rs go rb swift c cc cpp h hpp cs java kt kts scala php lua r pl sql yaml yml toml ini cfg conf jsonc jsonl lock log tsv mdx scss sass less vue svelte astro diff patch proto graphql gql gradle properties env gitignore dockerignore editorconfig'.split(' '));
const SOURCE_NAMES = new Set(['makefile', 'dockerfile', 'gemfile', 'rakefile', 'procfile', 'cmakelists.txt', 'readme', 'license', 'changelog']);
/** A file's description for the Files panel (`sessionFileMetadataSchema`). */
function metadataOf(relative: string, filePath: string, fileStat: {size: number; mtimeMs: number; isDirectory(): boolean}) {
  const name = path.basename(filePath), extension = path.extname(name).toLowerCase(), directory = fileStat.isDirectory();
  const suffix = extension.slice(1);
  const textSource = SOURCE_EXTENSIONS.has(suffix || name.toLowerCase().replace(/^\./, '')) || SOURCE_NAMES.has(name.toLowerCase());
  const fileType = MIME.get(suffix) ?? (textSource ? 'text/plain' : 'application/octet-stream');
  const mimeType = directory ? 'inode/directory' : fileType;
  const kind = directory ? 'directory' : mimeType.startsWith('image/') ? 'image' : mimeType === 'application/pdf' ? 'pdf' : mimeType === 'text/html' ? 'html'
    : mimeType.startsWith('text/') || mimeType === 'application/json' || mimeType === 'application/xml' ? 'text' : 'binary';
  return {path: relative, name, ...extension ? {extension} : {}, size: directory ? 0 : fileStat.size, mtimeMs: fileStat.mtimeMs, mimeType, kind,
    canPreviewInline: kind === 'image' || kind === 'pdf' || kind === 'text'};
}

export async function create(core: Core, daemon: Daemon, bindings: Bindings): Promise<ProcedureRecord> {
  const store = chats(daemon, bindings), {paths, accounts} = daemon.data;
  const loadBinding = () => import('../browser/cli-binding.ts').then(m => m.cliBinding(daemon));
  const live = () => loadedAgentServer(daemon);
  const ensureServer = () => loadAgentServer(daemon, bindings);
  const settledServer = () => settledAgentServer(daemon);
  const sessionTabs = createSessionTabs({database: accountId => bindings.stateDb(accountId).$client, bus: daemon.bus});
  let feedbackRunner: ReturnType<typeof import('./session-feedback.ts').sessionFeedback> | undefined;
  const loadFeedback = async () => {
    if (!feedbackRunner) {
      const [{cloudAccount}, {sessionFeedback}] = await Promise.all([import('../auth/cloud.ts'), import('./session-feedback.ts')]);
      const cloud = cloudAccount(daemon, bindings);
      feedbackRunner = sessionFeedback({
        account: accountId => accounts.getAccount(accountId), signedIn: accountId => cloud.isSignedIn(accountId) && !!accounts.getSession(accountId),
        chat: (accountId, sessionId) => store.get(accountId, sessionId) as never,
        contents: async (accountId, chat) => ({messages: await store.listAllMessages(accountId, chat.id) as unknown[], messageRows: await store.listMessageRows(accountId, chat.id) as unknown[],
          runs: store.listTurnsForFeedback(accountId, chat.id) as unknown[], tabs: sessionTabs.list(accountId, chat.id) as unknown[]}),
        json: (accountId, method, route, body) => cloud.authenticated(accountId, method, route, body),
        request: (accountId, method, route, init) => cloud.authenticatedFetch(accountId, method, route, init),
        fetch: (url, init) => globalThis.fetch(url, init), awaited: work => daemon.boundary.awaited(work), version: daemon.config.version,
      });
    }
    return feedbackRunner;
  };
  // Sharing a chat (build-index.md S9): its transcript as the service's share page.
  const sharing = sessionSharing({
    accessToken: (...args) => import('../auth/cloud.ts').then(m => m.cloudAccount(daemon, bindings).accessTokenForRequest(...args)),
    account: accountId => accounts.getAccount(accountId),
    chat: (accountId, sessionId) => store.get(accountId, sessionId) as never,
    messages: async (accountId, sessionId) => (await store.listAllMessageRows(accountId, sessionId)).map(row => row.msg as never),
    awaited: work => daemon.boundary.awaited(work),
  });
  const permissions = createPermissions({controlHome: daemon.config.controlHome, taskHome: daemon.config.taskHome});
  const folders = () => import('./chat-folders.ts').then(m => m.chatFolders(daemon, bindings));
  const taskDir = (session: {id: string}, accountId: number) => path.join(paths.accountTaskRoot(accountId), 'sessions', session.id);
  const stopStored = (status: 'interrupted' | 'aborted') => (accountId: number, sessionId: string) =>
    void store.stopSession(accountId, sessionId, status);
  // Which chat each run is (a research run is started with the chat's session alone).
  const runs = new WeakMap<object, {accountId: number; sessionId: string}>();
  /** Per-session lock + AbortController for in-flight `/moa` runs so Stop/delete/shutdown cancel cleanly. */
  const activeMoaRuns = new Map<string, AbortController>();
  const moaKeyOf = (accountId: number, sessionId: string) => `${accountId}:${sessionId}`;
  daemon.onStop('background', () => {
    for (const controller of activeMoaRuns.values()) controller.abort(new Error('Daemon shutting down'));
    activeMoaRuns.clear();
  });
  const agentServer = {
    isRunning: (accountId: number, sessionId: string) => (live()?.isRunning(accountId, sessionId) ?? false) || activeMoaRuns.has(moaKeyOf(accountId, sessionId)),
    isLoading: (accountId: number, sessionId: string) => live()?.isLoading(accountId, sessionId) ?? false,
    getLoadedAgent: (accountId: number, sessionId: string) => live()?.getLoadedAgent(accountId, sessionId),
    getRecentToolCalls: (accountId: number, sessionId: string, limit?: number) => live()?.getRecentToolCalls(accountId, sessionId, limit) ?? [],
    refreshLoadedSessionBrowserBinding: (...args: Parameters<AgentServer['refreshLoadedSessionBrowserBinding']>) =>
      live()?.refreshLoadedSessionBrowserBinding(...args),
    refreshLoadedSessionPolicy: (...args: Parameters<AgentServer['refreshLoadedSessionPolicy']>) =>
      live()?.refreshLoadedSessionPolicy(...args),
    refreshLoadedSessionModel: async (...args: Parameters<AgentServer['refreshLoadedSessionModel']>) =>
      live()?.refreshLoadedSessionModel(...args),
    reloadLoadedAgentSession: async (accountId: number, sessionId: string) => live()?.reloadLoadedAgentSession(accountId, sessionId),
    prewarm: async (accountId: number, sessionId: string) => {
      const s = await ensureServer();
      if (!daemon.shuttingDown && store.get(accountId, sessionId)) return s.prewarm(accountId, sessionId);
    },
    setPlan: async (accountId: number, sessionId: string, on: boolean) => (await ensureServer()).setPlan(accountId, sessionId, on),
    startRun: async (accountId: number, sessionId: string, run: Parameters<AgentServer['startRun']>[2], commitInput?: boolean) =>
      (await ensureServer()).startRun(accountId, sessionId, agent => {
        runs.set(agent, {accountId, sessionId});
        return run(agent);
      }, commitInput),
    steer: async (accountId: number, sessionId: string, message: Parameters<AgentServer['steer']>[2]) => (await ensureServer()).steer(accountId, sessionId, message),
    queue: async (accountId: number, sessionId: string, message: Parameters<AgentServer['queue']>[2]) => (await ensureServer()).queue(accountId, sessionId, message),
    compact: async (accountId: number, sessionId: string, instructions?: string) => (await ensureServer()).compact(accountId, sessionId, instructions),
    removeQueuedMessage: async (accountId: number, sessionId: string, message: Parameters<AgentServer['removeQueuedMessage']>[2]) =>
      (await ensureServer()).removeQueuedMessage(accountId, sessionId, message),
    updateQueuedMessage: async (accountId: number, sessionId: string, message: Parameters<AgentServer['updateQueuedMessage']>[2], text: string) =>
      (await ensureServer()).updateQueuedMessage(accountId, sessionId, message, text),
    moveQueuedMessage: async (accountId: number, sessionId: string, message: Parameters<AgentServer['moveQueuedMessage']>[2], beforeTimestamp: Parameters<AgentServer['moveQueuedMessage']>[3]) =>
      (await ensureServer()).moveQueuedMessage(accountId, sessionId, message, beforeTimestamp),
    interrupt: async (accountId: number, sessionId: string) => {
      activeMoaRuns.get(moaKeyOf(accountId, sessionId))?.abort(new Error('Interrupted by user.'));
      const s = await settledServer();
      if (s) return s.interrupt(accountId, sessionId, () => stopStored('interrupted')(accountId, sessionId));
      stopStored('interrupted')(accountId, sessionId);
    },
    abort: async (accountId: number, sessionId: string) => {
      activeMoaRuns.get(moaKeyOf(accountId, sessionId))?.abort(new Error('Aborted.'));
      const s = await settledServer();
      if (s) return s.abort(accountId, sessionId, () => stopStored('aborted')(accountId, sessionId));
      stopStored('aborted')(accountId, sessionId);
    },
  };
  /** What Research reads (engine/research.ts): the account's guard values, the profile's account, the provider's model,
   * the chat, and the profile's browser connection. */
  const researchHost: import('../engine/research.ts').ResearchHost = {
    account: accountId => {
      const account = accounts.getAccount(accountId);
      return account ? [account.createdAt, account.incarnationId] : undefined;
    },
    accountOfProfile: profileId => accounts.getAccountIdForProfile(profileId),
    resolve: async (accountId, provider, modelId) => {
      const registry = (await (await import('./models.ts')).modelManagers(daemon, bindings))(accountId) as unknown as {resolve(modelId: string, provider: string): Promise<{model: {provider: string; id: string}} | undefined>};
      const found = await registry.resolve(modelId, provider);
      return found ? {provider: found.model.provider, id: found.model.id} : undefined;
    },
    chat: (accountId, chatId) => store.get(accountId, chatId) as never,
    route: (accountId, profileId) => daemon.bridge.listConnectedProfiles(accountId).find(profile => profile.profileId === profileId)?.connectionId,
    braveKey: async accountId => ((await (await import('./models.ts')).modelManagers(daemon, bindings))(accountId) as unknown as {getApiKeyForProvider(provider: string): Promise<string | undefined> | string | undefined}).getApiKeyForProvider('brave-search'),
  };
  const loaded = (accountId: number, sessionId: string) => {
    const session = store.get(accountId, sessionId);
    if (!session) throw new TRPCError({code: 'NOT_FOUND', message: 'Session not found'});
    return session;
  };
  const releaseComputerUse = async (accountId: number, session: ReturnType<typeof loaded>) => {
    const s = await settledServer();
    if (session.status === 'running' || session.status === 'suspended' || s?.isRunning(accountId, session.id)) {
      await agentServer.abort(accountId, session.id);
      await s?.waitForIdle(accountId, session.id);
    }
    await s?.disposeSession(accountId, session.id);
    const computer = s ? await (await import('../computer/tools.ts')).loadedComputerTools(daemon) : undefined;
    if (computer) {
      await computer.closeChatTabs(accountId, session.id, sessionTabs.list(accountId, session.id).filter(tab => tab.ownership === 'owned'));
      await computer.releaseMacChat(accountId, session.id);
    }
  };
  // `sessionId` is the path's value where the procedure is also a plain route (the contract's `param.in`).
  const sessionByIdProcedure = core.accountProcedure.input(z.object({sessionId: z.string().meta({param: {in: 'path'}})})).use(({ctx, input, next}) => next({ctx: {...ctx, session: loaded(ctx.accountId, input.sessionId)}}));

  const cloudChats = async () => (await import('./sync.ts')).chatSync(daemon, bindings);
  /** Aux's code namespace, loaded on first use: what makes a compared chat's worktree. */
  type CodeModule = {newBranch(accountId: number, sessionId: string, input: {name?: string; keepReady?: string}): Promise<unknown>; discardBranch(accountId: number, sessionId: string): Promise<unknown>;
    claimWorktree(accountId: number, folder: string): Promise<string | null>; releaseWorktree(id: string): void;
    prepareGitHubTask(accountId: number, sessionId: string, url: string): Promise<void>;
    /** SSH Projects: whether a Project on a host is in a git repository there; undefined for a Project here. */
    projectHasGit(accountId: number, project: {id: string; workspacePath: string}): Promise<boolean | undefined>;
    projectsForGitHubTask(url: string, projects: readonly {id: string; workspacePath: string}[], accountId?: number): Promise<string[]>;
    stopDevServers(accountId: number, sessionId: string): Promise<void>;
    onThreadSettled?(accountId: number, sessionId: string): Promise<SettleCleanupSummary | undefined>;
    prForSession?(accountId: number, session: LifecycleSessionLike): PrSummary | null | undefined};
  const codeModule = async () => (await (await daemon.api()).warm(['code']), (globalThis as {__auxCode?: CodeModule}).__auxCode!);
  /** What New worktree is made with (sessions.mjs `claimWorktreeFor`, `startInWorktree`), for `sessions.create` as for `createAndPrompt`. */
  const worktreeBindings = {
    ProjectStore: createProjectStore(bindings),
    claimWorktree: async (accountId: number, folder: string) => (await codeModule()).claimWorktree(accountId, folder),
    releaseWorktree: (id: string) => void codeModule().then(code => code.releaseWorktree(id)),
    newBranch: async (accountId: number, sessionId: string, input: {name?: string; keepReady?: string}) => (await codeModule()).newBranch(accountId, sessionId, input),
    discardBranch: async (accountId: number, sessionId: string) => (await codeModule()).discardBranch(accountId, sessionId),
    deleteSession: (accountId: number, sessionId: string) => deleteSession(accountId, sessionId),
  };
  const lifecycleStore = new FileJsonStoreBackend<ThreadLifecycleFile>(paths.threadLifecycle, {version: 1, accounts: {}}, {
    write: work => daemon.boundary.sync(work),
    noteUntracked: () => daemon.boundary.noteUntracked(),
  });
  const threadLifecycle = createThreadLifecycleService({
    store: lifecycleStore,
    // The Library as an inbox (2.5): each listed chat's status and since when (stores/chatInbox.mjs).
    inboxFor: accountId => recentChats(daemon, bindings).inboxIndex(accountId),
    listSessions: accountId => store.listPreviewItems(accountId, {parent: 'root', archived: 'exclude', ephemeral: 'exclude', routines: 'include', compact: true}) as unknown as LifecycleSessionLike[],
    getSession: (accountId, sessionId) => store.get(accountId, sessionId) as unknown as LifecycleSessionLike | undefined,
    accountIds: () => daemon.data.accounts.allAccountIds().filter(id => existsSync(paths.stateDb(id))),
    getSettings: accountId => bindings.settings(accountId).get('threadLifecycle') as ThreadLifecycleSettings | undefined,
    prFor: (accountId, session) => (globalThis as {__auxCode?: CodeModule}).__auxCode?.prForSession?.(accountId, session) ?? null,
    onSettleCleanup: async (accountId, sessionId) => {
      const code = (globalThis as {__auxCode?: CodeModule}).__auxCode ?? await codeModule().catch(() => undefined);
      return code?.onThreadSettled?.(accountId, sessionId);
    },
    bus: daemon.bus as never,
    logger: daemon.logger,
  });
  daemon.onStop('intervals', () => threadLifecycle.stop());
  async function resolveSessionFile(accountId: number, session: {id: string}, relative: string, {allowDirectory = false, restoreAttempted = false}: {allowDirectory?: boolean; restoreAttempted?: boolean} = {}): Promise<{filePath: string; realPath: string; fileStat: import('node:fs').Stats; metadata: ReturnType<typeof metadataOf>}> {
    const root = taskDir(session, accountId), filePath = path.resolve(root, relative);
    if (!restoreAttempted && storedAttachmentPath(relative) && await access(filePath).then(() => false, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return true;
      throw error;
    })) {
      const restored = await (await import('./sync.ts')).restoreChatAttachment(daemon, bindings, accountId, session, relative);
      if (restored) return resolveSessionFile(accountId, session, restored, {allowDirectory, restoreAttempted: true});
    }
    const outside = (from: string, to: string) => (inside => inside.startsWith('..') || path.isAbsolute(inside))(path.relative(from, to));
    // As written first (a path that climbs out is refused whether or not it exists), then through its links.
    if (outside(root, filePath)) throw new TRPCError({code: 'FORBIDDEN', message: 'File is outside the session directory'});
    let real: string, realRoot: string;
    try {
      [real, realRoot] = await Promise.all([realpath(filePath), realpath(root)]);
    } catch {
      throw new TRPCError({code: 'NOT_FOUND', message: 'File not found'});
    }
    if (outside(realRoot, real)) throw new TRPCError({code: 'FORBIDDEN', message: 'File is outside the session directory'});
    const fileStat = await stat(real);
    if (fileStat.isDirectory() && !allowDirectory) throw new TRPCError({code: 'BAD_REQUEST', message: 'That is a folder, not a file.'});
    // The path under the chat's folder as Aux's module computes with it, and the one the caller gave, as today answers it;
    // and the real path that was checked and stated, which is the one read.
    return {filePath, realPath: real, fileStat, metadata: metadataOf(relative, filePath, fileStat)};
  }
  /** Every file under the chat folder's `artifacts` and `output`, `/`-separated and relative to it, without `.DS_Store`. */
  async function listSessionFiles(folder: string): Promise<string[]> {
    const listed: string[] = [];
    const walk = async (relative: string) => {
      for (const entry of await readdir(path.join(folder, relative), {withFileTypes: true}).catch(() => [])) {
        const next = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) await walk(next);
        else if (entry.name !== '.DS_Store') listed.push(next);
      }
    };
    for (const top of ['artifacts', 'output']) await walk(top);
    return listed;
  }
  let lastLive: {id: string; request: unknown; configuration: unknown} | undefined;
  const liveConfiguration = (chat: ChatRow) => [chat.createdAt, chat.browserBinding, chat.permissionMode, chat.permission, chat.model, chat.runtimeConfig, chat.projectId, chat.cwd,
    chat.incognito, (chat.toolState as {plan?: boolean} | undefined)?.plan === true];
  const createSession = async (accountId: number, options: Record<string, unknown>) => {
    // A chat started from a phone has no browser window of its own, as a CLI chat has none: it is bound to the browser the
    // same way, so its web search, page reads and cookies work. It works in the home Space (the account's first profile)
    // when that is open, else in the one profile open; with several and the home not among them, or no window, none.
    const trigger = options.trigger as {source?: string} | undefined;
    if (trigger?.source === 'remote' && !options.browserBinding && !options.incognito) {
      const home = Object.values(daemon.data.accounts.getAll().profileAccountBindings).find(entry => entry.accountId === accountId && entry.profileIndex === 0)?.profileId;
      const open = home !== undefined && daemon.bridge.listConnectedProfiles(accountId).some(({profileId}) => profileId === home);
      const bound = await (await loadBinding()).resolveCliBrowserBinding(accountId, open ? home : undefined).catch(() => undefined) as {anchorTargetId?: string} | undefined;
      if (bound) Object.assign(options, {browserBinding: bound, ...bound.anchorTargetId && options.activeTabTargetId === undefined ? {activeTabTargetId: bound.anchorTargetId} : {}});
    }
    // The HUD has one foreground thread. Preserve the loaded agent and its stream
    // across reopens, without crossing a window, account, access change or private launch.
    if (trigger?.source === 'slipstream') {
      const settings = bindings.settings(accountId);
      const request = [accountId, options, settings.get('permission'), settings.get('defaultPermissionMode'), settings.get('defaultModel')];
      const reusable = !options.incognito && !options.id && !options.parentId && !options.worktree && !options.queuedMessages;
      if (reusable && lastLive && isDeepStrictEqual(lastLive.request, request)) {
        const chat = store.get(accountId, lastLive.id);
        if (chat?.status === 'idle' && !chat.archivedAt && !live()?.isRunning(accountId, chat.id)
          && isDeepStrictEqual(lastLive.configuration, liveConfiguration(chat))) return chat;
      }
      const made = store.insert(accountId, {...options, title: 'Slipstream'});
      lastLive = reusable ? {id: made.id, request, configuration: liveConfiguration(made)} : undefined;
      // startLive prewarms the REPL, provider, speech and helper together.
      return made;
    }
    const made = store.insert(accountId, options);
    void ensureServer().then(s => {
      if (!daemon.shuttingDown && store.get(accountId, made.id)) return s.prewarm(accountId, made.id);
    }).catch((error: unknown) => daemon.logger.warn('[sessions] a new chat did not load', {accountId, sessionId: made.id, error}));
    return made;
  };
  const suspension = (answer: 'resolve' | 'reject') => async ({accountId, sessionId, toolCallId, suspensionId, response, error}:
    {accountId: number; sessionId: string; toolCallId: string; suspensionId?: string; response?: unknown; error?: string}) => {
    const server = await ensureServer();
    if (toolCallId === suspensionId && isProviderQuestionId(suspensionId)) {
      await server.providerQuestions.respond({accountId, sessionId, id: suspensionId, action: answer === 'resolve' ? 'answer' : 'dismiss',
        prepare: async questions => {
          const answers = await validatedQuestionAnswers(taskDir({id: sessionId}, accountId), {toolCallId, suspensionId}, response, questions);
          const lines = answers.map((answer, index) => [
            questions[index]!.question,
            answer.answer,
            ...(answer.attachments ?? []).map(file => `Evidence: ${JSON.stringify(file.name)} at ${JSON.stringify(file.path)}`),
          ].filter(Boolean).join('\n'));
          return `Answers to your questions:\n\n${lines.join('\n\n')}`;
        }});
      return store.get(accountId, sessionId);
    }
    // A chat waiting since before a restart is loaded with its record, and re-enters once answered (9.5).
    const agent = await (server.getLoadedAgent(accountId, sessionId) ?? server.prewarm(accountId, sessionId).then(() => server.getLoadedAgent(accountId, sessionId)))?.catch(() => undefined);
    if (!agent?.suspension) throw new Error(`Session ${sessionId} has no active suspension`);
    // A response from a disconnected view must name the decision it saw. A reused tool-call ID cannot answer a later card.
    if (suspensionId !== (agent.suspension.id ?? (agent.suspension as {suspensionId?: string}).suspensionId))
      throw Object.assign(new Error('No pending request matches this answer.'), {code: 'NOT_FOUND'});
    if (answer === 'resolve') {
      const questions = agent.suspension.kind === 'ask-user-question' ? (agent.suspension.request as {questions?: {header: string}[]})?.questions : undefined;
      const checked = await questionResponse(taskDir({id: sessionId}, accountId), {toolCallId, suspensionId: suspensionId ?? ''}, response, questions);
      agent.resolveSuspension(toolCallId, checked, suspensionId);
    }
    else agent.rejectSuspension(toolCallId, error ?? 'Rejected', suspensionId);
    if (agent.reentryDue) await server.reenter(accountId, sessionId);
    return store.get(accountId, sessionId);
  };
  const projects: {get(accountId: number, projectId: string): {workspacePath: string; additionalFolders?: string[]; archivedAt?: Date | null} | undefined;
    touchLastActive(accountId: number, projectId: string, at: Date): void} = createProjectStore(bindings);

  async function moveSessionToProject(accountId: number, sessionId: string, projectId: string | null) {
    // Loading prepares a chat without starting a run. Let any warmup finish, even if
    // no model is available. Re-read the whole family before the synchronous move.
    const own = await folders(), liveServer = await settledServer();
    let lineage = store.lineage(accountId, sessionId);
    while (liveServer) {
      const warming = lineage.flatMap(id => liveServer.isLoading(accountId, id) ? liveServer.getLoadedAgent(accountId, id) ?? [] : []);
      if (!warming.length) break;
      await Promise.allSettled(warming);
      lineage = store.lineage(accountId, sessionId);
    }
    const session = loaded(accountId, sessionId) as ChatRow & {parentId?: string | null; projectId?: string | null; status?: string; permissionMode?: string; runtimeConfig?: {workingDirs?: string[]}};
    // The refusals in today's order (6.4), before anything is written.
    if ((session.projectId ?? null) === projectId) return session;
    const refuse = (message: string) => { throw new TRPCError({code: 'BAD_REQUEST', message}); };
    if (session.parentId) refuse('Child tasks move with their parent task.');
    if (session.incognito) refuse('Incognito sessions cannot belong to a Project.');
    if (session.ephemeral) refuse('Temporary sessions cannot be moved to a Project.');
    const target = projectId ? projects.get(accountId, projectId) : undefined;
    if (projectId && !target) throw new TRPCError({code: 'NOT_FOUND', message: `Project not found: ${projectId}`});
    if (target?.archivedAt) refuse(`Project is archived: ${projectId}`);
    const all = lineage.reverse().map(id => id === sessionId ? session : loaded(accountId, id) as typeof session);
    if (all.some(chat => chat.status === 'running' || chat.status === 'suspended' || agentServer.isRunning(accountId, chat.id)))
      refuse('Before moving this chat, finish or stop the running or paused work in it and its child tasks.');
    const taskRoot = paths.accountTaskRoot(accountId), sessionDir = taskDir(session, accountId), to = target?.workspacePath ?? sessionDir;
    // A chat in no Project works in its own session folder (or the account's task root for older chats).
    const previous = session.projectId ? projects.get(accountId, session.projectId) : undefined;
    const from = previous?.workspacePath;
    const database = bindings.stateDb(accountId).$client, moves: {sessionId: string; from: string | null; to: string}[] = [];
    database.exec('BEGIN IMMEDIATE');
    try {
      for (const chat of all) {
        const ownFolder = !previous && !!target && own.owns(chat.cwd) && chat.cwd !== to;
        const defaultStandalone = !previous && (chat.cwd === taskRoot || chat.cwd === sessionDir || chat.cwd === taskDir(chat, accountId));
        const toolState = {...(chat.toolState as Record<string, unknown> | undefined), skills: {}} as Record<string, unknown>, moved = (!!from && chat.cwd === from) || defaultStandalone || ownFolder;
        const workingDirs = [...new Set([...(chat.runtimeConfig?.workingDirs ?? []).filter(folder => !previous?.additionalFolders?.includes(folder)), ...target?.additionalFolders ?? []])];
        const changesFolders = moved || !!previous?.additionalFolders?.length || !!target?.additionalFolders?.length;
        const cwd = moved ? to : chat.cwd;
        // Into a Project on an SSH host, its shell starts in the folder's path there (ssh/identity.ts).
        if (moved) toolState.bash = {...(toolState.bash as object | undefined), cwd: hostPathOf(cwd)};
        const changes = changesFolders ? [cwd, JSON.stringify(mergePermissionConfig(
          permissions.permissionForMode((chat.permissionMode ?? 'guard') as never, cwd, taskDir(chat, accountId), taskRoot, workingDirs),
          (bindings.settings(accountId).get('permission') ?? {}) as never)), JSON.stringify({...chat.runtimeConfig, workingDirs})] : [];
        database.prepare(`UPDATE sessions SET project_id = ?, system_prompt = '', tool_state = ?${changesFolders ? ', cwd = ?, permission = ?, runtime_config = ?' : ''} WHERE id = ?`)
          .run(...[projectId, JSON.stringify(toolState), ...changes, chat.id] as never[]);
        if (cwd !== chat.cwd) moves.push({sessionId: chat.id, from: chat.cwd ?? null, to: cwd});
      }
      const ids = all.map(chat => chat.id);
      database.prepare(`UPDATE routines SET project_id = ? WHERE parent_session_id IN (${ids.map(() => '?').join(', ')})`).run(projectId, ...ids);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    // Retire the warmed prompt and tools before a new turn can use the old project.
    if (liveServer) for (const chat of all) if (liveServer.getLoadedAgent(accountId, chat.id)) {
      void liveServer.disposeSession(accountId, chat.id, 'idle').catch(error =>
        daemon.logger.warn('[sessions] Could not release a moved chat', {sessionId: chat.id, error}));
    }
    if (projectId) projects.touchLastActive(accountId, projectId, new Date());
    for (const chat of all) void daemon.bus.emit('session:updated', {accountId, sessionId: chat.id, session: store.get(accountId, chat.id)});
    // A chat whose folder changed lets go of what it kept in the old one's repository (vendor/aux-daemon/namespaces/code.mjs).
    for (const move of moves) void daemon.bus.emit('session:moved', {accountId, ...move});
    return store.get(accountId, sessionId);
  }

  /** A chat and the chats below it (sub-agents, side chats, routine runs) stopped for its delete, each run aborted and waited
   * for, its session disposed, its own tabs closed. Each is marked first, so nothing wakes one again (a sub-agent's or
   * routine's notice of its end), and the stopping goes on from the top until none of them runs or loads (one a chat below
   * started meanwhile included). Returns the release of the marks. */
  const stopLineage = async (accountId: number, session: ReturnType<typeof loaded>) => {
    const releases: (() => void)[] = [], stopped = new Set<string>(), release = () => { for (const each of releases) each(); };
    try {
      for (;;) {
        const lineage = store.lineage(accountId, session.id).reverse();
        const s = await settledServer();
        if (s) releases.push(s.holdForDelete(accountId, lineage));
        const busy = lineage.filter(id => !stopped.has(id) || s?.isRunning(accountId, id) || s?.isLoading(accountId, id));
        if (!busy.length) return release;
        for (const id of busy) {
          const chat = id === session.id ? session : store.get(accountId, id);
          if (chat) await releaseComputerUse(accountId, chat);
          stopped.add(id);
        }
      }
    } catch (error) {
      release();
      throw error;
    }
  };
  /** A chat deleted, with the chats below it: their records, their folders in Aux's home and their background logs. */
  const deleteSession = async (accountId: number, sessionId: string, {deleteFolder = false}: {deleteFolder?: boolean} = {}) => {
    const session = loaded(accountId, sessionId), control = path.join(paths.accountRoot(accountId), 'sessions');
    const release = await stopLineage(accountId, session);
    try {
      if (deleteFolder) {
        await (await codeModule()).stopDevServers(accountId, session.id);
        await (await folders()).trash(session as never);
      }
      const removed = new Set(store.remove(accountId, sessionId));
      try {
        (await folders()).removeIfEmpty(session as never);
      } catch (error) {
        daemon.logger.warn('[chat-folders] an empty chat folder was not removed', {error});
      }
      // Their folders go with them: the control folder (the transcript, attachments) and the task folder.
      for (const name of await readdir(control).catch(() => [] as string[])) if (/^\d{4}-\d\d-\d\d_/.test(name) && removed.has(name.slice(11))) daemon.boundary.sync(() => rmSync(path.join(control, name), {recursive: true, force: true}));
      // Their background processes' full logs live beside the chats, in the account's `background` (tools/processes.ts).
      const {removeBackgroundLogs} = await import('../tools/processes.ts');
      const checkpoints = path.join(paths.accountRoot(accountId), 'workflow-checkpoints');
      for (const id of removed) {
        daemon.boundary.sync(() => rmSync(taskDir({id}, accountId), {recursive: true, force: true}));
        removeBackgroundLogs(path.join(paths.accountTaskRoot(accountId), 'background'), id, work => { try { return daemon.boundary.sync(work); } catch { return undefined; } });
        if (!live() && /^[A-Za-z0-9_-]{1,128}$/.test(id))
          daemon.boundary.sync(() => rmSync(path.join(checkpoints, id), {recursive: true, force: true}));
      }
      if (!live() && removed.size && (existsSync(path.join(daemon.config.controlHome, 'agent-shared', 'provider-cli-sessions.json')) || existsSync(daemon.config.agentCliRunRoot)))
        void import('./models.ts').then(m => m.providerCli(daemon)).then(cli => cli.forgetChats([...removed]))
          .catch(error => daemon.logger.warn('[provider-cli] a deleted chat\'s CLI sessions were not removed', {error}));
    } finally {
      release();
    }
    // Nothing comes back (procedure-runs.json, "sessions: one chat's life", delete).
    return null;
  };
  deleters.set(daemon, (accountId, sessionId) => deleteSession(accountId, sessionId));
  const removeLeftChats = async (accountId: number) => {
    const marker = path.join(paths.accountRoot(accountId), LEFT_CHATS_MARKER);
    if (existsSync(marker)) return;
    const {chatSyncHolds, syncFolderOf} = await import('../sync/chats.ts'), sync = chatSyncHolds(syncFolderOf(paths.accountRoot(accountId)));
    if (sync.restoring) return;
    const left = (bindings.stateDb(accountId).$client.prepare('SELECT id FROM sessions WHERE parent_id IS NOT NULL AND parent_id NOT IN (SELECT id FROM sessions)').all() as {id: string}[])
      .filter(({id}) => !store.lineage(accountId, id).some(chatId => sync.known.has(chatId)));
    for (const {id} of left) await deleteSession(accountId, id);
    daemon.boundary.sync(() => writeFileSync(marker, 'complete\n', {mode: 0o600}));
    if (left.length) daemon.logger.info('[Sessions] chats left by an earlier delete removed', {accountId, count: left.length});
  };
  // Only an account whose state file is there: opening one that isn't creates it.
  for (const accountId of daemon.data.accounts.allAccountIds()) if (existsSync(paths.stateDb(accountId)))
    void removeLeftChats(accountId).catch(error => daemon.logger.warn('[Sessions] chats left by an earlier delete were not removed', {accountId, error}));

  const record = createSessionsNamespace({accountProcedure: core.accountProcedure, sessions: {
    SessionStore: store, GlobalAgentSessionServer: agentServer, ProjectStore: createProjectStore(bindings), settings: bindings.settings, logger: daemon.logger,
    sessionByIdProcedure, localSessionByIdProcedure: sessionByIdProcedure,
    getSessionTaskDir: taskDir, getAccountRoot: paths.accountTaskRoot, permissionForMode: permissions.permissionForMode, mergePermissionConfig,
    isCliSession, createSession, ...sharing,
    // A compared chat, made and not yet run, onto a branch in its own worktree (the code namespace's New branch), and that
    // taken back when its start fails.
    newBranch: async (accountId: number, sessionId: string, input: {name: string; keepReady?: string}) => (await codeModule()).newBranch(accountId, sessionId, input),
    // A New-worktree start takes the repository's ready worktree (code-worktrees.mjs), letting it go when the chat isn't made.
    claimWorktree: worktreeBindings.claimWorktree, releaseWorktree: worktreeBindings.releaseWorktree,
    prepareGitHubTask: async (accountId: number, sessionId: string, url: string) => (await codeModule()).prepareGitHubTask(accountId, sessionId, url),
    projectsForGitHubTask: async (url: string, projects: readonly {id: string; workspacePath: string}[], accountId?: number) => (await codeModule()).projectsForGitHubTask(url, projects, accountId),
    discardBranch: async (accountId: number, sessionId: string) => (await codeModule()).discardBranch(accountId, sessionId),
    // SSH Projects: a compare in a Project on a host plans or branches by the host's git.
    projectHasGit: async (accountId: number, project: {id: string; workspacePath: string}) => (await codeModule()).projectHasGit(accountId, project),
    // A channel task's delivery reads the CLI's binding when the chat has none; none found is the delivery's own refusal.
    resolveCliBrowserBinding: async (accountId: number, profileId?: string) => (await loadBinding()).resolveCliBrowserBinding(accountId, profileId).catch(() => undefined),
    deliverChannelInput: async (accountId: number, _input: unknown, _harness: string, {browserBinding}: {browserBinding?: unknown}) => {
      if (!browserBinding) {
        const {BROWSER_BINDING_REQUIRED_MESSAGE} = await import('../browser/bridge.ts');
        throw new Error(`${BROWSER_BINDING_REQUIRED_MESSAGE} This applies to account u${accountId}.`);
      }
      // Channel tasks come from the hosted channel-chat service, which Aux does not run (deliberate-differences.md P18).
      throw notAvailable('A channel task from the hosted channel service');
    },
    // Research (agent-engine.md "Research", Aux's own research-v1): the chat's own browser search and the person's provider.
    researchCapability: async (accountId: number, _account: unknown, input: Parameters<typeof import('../engine/research.ts').researchCapability>[2]) =>
      (await import('../engine/research.ts')).researchCapability(researchHost, accountId, isRetiredModelChoice(input.model)
        ? {...input, model: bindings.settings(accountId).get('defaultModel') as NonNullable<typeof input.model>} : input),
    runResearchSession: async (agent: import('../engine/session.ts').ChatSession, message: never, research: {query?: unknown}) => {
      const {runResearch, researchCheck, researchQuery, researchCapability, RESEARCH_TEXT} = await import('../engine/research.ts');
      const chat = runs.get(agent);
      if (!chat) throw new Error(RESEARCH_TEXT.unavailable);
      const query = researchQuery(research), check = researchCheck(researchHost, chat.accountId, chat.sessionId);
      const now = () => store.get(chat.accountId, chat.sessionId) as {browserBinding?: never; model?: never} | undefined;
      return runResearch(agent, message, query, {check, capability: () => researchCapability(researchHost, chat.accountId, {browserBinding: now()?.browserBinding, model: now()?.model})});
    },
    // A chat that is not a channel's is refused before these are reached; a channel's chat needs the channel runtime.
    publicationState: () => { throw notAvailable('A channel task from the hosted channel service'); },
    channelTaskPreview: () => { throw notAvailable('A channel task from the hosted channel service'); },
    captureInitialPrompt(accountId: number, account: Record<string, unknown> | undefined, message: unknown) {
      const now = daemon.data.accounts.getAccount(accountId) as unknown as Record<string, unknown> | undefined;
      if (!account || !now || ['createdAt', 'incarnationId', 'mode', 'provider', 'userId', 'authStatus'].some(key => now[key] !== account[key])) throw new Error(INITIAL_PROMPT_ACCOUNT_CHANGED);
      return structuredClone(Array.isArray(message) ? message : [message]);
    },
    resolveSuspension: suspension('resolve'), rejectSuspension: suspension('reject'),
    moveSessionToProject,
    archiveSession: async (accountId: number, sessionId: string) => {
      const session = loaded(accountId, sessionId);
      await releaseComputerUse(accountId, session);
      await (store.archive as unknown as (accountId: number, sessionId: string) => unknown)(accountId, sessionId);
      // Its own folder goes when it holds nothing (made again where it was if the chat comes back and works).
      try {
        (await folders()).removeIfEmpty(session as never);
      } catch (error) {
        daemon.logger.warn('[chat-folders] an empty chat folder was not removed', {error});
      }
      return store.get(accountId, sessionId) ?? null;
    },
    deleteSession,
    listSessionFiles, resolveSessionFile, textContent, prepareFileAttachment: (folder: string, attachment: {name: string; data?: string}) => prepareFileAttachment(folder, attachment, write => daemon.boundary.awaited(write), [daemon.config.controlHome, daemon.config.taskHome]),
    buildSessionFileResponse: sessionFileResponder({capture: (file, args, options) => capture(daemon, file, args, options), scratch: path.join(daemon.config.controlHome, 'cache', 'file-previews'),
      admit: work => daemon.boundary.awaited(work)}),
    submitSessionFeedback: async (accountId: number, session: {id: string}, comment?: string) => (await loadFeedback())(accountId, session.id, comment),
    startCloudSessionDiscovery: (accountId: number) => void import('./sync.ts').then(({chatSync}) => chatSync(daemon, bindings)).then(sync => sync.startDiscovery(accountId))
      .catch(() => daemon.logger.info('[Aux cloud] Session discovery deferred; local history preserved', {accountId})), registerDeviceTaskPreviews: () => {},
    hasPendingCoderWork: (accountId: number, _chatId: string, toolState: {subagent?: {subagents?: Record<string, unknown>}} | null | undefined) =>
      Object.keys(toolState?.subagent?.subagents ?? {}).some(childId => ['running', 'suspended'].includes((store.get(accountId, childId) as {status?: string} | undefined)?.status ?? '')),
    cloudBackupAttachment: async (accountId: number, session: AttachedChat, attachment: {id?: unknown; name: string; mimeType?: unknown; path?: unknown}) =>
      (await cloudChats()).backupAttachment(accountId, session, attachment),
    cloudForgetAttachment: async (accountId: number, session: AttachedChat, file: string) => (await cloudChats()).forgetAttachment(accountId, session, file),
    createSessionInputSchema: bindings.schema('createSessionInputSchema'), queuedUserMessageSchema: bindings.schema('queuedUserMessageSchema'),
    fileQuerySchema: bindings.schema('sessionFileQuerySchema'), fileMetadataSchema: bindings.schema('sessionFileMetadataSchema'), fileAttachmentSchema: bindings.schema('fileAttachmentSchema'),
    browserBindingSchema: bindings.schema('browserBindingSchema'), channelDeliverySchema: bindings.schema('channelDeliverySchema'), statusSchema: bindings.schema('sessionStatusSchema'),
    runtimeConfigPatchSchema: bindings.schema('sessionRuntimeConfigPatchSchema'), permissionModeSchema: bindings.schema('sessionPermissionModeSchema'),
    // Optional by its own name: a recorded JSON Schema cannot say so at its top level.
    optionalPermissionConfigSchema: bindings.schema('optionalPermissionConfigSchema').optional(), modelSelectionSchema: bindings.schema('modelSelectionSchema'),
    listOptionsSchema: bindings.schema('sessionListOptionsSchema'), previewItemsOptionsSchema: bindings.schema('sessionPreviewItemsOptionsSchema'),
    reportFeedbackInputSchema: bindings.schema('reportFeedbackInputSchema'),
    enrichPreviewItems: (accountId: number, items: readonly (LifecycleSessionLike & Record<string, unknown>)[]) => threadLifecycle.enrichPreviewItems(accountId, items),
    enrichSession: (accountId: number, session: (LifecycleSessionLike & Record<string, unknown>) | undefined) => threadLifecycle.enrichSession(accountId, session),
  }}) as ProcedureRecord & {files: ProcedureRecord};

  record.tabs = createSessionTabsNamespace({accountProcedure: core.accountProcedure, tabs: {
    ...sessionTabs,
    // Drop the session_tabs record (and active_tab_target_id) synchronously first so LiveView and subsequent turns
    // immediately see the tab as gone, then close/prune the REPL's browser handle without blocking SQLite state.
    GlobalAgentSessionServer: {getLoadedAgent: (accountId: number, sessionId: string) => {
      const repl = openChatRepl(daemon, accountId, sessionId);
      return repl && {browser: {removeTab: (sessionTabId: string) => {
        const tab = sessionTabs.get(accountId, sessionTabId);
        sessionTabs.remove(accountId, sessionTabId);
        if (tab) {
          void repl.closeTab(tab.targetId).catch(error => daemon.logger.warn('[Sessions] The tab could not be closed', {error}));
        }
      }}};
    }},
  }}) as ProcedureRecord;
  // A delete may take the folder Aux made for the chat too (`deleteFolder`); without it the folder stays.
  record.delete = sessionByIdProcedure.input(z.object({deleteFolder: z.boolean().optional()})).mutation(({ctx, input}) =>
    deleteSession(ctx.accountId, ctx.session.id, {deleteFolder: input.deleteFolder === true})) as never;
  record.chatFolder = sessionByIdProcedure.query(async ({ctx}) => {
    const own = (await folders()).of(ctx.session as never), home = daemon.config.userHome;
    return own && {...own, shown: own.path.startsWith(`${home}${path.sep}`) ? `~${own.path.slice(home.length)}` : own.path};
  }) as never;
  /** Structured context usage breakdown for the Context Breakdown panel (categories, top items, window provenance, cache & rate-limit telemetry). */
  record.contextUsage = sessionByIdProcedure.query(async ({ctx}) => {
    const [{computeContextUsage}, {getRateLimits}, {resolveCompactionThreshold}] = await Promise.all([
      import('../engine/context-usage.ts'),
      import('../models/rate-limits.ts'),
      import('../engine/permissions.ts'),
    ]);
    const session = ctx.session as ChatRow & {
      systemPrompt?: string;
      model?: {provider?: string; modelId?: string};
      contextWindow?: {usedTokens?: number; totalTokens?: number; provider?: string; modelId?: string; estimated?: boolean};
      latestCompactionMessageOffset?: number;
    };
    const s = await settledServer();
    const loadedAgent = await s?.getLoadedAgent(ctx.accountId, session.id)?.catch(() => undefined);
    const provider = loadedAgent?.model?.provider ?? session.model?.provider ?? '';
    const modelId = loadedAgent?.model?.id ?? session.model?.modelId ?? '';
    const routeKey = loadedAgent?.model ? `${loadedAgent.model.provider}:${loadedAgent.model.baseUrl ?? ''}:${loadedAgent.model.id}` : undefined;
    const contextWindow = loadedAgent?.model?.contextWindow ?? session.contextWindow?.totalTokens ?? 0;
    const windowSource = loadedAgent?.model
      ? ((loadedAgent.model as {provider?: string; baseUrl?: string}).baseUrl?.includes('127.0.0.1') || (loadedAgent.model as {baseUrl?: string}).baseUrl?.includes('localhost')
        ? 'local' as const
        : contextWindow > 0 ? 'catalog' as const : 'fallback' as const)
      : (contextWindow > 0 ? 'pinned' as const : 'fallback' as const);
    let messages: Record<string, unknown>[];
    if (loadedAgent) {
      messages = loadedAgent.messages as unknown as Record<string, unknown>[];
    } else {
      const rows = (session.latestCompactionMessageOffset ?? 0) > 0 && typeof store.listContextMessageRows === 'function'
        ? await store.listContextMessageRows(ctx.accountId, session.id)
        : await store.listAllMessageRows(ctx.accountId, session.id);
      messages = rows.map((r: {msg: unknown}) => r.msg as Record<string, unknown>);
    }
    const storedCompaction = (bindings.settings(ctx.accountId).get('compaction') ?? {}) as {enabled?: boolean; thresholdPercent?: number; modelThresholdTokens?: Record<string, number>};
    const autoCompactThreshold = storedCompaction.enabled === false || contextWindow <= 0
      ? null
      : resolveCompactionThreshold(storedCompaction, {id: modelId, provider, contextWindow});
    const cacheInfo = loadedAgent?.cacheTelemetry();
    const cache = cacheInfo ? {
      lastCacheRead: cacheInfo.lastCacheRead,
      lastCacheWrite: cacheInfo.lastCacheWrite,
      ttlMs: cacheInfo.ttlMs,
      expiresAt: cacheInfo.expiresAt,
      routeBehavior: cacheInfo.routeBehavior,
      warmEligible: cacheInfo.warmEligible,
      preExpiryCompactDue: cacheInfo.preExpiryCompactDue,
    } : undefined;
    const lastTools = loadedAgent?.lastDeclarations?.();
    const stored = session.contextWindow;
    const sameModel = (!stored?.provider || stored.provider === provider) && (!stored?.modelId || stored.modelId === modelId);
    const {normalizeMessageControls} = await import('../engine/compaction.ts');
    const messageControls = normalizeMessageControls((session as {toolState?: {messageControls?: unknown} | null}).toolState?.messageControls);
    return computeContextUsage({
      sessionId: session.id,
      provider,
      modelId,
      contextWindow,
      windowSource,
      reportedUsedTokens: sameModel && !stored?.estimated ? stored?.usedTokens : undefined,
      autoCompactThreshold,
      systemPrompt: session.systemPrompt,
      schemaSource: lastTools ? 'last-request' : loadedAgent ? 'active' : 'transcript',
      tools: lastTools ?? loadedAgent?.declaredTools?.() ?? loadedAgent?.tools?.map(t => ({name: t.name, description: t.description, parameters: t.parameters})),
      messages,
      cache,
      rateLimits: provider ? getRateLimits(provider, routeKey) : undefined,
      messageControls,
    });
  }) as never;
  // `create`: Aux's own, with `coder` (the module's binds a profile-only CLI chat to its window too, kept here).
  record.create = core.accountProcedure.input(createInput(bindings.schema('createSessionInputSchema'))).mutation(async ({ctx, input}) => {
    const {accountId: _accountId, worktree, ...fields} = input as Record<string, unknown> & {accountId: number; activeTabTargetId?: string; harnessId?: string; runtimeConfig?: {workingDirs?: string[]}; worktree?: boolean; projectId?: string};
    if (ctx.chatSpace) {
      const {profileId, spaceId} = ctx.chatSpace;
      fields.browserBinding = {browserMode: fields.incognito ? 'incognito' : 'default', ...fields.browserBinding as object, profileId, spaceId};
    }
    if (worktree) {
      // New worktree: the chat is made with the repository's ready worktree's id when there is one, then moved onto its branch.
      const spare = await claimWorktreeFor(worktreeBindings, ctx.accountId, fields);
      let made: ChatRow;
      try {
        made = await createSession(ctx.accountId, {...fields, worktree, ...spare ? {id: spare} : {}}) as unknown as ChatRow;
      } catch (error) {
        if (spare) worktreeBindings.releaseWorktree(spare);
        throw error;
      }
      await startInWorktree(worktreeBindings, ctx.accountId, made, {projectId: fields.projectId});
      return store.get(ctx.accountId, made.id) ?? made;
    }
    const named = fields.browserBinding as {profileId: string; windowId?: number} | undefined;
    const bound = isCliSession(fields as Parameters<typeof isCliSession>[0]) && named?.windowId === undefined
      ? await (await loadBinding()).resolveCliBrowserBinding(ctx.accountId, named?.profileId) : named;
    const anchor = bound && 'anchorTargetId' in bound ? bound.anchorTargetId as string | undefined : undefined;
    return await createSession(ctx.accountId, {...fields, ...bound ? {browserBinding: bound} : {}, ...anchor && fields.activeTabTargetId === undefined ? {activeTabTargetId: anchor} : {},
      ...fields.harnessId === 'coder' ? {cwd: fields.runtimeConfig!.workingDirs![0]!} : {}}) as unknown as ChatRow;
  }) as never;
  // A page of the transcript: older with `cursor`, appended since a page's last row with `after`; `withoutToolOutput` leaves
  // finished turns' tool output for `toolOutput` to read when a folded turn opens (stores/sessions.mjs).
  const generation = z.string().min(1).max(128), rowId = z.string().regex(/^(0|[1-9]\d*)$/);
  record.transcriptPage = sessionByIdProcedure.input(z.object({cursor: z.object({before: z.number().int().nonnegative(), generation}).optional(),
    after: z.object({id: rowId, generation}).optional(), withoutToolOutput: z.boolean().optional()}))
    .query(({ctx, input}) => store.transcriptPage(ctx.accountId, ctx.session.id, input.cursor, input)) as never;
  record.toolOutput = sessionByIdProcedure.input(z.object({ids: z.array(rowId), generation}))
    .query(({ctx, input}) => store.toolOutput(ctx.accountId, ctx.session.id, input)) as never;
  record.uploadQuestionEvidence = sessionByIdProcedure.input(questionEvidenceUpload).mutation(async ({ctx, input}) => {
    const requirePendingQuestion = () => {
      const current = store.get(ctx.accountId, ctx.session.id) as {suspension?: Parameters<typeof pendingQuestion>[0]; toolState?: unknown} | undefined;
      if (!pendingQuestion(current?.suspension, input) && !providerQuestionIsPending(current?.toolState, input)) {
        throw new TRPCError({code: 'NOT_FOUND', message: 'This question is no longer waiting for an answer.'});
      }
    };
    requirePendingQuestion();
    const result = await writeQuestionEvidence(taskDir(ctx.session, ctx.accountId), input, input.attachment, work => daemon.boundary.awaited(work));
    requirePendingQuestion();
    return result;
  }) as never;
  record.references = core.accountProcedure.input(z.object({sessionId: z.string().min(1).optional(), profileId: z.string().min(1).optional()})).query(({ctx, input}) =>
    chatReferencesOf(daemon, bindings).list(ctx.accountId, input.sessionId ? loaded(ctx.accountId, input.sessionId) as never
      : {id: '', ...input.profileId ? {browserBinding: {profileId: input.profileId, browserMode: 'default'}} : {}}, ctx.chatSpace)) as never;
  record.goal = sessionByIdProcedure.input(z.object({action: z.enum(['set', 'pause', 'resume', 'clear']), objective: z.string().max(65_536).optional(), message: z.custom<unknown>().optional()})).mutation(async ({ctx, input}) => {
    const [{GoalError}, server] = await Promise.all([import('../engine/goal.ts'), ensureServer()]);
    try {
      return await server.goal(ctx.accountId, ctx.session.id, input.action === 'set' ? {action: 'set', objective: input.objective ?? ''} : {action: input.action}, input.message as never);
    } catch (error) {
      if (error instanceof GoalError) throw new TRPCError({code: 'BAD_REQUEST', message: error.message});
      throw error;
    }
  }) as never;
  // An ACP agent's saved session, continued as Continue in Aux continues any (native-sessions.ts): the same chat id, its
  // whole transcript after a "Continued from" row, in its folder's Project, resumed natively from its next turn.
  record.importNative = core.accountProcedure.input(z.object({providerId: z.string().min(1).max(128), modelId: z.string().min(1).max(512),
    nativeSessionId: z.string().min(1).max(256), cwd: z.string().min(1).max(4096), cursor: z.string().max(2048).optional()}))
    .mutation(async ({ctx, input}) => {
      if (!isFolder(input.cwd)) throw new TRPCError({code: 'BAD_REQUEST', message: 'Choose an existing working folder on this Mac.'});
      const {nativeSessionsService} = await import('./native-sessions.ts');
      return (await nativeSessionsService(daemon, bindings)).continueFromAgent(ctx.accountId, input, ctx.chatSpace);
    }) as never;

  const wakeOnEnum = z.enum(SNOOZE_WAKE_TRIGGERS);
  record.lifecycle = core.accountProcedure
    .input(z.object({sessionId: z.string().min(1).optional()}))
    .query(({ctx, input}) => threadLifecycle.snapshot(ctx.accountId, input.sessionId, ctx.chatSpace?.ids())) as never;
  record.needsYou = core.accountProcedure
    .input(z.object({excludeSessionId: z.string().min(1).optional()}))
    .query(({ctx, input}) => threadLifecycle.needsYou(ctx.accountId, input.excludeSessionId, ctx.chatSpace?.ids())) as never;
  record.settle = sessionByIdProcedure
    .input(z.object({settled: z.boolean()}))
    .mutation(({ctx, input}) => threadLifecycle.settle(ctx.accountId, ctx.session.id, input.settled)) as never;
  record.snooze = sessionByIdProcedure
    .input(z.object({until: z.string().datetime().nullable(), wakeOn: z.array(wakeOnEnum).max(4).optional()}))
    .mutation(({ctx, input}) => threadLifecycle.snooze(ctx.accountId, ctx.session.id, input.until, input.wakeOn)) as never;
  // The Library as an inbox (2.5): settling several chats (drag across rows, Undo) and the Mac menu bar item's list.
  Object.assign(record, inboxProcedures(core, daemon, bindings, threadLifecycle.settleMany));
  record.dismissNeedsYou = sessionByIdProcedure
    .mutation(({ctx}) => threadLifecycle.dismissNeedsYou(ctx.accountId, ctx.session.id)) as never;
  record.setGroup = sessionByIdProcedure
    .input(z.object({
      groupId: z.string().min(1).max(128).nullable(),
      groupName: z.string().max(120).nullable().optional(),
      targetSessionId: z.string().min(1).max(128).optional(),
    }))
    .mutation(({ctx, input}) => {
      if (input.targetSessionId) loaded(ctx.accountId, input.targetSessionId);
      return threadLifecycle.setGroup(ctx.accountId, ctx.session.id, input);
    }) as never;

  let verifyOnStopModule: Promise<typeof import('../engine/verify-on-stop.ts') & {verifyStore: ReturnType<typeof import('../engine/verify-on-stop.ts').createVerifyOnStopStore>}> | undefined;
  const loadVerifyOnStop = () => (verifyOnStopModule ??= import('../engine/verify-on-stop.ts').then(mod => ({
    ...mod,
    verifyStore: mod.createVerifyOnStopStore(daemon.data.paths.accountRoot),
  })));
  const verifyConfigInput = z.object({
    enabled: z.boolean(),
    commands: z.array(z.string().min(1).max(1024)).max(12).optional(),
    autoDetect: z.boolean().optional(),
    timeoutMs: z.number().int().min(5_000).max(900_000).optional(),
    runOnReadOnly: z.boolean().optional(),
  });
  const resolveVerifyCwd = (accountId: number, sessionId: string | undefined, projectId: string | undefined, explicitCwd?: string) => {
    const chat = sessionId ? store.get(accountId, sessionId) : undefined;
    const resolvedProjectId = projectId ?? (typeof chat?.projectId === 'string' ? chat.projectId : undefined);
    let cwd = explicitCwd ?? (typeof chat?.cwd === 'string' ? chat.cwd : undefined);
    if (!cwd && resolvedProjectId) {
      const project = createProjectStore({stateDb: bindings.stateDb, stores: {projects: bindings.stores.projects}}).get(accountId, resolvedProjectId) as {workspacePath?: string | null} | undefined;
      cwd = project?.workspacePath ?? undefined;
    }
    return {projectId: resolvedProjectId, cwd};
  };
  // ── SSH Projects: begin ── The checks a folder on an SSH host names are read there.
  const hostChecks = async <Reply extends {detectedCommands: string[]}>(accountId: number, projectId: string | undefined, cwd: string | undefined, reply: Reply): Promise<Reply> => {
    if (!projectId || !isHostIdentity(cwd)) return reply;
    const {sshRuntime} = await import('../ssh/index.ts'), {hostVerifyPlace} = await import('../ssh/host-place.ts'), {commandsFromMarkers} = await loadVerifyOnStop();
    const project = createProjectStore({stateDb: bindings.stateDb, stores: {projects: bindings.stores.projects}}).get(accountId, projectId) as {id: string; workspacePath?: string | null} | undefined;
    const onHost = sshRuntime(daemon).workspaceFor(accountId, project);
    // A host that can't be reached names no checks now; the saved ones stay as they are.
    const detectedCommands = onHost ? await hostVerifyPlace(onHost, hostFolderOf(onHost, cwd)).markers().then(commandsFromMarkers, () => []) : [];
    return {...reply, detectedCommands};
  };
  // ── SSH Projects: end ──
  record.getVerifyOnStop = core.accountProcedure.input(z.object({
    sessionId: z.string().min(1).optional(),
    projectId: z.string().min(1).optional(),
    cwd: z.string().min(1).optional(),
  })).query(async ({ctx, input}) => {
    const {verifyStore, formatVerifyOnStopReply} = await loadVerifyOnStop();
    const {projectId, cwd} = resolveVerifyCwd(ctx.accountId, input.sessionId, input.projectId, input.cwd);
    return hostChecks(ctx.accountId, projectId, cwd, formatVerifyOnStopReply(verifyStore.getConfig(ctx.accountId, {sessionId: input.sessionId, projectId, cwd})));
  }) as never;
  record.setVerifyOnStop = core.accountProcedure.input(z.object({
    sessionId: z.string().min(1).optional(),
    projectId: z.string().min(1).optional(),
    config: verifyConfigInput.nullable().optional(),
    enabled: z.boolean().optional(),
    commands: z.array(z.string().min(1).max(1024)).max(12).optional(),
    autoDetect: z.boolean().optional(),
    timeoutMs: z.number().int().min(5_000).max(900_000).optional(),
    runOnReadOnly: z.boolean().optional(),
  })).mutation(async ({ctx, input}) => {
    if (!input.sessionId && !input.projectId) {
      throw new TRPCError({code: 'BAD_REQUEST', message: 'Provide either sessionId or projectId.'});
    }
    const {verifyStore, formatVerifyOnStopReply, normalizeVerifyOnStopInput} = await loadVerifyOnStop();
    const normalized = normalizeVerifyOnStopInput(input);
    if (!normalized.ok) {
      throw new TRPCError({code: 'BAD_REQUEST', message: normalized.message});
    }
    daemon.boundary.assertOwner();
    const saved = daemon.boundary.sync(() => verifyStore.setConfig(ctx.accountId, {sessionId: input.sessionId, projectId: input.projectId}, normalized.config));
    const {projectId, cwd} = resolveVerifyCwd(ctx.accountId, input.sessionId, input.projectId);
    return hostChecks(ctx.accountId, projectId, cwd, {
      saved,
      ...formatVerifyOnStopReply(verifyStore.getConfig(ctx.accountId, {
        sessionId: input.sessionId,
        projectId,
        cwd,
      })),
    });
  }) as never;

  const moaModelSchema = z.object({provider: z.string().min(1).max(128), modelId: z.string().min(1).max(256), displayName: z.string().max(256).optional()});
  record.runMoa = sessionByIdProcedure.input(z.object({
    prompt: z.string().min(1).max(65_536),
    models: z.array(moaModelSchema).max(8).optional(),
    synthesizer: moaModelSchema.optional(),
  })).mutation(async ({ctx, input}) => {
    daemon.boundary.assertOwner();
    const moaKey = moaKeyOf(ctx.accountId, ctx.session.id);
    if (agentServer.isRunning(ctx.accountId, ctx.session.id)) {
      throw new TRPCError({code: 'CONFLICT', message: 'Wait for the current turn or synthesis to finish before starting /moa.'});
    }
    const controller = new AbortController();
    activeMoaRuns.set(moaKey, controller);
    try {
      const {parseMoaArgs, runMoa} = await import('../engine/moa.ts');
      const {prompt, explicitModels} = parseMoaArgs(input.prompt);
      const effectivePrompt = prompt || input.prompt.trim();
      const managers = await (await import('./models.ts')).modelManagers(daemon, bindings);
      const manager = managers(ctx.accountId);
      let selections: MoaModelSelection[] = (input.models?.length ? input.models : explicitModels).map(m => ({
        provider: m.provider,
        modelId: m.modelId,
        ...(m.displayName !== undefined ? {displayName: m.displayName} : {}),
      }));
      if (selections.length === 0) {
        const chatModel = ctx.session.model as {provider?: string; modelId?: string} | undefined;
        // Each provider's own choices, best first (its default model, then its next), never its list's order, which can lead
        // with a retired model or, on a CLI, an agent.
        const available = await manager.listPreferred(3);
        const picked: MoaModelSelection[] = [];
        const seen = new Set<string>();
        const addChoice = (provider: string, modelId: string, displayName?: string) => {
          const key = `${provider}/${modelId}`;
          if (seen.has(key) || picked.length >= 3) return;
          seen.add(key);
          picked.push({provider, modelId, ...(displayName ? {displayName} : {})});
        };
        if (chatModel?.provider && chatModel?.modelId) {
          addChoice(chatModel.provider, chatModel.modelId);
        }
        // Prefer distinct providers/models for diverse synthesis perspectives.
        const seenProviders = new Set(picked.map(item => item.provider));
        for (const candidate of available) {
          if (!seenProviders.has(candidate.provider)) {
            addChoice(candidate.provider, candidate.id, candidate.name);
            seenProviders.add(candidate.provider);
          }
        }
        for (const candidate of available) {
          addChoice(candidate.provider, candidate.id, candidate.name);
        }
        selections = picked;
      }
      const chatModel = ctx.session.model as {provider?: string; modelId?: string} | undefined;
      // Every member by its name, as the model picker shows it: the chat's own model and one named in the prompt carry none.
      const named = await manager.listAvailable();
      const nameOf = (provider: string, modelId: string) => named.find(model => model.provider === provider && model.id === modelId)?.name;
      const synthesizer: MoaModelSelection | undefined = input.synthesizer
        ? {provider: input.synthesizer.provider, modelId: input.synthesizer.modelId, ...(input.synthesizer.displayName !== undefined ? {displayName: input.synthesizer.displayName} : {})}
        : chatModel?.provider && chatModel?.modelId
          ? {provider: chatModel.provider, modelId: chatModel.modelId}
          : undefined;

      const userTimestamp = Date.now();
      const result = await runMoa({
        prompt: effectivePrompt,
        models: selections,
        synthesizer,
        modelManager: manager as never,
        signal: controller.signal,
        nameOf,
        cacheScope: `${ctx.accountId}:${ctx.session.id}`,
      });
      const assistantTimestamp = Math.max(userTimestamp + 1, Date.now());
      store.appendMessage(ctx.accountId, ctx.session.id, {
        role: 'user',
        content: [{type: 'text', text: `/moa ${effectivePrompt}`}],
        timestamp: userTimestamp,
      });
      store.appendMessage(ctx.accountId, ctx.session.id, {
        role: 'assistant',
        content: [{type: 'text', text: result.answer}],
        timestamp: assistantTimestamp,
        completedAt: assistantTimestamp,
        stopReason: 'stop',
        provider: result.attribution.synthesizer.provider,
        model: result.attribution.synthesizer.modelId,
        ...(result.usage ? {usage: result.usage} : {}),
        auxMoa: result.attribution,
      });
      // Reload any loaded ChatSession so subsequent turns see the /moa messages, and notify open WS clients to resync.
      await live()?.reloadLoadedAgentSession(ctx.accountId, ctx.session.id);
      const updatedSession = store.get(ctx.accountId, ctx.session.id);
      void daemon.bus.emit('session:updated', {accountId: ctx.accountId, sessionId: ctx.session.id, session: updatedSession});
      void daemon.bus.emit('session:transcript-changed', {accountId: ctx.accountId, sessionId: ctx.session.id});
      void daemon.bus.emit('milestone:custom', {
        accountId: ctx.accountId,
        sessionId: ctx.session.id,
        kind: 'moa.completed',
        summary: `Synthesized response from ${result.attribution.models.filter(m => m.status === 'ok').length}/${result.attribution.models.length} models`,
        data: {
          synthesizer: result.attribution.synthesizer,
          durationMs: result.attribution.durationMs,
          modelCount: result.attribution.models.length,
        },
      });
      return {
        answer: result.answer,
        attribution: result.attribution,
        ...(result.usage ? {usage: result.usage} : {}),
      };
    } finally {
      if (activeMoaRuns.get(moaKey) === controller) activeMoaRuns.delete(moaKey);
    }
  }) as never;

  const fallbackSelectionSchema = z.object({provider: z.string().min(1).max(128), modelId: z.string().min(1).max(256)});
  let fallbackStorePromise: Promise<ReturnType<typeof import('../models/rate-limits.ts').createModelFallbackStore>> | undefined;
  const loadFallbackStore = () => (fallbackStorePromise ??= import('../models/rate-limits.ts').then(mod =>
    mod.createModelFallbackStore(daemon.data.paths.accountRoot, work => daemon.boundary.sync(work))));
  record.getModelFallbacks = core.accountProcedure.query(async ({ctx}) => {
    const storeFs = await loadFallbackStore();
    return storeFs.get(ctx.accountId);
  }) as never;
  record.setModelFallbacks = core.accountProcedure.input(z.object({
    enabled: z.boolean().optional(),
    minSwitchResetMs: z.number().int().min(0).max(900_000).optional(),
    chains: z.record(z.string().min(1).max(256), z.array(fallbackSelectionSchema).max(12)).optional(),
    defaultChain: z.array(fallbackSelectionSchema).max(12).optional(),
  })).mutation(async ({ctx, input}) => {
    daemon.boundary.assertOwner();
    const storeFs = await loadFallbackStore();
    return storeFs.set(ctx.accountId, {
      ...(input.enabled !== undefined ? {enabled: input.enabled} : {}),
      ...(input.minSwitchResetMs !== undefined ? {minSwitchResetMs: input.minSwitchResetMs} : {}),
      ...(input.chains !== undefined ? {chains: input.chains} : {}),
      ...(input.defaultChain !== undefined ? {defaultChain: input.defaultChain} : {}),
    });
  }) as never;

  const userHookEventSchema = z.enum(['PreToolUse', 'PostToolUse', 'SessionStart', 'Stop', 'SubagentStop']);
  const userHookRuleSchema = z.object({
    id: z.string().min(1).max(128),
    event: userHookEventSchema,
    name: z.string().max(128).optional(),
    matcher: z.string().max(512).optional(),
    command: z.string().max(4096).optional(),
    url: z.string().url().max(2048).optional(),
    headers: z.record(z.string().min(1).max(128), z.string().max(4096)).optional(),
    timeoutMs: z.number().int().min(1_000).max(300_000).optional(),
    enabled: z.boolean().optional(),
  });
  const loadUserHooks = () => import('./agent-server.ts').then(mod => mod.userHooksRuntimeOf(daemon));

  record.getHooks = core.accountProcedure.input(z.object({
    sessionId: z.string().min(1).optional(),
    projectId: z.string().min(1).optional(),
    cwd: z.string().min(1).optional(),
  })).query(async ({ctx, input}) => {
    const {cwd} = resolveVerifyCwd(ctx.accountId, input.sessionId, input.projectId, input.cwd);
    const runtime = await loadUserHooks();
    return runtime.getHooks(ctx.accountId, cwd);
  }) as never;

  record.setHooks = core.accountProcedure.input(z.object({
    scope: z.enum(['global', 'project']),
    sessionId: z.string().min(1).optional(),
    projectId: z.string().min(1).optional(),
    cwd: z.string().min(1).optional(),
    hooks: z.array(userHookRuleSchema).max(200),
  })).mutation(async ({ctx, input}) => {
    daemon.boundary.assertOwner();
    const {cwd} = resolveVerifyCwd(ctx.accountId, input.sessionId, input.projectId, input.cwd);
    const runtime = await loadUserHooks();
    try {
      return await runtime.setHooks(ctx.accountId, input.scope, input.hooks as never, cwd);
    } catch (error) {
      throw new TRPCError({code: 'BAD_REQUEST', message: error instanceof Error ? error.message : String(error)});
    }
  }) as never;

  record.setHookWorkspaceTrust = core.accountProcedure.input(z.object({
    workspaceRoot: z.string().min(1).optional(),
    sessionId: z.string().min(1).optional(),
    projectId: z.string().min(1).optional(),
    trusted: z.boolean(),
  })).mutation(async ({ctx, input}) => {
    daemon.boundary.assertOwner();
    const resolved = input.workspaceRoot ?? resolveVerifyCwd(ctx.accountId, input.sessionId, input.projectId).cwd;
    if (!resolved) {
      throw new TRPCError({code: 'BAD_REQUEST', message: 'Provide workspaceRoot, sessionId, or projectId.'});
    }
    const runtime = await loadUserHooks();
    try {
      return runtime.setWorkspaceTrust(ctx.accountId, resolved, input.trusted);
    } catch (error) {
      throw new TRPCError({code: 'BAD_REQUEST', message: error instanceof Error ? error.message : String(error)});
    }
  }) as never;

  record.lastPayload = sessionByIdProcedure.input(z.object({
    maxBytes: z.number().int().min(4_096).max(8 * 1024 * 1024).optional(),
  })).query(async ({ctx, input}) => {
    const snap = live()?.getLastPayload(ctx.accountId, ctx.session.id, input.maxBytes);
    if (snap) return snap;
    return {
      available: false,
      capturedAt: null,
      model: null,
      systemPrompt: typeof (ctx.session as {systemPrompt?: unknown}).systemPrompt === 'string'
        ? String((ctx.session as {systemPrompt?: unknown}).systemPrompt)
        : '',
      previousSystemPrompt: null,
      tools: [],
      messages: [],
      truncated: false,
      totalBytes: 0,
    };
  }) as never;

  record.setMessageControl = sessionByIdProcedure.input(z.object({
    messageKey: z.string().min(1).max(256).optional(),
    timestamp: z.number().int().nonnegative().optional(),
    pinned: z.boolean().optional(),
    excluded: z.boolean().optional(),
  })).mutation(async ({ctx, input}) => {
    daemon.boundary.assertOwner();
    const key = input.messageKey?.trim() || (input.timestamp !== undefined ? `ts:${input.timestamp}` : '');
    if (!key) {
      throw new TRPCError({code: 'BAD_REQUEST', message: 'Provide either messageKey or timestamp.'});
    }
    const {normalizeMessageControls} = await import('../engine/compaction.ts');
    const currentRow = store.get(ctx.accountId, ctx.session.id) as {toolState?: Record<string, unknown> | null} | undefined;
    const prevToolState = (currentRow?.toolState ?? {}) as Record<string, unknown>;
    const controls = normalizeMessageControls(prevToolState.messageControls);
    const pinnedSet = new Set(controls.pinned);
    const excludedSet = new Set(controls.excluded);

    if (input.pinned === true) {
      pinnedSet.add(key);
      excludedSet.delete(key);
    } else if (input.pinned === false) {
      pinnedSet.delete(key);
    }
    if (input.excluded === true) {
      excludedSet.add(key);
      pinnedSet.delete(key);
    } else if (input.excluded === false) {
      excludedSet.delete(key);
    }

    const nextControls = {pinned: [...pinnedSet], excluded: [...excludedSet]};
    const nextToolState = {...prevToolState, messageControls: nextControls};
    store.update(ctx.accountId, ctx.session.id, {toolState: nextToolState});
    live()?.setSessionMessageControls(ctx.accountId, ctx.session.id, nextControls);
    const updated = store.get(ctx.accountId, ctx.session.id);
    void daemon.bus.emit('session:updated', {accountId: ctx.accountId, sessionId: ctx.session.id, session: updated});
    return {
      sessionId: ctx.session.id,
      messageKey: key,
      pinned: pinnedSet.has(key),
      excluded: excludedSet.has(key),
      controls: nextControls,
    };
  }) as never;
  return record;
}
