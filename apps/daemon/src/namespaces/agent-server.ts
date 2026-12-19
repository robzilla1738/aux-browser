// The daemon's agent server (src/engine/server.ts) on Aux's chat store, the account's model manager and Aux's prompt
// modules, made once per daemon and shared by the namespaces that run or stop chats (sessions, chats, projects).
import {allowsProjectProvider, projectModelPolicyOf, requireProjectProvider, selectProjectModel} from '../models/project-models.ts';
import {randomUUID} from 'node:crypto';
import {existsSync, rmSync, statSync} from 'node:fs';
import {ensureTaskFolder} from '../tools/session-tmp.ts';
import path from 'node:path';
import {and, eq} from 'drizzle-orm';
import {agentRecords} from '../agent/record.ts';
import {sendFeedback} from '../agent/feedback.ts';
import {settingsControl} from '../agent/settings-control.ts';
import {SERVICE_API} from '../auth/service.ts';
import {serviceFetch} from '../auth/service-fetch.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {zeroUsage} from '../data/turns.ts';
import {SessionTurnTable} from '../data/schema/state.ts';
import type {ChatStreams} from '../routes/agent-chat.ts';
import type {AgentServer, ServerChatStore} from '../engine/server.ts';
import {accessOf, planning, resolveCompactionThreshold, type PermissionConfig} from '../engine/permissions.ts';
import {withApproved} from '../agent/approvals.ts';
import {cliBinding, profileWindowOpen, spaceWindow} from '../browser/cli-binding.ts';
import {hostFolderOf, hostIdentity, parseHostIdentity, sshHostAgents, sshRuntime} from '../ssh/index.ts';
import {createProjectStore} from '../aux-modules.ts';
import {awaitPendingTurnCheckpoint, chatReferencesOf, chats, coderStops, liveServers, loadedAgentServer, loadedCoderWork, openChatRepl, pendingAgentServers, replsOf, startupPruned} from './chat-stores.ts';
import {directLauncher, type Launched, type Launcher} from '../direct-launcher.ts';
import {isProductLauncher} from '../launcher.ts';
import {createKeepAwake} from '../keep-awake.ts';
import {createBackgroundProcesses} from '../tools/processes.ts';
import {createAutomations, type Automations, type Coding} from '../engine/automations.ts';
import {backgroundWriters} from '../background.ts';
import {prepareFileAttachment} from '../data/attachments.ts';
import {createModelImagePreparer} from '../tools/model-images.ts';
import {attachmentsOf} from '../engine/attachment-images.ts';
import {chosenAgent, DEFINITION_WALK, listDefinitions, projectDefinitionDirs, subagentChoices, usedDefinitions, type OffNames} from '../skills/definitions.ts';
import {hostAgentFiles, lastHostAgentFiles} from '../ssh/remote-tooling.ts';
import type {RemoteWorkspace} from '../ssh/remote-workspace.ts';
import {getSkillDefinitionFile} from '../skills/settings.ts';
import {createBackgroundSkillReview} from '../skills/background-review.ts';
import {registerExtraTools, registerPostTurnReview, type ExtraToolContext} from '../engine/hooks.ts';
import {audioBrainService} from '../audio-brain/service.ts';
import {createAudioBrainTools} from '../audio-brain/tools.ts';
import {chatOwner, sessionSpace} from '../chat-space.ts';
import {createSessionSearchTool} from '../tools/session-search.ts';
import {createSkillManageTool} from '../tools/skill-manage.ts';
import {createLspTools} from '../tools/lsp.ts';
import {createVerifyOnStopStore, runVerifyOnStop, turnDidCodingWork} from '../engine/verify-on-stop.ts';
import {createUserHooksRuntime, type UserHooksRuntime} from '../engine/user-hooks.ts';
import type {ChildAgent} from '../engine/subagents.ts';
import {SwarmHost, swarmHosts} from '../swarm/host.ts';
import {swarmStartTool, swarmTools} from '../swarm/tools.ts';
import {SWARM_PROMPT_MARKS} from '../swarm/prompts.ts';
import {inspectWorkspace, prepareWorkspace, pruneSwarmShareWorkspaces} from '../swarm/workspaces.ts';
import {createModelFallbackStore, getSharedFallbackRouter} from '../models/rate-limits.ts';
import type {RetrySettings} from '../engine/session.ts';
import {getSupportedThinkingLevels} from '@earendil-works/pi-ai';

const automationRegistry = new WeakMap<Daemon, Automations>();
export const automationsOf = (daemon: Daemon) => automationRegistry.get(daemon);
const userHooksByDaemon = new WeakMap<Daemon, UserHooksRuntime>();
export function userHooksRuntimeOf(daemon: Daemon): UserHooksRuntime {
  let runtime = userHooksByDaemon.get(daemon);
  if (!runtime) {
    runtime = createUserHooksRuntime({
      accountRoot: daemon.data.paths.accountRoot,
      runSync: work => daemon.boundary.sync(work),
      launcher: daemon.launcher,
      logger: daemon.logger,
    });
    userHooksByDaemon.set(daemon, runtime);
  }
  return runtime;
}
import {modelManagers} from './models.ts';

/** The title call's output cap (96 for plain models; oneShot gives reasoning models ONE_SHOT_CALL headroom). */
const TITLE_TOKENS = 96;
/** A plan usage window as a channel's `/usage` names it. */
const USAGE_WINDOW_LABELS = {five_hour: '5-hour', seven_day: '7-day', weekly: 'Weekly', monthly: 'Monthly'} as const;

type Selection = {provider?: string; modelId?: string; [key: string]: unknown};
// An orchestrator chat (accepted by sessions.create for the contract; nothing of Aux's starts one) is built as the agent, as
// its tool list already is (engine/toolset.ts).
const HARNESSES = {v1: 'agent', coder: 'coder', orchestrator: 'agent', worker: 'worker'} as const;

type RestartCheckpoint = import('../engine/workflow-checkpoint.ts').CheckpointSelection;
type RoutineNotice = {role: 'system-message'; kind: 'routine_notification'; metadata: {routineId: string; fromSessionId: string}; content: string; timestamp: number};
type StreamingAgentServer = AgentServer & {
  streams: ChatStreams;
  resumeWorkflowCheckpoint(accountId: number, chatId: string, checkpoint: RestartCheckpoint): Promise<void>;
  recordRoutineReceipt(accountId: number, chatId: string, notice: RoutineNotice): Promise<boolean>;
};
let builtinToolsRegistered = false;
function ensureBuiltinExtraTools(): void {
  if (builtinToolsRegistered) return;
  builtinToolsRegistered = true;
  registerExtraTools('aux-builtin-tools', (ctx: ExtraToolContext) => {
    const tools = [];
    if (ctx.database) {
      tools.push(createSessionSearchTool({
        database: ctx.database,
        accountId: ctx.accountId,
        currentSessionId: ctx.sessionId,
        visibleSessionIds: ctx.visibleSessionIds,
        incognito: ctx.incognito,
      }));
    }
    if (ctx.skillsDir) {
      tools.push(createSkillManageTool({
        skillsDir: ctx.skillsDir,
        sessionId: ctx.sessionId,
        actor: 'agent',
        ...(ctx.write ? {write: ctx.write} : {}),
      }));
    }
    if (ctx.toolContext) {
      tools.push(...createLspTools(ctx.toolContext, {workspaceRoot: ctx.cwd}));
    }
    return tools as never[];
  });
}

function latestTurnUserTexts(messages: readonly unknown[]): string[] {
  const texts: string[] = [];
  let sawAssistant = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as {role?: string; content?: unknown} | undefined;
    if (!msg) continue;
    if (msg.role === 'assistant') {
      if (texts.length > 0) break;
      sawAssistant = true;
      continue;
    }
    if (msg.role === 'user' || msg.role === 'steering') {
      const content = msg.content;
      const line = typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.map(part => (part && typeof part === 'object' && 'text' in part && typeof (part as {text?: unknown}).text === 'string' ? (part as {text: string}).text : '')).filter(Boolean).join('\n')
          : '';
      if (line.trim()) texts.unshift(line);
      else if (!sawAssistant) break;
    }
  }
  return texts;
}

const made = new WeakMap<Daemon, Promise<StreamingAgentServer>>();
export {loadedAgentServer, loadedCoderWork, openChatRepl};

export function agentServer(daemon: Daemon, bindings: Bindings): Promise<StreamingAgentServer> {
  let server = made.get(daemon);
  if (!server) {
    server = make(daemon, bindings);
    made.set(daemon, server);
    if (!pendingAgentServers.has(daemon)) {
      pendingAgentServers.set(daemon, server);
      const clear = () => {
        if (pendingAgentServers.get(daemon) === server) pendingAgentServers.delete(daemon);
      };
      void server.then(clear, clear);
    }
  }
  return server;
}

async function make(daemon: Daemon, bindings: Bindings): Promise<StreamingAgentServer> {
  const [{createAgentServer}, prompts, models, {chatToolset, effectivePermission, answersOnly}, {createSubagents}, {serveChatStreams}] = await Promise.all([import('../engine/server.ts'), import('../prompts/index.ts'), modelManagers(daemon, bindings),
    import('../engine/toolset.ts'), import('../engine/subagents.ts'), import('../routes/agent-chat.ts')]);
  // The chat store with its rows as the engine reads them: the store types a row loosely (ChatRow), the engine's Chat
  // names its columns. Only the row's type is stated; every method is the store's own, checked.
  const {paths} = daemon.data, store = chats(daemon, bindings) as Omit<ReturnType<typeof chats>, 'get'> & {get(accountId: number, sessionId: string): ReturnType<ServerChatStore['get']>};
  const projects: {get(accountId: number, projectId: string): {workspacePath?: string} | undefined} = createProjectStore(bindings);
  const placesOf = (accountId: number, chat: {projectId?: string | null}) => {
    // An SSH Project's agents and commands are its host's, as last read there (`hostAgentFilesOf`, before each turn's tools).
    const remote = hostOf(accountId, chat);
    return {taskRoot: paths.accountTaskRoot(accountId), userHome: daemon.config.userHome,
      projectFolder: remote ? remote.folder : chat.projectId ? projects.get(accountId, chat.projectId)?.workspacePath : undefined,
      ...remote ? {projectFiles: lastHostAgentFiles(remote.access, remote.folder, projectDefinitionDirs(remote.folder))?.definitions ?? new Map()} : {}};
  };
  /** An SSH Project's own skills, agents and commands, read on its host (ssh/remote-tooling.ts). */
  const hostAgentFilesOf = (remote: RemoteWorkspace) => hostAgentFiles(remote.access, remote.folder, projectDefinitionDirs(remote.folder), DEFINITION_WALK);
  const offOf = (accountId: number) => (bindings.settings(accountId).get('customAgents') ?? {}) as OffNames;
  const definitionsOf = (accountId: number, chat: {projectId?: string | null}) => usedDefinitions(placesOf(accountId, chat), offOf(accountId));
  const missingAgentText = (id: string) => `This chat runs as the agent ${id.slice(id.indexOf('/') + 1)}, which is gone, turned off or can't be read. Choose an agent again, or No agent, in the composer.`;
  const chatAgentOf = (accountId: number, chat: {projectId?: string | null; runtimeConfig?: Record<string, unknown> | null; trigger?: unknown}): {agent?: ChildAgent; missing?: string} => {
    const trigger = chat.trigger as {type?: string; agent?: ChildAgent} | null | undefined;
    if (trigger?.type === 'subagent') return trigger.agent ? {agent: trigger.agent} : {};
    const id = chat.runtimeConfig?.agent;
    if (typeof id !== 'string') return {};
    const agent = chosenAgent(listDefinitions(placesOf(accountId, chat), offOf(accountId)).agents, id);
    return agent ? {agent} : {missing: id};
  };
  const agents = agentRecords({accountFolder: paths.accountRoot, sharedFolder: () => path.join(daemon.config.controlHome, 'agent-shared', 'agent'), boundary: daemon.boundary}) as
    {read(accountId: number): {replyStyle?: string; cookieBanners?: string; revision?: number}};
  const {agentPromptHooks} = await import('../agent/identity.ts'), identities = new Map<number, ReturnType<typeof agentPromptHooks>>();
  const identityOf = (accountId: number) => {
    let hooks = identities.get(accountId);
    if (!hooks) identities.set(accountId, hooks = agentPromptHooks({accountFile: path.join(paths.accountRoot(accountId), 'agent', 'agent.json'), taskRoot: paths.accountTaskRoot(accountId),
      read: () => {
        const {revision} = agents.read(accountId);
        return typeof revision === 'number' ? {revision} : {};
      }, write: work => daemon.boundary.sync(work)}));
    return hooks;
  };
  // The memory tools on the memory index and the chat's Space (the prompt thread's src/memory/tools.ts), loaded with their first call.
  const {chatMemoryTools} = await import('../memory/tools.ts'), {liveSurfaces} = await import('./ui-attention.ts');
  const coderOf = (accountId: number, chatId: string) => ({
    async start(toolCallId: string, input: {title: string; prompt: string; workingDir?: string | undefined; model?: {provider: string; modelId: string} | undefined}) {
      const {coderChatId} = await import('../engine/coder-reports.ts'), starter = store.get(accountId, chatId) as {model: Selection; cwd?: string; permissionMode?: string; projectId?: string | null};
      const id = coderChatId(accountId, chatId, toolCallId);
      const deep = (bindings.settings(accountId).get('modelCategories') as Record<string, Selection> | undefined)?.deep;
      const policy = projectModelPolicyOf(bindings, accountId, starter.projectId);
      const preferred = [deep, policy?.preferred, starter.model].find(choice => choice && allowsProjectProvider(policy, choice));
      const model = (input.model ? {...input.model, thinkingLevel: 'medium', fastMode: false} : preferred ?? starter.model) as Selection & {provider: string; modelId: string};
      const taskRoot = paths.accountTaskRoot(accountId), starterCwd = starter.cwd && path.resolve(starter.cwd) !== path.resolve(taskRoot) ? starter.cwd : undefined;
      // A chat on an SSH host starts one there: a folder it names is the host's (ssh/identity.ts), never one here.
      const onHost = hostOf(accountId, starter), there = onHost && input.workingDir ? path.posix.resolve(hostFolderOf(onHost, starter.cwd), input.workingDir) : undefined;
      const cwd = onHost && there ? hostIdentity(onHost.hostId, there) : input.workingDir ? path.resolve(input.workingDir) : starterCwd ?? path.join(taskRoot, 'sessions', id);
      let coder = store.get(accountId, id) as {id: string} | undefined;
      if (!coder) {
        coder = store.insert(accountId, {id, title: input.title, harnessId: 'coder', cwd, model,
          ...starter.permissionMode ? {permissionMode: starter.permissionMode} : {}, ...starter.projectId ? {projectId: starter.projectId} : {},
          trigger: {type: 'agent', starterId: chatId, toolCallId, toolCallAt: Date.now()}});
        await server.begin(accountId, coder.id, {role: 'user', content: [{type: 'text', text: input.prompt}], timestamp: Date.now()} as never);
      }
      return {taskId: coder.id, title: input.title, cwd: onHost ? hostFolderOf(onHost, cwd) : cwd, model};
    },
  });
  /** Aux's code namespace (vendor/aux-daemon/namespaces/code.mjs), loaded on first use: what its agent tools and a sub-agent's
   * worktree are made with. */
  type CodeAgent = {agent: {pullRequest: Act; issue: Act; simulator(accountId: number, sessionId: string, input: Record<string, unknown>): Promise<import('../tools/common.ts').ToolResult>}; newBranch(accountId: number, sessionId: string): Promise<unknown>;
    devServer(accountId: number, sessionId: string, input: import('../tools/dev-server.ts').DevServerStart): Promise<import('../tools/dev-server.ts').DevServerAnswer>;
    ownProcess(accountId: number, sessionId: string, pid: number | undefined, folders?: string[]): void; lookAtProcesses(): Promise<void>};
  type Act = (accountId: number, sessionId: string, input: Record<string, unknown>, ask: (reason: string, args: Record<string, unknown>) => Promise<void>) =>
    Promise<{text: string; details?: Record<string, unknown>}>;
  const code = async () => (await (await daemon.api()).warm(['code']), (globalThis as {__auxCode?: CodeAgent}).__auxCode!);
  /** The chat's process groups (its servers are the ones listening in them), for the code namespace. */
  const processesOf = (accountId: number, chatId: string) => ({
    started: (pid: number | undefined, folders?: string[]) => void code().then(module =>
      module.ownProcess(accountId, chatId, pid, folders)).catch(error => daemon.logger.warn('[code] a chat process was not recorded', {error})),
    ending: () => code().then(module => module.lookAtProcesses()).catch(error => daemon.logger.warn('[code] the processes were not looked at', {error})),
  });
  const codeOf = (accountId: number, chatId: string) => ({
    pullRequest: async (input: Record<string, unknown>, ask: Parameters<Act>[3]) => (await code()).agent.pullRequest(accountId, chatId, input, ask),
    simulator: async (input: Record<string, unknown>) => (await code()).agent.simulator(accountId, chatId, input),
    devServer: async (input: import('../tools/dev-server.ts').DevServerStart) => (await code()).devServer(accountId, chatId, input),
    issue: async (input: Record<string, unknown>, ask: Parameters<Act>[3]) => (await code()).agent.issue(accountId, chatId, input, ask),
  });
  const backgroundRuns = new Map<Promise<unknown>, {accountId: number; chatId: string; stop: () => void}>();
  daemon.onStop('coder', async () => {
    for (const {stop} of backgroundRuns.values()) stop();
    await Promise.allSettled(backgroundRuns.keys());
  });
  const checkpointFolder = (accountId: number, chatId: string) => path.join(daemon.data.paths.accountRoot(accountId), 'workflow-checkpoints', chatId);
  const workflowsOf = (accountId: number, chatId: string) => ({
    checkpointDirectory: store.get(accountId, chatId)?.incognito ? undefined : checkpointFolder(accountId, chatId),
    closing: () => daemon.shuttingDown,
    start: async ({runId, index, taskId, prompt, label, model, schema}: Parameters<import('../engine/workflow.ts').WorkflowHost['start']>[0]) =>
      (await subagents.spawn(accountId, chatId, `${runId}:${index}`, {description: label, prompt, ...model ? {model} : {}, background: true, workflowRunId: runId,
        ...taskId ? {workflowTaskId: taskId} : {}, ...schema ? {structuredSchema: schema} : {}})).taskId,
    resume: async ({runId, taskId, prompt, schema}: {runId: string; taskId: string; prompt: string; schema?: Record<string, unknown> | undefined}) => {
      const child = store.get(accountId, taskId) as {id: string; status?: string; parentId?: string | null; trigger?: Record<string, unknown> | null; toolState?: Record<string, unknown> | null} | undefined;
      if (!child || child.parentId !== chatId || child.trigger?.workflowRunId !== runId) {
        throw new Error(`Invalid workflow worker task_id: ${taskId}`);
      }
      if (child.status === 'running') throw new Error(`Worker ${taskId} is still running.`);
      if (child.status === 'suspended') throw new Error(`Worker ${taskId} is waiting on a pending request.`);
      const prevSchema = child.trigger?.structuredSchema;
      const schemaChanged = JSON.stringify(prevSchema ?? null) !== JSON.stringify(schema ?? null);
      const nextTrigger = {...(child.trigger ?? {})};
      if (schema !== undefined) nextTrigger.structuredSchema = schema;
      else delete nextTrigger.structuredSchema;
      const nextToolState = {...(child.toolState ?? {})};
      delete nextToolState.structured;
      store.update(accountId, taskId, {trigger: nextTrigger, toolState: nextToolState});
      if (schemaChanged) await server.reloadLoadedAgentSession(accountId, taskId);
      await server.begin(accountId, taskId, {role: 'user', content: [{type: 'text', text: prompt}], timestamp: Date.now()} as never);
    },
    complete: async ({prompt, system, model, schema, signal}: import('../engine/workflow.ts').LlmCompleteInput) => {
      const {retryOneShot} = await import('../models/one-shot.ts');
      const parentChat = store.get(accountId, chatId) as {projectId?: string | null; model?: {provider?: string; modelId?: string}} | undefined;
      const fallbackSelection = parentChat?.model?.provider && parentChat.model.modelId
        ? {provider: parentChat.model.provider, modelId: parentChat.model.modelId}
        : (selectProjectModel(bindings, accountId, parentChat?.projectId) as {provider: string; modelId: string});
      const chosen = model ?? fallbackSelection;
      if (!chosen?.provider || !chosen.modelId) throw new Error('No model available for workflow llm() call.');
      const policy = projectModelPolicyOf(bindings, accountId, parentChat?.projectId);
      requireProjectProvider(policy, chosen);
      const reply = await retryOneShot(models(accountId) as never, chosen, {
        system: system?.trim() || 'Answer directly, accurately, and concisely.',
        text: prompt,
        maxTokens: null,
        reasoning: 'low',
        signal,
        cacheScope: `workflow-llm:${accountId}:${chatId}`,
        ...(schema ? {responseSchema: {name: 'workflow_output', schema, strict: false}} : {}),
      } as Parameters<typeof retryOneShot>[2]);
      if (reply.stopReason === 'error' || reply.stopReason === 'aborted') {
        throw new Error(reply.errorMessage || 'Workflow llm() call failed.');
      }
      return {text: reply.text};
    },
    async recover({runId, taskId}: {runId: string; taskId: string}) {
      const child = store.get(accountId, taskId) as {status?: string; parentId?: string; trigger?: {workflowRunId?: string}} | undefined;
      if (child?.parentId !== chatId || child.trigger?.workflowRunId !== runId || child.status !== 'idle') return undefined;
      const rows = await store.listAllMessageRows(accountId, taskId);
      const final = rows.findLast(row => row.msg.role === 'assistant')?.msg;
      if (!final || final.stopReason === 'aborted' || final.stopReason === 'error' || final.stopReason === 'toolUse') return undefined;
      return subagents.resultOf(accountId, taskId);
    },
    structured: (taskId: string) => {
      const state = (store.get(accountId, taskId) as {toolState?: {structured?: {value: unknown}} | null} | undefined)?.toolState;
      return state?.structured;
    },
    settle: (taskId: string, signal: AbortSignal) => subagents.settle(accountId, taskId, signal),
    // A child is answering once its model's first event arrived or Aux is waiting out a retry, not only once a reply is
    // written: a long first reply, a 429's wait or a slow local model is not a silent child.
    answered: async (taskId: string) => await server.heardFromModel(accountId, taskId) || (await store.listAllMessageRows(accountId, taskId)).some(row => (row.msg as {role?: string}).role === 'assistant'),
    stop: (taskId: string) => server.abort(accountId, taskId, () => {}),
    approval: (taskId: string, pending: {requestId: string}, options: {ask?: import('../engine/workflow.ts').AskParent | undefined; signal: AbortSignal}) =>
      subagents.relayApproval(accountId, chatId, taskId, pending.requestId, options),
    notify: (text: string, details: Record<string, unknown>) => server.steer(accountId, chatId, {role: 'system-message', kind: 'workflow', content: text, metadata: details, timestamp: Date.now()} as never),
    track(run: () => Promise<unknown>, stop: () => void) {
      if (daemon.shuttingDown) return false;
      const kept: Promise<unknown> = daemon.boundary.awaited(run).catch(error => daemon.logger.warn('[Workflow] A background run failed', {error})).finally(() => backgroundRuns.delete(kept));
      backgroundRuns.set(kept, {accountId, chatId, stop});
      return true;
    },
    remember(runId: string, run: import('../engine/workflow.ts').SavedWorkflow | undefined) {
      const chat = store.get(accountId, chatId) as {toolState?: {coder?: {workflows?: Record<string, unknown>}} | null} | undefined;
      if (!chat) return;
      const toolState = chat.toolState ?? {}, coder = toolState.coder ?? {}, workflows = {...coder.workflows};
      if (run) workflows[runId] = {...run, taskIds: [...run.taskIds]};
      else delete workflows[runId];
      store.update(accountId, chatId, {toolState: {...toolState, coder: {...coder, workflows}}});
    },
  });
  const resumeWorkflowCheckpoint = async (accountId: number, chatId: string, checkpoint: RestartCheckpoint) => {
    const chat = store.get(accountId, chatId) as {incognito?: boolean; archivedAt?: Date | null} | undefined;
    if (!chat || chat.incognito || chat.archivedAt || daemon.shuttingDown) return;
    const [{runWorkflow}, {checkpointedScript}] = await Promise.all([import('../engine/workflow.ts'), import('../engine/workflow-checkpoint.ts')]);
    const host = {...workflowsOf(accountId, chatId), taskDir: ensureTaskFolder(daemon, accountId, chatId), write: <R>(work: () => R) => daemon.boundary.sync(work)};
    const input = checkpointedScript(checkpointFolder(accountId, chatId), checkpoint);
    await runWorkflow(host, {...input, background: true});
  };
  const {createHistorySearch} = await import('../history/search.ts'), history = createHistorySearch(daemon, bindings, {now: () => historyClock?.() ?? Date.now()});
  /** The recorded runs' clock, set while `runSeeded` runs. */
  let historyClock: (() => number) | undefined;
  let historyStandIn: ((params: Record<string, unknown>) => Promise<never[]>) | undefined;
  const historyOf = (accountId: number, chatId: string) => ({
    search: (input: Record<string, unknown>, options?: {maxBytes?: number}) => history.search(accountId, input, async params => {
      if (historyStandIn) return historyStandIn(params);
      const binding = (store.get(accountId, chatId) as {browserBinding?: {profileId?: string; browserMode?: 'default' | 'incognito'} | null} | undefined)?.browserBinding;
      if (!binding?.profileId) throw new Error('The original browser profile extension is not connected');
      const reply = await (await daemon.bridge.instance()).sendCommandToExtension({method: 'Aux.searchHistory', params}, {accountId, profileId: binding.profileId, browserMode: binding.browserMode ?? 'default'});
      return ((reply as {items?: never[]} | undefined)?.items ?? []) as never;
    }, options),
    read: (input: Record<string, unknown>, options?: {maxBytes?: number}) => history.read(accountId, input, options),
  });
  const messagingOf = (accountId: number, chatId: string) => {
    type Row = {id: string; title?: string | null; status?: string; projectId?: string | null; parentId?: string | null; incognito?: boolean; ephemeral?: boolean;
      archivedAt?: unknown; updatedAt?: Date | string; trigger?: {type?: string; starterId?: string; readOnly?: boolean} | null; permissionMode?: string; toolState?: unknown};
    const get = (id: string) => store.get(accountId, id) as Row | undefined, self = () => get(chatId)!;
    const sql = () => bindings.stateDb(accountId).$client;
    const messageable = (row: Row | undefined): row is Row => !!row && !row.ephemeral && !row.archivedAt && row.trigger?.type !== 'onboarding';
    /** Chats of the same Project, the parent and the children (by parent or by starter). */
    const related = (includeSubagents: boolean) => {
      const me = self(), ids = new Set<string>();
      if (me.projectId) for (const {id} of sql().prepare('SELECT id FROM sessions WHERE project_id = ?').all(me.projectId) as {id: string}[]) ids.add(id);
      if (me.parentId) ids.add(me.parentId);
      for (const {id, trigger} of sql().prepare('SELECT id, trigger FROM sessions WHERE parent_id = ? OR json_extract(trigger, \'$.starterId\') = ?').all(chatId, chatId) as {id: string; trigger: string | null}[])
        if (includeSubagents || (JSON.parse(trigger ?? 'null') as {type?: string} | null)?.type !== 'subagent') ids.add(id);
      ids.delete(chatId);
      return [...ids].map(get).filter(messageable);
    };
    return {
      peers: () => related(false).filter(row => row.status === 'running' || row.status === 'suspended' || Date.now() - new Date(row.updatedAt ?? 0).getTime() < 30 * 60_000)
        .map(row => ({id: row.id, title: row.title ?? '', status: row.status ?? 'idle'})),
      delegator: () => self().trigger?.starterId ?? (self().trigger?.type === 'subagent' ? self().parentId ?? undefined : undefined),
      reachable: (id: string) => related(true).find(row => row.id === id),
      readOnlyChild: () => self().trigger?.type === 'subagent' && self().trigger?.readOnly === true,
      parentId: () => self().parentId,
      async send(recipientId: string, text: string) {
        const me = self(), recipient = get(recipientId)!, {wrapAgentMessage} = await import('../engine/agent-message.ts');
        const started = recipient.parentId === chatId || recipient.trigger?.starterId === chatId, startedBy = me.parentId === recipientId || me.trigger?.starterId === recipientId;
        const relation = started ? 'parent' : startedBy ? 'subagent' : undefined;
        const swarmSender = swarmHosts.get(daemon)?.memberOf(accountId, chatId);
        const message = {role: 'system-message', kind: 'agent_message', timestamp: Date.now(),
          content: wrapAgentMessage({from: chatId, title: me.title, relation, text}),
          metadata: {fromSessionId: chatId, fromTitle: me.title ?? '', text,
            ...relation ? {relation} : {},
            ...swarmSender ? {fromName: swarmSender.member.name, swarmId: swarmSender.board.meta.id, ...swarmSender.board.meta.title ? {swarmTitle: swarmSender.board.meta.title} : {}} : {},
            ...startedBy ? {report: 'message'} : {}, ...started ? {requestId: randomUUID()} : {}}};
        if (recipient.status === 'suspended') {
          await server.queue(accountId, recipientId, message as never);
          return 'waiting' as const;
        }
        if (recipient.status === 'running') {
          await server.steer(accountId, recipientId, message as never);
          return 'steered' as const;
        }
        await server.steer(accountId, recipientId, message as never);
        return 'woke' as const;
      },
    };
  };
  const routineRuntime = (await import('./routines.ts')).routineStore(daemon, bindings);
  const routinesOf = (accountId: number, chatId: string) => {
    const routines = routineRuntime.store;
    return {
      get: (id: string, projectId: string | null | undefined) => {
        const chat = store.get(accountId, chatId);
        if (!chat || sessionSpace(daemon, accountId, chat)?.hasRoutine(id) === false) return undefined;
        return routines.getRoutine(accountId, id, {projectId});
      },
      create: (fields: Record<string, unknown>) => routines.createRoutine(accountId, fields),
      update: (id: string, changes: Record<string, unknown>) => routines.updateRoutine(accountId, id, changes),
      remove: (id: string) => routines.deleteRoutine(accountId, id),
      accessMode: (asked: string | undefined, kept: string | undefined, ownerAllowed?: boolean) => routines.agentAccessMode(accountId, chatId, asked, kept, ownerAllowed === true) as string,
      lastUserMessage: async () => (await store.listAllMessageRows(accountId, chatId) as {id: string; msg: {role?: string}}[]).findLast(row => row.msg.role === 'user'),
      notifyParent: (text: string) => routineRuntime.notifyRoutineParent(accountId, store.get(accountId, chatId) as never, text),
    };
  };
  const notificationsOf = (accountId: number, chatId: string) => {
    type Row = {routineId?: string | null; trigger?: {type?: string; routineId?: string} | null; browserBinding?: {profileId?: string; browserMode?: string; windowId?: number} | null};
    const row = () => store.get(accountId, chatId) as Row | undefined;
    const routinePolicy = async () => {
      const chat = row(), routines = new Set<string>();
      if (chat?.routineId) routines.add(chat.routineId);
      if (chat?.trigger?.type === 'standalone-routine' && chat.trigger.routineId) routines.add(chat.trigger.routineId);
      // The latest turn's input: with no user message in it, each routine notification it holds names its routine.
      const rows = (await store.listAllMessageRows(accountId, chatId)).map(entry => entry.msg as {role?: string; event?: string; kind?: string; metadata?: {routineId?: string}});
      const turn = rows.slice(rows.findLastIndex(entry => entry.role === 'turn-lifecycle' && entry.event === 'started') + 1);
      const input = turn.slice(0, Math.max(0, turn.findIndex(entry => entry.role === 'assistant')) || turn.length);
      if (!input.some(entry => entry.role === 'user')) for (const entry of input) if (entry.role === 'system-message' && entry.kind === 'routine_notification' && entry.metadata?.routineId) routines.add(entry.metadata.routineId);
      if (!routines.size) return {isRoutine: false, enabled: true};
      if ((bindings.settings(accountId).get('agentTaskNotifications') as {routineCompletions?: boolean} | undefined)?.routineCompletions !== true) return {isRoutine: true, enabled: false};
      const {routineStore} = await import('./routines.ts'), get = routineStore(daemon, bindings).store.getRoutine;
      return {isRoutine: true, enabled: [...routines].every(id => get(accountId, id)?.sessionConfig?.notificationsEnabled !== false)};
    };
    return {
      routinePolicy,
      routineAllowed: async () => (await routinePolicy()).enabled,
      viewing() {
        return liveSurfaces(daemon, accountId).some(entry => entry.sessionId === chatId && entry.visible && (entry.engaged ?? entry.focused));
      },
      async show(params: {title: string; message: string}) {
        const binding = row()?.browserBinding;
        const route = {accountId, profileId: binding?.profileId ?? '', browserMode: (binding?.browserMode ?? 'default') as 'default', ...Number.isInteger(binding?.windowId) ? {windowId: binding!.windowId} : {}};
        return await daemon.bridge.runCommand({method: 'Aux.showNotification', params}, route as never) as {notificationId?: string};
      },
    };
  };
  const commands = new Set<Launched>();
  const commandLauncher: Launcher = (file, args, options) => {
    const launched = (daemon.launcher ?? directLauncher)(file, args, options);
    commands.add(launched);
    void launched.done.finally(() => commands.delete(launched));
    return launched;
  };
  daemon.onStop('commands', async () => {
    for (const command of commands) command.kill('SIGKILL');
    await Promise.allSettled([...commands].map(command => command.done));
  });
  const prepareModelImage = createModelImagePreparer({launcher: commandLauncher, cacheDir: path.join(daemon.config.controlHome, 'cache', 'model-images')});
  const background = new Map<string, import('../tools/processes.ts').BackgroundProcesses>();
  const backgroundOf = (accountId: number, chatId: string) => {
    const id = `${accountId}:${chatId}`;
    let made = background.get(id);
    if (!made) background.set(id, made = createBackgroundProcesses({taskDir: path.join(paths.accountTaskRoot(accountId), 'sessions', chatId), write: work => daemon.boundary.sync(work),
      deliver: async text => {
        const message = {role: 'system-message', kind: 'background_process', content: text, timestamp: Date.now()};
        const status = (store.get(accountId, chatId) as {status?: string} | undefined)?.status;
        if (status === 'interrupted' || status === 'aborted' || status === 'errored') return void store.appendMessage(accountId, chatId, message as never);
        await server.steer(accountId, chatId, message as never);
      }}));
    return made;
  };
  const stopBackground = (accountId: number, chatId: string) => {
    const id = `${accountId}:${chatId}`, made = background.get(id);
    background.delete(id);
    return made?.stopAll();
  };
  /** Each coding chat's automations: in its `tool_state.coder`, armed here, a run steered into the chat. */
  const codingOf = (accountId: number, chatId: string) => ((store.get(accountId, chatId) as {toolState?: {coder?: Coding} | null} | undefined)?.toolState?.coder);
  const automations = createAutomations({
    read: codingOf,
    save: (accountId, chatId, change) => {
      const chat = store.get(accountId, chatId) as {toolState?: Record<string, unknown> | null} | undefined;
      if (chat) store.update(accountId, chatId, {toolState: {...chat.toolState, coder: change(codingOf(accountId, chatId) ?? {})}});
    },
    deliver: (accountId, chatId, {kind, text, metadata}) => server.steer(accountId, chatId, {role: 'system-message', kind, content: text, metadata, timestamp: Date.now()} as never)
      .catch(error => {
        daemon.logger.warn('[Automations] The run could not be sent', {accountId, sessionId: chatId, error});
        throw error;
      }),
    // The runs still among the chat's steering messages: the live session's, else the chat's stored queue.
    waiting: async (accountId, chatId) => {
      const agent = await server.getLoadedAgent(accountId, chatId)?.catch(() => undefined) as {steeringMessages?: unknown[]} | undefined;
      const queued = agent?.steeringMessages ?? (store.get(accountId, chatId) as {steeringMessages?: unknown[] | null} | undefined)?.steeringMessages ?? [];
      return queued.flatMap(message => {
        const {kind, metadata} = message as {kind?: string; metadata?: {automationIds?: string[]}};
        return kind === 'automation_run' ? metadata?.automationIds ?? [] : [];
      });
    },
  });
  automationRegistry.set(daemon, automations);
  daemon.onStop('coder', async () => automations.stopAll());
  daemon.onStop('coder', async () => void await Promise.allSettled([...background.keys()].map(id => {
    const [accountId, chatId] = [Number(id.slice(0, id.indexOf(':'))), id.slice(id.indexOf(':') + 1)];
    return stopBackground(accountId, chatId);
  })));
  const stopCoderWork = async (accountId: number, chatIds?: readonly string[], {clearSaved = false}: {clearSaved?: boolean} = {}) => {
    const mine = (owner: number, chatId: string) => owner === accountId && (!chatIds || chatIds.includes(chatId));
    for (const chatId of chatIds ?? automations.armedChats(accountId)) automations.stopChat(accountId, chatId, {clearSaved});
    const processes = [...background.keys()].map(id => [Number(id.slice(0, id.indexOf(':'))), id.slice(id.indexOf(':') + 1)] as const).filter(([owner, chatId]) => mine(owner, chatId))
      .map(([owner, chatId]) => stopBackground(owner, chatId));
    const runs = [...backgroundRuns].filter(([, run]) => mine(run.accountId, run.chatId)).map(([kept, run]) => (run.stop(), kept));
    await Promise.allSettled([...processes, ...runs]);
  };
  /** A chat and its descendants (its lineage), for an archive or a delete. */
  const lineage = (accountId: number, chatId: string) => {
    const ids = [chatId], sql = bindings.stateDb(accountId).$client;
    for (let index = 0; index < ids.length; index++) for (const {id} of sql.prepare('SELECT id FROM sessions WHERE parent_id = ?').all(ids[index]!) as {id: string}[]) if (!ids.includes(id)) ids.push(id);
    return ids;
  };
  coderStops.set(daemon, stopCoderWork);
  const providerCli = () => import('./models.ts').then(models => models.providerCli(daemon));
  daemon.bus.on('session:deleted', ({data}: {data?: {accountId?: number; sessionId?: string}}) => {
    if (data?.accountId === undefined || !data.sessionId) return;
    const {accountId, sessionId} = data;
    const ids = lineage(accountId, sessionId);
    // Every CLI's session of the deleted chats goes, with its run folder (Grok's and Pi's transcripts live there).
    const gone = ids.filter(id => !store.get(accountId, id));
    if (gone.length) void providerCli().then(cli => cli.forgetChats(gone)).catch(error => daemon.logger.warn('[provider-cli] a deleted chat\'s CLI sessions were not removed', {error}));
    void stopCoderWork(accountId, ids, {clearSaved: true}).then(() => {
      for (const id of ids) if (!store.get(accountId, id) && /^[A-Za-z0-9_-]{1,128}$/.test(id))
        daemon.boundary.sync(() => rmSync(checkpointFolder(accountId, id), {recursive: true, force: true}));
    }).catch(error => daemon.logger.warn('[Workflow] Chat cleanup could not settle workflow state', {error}));
  });
  daemon.bus.on('session:updated', ({data}: {data?: {accountId?: number; sessionId?: string; session?: {archivedAt?: unknown} | null}}) => {
    if (data?.accountId === undefined || !data.sessionId || !data.session?.archivedAt) return;
    void stopCoderWork(data.accountId, lineage(data.accountId, data.sessionId), {clearSaved: true});
  });
  if (!startupPruned.has(daemon) && (await import('../native.ts')).nativeBinding()) {
    startupPruned.add(daemon);
    if (existsSync(path.join(daemon.config.controlHome, 'cache', 'dev-servers.json')))
      void code().catch(error => daemon.logger.warn('[code] dev servers left running were not ended', {error}));
    void pruneAtStart().catch(error => daemon.logger.warn('[provider-cli] kept CLI sessions were not pruned', {error}));
  }
  /** The CLI sessions and run folders of chats deleted while Aux was not running go. Only when every account's chats could be
   * read: a list that missed one would take its chats' sessions too. An account whose state file is not there (missing, or
   * being restored) skips the prune, which never opens a state file that isn't there (opening one creates it). */
  async function pruneAtStart() {
    const accounts = daemon.data.accounts.allAccountIds();
    if (!accounts.every(accountId => existsSync(daemon.data.paths.stateDb(accountId)))) return;
    const live = accounts.flatMap(accountId => (bindings.stateDb(accountId).$client.prepare('SELECT id FROM sessions').all() as {id: string}[]).map(row => row.id));
    await (await providerCli()).keepChats(live);
    const worksIn = new Set(accounts.flatMap(accountId => (bindings.stateDb(accountId).$client.prepare('SELECT cwd FROM sessions').all() as {cwd: string}[]).map(row => row.cwd)));
    const swept = (await import('./chat-folders.ts')).chatFolders(daemon, bindings).sweep(worksIn);
    if (swept.length) daemon.logger.info('[chat-folders] empty chat folders removed', {count: swept.length});
  }
  // "Forget" (sign-out and removal): the account's coding work, its saved automations kept.
  (await import('../startup/accounts.ts')).accountBootstrap(daemon).onForget('coding work', accountId => stopCoderWork(accountId));
  const execSessions = new Set<{terminateAll(): Promise<void>}>();
  daemon.onStop('exec', async () => void await Promise.allSettled([...execSessions].map(sessions => sessions.terminateAll())));
  // A page video still recording when the daemon stops ends unsaved: its ffmpeg stopped, its working folder removed.
  daemon.onStop('exec', async () => void await (await import('../browse/video.ts')).discardAllVideos());
  // A search read in a background tab ends with the daemon, and its tab is closed (tools/rendered-search.ts).
  daemon.onStop('exec', async () => void await (await import('../tools/rendered-search.ts')).closeRenderedSearches());
  const computer = await (await import('../computer/tools.ts')).computerTools(daemon, bindings, {
    abort: (accountId, chatId, stopStored) => server.abort(accountId, chatId, stopStored),
    steer: (accountId, chatId, message) => server.steer(accountId, chatId, message as never),
    isAttended: (accountId, chatId) => notificationsOf(accountId, chatId).viewing(),
    isRunning: (accountId, chatId) => server.isRunning(accountId, chatId),
    fromPhone: async (accountId, chatId) => {
      if (notificationsOf(accountId, chatId).viewing()) return false;
      const rows = await store.listAllMessageRows(accountId, chatId) as {msg: {role?: string; timestamp?: unknown}}[];
      return (await import('../remote/phone-messages.ts')).fromPhone(accountId, chatId, rows.findLast(row => row.msg.role === 'user')?.msg.timestamp);
    },
  });
  const openRepls = new Map<string, {accountId: number; chatId: string; repl: import('../repl/chat-host.ts').ChatRepl}>();
  replsOf.set(daemon, openRepls);
  const releaseIdle = async (accountId: number, chatId: string, targetId: string) => {
    for (const entry of [...openRepls.values()]) {
      if (entry.accountId !== accountId || entry.chatId === chatId || server.isRunning(accountId, entry.chatId)) continue;
      await entry.repl.releasePage(targetId).catch(() => false);
    }
  };
  const memoryToolsOf = (accountId: number, chatId: string) => chatMemoryTools(daemon, bindings, {accountId, session: () => store.get(accountId, chatId) as never});
  const mcp = await (await import('./mcp.ts')).mcpRuntime(daemon, bindings) as Awaited<ReturnType<typeof import('./mcp.ts')['mcpRuntime']>> & {
    instructions?(accountId: number, chat: unknown): string;
    instructionsKey?(accountId: number, chat?: unknown): string;
  };
  /** The chats above one, nearest first, at most 16 deep (a sub-agent's parent and so on). */
  const ancestorsOf = (accountId: number, parentId: string | null | undefined) => {
    const found: {routineId?: string | null; trigger?: {type?: string; headless?: boolean} | null}[] = [];
    for (let id = parentId; id && found.length < 16;) {
      const row = store.get(accountId, id) as {parentId?: string | null; routineId?: string | null; trigger?: {type?: string; headless?: boolean} | null} | undefined;
      if (!row) break;
      found.push(row);
      id = row.parentId;
    }
    return found;
  };
  // An SSH Project's chats work in its folder on the host (ssh/remote-workspace.ts), and their prompt reads its files there;
  // a host that can't be reached leaves those out, and the chat's first tool call says why.
  // A Project is on its host once its folder is the host's (an older one keeps Aux's empty folder until code-ssh.mjs moves it).
  const hostOf = (accountId: number, chat: {projectId?: string | null}) =>
    chat.projectId ? sshRuntime(daemon).workspaceFor(accountId, projects.get(accountId, chat.projectId) as {id: string; workspacePath?: string} | undefined) : undefined;
  const hostFileReader = (accountId: number, chat: {projectId?: string | null}) => {
    const remote = hostOf(accountId, chat);
    return remote && (async (file: string) => {
      try {
        return (await remote.files.stat(file))?.type === 'file' ? (await remote.files.read(file)).toString('utf8') : undefined;
      } catch {
        return undefined;
      }
    });
  };
  /** The skills in an SSH Project's `.agents/skills` on its host; none when it can't be reached (the prompt goes on without them). */
  const hostSkillsReader = (accountId: number, chat: {projectId?: string | null}) => {
    const remote = hostOf(accountId, chat);
    return remote && (async () => {
      const root = path.join(remote.folder, '.agents', 'skills');
      try {
        const {skills, stamp} = await hostAgentFilesOf(remote);
        return {root, files: skills, stamp};
      } catch {
        return {root, files: [], stamp: 'unreachable'};
      }
    });
  };
  const {createChatSecretStores} = await import('../engine/secret-request.ts');
  const chatSecrets = createChatSecretStores();
  const toolsetOf = (accountId: number, chat: Parameters<typeof chatToolset>[0], live = false) => chatToolset(chat, {
    chatSecrets: live ? chatSecrets : undefined,
    remote: hostOf(accountId, chat as {projectId?: string | null}),
    ancestors: () => ancestorsOf(accountId, chat.parentId),
    mcpTools: context => mcp.tools(accountId, context) as never,
    projectMcpOff: () => chat.projectId ? ((bindings.settings(accountId).get('projectMcpOff') ?? {}) as Record<string, string[]>)[chat.projectId] ?? [] : [],
    controlHome: daemon.config.controlHome, taskHome: daemon.config.taskHome, daemonPort: daemon.port, accountRoot: paths.accountTaskRoot(accountId),
    accountPermission: bindings.settings(accountId).get('permission') as never,
    // Exact commands approved for a Project: read live, so one removed in Settings asks again at once.
    accountRules: {
      approved: () => ((bindings.settings(accountId).get('permission') ?? {}) as PermissionConfig).rules?.approved ?? [],
      approve: rule => void bindings.settings(accountId).setAsync('permission', value => withApproved(value as PermissionConfig | undefined, rule)),
      projectName: id => (projects.get(accountId, id) as {name?: string} | undefined)?.name,
    },
    saveToolState: changed => void store.update(accountId, chat.id, {toolState: {...(store.get(accountId, chat.id) as {toolState?: object | null} | undefined)?.toolState, ...changed}}),
    savePermission: permission => void store.update(accountId, chat.id, {permission}), accountId,
    database: () => daemon.data.stateSqlite(accountId),
    visibleSessionIds: () => sessionSpace(daemon, accountId, chat)?.ids(),
    braveKey: () => models(accountId).getApiKeyForProvider('brave-search'),
    resolveSecretReference: async reference => (await (await import('../secret-references.ts')).secretReferences(daemon)).resolveValue(reference),
    images: {available: () => models(accountId).hasImageProvider(), resolve: () => models(accountId).resolveImageModel()},
    ...daemon.searchBases ? {searchBases: daemon.searchBases} : {},
    ...daemon.searchRenderWaitMs ? {searchRenderWaitMs: daemon.searchRenderWaitMs} : {},
    notifications: notificationsOf(accountId, chat.id),
    deskNote: async (request, signal) => {
      const current = store.get(accountId, chat.id) as {browserBinding?: {profileId?: string; browserMode?: string}; runtimeConfig?: {deskContext?: string}} | undefined;
      const profileId = (chat.browserBinding as {profileId?: string})?.profileId;
      if (!profileId || current?.browserBinding?.profileId !== profileId || (current.browserBinding.browserMode ?? 'default') !== 'default' ||
          current.runtimeConfig?.deskContext !== request.context) {
        throw new Error('The browser profile or Desk attached to this chat changed.');
      }
      const latest = store.getLatestTurn(accountId, chat.id);
      const params = {...request, ...chatOwner(daemon, accountId, current), session: chat.id, turn: latest?.finishedAt ? undefined : latest?.turnId};
      return daemon.bridge.runCommand({method: 'Aux.deskNote', params}, {accountId, profileId, browserMode: 'default'}, signal ? {signal} : {});
    },
    widgets: async () => (await import('./widgets.ts')).widgets(daemon, bindings),
    routines: routinesOf(accountId, chat.id),
    messaging: messagingOf(accountId, chat.id),
    coder: coderOf(accountId, chat.id),
    code: codeOf(accountId, chat.id),
    workflows: workflowsOf(accountId, chat.id),
    history: historyOf(accountId, chat.id),
    write: work => daemon.boundary.sync(work), awaited: work => daemon.boundary.awaited(work), stream: open => daemon.boundary.outputStream(open),
    launcher: commandLauncher, prepareImage: prepareModelImage, ownProcess: processesOf(accountId, chat.id).started, execSessions, computerTools: context => computer.forChat(context), forgetComputerSeen: () => computer.forgetSeen(accountId, chat.id), background: backgroundOf(accountId, chat.id), ...chat.harnessId === 'coder' ? {automations: automations.tools(accountId, chat.id)} : {}, timeZone: () => String(bindings.settings(accountId).get('timezone') ?? Intl.DateTimeFormat().resolvedOptions().timeZone),
    // A chat with no window of its own (a routine's run, a paired channel chat): its signed-in reads take the cookies from its
    // profile, else the account's connected one, through a task with no window (`Aux.fetchCookies` needs none).
    profileCookies: async (url, crossSite) => {
      const bound = (store.get(accountId, chat.id) as {browserBinding?: {profileId?: string} | null} | undefined)?.browserBinding?.profileId;
      const profileId = bound ?? daemon.bridge.listConnectedProfiles(accountId)[0]?.profileId;
      if (!profileId) throw new Error('No browser profile of this account is open, so this chat cannot read signed in. Open Aux and try again.');
      const {createBoundCdp} = await import('../browser/bound-actions.ts');
      const task = await createBoundCdp({bridge: daemon.bridge, registry: daemon.data.accounts, chat: () => store.get(accountId, chat.id) as never, accountId, profileId, chatId: chat.id});
      try {
        return await task.cookiesFor(url, crossSite);
      } finally {
        await Promise.resolve(task.close()).catch(() => undefined);
      }
    },
    openRepl: async (confirm, extras) => {
      const key = `${accountId}:${chat.id}`, repl = await (await import('../repl/chat-host.ts')).openChatRepl(daemon, store as never, accountId, chat.id,
        path.join(paths.accountTaskRoot(accountId), 'sessions', chat.id), {confirm, ...extras, releaseIdle: targetId => releaseIdle(accountId, chat.id, targetId)});
      openRepls.set(key, {accountId, chatId: chat.id, repl});
      const dispose = repl.dispose;
      return Object.assign(repl, {dispose: async () => {
        if (openRepls.get(key)?.repl === repl) openRepls.delete(key);
        await dispose();
      }});
    },
    memoryTools: permit => memoryToolsOf(accountId, chat.id)(permit) as never,
    customAgents: {choices: subagentChoices(definitionsOf(accountId, chat as never).agents).map(({name, description}) => ({name, description})), ...(({agent, missing}) => ({tools: missing ? [] : agent?.tools, rules: agent?.rules}))(chatAgentOf(accountId, chat as never))},
    readChat: input => chatReferencesOf(daemon, bindings).read(accountId, chat.id, input),
    // Settings from a chat (agent/settings-control.ts): the browser's settings in the chat's own profile, else the account's open one.
    settings: () => settingsControl(daemon, accountId, () => (store.get(accountId, chat.id) as {browserBinding?: {profileId?: string} | null} | undefined)?.browserBinding?.profileId
      ?? daemon.bridge.listConnectedProfiles(accountId)[0]?.profileId, sessionSpace(daemon, accountId, chat)),
    feedback: report => sendFeedback(report, {version: daemon.config.version,
      signedIn: daemon.data.accounts.getSession(accountId) ? form => cloudAccount(daemon, bindings).authenticatedFetch(accountId, 'POST', '/feedback', {body: form}) : undefined,
      anonymous: form => serviceFetch(`${SERVICE_API}/feedback`, {method: 'POST', body: form, redirect: 'error'})}),
    subagents: {
      spawn: (toolCallId, input) => subagents.spawn(accountId, chat.id, toolCallId, input),
      wait: (ids, signal) => subagents.wait(accountId, chat.id, ids, signal),
      status: taskId => subagents.status(accountId, chat.id, taskId),
      cancel: taskId => subagents.cancel(accountId, chat.id, taskId),
      resume: (taskId, prompt) => subagents.resume(accountId, chat.id, taskId, prompt),
      listModels: (query, limit) => subagents.listModels(accountId, store.get(accountId, chat.id) as never, query, limit),
      pendingApproval: (taskId, requestId) => subagents.pendingApproval(accountId, chat.id, taskId, requestId),
      forwardVerdict: (taskId, toolCallId, suspensionId, verdict) => subagents.forwardVerdict(accountId, taskId, toolCallId, suspensionId, verdict),
      pendingQuestion: (taskId, requestId) => subagents.pendingQuestion(accountId, chat.id, taskId, requestId),
      settled: (taskId, requestId, signal) => subagents.settled(accountId, taskId, requestId, signal),
      forwardAnswers: (taskId, toolCallId, suspensionId, answers, from) => subagents.forwardAnswers(accountId, taskId, toolCallId, suspensionId, answers, from),
    },
    ...({onCanvasUpdated: (event: Record<string, unknown>) => void daemon.bus.emit('session:canvas-updated', {...event}).catch(() => undefined)} as Record<string, unknown>),
  });
  const chatStore = store;
  const [{createAlerts}, {completionSounds}, {createRemotePush}, {remoteControl}, {cloudAccount}, {daemonMacPresence}] = await Promise.all([import('../engine/alerts.ts'),
    import('../agent/completion-sound.ts'), import('../remote/push.ts'), import('./remote-control.ts'), import('../auth/cloud.ts'), import('../lifecycle/mac-presence.ts')]);
  const sounds = completionSounds(accountId => path.join(paths.accountRoot(accountId), 'sounds'), work => daemon.boundary.sync(work));
  const foreground = (accountId: number, chatId: string) => notificationsOf(accountId, chatId).viewing();
  // The Remote Control switch and the cloud account are looked up when a push goes, never while the server loads.
  const remote = () => remoteControl(daemon, bindings);
  const notificationWork = backgroundWriters(daemon), alerts = createAlerts({
    chat: (accountId, chatId) => store.get(accountId, chatId) as never,
    preferences: accountId => (bindings.settings(accountId).get('agentTaskNotifications') ?? {}) as never,
    sound(accountId) {
      const setting = bindings.settings(accountId).get('completionSound') as {enabled?: boolean} | undefined, custom = sounds.read(accountId, setting);
      return {enabled: setting?.enabled !== false, custom: custom && {mimeType: custom.mimeType, data: custom.data}};
    },
    connected: accountId => daemon.bridge.status({accountId} as never).connected,
    foreground,
    attentionCue: (accountId, chatId, kind, detail) => chatStore.auxAttentionCue(accountId, chatId, kind, detail),
    routinePolicy: (accountId, chat) => notificationsOf(accountId, chat.id).routinePolicy(),
    command: (method, params, route) => daemon.bridge.runCommand({method, params}, route as never),
    currentWindow: async (accountId, profileId) => (await (await import('../browser/cli-binding.ts')).cliBinding(daemon).resolveCliBrowserBinding(accountId, profileId)).windowId,
    // Kept as a shown alert is (the worker's aux.inboxNotification), with the chat to open.
    record: async (accountId, chat, cue) => {
      const {createInboxStore} = await import('../aux-modules.ts'), inbox = createInboxStore({stateDb: bindings.stateDb});
      daemon.boundary.sync(() => inbox.ingestInboxMessage(accountId, {source: 'web-push-notification', title: cue.title, content: cue.message,
        ...cue.message.length > 100 ? {preview: cue.message.slice(0, 100)} : {}, from: {name: 'Aux', type: 'service'}, metadata: {clickPath: cue.clickPath, sessionId: chat.id}}));
    },
    markRead: (accountId, chatId) => chatStore.markRead(accountId, chatId),
    push: createRemotePush({
      state: (accountId: number) => remote().state(accountId), device: (accountId: number) => remote().device(accountId),
      post: (accountId: number, body: unknown) => cloudAccount(daemon, bindings).authenticated(accountId, 'POST', '/remote/push/notify', body),
      foreground, present: daemonMacPresence(daemon),
      startActivity: (accountId, chat, phase, startedAt) => remote().startLiveActivity(accountId, chat, phase, startedAt),
      unread: (accountId: number, chatId: string) => {
        const chat = store.get(accountId, chatId) as {updatedAt?: unknown; readAt?: unknown} | undefined;
        return !chat || (chat.updatedAt != null && (chat.readAt == null || new Date(chat.readAt as string).getTime() < new Date(chat.updatedAt as string).getTime()));
      },
      log: (message, fields) => daemon.logger.info(message, fields),
    }),
    log: message => daemon.logger.info(message),
  });
  const keepAwake = process.platform === 'darwin' && isProductLauncher(daemon.launcher) ? createKeepAwake({launcher: daemon.launcher!, warn: (message, fields) => daemon.logger.warn(message, fields),
    enabled: accountId => (bindings.settings(accountId).get('experimental') as {keepAwakeWhileAgentsWork?: boolean} | undefined)?.keepAwakeWhileAgentsWork !== false}) : undefined;
  if (keepAwake) bindings.onAgentFileChange((_accountId, change) => void (change === 'reconcile' && keepAwake.refresh()));
  const fallbackStore = createModelFallbackStore(paths.accountRoot, work => daemon.boundary.sync(work));
  const userHooks = userHooksRuntimeOf(daemon);
  const fireSubagentStopHook = async (accountId: number, childSessionId: string) => {
    const child = store.get(accountId, childSessionId) as {id: string; parentId?: string | null; cwd?: string; status?: string; trigger?: {type?: string} | null} | undefined;
    if (!child?.parentId || child.trigger?.type !== 'subagent') return;
    const parent = store.get(accountId, child.parentId) as {cwd?: string} | undefined;
    const cwd = parent?.cwd ?? child.cwd;
    if (!userHooks.hasHooksFor(accountId, 'SubagentStop', cwd)) return;
    const rows = await store.listAllMessages(accountId, childSessionId).catch(() => []) as {role?: string; content?: unknown}[];
    const lastAsst = rows.findLast(m => m.role === 'assistant');
    const lastMessage = Array.isArray(lastAsst?.content)
      ? lastAsst.content.filter(p => (p as {type?: string})?.type === 'text').map(p => String((p as {text?: unknown}).text ?? '')).join('')
      : '';
    await userHooks.runEvent(accountId, {
      event: 'SubagentStop',
      sessionId: child.parentId,
      accountId,
      cwd,
      subagentId: childSessionId,
      parentSessionId: child.parentId,
      status: child.status ?? 'idle',
      lastMessage,
    }).catch(error => daemon.logger.warn('[UserHooks] SubagentStop hook failed', {accountId, parentId: child.parentId, childSessionId, error}));
  };
  const server = createAgentServer({
    userHooks,
    trackRunning: daemon.runs.running,
    retry: accountId => bindings.settings(accountId).get('retry') as RetrySettings | undefined,
    fallback: {
      pick: async (accountId, primary, {projectId, retryAfterMs, exclude}) => {
        const config = fallbackStore.get(accountId);
        if (!config.enabled) return undefined;
        const primaryRoute = `${primary.provider}/${primary.modelId}`;
        const chain = config.chains[primaryRoute] ?? config.chains[primary.provider] ?? config.defaultChain;
        if (!chain.length) return undefined;
        const policy = projectModelPolicyOf(bindings, accountId, projectId);
        const candidates = chain.filter(sel => {
          const route = `${sel.provider}/${sel.modelId}`;
          return route !== primaryRoute && !exclude?.has(route) && allowsProjectProvider(policy, sel);
        });
        if (!candidates.length) return undefined;
        const router = getSharedFallbackRouter(accountId);
        const decision = router.decide(primaryRoute, candidates.map(c => `${c.provider}/${c.modelId}`), {
          ...(retryAfterMs !== undefined ? {retryAfterMs} : {}),
          minSwitchResetMs: config.minSwitchResetMs,
        });
        if (decision.action !== 'switch') return undefined;
        const chosen = candidates.find(c => `${c.provider}/${c.modelId}` === decision.route);
        if (!chosen) return undefined;
        const resolvedFallback = await models(accountId).resolve(chosen.modelId, chosen.provider);
        if (!resolvedFallback || resolvedFallback.model.api === 'aux-provider-cli') return undefined;
        return {model: resolvedFallback.model, apiKey: resolvedFallback.apiKey, selection: chosen};
      },
      recordFailure: (accountId, route, {retryAfterMs}) => {
        getSharedFallbackRouter(accountId).recordCooldown(route, retryAfterMs);
      },
      clearCooldown: (accountId, route) => {
        getSharedFallbackRouter(accountId).clearCooldown(route);
      },
    },
    ...keepAwake ? {holdAwake: (accountId: number) => keepAwake.hold(accountId)} : {},
    cliBinding: {
      isCliSession: chat => cliBinding(daemon).isCliSession(chat as never),
      resolve: (accountId, profileId) => cliBinding(daemon).resolveCliBrowserBinding(accountId, profileId),
      resolveSpace: spaceWindow(daemon.bridge),
      windowOpen: (accountId, profileId, windowId) => profileWindowOpen(daemon.bridge)(accountId, profileId, windowId),
    },
    // Local agent CLIs (entry-hooks.md B4): their turns' UI language, and a disposed chat's warm process ended.
    cli: {
      language: async accountId => ((await daemon.bridge.runCommand({method: 'Aux.uiLanguage', params: {}}, {accountId} as never)) as {language?: string} | undefined)?.language,
      closeChat: (chatId, keepGrants) => import('./models.ts').then(models => models.providerCli(daemon))
        .then(cli => (cli as {closeChat?(id: string, keepGrants?: boolean): void}).closeChat?.(chatId, keepGrants)).catch(() => {}),
      suggestions: accountId => (bindings.settings(accountId).get('experimental') as {promptSuggestions?: boolean} | undefined)?.promptSuggestions === true,
      processes: processesOf,
      remote: (accountId, chatId) => {
        const chat = store.get(accountId, chatId) as {projectId?: string | null; cwd?: string | null} | undefined, projectId = chat?.projectId ?? null, workspace = hostOf(accountId, {projectId});
        // `keyEnv`: the person's own key for the chat's CLI, when they chose to send it to this host (host-agents.ts).
        return workspace && projectId ? {workspace, folder: hostFolderOf(workspace, chat?.cwd), hostPort: (port: number) => sshRuntime(daemon).hostPortFor(accountId, projectId, port),
          keyEnv: (cliId: string) => sshHostAgents(daemon, (account, provider) => Promise.resolve(models(account).getApiKeyForProvider(provider, {quiet: true}))).environment(accountId, workspace.hostId, cliId)} : undefined;
      },
      workFolder: async (accountId, chatId) => {
        const folders = (await import('./chat-folders.ts')).chatFolders(daemon, bindings);
        const made = await folders.prepare(accountId, chatId).catch(error => void daemon.logger.warn('[chat-folders] the chat folder was not made', {error}));
        if (made) server.applyLoadedPolicy(accountId, chatId, {permission: (store.get(accountId, chatId) as {permission?: unknown} | undefined)?.permission});
        const chat = store.get(accountId, chatId);
        return chat ? folders.workFolder(chat as never) : undefined;
      },
    },
    timers: (await import('../engine/step-timers.ts')).stepTimers({home: path.dirname(daemon.config.controlHome), log: line => daemon.logger.info(line)}),
    taskFolder: (accountId, chatId) => ensureTaskFolder(daemon, accountId, chatId),
    artifactsDir: (accountId, chatId) => path.join(paths.accountTaskRoot(accountId), 'sessions', chatId, 'artifacts'),
    attachmentFolder: (accountId, chatId) => path.join(paths.accountTaskRoot(accountId), 'sessions', chatId),
    // A skill the person chose from the composer, by the path the skills list gave it: its SKILL.md under the account's
    // skills folder, which the note names so any model, a local agent CLI's too, reads it there.
    skillFile: (accountId, attachment) => {
      const {skillPath} = attachment as {skillPath?: unknown};
      if (typeof skillPath !== 'string' || !skillPath) return undefined;
      try { return getSkillDefinitionFile(path.join(paths.accountTaskRoot(accountId), 'skills'), skillPath); } catch { return undefined; }
    },
    summariesFile: (accountId, chatId) => path.join(paths.accountTaskRoot(accountId), 'sessions', chatId, 'summaries.json'),
    verifyOnStop: async (accountId, sessionId, turn) => {
      const chat = store.get(accountId, sessionId);
      if (!chat) return;
      const verifyStore = createVerifyOnStopStore(paths.accountRoot);
      const cwd = chat.cwd ?? undefined;
      const {effective} = verifyStore.getConfig(accountId, {sessionId, projectId: chat.projectId ?? undefined, cwd});
      if (!effective.enabled || !cwd) return;
      if (!effective.runOnReadOnly && !turnDidCodingWork(turn.messages)) return;
      // A chat in an SSH Project verifies on its host: its folder's manifests read there and its checks run there.
      const onHost = hostOf(accountId, chat), {hostVerifyPlace} = await import('../ssh/host-place.ts');
      const evidence = await runVerifyOnStop({
        turnId: turn.turnId,
        cwd: onHost ? hostFolderOf(onHost, cwd) : cwd,
        config: effective,
        signal: turn.signal,
        ...(daemon.launcher ? {launcher: daemon.launcher} : {}),
        ...onHost ? {place: hostVerifyPlace(onHost, hostFolderOf(onHost, cwd))} : {},
      });
      if (!evidence) return;
      await turn.record({...evidence});
      void daemon.bus.emit('milestone:custom', {
        accountId,
        sessionId,
        kind: 'verify.completed',
        summary: evidence.passed
          ? `Verified ${evidence.checks.length}/${evidence.checks.length} checks`
          : `Verification failed (${evidence.checks.filter(c => !c.passed).length}/${evidence.checks.length} failed)`,
        data: evidence,
      });
    },
    prepareImage: prepareModelImage,
    prepareAttachments: async (accountId, chat, rows) => {
      return Promise.all(rows.map(async row => {
        if (row.role !== 'user-message-metadata' && row.role !== 'user') return row;
        const attachments = attachmentsOf(row);
        if (!attachments.some(attachment => attachment.type === 'file' && 'data' in attachment && typeof attachment.data === 'string' && !attachment.path)) return row;
        const folder = ensureTaskFolder(daemon, accountId, chat.id);
        const saved = [];
        for (const attachment of attachments) {
          if (attachment.type !== 'file' || !('data' in attachment) || typeof attachment.data !== 'string' || attachment.path) {
            saved.push(attachment);
            continue;
          }
          const {data} = attachment, file = await prepareFileAttachment(folder, {...attachment, name: attachment.name ?? 'attachment', data}, work => daemon.boundary.awaited(work));
          saved.push(file);
          await import('./sync.ts').then(async ({chatSync}) => (await chatSync(daemon, bindings)).queueAttachment(accountId, chat, file))
            .catch(error => daemon.logger.info('[Sessions] Cloud attachment backup deferred', {accountId, sessionId: chat.id, error}));
        }
        return {...row, attachments: saved};
      }));
    },
    prepareTools: async (accountId, chat) => {
      // An SSH Project's agents are read on its host before the chat's tools are made from the one it runs as.
      const remote = hostOf(accountId, chat as {projectId?: string | null});
      await Promise.all([computer.prepare(accountId),
        !chat.parentId && chat.trigger?.type !== 'onboarding' && !answersOnly(chat as never) ? mcp.prepare(accountId, chat) : undefined, remote && hostAgentFilesOf(remote).catch(() => undefined)]);
    },
    retryUnavailableTools: computer.retryUnavailable,
    toolConfigurationKey: accountId => {
      const experimental = bindings.settings(accountId).get('experimental') as {computerUse?: boolean; computerUseApps?: boolean} | undefined;
      // A Project's MCP servers changed: its chats load again with them at their next turn.
      return `${experimental?.computerUse === true ? computer.configurationKey() : 'off'}:${experimental?.computerUseApps === true}:${mcp.configurationKey(accountId)}:${mcp.instructionsKey?.(accountId) ?? ''}:${JSON.stringify(bindings.settings(accountId).get('projectMcpOff') ?? {})}`;
    },
    toolset: (accountId, chat) => toolsetOf(accountId, chat as never, true),
    clearChatSecrets: chatSecrets.clear,
    store: {
      ...store,
      get: (accountId, sessionId) => store.get(accountId, sessionId),
      update: (accountId, sessionId, fields) => store.update(accountId, sessionId, fields),
      appendMessage: (accountId, sessionId, message) => store.appendMessage(accountId, sessionId, message, {asyncCheckpoint: true, batched: true}),
      listAllMessageRows: (accountId, sessionId) => store.listAllMessageRows(accountId, sessionId),
      setTurnFilesChanged: (accountId, sessionId, turnId, filesChanged) => void bindings.stateDb(accountId).update(SessionTurnTable).set({filesChanged})
        .where(and(eq(SessionTurnTable.sessionId, sessionId), eq(SessionTurnTable.turnId, turnId))).run(),
    },
    resolveModel: async (accountId, {provider, modelId}: Selection) => provider && modelId ? models(accountId).resolve(modelId, provider) : undefined,
    modelResolveEpoch: (() => {
      const epochs = new Map<number, number>();
      const bump = (accountId: number | undefined) => {
        if (typeof accountId === 'number') epochs.set(accountId, (epochs.get(accountId) ?? 0) + 1);
      };
      daemon.bus.on('models:inventory-changed', ({data}: {data?: {accountId?: number}}) => bump(data?.accountId));
      daemon.bus.on('settings:changed', ({data}: {data?: {accountId?: number}}) => bump(data?.accountId));
      const stampOf = (file: string) => {
        try {
          const info = statSync(file, {bigint: true});
          return `${info.ino}:${info.size}:${info.mtimeNs}`;
        } catch {
          return '';
        }
      };
      return (accountId: number) => `${epochs.get(accountId) ?? 0}:${stampOf(paths.modelsJson(accountId))}:${stampOf(paths.credentialsJson(accountId))}`;
    })(),
    awaitTurnCheckpoint: async (accountId, sessionId) => {
      await awaitPendingTurnCheckpoint(daemon, accountId, sessionId, 10_000);
      const code = (globalThis as {__auxCode?: {awaitTurnCheckpoint?(a: number, s: string, opts?: {timeoutMs?: number}): Promise<unknown>}}).__auxCode;
      if (code?.awaitTurnCheckpoint) await code.awaitTurnCheckpoint(accountId, sessionId, {timeoutMs: 10_000});
    },
    archiveDir: (accountId, chatId) => path.join(paths.accountTaskRoot(accountId), 'sessions', chatId, 'pruned-tool-outputs'),
    whyUnavailable: () => 'unavailable',
    defaultSelection: (accountId, projectId) => selectProjectModel(bindings, accountId, projectId) as Selection,
    requireProjectModel: (accountId, projectId, selection) => requireProjectProvider(projectModelPolicyOf(bindings, accountId, projectId), selection),
    identity: identityOf,
    // 5.2: a setup chat whose cached prompt mentions the memory folder is rebuilt without it. (A prompt with
    // the older '## Context Awareness' section is rebuilt by the load itself, engine/load.ts.)
    promptCheck: accountId => ({isSetup, memoryDir: path.join(paths.accountTaskRoot(accountId), 'memory'), accessChanged: accessChanged(accountId), filesChanged: filesChanged(accountId),
      customAgentChanged: (chat: {systemPrompt: string; trigger?: unknown}) => {
        if ((chat.trigger as {type?: string} | null | undefined)?.type === 'subagent') return false;
        const {agent, missing} = chatAgentOf(accountId, chat as never), section = agent ? prompts.customAgentSection(agent) : '';
        return !!missing || (section ? !chat.systemPrompt.includes(section) : chat.systemPrompt.includes(prompts.CUSTOM_AGENT_MARK));
      },
      swarmChanged: (chat: {id: string; systemPrompt: string; trigger?: unknown}) => {
        if ((chat.trigger as {workflowRunId?: string} | null | undefined)?.workflowRunId?.startsWith('swarm:')) return false;
        const part = swarmHosts.get(daemon)?.promptFor(accountId, chat.id);
        return part ? !chat.systemPrompt.includes(part) : SWARM_PROMPT_MARKS.some(mark => chat.systemPrompt.includes(mark));
      }}),
    // Aux's prompt for the chat (prompts/system.ts): the agent's name and reply style, its folders, access and modes, and
    // the scans of 5.2 (prompts/scans.ts: the account's SOUL.md and AGENTS.md, the skills with the Project's, and the
    // Space's memory with its briefing pages unless it is the setup conversation).
    buildPrompt: async (accountId, chat, tools) => {
      const {missing} = chatAgentOf(accountId, chat as never);
      if (missing) throw new Error(missingAgentText(missing));
      const withMcpInstructions = (prompt: string) => {
        if (answersOnly(chat as never) || isSetup(chat)) return prompt;
        const instructions = mcp.instructions?.(accountId, chat)?.trim();
        return instructions ? `${prompt}\n\n${instructions}` : prompt;
      };
      // A sub-agent's prompt is its profile's, from its parent's (12.2 step 5), with the agent it was started as.
      const trigger = (chat as {trigger?: {type?: string; profile?: string; agent?: ChildAgent} | null}).trigger, parent = chat.parentId ? store.get(accountId, chat.parentId) : undefined;
      if (trigger?.type === 'subagent' && (trigger as {workflowRunId?: string}).workflowRunId?.startsWith('swarm:')) return withMcpInstructions(prompts.buildSystemPrompt(await promptOptions(accountId, chat, tools)));
      const swarmContract = swarmHosts.get(daemon)?.promptFor(accountId, chat.id);
      if (swarmContract) return withMcpInstructions(`${prompts.buildSystemPrompt(await promptOptions(accountId, chat, tools))}\n\n${swarmContract}`);
      if (trigger?.type === 'subagent' && parent) return prompts.subagentPrompt({profile: (trigger.profile ?? 'default') as 'default', parent: await promptOptions(accountId, parent),
        tools: tools ?? await promptToolNames(accountId, chat as never), ...(parent as {systemPrompt?: string}).systemPrompt ? {parentPrompt: (parent as {systemPrompt: string}).systemPrompt} : {},
        ...trigger.agent ? {agent: trigger.agent} : {}});
      return withMcpInstructions(prompts.buildSystemPrompt(await promptOptions(accountId, chat, tools)));
    },
    stream: accountId => (model, context, options) => models(accountId).streamSimple(model, context, options),
    // 14: the account's quick model (models/quick-model.ts: its fast model, else the chat's own; a local agent CLI's own
    // fast model for a CLI's, B3 `quickModel`), asked once for a title. An unpaired sender's words go to no local agent
    // CLI: their chat's title is asked of the chat's own model, which is never one.
    title: async (accountId, chat, firstMessage, signal) => {
      const settings = bindings.settings(accountId);
      if (settings.get('autoChatTitles') === false) return undefined;
      const {retryOneShot} = await import('../models/one-shot.ts'), own = chat.model as {provider: string; modelId: string};
      const candidate = answersOnly(chat as never) ? own : await import('./models.ts').then(models => models.quickModel(daemon, bindings, accountId, {own})).catch(() => undefined) ?? own;
      const policy = projectModelPolicyOf(bindings, accountId, chat.projectId);
      const quick = allowsProjectProvider(policy, candidate) ? candidate : own;
      requireProjectProvider(policy, quick);
      // Prompting is CHAT_TITLE; retryOneShot gives reasoning models minimal effort + transient retry headroom automatically.
      if (signal.aborted || settings.get('autoChatTitles') === false) return undefined;
      const reply = await retryOneShot(models(accountId) as never, quick as {provider: string; modelId: string},
        {system: prompts.CHAT_TITLE, text: firstMessage, maxTokens: TITLE_TOKENS, signal, cacheScope: `chat-title:${accountId}`, maxRetries: 2, baseDelayMs: 500, maxDelayMs: 5_000});
      return settings.get('autoChatTitles') === false ? undefined : reply;
    },
    // 11: the account's settings, the threshold for the chat's model (11.1), and Aux's summary instruction.
    compaction: (accountId, model) => {
      const settings = bindings.settings(accountId), stored = (settings.get('compaction') ?? {}) as {enabled?: boolean; reserveTokens?: number; keepRecentTokens?: number; thresholdPercent?: number; modelThresholdTokens?: Record<string, number>; background?: boolean};
      return {enabled: stored.enabled ?? true, reserveTokens: stored.reserveTokens, keepRecentTokens: stored.keepRecentTokens,
        threshold: resolveCompactionThreshold(stored, model), prompt: prompts.compactionPrompt, ...stored.background === false ? {background: false} : {}};
    },
    goals: {
      background: (accountId, chatId) => ({
        processes: background.get(`${accountId}:${chatId}`)?.entries().filter(entry => entry.state.status === 'running').map(entry => entry.title) ?? [],
        subagents: [...backgroundRuns.values()].some(run => run.accountId === accountId && run.chatId === chatId)
          || Object.keys((store.get(accountId, chatId) as {toolState?: {subagent?: {subagents?: Record<string, unknown>}} | null} | undefined)?.toolState?.subagent?.subagents ?? {})
            .some(childId => ['running', 'suspended'].includes((store.get(accountId, childId) as {status?: string} | undefined)?.status ?? '')),
      }),
      ask: async (accountId, chatId, system, text, signal) => {
        const {retryOneShot, inputTokens} = await import('../models/one-shot.ts');
        const chat = store.get(accountId, chatId) as {projectId?: string | null; model: {provider: string; modelId: string; thinkingLevel?: string}};
        const own = chat.model, policy = projectModelPolicyOf(bindings, accountId, chat.projectId);
        const candidate = await import('./models.ts').then(models => models.quickModel(daemon, bindings, accountId, {own})).catch(() => undefined) ?? own;
        const quick = allowsProjectProvider(policy, candidate) ? candidate : own;
        requireProjectProvider(policy, quick);
        const reply = await retryOneShot(models(accountId) as never, quick as {provider: string; modelId: string},
          {system, text: model => text(inputTokens(model, system)), maxTokens: null, reasoning: own.thinkingLevel ?? 'medium', signal, cacheScope: `goal-judge:${accountId}:${chatId}`});
        if (reply.stopReason === 'error' || reply.stopReason === 'aborted') throw new Error(reply.errorMessage || 'The goal check had no answer.');
        return {text: reply.text, ...reply.usage ? {usage: reply.usage} : {}, model: {provider: quick.provider, model: quick.modelId}};
      },
      active: accountId => (bindings.stateDb(accountId).$client.prepare("SELECT id FROM sessions WHERE json_extract(tool_state, '$.goal.status') = 'active'").all() as {id: string}[]).map(row => row.id),
    },
    onRunGivenUp: (accountId, sessionId) => {
      void fireSubagentStopHook(accountId, sessionId);
      void subagents.childEnded(accountId, sessionId).catch(error => daemon.logger.warn('[Subagents] The parent could not be told', {error}));
    },
    onSuspension: (accountId, sessionId, suspension, again) => {
      if (!again) void daemon.channelRuntime?.pipeline.suspended(accountId, sessionId, suspension).catch(error => daemon.logger.warn('[Channels] question not asked in the channel', {error}));
      void subagents.requestRaised(accountId, sessionId, suspension as never, again).catch(error => daemon.logger.warn('[Subagents] The parent could not be told of a request', {error}));
      if (!again && !daemon.shuttingDown) void notificationWork.run(() => alerts.suspension(accountId, sessionId, suspension))
        .catch(error => daemon.logger.warn('[suspension] Notification failed', {error}));
    },
    onEvent: (accountId, sessionId, event) => {
      const type = (event as {type?: string}).type;
      // A run's start is the attention gate's prior observation of the chat; its end is the completion alert (1.2).
      if (type === 'agent_start') chatStore.auxObserveRun(accountId, sessionId);
      // A sub-agent's new run makes its parent owe it a notice again when it ends (12.6).
      if (type === 'agent_start') subagents.childStarted(accountId, sessionId);
      // Relay native subagent tool steps to running parents (`tool_execution_update`, cliAgent shape).
      if (type === 'tool_execution_start' || type === 'tool_execution_end' || type === 'agent_end') {
        subagents.childEvent(accountId, sessionId, event as never);
      }
      if (type === 'agent_end' && !('interrupted' in event && event.interrupted) && !daemon.shuttingDown) void notificationWork.run(async () => {
        await server.waitForIdle(accountId, sessionId);
        if (swarmHosts.get(daemon)?.quietTurn(accountId, sessionId, (event as {messages?: {role?: string; kind?: string}[]}).messages ?? [])) return;
        await alerts.completion(accountId, sessionId, {message: (event as {messages?: {role?: string}[]}).messages?.findLast(message => message.role === 'assistant') as never});
      }).catch(error => daemon.logger.warn('[TaskCompletionNotification] failed', {error}));
      // A child's run ended: run `SubagentStop` hook and tell its parent (12.6), once the chat's record has settled.
      if ((event as {type?: string}).type === 'agent_end') void server.waitForIdle(accountId, sessionId)
        .then(async () => {
          await fireSubagentStopHook(accountId, sessionId);
          await subagents.childEnded(accountId, sessionId);
        })
        .catch(error => daemon.logger.warn('[Subagents] The parent could not be told', {error}));
      void daemon.bus.emit('session:event', {accountId, sessionId, event});
    },
    logger: daemon.logger,
  });
  // The setup conversation is never told of the memory folder (5.2), so its roots there are not named.
  const chatRoots = (accountId: number, chat: {permissionMode?: string | null; permission?: unknown; trigger?: unknown; toolState?: unknown}) => {
    const memory = path.join(paths.accountTaskRoot(accountId), 'memory'), hidden = isSetup(chat);
    const shown = (roots: string[]) => hidden ? roots.filter(root => root !== memory && !root.startsWith(`${memory}${path.sep}`)) : roots;
    const {files} = effectivePermission({permissionMode: chat.permissionMode ?? null, permission: (chat.permission ?? null) as NonNullable<Parameters<typeof effectivePermission>[0]['permission']> | null,
      toolState: (chat.toolState ?? null) as Record<string, unknown> | null},
      {controlHome: daemon.config.controlHome, taskHome: daemon.config.taskHome, accountRoot: paths.accountTaskRoot(accountId), accountPermission: bindings.settings(accountId).get('permission') as never});
    return {read: shown(files.readableRoots), write: shown(files.writableRoots)};
  };
  /** Whether a cached prompt's Folder access section no longer names the chat's folders, or it says Plan mode where the chat
   * no longer plans or the other way round: it is rebuilt then (a prompt with no such section has nothing to check). */
  const accessChanged = (accountId: number) => (chat: {systemPrompt: string; incognito: boolean; permissionMode?: string | null; toolState?: unknown; trigger?: unknown}) => {
    if (chat.systemPrompt.includes(prompts.PLAN_MODE) !== planning(chat)) return true;
    if (!answersOnly(chat as never) && !isSetup(chat) && mcp.instructions) {
      const instructions = mcp.instructions(accountId, chat).trim();
      if (instructions && !chat.systemPrompt.includes(instructions)) return true;
      if (!instructions && /## MCP [Ss]erver [Ii]nstructions/.test(chat.systemPrompt)) return true;
    }
    const own = chat.permissionMode, mode = accessOf(chat);
    if ((own !== 'read-only' && own !== 'guard' && own !== 'full-access') || !chat.systemPrompt.includes('## Folder access')) return false;
    return !chat.systemPrompt.includes(prompts.access({mode, ...chatRoots(accountId, chat as never)}, chat.incognito));
  };
  /** The folder a chat works in as its prompt names it: the host's on an SSH host, its own folder for the account's task root. */
  const workingDirOf = (accountId: number, chat: {id: string; cwd: string; projectId?: string | null}) => {
    const onHost = hostOf(accountId, chat as never), taskRoot = paths.accountTaskRoot(accountId);
    return onHost ? hostFolderOf(onHost, chat.cwd) : path.resolve(chat.cwd) === path.resolve(taskRoot) ? path.join(taskRoot, 'sessions', chat.id) : chat.cwd;
  };
  /** Whether a cached prompt's Files section is from before it named the folder the chat works in (`filesOutdated`). */
  const filesChanged = (accountId: number) => (chat: {id: string; cwd?: string | null; systemPrompt: string}) => !!chat.cwd
    && prompts.filesOutdated(chat.systemPrompt, {workingDir: workingDirOf(accountId, chat as never), sessionDir: path.join(paths.accountTaskRoot(accountId), 'sessions', chat.id)});
  /** The setup conversation (`isOnboardingSessionTrigger`). */
  const isSetup = (chat: {trigger?: unknown}) => (chat.trigger as {type?: string} | null | undefined)?.type === 'onboarding';
  async function promptToolNames(accountId: number, chat: Parameters<typeof toolsetOf>[1]) {
    const temporary = toolsetOf(accountId, chat);
    try { return temporary.names; } finally { await temporary.dispose(); }
  }
  /** Aux's prompt options for a chat (prompts/system.ts), with the scans of its files (prompts/scans.ts). */
  async function promptOptions(accountId: number, chat: Parameters<Parameters<typeof createAgentServer>[0]['buildPrompt']>[1], tools?: string[]) {
      const agent = agents.read(accountId), runtime = chat.runtimeConfig ?? {}, settings = bindings.settings(accountId), taskRoot = paths.accountTaskRoot(accountId);
      const accessMode = (chat as {permissionMode?: string}).permissionMode && accessOf(chat), harness = HARNESSES[chat.harnessId as keyof typeof HARNESSES] ?? 'agent';
      const [{promptScans}, {DAEMON_PROVIDERS}] = await Promise.all([import('../prompts/scans.ts'), import('../provider-cli/aux-daemon.mjs') as Promise<{DAEMON_PROVIDERS: Readonly<Record<string, string>>}>]);
      const onHost = hostOf(accountId, chat), projectFolder = onHost ? onHost.folder : chat.projectId ? projects.get(accountId, chat.projectId)?.workspacePath : undefined;
      const roots = () => chatRoots(accountId, chat as Parameters<typeof chatRoots>[1]);
      // A channel chat for unpaired senders answers a stranger: nothing of the person's goes into its prompt. No SOUL.md or
      // AGENTS.md, no skills, no memory, no Project file, and no folder of theirs by name.
      const bare = answersOnly(chat as never);
      const names = tools ?? await promptToolNames(accountId, chat as never);
      const scans: Awaited<ReturnType<typeof promptScans>> = bare ? {account: {}} : await promptScans({taskRoot, projectFolder, readProjectFile: hostFileReader(accountId, chat), projectSkills: hostSkillsReader(accountId, chat), incognito: chat.incognito, setup: isSetup(chat), coder: harness === 'coder', setting: key => settings.get(key),
        imageTool: names.includes(prompts.IMAGE_TOOL_NAME),
        scope: async () => (await (await import('../memory/curation.ts')).memoryCuration(daemon, bindings)).promptScope(accountId, chat)});
      return ({
        harness,
        // Aux's REPL runs the browse module (repl/session.ts): the Browsing section takes its refs, reports and checks.
        browseModule: true,
        // A coding CLI's model brings its own shell, so the opening's "you have no shell" is not for it.
        ...Object.hasOwn(DAEMON_PROVIDERS, String((chat.model as {provider?: unknown} | undefined)?.provider)) ? {ownShell: true} : {},
        agent: {...agent.replyStyle ? {replyStyle: agent.replyStyle as 'balanced'} : {}, ...agent.cookieBanners ? {cookieBanners: agent.cookieBanners as 'ask'} : {}},
        tools: names, incognito: chat.incognito,
        modes: {proactive: runtime.proactiveMode === true, finalConfirm: runtime.finalConfirm === true, plan: planning(chat), delegated: (chat.trigger as {type?: string} | null)?.type === 'agent'},
        account: scans.account,
        // The agent as the change check reads it (`customAgentChanged`), its source included, so the section built here is the one it looks for.
        ...(agent => agent ? {customAgent: agent} : {})(bare ? undefined : chatAgentOf(accountId, chat as never).agent),
        ...scans.memory ? {memory: scans.memory} : {}, ...scans.project ? {project: scans.project} : {},
        chat: {timeZone: String(settings.get('timezone') ?? Intl.DateTimeFormat().resolvedOptions().timeZone),
          ...chat.cwd && !bare ? {workingDir: workingDirOf(accountId, chat as never)} : {}, sessionDir: path.join(taskRoot, 'sessions', chat.id),
          ...!bare && (accessMode === 'read-only' || accessMode === 'guard' || accessMode === 'full-access') ? {access: {mode: accessMode, ...roots()}} : {}},
      } as Parameters<typeof prompts.buildSystemPrompt>[0]);
  }
  type Selected = {provider: string; modelId: string; thinkingLevel?: string; fastMode?: boolean};
  const subagents = createSubagents({
    store: store as never,
    // Read at each notice: a test sets it on the running daemon.
    get noticeBatchMs() { return daemon.subagentNoticeBatchMs; },
    run: (accountId, id, message) => server.begin(accountId, id, message as never),
    steerOrQueue: (accountId, id, message) => server.steer(accountId, id, message as never),
    warn: (message, details) => daemon.logger.warn(message, details),
    abort: (accountId, id) => server.abort(accountId, id, () => void store.stopSession(accountId, id, 'aborted')),
    worktree: async (accountId, id) => (await code()).newBranch(accountId, id),
    // A chat waiting since before a restart is loaded with its record and re-enters once answered or refused (9.5).
    loaded: async (accountId, id) => {
      const agent = await (server.getLoadedAgent(accountId, id) ?? server.prewarm(accountId, id).then(() => server.getLoadedAgent(accountId, id)))?.catch(() => undefined);
      const reenter = () => { if (agent?.reentryDue) void server.reenter(accountId, id).catch(error => daemon.logger.warn('[Subagents] The chat could not continue', {error})); };
      return agent && {
        resolveSuspension(toolCallId: string, response: unknown, suspensionId?: string) {
          agent.resolveSuspension(toolCallId, response, suspensionId);
          reenter();
        },
        rejectSuspension(toolCallId: string, error: string, suspensionId?: string) {
          agent.rejectSuspension(toolCallId, error, suspensionId);
          reenter();
        }};
    },
    resolve: async (accountId, {provider, modelId}) => {
      const found = await models(accountId).resolve(modelId, provider);
      if (!found?.model) return undefined;
      const supportsFastMode = found.model.api === 'openai-responses';
      return {
        thinkingLevels: getSupportedThinkingLevels(found.model),
        supportsFastMode,
        ...(supportsFastMode ? {availableServiceTiers: ['auto', 'default', 'priority', 'flex'] as const} : {}),
      };
    },
    category: (accountId, name) => (bindings.settings(accountId).get('modelCategories') as Record<string, Selected> | undefined)?.[name],
    listModels: async (accountId, parent) => {
      const policy = projectModelPolicyOf(bindings, accountId, parent.projectId);
      return (await models(accountId).listAvailable()).filter(selection => allowsProjectProvider(policy, selection)) as never;
    },
    allowed: (accountId, parent, selection) => allowsProjectProvider(projectModelPolicyOf(bindings, accountId, parent.projectId), selection),
    agents: (accountId, parent) => subagentChoices(definitionsOf(accountId, parent as never).agents),
    places: {controlHome: daemon.config.controlHome, taskHome: daemon.config.taskHome, accountRoot: paths.accountTaskRoot},
    onChatChange: listener => daemon.bus.on('session:updated', ({data}: {data?: {accountId?: number; sessionId?: string}}) => {
      if (data?.accountId !== undefined && data.sessionId) listener(data.accountId, data.sessionId);
    }),
    isParentRunning: (accountId, parentId) => server.isRunning(accountId, parentId),
    emitParentEvent: (accountId, parentId, event) => void daemon.bus.emit('session:event', {accountId, sessionId: parentId, event}),
  });
  for (const name of ['startRun', 'begin', 'steer', 'queue'] as const) {
    const deliver = server[name].bind(server) as (...args: unknown[]) => Promise<unknown>;
    (server as Record<string, unknown>)[name] = (...args: unknown[]) => {
      daemon.boundary.assertOwner();
      return deliver(...args);
    };
  }
  ensureBuiltinExtraTools();
  // Swarms (swarm.md): members are chats this server runs; the host wakes them through it and learns of their turns from
  // the bus. Its tools go only to a chat that is a live member.
  const swarmGitFor = (accountId: number) => async (cwd: string, args: string[]) => {
    const remote = parseHostIdentity(cwd);
    if (remote) {
      const workspace = sshRuntime(daemon).workspaceAt(accountId, remote.hostId, remote.folder);
      if (!workspace) return {code: 1, stdout: '', stderr: `SSH host not found: ${remote.hostId}`};
      try {
        const done = await workspace.capture('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {cwd: remote.folder, timeoutMs: 120_000});
        return {code: done.exitCode, stdout: done.stdout || '', stderr: done.stderr || ''};
      } catch (error) {
        return {code: 1, stdout: '', stderr: error instanceof Error ? error.message : String(error)};
      }
    }
    const {capture} = await import('../launch.ts');
    const done = await capture(daemon, '/usr/bin/git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], {timeoutMs: 120_000});
    return {code: done.exitCode, stdout: done.stdout || '', stderr: done.stderr || done.error?.message || ''};
  };
  const pruningSwarms = new Set<string>();
  const pruneEndedShareWorkspaces = (accountId: number, swarmId: string) => {
    const lockKey = `${accountId}:${swarmId}`;
    if (pruningSwarms.has(lockKey)) return;
    pruningSwarms.add(lockKey);
    void daemon.boundary.awaited(async () => {
      const board = swarmHost.board(accountId, swarmId);
      await pruneSwarmShareWorkspaces(swarmGitFor(accountId), board);
    }).catch(error => {
      daemon.logger.warn('[swarm] could not prune detached share workspace', {accountId, swarmId, error: String(error)});
    }).finally(() => {
      pruningSwarms.delete(lockKey);
    });
  };
  const swarmHost = new SwarmHost({
    root: paths.accountTaskRoot,
    write: work => daemon.boundary.sync(work),
    chats: store as never,
    server: {
      begin: (accountId, id, message) => server.begin(accountId, id, message as never),
      queue: (accountId, id, message) => server.queue(accountId, id, message as never),
      abort: (accountId, id) => server.abort(accountId, id, () => void store.stopSession(accountId, id, 'aborted')),
      isRunning: (accountId, id) => server.isRunning(accountId, id),
      waitForIdle: (accountId, id) => server.waitForIdle(accountId, id),
      reload: (accountId, id) => server.reloadLoadedAgentSession(accountId, id),
      refreshModel: (accountId, id) => server.refreshLoadedSessionModel(accountId, id),
      getRecentToolCalls: (accountId, id, limit) => server.getRecentToolCalls(accountId, id, limit),
    },
    // A worker's own copy, of a project folder only: git through the daemon's launcher (or SSH host), copy through the write boundary.
    workspace: async (accountId, input) => {
      if (!input.from || (!parseHostIdentity(input.from) && path.resolve(input.from) === path.resolve(paths.accountRoot(accountId)))) return undefined;
      return daemon.boundary.awaited(() => prepareWorkspace(swarmGitFor(accountId), input));
    },
    inspectWorkspace: (accountId, folder, options) => inspectWorkspace(swarmGitFor(accountId), folder, options),
    spawn: (accountId, parentId, toolCallId, input) => subagents.spawn(accountId, parentId, toolCallId, input as never) as never,
    // A chat started in the folder has it readable and writable (data/chat-folders.ts): so has the coordinator once the person
    // let its swarm work there, and it works there itself when it had no folder of its own.
    useFolder: async (accountId, chatId, folder) => {
      const chat = store.get(accountId, chatId) as {cwd?: string | null; permission?: unknown} | undefined;
      if (!chat) return;
      const {withFolder} = await import('../data/chat-folders.ts');
      const taskRoot = path.resolve(paths.accountTaskRoot(accountId)), own = !chat.cwd || [taskRoot, path.join(taskRoot, 'sessions', chatId)].includes(path.resolve(chat.cwd));
      const permission = withFolder(chat.permission as never, folder);
      store.update(accountId, chatId, {...own ? {cwd: folder} : {}, permission});
      await server.refreshLoadedSessionPolicy(accountId, chatId, {permission});
    },
    models: async (accountId, parentId) => {
      const parent = store.get(accountId, parentId) as {projectId?: string | null} | undefined;
      const policy = projectModelPolicyOf(bindings, accountId, parent?.projectId);
      return (await models(accountId).listAvailable()).filter(selection => allowsProjectProvider(policy, selection)) as never;
    },
    emit: event => {
      if (event.reason === 'member' || event.reason === 'state') pruneEndedShareWorkspaces(event.accountId, event.swarmId);
      void daemon.bus.emit('swarm:updated', {...event}).catch(() => {});
    },
    logger: daemon.logger,
  });
  swarmHosts.set(daemon, swarmHost);
  const unregisterSwarmTools = registerExtraTools(`aux-swarm:${randomUUID()}`, (ctx: ExtraToolContext) => {
    if (swarmHost.memberOf(ctx.accountId, ctx.sessionId)) return swarmTools(swarmHost, ctx) as never[];
    // `swarm_start` (the `swarm` skill): in the person's own chats with tools, never a sub-agent's or a Read only one.
    const trigger = (ctx.chat as {trigger?: {type?: string} | null} | null)?.trigger;
    if (ctx.isReadOnly || ctx.isOnboarding || trigger?.type === 'subagent') return [];
    return [swarmStartTool(swarmHost, ctx)] as never[];
  });
  const unsubscribeSwarm = daemon.bus.on('session:updated', ({data}: {data?: {accountId?: number; sessionId?: string; session?: {status?: string} | null}}) => {
    if (data?.accountId === undefined || !data.sessionId) return;
    try { swarmHost.chatChanged(data.accountId, data.sessionId, data.session?.status); } catch (error) { daemon.logger.warn('[swarm] a member could not be settled', {error: String(error)}); }
  });
  const unregisterAudioBrainTools = registerExtraTools(`aux-audio-brain:${randomUUID()}`, (ctx: ExtraToolContext) => {
    if (ctx.incognito) return [];
    const expectedRoot = paths.accountTaskRoot(ctx.accountId);
    if (ctx.taskDir && !ctx.taskDir.startsWith(expectedRoot)) return [];
    const svc = audioBrainService(daemon, bindings);
    const {spaceId, homeSpaceId} = chatOwner(daemon, ctx.accountId, (ctx.chat ?? {}) as {toolState?: unknown});
    return createAudioBrainTools({
      accountId: ctx.accountId,
      spaceId: spaceId ?? null,
      includeLegacy: !!spaceId && spaceId === homeSpaceId,
      store: svc.store,
      embedder: svc.embedderFor(ctx.accountId),
      seekTab: (tabId, seconds, play) => svc.seekTab(ctx.accountId, tabId, seconds, play),
    }) as never[];
  });
  const skillReview = createBackgroundSkillReview({logger: daemon.logger});
  const unregisterSkillReview = registerPostTurnReview(`aux-skill-review:${randomUUID()}`, {
    onTurnEnd(turn) {
      if (daemon.shuttingDown) return;
      const accountId = turn.accountId ?? 0;
      const chat = store.get(accountId, turn.sessionId);
      if (!chat) return;
      skillReview.onTurnEnd({
        accountId,
        sessionId: turn.sessionId,
        skillsDir: path.join(paths.accountTaskRoot(accountId), 'skills'),
        toolIterations: turn.toolIterations,
        userCorrected: turn.hadUserCorrection,
        userMessages: latestTurnUserTexts(turn.messages),
        isLocalModel: turn.isLocalModel,
        incognito: chat.incognito === true,
        ephemeral: (chat as {ephemeral?: unknown}).ephemeral === true,
        isSubagent: Boolean(chat.parentId || (chat.trigger as {type?: string} | null)?.type === 'subagent'),
        write: work => daemon.boundary.sync(work),
        runForkedReview: async req => {
          await turn.runForkedReview({
            prompt: req.prompt,
            signal: req.signal,
            readBeforeWriteGuard: true,
            sessionId: req.sessionId,
            generation: req.generation,
            tools: [...req.tools] as never,
            maxSteps: 6,
          });
        },
      });
    },
    onForegroundUserMessage(sessionId) {
      void skillReview.onForegroundUserMessage(sessionId);
    },
    cancel(sessionId) {
      void skillReview.cancel(sessionId);
    },
  });
  const signedInForSecrets = new Set(daemon.data.accounts.getAll().accounts
    .filter(({id}) => daemon.data.accounts.getSession(id)).map(({id}) => id));
  const unsubscribeSecrets = daemon.data.accounts.onChange(ids => {
    for (const id of ids) {
      if (daemon.data.accounts.getSession(id)) signedInForSecrets.add(id);
      else if (signedInForSecrets.delete(id) || !daemon.data.accounts.getAccount(id)) chatSecrets.clear(id);
    }
  });
  daemon.onStop('background', async () => {
    unsubscribeSecrets();
    unregisterAudioBrainTools();
    unregisterSwarmTools();
    unsubscribeSwarm();
    swarmHost.close();
    unregisterSkillReview();
    await Promise.allSettled([skillReview.dispose(), server.close()]);
    chatSecrets.clear();
  });
  const {formatAgentList} = await import('../engine/agent-message.ts');
  daemon.historySearch = {...await import('../history/helpers.ts'), async runSeeded(cases: Record<string, any>) {
    const {useEvidenceKeySource} = await import('../context-awareness/stores.ts');
    useEvidenceKeySource(daemon, () => cases.TEST_EVIDENCE_KEY);
    bindings.settings(0).set('contextAwareness', (value: unknown) => ({...value as object, enabled: true}));
    cases.seedLedger(daemon.data.ledgerSqlite(0));
    const chat = store.insert(0, {title: 'History', permissionMode: 'full-access',
      browserBinding: {profileId: 'Default', browserMode: 'default', windowId: 1}});
    const tools = toolsetOf(0, store.get(0, chat.id) as never);
    let connected = true;
    historyClock = () => Date.UTC(2026, 0, 1);
    historyStandIn = async params => {
      if (!connected) throw new Error('The original browser profile extension is not connected');
      return cases.browserHistoryStandIn({method: 'Aux.searchHistory', params}).items;
    };
    try {
      return await cases.runHistory(async () => ({history_search: tools.madeFor('history_search'), history_read: tools.madeFor('history_read')}), (on: boolean) => { connected = on; });
    } finally {
      historyStandIn = undefined;
      historyClock = undefined;
    }
  }};
  // Channels (channels.md): their pipeline runs chats on this server.
  const [{createChannels}, {createChannelStore}, {neutralizePromptInjectionSyntax}, {daemonChannelSecrets}, {requestInShort}, {secretReferences}] = await Promise.all([import('../channels/runtime.ts'), import('../aux-modules.ts'),
    import('../history/context-helpers.ts'), import('../channels/secrets.ts'), import('../engine/popover.ts'), import('../secret-references.ts')]);
  const references = await secretReferences(daemon);
  const channelStore = createChannelStore({stateDb: bindings.stateDb, stores: {channels: bindings.stores.channels}}) as never;
  const loadedAgent = async (accountId: number, chatId: string) => (await server.getLoadedAgent(accountId, chatId)?.catch(() => undefined)) as
    {acceptsSteering: boolean; reentryDue?: boolean; resolveSuspension(toolCallId: string, response: unknown): void; rejectSuspension(toolCallId: string, error: string): void} | undefined;
  const channels = createChannels({
    database: accountId => daemon.data.stateSqlite(accountId), store: channelStore, logger: daemon.logger,
    chats: store as never,
    // A channel turn is two rows, the framing and the person's text: the session takes them together (engine/session.ts
    // prompt, steer and interruptSteer), and the server's entries hand on what they are given.
    server: {
      begin: (accountId, chatId, messages) => server.begin(accountId, chatId, messages as never), steer: (accountId, chatId, messages) => server.steer(accountId, chatId, messages as never),
      interruptSteer: (accountId, chatId, messages) => server.interruptSteer(accountId, chatId, messages as never), waitForIdle: (accountId, chatId) => server.waitForIdle(accountId, chatId),
      isRunning: (accountId, chatId) => server.isRunning(accountId, chatId), acceptsSteering: async (accountId, chatId) => !!(await loadedAgent(accountId, chatId))?.acceptsSteering,
      async resolveSuspension(accountId, chatId, toolCallId, response) {
        const agent = await loadedAgent(accountId, chatId) ?? (await server.prewarm(accountId, chatId), await loadedAgent(accountId, chatId));
        agent?.resolveSuspension(toolCallId, response);
        if (agent?.reentryDue) await server.reenter(accountId, chatId);
      },
      async rejectSuspension(accountId, chatId, toolCallId, error) {
        const agent = await loadedAgent(accountId, chatId) ?? (await server.prewarm(accountId, chatId), await loadedAgent(accountId, chatId));
        agent?.rejectSuspension(toolCallId, error);
        if (agent?.reentryDue) await server.reenter(accountId, chatId);
      },
    },
    models: accountId => models(accountId) as never,
    usage: async (accountId, chat) => {
      const [{cliStatus}, {USAGE_PROVIDERS}] = await Promise.all([import('../aux-modules.ts'), import('../models/subscription-usage.ts')]);
      const reported = (cliStatus.get(chat.id) as {limits?: {label: string; usedPercent: number; resetsAt?: string}[] | null} | null)?.limits;
      if (reported?.length) return reported.map(({label, usedPercent, resetsAt}) => ({label, usedPercent, resetsAt: resetsAt ? Math.floor(Date.parse(resetsAt) / 1000) : null}));
      const provider = chat.model?.provider;
      if (!provider || !Object.hasOwn(USAGE_PROVIDERS, provider)) return [];
      const windows = (await models(accountId).getSubscriptionUsage(provider))?.windows ?? [];
      return windows.map(({id, usedPercent, resetsAt}) => ({label: USAGE_WINDOW_LABELS[id], usedPercent, resetsAt}));
    },
    defaultModel: accountId => bindings.settings(accountId).get('defaultModel') as never,
    // An unpaired sender's chat never runs on a local agent CLI, whose own tools read past Aux's gate: its own model when
    // that is none, else the account's default, else the first model of a connected provider.
    answersOnlyModel: async (accountId, own) => {
      const cli = await import('./models.ts').then(module => module.providerCli(daemon)).catch(() => undefined), local = (selection?: {provider: string}) => !selection || !!cli?.owns(selection.provider);
      const usual = bindings.settings(accountId).get('defaultModel') as {provider: string; modelId: string} | undefined;
      if (!local(own)) return own;
      if (!local(usual)) return usual;
      const first = (await models(accountId).listAvailable()).find(model => !local(model));
      return first && {provider: first.provider, modelId: first.id};
    },
    // The prompt thread's framing: the system message, then the user text. The system message names no `channel` skill:
    // the skill's `channel` object is not built in this daemon, so nothing points the agent at it.
    frame: input => prompts.channelUserText(input as never, {neutralize: neutralizePromptInjectionSyntax}),
    context: input => prompts.channelSystemMessage(input, {neutralize: neutralizePromptInjectionSyntax}),
    attachments: {folder: (accountId, chatId) => ensureTaskFolder(daemon, accountId, chatId), awaited: work => daemon.boundary.awaited(work)},
    transcribe: async filePath => (await import('../channels/transcribe.ts')).transcribeVoiceNote(daemon, filePath),
    approvalScope: scope => requestInShort(scope as never),
    async notify(accountId, {title, message, contextMessage, requireInteraction}) {
      if (!daemon.bridge.status({accountId} as never).connected) return;
      await daemon.bridge.runCommand({method: 'Aux.showNotification', params: {title, message, contextMessage, type: 'basic', requireInteraction}}, {accountId} as never);
    },
    onStop: (label, stop) => daemon.onStop(label, stop),
    connectionConfigValid: config => bindings.stores.channels.connectionConfigSchema.safeParse(config).success,
    secrets: daemonChannelSecrets(daemon),
    resolveSecret: value => references.resolveValue(value),
  });
  daemon.channelRuntime = channels;
  daemon.bus.on('session:updated', ({data}: {data?: {accountId?: number; sessionId?: string; session?: {suspension?: unknown} | null}}) => {
    if (data?.accountId === undefined || !data.sessionId || !data.session) return;
    void channels.pipeline.suspensionChanged(data.accountId, data.sessionId, data.session.suspension as never)
      .catch(error => daemon.logger.warn('[Channels] a question answered elsewhere was not settled in the channel', {error}));
  });
  // Live streaming preview edits for active channel runs (75–300 ms coalesced edits on the same outbox message).
  daemon.bus.on('session:event', ({data}: {data?: {accountId?: number; sessionId?: string; event?: unknown}}) => {
    if (data?.accountId === undefined || !data.sessionId || !data.event) return;
    channels.pipeline.handleSessionEvent(data.accountId, data.sessionId, data.event);
  });
  daemon.channels = channels.hook;
  daemon.agentTools = {
    async createChat(accountId, options) {
      const made = store.insert(accountId, options);
      await server.prewarm(accountId, made.id);
      return made;
    },
    async toolsOf(accountId, chatId) {
      const agent = await server.getLoadedAgent(accountId, chatId) ?? (await server.prewarm(accountId, chatId), await server.getLoadedAgent(accountId, chatId));
      // Plus start_coder and workflow, made for the chat even where its list leaves them out.
      const chat = store.get(accountId, chatId), extra = chat ? toolsetOf(accountId, chat as never) : undefined;
      const made = Object.fromEntries((['start_coder', 'workflow'] as const).flatMap(name => {
        const tool = extra?.madeFor(name);
        if (tool && agent) extra!.bind(agent as never);
        return tool ? [[name, tool]] : [];
      }));
      return {...made, ...Object.fromEntries((agent?.tools ?? []).map(tool => [tool.name, tool]))} as never;
    },
    formatAgentList,
    async settled(accountId) {
      const workflows = () => [...backgroundRuns].flatMap(([run, owner]) => owner.accountId === accountId ? [run] : []);
      do {
        await Promise.allSettled(workflows());
        await server.waitForAccountIdle(accountId);
      } while (workflows().length);
    },
  };
  liveServers.set(daemon, Object.assign(server, {
    hasBackgroundWork: (accountId: number, chatId: string) =>
      !!background.get(`${accountId}:${chatId}`)?.entries().some(entry => entry.state.status === 'running') ||
      [...backgroundRuns.values()].some(run => run.accountId === accountId && run.chatId === chatId),
  }));
  // A standalone Fast Action already has a final answer. An idle parent
  // displays it directly, without asking a provider to paraphrase it. Busy
  // parents still receive the ordinary queued notification after their turn.
  async function recordRoutineReceipt(accountId: number, chatId: string, notice: RoutineNotice) {
    const loaded = server.getLoadedAgent(accountId, chatId);
    const agent = loaded && await loaded.catch(() => undefined);
    const chat = store.get(accountId, chatId);
    if (chat?.trigger?.type !== 'standalone-routine' || chat.status !== 'idle' ||
        server.isRunning(accountId, chatId) || server.getLoadedAgent(accountId, chatId) !== loaded ||
        [chat.queuedMessages, chat.steeringMessages].some(queue => Array.isArray(queue) && queue.length) ||
        store.rewindState(accountId, chatId).rewind) return false;
    const turnId = randomUUID(), timestamp = Date.now();
    const reply = {role: 'assistant', content: [{type: 'text', text: notice.content}], stopReason: 'stop',
      timestamp, completedAt: timestamp, usage: zeroUsage(), auxLocalAction: true};
    chatStore.auxObserveRun(accountId, chatId);
    // These non-user rows append synchronously, keeping the receipt together
    // even if the next run or the person's follow-up arrives immediately.
    for (const row of [{role: 'turn-lifecycle', event: 'started', turnId, timestamp}, notice, reply,
      {role: 'turn-lifecycle', event: 'finished', turnId, timestamp}]) store.appendMessage(accountId, chatId, row);
    agent?.messages.push(notice as never, reply as never);
    void daemon.bus.emit('session:transcript-changed', {accountId, sessionId: chatId});
    if (!daemon.shuttingDown) void notificationWork.run(() => alerts.completion(accountId, chatId, {message: reply}))
      .catch(error => daemon.logger.warn('[TaskCompletionNotification] failed', {error}));
    return true;
  }
  return Object.assign(server, {streams: serveChatStreams(daemon, server, store), resumeWorkflowCheckpoint, recordRoutineReceipt});
}
