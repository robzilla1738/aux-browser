import {createChatsNamespace} from '../aux-modules.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';
import {chats, loadAgentServer, loadedAgentServer, openChatRepl, recentChats} from './chat-stores.ts';
import type {AgentServer} from '../engine/server.ts';
import {z} from 'zod';
import {macName} from '../auth/device-name.ts';
import {DaemonError} from '../errors.ts';
import {createBrowserViews, liveViewInput, readLiveView} from '../remote/live-view.ts';
import type {ThreadHandoffBundle} from '../remote/thread-handoff.ts';
import {ChatImportError, chatJson, chatMarkdown, exportFileName, importedChatId, parseChatExport} from '../chat-transfer.ts';
import {statSync} from 'node:fs';
import path from 'node:path';

export const NEEDS_BINDINGS = true;

export function create(core: Core, daemon: Daemon, bindings: Bindings): ProcedureRecord {
  const record = createChatsNamespace({accountProcedure: core.accountProcedure, chats: {
    SessionStore: chats(daemon, bindings), RecentSessionsStore: recentChats(daemon, bindings), AccountRegistry: daemon.data.accounts, EventBus: daemon.bus, logger: daemon.logger,
    getAccountRoot: daemon.data.paths.accountRoot,
    // Whether a chat is running (rewind refuses one that is; with the agent server not loaded yet, none is), and a usage-
    // limited chat's continuation at its reset (chat-conversation.md, "Resume at reset"): a run of its own.
    GlobalAgentSessionServer: {
      isRunning: (accountId: number, sessionId: string) => loadedAgentServer(daemon)?.isRunning(accountId, sessionId) ?? false,
      startRun: async (accountId: number, sessionId: string, run: Parameters<AgentServer['startRun']>[2]) =>
        (await loadAgentServer(daemon, bindings)).startRun(accountId, sessionId, run),
      resumeLimitedGoal: (accountId: number, sessionId: string) => loadedAgentServer(daemon)?.resumeLimitedGoal(accountId, sessionId),
    },
    macAccess: async (accountId: number, options: {setup?: boolean; show?: boolean; request?: string}) =>
      (await import('../computer/index.ts')).computerUseAccess(daemon, bindings, accountId, options),
  }}) as ProcedureRecord;
  // A phone's live view of what the chat's agent drives (remote/live-view.ts): the chat's own browser page or Mac window.
  const store = chats(daemon, bindings), browserViews = createBrowserViews();
  daemon.onStop('computer-use', () => browserViews.close());
  /** The chat's agent page it read last (browser_open's background tab, or its headless page when no window showed the
   * Space), from Computer Use's operator; none until a chat has loaded those tools. */
  const agentTab = async (sessionId: string) => loadedAgentServer(daemon) ? (await (await import('../computer/tools.ts')).loadedComputerTools(daemon))?.watchable(sessionId) ?? null : null;
  record.liveView = core.accountProcedure.input(z.object({sessionId: z.string().min(1)}))
    .input(liveViewInput)
    .query(async ({ctx, input}) => {
      const chat = store.get(ctx.accountId, input.sessionId);
      if (!chat) throw new DaemonError('NOT_FOUND', 'Chat not found.');
      const since = input.since ?? 0;
      const {macViews} = await import('../aux-modules.ts');
      return readLiveView({prefer: input.prefer, held: () => macViews.held(ctx.accountId, input.sessionId),
        mac: async () => macViews.read(ctx.accountId, input.sessionId, {since}) as never,
        // The chat's newest agent tab while it's open (browser_open's), else its REPL page: watchable during the run and
        // after it, for as long as the phone asks.
        browser: async () => {
          const tab = await agentTab(input.sessionId), cdp = tab ? await daemon.bridge.browserCdp?.() : undefined;
          const page = tab && cdp ? {cdp, targetId: tab.targetId, url: tab.url} : openChatRepl(daemon, ctx.accountId, input.sessionId)?.currentPage() ?? null;
          return browserViews.read(`${ctx.accountId}:${input.sessionId}`, page, {since, live: chat.status === 'running'});
        }});
    }) as never;
  record.liveControl = core.accountProcedure.input(z.object({sessionId: z.string().min(1)})).input(LIVE_CONTROL)
    .mutation(async ({ctx, input}) => {
      if (!store.get(ctx.accountId, input.sessionId)) throw new DaemonError('NOT_FOUND', 'Chat not found.');
      const {macViews} = await import('../aux-modules.ts'), {sessionId, action, kind, points, dx, dy, text, keys, aspect} = input;
      if (action === 'take') return macViews.take(ctx.accountId, sessionId);
      if (action === 'renew') return macViews.renew(ctx.accountId, sessionId);
      if (action === 'handBack') return {ok: macViews.handBack(ctx.accountId, sessionId)};
      const typing = text !== undefined || keys !== undefined;
      if (typing === (kind !== undefined) || (kind && !points) || (kind !== 'drag' && (points?.length ?? 1) !== 1)) {
        throw new DaemonError('BAD_REQUEST', 'An input is a pointer kind at its points (one, or a drag\'s path), or text or keys.');
      }
      return macViews.input(ctx.accountId, sessionId, {kind, points, dx, dy, text, keys, aspect});
    }) as never;
  record.computerPlaybooks = core.accountProcedure.query(async ({ctx}) => {
    const {computerPlaybooks} = await import('../computer/playbooks.ts');
    const entries = await computerPlaybooks(daemon, ctx.accountId).list();
    return entries.map(({id, name, kind, space, target}) => ({id, name, kind, space, target}));
  }) as never;
  record.forgetComputerPlaybook = core.accountProcedure.input(z.object({id: z.uuid()})).mutation(async ({ctx, input}) => {
    const {computerPlaybooks} = await import('../computer/playbooks.ts');
    return computerPlaybooks(daemon, ctx.accountId).forget(input.id);
  }) as never;

  let handoffPromise: Promise<ReturnType<typeof import('../remote/thread-handoff.ts').createThreadHandoffManager>> | undefined;
  const loadHandoff = () => (handoffPromise ??= Promise.all([
    import('../remote/paired-peer-client.ts'),
    import('../remote/thread-handoff.ts'),
    import('../ssh/index.ts'),
    import('./remote-control.ts'),
  ]).then(([{createPairedPeerClient}, {createThreadHandoffManager}, {sshRuntime}, {remoteControl}]) => createThreadHandoffManager({
    accountRoot: daemon.data.paths.accountRoot,
    accountTaskRoot: daemon.data.paths.accountTaskRoot,
    sessions: store as never,
    machineName: () => macName(),
    ssh: sshRuntime(daemon),
    pairedHosts: createPairedPeerClient({
      relayBearerToken: async accountId => daemon.data.accounts.getSession(accountId)?.accessToken,
      failoverFor: accountId => remoteControl(daemon, bindings).failoverFor(accountId),
    }),
    write: work => daemon.boundary.sync(work),
    logger: daemon.logger,
  })));

  record.handoffTargets = core.accountProcedure.query(async ({ctx}) => ({
    targets: await (await loadHandoff()).listTargets(ctx.accountId),
  })) as never;
  record.prepareHandoff = core.accountProcedure.input(z.object({
    sessionId: z.string().min(1).max(256),
    includeWorkingTree: z.boolean().optional(),
  })).query(async ({ctx, input}) => {
    try {
      return await (await loadHandoff()).prepareHandoff(ctx.accountId, input.sessionId, input.includeWorkingTree);
    } catch (error) {
      throw new DaemonError('BAD_REQUEST', error instanceof Error ? error.message : String(error));
    }
  }) as never;
  record.sendHandoff = core.accountProcedure.input(z.object({
    sessionId: z.string().min(1).max(256),
    targetKind: z.enum(['paired-host', 'ssh']),
    targetId: z.string().min(1).max(256),
    remotePath: z.string().min(1).max(4096).optional(),
    includeWorkingTree: z.boolean().optional(),
    archiveSource: z.boolean().optional(),
  })).mutation(async ({ctx, input}) => {
    try {
      return await (await loadHandoff()).sendHandoff(ctx.accountId, {
        sessionId: input.sessionId,
        targetKind: input.targetKind,
        targetId: input.targetId,
        ...(input.remotePath !== undefined ? {remotePath: input.remotePath} : {}),
        ...(input.includeWorkingTree !== undefined ? {includeWorkingTree: input.includeWorkingTree} : {}),
        ...(input.archiveSource !== undefined ? {archiveSource: input.archiveSource} : {}),
      });
    } catch (error) {
      throw new DaemonError('BAD_REQUEST', error instanceof Error ? error.message : String(error));
    }
  }) as never;
  record.receiveHandoff = core.accountProcedure.input(z.object({
    bundle: HANDOFF_BUNDLE_SCHEMA.optional(),
    chunk: HANDOFF_CHUNK_SCHEMA.optional(),
    targetCwd: z.string().min(1).max(4096).optional(),
    projectId: z.string().min(1).max(256).nullable().optional(),
  })).mutation(async ({ctx, input}) => {
    try {
      const handoff = await loadHandoff();
      if (input.chunk) {
        return await handoff.receiveHandoffChunk(ctx.accountId, {
          chunk: input.chunk,
          ...(input.targetCwd !== undefined ? {targetCwd: input.targetCwd} : {}),
          ...(input.projectId !== undefined ? {projectId: input.projectId} : {}),
        });
      }
      if (!input.bundle) throw new Error('Provide either a handoff bundle or a handoff chunk.');
      return await handoff.receiveHandoff(ctx.accountId, {
        bundle: input.bundle as ThreadHandoffBundle,
        ...(input.targetCwd !== undefined ? {targetCwd: input.targetCwd} : {}),
        ...(input.projectId !== undefined ? {projectId: input.projectId} : {}),
      });
    } catch (error) {
      throw new DaemonError('BAD_REQUEST', error instanceof Error ? error.message : String(error));
    }
  }) as never;
  record.rollbackHandoff = core.accountProcedure.input(z.object({
    handoffId: z.string().min(8).max(128),
  })).mutation(async ({ctx, input}) => {
    try {
      return await (await loadHandoff()).rollbackHandoff(ctx.accountId, input.handoffId);
    } catch (error) {
      throw new DaemonError('BAD_REQUEST', error instanceof Error ? error.message : String(error));
    }
  }) as never;
  record.handoffHistory = core.accountProcedure.input(z.object({
    sessionId: z.string().min(1).max(256).optional(),
  })).query(async ({ctx, input}) => ({
    receipts: (await loadHandoff()).history(ctx.accountId, input.sessionId),
  })) as never;

  // A chat as a file: what the transcript shows now (a staged Undo leaves its turns
  // out), as Markdown or as Aux's JSON; and that JSON back as a chat, the same one however often the file is dropped.
  record.export = core.accountProcedure.input(z.object({sessionId: z.string().min(1), format: z.enum(['markdown', 'json'])})).query(async ({ctx, input}) => {
    const chat = store.get(ctx.accountId, input.sessionId);
    if (!chat) throw new DaemonError('NOT_FOUND', 'Chat not found.');
    const messages = await store.listVisibleMessages(ctx.accountId, input.sessionId);
    return input.format === 'json'
      ? {fileName: exportFileName(chat, 'json'), mimeType: 'application/json', text: chatJson(chat, messages)}
      : {fileName: exportFileName(chat, 'md'), mimeType: 'text/markdown', text: chatMarkdown(chat, messages)};
  }) as never;
  const imports = new Map<string, Promise<{session: unknown; created: boolean}>>();
  record.import = core.accountProcedure.input(z.object({text: z.string().min(1)})).mutation(async ({ctx, input}) => {
    let exported;
    try { exported = parseChatExport(input.text); } catch (error) {
      if (error instanceof ChatImportError) throw new DaemonError('BAD_REQUEST', error.message);
      throw error;
    }
    const id = importedChatId(ctx.accountId, exported), existing = store.get(ctx.accountId, id);
    if (existing) return {session: existing, created: false};
    const pending = imports.get(id);
    if (pending) return pending;
    const work = (async () => {
      const {cwd} = exported.chat, model = exported.chat.model;
      store.insert(ctx.accountId, {id, title: exported.chat.title, createdAt: new Date(exported.chat.createdAt),
        ...cwd && path.isAbsolute(cwd) && statSync(cwd, {throwIfNoEntry: false})?.isDirectory() ? {cwd} : {},
        ...typeof model.provider === 'string' && typeof model.modelId === 'string' ? {model} : {}});
      try {
        for (const message of exported.messages) await store.appendMessage(ctx.accountId, id, message as never);
      } catch (error) {
        store.remove(ctx.accountId, id);
        throw error;
      }
      return {session: store.get(ctx.accountId, id), created: true};
    })();
    imports.set(id, work);
    try { return await work; }
    finally { imports.delete(id); }
  }) as never;

  return record;
}

const unit = z.number().min(0).max(1);
const LIVE_TEXT_LIMIT = 2_000;
const LIVE_TEXT_NATIVE_LIMIT = 10_000; // PointerInput.maxText, in UTF-16 units.
// PointerInput.chord validates the named keys and modifiers. Preserve the punctuation
// sent by hardware keyboards, including plus chords and bracket navigation.
const LIVE_KEY = /^[a-z0-9+\-=\[\];'.,\/\\`]{1,48}$/;
const graphemes = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
const liveText = z.string().min(1).max(LIVE_TEXT_NATIVE_LIMIT).refine(text => {
  if (text.length <= LIVE_TEXT_LIMIT) return true;
  // Earlier phone clients sent up to 2,000 visible characters without budgeting their UTF-16 length.
  const segments = graphemes.segment(text)[Symbol.iterator]();
  for (let count = 0; count <= LIVE_TEXT_LIMIT; count++) {
    if (segments.next().done) return true;
  }
  return false;
}, 'Type up to 2,000 characters at once.');

const HANDOFF_CHUNK_SCHEMA = z.object({
  handoffId: z.string().min(8).max(128),
  index: z.number().int().min(0).max(63),
  total: z.number().int().min(1).max(64),
  data: z.string().min(1),
  totalBytes: z.number().int().min(1),
  sha256: z.string().min(64).max(64),
});

const HANDOFF_BUNDLE_SCHEMA = z.object({
  version: z.literal(1),
  handoffId: z.string().min(8).max(128),
  createdAt: z.string().min(1).max(64),
  sourceMachine: z.string().min(1).max(256),
  session: z.object({
    id: z.string().min(1).max(256),
    title: z.string().nullable().optional(),
    projectId: z.string().nullable().optional(),
    harnessId: z.string().optional(),
    systemPrompt: z.string().optional(),
    model: z.unknown().optional(),
    permissionMode: z.string().optional(),
    cwd: z.string().optional(),
    runtimeConfig: z.record(z.string(), z.unknown()).optional(),
  }),
  messages: z.array(z.unknown()),
  git: z.object({
    branch: z.string().nullable(),
    head: z.string().min(40).max(64),
    remoteUrl: z.string().optional(),
    bundleBase64: z.string().optional(),
    bundleSha256: z.string().optional(),
    patch: z.string().optional(),
    untrackedFiles: z.array(z.object({
      path: z.string().min(1).max(4096),
      mode: z.number().int(),
      size: z.number().int().min(0),
      sha256: z.string().min(64).max(64),
      contentBase64: z.string(),
    })),
  }).optional(),
  totalBytes: z.number().int().min(0),
  integritySha256: z.string().min(64).max(64),
});

const LIVE_CONTROL = z.object({
  action: z.enum(['take', 'renew', 'input', 'handBack']),
  kind: z.enum(['click', 'doubleClick', 'rightClick', 'drag', 'scroll']).optional(),
  points: z.array(z.tuple([unit, unit])).min(1).max(400).optional(),
  dx: z.number().min(-10).max(10).optional(),
  dy: z.number().min(-10).max(10).optional(),
  text: liveText.optional(),
  keys: z.array(z.string().regex(LIVE_KEY)).min(1).max(8).optional(),
  aspect: z.number().positive().max(100).optional(),
});
