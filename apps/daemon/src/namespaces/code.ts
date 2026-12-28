import {projectModelPolicyOf, requireProjectProvider} from '../models/project-models.ts';
import {backgroundPolicyOf} from '../lifecycle/background-policy.ts';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {createCodeNamespace, createProjectStore} from '../aux-modules.ts';
import type {Bindings} from '../bindings.ts';
import {FileJsonStoreBackend} from '../data/json-file.ts';
import type {Daemon} from '../daemon.ts';
import {createPermissions, mergePermissionConfig} from '../engine/permissions.ts';
import {getLspManager, registerGlobalLspBridge} from '../lsp/manager.ts';
import {createEditorServices} from '../lsp/editor.ts';
import {getLiveChatRepl} from '../repl/chat-host.ts';
import {registerCanvasEventEmitter} from '../tools/canvas.ts';
import {discoverCustomToolFiles, fingerprintProjectTools, inspectCustomTools, setCustomToolsWorkspaceTrust} from '../tools/custom-tools.ts';
import {sshHostAgents, sshRuntime} from '../ssh/index.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';
import {chats, loadAgentServer, loadedAgentServer} from './chat-stores.ts';
import {remoteControl} from './remote-control.ts';
import {routineStore} from './routines.ts';

export const NEEDS_BINDINGS = true;


export function create(core: Core, daemon: Daemon, bindings: Bindings): ProcedureRecord {
  registerGlobalLspBridge();
  const unregisterCanvas = registerCanvasEventEmitter(daemon.config.taskHome, event => {
    void daemon.bus.emit('session:canvas-updated', {...event}).catch(() => undefined);
  });
  daemon.onStop('intervals', unregisterCanvas);
  const store = chats(daemon, bindings), {paths} = daemon.data;
  const watchState = new FileJsonStoreBackend<{version: 1; watches: Record<string, unknown>}>(paths.pullRequestWatches, {version: 1, watches: {}},
    {write: work => daemon.boundary.sync(work)});
  const eventState = new FileJsonStoreBackend<{version: 1; cursors: Record<string, unknown>}>(paths.githubRoutineEvents, {version: 1, cursors: {}},
    {write: work => daemon.boundary.sync(work)});
  const repoReviews = new FileJsonStoreBackend<{version: 1; accounts: Record<string, object>}>(paths.projectRepositoryReviews, {version: 1, accounts: {}},
    {write: work => daemon.boundary.sync(work)});
  const prWatches = {
    read: () => watchState.read().watches,
    write: (id: string, watch: unknown) => watchState.withLock(state => {
      const watches = {...state.watches};
      if (watch) watches[id] = watch;
      else delete watches[id];
      return {result: undefined, next: {version: 1, watches}};
    }),
  };
  const servers = new FileJsonStoreBackend<{version: 1; boot: number | null; servers: unknown[]}>(path.join(daemon.config.controlHome, 'cache', 'dev-servers.json'), {version: 1, boot: null, servers: []},
    {write: work => daemon.boundary.sync(work)});
  const reviews = new FileJsonStoreBackend<{version: 1; drafts: Record<string, unknown>}>(paths.pullRequestReviews, {version: 1, drafts: {}},
    {write: work => daemon.boundary.sync(work)});
  const prReviews = {
    read: (id: string) => reviews.read().drafts[id],
    write: (id: string, draft: unknown) => reviews.withLock(state => {
      const drafts = {...state.drafts};
      if (draft) drafts[id] = draft;
      else delete drafts[id];
      return {result: undefined, next: {version: 1, drafts}};
    }),
  };
  type LinkData = Record<string, Record<string, readonly unknown[]>>;
  const links = new FileJsonStoreBackend<{version: 1; accounts: LinkData}>(paths.pullRequestLinks, {version: 1, accounts: {}},
    {write: work => daemon.boundary.sync(work)});
  const prLinks = {
    read: (accountId: number, sessionId: string) => {
      const chats = links.read().accounts[accountId];
      return chats && Object.hasOwn(chats, sessionId) ? chats[sessionId] : undefined;
    },
    account: (accountId: number) => Object.entries(links.read().accounts[accountId] ?? {}).flatMap(([sessionId, links]) => links.length ? [{sessionId, links}] : []),
    update: (accountId: number, sessionId: string, edit: (current: readonly unknown[] | undefined) => readonly unknown[]) =>
      links.withLock(state => {
        const chats = state.accounts[accountId] ?? {}, updated = edit(Object.hasOwn(chats, sessionId) ? chats[sessionId] : undefined);
        return {result: updated, next: {...state, accounts: {...state.accounts, [accountId]: {...chats, [sessionId]: updated}}}};
      }),
    removeChat: (accountId: number, sessionId: string) => {
      if (!links.exists()) return;
      links.withLock(state => {
        const chats = {...state.accounts[accountId]};
        if (!Object.hasOwn(chats, sessionId)) return {result: undefined};
        delete chats[sessionId];
        return {result: undefined, next: {...state, accounts: {...state.accounts, [accountId]: chats}}};
      });
    },
  };
  const permissions = createPermissions({controlHome: daemon.config.controlHome, taskHome: daemon.config.taskHome});
  const live = () => loadedAgentServer(daemon);
  const agentServer = {
    isRunning: (accountId: number, sessionId: string) => live()?.isRunning(accountId, sessionId) ?? false,
    // A Project moved to another folder on its host (code-ssh.mjs `sshMoveProject`): each chat starts its next turn there.
    disposeSession: async (accountId: number, sessionId: string) => live()?.disposeSession(accountId, sessionId),
    getLoadedAgent: (accountId: number, sessionId: string) => live()?.getLoadedAgent(accountId, sessionId),
    reloadLoadedAgentSession: async (accountId: number, sessionId: string) => live()?.reloadLoadedAgentSession(accountId, sessionId),
    sendSystemMessage: async (accountId: number, sessionId: string, content: string, options: {kind?: string; metadata?: Record<string, unknown>; mode?: string} = {}) => {
      const server = await loadAgentServer(daemon, bindings);
      const eventId = options.metadata?.watchEventId;
      const message = {role: 'system-message', kind: options.kind, content, metadata: options.metadata ?? {}, timestamp: Date.now()};
      const matches = (row: unknown) => {
        const saved = row as {id?: unknown; metadata?: {watchEventId?: unknown}} | null;
        return eventId !== undefined && (saved?.id === eventId || saved?.metadata?.watchEventId === eventId);
      };
      const received = async () => {
        const chat = store.get(accountId, sessionId);
        if (!chat) return true;
        const queued = chat.queuedMessages as unknown[] | undefined, steering = chat.steeringMessages as unknown[] | undefined;
        return (queued ?? []).some(matches) || (steering ?? []).some(matches)
          || (await store.listAllMessageRows(accountId, sessionId)).some(row => matches(row.msg));
      };
      if (eventId && await received()) return;
      const chat = store.get(accountId, sessionId);
      if (!chat || chat.archivedAt) return;
      const active = server.isRunning(accountId, sessionId);
      if (!active && options.mode !== 'wakeup' && options.mode !== 'queue') return;
      if (!eventId) return server.steer(accountId, sessionId, message as never);
      if (active || chat.status === 'suspended') await server.queue(accountId, sessionId, message as never);
      else await server.startRun(accountId, sessionId, agent => agent.prompt(message as never), matches);
      if (!await received()) throw Error('The chat has not saved the pull request update yet.');
    },
  };
  // A verification request uses canned text and invokes the same provider path as Git drafts.
  const complete = async (input: {accountId: number; sessionId: string; prompt: string; verifyWriter?: boolean}) => {
    const [{quickCompletionWithModel}, {modelManagers, providerCli}, {QUICK_COMPLETION}, {normalizeContext}] = await Promise.all([import('../code/quick-completion.ts'), import('./models.ts'),
      import('../prompts/background.ts'), import('@earendil-works/pi-ai')]);
    type Registry = {resolve(modelId: string, provider: string): Promise<{model: object; apiKey?: string} | undefined>; streamSimple(model: object, context: object, options: object): Promise<unknown> | unknown};
    const registry = async (accountId: number) => (await modelManagers(daemon, bindings))(accountId) as unknown as Registry;
    return quickCompletionWithModel({system: input.verifyWriter ? 'Return the word Ready.' : QUICK_COMPLETION,
      model: (accountId, sessionId) => (store.get(accountId, sessionId) as {model?: {provider: string; modelId: string} | null} | undefined)?.model,
      writer: accountId => bindings.settings(accountId).get('codeWritingModel') as {provider: string; modelId: string; thinkingLevel?: string} | null | undefined,
      quickModel: async selection => (await providerCli(daemon)).quickModel?.(selection),
      resolve: async (accountId, modelId, provider) => {
        const chat = input.sessionId ? store.get(accountId, input.sessionId) : undefined;
        requireProjectProvider(projectModelPolicyOf(bindings, accountId, chat?.projectId), {provider});
        return (await registry(accountId)).resolve(modelId, provider);
      },
      complete: async (accountId, model, system, prompt, options) => {
        const stream = await (await registry(accountId)).streamSimple(model, normalizeContext({systemPrompt: system, messages: [{role: 'user', content: [{type: 'text', text: prompt}], timestamp: Date.now()}]}), options);
        return (stream as {result(): Promise<never>}).result();
      }}, input);
  };
  /** A pull request's review guide on the chat's model (code.md, Review guide): the diff as much as the model's window holds (`data`
   * is made for a size in bytes, three to a token, as code runs), at the chat's effort, answered within the model's own output
   * size. */
  const generateReviewGuide = async ({accountId, chatId, model, data}: {accountId: number; chatId: string; model: {provider: string; modelId: string; thinkingLevel?: string}; data: (maxBytes: number) => string}) => {
    const chat = store.get(accountId, chatId);
    if (!chat || chat.archivedAt || chat.incognito) throw Error('This chat cannot generate a review guide.');
    requireProjectProvider(projectModelPolicyOf(bindings, accountId, chat.projectId), model);
    const [{oneShot, inputTokens}, {modelManagers}, {REVIEW_GUIDE}] = await Promise.all([import('../models/one-shot.ts'), import('./models.ts'), import('../prompts/background.ts')]);
    const manager = (await modelManagers(daemon, bindings))(accountId);
    const reply = await oneShot(manager as never, model, {system: REVIEW_GUIDE, text: resolved => data(inputTokens(resolved, REVIEW_GUIDE) * 3), maxTokens: 'fit',
      reasoning: model.thinkingLevel ?? 'medium', signal: AbortSignal.timeout(10 * 60_000), cacheScope: `review-guide:${accountId}:${chatId}`});
    if (['error', 'aborted', 'length'].includes(reply.stopReason)) throw Error('The model could not finish the review guide.');
    return reply.text;
  };
  const record = createCodeNamespace({accountProcedure: core.accountProcedure, logger: daemon.logger, code: {
    SessionStore: store, ProjectStore: createProjectStore(bindings), GlobalAgentSessionServer: agentServer, EventBus: daemon.bus,
    previewReady: (accountId: number, sessionId: string, readyId: string) => {
      void remoteControl(daemon, bindings).previewReady(accountId, sessionId, readyId).catch(() =>
        daemon.logger.warn('[RemoteControl] Failed to prepare a preview notification.'));
    },
    settings: bindings.settings, prWatches, prReviews, prLinks, generateReviewGuide,
    backgroundPolicy: backgroundPolicyOf(daemon),
    projectRepositoryReviews: {
      read: (accountId: number) => repoReviews.read().accounts[accountId] ?? {},
      update: (accountId: number, edit: (current: object) => object) => repoReviews.withLock(state =>
        ({result: undefined, next: {...state, accounts: {...state.accounts, [accountId]: edit(state.accounts[accountId] ?? {})}}})),
    },
    githubRoutines: {
      accounts: () => daemon.data.accounts.getAll().accounts.map(account => account.id),
      get: (accountId: number, id: string) => routineStore(daemon, bindings).githubRoutines.get(accountId, id),
      rules: (accountId: number) => routineStore(daemon, bindings).githubRoutines.rules(accountId),
      save: (...args: Parameters<ReturnType<typeof routineStore>['githubRoutines']['save']>) => routineStore(daemon, bindings).githubRoutines.save(...args),
      run: (...args: Parameters<ReturnType<typeof routineStore>['githubRoutines']['run']>) => routineStore(daemon, bindings).githubRoutines.run(...args),
    },
    githubRoutineEvents: {
      exists: () => eventState.exists(),
      ensure: () => { if (!eventState.exists()) eventState.withLock(state => ({result: undefined, next: state})); },
      read: () => eventState.read().cursors,
      write: (id: string, cursor: unknown) => eventState.withLock(state =>
        ({result: undefined, next: {...state, cursors: {...state.cursors, [id]: cursor}}})),
    },
    getSessionTaskDir: (session: {id: string}, accountId: number) => path.join(paths.accountTaskRoot(accountId), 'sessions', session.id),
    serverRecords: {read: () => servers.read(), write: (kept: {boot: number | null; servers: unknown[]}) => servers.withLock(() => ({result: undefined, next: {version: 1, ...kept}}))},
    getAccountRoot: paths.accountTaskRoot, permissionForMode: permissions.permissionForMode, mergePermissionConfig,
    onStop: (_label: string, stop: () => Promise<void>) => daemon.onStop('coder', stop),
    quickCompletion: complete,
    // Quick Open's `@symbol`: the symbols, and which servers answered, so an empty list can say there was none.
    lspSymbols: async (root: string, query: string, limit?: number) => {
      const lsp = getLspManager();
      const symbols = await lsp.workspaceSymbols(root, query, limit === undefined ? undefined : {limit});
      return {symbols, languageServers: lsp.workspaceServers(root)};
    },
    // The Files editor: the Project's formatter and the agent's language servers for the open buffer.
    editor: createEditorServices(),
    ssh: sshRuntime(daemon),
    // SSH Projects: the coding agents on a Project's host (installed, signed in) and the keys the person sends there.
    hostAgents: sshHostAgents(daemon, async (accountId, provider) => {
      const {modelManagers} = await import('./models.ts');
      return (await modelManagers(daemon, bindings))(accountId).getApiKeyForProvider(provider, {quiet: true});
    }),
    // The CLI (its catalog id) a chat's model provider names, if any (provider-cli/aux-daemon.mjs).
    cliIdOf: async (provider: string) => ((await import('../provider-cli/aux-daemon.mjs')) as {cliIdOf(provider: string): string | undefined}).cliIdOf(provider),
    // The CLIs this Mac has (Settings › Models): the ones a Project's host is checked for.
    cliIdsHere: async () => {
      const [{providerCli}, {cliIdOf}] = await Promise.all([import('./models.ts'), import('../provider-cli/aux-daemon.mjs') as Promise<{cliIdOf(provider: string): string | undefined}>]);
      const {rows = {}} = await (await providerCli(daemon)).status();
      return [...new Set(Object.entries(rows).flatMap(([id, row]) => {
        const {state, id: own, off} = row as {state?: string; id?: string; off?: boolean};
        const cli = own ?? cliIdOf(id);
        return cli && !off && (state === 'ready' || state === 'signed-out') ? [cli] : [];
      }))];
    },
    // SSH Projects: the accounts whose older SSH Projects move to their hosts' folders at start.
    accountIds: () => daemon.data.accounts.allAccountIds().filter(id => existsSync(paths.stateDb(id))),
  }}) as ProcedureRecord;
  // Per-session Dev-Server Preview error buffer (combines extension-ingested preview errors with live CDP REPL capture).
  type PreviewConsoleError = {
    id: number;
    type: string;
    source: string;
    text: string;
    time: number;
    url?: string;
    line?: number;
    column?: number;
    stack?: string;
  };
  type PreviewFailedRequest = {
    seq: number;
    requestId: string;
    method: string;
    url: string;
    status: number;
    failed?: string;
    type: string;
    ms: number;
  };
  type PreviewBucket = {
    targetId: string | null;
    url: string | null;
    seq: number;
    consoleErrors: PreviewConsoleError[];
    failedRequests: PreviewFailedRequest[];
  };
  const MAX_PREVIEW_BUFFER = 500;
  const previewBuckets = new Map<string, PreviewBucket>();
  const previewKey = (accountId: number, sessionId: string) => `${accountId}:${sessionId}`;
  const getPreviewBucket = (accountId: number, sessionId: string): PreviewBucket => {
    const key = previewKey(accountId, sessionId);
    let bucket = previewBuckets.get(key);
    if (!bucket) {
      bucket = {targetId: null, url: null, seq: 0, consoleErrors: [], failedRequests: []};
      previewBuckets.set(key, bucket);
    }
    return bucket;
  };
  const offPreviewDelete = daemon.bus.on('session:deleted', ({data}) => {
    if (data?.sessionId && typeof data.accountId === 'number') {
      previewBuckets.delete(previewKey(data.accountId, String(data.sessionId)));
    }
  });
  daemon.onStop('coder', async () => {
    offPreviewDelete();
    previewBuckets.clear();
  });

  const requireChat = (accountId: number, sessionId: string) => {
    const chat = store.get(accountId, sessionId);
    if (!chat) throw Object.assign(new Error('Chat not found'), {code: 'NOT_FOUND'});
    return chat;
  };

  const consoleLevelSchema = z.enum(['log', 'info', 'warn', 'error', 'debug', 'exception']);

  return {
    ...record,
    testWritingModel: core.accountProcedure.mutation(async ({ctx}) => {
      const {model} = await complete({accountId: ctx.accountId, sessionId: '', prompt: 'Check that the writing model responds.', verifyWriter: true});
      return {model};
    }),
    /** Composer `@console` context fetcher: reads live CDP console capture from the chat's active browser REPL. */
    contextConsole: core.accountProcedure.input(z.object({
      sessionId: z.string().min(1),
      targetId: z.string().optional(),
      levels: z.array(consoleLevelSchema).optional(),
      limit: z.number().int().min(1).max(1000).optional(),
      since: z.number().int().min(0).optional(),
    })).query(async ({ctx, input}) => {
      requireChat(ctx.accountId, input.sessionId);
      const liveRepl = getLiveChatRepl(daemon, ctx.accountId, input.sessionId);
      if (!liveRepl?.getConsole) {
        return {available: false, targetId: null, url: null, entries: [], errorCount: 0, warningCount: 0};
      }
      return liveRepl.getConsole({
        ...(input.targetId ? {targetId: input.targetId} : {}),
        ...(input.levels ? {levels: input.levels} : {}),
        limit: input.limit ?? 100,
        ...(input.since !== undefined ? {since: input.since} : {}),
        start: true,
      });
    }),
    /** Composer `@network` context fetcher: reads live CDP HTTP & WebSocket entries from the chat's active browser REPL. */
    contextNetwork: core.accountProcedure.input(z.object({
      sessionId: z.string().min(1),
      targetId: z.string().optional(),
      failedOnly: z.boolean().optional(),
      filter: z.string().max(500).optional(),
      limit: z.number().int().min(1).max(1000).optional(),
      includeWebSockets: z.boolean().optional(),
    })).query(async ({ctx, input}) => {
      requireChat(ctx.accountId, input.sessionId);
      const liveRepl = getLiveChatRepl(daemon, ctx.accountId, input.sessionId);
      if (!liveRepl?.getNetwork) {
        return {available: false, targetId: null, url: null, capturing: false, entries: [], failedCount: 0};
      }
      return liveRepl.getNetwork({
        ...(input.targetId ? {targetId: input.targetId} : {}),
        ...(input.failedOnly !== undefined ? {failedOnly: input.failedOnly} : {}),
        ...(input.filter ? {filter: input.filter} : {}),
        limit: input.limit ?? 100,
        ...(input.includeWebSockets !== undefined ? {includeWebSockets: input.includeWebSockets} : {}),
      });
    }),
    /** Live Dev-Server Preview error stream query: merges active REPL CDP errors with ingested preview-pane errors. */
    previewErrors: core.accountProcedure.input(z.object({
      sessionId: z.string().min(1),
      targetId: z.string().optional(),
      url: z.string().max(4096).optional(),
      since: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(500).optional(),
    })).query(async ({ctx, input}) => {
      requireChat(ctx.accountId, input.sessionId);
      const limit = input.limit ?? 100;
      const liveRepl = getLiveChatRepl(daemon, ctx.accountId, input.sessionId);
      const replSnap = liveRepl?.getPreviewErrors
        ? liveRepl.getPreviewErrors({...(input.targetId ? {targetId: input.targetId} : {}), ...(input.since !== undefined ? {since: input.since} : {}), limit})
        : null;
      const bucket = previewBuckets.get(previewKey(ctx.accountId, input.sessionId));
      const ingestedConsole = (bucket?.consoleErrors ?? []).filter(item => input.since === undefined || item.id > input.since);
      const ingestedFailed = (bucket?.failedRequests ?? [])
        .filter(item => input.since === undefined || item.seq > input.since)
        .map(({seq: _seq, ...rest}) => rest);
      const consoleErrors = [...(replSnap?.consoleErrors ?? []), ...ingestedConsole].slice(-limit);
      const failedRequests = [...(replSnap?.failedRequests ?? []), ...ingestedFailed].slice(-limit);
      const available = Boolean(replSnap?.available || bucket);
      const latestSeq = Math.max(replSnap?.latestSeq ?? 0, bucket?.seq ?? 0);
      return {
        available,
        targetId: input.targetId ?? replSnap?.targetId ?? bucket?.targetId ?? null,
        url: input.url ?? replSnap?.url ?? bucket?.url ?? null,
        consoleErrors,
        failedRequests,
        totalCount: consoleErrors.length + failedRequests.length,
        latestSeq,
      };
    }),
    /** Ingests Dev-Server Preview console/network errors from the extension preview pane and broadcasts `session:preview-errors`. */
    ingestPreviewErrors: core.accountProcedure.input(z.object({
      sessionId: z.string().min(1),
      targetId: z.string().optional(),
      url: z.string().max(4096).optional(),
      consoleErrors: z.array(z.object({
        type: z.string().max(64),
        source: z.string().max(64).optional(),
        text: z.string().max(16_384),
        time: z.number().optional(),
        url: z.string().max(4096).optional(),
        line: z.number().int().optional(),
        column: z.number().int().optional(),
        stack: z.string().max(32_768).optional(),
      })).max(200).optional(),
      failedRequests: z.array(z.object({
        requestId: z.string().max(256).optional(),
        method: z.string().max(32),
        url: z.string().max(4096),
        status: z.number().int().optional(),
        failed: z.string().max(512).optional(),
        type: z.string().max(64).optional(),
        ms: z.number().optional(),
      })).max(200).optional(),
      reset: z.boolean().optional(),
    })).mutation(async ({ctx, input}) => {
      requireChat(ctx.accountId, input.sessionId);
      const bucket = getPreviewBucket(ctx.accountId, input.sessionId);
      if (input.reset) {
        bucket.consoleErrors.length = 0;
        bucket.failedRequests.length = 0;
      }
      if (input.targetId !== undefined) bucket.targetId = input.targetId;
      if (input.url !== undefined) bucket.url = input.url;
      for (const err of input.consoleErrors ?? []) {
        bucket.seq++;
        bucket.consoleErrors.push({
          id: bucket.seq,
          type: err.type,
          source: err.source ?? 'console',
          text: err.text,
          time: err.time ?? Date.now(),
          ...(err.url ? {url: err.url} : {}),
          ...(err.line !== undefined ? {line: err.line} : {}),
          ...(err.column !== undefined ? {column: err.column} : {}),
          ...(err.stack ? {stack: err.stack} : {}),
        });
      }
      if (bucket.consoleErrors.length > MAX_PREVIEW_BUFFER) {
        bucket.consoleErrors.splice(0, bucket.consoleErrors.length - MAX_PREVIEW_BUFFER);
      }
      for (const req of input.failedRequests ?? []) {
        bucket.seq++;
        bucket.failedRequests.push({
          seq: bucket.seq,
          requestId: req.requestId ?? `preview-${bucket.seq}`,
          method: req.method,
          url: req.url,
          status: req.status ?? 0,
          ...(req.failed ? {failed: req.failed} : {}),
          type: req.type ?? 'Fetch',
          ms: Math.round(req.ms ?? 0),
        });
      }
      if (bucket.failedRequests.length > MAX_PREVIEW_BUFFER) {
        bucket.failedRequests.splice(0, bucket.failedRequests.length - MAX_PREVIEW_BUFFER);
      }
      const totalCount = bucket.consoleErrors.length + bucket.failedRequests.length;
      await daemon.bus.emit('session:preview-errors', {
        accountId: ctx.accountId,
        sessionId: input.sessionId,
        targetId: bucket.targetId,
        totalCount,
        latestSeq: bucket.seq,
      }).catch(() => undefined);
      return {totalCount, latestSeq: bucket.seq};
    }),
    /** Clears both live REPL and extension-ingested Dev-Server Preview errors for a chat. */
    clearPreviewErrors: core.accountProcedure.input(z.object({
      sessionId: z.string().min(1),
      targetId: z.string().optional(),
    })).mutation(async ({ctx, input}) => {
      requireChat(ctx.accountId, input.sessionId);
      const bucket = previewBuckets.get(previewKey(ctx.accountId, input.sessionId));
      if (bucket) {
        bucket.consoleErrors.length = 0;
        bucket.failedRequests.length = 0;
        bucket.seq++;
      }
      getLiveChatRepl(daemon, ctx.accountId, input.sessionId)?.clearPreviewErrors?.(input.targetId);
      await daemon.bus.emit('session:preview-errors', {
        accountId: ctx.accountId,
        sessionId: input.sessionId,
        targetId: input.targetId ?? bucket?.targetId ?? null,
        totalCount: 0,
        latestSeq: bucket?.seq ?? 0,
      }).catch(() => undefined);
      return {cleared: true};
    }),
    /** Lists discovered `.aux/tools/`, `.opencode/tools/`, and global `~/.config/aux/tools/` tools and workspace trust status. */
    customTools: core.accountProcedure.input(z.object({
      sessionId: z.string().min(1).optional(),
      cwd: z.string().max(4096).optional(),
    })).query(async ({ctx, input}) => {
      let targetCwd = input.cwd?.trim() || undefined;
      if (!targetCwd && input.sessionId) {
        const chat = requireChat(ctx.accountId, input.sessionId) as {cwd?: string | null};
        targetCwd = typeof chat.cwd === 'string' && chat.cwd.trim() ? chat.cwd : undefined;
      }
      return inspectCustomTools(targetCwd, daemon.config.controlHome, {
        accountId: ctx.accountId,
        sessionId: input.sessionId,
        ...(daemon.launcher ? {launcher: daemon.launcher} : {}),
      });
    }),
    /** Persists workspace trust (or distrust) for custom repository tools matching the current project tools fingerprint. */
    setCustomToolsTrust: core.accountProcedure.input(z.object({
      sessionId: z.string().min(1).optional(),
      cwd: z.string().max(4096).optional(),
      trusted: z.boolean(),
    })).mutation(async ({ctx, input}) => {
      let targetCwd = input.cwd?.trim() || undefined;
      if (!targetCwd && input.sessionId) {
        const chat = requireChat(ctx.accountId, input.sessionId) as {cwd?: string | null};
        targetCwd = typeof chat.cwd === 'string' && chat.cwd.trim() ? chat.cwd : undefined;
      }
      if (!targetCwd) {
        throw new Error('Provide cwd or a sessionId with a workspace folder.');
      }
      const files = discoverCustomToolFiles(targetCwd);
      const fingerprint = fingerprintProjectTools(files);
      return setCustomToolsWorkspaceTrust(
        daemon.config.controlHome,
        targetCwd,
        input.trusted,
        fingerprint,
        work => daemon.boundary.sync(work),
      );
    }),
  };
}
