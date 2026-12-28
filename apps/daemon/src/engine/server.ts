import {modelNotes, promptForModel, SIDECHAT_DIRECTIVE} from '../prompts/system.ts';
import {FORK_WITHOUT_COPY, subagentDirective} from '../prompts/subagents.ts';
import {forkDirective} from '../swarm/prompts.ts';
import {chatContext} from '../data/chat-store.ts';
import {mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import type {AgentMessage, AgentTool} from '@earendil-works/pi-agent-core';
import {cleanupSessionResources, getSupportedThinkingLevels, type Api, type Model, type ModelThinkingLevel} from '@earendil-works/pi-ai';
import {fitThinkingLevel} from '../../../shared/thinking-level.ts';
import {isRetiredModelChoice} from '../models/selection.ts';
import {cacheRetentionOf, chatSystemPrompt, loadedState, modelFailureText, resolveChatModel, type PromptCheck, type StoredChat} from './load.ts';
import {isTrustedWithRawToolOutput, type Row} from './convert.ts';
import {conversionTextFor} from './conversion-text.ts';
import {modelFamily, toolsForModel} from './model-tools.ts';
import {writeSummary} from './summary.ts';
import {COMPACTION_NUDGE, isCompactionSummary} from '../prompts/background.ts';
import {SUBAGENT_PROFILES} from './subagents.ts';
import {discoveredInstructionsUpdate, instructionsUpdate, instructionStateAtBoundary, knownInstructionPaths, withUpdates} from './instructions.ts';
import {classifyCredentialFailure, streamWithCredentials} from '../models/rate-limits.ts';
import {normalizeMessageControls, reportedTotalTokens, type ActiveSubagentSummary, type CompactionSettings, type MessageControls} from './compaction.ts';
import {artifactChanges, artifactsSnapshot, mergeFilesChanged, type ArtifactsSnapshot} from './artifacts.ts';
import {ChatSession, CLI_WAKE, CLI_WAKE_KIND, DEFAULT_TITLES, fallbackTitle, type ChatStatus, type ChatStore, type LastPayloadSnapshot, type SessionEvent, type SavedSummaries, type RetrySettings, type SessionOptions, type SessionUserHooks, type StoredRow, type Suspension} from './session.ts';
import type {UserHooksRuntime} from './user-hooks.ts';
import {createGoals, type Goal, type GoalAction, type GoalHost} from './goal.ts';
import {planning} from './permissions.ts';
import {buildPortableContextBrief, lastAssistantModel, openTodosOf, recentAttachedTabs} from './handoff.ts';

/** Why a channel chat for unpaired senders does not run on a local agent CLI's model. */
export const UNPAIRED_CLI_MODEL = 'This chat answers people who are not paired with its bot, so it cannot run on a local agent. Choose another model for it.';

export function providerSessionId(chat: {id: string; parentId?: string | null; branchedFrom?: string | null; trigger?: {type?: string; profile?: string} | null}): string {
  const {type, profile = 'default'} = chat.trigger ?? {};
  if (chat.branchedFrom) return chat.branchedFrom;
  if (!chat.parentId) return chat.id;
  if (type === 'sidechat' || (type === 'subagent' && SUBAGENT_PROFILES[profile]?.fork)) return chat.parentId;
  return type === 'subagent' ? `${chat.parentId}:${profile}` : chat.id;
}

import {createProviderQuestions} from './provider-questions.ts';
import {DaemonError} from '../errors.ts';

type UserMessage = Parameters<ChatSession['followUp']>[0];
type Chat = StoredChat & {title?: string | null; cwd?: string; toolState?: unknown; ephemeral?: boolean};
type PlanApproval = {id: string; replyAt: number; message: Exclude<UserMessage, readonly unknown[]> & {metadata: {planApprovalId: string}}; pending: boolean};
const planApprovalOf = (chat: Chat | undefined) => (chat?.toolState as {planApproval?: PlanApproval} | undefined)?.planApproval;
type Selection = {provider?: string; modelId?: string; thinkingLevel?: string; fastMode?: boolean; [key: string]: unknown};
/** The parts of Aux's chat store (stores/sessions.mjs) the server uses. */
export interface ServerChatStore {
  get(accountId: number, sessionId: string): Chat | undefined;
  update(accountId: number, sessionId: string, fields: Record<string, unknown>): unknown;
  watchTitle?(accountId: number, sessionId: string): {unchanged(): boolean; close(): void};
  appendMessage(accountId: number, sessionId: string, message: unknown): void | string | Promise<void | string>;
  listAllMessageRows(accountId: number, sessionId: string): Promise<{id: string; msg: Record<string, unknown>}[]>;
  listContextMessageRows?(accountId: number, sessionId: string): Promise<{id: string; msg: Record<string, unknown>}[]>;
  setTurnFilesChanged?(accountId: number, sessionId: string, turnId: string, filesChanged: unknown[]): void;
  stopSession?(accountId: number, sessionId: string, status: 'interrupted'): boolean;
  listFull?(accountId: number, options: Record<string, unknown>): {id: string; parentId?: string | null}[];
  getLatestTurn?(accountId: number, sessionId: string): {turnId: string; userMessage?: unknown[]; finalAssistantMessage?: unknown[]; finishedAt?: Date | null} | undefined;
  recordTurnResumeAttempt?(accountId: number, sessionId: string): number | null;
  abortRunningSession?(accountId: number, sessionId: string, reason: {kind: string}, status: 'aborted' | 'errored'): boolean;
  /** A staged rewind (stores/rewind.mjs): whether one waits, and its commit, which cuts the turns it hid. */
  rewindState?(accountId: number, sessionId: string): {rewind: unknown};
  commitRewind?(accountId: number, sessionId: string): Promise<boolean>;
}
export type Recovered = {resumed: string[]; skipped: string[]; exhausted: string[]};
export const MAX_RESUME_ATTEMPTS = 3;
/** Run recovery's refusal once the server is closing. */
export const AGENT_ADMISSION_CLOSED = 'AUX_AGENT_ADMISSION_CLOSED';
export interface ServerOptions {
  /** A local agent CLI's chat (entry-hooks.md B4): the UI language for its turns, the end of its warm process, and
   * whether the account wants the CLI's next-prompt suggestions (Settings › Agent). */
  cli?: {language?(accountId: number): Promise<string | undefined>; closeChat(chatId: string, keepGrants?: boolean): void | Promise<void>; suggestions?(accountId: number): boolean;
    processes?(accountId: number, chatId: string): import('./session.ts').ChatProcesses;
    workFolder?(accountId: number, chatId: string): ReturnType<import('./session.ts').ChatWorkFolder>;
    /** The chat's folder on an SSH host, when its Project is an SSH Project: its CLI runs there (provider-cli drivers.mjs). */
    remote?(accountId: number, chatId: string): import('./session.ts').ChatRemote | undefined} | undefined;
  timers?: import('./step-timers.ts').StepTimers | undefined;
  store: ServerChatStore;
  /** The model for a selection, with its key; undefined when the account cannot use it. */
  resolveModel(accountId: number, selection: Selection): Promise<{model: Model<Api>; apiKey?: string | undefined} | undefined>;
  /** Monotonic epoch bumped whenever credentials/models change, enabling epoch-cached `resolveModel()` across turns. */
  modelResolveEpoch?(accountId: number): number | string;
  /** Non-blocking pre-turn checkpoint join (awaited before the first local mutating tool executes). */
  awaitTurnCheckpoint?(accountId: number, sessionId: string): Promise<void>;
  /** Directory for fail-safe cold-cache pruned tool-output archives. */
  archiveDir?(accountId: number, sessionId: string): string;
  /** Why a selection resolves to nothing, for the failure text (5.4). */
  whyUnavailable(accountId: number, selection: Selection): 'unavailable' | 'no-key' | 'not-found';
  defaultSelection(accountId: number, projectId?: string | null): Selection;
  requireProjectModel?(accountId: number, projectId: string | null, selection: Selection): void;
  /** Builds a chat's system prompt (Aux's prompt modules, with the account's scans). */
  buildPrompt(accountId: number, chat: Chat, tools?: string[]): Promise<string>;
  /** The rest of 5.2's checks on a cached prompt: the setup conversation and the account's memory folder. */
  promptCheck?(accountId: number): Omit<PromptCheck, 'agentChanged'>;
  identity?(accountId: number): {snapshot?(): {stamp: string}; stale(chat: {id: string; systemPrompt: string}): boolean; stored(chat: {id: string}, prompt: string, built?: {stamp: string}): void} | undefined;
  /** The provider call; `apiKey` is the model's. */
  stream(accountId: number): SessionOptions['streamFn'];
  cliBinding?: {isCliSession(chat: Chat): boolean; resolve(accountId: number, profileId?: string): Promise<Record<string, unknown>>;
    resolveSpace?(accountId: number, profileId: string, spaceId: string, preferredWindowId?: number): Promise<{windowId: number; anchorTargetId?: string} | undefined>;
    windowOpen(accountId: number, profileId: string, windowId: number): Promise<boolean | undefined>} | undefined;
  /** The chat's tools and the gate for their calls (toolset.ts); none when not given. */
  prepareTools?(accountId: number, chat: Chat): Promise<unknown>;
  /** Retry unavailable providers before reusing an idle chat's tool declarations. */
  retryUnavailableTools?(accountId: number): Promise<void> | undefined;
  /** Settings and live capabilities that determine which tools a new turn can use. */
  toolConfigurationKey?(accountId: number): string;
  /** Optional cache-aware model fallback routing on long rate-limits, quota exhaustion, or 5xx outages. */
  fallback?: {
    pick(accountId: number, primary: {provider: string; modelId: string}, options: {
      projectId?: string | null;
      retryAfterMs?: number | undefined;
      exclude?: ReadonlySet<string>;
    }): Promise<{model: Model<Api>; apiKey?: string | undefined; selection: {provider: string; modelId: string}} | undefined>;
    recordFailure(accountId: number, route: string, info: {kind: string; retryAfterMs?: number | undefined}): void;
    clearCooldown(accountId: number, route: string): void;
  } | undefined;
  /** Optional user-defined lifecycle hooks (`SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`). */
  userHooks?: UserHooksRuntime | undefined;
  /** The chat's `artifacts/` folder, whose files a turn writes count among its changed files. */
  artifactsDir?(accountId: number, chatId: string): string;
  attachmentFolder?(accountId: number, chatId: string): string;
  /** A chosen skill's SKILL.md for the chat, by its attachment. */
  skillFile?(accountId: number, attachment: import('./conversion-text.ts').Attachment): string | undefined;
  /** Optional opt-in Verify-on-Stop check executed before a clean coding turn ends. */
  verifyOnStop?(accountId: number, sessionId: string, turn: {turnId: string; signal: AbortSignal; messages: readonly Record<string, unknown>[]; record(row: Record<string, unknown>): Promise<void>}): Promise<void>;
  /** Where a chat keeps its background summary (11.4a): a file of its own, so no chat event or record read carries it. */
  summariesFile?(accountId: number, chatId: string): string;
  prepareAttachments?(accountId: number, chat: Chat, rows: readonly Row[]): Promise<Row[]>;
  prepareImage?: import('../tools/model-images.ts').ModelImagePreparer;
  taskFolder?(accountId: number, chatId: string): void;
  clearChatSecrets?(accountId: number, sessionId: string): void;
  toolset?(accountId: number, chat: Chat): {tools: AgentTool<any>[]; prepareBrowser?(): Promise<void>; folders?(): string[]; access?(): 'read-only' | 'guard' | 'full-access'; answersOnly?: boolean; permit(call: {tool: string; args: unknown}): {verdict: 'allow' | 'deny' | 'ask'; scope?: unknown};
    approveFileOnce?(toolCallId: string, scope: unknown): void; remember(call: {tool: string; args: unknown; scope?: unknown}): void; dispose(): Promise<void>; interrupted?(): unknown; steered?(message: unknown): unknown; compacted?(): unknown;
    bind(session: ChatSession, extras?: {knownInstructions?: Iterable<string>; onInstructionsDiscovered?: (items: readonly import('./hooks.ts').DiscoveredInstruction[]) => void}): void;
    fitResult(message: object, tool: string, toolCallId: string, result: {content: unknown[]; details?: unknown}): {content: unknown[]; details?: unknown};
    policy?(fields: {permissionMode?: string | null; permission?: unknown; runtimeConfig?: Record<string, unknown> | null; plan?: boolean}): void};
  /** A chat's title from its first message (14): one small call on the account's title model. */
  title?(accountId: number, chat: Chat, firstMessage: string, signal: AbortSignal): Promise<{text: string; stopReason?: string} | undefined>;
  /** The account's automatic provider retry policy (10.1), read live for each retry decision. */
  retry?(accountId: number): RetrySettings | undefined;
  /** The account's compaction settings for the chat's model (11.1) and the summary's instruction (11.4). */
  compaction?(accountId: number, model: Model<Api>): CompactionSettings & {threshold: number; prompt(instructions?: string, update?: boolean): string};
  /** Goal mode (9.6): the chat's own background work, a CLI chat's one-shot check, and the chats whose goal is active. */
  goals?: Pick<GoalHost, 'background' | 'ask'> & {active(accountId: number): string[]};
  /** A run left by a previous process was given up (10.3): it has ended without an `agent_end`. */
  onRunGivenUp?(accountId: number, sessionId: string): void;
  /** One entry per active chat in /health. The release function retires just this run. */
  trackRunning?(chatKey: string): () => void;
  /** Holds the Mac out of idle sleep while a chat is `running` (keep-awake.ts, 3); answers its release. */
  holdAwake?(accountId: number): () => void;
  onSuspension?(accountId: number, sessionId: string, suspension: Suspension, again?: boolean): void;
  /** Told of each session event, for the chat's live view. */
  onEvent?(accountId: number, sessionId: string, event: SessionEvent): void;
  logger?: {info?(message: string, fields?: object): void; warn(message: string, fields?: object): void; error?(message: string, fields?: object): void};
}

/** A chat's saved summaries (11.4a), or none: a missing or unreadable file is a summary to write again. */
function savedSummaries(file: string | undefined): SavedSummaries | undefined {
  if (!file) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as SavedSummaries;
  } catch {
    return undefined;
  }
}

/** A refusal a procedure answers as its own code: the trpc layer maps a DaemonError to it (a plain Error with a `code` was a
 * 500 that only carried the word as its `appCode`). */
const conflict = (message: string) => new DaemonError('CONFLICT', message);

export function createAgentServer(options: ServerOptions) {
  const {store} = options;
  const loaded = new Map<string, Promise<ChatSession>>(), loadedSessions = new Map<string, ChatSession>(), loading = new Set<string>(), running = new Map<string, Promise<unknown>>();
  const planStarts = new Map<string, Promise<void>>();
  const lastUsed = new Map<string, {accountId: number; sessionId: string; at: number}>(), disposing = new Map<string, Promise<void>>();
  /** Chats a delete is stopping (sessions.delete): none takes new work, a sub-agent's or routine's notice of its end included;
   * what already runs is still stopped, waited for and disposed. */
  const deleting = new Map<string, number>();
  /** `summarising`: chats writing a background summary (11.4a), which are not let go until it is done. */
  const compacting = new Set<string>(), summarising = new Set<string>(), idleMs = 5 * 60_000;
  const toolConfigurations = new WeakMap<ChatSession, string>();
  const providerResourceUsers = new Map<string, number>();
  /** Each loaded chat's toolset (a policy change reaches it), and the running chats whose binding changed (let go after the run). */
  const toolsets = new Map<string, {policy?(fields: object): void}>(), stale = new Set<string>();
  const key = (accountId: number, sessionId: string) => `${accountId}:${sessionId}`;
  const rememberUse = (accountId: number, sessionId: string) => {
    const id = key(accountId, sessionId);
    if (loaded.has(id)) {
      lastUsed.set(id, {accountId, sessionId, at: Date.now()});
      armSweep();
    }
  };
  /** The chats holding the Mac awake (3): while `running`, so not while one waits on its user, and never past its run. */
  const awake = new Map<string, () => void>();
  const keepAwake = (accountId: number, sessionId: string, on: boolean) => {
    const id = key(accountId, sessionId);
    if (!on) {
      awake.get(id)?.();
      awake.delete(id);
    } else if (!awake.has(id) && options.holdAwake) awake.set(id, options.holdAwake(accountId));
  };
  /** A goal lives in the chat's `tool_state` (its local state, never synced). */
  const goals = createGoals({
    chat: (accountId, chatId) => {
      const chat = store.get(accountId, chatId) as (Chat & {toolState?: {goal?: Goal} | null; status?: string}) | undefined;
      return chat && {goal: chat.toolState?.goal, status: chat.status, subagent: chat.trigger?.type === 'subagent'};
    },
    save: (accountId, chatId, goal) => {
      const chat = store.get(accountId, chatId) as {toolState?: Record<string, unknown> | null} | undefined;
      if (chat) store.update(accountId, chatId, {toolState: {...chat.toolState, goal}});
    },
    background: (accountId, chatId) => options.goals?.background(accountId, chatId) ?? {processes: [], subagents: false},
    ask: (accountId, chatId, system, text, signal) => options.goals ? options.goals.ask(accountId, chatId, system, text, signal) : Promise.reject(new Error('No check for this chat.')),
  });
  const chatOf = (accountId: number, sessionId: string) => {
    const chat = store.get(accountId, sessionId);
    if (!chat) throw Object.assign(new Error('Session not found'), {code: 'NOT_FOUND'});
    return chat;
  };
  const settledPlanApproval = (accountId: number, sessionId: string, commandId?: string) => {
    const chat = store.get(accountId, sessionId), approval = planApprovalOf(chat);
    if (approval?.pending && (commandId === undefined || approval.id === commandId))
      return {toolState: {...chat?.toolState as object, planApproval: {...approval, pending: false}}};
  };

  const providerQuestions = createProviderQuestions(store, async ({accountId, sessionId}, message) => {
    const agent = await session(accountId, sessionId);
    if (agent.acceptsSteering || agent.status === 'suspended') {
      await agent.steer(message as UserMessage);
      return;
    }
    await startRun(accountId, sessionId, chat => chat.prompt(message as UserMessage),
      input => (input as typeof message).metadata?.providerQuestionId === message.metadata.providerQuestionId);
  });

  /** What the session keeps goes to Aux's chat store: rows first, then the chat's record. */
  const chatStore = (accountId: number, sessionId: string): ChatStore => ({
    appendMessage: async (row: StoredRow) => {
      await store.appendMessage(accountId, sessionId, row);
      const commandId = (row as {metadata?: {planApprovalId?: string}}).metadata?.planApprovalId;
      const admitted = commandId && settledPlanApproval(accountId, sessionId, commandId);
      if (admitted) store.update(accountId, sessionId, admitted);
    },
    setStatus: (status: ChatStatus) => {
      store.update(accountId, sessionId, {status, ...(status !== 'running' && settledPlanApproval(accountId, sessionId))});
      keepAwake(accountId, sessionId, status === 'running');
    },
    setQueues: ({queuedMessages, steeringMessages}) => void store.update(accountId, sessionId, {queuedMessages, steeringMessages}),
    setSummaries: summaries => {
      const file = options.summariesFile?.(accountId, sessionId);
      if (!file) return;
      // What is saved spares a summary on the next load; a failed write only means that load writes it again.
      try {
        if (!summaries.held && !summaries.spent) return void rmSync(file, {force: true});
        mkdirSync(path.dirname(file), {recursive: true});
        writeFileSync(`${file}.tmp`, JSON.stringify(summaries));
        renameSync(`${file}.tmp`, file);
      } catch (error) {
        options.logger?.warn('[AgentServer] A background summary could not be saved', {sessionId, error});
      }
    },
    setContextWindow: contextWindow => {
      const {provider, modelId} = store.get(accountId, sessionId)?.model ?? {};
      store.update(accountId, sessionId, {contextWindow: {...contextWindow, provider, modelId}});
    },
    setSuspension: (suspension: Suspension | null) => {
      store.update(accountId, sessionId, {suspension});
      if (suspension && !suspension.resolvedAt) options.onSuspension?.(accountId, sessionId, suspension);
    },
    // The chat's artifacts/ folder as the turn begins, so the files written there during it count (engine/artifacts.ts).
    startTurn: turnId => {
      const dir = options.artifactsDir?.(accountId, sessionId);
      if (dir) artifactTurns.set(turnId, {dir, snapshot: artifactsSnapshot(dir)});
    },
    finishTurn: (turnId, {filesChanged, interrupted}) => {
      const begun = artifactTurns.get(turnId);
      artifactTurns.delete(turnId);
      const all = begun ? mergeFilesChanged([...filesChanged as never[], ...artifactChanges(begun.dir, begun.snapshot)]) : filesChanged;
      store.setTurnFilesChanged?.(accountId, sessionId, turnId, all);
      if (interrupted) store.stopSession?.(accountId, sessionId, 'interrupted');
    },
  });
  /** Each turn's artifacts/ folder as it began, until it finishes. */
  const artifactTurns = new Map<string, {dir: string; snapshot: ArtifactsSnapshot}>();

  async function restoreCliBinding(accountId: number, sessionId: string) {
    type BoundChat = Chat & {createdAt?: Date; browserBinding?: Record<string, unknown> | null};
    const chat = chatOf(accountId, sessionId) as BoundChat, binding = chat.browserBinding;
    const cli = options.cliBinding;
    if (!cli) return;
    const isCli = cli.isCliSession(chat);
    if (isCli && !binding?.browserMode) return void store.update(accountId, sessionId, {browserBinding: binding ? {...binding, browserMode: 'default'} : await cli.resolve(accountId)});
    const {profileId, windowId} = (binding ?? {}) as {profileId?: unknown; windowId?: unknown};
    if (chat.incognito || binding?.browserMode !== 'default' || typeof profileId !== 'string' || !profileId) return;
    if (typeof binding.spaceId === 'string' && binding.spaceId) {
      // The CLI Project launcher manages its window explicitly. A restored
      // browser chat or routine may only move within its original Space.
      if (isCli || !cli.resolveSpace) return;
      const preferred = typeof windowId === 'number' ? windowId : undefined;
      const fresh = await cli.resolveSpace(accountId, profileId, binding.spaceId, preferred).catch(() => undefined);
      if (fresh?.windowId === preferred) return;
      const current = store.get(accountId, sessionId) as BoundChat | undefined;
      if (!current || current.incognito || !isDeepStrictEqual(current.createdAt, chat.createdAt) || !isDeepStrictEqual(current.browserBinding, binding)) return;
      const {anchorTargetId: _anchor, windowId: _window, ...kept} = binding;
      store.update(accountId, sessionId, {browserBinding: {...kept, ...fresh}});
      return;
    }
    // A routine inherits its parent's profile, deliberately without a window. Resolve it afresh for this run,
    // before constructing any tools. Never guess a profile for a task with no binding.
    const routine = chat.trigger?.type === 'routine' || chat.trigger?.type === 'standalone-routine';
    if (typeof windowId === 'number' && Number.isInteger(windowId)) {
      if (await cli.windowOpen(accountId, profileId, windowId) !== false) return;
    } else if (!routine || windowId != null) return;
    const fresh = await cli.resolve(accountId, profileId).catch((error: unknown) => {
      if (isCli) throw error;
      options.logger?.warn(`[CliBinding] session=${sessionId} could not resolve a browser window; kept`, {error});
    });
    if (!fresh || fresh.profileId !== profileId || fresh.browserMode !== 'default' || !Number.isInteger(fresh.windowId)) return;
    // A bridge round trip can race a session edit. Never overwrite a new route with an older answer.
    const current = store.get(accountId, sessionId) as BoundChat | undefined;
    if (!current || current.incognito || !isDeepStrictEqual(current.createdAt, chat.createdAt) || !isDeepStrictEqual(current.browserBinding, binding)) return;
    const {anchorTargetId: _old, ...kept} = binding;
    store.update(accountId, sessionId, {browserBinding: {...kept, windowId: fresh.windowId, ...fresh.anchorTargetId ? {anchorTargetId: fresh.anchorTargetId} : {}}});
    options.logger?.info?.(`[CliBinding] session=${sessionId} bound to window ${fresh.windowId as number}`);
  }

  /** Loads a chat into a session (5): its prompt, its model, its context and its queues. */
  async function load(accountId: number, sessionId: string): Promise<ChatSession> {
    const readContext = (chatOf(accountId, sessionId).latestCompactionMessageOffset ?? 0) > 0 && typeof store.listContextMessageRows === 'function';
    const [, rows] = await Promise.all([
      restoreCliBinding(accountId, sessionId),
      Promise.resolve().then(() => readContext ? store.listContextMessageRows!(accountId, sessionId) : store.listAllMessageRows(accountId, sessionId)),
    ]);
    const chat = chatOf(accountId, sessionId), state = loadedState(chat, rows), identity = options.identity?.(accountId);
    let preparedToolset: ReturnType<NonNullable<ServerOptions['toolset']>> | undefined;
    let toolConfiguration: string | undefined;
    // Stored back only while the chat is still in the Project it was built for (5.2).
    const keep = (id: string, text: string, projectId: string | null, builtStamp?: {stamp: string}) => {
      if ((store.get(accountId, id)?.projectId ?? null) !== projectId) return;
      store.update(accountId, id, {systemPrompt: text});
      identity?.stored({id}, text, builtStamp);
    };
    // 5.2a: the prompt in effect is the stored one with the instruction updates since; the checks are made on it. With a
    // conversation under way, a prompt rebuilt for the chat itself is kept back until the model is known.
    const stored = chat.systemPrompt, sideChat = chat.trigger?.type === 'sidechat';
    const boundaryState = sideChat ? {prompt: stored, discoveredPaths: knownInstructionPaths(state.context)} : instructionStateAtBoundary(stored, state.context);
    const effective = boundaryState.prompt;
    const underWay = !sideChat && !!stored && state.context.some(message => message.role !== 'compaction');
    let rebuilt: {text: string; projectId: string | null; stamp?: {stamp: string}} | undefined;
    const buildPrompt = async () => {
      options.taskFolder?.(accountId, chat.id);
      do {
        toolConfiguration = options.toolConfigurationKey?.(accountId);
        await options.prepareTools?.(accountId, chat).catch(() => {});
      } while (toolConfiguration !== options.toolConfigurationKey?.(accountId));
      preparedToolset = options.toolset?.(accountId, chat);
      let builtStamp: {stamp: string} | undefined;
      return chatSystemPrompt({...chat, systemPrompt: effective}, {
        check: {...options.promptCheck?.(accountId), ...identity ? {agentChanged: (cached: StoredChat) => identity.stale(cached)} : {}},
        build: async built => {
          if (built.id === chat.id) builtStamp = identity?.snapshot?.();
          return options.buildPrompt(accountId, built as Chat, built.id === chat.id ? preparedToolset?.tools.map(tool => tool.name) : undefined);
        },
        parent: child => child.parentId ? store.get(accountId, child.parentId) : undefined,
        store: (id, text, projectId) => id === chat.id && underWay ? void (rebuilt = {text, projectId, ...builtStamp ? {stamp: builtStamp} : {}}) : keep(id, text, projectId, id === chat.id ? builtStamp : undefined),
      });
    };
    const loadResolveEpoch = options.modelResolveEpoch ? `ext:${options.modelResolveEpoch(accountId)}` : undefined;
    const findModel = async () => {
      const retired = isRetiredModelChoice(chat.model);
      const fallback = retired ? options.defaultSelection(accountId, chat.projectId) : chat.model;
      options.requireProjectModel?.(accountId, chat.projectId, fallback);
      const own = retired ? undefined : await options.resolveModel(accountId, chat.model);
      const defaulted = retired ? await options.resolveModel(accountId, fallback) : undefined;
      const same = (a: Selection, b: Selection) => a.provider === b.provider && a.modelId === b.modelId;
      try {
        return resolveChatModel(chat, {
          resolve: selection => {
            const found = same(selection, chat.model) ? own : same(selection, fallback) ? defaulted : undefined;
            return found ? {model: {...found, selection}, selection} : {failure: {kind: options.whyUnavailable(accountId, selection), provider: String(selection.provider), modelId: String(selection.modelId)}};
          },
          defaultSelection: () => fallback,
          store: (id, selection) => void store.update(accountId, id, {model: selection}),
        });
      } finally {
        // Policy can change while the provider list is resolved; the current policy decides the failure a caller sees.
        options.requireProjectModel?.(accountId, chat.projectId, fallback);
      }
    };
    // Browser negotiation and prompt construction are independent of credential/model resolution.
    // Wait for both even on failure so a partially prepared toolset can be disposed.
    const [promptResult, modelResult] = await Promise.allSettled([buildPrompt(), findModel()] as const);
    if (promptResult.status === 'rejected' || modelResult.status === 'rejected') {
      await preparedToolset?.dispose();
      throw promptResult.status === 'rejected' ? promptResult.reason : (modelResult as PromiseRejectedResult).reason;
    }
    const resolved = modelResult.value, toolset = preparedToolset;
    // A channel chat for unpaired senders has no tools (engine/toolset.ts), and a local agent CLI brings its own, which read
    // past Aux's gate: such a chat runs on no CLI, whoever chose its model.
    if (resolved.model.api === 'aux-provider-cli' && toolset?.answersOnly) {
      await toolset?.dispose();
      throw new Error(UNPAIRED_CLI_MODEL);
    }
    const tools = toolsForModel(toolset?.tools ?? [], resolved.model, {nativeComputer: chat.runtimeConfig?.nativeComputer === true});
    const providerSession = providerSessionId(chat);
    let providerSessionHeld = false;
    const releaseProviderSession = () => {
      if (!providerSessionHeld) return;
      providerSessionHeld = false;
      const users = (providerResourceUsers.get(providerSession) ?? 0) - 1;
      if (users > 0) {
        providerResourceUsers.set(providerSession, users);
        return;
      }
      providerResourceUsers.delete(providerSession);
      try {
        cleanupSessionResources(providerSession);
      } catch (error) {
        options.logger?.warn?.('[AgentServer] Provider session resources could not be cleaned up', {sessionId: chat.id, error});
      }
    };
    // 5.2a: with a conversation under way, a rebuilt prompt reaches it as an update with the next input, and the requests
    // keep the stored prompt the provider has cached; the chat's next compaction, which rewrites that prefix anyway, stores
    // the prompt in effect. A chat with no conversation yet, or on a local agent CLI, stores the rebuilt prompt as before.
    const cli = resolved.model.api === 'aux-provider-cli', update = rebuilt && !cli ? instructionsUpdate(effective, rebuilt.text) : undefined;
    let base = underWay ? stored : promptResult.value, current = rebuilt?.text ?? (underWay ? effective : base);
    if (rebuilt && cli) keep(chat.id, base = rebuilt.text, rebuilt.projectId, rebuilt.stamp);
    let cancelPendingUpdate: (() => void) | undefined;
    const adopt = () => {
      cancelPendingUpdate?.();
      cancelPendingUpdate = undefined;
      if (sideChat || current === base) return;
      keep(chat.id, base = current, chat.projectId, rebuilt?.stamp);
    };
    // A model family's notes go last (prompts/system.ts `modelNotes`): the chat's model is fixed while it is loaded.
    // For untrusted models that have tools declared, state the untrusted tool-output framing ONCE in the system prompt
    // instead of repeating a 232-byte paragraph on every tool call.
    const untrustedWarning = !isTrustedWithRawToolOutput(resolved.model.id) ? conversionTextFor().TOOL_OUTPUT_WARNING : '';
    const renderPrompt = (names: readonly string[]) => cli ? current
      : [promptForModel(base, names, resolved.model.contextWindow), modelNotes(modelFamily(resolved.model), names), names.length && untrustedWarning ? untrustedWarning : ''].filter(Boolean).join('\n\n');
    const names = tools.map(tool => tool.name);
    const trigger = (chat as {trigger?: {type?: string; source?: string; client?: string; profile?: string; toolCallId?: string; workflowRunId?: string; agent?: {name?: string}} | null}).trigger;
    const side = trigger?.type === 'sidechat' && chat.parentId ? chat.parentId : undefined;
    const fork = trigger?.type === 'subagent' && chat.parentId && SUBAGENT_PROFILES[trigger.profile ?? 'default']?.fork ? chat.parentId : undefined;
    const hasSummarisedParent = (entries: readonly {msg: Record<string, unknown>}[]) =>
      entries.some(row => row.msg.role === 'compaction' && (row.msg as {details?: {sidechatSummarizedParentPrefix?: boolean}}).details?.sidechatSummarizedParentPrefix === true);
    let summarisedParent = hasSummarisedParent(rows);
    if ((side || fork) && !summarisedParent && readContext && rows.length > 0 && Number(rows[0]!.id) > 0) {
      summarisedParent = hasSummarisedParent(await store.listAllMessageRows(accountId, sessionId));
    }
    const parent = (side ?? fork) && !summarisedParent ? store.get(accountId, (side ?? fork)!) : undefined;
    const parentRows = parent
      ? await (!fork && (parent.latestCompactionMessageOffset ?? 0) > 0 && store.listContextMessageRows
        ? store.listContextMessageRows(accountId, parent.id)
        : store.listAllMessageRows(accountId, parent.id))
      : [];
    const spawning = fork ? parentRows.findLastIndex(({msg}) => msg.role === 'assistant' && Array.isArray(msg.content)
      && msg.content.some(part => (part as {type?: string; id?: string}).type === 'toolCall' && (part as {id?: string}).id === trigger!.toolCallId)) : -1;
    const copied = !parent ? [] : fork ? spawning < 0 ? [] : chatContext(parentRows.slice(0, spawning)) : loadedState(parent, parentRows).context;
    const member = trigger?.workflowRunId?.startsWith('swarm:') ? trigger.agent?.name : undefined;
    const directive = side ? SIDECHAT_DIRECTIVE : fork ? [member ? forkDirective(member) : subagentDirective({inherited: true, asks: names.includes('ask_user_question')}),
      ...!summarisedParent && spawning < 0 ? [FORK_WITHOUT_COPY] : []].join('\n\n') : undefined;
    const inherited = directive === undefined ? undefined : {snapshot: copied.filter(message => (message as {role?: string}).role !== 'system') as AgentMessage[],
      directive: {role: 'system-message', kind: side ? 'sidechat' : 'fork', metadata: {}, timestamp: Date.now(), content: directive} as unknown as AgentMessage};
    const stream = options.stream(accountId), compaction = options.compaction?.(accountId, resolved.model);
    // Epoch-cached provider connection resolution: avoids re-querying SQLite/credentials on every tool round inside a
    // turn (and across turns whenever `modelResolveEpoch` is supplied), while still picking up Settings edits immediately.
    let turnResolveEpoch = 0;
    let cachedConnection: {epoch: string; model: Model<Api>; apiKey?: string | undefined} | undefined = loadResolveEpoch !== undefined
      ? {epoch: loadResolveEpoch, model: resolved.model, apiKey: resolved.apiKey}
      : undefined;
    const connected = async (model: Model<Api>) => {
      if (model.api === 'aux-provider-cli' && model.provider !== 'cursor-sdk') return {model, apiKey: resolved.apiKey};
      const epochKey = options.modelResolveEpoch
        ? `ext:${options.modelResolveEpoch(accountId)}`
        : `turn:${turnResolveEpoch}`;
      if (cachedConnection && cachedConnection.epoch === epochKey && cachedConnection.model.id === model.id && cachedConnection.model.provider === model.provider) {
        return {model: cachedConnection.model, apiKey: cachedConnection.apiKey};
      }
      const {selection} = resolved, current = await options.resolveModel(accountId, selection);
      if (!current) {
        cachedConnection = undefined;
        throw new Error(modelFailureText({kind: options.whyUnavailable(accountId, selection), provider: String(selection.provider), modelId: String(selection.modelId)}));
      }
      const {headers: _loaded, ...rest} = model;
      const routed = {...rest, baseUrl: current.model.baseUrl, ...current.model.headers ? {headers: current.model.headers} : {}} as Model<Api>;
      cachedConnection = {epoch: epochKey, model: routed, apiKey: current.apiKey};
      return {model: routed, apiKey: current.apiKey};
    };
    // A CLI chat's own session id, set by its caller, stays.
    // Multi-key BYOK strings (comma/newline-separated) rotate cleanly via `credentialPool` with sticky cache affinity,
    // and optional configured fallback chains transparently switch away from long 429s / 5xx outages.
    const openModelStream = (targetModel: Model<Api>, rawKey: string | undefined, context: Parameters<SessionOptions['streamFn']>[1], streamOptions: Parameters<SessionOptions['streamFn']>[2]) =>
      streamWithCredentials(accountId, targetModel, rawKey, streamOptions?.signal, async apiKey =>
        stream(targetModel, context, {sessionId: providerSessionId(chat as never), ...streamOptions, ...apiKey ? {apiKey} : {}}));

    const streamFn: SessionOptions['streamFn'] = async (model, context, streamOptions) => {
      const current = store.get(accountId, chat.id) ?? chat;
      options.requireProjectModel?.(accountId, current.projectId, resolved.selection);
      const {model: routed, apiKey: rawKey} = await connected(model);
      const fallback = options.fallback;
      if (!fallback || routed.api === 'aux-provider-cli' || !resolved.selection.provider || !resolved.selection.modelId) {
        return openModelStream(routed, rawKey, context, streamOptions);
      }
      const primarySelection = {provider: String(resolved.selection.provider), modelId: String(resolved.selection.modelId)};
      const routeIdOf = (sel: {provider: string; modelId: string}) => `${sel.provider}/${sel.modelId}`;
      const primaryRoute = routeIdOf(primarySelection);
      const tried = new Set<string>();

      // If primary is already cooling down past minSwitchResetMs, jump straight to a healthy configured fallback.
      const prePicked = await fallback.pick(accountId, primarySelection, {projectId: current.projectId}).catch(() => undefined);
      let activeModel = prePicked?.model ?? routed;
      let activeKey = prePicked ? prePicked.apiKey : rawKey;
      let activeRoute = prePicked ? routeIdOf(prePicked.selection) : primaryRoute;
      tried.add(activeRoute);
      let switchReason = prePicked ? 'cooldown' : undefined;

      const isFallbackTrigger = (kind: string) => kind === 'rate_limit' || kind === 'quota' || kind === 'server';
      const tryNextFallback = async (reason: {kind: string; retryAfterMs?: number | undefined}) => {
        // Default 60s cooldown for quota/5xx outages when no explicit Retry-After header is present.
        const waitMs = reason.retryAfterMs ?? (reason.kind === 'rate_limit' ? 60_000 : 120_000);
        fallback.recordFailure(accountId, activeRoute, {kind: reason.kind, retryAfterMs: waitMs});
        const next = await fallback.pick(accountId, primarySelection, {
          projectId: current.projectId,
          retryAfterMs: activeRoute === primaryRoute ? waitMs : undefined,
          exclude: tried,
        }).catch(() => undefined);
        if (!next) return false;
        const nextRoute = routeIdOf(next.selection);
        if (tried.has(nextRoute)) return false;
        tried.add(nextRoute);
        options.logger?.info?.('[FallbackRouter] Switching model route on outage/rate-limit', {
          accountId, sessionId: chat.id, from: activeRoute, to: nextRoute, reason: reason.kind,
        });
        switchReason ??= reason.kind;
        activeModel = next.model;
        activeKey = next.apiKey;
        activeRoute = nextRoute;
        return true;
      };

      let initialStream: Awaited<ReturnType<typeof openModelStream>>;
      for (;;) {
        try {
          initialStream = await openModelStream(activeModel, activeKey, context, streamOptions);
          break;
        } catch (error) {
          const classified = !streamOptions?.signal?.aborted ? classifyCredentialFailure(error) : undefined;
          if (classified && isFallbackTrigger(classified.kind) && await tryNextFallback(classified)) continue;
          throw error;
        }
      }

      const target = initialStream as unknown as Record<PropertyKey, unknown> | null | undefined;
      if (!target || typeof target !== 'object' || !(Symbol.asyncIterator in target)) return initialStream;

      type Ev = {type?: string; message?: {stopReason?: string; errorMessage?: string}; error?: {stopReason?: string; errorMessage?: string}};
      const isVisible = (ev: Ev | undefined) => {
        const t = ev?.type;
        return t === 'text_start' || t === 'text_delta' || t === 'text_end'
          || t === 'thinking_start' || t === 'thinking_delta' || t === 'thinking_end'
          || t === 'toolcall_start' || t === 'toolcall_delta' || t === 'toolcall_end'
          || t === 'done';
      };

      let resolveFinal!: (v: unknown) => void;
      let rejectFinal!: (e: unknown) => void;
      const finalPromise = new Promise<unknown>((res, rej) => { resolveFinal = res; rejectFinal = rej; });
      finalPromise.catch(() => {});
      let startedIter = false;
      let settledResult: Promise<unknown> | undefined;

      async function* driveFallback(): AsyncGenerator<Ev> {
        startedIter = true;
        let currentStream: unknown = initialStream;
        let finalOutcome: unknown;
        try {
          for (;;) {
            const inner = currentStream as AsyncIterable<Ev>;
            let committed = false;
            const buffered: Ev[] = [];
            let switched = false;

            try {
              for await (const received of inner) {
                // The saved message and the streamed completion must agree on the serving route.
                const event = switchReason && received?.type === 'done' && received.message
                  ? {...received, message: {...received.message, auxFallback: {from: primaryRoute, reason: switchReason}}}
                  : received;
                if (!committed) {
                  if (event?.type === 'error') {
                    const errReply = event.error;
                    const classified = !streamOptions?.signal?.aborted && errReply?.stopReason !== 'aborted'
                      ? classifyCredentialFailure(errReply) : undefined;
                    if (classified && isFallbackTrigger(classified.kind) && await tryNextFallback(classified)) {
                      switched = true;
                      break;
                    }
                    for (const b of buffered) yield b;
                    buffered.length = 0;
                    committed = true;
                    finalOutcome = errReply;
                    yield event;
                    continue;
                  }
                  if (isVisible(event)) {
                    committed = true;
                    for (const b of buffered) yield b;
                    buffered.length = 0;
                    if (event.type === 'done') {
                      finalOutcome = event.message;
                      fallback!.clearCooldown(accountId, activeRoute);
                    }
                    yield event;
                    continue;
                  }
                  buffered.push(event);
                  continue;
                }
                if (event?.type === 'done') {
                  finalOutcome = event.message;
                  fallback!.clearCooldown(accountId, activeRoute);
                } else if (event?.type === 'error') {
                  finalOutcome = event.error;
                }
                yield event;
              }
            } catch (error) {
              const classified = !streamOptions?.signal?.aborted ? classifyCredentialFailure(error) : undefined;
              if (!committed && classified && isFallbackTrigger(classified.kind) && await tryNextFallback(classified)) {
                switched = true;
              } else {
                throw error;
              }
            }

            if (switched) {
              for (;;) {
                try {
                  currentStream = await openModelStream(activeModel, activeKey, context, streamOptions);
                  break;
                } catch (err) {
                  const classified = !streamOptions?.signal?.aborted ? classifyCredentialFailure(err) : undefined;
                  if (classified && isFallbackTrigger(classified.kind) && await tryNextFallback(classified)) continue;
                  throw err;
                }
              }
              continue;
            }

            if (!committed && buffered.length) for (const b of buffered) yield b;
            resolveFinal(finalOutcome);
            return;
          }
        } catch (error) {
          rejectFinal(error);
          throw error;
        }
      }

      const gen = driveFallback();
      return {
        [Symbol.asyncIterator]() { return gen; },
        ...(typeof target.result === 'function' ? {
          result: () => settledResult ??= (async () => {
            if (!startedIter) {
              while (!(await gen.next()).done) { /* drain */ }
            }
            return finalPromise;
          })(),
        } : {}),
      } as never;
    };
    const savedEffort = resolved.selection.thinkingLevel;
    // The level as the pages show it (`fitThinkingLevel`): the chat's, else High, else the model's highest below Max.
    const effort = fitThinkingLevel(getSupportedThinkingLevels(resolved.model), typeof savedEffort === 'string' ? savedEffort : undefined) as ModelThinkingLevel;
    const branchedFrom = (chat as {branchedFrom?: string | null}).branchedFrom ?? undefined;
    const safeBranchedFrom = branchedFrom?.replace(/[^a-zA-Z0-9._:-]/g, '');
    const forkNotice = safeBranchedFrom && !cli && state.context.length > 0 && !state.context.some(m => (m as {kind?: string}).kind === 'fork_notice')
      ? {
        role: 'system-message',
        kind: 'fork_notice',
        content: `<fork-notice>This conversation was forked from session ${safeBranchedFrom}. Earlier messages come from the original thread; continue independently without altering the original thread.</fork-notice>`,
        metadata: {branchedFrom: safeBranchedFrom},
        timestamp: Date.now(),
      } as unknown as AgentMessage
      : undefined;
    const initialPending: AgentMessage[] = [
      ...forkNotice ? [forkNotice] : [],
      ...update ? [update as unknown as AgentMessage] : [],
    ];
    const readTrackedSubagents = (onlyActive: boolean): ActiveSubagentSummary[] => {
      const liveChat = store.get(accountId, sessionId);
      const map = (liveChat?.toolState as {subagent?: {subagents?: Record<string, {sessionId?: string; description?: string; profile?: string; group?: string; isRunning?: boolean; isBackground?: boolean}>}} | undefined)?.subagent?.subagents;
      if (!map) return [];
      const out: ActiveSubagentSummary[] = [];
      for (const [id, entry] of Object.entries(map)) {
        const child = store.get(accountId, entry.sessionId ?? id);
        const childStatus = child?.status ?? (entry.isRunning ? 'running' : 'idle');
        if (onlyActive && childStatus !== 'running' && childStatus !== 'suspended') continue;
        if (!onlyActive && !entry.isRunning && childStatus !== 'running') continue;
        out.push({
          taskId: entry.sessionId ?? id,
          description: entry.description ?? child?.title ?? undefined,
          status: childStatus,
          profile: entry.profile,
          group: entry.group,
          isBackground: entry.isBackground,
        });
      }
      return out;
    };
    const storedSuppressedThinking = (chat.toolState as {suppressedThinkingHashes?: unknown} | null)?.suppressedThinkingHashes;
    const suppressedThinkingHashes = Array.isArray(storedSuppressedThinking) ? storedSuppressedThinking.filter((h): h is string => typeof h === 'string') : undefined;
    const storedMessageControls = (chat.toolState as {messageControls?: unknown} | null)?.messageControls;
    const messageControls = storedMessageControls ? normalizeMessageControls(storedMessageControls) : undefined;
    const derivedArchiveDir = options.archiveDir?.(accountId, chat.id)
      ?? (options.artifactsDir ? path.join(path.dirname(options.artifactsDir(accountId, chat.id)), 'pruned-tool-outputs') : undefined);
    const sessionStore = chatStore(accountId, sessionId);
    const origStartTurn = sessionStore.startTurn;
    sessionStore.startTurn = turnId => {
      turnResolveEpoch += 1;
      origStartTurn(turnId);
    };
    const handleDiscoveredInstructions = (files: readonly import('./hooks.ts').DiscoveredInstruction[]) => {
      if (cli) return;
      const fresh = files.filter(f => !boundaryState.discoveredPaths.has(f.path));
      if (!fresh.length) return;
      const delta = discoveredInstructionsUpdate(current, fresh);
      if (!delta) return;
      for (const f of fresh) boundaryState.discoveredPaths.add(f.path);
      current = withUpdates(current, [delta]);
      session.deliverInstructionUpdate(delta as unknown as AgentMessage);
    };
    const session = new ChatSession({
      sessionId: chat.id,
      accountId,
      triggerType: trigger?.type,
      cwd: chat.cwd,
      ...(derivedArchiveDir ? {archiveDir: derivedArchiveDir} : {}),
      ...(suppressedThinkingHashes?.length ? {suppressedThinkingHashes} : {}),
      ...(messageControls && (messageControls.pinned.length || messageControls.excluded.length) ? {messageControls} : {}),
      onSuppressedThinkingChanged: hashes => {
        const liveChat = store.get(accountId, sessionId);
        if (liveChat) store.update(accountId, sessionId, {toolState: {...(liveChat.toolState as Record<string, unknown> | null), suppressedThinkingHashes: hashes}});
      },
      ...(options.awaitTurnCheckpoint ? {awaitTurnCheckpoint: () => options.awaitTurnCheckpoint!(accountId, sessionId)} : {}),
      activeSubagents: () => readTrackedSubagents(true),
      lostSubagents: () => readTrackedSubagents(false),
      onInstructionsDiscovered: handleDiscoveredInstructions,
      ...(options.userHooks ? {
        userHooks: {
          hasHooks: (event, toolName) => options.userHooks!.hasHooksFor(accountId, event, store.get(accountId, chat.id)?.cwd ?? chat.cwd, toolName),
          run: (payload, hookOpts) => options.userHooks!.runEvent(
            accountId,
            {...payload, sessionId: chat.id, accountId, cwd: store.get(accountId, chat.id)?.cwd ?? chat.cwd},
            hookOpts,
          ),
        } satisfies SessionUserHooks,
      } : {}),
      providerOptions: () => {
        const liveChat = store.get(accountId, chat.id) ?? chat;
        const rt = (liveChat.runtimeConfig ?? {}) as {
          serviceTier?: 'auto' | 'default' | 'priority' | 'flex' | null;
          temperature?: number | null;
          reasoningSummary?: 'auto' | 'concise' | 'detailed' | 'off' | null;
          webSearch?: boolean | null;
        };
        const fastMode = (liveChat.model as {fastMode?: boolean} | undefined)?.fastMode === true;
        const out: NonNullable<ReturnType<NonNullable<SessionOptions['providerOptions']>>> = {};
        if (rt.serviceTier) out.serviceTier = rt.serviceTier;
        if (fastMode) out.fastMode = true;
        if (typeof rt.temperature === 'number' && Number.isFinite(rt.temperature)) out.temperature = rt.temperature;
        if (rt.reasoningSummary) out.reasoningSummary = rt.reasoningSummary;
        if (rt.webSearch === true) out.webSearch = true;
        return Object.keys(out).length ? out : undefined;
      },
      ...(options.logger ? {logger: options.logger} : {}),
      model: resolved.model, systemPrompt: given => renderPrompt(given ?? names), tools, context: state.context as AgentMessage[],
      queues: {queuedMessages: state.queuedMessages as AgentMessage[], steeringMessages: state.steeringMessages as AgentMessage[]},
      ...initialPending.length ? {pending: initialPending} : {},
      summaries: savedSummaries(options.summariesFile?.(accountId, chat.id)),
      onBackgroundSummary: writing => void (writing ? summarising.add(key(accountId, sessionId)) : summarising.delete(key(accountId, sessionId))),
      onRunBegun: run => follow(accountId, sessionId, session, run),
      ...options.attachmentFolder ? {attachmentFolder: options.attachmentFolder(accountId, chat.id)} : {},
      ...options.skillFile ? {skillFile: (attachment: import('./conversion-text.ts').Attachment) => options.skillFile!(accountId, attachment)} : {},
      ...options.prepareAttachments ? {prepareAttachments: (rows: readonly Row[]) => options.prepareAttachments!(accountId, chat, rows)} : {},
      ...options.prepareImage ? {prepareImage: options.prepareImage} : {},
      ...(effort !== 'off' ? {reasoning: effort} : {}),
      ...!cli ? {cacheRetention: cacheRetentionOf(chat, resolved.model)} : {},
      ...options.timers?.on ? {timer: options.timers.start(`turn ${chat.id}`)} : {},
      ...inherited ? {inherited} : {},
      // A local agent CLI's model runs the whole turn itself (B4): its folders, the chat's access and folder at each turn, the language.
      ...resolved.model.api === 'aux-provider-cli' ? {cli: {sessionId: chat.id, folders: () => toolset?.folders?.() ?? [], ...toolset?.access ? {access: () => toolset.access!()} : {}, cwd: () => store.get(accountId, chat.id)?.cwd ?? chat.cwd ?? '',
        ...options.cli?.language ? {language: () => options.cli!.language!(accountId)} : {},
        ...options.cli?.suggestions ? {suggestions: () => options.cli!.suggestions!(accountId)} : {},
        ...options.cli?.processes ? {processes: options.cli.processes(accountId, chat.id)} : {},
        ...options.cli?.workFolder ? {workFolder: () => options.cli!.workFolder!(accountId, chat.id)} : {},
        ...options.cli?.remote ? {remote: () => options.cli!.remote!(accountId, chat.id)} : {},
        question: source => providerQuestions.raised({accountId, sessionId}, source),
        wake: due => wakeChat(accountId, chat.id, due), title: () => String(store.get(accountId, chat.id)?.title ?? ''),
        // Plan mode (8.5), read at each turn: the CLI plans its own way where it can, and has Read only's access meanwhile.
        plan: () => planning(store.get(accountId, chat.id) ?? chat),
        forkedFrom: () => (store.get(accountId, chat.id) as {branchedFrom?: string | null} | undefined)?.branchedFrom ?? undefined,
        inProject: () => Boolean((store.get(accountId, chat.id) ?? chat).projectId),
        goal: {turn: native => goals.turn(accountId, chat.id, native), update: event => goals.update(accountId, chat.id, event)},
        // Portable situational context for API->CLI and CLI->CLI handoffs (workspace, plan mode, open todos, tabs, prior model).
        handoffBrief: (delta?: boolean) => {
          const liveChat = store.get(accountId, chat.id) ?? chat;
          const rows = (session?.messages ?? state.context) as unknown as Row[];
          const prev = lastAssistantModel(rows);
          if (delta && (!prev || (prev.provider === resolved.model.provider && prev.modelId === resolved.model.id))) return '';
          return buildPortableContextBrief({
            from: prev,
            to: {provider: resolved.model.provider, modelId: resolved.model.id, api: resolved.model.api},
            recoveredFromError: prev?.failed,
            cwd: liveChat.cwd,
            planMode: planning(liveChat),
            todos: openTodosOf(liveChat.toolState),
            tabs: recentAttachedTabs(rows),
          });
        }}} : {},
      // 9.6: each clean end runs opt-in Verify-on-Stop (when enabled for the chat/project) and then the goal check.
      afterTurn: async turn => {
        if (options.verifyOnStop) {
          try {
            await options.verifyOnStop(accountId, sessionId, {
              turnId: turn.turnId,
              signal: turn.signal,
              messages: turn.messages as unknown as readonly Record<string, unknown>[],
              record: turn.record,
            });
          } catch (error) {
            if (turn.signal.aborted) throw error;
            options.logger?.warn?.('[verify-on-stop] Verification check failed', {accountId, sessionId, error: String(error)});
          }
        }
        if (turn.signal.aborted) return undefined;
        return goals.afterTurn(accountId, sessionId, {...turn, cli: resolved.model.api === 'aux-provider-cli'});
      },
      ...resolved.model.api !== 'aux-provider-cli' ? {reminder: messages => goals.reminder(accountId, sessionId, messages)} : {},
      ...toolset ? {prepareBrowser: toolset.prepareBrowser, permit: ({tool, args}: {tool: string; args: unknown}) => toolset.permit({tool, args}), approveFileOnce: (id, scope) => toolset.approveFileOnce?.(id, scope), remember: (call: {tool: string; args: unknown}) => toolset.remember(call),
        fitResult: (message: object, tool: string, id: string, result: {content: unknown[]; details?: unknown}) => toolset.fitResult(message, tool, id, result),
        onInterrupt: () => toolset.interrupted?.(), onSteer: (message: UserMessage) => toolset.steered?.(message)} : {},
      // Disposing a chat first ends its warm CLI process (B4, "Closing"); the provider's shared resources leave with the
      // last loaded chat that uses this provider session key.
      onDispose: async reason => {
        cancelPendingUpdate?.();
        cancelPendingUpdate = undefined;
        try {
          if (toolset) {
            try { await options.cli?.closeChat(chat.id, reason === 'idle'); }
            finally { await toolset.dispose(); }
          }
        } finally {
          releaseProviderSession();
        }
      },
      onCompacted: () => (adopt(), toolset?.compacted?.()),
      ...options.retry ? {retry: () => options.retry!(accountId)} : {},
      streamFn,
      // 11.4: the summary is the chat's next request on its own model, so the provider's cache pays for what it has read
      // (engine/summary.ts); a new summary, or an update of the one the chat has, in Aux's words (prompts/background.ts).
      ...compaction && resolved.model.api !== 'aux-provider-cli' ? {compaction: {enabled: compaction.enabled, reserveTokens: compaction.reserveTokens, keepRecentTokens: compaction.keepRecentTokens, threshold: compaction.threshold,
        ...compaction.background === false ? {background: false} : {}},
        summarize: (_preparation, {reason, signal, instructions, maxTokens, request}) => writeSummary(request, {prompt: update => compaction.prompt(instructions, update), nudge: COMPACTION_NUDGE, accepts: isCompactionSummary},
          {maxTokens, signal, overflow: reason === 'overflow'})} : {},
      store: sessionStore,
      // A chat still waiting on its user keeps waiting (9.5).
      suspension: (chat as {suspension?: Suspension | null}).suspension ?? null, status: chat.status,
      // The title the chat was given, or one from its first message (14); the title model is the engine's one-shot run.
      title: {
        temporaryCli: chat.ephemeral === true && !chat.incognito && trigger?.type === 'user' && (trigger.source === 'cli' || trigger.client === 'cli'),
        current: () => store.get(accountId, sessionId)?.title ?? '',
        set: title => void store.update(accountId, sessionId, {title}),
        ...store.watchTitle ? {watch: () => store.watchTitle!(accountId, sessionId)} : {},
        ...options.title ? {generate: (firstMessage: string, signal: AbortSignal) => options.title!(accountId, chat, firstMessage, signal)} : {},
      },
    });
    try {
      // An instructions update is durable only once the transcript carries it. Marking the rebuilt prompt stored at load
      // would lose the update silently if this merely prewarmed session were evicted before its next prompt.
      if (rebuilt && !cli && identity) {
        const rebuiltText = rebuilt.text, rebuiltStamp = rebuilt.stamp;
        if (!update) identity.stored({id: chat.id}, rebuiltText, rebuiltStamp);
        else {
          const pending = update as unknown as AgentMessage;
          const committed = session.waitForInputCommit(message => message === pending);
          cancelPendingUpdate = () => {
            committed.cancel();
            session.dropPending(pending);
          };
          void committed.promise.then(() => {
            cancelPendingUpdate = undefined;
            identity.stored({id: chat.id}, rebuiltText, rebuiltStamp);
          }).catch(() => {}).finally(committed.cancel);
        }
      }
      const open = chat.status === 'aborted' ? store.getLatestTurn?.(accountId, sessionId) : undefined;
      if (open?.turnId && !open.finishedAt) await session.closeQuitTurn(open.turnId);
      session.subscribe(event => options.onEvent?.(accountId, sessionId, event));
      toolset?.bind(session, {knownInstructions: boundaryState.discoveredPaths, onInstructionsDiscovered: handleDiscoveredInstructions});
      if (toolset) toolsets.set(key(accountId, sessionId), toolset);
      if (toolConfiguration !== undefined) toolConfigurations.set(session, toolConfiguration);
      providerResourceUsers.set(providerSession, (providerResourceUsers.get(providerSession) ?? 0) + 1);
      providerSessionHeld = true;
      return session;
    } catch (error) {
      cancelPendingUpdate?.();
      cancelPendingUpdate = undefined;
      await toolset?.dispose().catch(() => {});
      releaseProviderSession();
      throw error;
    }
  }

  /** The chat's session, loaded once; a failed load is tried again next time. */
  const session = async (accountId: number, sessionId: string, admittingPlan = false): Promise<ChatSession> => {
    const id = key(accountId, sessionId);
    for (;;) {
      if (closing) throw new Error(AGENT_ADMISSION_CLOSED);
      if (deleting.has(id)) throw conflict('This chat is being deleted.');
      const planStart = planStarts.get(id);
      if (planStart && !admittingPlan) {
        await planStart;
        continue;
      }
      const releasing = disposing.get(id);
      if (releasing) {
        await releasing;
        continue;
      }
      let made = loaded.get(id);
      if (made && !loading.has(id) && canRelease(id, accountId, sessionId)) await options.retryUnavailableTools?.(accountId);
      if (!made) {
        loading.add(id);
        loaded.set(id, made = load(accountId, sessionId).then(created => {
          if (loaded.get(id) === made) loadedSessions.set(id, created);
          return created;
        }).catch(error => {
          if (loaded.get(id) === made) {
            loaded.delete(id);
            loadedSessions.delete(id);
            lastUsed.delete(id);
          }
          throw error;
        }).finally(() => { loading.delete(id); rememberUse(accountId, sessionId); }));
      }
      rememberUse(accountId, sessionId);
      const agent = await made;
      if (closing) throw new Error(AGENT_ADMISSION_CLOSED);
      if (!admittingPlan && planStarts.has(id)) continue;
      if (loaded.get(id) !== made) continue;
      // Keep the current tool context while a run or its approval is still in flight.
      if (toolConfigurations.get(agent) === options.toolConfigurationKey?.(accountId) || !canRelease(id, accountId, sessionId)) return agent;
      await server.disposeSession(accountId, sessionId, 'idle');
    }
  };
  /** Keeps track of a run until it ends, so `isRunning` answers while it goes. */
  const track = <T>(accountId: number, sessionId: string, run: Promise<T>) => {
    // A run resumed after a restart is already `running`, so it holds the Mac awake here rather than by a status change.
    keepAwake(accountId, sessionId, true);
    goals.running(accountId, sessionId);
    const id = key(accountId, sessionId), release = options.trackRunning?.(id);
    const tracked = run.finally(() => {
      release?.();
      if (running.get(id) === tracked) running.delete(id);
      // A run that begins as this one ends (a message sent after Stop, ChatSession `prompt`) keeps the Mac awake.
      if (!running.has(id)) keepAwake(accountId, sessionId, false);
      rememberUse(accountId, sessionId);
      // A run that ended without its round being checked (9.6): a failure, or a restart's run with nothing left to do.
      if (!running.has(id)) {
        const last = (store.getLatestTurn?.(accountId, sessionId) as {finalAssistantMessage?: {failure?: {class?: string}; errorMessage?: string}[] | null} | undefined)?.finalAssistantMessage?.at(-1);
        goals.settled(accountId, sessionId, {status: store.get(accountId, sessionId)?.status as string | undefined, failure: last?.failure, error: last?.errorMessage});
      }
      // A CLI's wake that came while the chat was busy is asked again once it is idle (wakeChat).
      const due = wakes.get(id);
      if (due && !running.has(id) && wakes.delete(id)) setImmediate(() => wakeChat(accountId, sessionId, due));
      if (!running.has(id) && stale.delete(id)) void server.disposeSession(accountId, sessionId).catch(error => options.logger?.warn('[AgentServer] A chat could not be let go after its configuration changed', {error}));
    });
    running.set(id, tracked);
    return tracked;
  };
  /** The chat's record after a run: its queues as the session has them, and the context meter (11.5). */
  /** The settles a started run left to do once it has ended (`startRun`). */
  const settling = new Set<Promise<unknown>>();
  const settle = (accountId: number, sessionId: string, agent: ChatSession) => {
    if (!store.get(accountId, sessionId)) return;
    const latest = agent.messages.findLast(message => message.role === 'assistant' && !['error', 'aborted'].includes(message.stopReason)) as
      {timestamp: number; provider: string; model: string; usage?: {totalTokens?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number}; auxContext?: {used: number; size: number}} | undefined;
    const summary = agent.messages.findLast(message => (message as {role: string}).role === 'compaction') as {timestamp: number} | undefined;
    const {id: modelId, provider, api, contextWindow: size} = agent.model;
    let contextWindow = {};
    if (latest && latest.provider === provider && latest.model === modelId && (!summary || latest.timestamp > summary.timestamp)) {
      const measured = api === 'aux-provider-cli' ? latest.auxContext : {used: reportedTotalTokens(latest.usage), size};
      if (measured?.used && Number.isSafeInteger(measured.used) && measured.used > 0 && Number.isSafeInteger(measured.size) && measured.size > 0)
        contextWindow = {usedTokens: measured.used, totalTokens: measured.size, provider, modelId};
    }
    if (!Object.hasOwn(contextWindow, 'usedTokens') && (summary || (api === 'aux-provider-cli' && latest)) && Number.isSafeInteger(size) && size > 0) {
      const usedTokens = agent.estimatedContext();
      if (usedTokens > 0) contextWindow = {usedTokens, totalTokens: size, provider, modelId, estimated: true};
    }
    // While the run that began after this one has not written its input, the stored queues are what keeps that input.
    store.update(accountId, sessionId, {...agent.inputAwaitingRow ? {} : {queuedMessages: [...agent.queuedMessages], steeringMessages: [...agent.steeringMessages]}, contextWindow});

    // A steer or a queued message that came after the run read its queues for the last time (during the goal's check of
    // its turn, or the compaction at its end) is not left waiting: the chat goes on with it, a run of its own (10.4).
    if (agent.status === 'idle' && (agent.queuedMessages.length || agent.steeringMessages.length)) goOn(accountId, sessionId);
  };
  const goOn = (accountId: number, sessionId: string) => void session(accountId, sessionId).then(agent => {
    if (closing || running.has(key(accountId, sessionId)) || agent.status !== 'idle' || !(agent.queuedMessages.length || agent.steeringMessages.length)) return;
    void track(accountId, sessionId, agent.continue()).catch(() => {}).finally(() => settle(accountId, sessionId, agent));
  }).catch(error => options.logger?.warn('[AgentServer] A chat could not go on with its waiting messages', {error}));
  /** Tracks a chat's run until it ends, and settles the chat's record then. */
  const follow = (accountId: number, sessionId: string, agent: ChatSession, run: Promise<void>) =>
    void track(accountId, sessionId, run).catch(() => {}).finally(() => settle(accountId, sessionId, agent));
  /** Start and track an idle chat's turn together, so Stop always has a run to cancel. */
  const startTurn = (accountId: number, sessionId: string, agent: ChatSession, message: UserMessage) => follow(accountId, sessionId, agent, agent.prompt(message));
  /** The chat's next turn commits a staged rewind (a Rewind or an Undo, stores/rewind.mjs; sending
   * commits): the turns it hid go, and the chat loads again without them. Never under a run. */
  const commitRewind = async (accountId: number, sessionId: string) => {
    if (running.has(key(accountId, sessionId)) || !store.rewindState?.(accountId, sessionId).rewind) return;
    if (await store.commitRewind?.(accountId, sessionId)) await server.reloadLoadedAgentSession(accountId, sessionId);
  };
  const startRun = async (accountId: number, sessionId: string, run: (agent: ChatSession) => Promise<unknown>, commitInput: boolean | ((message: AgentMessage) => boolean) = false) => {
    await commitRewind(accountId, sessionId);
    const agent = await session(accountId, sessionId);
    if (running.has(key(accountId, sessionId))) throw conflict('The chat is already running.');
    const committed = commitInput ? agent.waitForInputCommit(typeof commitInput === 'function' ? commitInput : undefined) : undefined;
    let work: Promise<unknown>;
    try { work = run(agent); }
    catch (error) { committed?.cancel(); throw error; }
    // Settled on the next turn of the event loop, and counted until then, so a quit's drain waits for it before the data
    // layer closes.
    const settled = track(accountId, sessionId, work).catch(() => {}).then(() => new Promise(resolve => setImmediate(resolve))).then(() => settle(accountId, sessionId, agent))
      .catch(error => options.logger?.warn('[AgentServer] A chat\'s record after its run could not be saved', {error})).finally(() => settling.delete(settled));
    settling.add(settled);
    if (committed) {
      try { await Promise.race([committed.promise, work.then(() => { throw new Error('The run finished before its prompt was committed.'); })]); }
      finally { committed.cancel(); }
    }
  };
  const wakes = new Map<string, () => boolean>();
  const wakeChat = (accountId: number, sessionId: string, due: () => boolean) => void session(accountId, sessionId).then(agent => {
    if (!due()) return;
    if (running.has(key(accountId, sessionId)) || agent.acceptsSteering || agent.status === 'suspended') return void wakes.set(key(accountId, sessionId), due);
    startTurn(accountId, sessionId, agent, {role: 'system-message', kind: CLI_WAKE_KIND, content: CLI_WAKE, metadata: {}, timestamp: Date.now()} as unknown as UserMessage);
  }).catch(error => options.logger?.warn('[AgentServer] A coding agent\'s own work could not start a turn', {error}));
  const resuming = new Map<string, Promise<'resumed' | 'skipped' | 'exhausted'>>();
  const giveUp = (accountId: number, sessionId: string, reason: {kind: string; error?: string}, status: 'aborted' | 'errored', error?: string) => {
    store.abortRunningSession!(accountId, sessionId, reason, status);
    const approval = settledPlanApproval(accountId, sessionId);
    if (approval) store.update(accountId, sessionId, approval);
    if (error) options.onEvent?.(accountId, sessionId, {type: 'agent_error', errorMessage: error} as unknown as SessionEvent);
    // A run given up has ended like any other: a sub-agent's parent is told (12.6).
    options.onRunGivenUp?.(accountId, sessionId);
    return 'exhausted' as const;
  };
  async function resume(accountId: number, sessionId: string, admittingPlan = false) {
    const chat = store.get(accountId, sessionId);
    if (!chat || chat.status !== 'running' || running.has(key(accountId, sessionId))) return 'skipped' as const;
    // Research's browser search and guarded prompt are one operation. A plain chat continuation would silently discard
    // its source and browser-binding checks, so leave an explicit interruption for a fresh research request.
    if (chat.trigger?.auxRemoteResearch) {
      const error = 'Research was interrupted by a daemon restart. Start a new research task.';
      return giveUp(accountId, sessionId, {kind: 'error', error}, 'errored', error);
    }
    const attempt = store.recordTurnResumeAttempt!(accountId, sessionId);
    const approval = planApprovalOf(chat), latest = store.getLatestTurn!(accountId, sessionId);
    const approving = approval?.pending && (!latest || latest.finishedAt ||
      !latest.userMessage?.some(message => (message as {role?: string}).role === 'user')) ? approval.message : undefined;
    if (attempt === null) {
      // A remote create persists its prompt on the chat before starting the loop. If the process stopped before the
      // first lifecycle row, that intent is still enough to start exactly one turn on recovery.
      const pending = approving ?? (chat.triggerIdempotencyKey && Array.isArray(chat.queuedMessages)
        ? chat.queuedMessages.find((message: unknown) => (message as {role?: string}).role === 'user') as AgentMessage | undefined : undefined);
      if (pending) {
        const agent = await session(accountId, sessionId, admittingPlan);
        if (running.has(key(accountId, sessionId)) || store.get(accountId, sessionId)?.status !== 'running') return 'skipped' as const;
        void track(accountId, sessionId, agent.prompt(pending as UserMessage)).catch(() => {}).finally(() => settle(accountId, sessionId, agent));
        return 'resumed' as const;
      }
      options.logger?.warn('[AgentSessionServer] Running session has no open run to resume', {accountId, sessionId});
      return giveUp(accountId, sessionId, {kind: 'daemon-restart'}, 'aborted');
    }
    if (attempt > MAX_RESUME_ATTEMPTS) {
      const error = `The run could not be resumed after ${MAX_RESUME_ATTEMPTS} server restarts.`;
      options.logger?.error?.('[AgentSessionServer] Run resume budget exhausted', {accountId, sessionId, attempt});
      return giveUp(accountId, sessionId, {kind: 'error', error}, 'errored', error);
    }
    options.logger?.info?.('[AgentSessionServer] Resuming run after restart', {accountId, sessionId, attempt});
    try {
      const agent = await session(accountId, sessionId, admittingPlan), turnId = latest?.turnId;
      if (running.has(key(accountId, sessionId)) || store.get(accountId, sessionId)?.status !== 'running') return 'skipped' as const;
      const pending = approving ?? (!latest?.userMessage?.some(message => (message as {role?: string}).role === 'user') &&
        chat.triggerIdempotencyKey && Array.isArray(chat.queuedMessages)
        ? chat.queuedMessages.find((message: unknown) => (message as {role?: string}).role === 'user') as AgentMessage | undefined : undefined);
      // The run goes on its own; recovery does not wait for the model.
      void track(accountId, sessionId, agent.resumeAfterCrash(turnId, pending ? [pending] : undefined)).catch(() => {}).finally(() => settle(accountId, sessionId, agent));
      return 'resumed' as const;
    } catch (failure) {
      const error = failure instanceof Error ? failure.message : String(failure);
      options.logger?.error?.('[AgentSessionServer] Run resume failed to start', {accountId, sessionId, error});
      return giveUp(accountId, sessionId, {kind: 'error', error}, 'errored', error);
    }
  }
  let closing = false;
  const assertOpen = () => {
    if (closing) throw new Error(AGENT_ADMISSION_CLOSED);
  };
  const resumeRun = (accountId: number, sessionId: string, admittingPlan = false) => {
    assertOpen();
    const id = key(accountId, sessionId), pending = resuming.get(id);
    if (pending) return pending;
    const started = resume(accountId, sessionId, admittingPlan).finally(() => resuming.delete(id));
    resuming.set(id, started);
    return started;
  };

  /** The chat's session when one is loaded or loading and loads; a chat that cannot load has none. */
  const getLoadedAgent = (accountId: number, sessionId: string) => {
    rememberUse(accountId, sessionId);
    return loaded.get(key(accountId, sessionId));
  };
  const loadedSession = async (accountId: number, sessionId: string) => getLoadedAgent(accountId, sessionId)?.catch(() => undefined);
  /** Full access chosen while a permission card waits (from the phone, say): the card the new mode would not raise is
   * answered yes, so the run goes on as the switch meant. That is a permission rule's ask (`beforeExecution`) or the
   * browser's ask for a site the request didn't name. A hand-off, a final-step confirm (Ask before acting's commits),
   * plan mode and outward actions like a pull request keep theirs. */
  async function answerMootedApproval(accountId: number, sessionId: string) {
    const chat = store.get(accountId, sessionId) as {permissionMode?: string; runtimeConfig?: {finalConfirm?: boolean} | null; trigger?: {type?: string; readOnly?: boolean} | null} | undefined;
    if (chat?.permissionMode !== 'full-access' || chat.runtimeConfig?.finalConfirm === true || planning(chat as never) || (chat.trigger?.type === 'subagent' && chat.trigger.readOnly)) return;
    const agent = await loadedSession(accountId, sessionId), waiting = agent?.suspension;
    if (!agent || !waiting || waiting.resolvedAt || waiting.kind !== 'approval') return;
    const scope = (waiting.request as {scope?: {tool?: string; args?: {risk?: string}}} | undefined)?.scope;
    if ((waiting as {beforeExecution?: boolean}).beforeExecution || (scope?.tool === 'browser_open' && scope.args?.risk === 'scope'))
      agent.resolveSuspension(waiting.toolCallId, {verdict: 'allow'}, waiting.id);
  }
  const sameMessage = (a: AgentMessage, b: {timestamp?: unknown}) => (a as {timestamp?: unknown}).timestamp === b.timestamp;
  /** One queue edit: `edit` answers the queue as edited, or undefined when it found nothing to change. */
  async function editQueue(accountId: number, sessionId: string, edit: (queued: AgentMessage[]) => AgentMessage[] | undefined) {
    const agent = await loadedSession(accountId, sessionId), chat = chatOf(accountId, sessionId);
    const next = edit(agent ? [...agent.queuedMessages] : (Array.isArray(chat.queuedMessages) ? chat.queuedMessages : []) as AgentMessage[]);
    if (!next) return false;
    if (agent) agent.setQueuedMessages(next);
    else store.update(accountId, sessionId, {queuedMessages: next});
    return true;
  }

  const server = {
    isRunning: (accountId: number, sessionId: string) => {
      const id = key(accountId, sessionId);
      return running.has(id) || planStarts.has(id);
    },
    isLoading: (accountId: number, sessionId: string) => loading.has(key(accountId, sessionId)),
    /** Whether the chat's loaded session has heard from its model (`heardFromModel`): a workflow child that has is not silent. */
    heardFromModel: async (accountId: number, sessionId: string) => !!(await loadedSession(accountId, sessionId))?.heardFromModel,
    resumeRun,
    async recoverInterruptedRuns(accountId: number): Promise<Recovered> {
      assertOpen();
      // A goal the previous process left active pauses, unless its chat's round resumes now or waits on its user (9.6).
      goals.sweep(accountId, options.goals?.active(accountId) ?? []);
      const outcomes: Recovered = {resumed: [], skipped: [], exhausted: []};
      const left = store.listFull!(accountId, {statuses: ['running'], parent: 'all', archived: 'include', ephemeral: 'include', routines: 'include'})
        .sort((a, b) => Number(!a.parentId) - Number(!b.parentId));
      for (const chat of left) {
        const outcome = await resumeRun(accountId, chat.id).catch(error => {
          options.logger?.error?.('[AgentSessionServer] Run recovery failed', {accountId, sessionId: chat.id, error: error instanceof Error ? error.message : String(error)});
          return 'exhausted' as const;
        });
        outcomes[outcome].push(chat.id);
      }
      if (left.length) options.logger?.info?.('[AgentSessionServer] Restored runs after daemon restart', {accountId, ...outcomes});
      return outcomes;
    },
    /** 9.5 re-entry: a chat whose suspension was answered with no live run (a restart) continues, in its open turn. */
    async reenter(accountId: number, sessionId: string) {
      assertOpen();
      const agent = await session(accountId, sessionId), stored = (store.get(accountId, sessionId) as {suspension?: Suspension | null} | undefined)?.suspension;
      // An answer written to the chat's record while it was loading (the Library's popover) is the session's too.
      if (stored?.resolvedAt && agent.suspension && !agent.suspension.resolvedAt && agent.suspension.id === stored.id && !running.has(key(accountId, sessionId))) agent.suspension = stored;
      if (!agent.reentryDue || running.has(key(accountId, sessionId))) return false;
      const latest = store.getLatestTurn?.(accountId, sessionId), turnId = latest && !latest.finishedAt ? latest.turnId : undefined;
      void track(accountId, sessionId, agent.reenter(turnId)).catch(() => {}).finally(() => settle(accountId, sessionId, agent));
      return true;
    },
    async recoverSuspended(accountId: number) {
      assertOpen();
      for (const {id} of store.listFull!(accountId, {statuses: ['suspended'], parent: 'all', archived: 'include', ephemeral: 'include', routines: 'include'})) {
        const suspension = (store.get(accountId, id) as {suspension?: Suspension | null} | undefined)?.suspension;
        if (suspension?.resolvedAt) await new Promise(resolve => setImmediate(resolve)).then(() => this.reenter(accountId, id)).catch(error =>
          options.logger?.error?.('[AgentSessionServer] Suspension re-entry failed', {accountId, sessionId: id, error: error instanceof Error ? error.message : String(error)}));
        else if (suspension) options.onSuspension?.(accountId, id, suspension, true);
      }
    },
    /** Resolves once the chat has no run and its record has settled. */
    async waitForIdle(accountId: number, sessionId: string) {
      await planStarts.get(key(accountId, sessionId));
      for (let run = running.get(key(accountId, sessionId)); run; run = running.get(key(accountId, sessionId))) await run.catch(() => {});
      await new Promise(resolve => setImmediate(resolve));
    },
    /** Resolves once no chat of the account has a run or a plan starting, runs begun meanwhile (a parent told of its
     * child's result) included. */
    async waitForAccountIdle(accountId: number) {
      const left = () => [...planStarts, ...running].flatMap(([id, run]) => id.startsWith(`${accountId}:`) ? [run] : []);
      for (let runs = left(); runs.length; runs = left()) {
        await Promise.allSettled(runs);
        await new Promise(resolve => setImmediate(resolve));
      }
    },
    getLoadedAgent,
    /** Marks chats a delete is stopping, so none takes new work until the returned release (`deleting`). Marks are counted,
     * so two deletes of one chat at once never lift each other's. */
    holdForDelete(accountId: number, sessionIds: readonly string[]) {
      const ids = sessionIds.map(sessionId => key(accountId, sessionId));
      for (const id of ids) deleting.set(id, (deleting.get(id) ?? 0) + 1);
      return () => {
        for (const id of ids) {
          const left = deleting.get(id)! - 1;
          if (left) deleting.set(id, left);
          else deleting.delete(id);
        }
      };
    },
    async prewarm(accountId: number, sessionId: string, options?: {live: AbortSignal}) {
      const agent = await session(accountId, sessionId);
      if (options?.live) await agent.prepareLive(options.live);
    },
    /** Starts `run` on the chat's session and resolves once it has begun (agent-engine.md, "Prompting through the procedures"):
     * the chat is `running` and the caller is answered; a card the run raises never holds the call open. When the run ends the
     * chat's record settles: its stored queue becomes the session's and its context meter the last reply's use of the window. */
    startRun,
    providerQuestions,
    async begin(accountId: number, sessionId: string, message: UserMessage, beforeStart?: () => void, confirmCommit?: (message: AgentMessage) => boolean) {
      await commitRewind(accountId, sessionId);
      const agent = await session(accountId, sessionId);
      beforeStart?.();
      if (running.has(key(accountId, sessionId)) || agent.acceptsSteering) throw conflict('The chat is already running.');
      const committed = confirmCommit ? agent.waitForInputCommit(confirmCommit) : undefined;
      const run = track(accountId, sessionId, agent.prompt(message));
      void run.catch(() => {}).finally(() => settle(accountId, sessionId, agent));
      if (committed) {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const pending = () => new Error('Prompt outcome is pending; reconnect and retry.');
        try {
          await Promise.race([committed.promise, run.then(() => { throw pending(); }),
            new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(pending()), 5000); })]);
        } finally {
          clearTimeout(timeout);
          committed.cancel();
        }
      }
    },
    /** A message for the running turn, or a turn of its own when nothing runs (9.1). */
    async steer(accountId: number, sessionId: string, message: UserMessage) {
      await commitRewind(accountId, sessionId);
      const agent = await session(accountId, sessionId);
      if (agent.acceptsSteering || agent.status === 'suspended') return void await agent.steer(message);
      startTurn(accountId, sessionId, agent, message);
    },
    async steerQueued(accountId: number, sessionId: string, timestamp: number) {
      await commitRewind(accountId, sessionId);
      const agent = await session(accountId, sessionId);
      await agent.steerQueued(timestamp);
    },
    /** A steer that interrupts (9.1): the run's current calls are aborted and the message runs as its own turn; answers
     * `interrupted`, or `started_prompt` when nothing was streaming. */
    async interruptSteer(accountId: number, sessionId: string, message: UserMessage) {
      const agent = await session(accountId, sessionId);
      // The turn after it reaches `follow` through the session's `onRunBegun`.
      return agent.interruptSteer(message);
    },
    /** A message for when the run ends, or a turn of its own when nothing runs (9.2). */
    async queue(accountId: number, sessionId: string, message: UserMessage) {
      await commitRewind(accountId, sessionId);
      const agent = await session(accountId, sessionId);
      if (agent.acceptsSteering || agent.status === 'suspended') return void agent.followUp(message);
      startTurn(accountId, sessionId, agent, message);
    },
    /** The user's Stop; a chat with no live run has its stored state changed the same way (store-side). Stop pauses the
     * chat's goal (9.6). */
    async interrupt(accountId: number, sessionId: string, stopStored: () => void) {
      goals.pause(accountId, sessionId, 'stopped');
      const agent = await loadedSession(accountId, sessionId);
      if (agent && running.has(key(accountId, sessionId))) agent.interrupt();
      else {
        stopStored();
        const approval = settledPlanApproval(accountId, sessionId);
        if (approval) store.update(accountId, sessionId, approval);
      }
    },
    async abort(accountId: number, sessionId: string, stopStored: () => void) {
      goals.pause(accountId, sessionId, 'stopped');
      const agent = await loadedSession(accountId, sessionId);
      if (agent && running.has(key(accountId, sessionId))) await agent.abort();
      else {
        stopStored();
        const approval = settledPlanApproval(accountId, sessionId);
        if (approval) store.update(accountId, sessionId, approval);
      }
    },
    /** The person's `/goal` (9.6): a new or resumed goal stops a running turn and starts its own; a pause or clear stops a
     * turn the goal drives. A chat waiting on its user keeps waiting, and the new round follows the card. */
    async goal(accountId: number, sessionId: string, input: GoalAction, message?: AgentMessage | AgentMessage[]) {
      let agent = await session(accountId, sessionId);
      const {goal, start, stops} = goals.command(accountId, sessionId, input);
      if (stops && running.has(key(accountId, sessionId)) && agent.status !== 'suspended') {
        agent.interrupt();
        await server.waitForIdle(accountId, sessionId);
      }
      // A goal is the go-ahead to build (8.5): setting or resuming one ends plan mode, and its rounds run in the chat's own access.
      if (start && planning(chatOf(accountId, sessionId))) {
        await server.setPlan(accountId, sessionId, false);
        agent = await session(accountId, sessionId);
      }
      // A chat with no title of its own is named by its goal, whose kickoff is no message of the person's.
      if (input.action === 'set' && goal && DEFAULT_TITLES.has(String(store.get(accountId, sessionId)?.title ?? ''))) store.update(accountId, sessionId, {title: fallbackTitle(goal.objective)});
      // The person's own message with the goal (its attachments: tabs, files, selections) comes before the kickoff, so the first
      // round reads them as any message's, its tabs' references on record for the browser.
      const given: unknown[] = input.action === 'set' && message ? (Array.isArray(message) ? message : [message]) : [];
      const opening = start ? [...given, start] as unknown as UserMessage : undefined;
      if (opening && agent.status === 'suspended') agent.followUp(opening);
      else if (opening) follow(accountId, sessionId, agent, agent.prompt(opening));
      return store.get(accountId, sessionId);
    },
    /** limit-recovery.mjs's continuation at the reset: the goal a usage limit paused goes on, with its own row. */
    resumeLimitedGoal: (accountId: number, sessionId: string) => goals.resumeLimited(accountId, sessionId),
    async compact(accountId: number, sessionId: string, instructions?: string) {
      const agent = await session(accountId, sessionId);
      const id = key(accountId, sessionId);
      if (compacting.has(id)) throw conflict('The chat is already compacting.');
      compacting.add(id);
      try {
        if (!await agent.compact(instructions)) throw new DaemonError('PRECONDITION_FAILED', 'Nothing to compact (session too small)', {appCode: 'NOTHING_TO_COMPACT'});
      } finally {
        compacting.delete(id);
        rememberUse(accountId, sessionId);
      }
    },
    /** The queue editors (9.4): each answers whether it found the message. A loaded chat's queue is its session's, which
     * its next save writes and its run delivers; else the stored one. */
    async removeQueuedMessage(accountId: number, sessionId: string, message: {timestamp?: unknown}) {
      return editQueue(accountId, sessionId, queued => {
        const kept = queued.filter(entry => !sameMessage(entry, message));
        return kept.length !== queued.length ? kept : undefined;
      });
    },
    async updateQueuedMessage(accountId: number, sessionId: string, message: {timestamp?: unknown}, text: string) {
      return editQueue(accountId, sessionId, queued => {
        const at = queued.findIndex(entry => sameMessage(entry, message));
        return at < 0 ? undefined : queued.map((entry, index) => index === at ? {...entry, content: [{type: 'text', text}]} as AgentMessage : entry);
      });
    },
    async moveQueuedMessage(accountId: number, sessionId: string, message: {timestamp?: unknown}, beforeTimestamp?: unknown) {
      return editQueue(accountId, sessionId, queued => {
        const moving = queued.find(entry => sameMessage(entry, message));
        if (!moving) return undefined;
        const rest = queued.filter(entry => entry !== moving), before = beforeTimestamp === undefined ? rest.length : rest.findIndex(entry => sameMessage(entry, {timestamp: beforeTimestamp}));
        return before < 0 ? undefined : [...rest.slice(0, before), moving, ...rest.slice(before)];
      });
    },
    /** The chat changed under its session (an edit, a move): the next use loads it again, a running one's once its run ends. */
    async reloadLoadedAgentSession(accountId: number, sessionId: string) {
      const id = key(accountId, sessionId);
      if (running.has(id)) return void stale.add(id);
      await server.disposeSession(accountId, sessionId);
    },
    disposeSession(accountId: number, sessionId: string, reason: 'closed' | 'idle' = 'closed'): Promise<void> {
      const id = key(accountId, sessionId), agent = loaded.get(id);
      const clearSecrets = () => {
        if (reason === 'closed') options.clearChatSecrets?.(accountId, sessionId);
      };
      if (!agent) return (disposing.get(id) ?? Promise.resolve()).finally(clearSecrets);
      loaded.delete(id);
      loadedSessions.delete(id);
      lastUsed.delete(id);
      toolsets.delete(id);
      const dispose = agent.catch(() => undefined).then(async made => {
        if (made && running.has(id)) await made.abort();
        await made?.dispose(reason);
      }).finally(() => { clearSecrets(); toolsets.delete(id); disposing.delete(id); });
      disposing.set(id, dispose);
      return dispose;
    },
    refreshLoadedSessionPolicy: async (accountId: number, sessionId: string, fields: {permissionMode?: string | null; permission?: unknown; runtimeConfig?: Record<string, unknown> | null; plan?: boolean}) => {
      const id = key(accountId, sessionId);
      toolsets.get(id)?.policy?.(fields);
      await answerMootedApproval(accountId, sessionId);
      if (running.has(id)) return void stale.add(id);
      if (loaded.has(id)) await server.disposeSession(accountId, sessionId).catch(error => options.logger?.warn('[AgentServer] A chat could not be let go after its policy changed', {error}));
    },
    applyLoadedPolicy: (accountId: number, sessionId: string, fields: {permission?: unknown}) => void toolsets.get(key(accountId, sessionId))?.policy?.(fields),
    /** Plan mode (8.5): whether the chat plans. */
    plan: (accountId: number, sessionId: string) => ({on: planning(chatOf(accountId, sessionId))}),
    buildPlan(accountId: number, sessionId: string, approval: {id: string; replyAt: number; prompt: string}) {
      assertOpen();
      const chat = chatOf(accountId, sessionId), id = key(accountId, sessionId);
      const prior = planApprovalOf(chat);
      if (prior?.id === approval.id) {
        const content = prior.message.content;
        if (prior.replyAt !== approval.replyAt || typeof content === 'string' || content[0]?.type !== 'text' ||
            content[0].text !== approval.prompt) throw conflict('This approval was already used.');
        return {on: planning(chat), accepted: true};
      }
      const latest = store.getLatestTurn?.(accountId, sessionId);
      const reply = latest?.finalAssistantMessage?.at(-1) as {timestamp?: number; stopReason?: string} | undefined;
      if (!planning(chat) || chat.status !== 'idle' || (chat as {archivedAt?: unknown}).archivedAt || running.has(id) || planStarts.has(id) || compacting.has(id) ||
          resuming.has(id) || !latest?.finishedAt || reply?.timestamp !== approval.replyAt || reply.stopReason !== 'stop')
        throw conflict('The plan changed. Read the latest reply before building.');
      const {plan: _plan, ...rest} = (chat.toolState ?? {}) as Record<string, unknown>;
      const message: PlanApproval['message'] = {role: 'user', content: [{type: 'text', text: approval.prompt}],
        timestamp: Date.now(), metadata: {planApprovalId: approval.id}};
      // The user's approval and the access transition are one state write. Recovery can start the accepted prompt
      // even if Aux exits before the provider opens the new turn or the phone receives its reply.
      store.update(accountId, sessionId, {status: 'running', toolState: {...rest, planApproval: {id: approval.id, replyAt: approval.replyAt, message, pending: true}}});
      // Cover the handoff to resumeRun. Both promises can own the same chat briefly.
      const release = options.trackRunning?.(id);
      const start = Promise.resolve().then(async () => {
        await server.disposeSession(accountId, sessionId, 'idle');
        if (!closing) await resumeRun(accountId, sessionId, true);
      }).catch(error => {
        if (closing || store.get(accountId, sessionId)?.status !== 'running') return;
        const message = error instanceof Error ? error.message : String(error);
        try { giveUp(accountId, sessionId, {kind: 'error', error: message}, 'errored', message); }
        catch (settleError) { options.logger?.error?.('[AgentSessionServer] Plan approval could not be settled', {accountId, sessionId, error: settleError}); }
      }).finally(() => {
        release?.();
        planStarts.delete(id);
      });
      planStarts.set(id, start);
      return {on: false, accepted: true};
    },
    /** Turns plan mode on or off, for the chat's next call and its next turn, whose instructions say so (5.2a). A goal can't
     * go on while the chat plans, so an active one pauses as the person's own Pause would. */
    async setPlan(accountId: number, sessionId: string, on: boolean) {
      await planStarts.get(key(accountId, sessionId));
      const chat = chatOf(accountId, sessionId);
      if (planning(chat) === on) return {on};
      const {plan: _plan, ...rest} = (chat.toolState ?? {}) as Record<string, unknown>;
      store.update(accountId, sessionId, {toolState: on ? {...rest, plan: true} : rest});
      if (on && goals.read(accountId, sessionId)?.status === 'active') await server.goal(accountId, sessionId, {action: 'pause'});
      await server.refreshLoadedSessionPolicy(accountId, sessionId, {plan: on});
      return {on};
    },
    refreshLoadedSessionModel: async (accountId: number, sessionId: string) => {
      const id = key(accountId, sessionId);
      if (running.has(id)) {
        const agent = await loadedSession(accountId, sessionId);
        // Switching away from a model stuck in a failure retry wait should cancel the dead retry immediately.
        if (agent?.isRetrying) {
          await server.disposeSession(accountId, sessionId).catch(error => options.logger?.warn('[AgentServer] A retrying chat could not be let go after its model changed', {error}));
          return;
        }
        return void stale.add(id);
      }
      if (loaded.has(id)) await server.disposeSession(accountId, sessionId).catch(error => options.logger?.warn('[AgentServer] A chat could not be let go after its model changed', {error}));
    },
    /** sessions.update gave a loaded chat another browser binding: an idle chat is let go, so its next turn's browser task and
     * REPL are made on the new binding; a running one keeps its task to the end of the run, then loads with it. */
    refreshLoadedSessionBrowserBinding: async (accountId: number, sessionId: string) => {
      const id = key(accountId, sessionId);
      if (running.has(id)) return void stale.add(id);
      if (loaded.has(id)) await server.disposeSession(accountId, sessionId).catch(error => options.logger?.warn('[AgentServer] A chat could not be let go after its binding changed', {error}));
    },
    getRecentToolCalls: async (accountId: number, sessionId: string, limit = 3) => {
      const agent = await loaded.get(key(accountId, sessionId))?.catch(() => undefined), calls: unknown[] = [];
      for (const message of [...agent?.messages ?? []].reverse()) {
        if ((message as {role?: string}).role !== 'assistant') continue;
        const parts = (message as {content?: unknown}).content;
        for (const part of (Array.isArray(parts) ? parts : []).filter(part => (part as {type?: string})?.type === 'toolCall').reverse()) if (calls.push(part) >= limit) return calls.reverse();
      }
      return calls.reverse();
    },
    /** Most recent outgoing LLM request payload for a loaded chat (`sessions.lastPayload`). */
    getLastPayload: (accountId: number, sessionId: string, maxBytes?: number): LastPayloadSnapshot | undefined =>
      loadedSessions.get(key(accountId, sessionId))?.lastPayload(maxBytes),
    /** Updates per-message pin/exclude controls live on any loaded chat without disposing it. */
    setSessionMessageControls: (accountId: number, sessionId: string, controls: MessageControls): void => {
      loadedSessions.get(key(accountId, sessionId))?.setMessageControls(controls);
    },
    /** Every loaded session ends (daemon shutdown). */
    async close() {
      closing = true;
      disarmSweep();
      const failures: unknown[] = [];
      await Promise.allSettled(planStarts.values());
      for (const result of await Promise.allSettled(disposing.values())) if (result.status === 'rejected') failures.push(result.reason);
      while (loaded.size) {
        const all = [...loaded.values()];
        loaded.clear();
        loadedSessions.clear();
        await Promise.all(all.map(async agent => {
          const made = await agent.catch(() => undefined);
          if (!made) return;
          try {
            try { await made.abort('shutdown'); }
            finally { await made.dispose(); }
          } catch (error) {
            failures.push(error);
          }
        }));
      }
      lastUsed.clear();
      toolsets.clear();
      await Promise.allSettled(running.values());
      await Promise.allSettled(settling);
      if (failures.length) throw new AggregateError(failures, 'Aux agent sessions did not settle');
    },
  };
  function canRelease(id: string, accountId: number, sessionId: string) {
    if (loading.has(id) || running.has(id) || compacting.has(id) || summarising.has(id) || resuming.has(id) || wakes.has(id)) return false;
    const status = store.get(accountId, sessionId)?.status;
    return status !== 'suspended' && status !== 'running';
  }
  let sweep: NodeJS.Timeout | undefined;
  function disarmSweep() {
    if (!sweep) return;
    clearInterval(sweep);
    sweep = undefined;
  }
  function armSweep() {
    if (sweep || closing || lastUsed.size === 0) return;
    sweep = setInterval(() => {
      if (lastUsed.size === 0) {
        disarmSweep();
        return;
      }
      const expired = Date.now() - idleMs;
      for (const [id, use] of lastUsed) {
        if (use.at > expired || !canRelease(id, use.accountId, use.sessionId) || loadedSessions.get(id)?.hasActiveCacheLifecycle) continue;
        void server.disposeSession(use.accountId, use.sessionId, 'idle').catch(error => options.logger?.warn('[AgentServer] An idle chat could not be released', {error}));
      }
      if (lastUsed.size === 0) disarmSweep();
    }, 60_000);
    sweep.unref();
  }
  return server;
}
export type AgentServer = ReturnType<typeof createAgentServer>;
