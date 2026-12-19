import {mergeFilesChanged} from './artifacts.ts';
import {replyImages} from './reply-images.ts';
import {randomUUID} from 'node:crypto';
import {existsSync, statSync} from 'node:fs';
import path from 'node:path';
import {supervisedProcesses} from '../code/processes.ts';
import {findProgram, programEnv, programLauncher} from '../launch.ts';
import {STEERED_WAIT, withSteering} from './passive-wait.ts';
import {isLocalModel, preemptible, type Preemptible, type WatchdogOptions} from './preempt.ts';
import {runAgentLoop, runAgentLoopContinue, type AgentEvent, type AgentLoopConfig, type AgentMessage, type AgentTool, type StreamFn} from '@earendil-works/pi-agent-core';
import {createAssistantMessageEventStream, normalizeContext, validateToolArguments, type AssistantMessage, type Message, type Model, type ToolResultMessage, type Usage, type UserMessage} from '@earendil-works/pi-ai';
import {smallToolCatalog, toolsForModel} from './model-tools.ts';
import {appendActiveSubagentsToSummary, cacheLifetime, CACHE_MARGIN, compactionBudget, tokensOf, compactionDue, compacted, DEFAULT_COMPACTION, extractPinnedFromSlice, isContextOverflow, LENGTH_CONTINUES, normalizeMessageControls, outputRoom, PRECOMPUTE_LEAD, PRECOMPUTE_MAX_FAILURES, PRECOMPUTED_TAIL_SHARE,
  preparations, promptTokens, requestTokens, sentTokens, type ActiveSubagentSummary, type CacheRetention, type CompactionReason, type CompactionSettings, type MessageControls, type Preparation} from './compaction.ts';
import {addUsage, stampOf, type ModelStamp, type SummaryRequest} from './summary.ts';
import {convertToLlm as convertRows, type Row} from './convert.ts';
import {attachmentImageBudget, attachmentImages, attachmentsOf} from './attachment-images.ts';
import {answeredOnce, denialReason, isCliAction, keptAnswer, isReadOnlyScope, normaliseApprovalAnswer, preExecutionAnswer, secretAnswers} from '../agent/approvals.ts';
import {compactionThreshold} from './permissions.ts';
import {patchPaths} from '../tools/patch.ts';
import {writeNewSessionFile} from '../tools/session-tmp.ts';
import {PATCH_TOOL_NAME} from '../prompts/patch.ts';
import {zeroUsage} from '../data/turns.ts';
import {sameMessage} from '../data/chat-store.ts';
import {REENTRY_SKIPPED_SUSPENDED as SKIPPED_SUSPENDED, REENTRY_STOPPED_WAITING as STOPPED_WAITING} from '../prompts/conversion.ts';
import {buildDeterministicHandoffSummary, pendingHandoffRow, type ModelHandoffRow} from './handoff.ts';
import {applyParamRecovery, computeRetryDelay, detectRejectedParams, isTimeoutError, isTransientProviderError, isUnreachableError, jitteredDelay, MAX_RETRY_AFTER_MS, MAX_TIMEOUT_RETRIES, recordRejectedParams, retryAfterHintMs, UNREACHABLE_WINDOW_MS} from '../models/rate-limits.ts';
import {formatToolRepairNote, repairToolInput} from './tool-repair.ts';
import {DaemonError} from '../errors.ts';
import {countMediaInRows, isMediaLimitError, routeMediaLimits} from './media-limit.ts';
import {isThinkingSignatureError, ThinkingSignatureStore} from './thinking-signature.ts';
import {buildPreExpiryCompactionHint, detectPrefixDivergence, hashRequestPieces, PRE_EXPIRY_HINT_LEAD_MS, PromptCacheWarmer, pruneToolResultsOnColdCache, routeCacheTracker, type PrefixDivergence, type RequestPieceHash} from './cache-lifecycle.ts';
import {cancelPostTurnReview, notifyForegroundUserMessage, notifyPostTurnEnd, type DiscoveredInstruction} from './hooks.ts';
import type {ConfirmWorkspaceHooksInput, UserHookEvent, UserHookExecutionOutcome, UserHookPayload} from './user-hooks.ts';

export interface LiveTelemetry {
  ttftMs?: number;
  elapsedMs?: number;
  outputTokens?: number;
  tokensPerSec?: number;
  costUsd?: number;
  estimated?: boolean;
}

export interface LastPayloadSnapshot {
  available: boolean;
  capturedAt: number | null;
  model: {provider: string; modelId: string; api: string} | null;
  systemPrompt: string;
  previousSystemPrompt: string | null;
  tools: Array<{name: string; description?: string; parameters?: unknown}>;
  messages: unknown[];
  options?: Record<string, unknown>;
  truncated: boolean;
  totalBytes: number;
}

export interface SessionUserHooks {
  hasHooks(event: UserHookEvent, toolName?: string): boolean;
  run(
    payload: Omit<UserHookPayload, 'sessionId' | 'accountId' | 'cwd'>,
    options?: {
      signal?: AbortSignal | undefined;
      confirmUntrustedWorkspace?: (info: ConfirmWorkspaceHooksInput) => Promise<boolean>;
    },
  ): Promise<UserHookExecutionOutcome>;
}

export type ChatStatus = 'idle' | 'running' | 'suspended' | 'interrupted' | 'aborted' | 'errored';
export type SuspensionKind = 'approval' | 'ask-user-question' | 'action-confirmation' | 'secret-request';
export interface Suspension {
  id: string;
  kind: SuspensionKind;
  toolCallId: string;
  request: unknown;
  createdAt: string;
  beforeExecution?: boolean;
  response?: unknown;
  error?: string;
  resolvedAt?: string;
}

/** A row the session writes that is not a provider message. */
export type RecordRow =
  | {role: 'turn-lifecycle'; event: 'started' | 'final-started' | 'resumed' | 'finished'; turnId: string; timestamp: number}
  | {role: 'steering'; sourceRole?: string; id: string; content: unknown; attachments: unknown[]; timestamp: number; after?: {timestamp: number; contentIndex: number}}
  | ModelHandoffRow;
export type StoredRow = AgentMessage | RecordRow;

/** What the session keeps of a chat. Aux's chat store is the product's; a test passes one that remembers in memory. */
export interface ChatStore {
  /** Appends a row to the transcript. Always called before the matching change to the chat's record. */
  appendMessage(row: StoredRow): void | Promise<void>;
  setStatus(status: ChatStatus): void;
  setQueues(queues: {queuedMessages: AgentMessage[]; steeringMessages: AgentMessage[]}): void;
  /** The context meter (11.5). */
  setContextWindow?(meter: {usedTokens: number; totalTokens: number; estimated?: true}): void;
  setSuspension(suspension: Suspension | null): void;
  startTurn(turnId: string): void;
  finishTurn(turnId: string, result: {filesChanged: unknown[]; interrupted?: true}): void;
  /** The held background summary and what summaries cost since the last compaction (11.4a), kept across loads. */
  setSummaries?(saved: SavedSummaries): void;
}

/** 11.4a as the chat keeps it, for the conversation whose first message (after the latest compaction) is at `firstAt`:
 * the held summary once written, found again on load by its reply's time, and the usage the next compaction's row shows. */
export type SavedSummaries = {firstAt?: number | undefined; held?: {text: string; usage?: Usage; anchorAt: number; tailLimit: number}; spent?: Usage};

export type PermissionVerdict = 'allow' | 'deny' | 'ask';
export type Permitted = {verdict: PermissionVerdict; scope?: unknown; exactCommand?: {command: string; project: string | null}};
export interface SessionEvents {
  type: 'auto_retry_start' | 'auto_retry_end' | 'auto_compaction_start' | 'auto_compaction_end' | 'agent_error' | 'pre_expiry_compaction_hint';
  [key: string]: unknown;
}
export type SessionEvent = AgentEvent | SessionEvents | {type: 'message_end'; message: RecordRow} | {type: 'agent_end'; messages: AgentMessage[]; interrupted: true};

/** A chat's processes as the code namespace keeps them: `started` hears a process group the chat runs in (each launcher makes
 * its program a group leader); `ending` looks at the machine once more before one of them goes. Neither throws. */
export interface ChatProcesses {
  started(pid: number | undefined, folders?: string[]): void;
  ending(): Promise<void>;
}
export type ChatWorkFolder = () => Promise<string | undefined>;
/** A chat's folder on an SSH host, as its CLI's turn reaches it (provider-cli drivers.mjs `onHostAttempt`): the host's
 * workspace, and a port on the host that reaches a port here (`ssh -R`). */
export type ChatRemote = {workspace: import('../ssh/remote-workspace.ts').RemoteWorkspace; /** The chat's folder on the host. */ folder: string; hostPort(localPort: number): Promise<number>};
export interface SessionOptions {
  inherited?: {snapshot: AgentMessage[]; directive: AgentMessage} | undefined;
  /** A chat on a local agent CLI's model (entry-hooks.md B4, B4a): the call carries the chat's id and the host, and the
   * CLI runs the whole turn. `wake` starts a turn for work the CLI did by itself after its last one, while `due` says that
   * work still waits for one; `suggestions`, whether the person wants its guess at their next message; `title`, the chat's;
   * `goal`, the chat's goal as a CLI with goals of its own keeps it (engine/goal.ts `turn`, `update`); `plan`, whether it plans (8.5);
   * `processes`, what hears each process group the CLI runs in and is told before the turn's group goes (the chat's servers);
   * `workFolder`, the chat's own folder made for the turn when it has none. */
  cli?: {sessionId: string; folders(): string[]; access?(): 'read-only' | 'guard' | 'full-access'; cwd(): string; language?(): Promise<string | undefined>;
    wake?(due: () => boolean): void; suggestions?(): boolean; title?(): string; plan?(): boolean; forkedFrom?(): string | undefined; inProject?(): boolean; goal?: {turn(native: 'codex' | undefined): unknown; update(event: Record<string, unknown>): 'pause' | undefined};
    question?(source: import('./provider-questions.ts').ProviderQuestionSource): void; processes?: ChatProcesses; workFolder?: ChatWorkFolder;
    handoffBrief?(delta?: boolean): string; remote?(): ChatRemote | undefined} | undefined;
  timer?: import('./step-timers.ts').StepTimer | undefined;
  model: Model<any>;
  reasoning?: AgentLoopConfig['reasoning'];
  /** The prompt-cache retention the chat's own requests ask for (6.2): summaries and goal checks keep the short one. */
  cacheRetention?: CacheRetention;
  /** The request's system prompt (section 6.1); called for each model call, so a per-request part can change. */
  systemPrompt: (tools?: readonly string[]) => string;
  tools: AgentTool<any>[];
  /** The chat's messages for the agent, as loaded. */
  context?: AgentMessage[];
  /** The chat's queues as loaded (9.4): kept, so the first save does not empty them, and delivered by the next run, or
   * sent by `continue`. */
  queues?: {queuedMessages: readonly AgentMessage[]; steeringMessages: readonly AgentMessage[]};
  pending?: AgentMessage[];
  streamFn: StreamFn;
  prepareBrowser?: (() => Promise<void>) | undefined;
  store: ChatStore;
  /** The stored context as the provider accepts it (section 6.4). */
  convertToLlm?: AgentLoopConfig['convertToLlm'];
  attachmentFolder?: string;
  /** A skill the user chose, by its attachment: the full path of its SKILL.md (the attachment note names it). */
  skillFile?(attachment: import('./conversion-text.ts').Attachment): string | undefined;
  prepareAttachments?(rows: readonly Row[]): Promise<Row[]>;
  prepareImage?: import('../tools/model-images.ts').ModelImagePreparer;
  /** The gate before a tool call: allow, deny, or ask the user (an approval suspension). */
  /** The gate (8.3): a verdict, or for an ask the request that asked (its scope on the card). */
  /** `exactCommand`: what a shell command's card may offer to keep, the exact command alone. */
  permit?: (call: {toolCallId: string; tool: string; args: unknown}) => PermissionVerdict | Permitted | Promise<PermissionVerdict | Permitted>;
  fitResult?: (message: object, tool: string, toolCallId: string, result: {content: unknown[]; details?: unknown}) => {content: unknown[]; details?: unknown};
  /** Carries the approved file scope from the card to this single tool execution. */
  approveFileOnce?: (toolCallId: string, scope: unknown) => void;
  /** An approval answered "always" for this chat (8.4): what asked is remembered on the chat. */
  remember?: (call: {tool: string; args: unknown; scope?: unknown; grant?: import('../agent/approvals.ts').Grant}) => void;
  /** What the chat's tools hold (its REPL) ends with the session. */
  onDispose?: (reason: 'closed' | 'idle') => unknown;
  /** The user's Stop reached the run (the toolset's exec sessions end). */
  onInterrupt?: () => unknown;
  onSteer?: (message: UserMessage) => unknown;
  /** A compaction replaced the older messages: a tool that answers with only what changed since the model last read
   * something (Computer Use) starts over from a full read, since that read may be in the summary now. */
  onCompacted?: () => unknown;
  retry?: RetrySettings | (() => RetrySettings | undefined);
  /** Model ids whose tool results are sent without the markers of 6.4. */
  trustedWithRawToolOutput?: ReadonlySet<string>;
  /** The account's compaction settings and the chat's threshold (11.1); compaction is off without a summariser. */
  compaction?: CompactionSettings & {threshold?: number};
  /** Writes the summary that replaces `preparation.toSummarise` (11.4), from `request`: the conversation as the chat's
   * requests send it (engine/summary.ts `writeSummary` in the product). `background`: written ahead of time (11.4a). */
  summarize?: (preparation: Preparation, options: {reason: CompactionReason; maxTokens: number; signal: AbortSignal; instructions?: string | undefined; background: boolean; request: SummaryRequest}) => Promise<string | Summary>;
  /** Goal mode (9.6): asked when a run's turn ends cleanly, before it is finished. Its answer is the next round's input, a
   * turn of its own in the same run; nothing ends the run. `record` writes a row (the check's) to the transcript and shows it. */
  afterTurn?: (turn: {turnId: string; signal: AbortSignal; messages: readonly AgentMessage[]; request(): Promise<SummaryRequest>; record(row: object): Promise<void>}) => Promise<AgentMessage[] | undefined>;
  /** A row anchored to the latest summary and never stored (9.6: the goal's objective, once the context shows it no more). */
  reminder?: (messages: readonly AgentMessage[]) => AgentMessage | undefined;
  /** The chat's title (14): read it, set it, and ask the title model for one. */
  title?: {
    /** Native `aux exec` supplies the same placeholder for every temporary task. */
    temporaryCli?: boolean;
    current(): string;
    set(title: string): void;
    watch?(): {unchanged(): boolean; close(): void};
    generate?(firstMessage: string, signal: AbortSignal): Promise<{text: string; stopReason?: string} | undefined>;
  };
  /** The chat's saved summaries, as loaded (11.4a). */
  summaries?: SavedSummaries | undefined;
  /** A background summary is being written (true) or no longer is (false): the chat is not let go meanwhile (11.4a). */
  onBackgroundSummary?: (writing: boolean) => void;
  /** A run the session began itself, which whoever tracks the chat's runs must hold too (`#begin`, `#startNext`). */
  onRunBegun?: (run: Promise<void>) => void;
  /** The chat's stored suspension and status, as loaded (9.5): a suspended chat is still waiting after a restart. */
  suspension?: Suspension | null;
  status?: string;
  /** Tools that are safe to run again after a restart (10.3). */
  replayableTools?: ReadonlySet<string>;
  /** Waits between retries; rejects when cancelled. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  uuid?: () => string;
  /** Session identity & workspace context for cache telemetry, cold-cache archive, probes, and background hooks. */
  sessionId?: string | undefined;
  accountId?: number | undefined;
  triggerType?: string | undefined;
  cwd?: string | undefined;
  archiveDir?: string | undefined;
  /** Durable per-session rejected thinking-block signature hashes (carried across compactions). */
  suppressedThinkingHashes?: readonly string[] | undefined;
  onSuppressedThinkingChanged?: (hashes: string[]) => void;
  /** Non-blocking pre-turn checkpoint join: awaited before the first local mutating tool executes. */
  awaitTurnCheckpoint?: () => Promise<void>;
  /** Active subagents preserved as `<subagents>` across compaction. */
  activeSubagents?: () => ActiveSubagentSummary[];
  /** Subagents that were running before a daemon crash (surfaced in `resumeAfterCrash`). */
  lostSubagents?: () => ActiveSubagentSummary[];
  /** Nested AGENTS.md/CLAUDE.md files discovered dynamically while reading files. */
  onInstructionsDiscovered?: (files: readonly DiscoveredInstruction[]) => void;
  /** Optional stall watchdog overrides (used by tests and local-model tuning). */
  watchdog?: WatchdogOptions | undefined;
  /** Wall-clock recovery window for offline/DNS unreachable errors (defaults to 1 hour). */
  unreachableWindowMs?: number | undefined;
  /** Per-chat concurrency limit for heavy tools (`bash`, `repl`, `webfetch`; defaults to 6). */
  heavyToolConcurrency?: number | undefined;
  /** Disable prompt-cache warmer timers (useful for deterministic unit tests). */
  disableCacheWarmer?: boolean | undefined;
  /** Optional user-defined lifecycle hooks (`SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`). */
  userHooks?: SessionUserHooks | undefined;
  /** Per-chat pinned / excluded message keys (`toolState.messageControls`). */
  messageControls?: MessageControls | undefined;
  /** Live per-chat provider options read before each outgoing model request (`serviceTier`, `fastMode`, `temperature`, `reasoningSummary`, `webSearch`). */
  providerOptions?: (() => {
    serviceTier?: 'auto' | 'default' | 'priority' | 'flex' | undefined;
    fastMode?: boolean | undefined;
    temperature?: number | undefined;
    reasoningSummary?: 'auto' | 'concise' | 'detailed' | 'off' | undefined;
    webSearch?: boolean | undefined;
  } | undefined) | undefined;
  logger?: {info?(message: string, fields?: object): void; warn(message: string, fields?: object): void} | undefined;
}

/** One run's own terms (a research run, agent-engine.md "Research"): its tools instead of the chat's, a section added to the
 * system prompt, messages made inside the run before its first model request (so Stop ends them too), a check before and
 * after every step that ends the run with its message, and the final answer finished before it is kept. */
export interface RunOverrides {
  onStatus?(status: ChatStatus): void;
  /** A complete, owner-directed Live command. Internal only. The loop still validates the tool,
   * runs its usual permission checks and records its result. A terminal action may return a short
   * receipt for the transcript. Only the first dispatch is local. */
  liveStep?: {continueWithModel?: boolean; callId: string; name: string; args: import('@earendil-works/pi-ai').ToolCall['arguments']; complete(result: ToolResultMessage): void | string};
  tools?: AgentTool<any>[];
  system?: string;
  prelude?: (signal: AbortSignal) => Promise<AgentMessage[]>;
  check?: () => void | Promise<void>;
  finish?: (answer: AssistantMessage) => void;
}

export const INTERRUPTED = 'Session interrupted by user.', ABORTED = 'Session aborted.';
/** The words a turn ends with when Aux quit while it ran (`abort('shutdown')`); the page shows its own words for them. */
export const QUIT = 'Aux quit while this task was running.';
export const CLI_WAKE_KIND = 'cli_wake';
export const CLI_WAKE = 'The coding agent went on by itself after its last reply: work it had left running finished.';
const withoutSuggestion = <Message extends object>(message: Message): Message => {
  const {auxSuggestion: _, ...stored} = message as Message & {auxSuggestion?: unknown};
  return stored as Message;
};
export const NOT_REDUCED = 'The context is still too large to continue safely. The chat transcript is intact.';
export const OUTPUT_LIMIT = 'The model ran out of output space on each retry before finishing its answer.';
/** The failure memo's words (11.4): not tried again until the chat has something new. */
export const COMPACTION_NO_CREDITS = 'This chat couldn\'t be compacted because the account is out of credits. Add credits, then send a new message to retry.';
export const COMPACTION_RATE_LIMITED = 'This chat couldn\'t be compacted because the account hit a rate limit. Send a new message to retry.';
export const RESTARTED = 'This tool call was interrupted when Aux restarted. It is not known whether it ran; check before doing it again.';
export const RECOVERY_SKIPPED = `${RESTARTED} The user chose to continue without retrying. Do not retry this action unless the user asks.`;
/** Re-entry's two results (9.5): a tool stopped while it waited for permission mid-call, and a call of the same message
 * that never ran (the prompt thread's words). */
export {SKIPPED_SUSPENDED, STOPPED_WAITING};
export const CONTINUE_AFTER_LENGTH = 'Your last reply was cut off at the output limit. Continue exactly where it stopped, without repeating what you already wrote.';
const CONTINUE_AFTER_THINKING_LENGTH = 'Your last reply ran out of output tokens while thinking before producing a visible answer. Keep reasoning concise and output your answer or tool call directly.';
const MAX_THINKING_LENGTH_RETRIES = 2;
/** Only reads may run again without a person deciding whether an interrupted action already happened. */
export const REPLAYABLE_TOOLS: ReadonlySet<string> = new Set(['read_file', 'get_time', 'websearch', 'webfetch', 'memory_search', 'memory_read', 'read_chat', 'history_search', 'history_read', 'subagent_wait', 'rg', 'fd', 'tool_search', 'tool_describe', 'session_search', 'lsp_symbols', 'lsp_hover', 'audio_brain_transcript', 'audio_brain_search']);
/** Pure read-only tools safe to start speculatively mid-stream before `message_end`. */
const NON_SPECULATIVE_REPLAYABLE: ReadonlySet<string> = new Set(['write_todos', 'subagent_wait']);
/** Heavy tools throttled by a generous per-chat concurrency semaphore to prevent resource exhaustion. */
export const HEAVY_TOOLS: ReadonlySet<string> = new Set(['bash', 'repl', 'webfetch']);
export const DEFAULT_HEAVY_TOOL_CONCURRENCY = 6;
export const DEFAULT_TITLES: ReadonlySet<string> = new Set(['', 'New Session', 'New chat', 'CLI Session']);

/** A title from the first user message, until the title model answers: whitespace collapsed, at most 40 characters. */
export function fallbackTitle(words: string): string {
  const flat = words.replace(/\s+/g, ' ').trim();
  if (!flat) return 'New Session';
  return flat.length > 40 ? `${flat.slice(0, 40)}...` : flat;
}
/** Return an empty title when the model answered in prose longer than the display limit. A truncated
 * response can look like a failure of the task itself, so in that case the local title stays. */
export function cleanTitle(reply: string): string {
  const line = reply.replace(/<(think|thinking)>[\s\S]*?<\/\1>/gi, '').split('\n').map(part => part.trim()).find(Boolean) ?? '';
  const cleaned = line.replace(/^title\s*:\s*/i, '').replace(/^[\s"'`#*]+|[\s"'`#*]+$/g, '');
  return [...cleaned].length <= 80 ? cleaned : '';
}
export {UNREACHABLE_WINDOW_MS, MAX_TIMEOUT_RETRIES, MAX_RETRY_AFTER_MS, isUnreachableError, isTimeoutError, jitteredDelay};
/** A throttle that waiting clears: a rate limit or 429, not one that says the account is out of quota, credit or plan. */
export const isRateLimited = (error: string | undefined): boolean =>
  !!error && !error.includes('Provider declined automatic retry.')
  && /(?:rate[ _-]?limit|too many requests|\b429\b)/i.test(error)
  && !/quota|credit|billing|authenticat|insufficient|daily limit|payment|max:|\b40[13]\b/i.test(error);
/** The wait a throttle names (`Retry-After`, "try again in 12s"), in milliseconds, capped at 15 minutes. */
export const retryHint = (error: string | undefined): number | undefined =>
  isRateLimited(error) ? retryAfterHintMs(error) : undefined;
/** Whether waiting may clear a failure: a rate limit (with or without a named wait), or a transient server or network one. */
export const isRetryable = (errorMessage: string | undefined): boolean =>
  isRateLimited(errorMessage) || isTransientProviderError(errorMessage);
/** Settings `retry` as saved: each field left out takes `DEFAULT_RETRY`'s. */
export type RetrySettings = Partial<{enabled: boolean; maxRetries: number; baseDelayMs: number; maxDelayMs: number}>;
/** Settings `retry` unset (10.5): ten tries, the backoff doubling from 2 s and each wait it chooses held to 60 s. */
export const DEFAULT_RETRY: Readonly<Required<RetrySettings>> = {enabled: true, maxRetries: 10, baseDelayMs: 2000, maxDelayMs: 60_000};
/** A retry's wait: the provider's capped Retry-After (when rate-limited), else ±25%-jittered exponential backoff held to `maxDelayMs`. */
export const retryDelay = (
  errorMessage: string | undefined,
  policy: {baseDelayMs: number; maxDelayMs: number},
  attempt: number,
  options: {jitter?: boolean; random?: () => number} = {},
): number => computeRetryDelay(errorMessage, policy, attempt, {...options, rateLimited: isRateLimited(errorMessage)});

const LIVE_TELEMETRY_THROTTLE_MS = 250;
const DEFAULT_PAYLOAD_INSPECT_MAX_BYTES = 512 * 1024;
const SAFE_PAYLOAD_OPTION_KEYS = new Set([
  'reasoning', 'cacheRetention', 'maxTokens', 'temperature', 'serviceTier', 'fastMode',
  'reasoningSummary', 'webSearch', 'sessionId', 'toolChoice',
]);

function redactPayloadValue(value: unknown, depth = 0): unknown {
  if (depth > 16 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (value.startsWith('data:image/') && value.includes(';base64,')) {
      const idx = value.indexOf(';base64,');
      const mimeType = value.slice(5, idx);
      const bytes = Math.floor(((value.length - idx - 8) * 3) / 4);
      return `[image ${mimeType} (${bytes} bytes redacted)]`;
    }
    return value;
  }
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => redactPayloadValue(item, depth + 1));
  const obj = value as Record<string, unknown>;
  if (obj.type === 'image' && typeof obj.data === 'string') {
    const bytes = Math.floor((obj.data.length * 3) / 4);
    return {type: 'image', ...(typeof obj.mimeType === 'string' ? {mimeType: obj.mimeType} : {}), redacted: true, bytes};
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    const lower = k.toLowerCase();
    if (lower === 'apikey' || lower === 'api_key' || lower === 'authorization' || lower === 'x-api-key' || lower === 'headers') continue;
    out[k] = redactPayloadValue(v, depth + 1);
  }
  return out;
}

function sanitizePayloadOptions(raw: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!SAFE_PAYLOAD_OPTION_KEYS.has(k) || v === undefined || typeof v === 'function') continue;
    out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

function computeLiveTelemetry(
  metrics: {startedAt: number; firstDeltaAt?: number | undefined; chars: number},
  model: Model<any>,
  usage: Usage | undefined,
  now: number,
): LiveTelemetry {
  const elapsedMs = Math.max(1, now - metrics.startedAt);
  const ttftMs = metrics.firstDeltaAt !== undefined ? Math.max(0, metrics.firstDeltaAt - metrics.startedAt) : undefined;
  const actualOut = typeof usage?.output === 'number' && usage.output > 0 ? usage.output : 0;
  const estimated = actualOut === 0 && metrics.chars > 0;
  const outputTokens = actualOut > 0 ? actualOut : (metrics.chars > 0 ? Math.max(1, Math.ceil(metrics.chars / 4)) : undefined);
  const decodeMs = metrics.firstDeltaAt !== undefined ? Math.max(1, now - metrics.firstDeltaAt) : elapsedMs;
  const tokensPerSec = outputTokens && outputTokens > 0
    ? Math.round((outputTokens / (decodeMs / 1000)) * 10) / 10
    : undefined;
  let costUsd: number | undefined;
  const reportedCost = usage?.cost?.total;
  if (typeof reportedCost === 'number' && Number.isFinite(reportedCost) && reportedCost > 0) {
    costUsd = Math.round(reportedCost * 1_000_000) / 1_000_000;
  } else if (outputTokens && model.cost?.output > 0) {
    const inCost = ((usage?.input ?? 0) / 1_000_000) * (model.cost.input ?? 0);
    const outCost = (outputTokens / 1_000_000) * model.cost.output;
    const sum = inCost + outCost;
    if (sum > 0) costUsd = Math.round(sum * 1_000_000) / 1_000_000;
  }
  return {
    ...(ttftMs !== undefined ? {ttftMs} : {}),
    elapsedMs,
    ...(outputTokens !== undefined ? {outputTokens} : {}),
    ...(tokensPerSec !== undefined ? {tokensPerSec} : {}),
    ...(costUsd !== undefined ? {costUsd} : {}),
    ...(estimated ? {estimated: true} : {}),
  };
}

const SPECULATIVE_EXEC = Symbol('speculative_exec');
const SPECULATIVE_SKIPPED = Symbol('speculative_skipped');
type WrappedAgentTool = AgentTool<any> & {[SPECULATIVE_EXEC]?: (toolCallId: string, args: unknown, signal: AbortSignal) => Promise<unknown>};
function createSemaphore(limit: number) {
  let active = 0;
  const waiters: Array<() => void> = [];
  return async function withSlot<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    if (active >= limit) {
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = () => {
          const idx = waiters.indexOf(wake);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(signal!.reason ?? new Error('Aborted'));
        };
        signal?.addEventListener('abort', onAbort, {once: true});
        waiters.push(wake);
      });
    } else {
      active += 1;
    }
    try {
      return await fn();
    } finally {
      // Transfer the active slot directly to the next FIFO waiter without dropping `active`, preventing synchronous barges.
      const next = waiters.shift();
      if (next) next();
      else active -= 1;
    }
  };
}

/** Cheap local state probe for crash recovery: inspects target file stat or git status without calling any LLM. git is the
 * login PATH's, run through the daemon's launcher (launch.ts): inside Aux the daemon may not start it itself. */
async function probeInterruptedCall(call: ReturnType<typeof toolCallsOf>[number], cwd?: string): Promise<string | undefined> {
  const args = (call.arguments ?? {}) as Record<string, unknown>;
  try {
    if (call.name === 'write_file' || call.name === 'edit_file') {
      const target = typeof args.path === 'string' ? args.path : typeof args.file_path === 'string' ? args.file_path : undefined;
      if (!target) return undefined;
      const resolved = cwd && !path.isAbsolute(target) ? path.resolve(cwd, target) : target;
      if (!existsSync(resolved)) return `Local probe: ${target} does not exist on disk.`;
      const st = statSync(resolved);
      return `Local probe: ${target} exists (${st.size} bytes, modified ${st.mtime.toISOString()}).`;
    }
    if (call.name === PATCH_TOOL_NAME) {
      const files = patchPaths(args.input);
      if (!files.length) return undefined;
      const summary = files.slice(0, 5).map(file => {
        const resolved = cwd && !path.isAbsolute(file) ? path.resolve(cwd, file) : file;
        if (!existsSync(resolved)) return `${file} (missing)`;
        const st = statSync(resolved);
        return `${file} (${st.size} B, ${st.mtime.toISOString()})`;
      });
      return `Local probe: ${summary.join(', ')}.`;
    }
    if ((call.name === 'bash' || call.name === 'bg_start') && cwd && existsSync(path.join(cwd, '.git'))) {
      const env = await programEnv(), git = findProgram('git', env.PATH ?? '');
      if (!git) return undefined;
      const status = await supervisedProcesses(await programLauncher()).capture(git, ['status', '--short'], {cwd, env, timeoutMs: 2_000});
      if (status.exitCode !== 0) return undefined;
      const out = status.stdout.trim();
      const lines = out ? out.split('\n') : [];
      return lines.length ? `Local probe (git status): ${lines.slice(0, 5).join('; ')}${lines.length > 5 ? ` (+${lines.length - 5} more)` : ''}.` : 'Local probe (git status): working tree clean.';
    }
  } catch {
    return undefined;
  }
  return undefined;
}

const defaultSleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(() => {
    signal.removeEventListener('abort', onAbort);
    resolve();
  }, ms);
  const onAbort = () => {
    clearTimeout(timer);
    reject(new Error('Retry cancelled'));
  };
  signal.addEventListener('abort', onAbort, {once: true});
});

const role = (message: unknown) => (message as {role?: string} | undefined)?.role;
const isAssistant = (message: AgentMessage | undefined): message is AssistantMessage => (message as {role?: string} | undefined)?.role === 'assistant';
/** Whether a reply so far is a final answer: no tool call, and non-blank text its provider marked as the final-answer phase. */
export function isFinalAnswer(message: AssistantMessage | undefined): boolean {
  if (!message || message.content.some(part => part.type === 'toolCall')) return false;
  return message.content.some(part => {
    if (part.type !== 'text' || !part.textSignature) return false;
    try {
      return (JSON.parse(part.textSignature) as {phase?: string}).phase === 'final_answer' && !!part.text.trim();
    } catch {
      return false;
    }
  });
}
/** A tool's result written by the session itself (recovery, re-entry). */
const toolResult = (call: {id: string; name: string}, text: string, isError: boolean) =>
  ({role: 'toolResult', toolCallId: call.id, toolName: call.name, content: [{type: 'text', text}], isError, timestamp: Date.now()}) as ToolResultMessage;
const toolCallsOf = (message: AssistantMessage) => message.content.filter((part): part is Extract<AssistantMessage['content'][number], {type: 'toolCall'}> => part.type === 'toolCall');
const recoveryAction = (call: ReturnType<typeof toolCallsOf>[number]) => {
  const args = (call.arguments ?? {}) as Record<string, unknown>;
  const detail = [args.command, args.cmd, args.path, args.file_path, args.url, args.action].find(value => typeof value === 'string' && value.trim());
  return `${call.name}${detail ? `: ${String(detail).replace(/\s+/g, ' ').slice(0, 180)}` : ''}`;
};

type Run = {controller: AbortController; done: Promise<void>; preemptible: Preemptible; turnId: string; turnFrom: number; streaming: AssistantMessage | undefined; finalStarted: boolean; stop: 'interrupt' | 'abort' | undefined; retryWait: AbortController | undefined;
  /** The run continues a turn left open by a previous process (10.3): its `started` row is already written. */
  resumed: boolean; overrides?: RunOverrides; shape?: RequestShape;
  /** The run that begins once this one has ended, with the input that came while it was ending (`#afterRun`). */
  next?: NextRun | undefined;
  /** The system stopped it: nothing follows. */
  closed?: boolean;
  /** Aux quit while it ran: the turn is closed with a record that says so. */
  quit?: boolean;
  /** The stored queues still hold input the run took, until its first row is written (`#withdraw`). */
  queuesStale?: boolean};
/** The run after a stopped one: the times of its input, which waits in the queue meanwhile and is found there again by its
 * time (an edit keeps it), and the end of that run, or of the stopped one when nothing follows. */
type NextRun = {times: Set<number>; ended: PromiseWithResolvers<void>};
type RequestShape = {tools: AgentTool<any>[]; catalog: ReturnType<typeof smallToolCatalog>;
  /** The runtime prompt, as rendered when the shape was made or last `refresh`ed (after a compaction, which adopts the prompt in effect). */
  prompt(): string; refresh(): void; addition(): string;
  convertToLlm: AgentLoopConfig['convertToLlm']; prepare(messages: readonly AgentMessage[]): AgentMessage[]; llm(messages: readonly AgentMessage[], snapshot?: readonly AgentMessage[]): Promise<Message[]>};
/** A summary written in the background (11.4a): of the messages before `anchor`, the latest reply when it started. */
type Held = {first: AgentMessage | undefined; anchor: AgentMessage; tailLimit: number; failures: number; failed: boolean; controller: AbortController; summary: Promise<Summary>; written?: Summary};
type Summary = {text: string; usage?: Usage | undefined; model?: ModelStamp | undefined};
const timeOf = (message: AgentMessage | undefined) => (message as {timestamp?: number} | undefined)?.timestamp;

const firstOf = (messages: readonly AgentMessage[]) => messages.find(message => role(message) !== 'system');

/** A saved held summary against the context as loaded; none when its reply is not there any more (a rewind, an edit). */
function restoredHeld(messages: readonly AgentMessage[], saved: SavedSummaries['held'], model: {provider: string; id: string}): Held | undefined {
  if (!saved) return undefined;
  const anchor = messages.findLast(message => isAssistant(message) && message.timestamp === saved.anchorAt) as AssistantMessage | undefined;
  /* See THIRD_PARTY.md for applicable source credits. */
  if (!anchor || anchor.provider !== model.provider || anchor.model !== model.id) return undefined;
  const written = {text: saved.text, ...saved.usage ? {usage: saved.usage} : {}};
  return {first: firstOf(messages), anchor, tailLimit: saved.tailLimit, failures: 0, failed: false, controller: new AbortController(), summary: Promise.resolve(written), written};
}

export class ChatSession {
  status: ChatStatus = 'idle';
  /** The context: what the next model call is sent, in order. */
  readonly messages: AgentMessage[];
  suspension: Suspension | null = null;
  readonly #options: SessionOptions;
  readonly #listeners = new Set<(event: SessionEvent) => void>();
  #queued: AgentMessage[] = [];
  #steering: AgentMessage[] = [];
  /** The CLI turn's steer watcher (B4 `steering.watch`). */
  #wakeWaits = new AbortController();
  #steerWatcher: (() => void) | undefined;
  /** The parent's messages a side chat or a fork starts from, cleared once a compaction has summarised them. */
  #snapshot: AgentMessage[] = [];
  #pending: AgentMessage[];
  /** The summary written in the background, until a compaction takes it (11.4a). */
  #held: Held | undefined;
  /** What the summaries since the last compaction cost, shown on the next one's row. */
  #spent: Usage | undefined;
  /** A compaction that failed for credits or a rate limit, against the context's last message then (11.4). */
  #memo: {last: AgentMessage | undefined; text: string} | undefined;
  #run: Run | undefined;
  /** Pending durable handoff row captured before retry strips a failed reply from in-memory context. */
  #pendingHandoff: ModelHandoffRow | undefined;
  /** The open turn the next run continues (`resumeAfterCrash`). */
  #resumeTurn: string | undefined;
  /** The last measure of the context as its next request sends it, for the meter (11.5), while the context is as measured. */
  #measured: {length: number; last: AgentMessage | undefined; size: number} | undefined;
  #waiting: {resolve(response: unknown): void; reject(error: Error): void} | undefined;
  /** Settles when the card up now is answered: a card asked meanwhile (tools running side by side) goes up next. */
  #answered: Promise<void> = Promise.resolve();
  /** Re-entry's stored answer, given to the re-run tool's own `suspend` (9.5). */
  #preAnswered: {toolCallId: string; response?: unknown; error?: string | undefined} | undefined;
  #disposed = false;
  #liveStart?: {cancel: AbortController; ready: Promise<void>} | undefined;
  /** Admission waits only for the prompt row, never for the provider turn or its follow-ups. */
  #inputCommitted = new Map<() => void, (message: AgentMessage) => boolean>();
  /** Durable per-session suppression of Anthropic-rejected thinking block signatures. */
  #thinkingHealer: ThinkingSignatureStore;
  /** Per-chat generous concurrency semaphore for heavy tools (bash, repl, webfetch). */
  #heavySlot: ReturnType<typeof createSemaphore>;
  /** Prefix-divergence piece hashes, cache timestamps, and optional economics-gated warmer. */
  #sessionId: string;
  #lastPieceHashes: RequestPieceHash[] | undefined;
  #pieceHashCache = new WeakMap<object, string>();
  #lastDivergence: PrefixDivergence | undefined;
  #lastReplyAt = 0;
  #lastCacheRead = 0;
  #lastCacheWrite = 0;
  #lastConvertedRows: Row[] = [];
  #lastShape: RequestShape | undefined;
  #warmer: PromptCacheWarmer | undefined;
  #preExpiryTimer: ReturnType<typeof setTimeout> | undefined;
  #preExpiryHintedForReplyAt = 0;
  #turnGeneration = 0;
  #sessionStartHooksRan = false;
  #pinnedKeys = new Set<string>();
  #excludedKeys = new Set<string>();
  #excludedRevision = 0;
  #lastPayload: Omit<LastPayloadSnapshot, 'available' | 'truncated' | 'totalBytes'> | undefined;
  #previousSystemPrompt: string | null = null;
  /** Resolves when the title of the latest run has been settled. */
  titleSettled: Promise<void> = Promise.resolve();

  constructor(options: SessionOptions) {
    this.#snapshot = [...options.inherited?.snapshot ?? []];
    this.#options = options;
    this.#sessionId = options.sessionId ?? options.cli?.sessionId ?? (options.uuid ?? randomUUID)();
    this.#thinkingHealer = new ThinkingSignatureStore(options.suppressedThinkingHashes);
    if (options.messageControls) {
      const normalized = normalizeMessageControls(options.messageControls);
      this.#pinnedKeys = new Set(normalized.pinned);
      this.#excludedKeys = new Set(normalized.excluded);
    }
    this.#heavySlot = createSemaphore(Math.max(1, options.heavyToolConcurrency ?? DEFAULT_HEAVY_TOOL_CONCURRENCY));
    this.messages = [...options.context ?? []];
    this.#queued = [...options.queues?.queuedMessages ?? []];
    this.#steering = [...options.queues?.steeringMessages ?? []];
    this.#pending = [...options.pending ?? []];
    this.suspension = options.suspension ?? null;
    if (options.status === 'suspended' && this.suspension) this.status = 'suspended';
    const saved = options.summaries;
    if (saved && saved.firstAt === timeOf(firstOf(this.messages))) {
      this.#held = restoredHeld(this.messages, saved.held, options.model);
      this.#spent = saved.spent;
    } else if (saved) {
      // Another conversation's: the chat was cleared, or rewound past its start.
      options.store.setSummaries?.({});
    }
    // Restore last same-model reply cache timestamps if loaded with history.
    const prior = this.messages.findLast(msg => isAssistant(msg) && msg.stopReason !== 'error' && msg.stopReason !== 'aborted' && msg.provider === options.model.provider && msg.model === options.model.id) as AssistantMessage | undefined;
    if (prior) {
      this.#lastReplyAt = prior.timestamp;
      this.#lastCacheRead = prior.usage?.cacheRead ?? 0;
      this.#lastCacheWrite = prior.usage?.cacheWrite ?? 0;
    }
    if (!options.cli && !options.disableCacheWarmer) {
      this.#warmer = new PromptCacheWarmer({
        sessionId: this.#sessionId,
        triggerType: options.triggerType,
        model: options.model,
        routeKey: this.#routeKey(),
        ttlMs: () => this.#effectiveCacheTtlMs(),
        routeBehavior: () => routeCacheTracker.behavior(this.#routeKey()),
        sendWarmPing: async signal => {
          if (this.#disposed || !this.messages.length) return undefined;
          // During `tool_wait`, exclude any trailing incomplete assistant tool-call batch so `convert.ts` never
          // synthesizes fake "did not complete" tool results (which would bust the warm prefix).
          let prefix: readonly AgentMessage[] = this.messages;
          const lastAsstIdx = prefix.findLastIndex(isAssistant);
          if (lastAsstIdx >= 0) {
            const pendingCalls = toolCallsOf(prefix[lastAsstIdx] as AssistantMessage);
            if (pendingCalls.length > 0) {
              const answeredIds = new Set(
                prefix.slice(lastAsstIdx + 1)
                  .filter(m => role(m) === 'toolResult')
                  .map(m => (m as ToolResultMessage).toolCallId),
              );
              if (pendingCalls.some(c => !answeredIds.has(c.id))) {
                prefix = prefix.slice(0, lastAsstIdx);
              }
            }
          }
          if (!prefix.length) return undefined;
          const shape = this.#run?.shape ?? this.#lastShape ?? this.#shape();
          const sent = await shape.llm(this.#reminded(prefix));
          if (!sent.length) return undefined;
          // Anthropic Claude 4.5/4.6+ rejects assistant-final prefill (400) and rejects reasoning alongside maxTokens: 1;
          // non-Anthropic providers keep `reasoning` so the warm ping matches the active cache key.
          const warmMessages = sent.at(-1)?.role === 'assistant'
            ? [...sent, {role: 'user', content: [{type: 'text', text: '.'}], timestamp: Date.now()} as Message]
            : sent;
          const warmOpts = applyParamRecovery(this.#routeKey(), {
            ...(options.reasoning && options.model.api !== 'anthropic-messages' ? {reasoning: options.reasoning} : {}),
            ...(options.cacheRetention ? {cacheRetention: options.cacheRetention} : {}),
            maxTokens: 1,
            signal,
          }).options;
          const made = await options.streamFn(options.model, normalizeContext({messages: warmMessages}), warmOpts);
          const reply = await (made as unknown as {result(): Promise<AssistantMessage>}).result();
          if (reply.stopReason === 'error') return undefined;
          return {cacheRead: reply.usage?.cacheRead ?? 0, cacheWrite: reply.usage?.cacheWrite ?? 0};
        },
        onWarmHit: (at, result) => {
          this.#lastReplyAt = at;
          this.#lastCacheRead = result.cacheRead;
          if (result.cacheWrite !== undefined) this.#lastCacheWrite = result.cacheWrite;
          this.#armPreExpiryHint();
        },
        onLog: (msg, details) => options.logger?.info?.(msg, details),
      });
    }
  }

  #routeKey(): string {
    return `${this.model.provider}:${this.model.baseUrl ?? ''}:${this.model.id}`;
  }

  #effectiveCacheTtlMs(): number {
    return routeCacheTracker.effectiveTtlMs(this.#routeKey(), cacheLifetime(this.model, this.#options.cacheRetention));
  }

  #clearPreExpiryTimer(): void {
    if (this.#preExpiryTimer !== undefined) {
      clearTimeout(this.#preExpiryTimer);
      this.#preExpiryTimer = undefined;
    }
  }

  #armPreExpiryHint(): void {
    this.#clearPreExpiryTimer();
    if (this.#disposed || this.#options.cli || this.#lastReplyAt <= 0 || this.#preExpiryHintedForReplyAt === this.#lastReplyAt) return;
    const ttlMs = this.#effectiveCacheTtlMs();
    const expiresAt = this.#lastReplyAt + ttlMs;
    const now = Date.now();
    const delayMs = Math.max(0, expiresAt - PRE_EXPIRY_HINT_LEAD_MS - now);
    if (expiresAt <= now) return;
    const check = () => {
      this.#preExpiryTimer = undefined;
      if (this.#disposed || this.#run || this.status !== 'idle' || this.#preExpiryHintedForReplyAt === this.#lastReplyAt) return;
      const hint = buildPreExpiryCompactionHint({
        sessionId: this.#sessionId,
        usedTokens: this.estimatedContext(),
        contextWindow: this.model.contextWindow,
        lastReplyAt: this.#lastReplyAt,
        ttlMs: this.#effectiveCacheTtlMs(),
      });
      if (!hint) return;
      this.#preExpiryHintedForReplyAt = this.#lastReplyAt;
      this.#emit(hint as unknown as SessionEvent);
    };
    if (delayMs === 0) check();
    else {
      this.#preExpiryTimer = setTimeout(check, delayMs);
      this.#preExpiryTimer.unref?.();
    }
  }

  /** Queue a system/instruction update message to be prepended on the next user input (zero cache bust). */
  addPending(message: AgentMessage): void {
    this.#pending.push(message);
  }

  /** Deliver a discovered nested instruction update into the active turn if running, else queue for next input. */
  deliverInstructionUpdate(message: AgentMessage): void {
    if (this.acceptsSteering) {
      this.#steering.push(message);
      this.#persistQueues();
      return;
    }
    this.#pending.push(message);
  }

  /** Updates per-message pin/exclude controls live without disposing the session. */
  setMessageControls(controls: MessageControls): void {
    const normalized = normalizeMessageControls(controls);
    this.#pinnedKeys = new Set(normalized.pinned);
    const nextExcluded = new Set(normalized.excluded);
    const changed = nextExcluded.size !== this.#excludedKeys.size || [...nextExcluded].some(k => !this.#excludedKeys.has(k));
    this.#excludedKeys = nextExcluded;
    if (changed) {
      this.#excludedRevision += 1;
      this.#measured = undefined;
    }
  }

  /** True while a prompt-cache warmer or pre-expiry compaction timer is active (exempts session from idle sweep). */
  get hasActiveCacheLifecycle(): boolean {
    return !this.#disposed && Boolean(this.#warmer?.isArmed || this.#preExpiryTimer !== undefined);
  }

  /** Bounded, redacted snapshot of the most recent outgoing LLM request payload (`sessions.lastPayload`). */
  lastPayload(maxBytes = DEFAULT_PAYLOAD_INSPECT_MAX_BYTES): LastPayloadSnapshot {
    if (!this.#lastPayload) {
      return {
        available: false,
        capturedAt: null,
        model: null,
        systemPrompt: '',
        previousSystemPrompt: this.#previousSystemPrompt,
        tools: [],
        messages: [],
        truncated: false,
        totalBytes: 0,
      };
    }
    const base = this.#lastPayload;
    const limit = Math.max(4_096, Math.min(8 * 1024 * 1024, Math.floor(maxBytes)));
    const fullSerialized = JSON.stringify(base);
    const totalBytes = Buffer.byteLength(fullSerialized, 'utf8');
    if (totalBytes <= limit) {
      return {available: true, ...base, truncated: false, totalBytes};
    }
    // Truncate older messages first while preserving systemPrompt, tools, model, options, and the newest messages.
    const keptMessages: unknown[] = [];
    const headerSize = Buffer.byteLength(JSON.stringify({...base, messages: []}), 'utf8');
    let budget = Math.max(0, limit - headerSize);
    for (let i = base.messages.length - 1; i >= 0; i--) {
      const msg = base.messages[i];
      const msgBytes = Buffer.byteLength(JSON.stringify(msg), 'utf8') + 2;
      if (msgBytes <= budget) {
        keptMessages.unshift(msg);
        budget -= msgBytes;
      } else {
        break;
      }
    }
    let systemPrompt = base.systemPrompt;
    let previousSystemPrompt = base.previousSystemPrompt;
    if (headerSize > limit) {
      const sysBudget = Math.max(1_024, Math.floor(limit / 2));
      if (systemPrompt.length > sysBudget) systemPrompt = `${systemPrompt.slice(0, sysBudget)}\n...[truncated]`;
      if (previousSystemPrompt && previousSystemPrompt.length > sysBudget) {
        previousSystemPrompt = `${previousSystemPrompt.slice(0, sysBudget)}\n...[truncated]`;
      }
    }
    return {
      available: true,
      ...base,
      systemPrompt,
      previousSystemPrompt,
      messages: keptMessages,
      truncated: true,
      totalBytes,
    };
  }

  async #confirmWorkspaceHooks(info: ConfirmWorkspaceHooksInput, signal?: AbortSignal): Promise<boolean> {
    if (!this.#run || this.#disposed) return false;
    try {
      const given = await this.suspend(
        'approval',
        `user-hooks-${(this.#options.uuid ?? randomUUID)()}`,
        {
          scope: {
            type: 'tool',
            tool: 'user_hooks',
            args: {
              action: 'Run workspace hooks from aux.json',
              workspaceRoot: info.workspaceRoot,
              hooksFile: info.hooksFile,
              hookCount: info.hookCount,
              commands: info.commands,
            },
          },
        },
        {beforeExecution: true, ...(signal ? {signal} : {})},
      ) as Record<string, unknown> | undefined;
      const answer = normaliseApprovalAnswer({...given, verdict: given?.verdict ?? given?.choice});
      const outcome = preExecutionAnswer(answer, 'Workspace hooks declined.');
      return !(outcome && 'block' in outcome);
    } catch {
      return false;
    }
  }

  /** Live prompt-cache telemetry for `sessions.contextUsage`. */
  cacheTelemetry() {
    const ttlMs = this.#effectiveCacheTtlMs();
    const expiresAt = this.#lastReplyAt > 0 ? this.#lastReplyAt + ttlMs : null;
    const hint = buildPreExpiryCompactionHint({
      sessionId: this.#sessionId,
      usedTokens: this.estimatedContext(),
      contextWindow: this.model.contextWindow,
      lastReplyAt: this.#lastReplyAt,
      ttlMs,
    });
    return {
      lastCacheRead: this.#lastCacheRead,
      lastCacheWrite: this.#lastCacheWrite,
      ttlMs,
      expiresAt,
      routeBehavior: routeCacheTracker.behavior(this.#routeKey()),
      warmEligible: this.#warmer?.eligible ?? false,
      preExpiryCompactDue: !!hint,
      lastDivergence: this.#lastDivergence ?? null,
    };
  }

  /** True while the run is paused in a backoff retry wait (so switching away from a failing model can cancel the retry immediately). */
  get isRetrying(): boolean {
    return !!this.#run?.retryWait && !this.#run.retryWait.signal.aborted;
  }

  /** True while the stored queues still hold the input of the run going now, until its first row is written (`#withdraw`):
   * the chat's record keeps them as they are meanwhile. */
  get inputAwaitingRow(): boolean {
    return !!this.#run?.queuesStale;
  }

  /** True once the model has begun to answer (its first streamed event) or Aux is waiting out a retry (a 429's wait): a
   * workflow's child that is this far is alive, however long its first reply takes. */
  get heardFromModel(): boolean {
    return this.#heard;
  }
  #heard = false;

  /** True while a run is streaming and has not ended. */
  get acceptsSteering(): boolean {
    return !!this.#run && this.status === 'running';
  }
  /** The model the chat runs on. */
  get model(): SessionOptions['model'] { return this.#options.model; }
  /** The chat's tools, as given at load. */
  get tools(): SessionOptions['tools'] { return this.#options.tools; }
  /** Start the selected local Muse or ACP host while the user is typing. No transcript, prompt or model call. */
  async prepareLive(signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.#disposed || this.#run || this.messages.length) return;
    // Browser and CLI startup are independent. A failed open can retry in the tool.
    void this.#options.prepareBrowser?.().catch(() => {});
    const {cli, model, streamFn, reasoning, accountId} = this.#options;
    if (!cli || model.api !== 'aux-provider-cli' || cli.remote?.() || this.#disposed ||
        this.#run || this.messages.length || signal.aborted || this.#liveStart) return;
    const cancel = new AbortController();
    const start = async () => {
      const stream = await streamFn(model, normalizeContext({messages: []}), {
        sessionId: cli.sessionId, reasoning, signal: AbortSignal.any([signal, cancel.signal]),
        auxProviderCli: {prepareLive: true, accountId, cwd: cli.cwd, folders: cli.folders, access: cli.access,
          workFolder: cli.workFolder, inProject: cli.inProject, plan: cli.plan, processes: cli.processes, tools: () => this.tools},
      } as never);
      const result = await stream.result();
      if (result.stopReason === 'error') throw Error('The CLI did not warm up.');
    };
    this.#liveStart = {cancel, ready: start()};
    try { await this.#liveStart.ready; }
    finally { this.#liveStart = undefined; }
  }

  /** Reuse the request already retained for media recovery. No additional message snapshot. */
  lastDeclarations(): ReturnType<ChatSession['declaredTools']> | undefined {
    const row = this.#lastConvertedRows[0] as {role: string; toolsAdded?: ReturnType<ChatSession['declaredTools']>} | undefined;
    return row?.role === 'system' && Array.isArray(row.toolsAdded) ? row.toolsAdded : undefined;
  }
  /** The tool declarations actually sent to the model (respecting Tier-1/Tier-2 deferred disclosure). */
  declaredTools(): {name: string; description?: string; parameters?: unknown; mcpServer?: string}[] {
    const activeShape = this.#run?.shape ?? this.#shape();
    if (activeShape.catalog) {
      const byName = new Map(this.#options.tools.map(t => [t.name, t as AgentTool<any> & {mcpServer?: string}]));
      return activeShape.catalog.declarations().map(d => {
        const src = byName.get(d.name);
        return {name: d.name, description: d.description, parameters: d.parameters, ...(src?.mcpServer ? {mcpServer: src.mcpServer} : {})};
      });
    }
    return this.#options.tools.map(t => {
      const tagged = t as AgentTool<any> & {mcpServer?: string};
      return {name: t.name, description: t.description, parameters: t.parameters, ...(tagged.mcpServer ? {mcpServer: tagged.mcpServer} : {})};
    });
  }
  get queuedMessages(): readonly AgentMessage[] { return this.#queued; }
  get steeringMessages(): readonly AgentMessage[] { return this.#steering; }
  /** The queue editors (9.2, 9.4): the queued messages as edited, in their new order. */
  setQueuedMessages(messages: readonly AgentMessage[]): void {
    this.#queued = [...messages];
    this.#persistQueues();
  }

  waitForInputCommit(matches: (message: AgentMessage) => boolean = message => role(message) === 'user'): {promise: Promise<void>; cancel(): void} {
    let committed!: () => void;
    const promise = new Promise<void>(resolve => { committed = resolve; this.#inputCommitted.set(resolve, matches); });
    return {promise, cancel: () => this.#inputCommitted.delete(committed)};
  }

  subscribe(listener: (event: SessionEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /** Starts a run with new input. Resolves when the run has settled. Given while a run is ending, after Stop or its own
   * end, the input begins the next run once that one has ended (`#afterRun`). */
  prompt(message: UserMessage | AgentMessage[], overrides?: RunOverrides): Promise<void> {
    const input = Array.isArray(message) ? message : [message], run = this.#run;
    if (run && !overrides && !this.acceptsSteering && this.status !== 'suspended') return this.#afterRun(run, input);
    if (run) throw Error('The chat is already running; steer it or queue the message.');
    return this.#start(input, overrides);
  }

  /** 10.1: input for a run that is ending (Stop was pressed and the loop winds down, or it has settled and not yet let go)
   * waits in the queue, so a restart keeps it, and begins the next run once this one has ended, together with any other
   * input that comes until then. A system stop, or another Stop meanwhile, leaves it queued (9.1). Resolves when that run
   * has settled, or when the stopped one has, if nothing follows. */
  #afterRun(run: Run, input: AgentMessage[]): Promise<void> {
    this.#queued.push(...input);
    return this.#waitInQueue(run, input);
  }

  /** Input already in the queue begins the run after `run`, unless the system stopped it. */
  #waitInQueue(run: Run, input: readonly AgentMessage[]): Promise<void> {
    this.#persistQueues();
    if (run.closed) return run.done.catch(() => {});
    const next = run.next ??= {times: new Set(), ended: Promise.withResolvers()};
    for (const message of input) next.times.add(timeOf(message)!);
    return next.ended.promise;
  }

  /** The run after `run`: its input as the queues hold it now (steers first, then the queue's order, edits kept); what was
   * removed or sent meanwhile is not sent. Reported as a run the session began itself (`onRunBegun`). One that cannot
   * start is shown as the chat's error, and its input stays queued. */
  #startNext(run: Run) {
    const next = run.next;
    if (!next) return;
    run.next = undefined;
    const input = [...this.#steering, ...this.#queued].filter(message => next.times.has(timeOf(message)!));
    if (!input.length) return next.ended.resolve();
    try {
      const done = this.#start(input);
      this.#options.onRunBegun?.(done);
      done.then(next.ended.resolve, next.ended.reject);
    } catch (error) {
      this.#emit({type: 'agent_error', errorMessage: (error as Error).message});
      next.ended.reject(error);
    }
  }

  /** A run the session begins for input it was given to deliver (a steer or a queued message that found nothing running,
   * an interrupting steer with nothing to interrupt), reported to whoever tracks runs (`onRunBegun`); one after a run that
   * is ending is reported when it begins (`#startNext`). */
  #begin(input: AgentMessage[]) {
    const ending = !!this.#run, done = this.prompt(input);
    // A run that could not start after the ending one has been shown as the chat's error already (`#startNext`).
    if (ending) done.catch(() => {});
    else this.#options.onRunBegun?.(done);
  }

  /** Starts a run from the chat as it stands (section 10.4). */
  continue(): Promise<void> {
    if (this.#run) throw Error('The chat is already running.');
    const waiting = [...this.#steering, ...this.#queued];
    if (waiting.length) {
      this.#steering = [];
      this.#queued = [];
      this.#persistQueues();
      return this.#start(waiting);
    }
    // Capture a cross-model handoff marker before dropping a failed reply so switching off an unavailable/errored model
    // and hitting Retry still records the exact transition.
    this.#pendingHandoff = pendingHandoffRow(this.messages as unknown as Row[], {provider: this.model.provider, modelId: this.model.id, api: this.model.api});
    // A reply that failed or was cut off is tried again from the context, without the failed replies at its end.
    while (isAssistant(this.messages.at(-1)) && ['aborted', 'error', 'length'].includes((this.messages.at(-1) as AssistantMessage).stopReason)) this.messages.pop();
    if (isAssistant(this.messages.at(-1)) || !this.messages.length) {
      this.#pendingHandoff = undefined;
      this.#setStatus('idle');
      return Promise.resolve();
    }
    return this.#start(undefined);
  }

  /** Send now claims the current queued row, including edits and attachments, exactly once.
   * A stale page can neither recreate a delivered message nor send an old version of it. */
  async steerQueued(timestamp: number) {
    const at = this.#queued.findIndex(row => role(row) === 'user' && timeOf(row) === timestamp);
    if (at < 0) return;
    const message = this.#queued[at] as UserMessage;
    if (!this.#run) return this.#begin([message]);
    if (this.status === 'suspended') return;
    if (!this.acceptsSteering) {
      this.#waitInQueue(this.#run, [message]).catch(() => {});
      return;
    }
    // Claim before steer yields. Keep the stored queue intact until steer persists its replacement.
    this.#queued.splice(at, 1);
    try {
      await this.steer(message);
    } catch (error) {
      this.#queued.splice(at, 0, message);
      this.#persistQueues();
      throw error;
    }
  }

  /** A message for the run in progress, delivered after the current tool calls. When nothing is running it is a prompt,
   * and a run paused on the person's card takes it when the card is answered, as a queued message (9.2).
   * Several rows that belong together (a channel message's framing, then its text) are given in order and delivered together. */
  async steer(message: UserMessage | UserMessage[]): Promise<'steered' | 'queued' | 'started_prompt'> {
    const rows = Array.isArray(message) ? message : [message];
    if (!this.acceptsSteering) return this.followUp(message);
    for (const row of rows) this.#options.onSteer?.(row);
    // Input is prepared first (9.3); by then the events the model has already sent are handled, so the record names the
    // reply that is actually streaming and is sent in the middle of it (15).
    await new Promise(resolve => setImmediate(resolve));
    if (!this.acceptsSteering) return this.followUp(message);
    const run = this.#run!, steered: AgentMessage[] = [];
    for (const row of rows) steered.push(await this.#steeringRow(row, run));
    const late = this.#settleLateSteer(run, steered);
    if (late) return late;
    this.#steering.push(...steered);
    this.#persistQueues();
    // Publish input first: a wait can settle synchronously when signalled.
    if (rows.some(row => role(row) === 'user')) {
      this.#wakeWaits.abort(STEERED_WAIT);
      this.#wakeWaits = new AbortController();
      run.retryWait?.abort(STEERED_WAIT);
    }
    // A CLI runs the whole turn behind one reply: it is told of the steer and takes it its own way (B4); ending the reply
    // would end the turn.
    if (this.#options.cli) {
      this.#steerWatcher?.();
      return 'steered';
    }
    // The reply streaming now ends here, with what had arrived; the loop then takes the steer (9.1).
    run.preemptible.preempt();
    return 'steered';
  }

  /** The original run can settle while its steering row is being written. Keep a Stop final
   * and never preempt a newer run. After a clean end use the usual queued start (including
   * its durable input and failure handling), even if the run's finalizer has already fired. */
  #settleLateSteer(run: Run, input: AgentMessage[]): 'started_prompt' | 'queued' | undefined {
    if (this.#run === run && !run.stop && this.status !== 'idle') return;
    this.#steering.push(...input);
    if (run.stop || run.closed || this.#disposed || this.status !== 'idle') {
      this.#persistQueues();
      return 'queued';
    }
    this.#waitInQueue(this.#run ?? run, input).catch(() => {});
    if (!this.#run) this.#startNext(run);
    return 'started_prompt';
  }

  /** 9.1's steering row (id, the text, and the reply it interrupts: the one streaming, else the last); answers the message
   * marked as a steer. */
  async #steeringRow(message: UserMessage, run: Run): Promise<AgentMessage> {
    const id = (message as {metadata?: {steeringMessageId?: string}}).metadata?.steeringMessageId ?? (this.#options.uuid ?? randomUUID)();
    const interrupted = run.streaming ?? this.messages.findLast(isAssistant);
    const record: RecordRow = {role: 'steering', id, content: message.content, attachments: attachmentsOf(message as unknown as Row), timestamp: Date.now(),
      // Background processes and workflows can steer a running chat too.
      ...(message.role !== 'user' ? {sourceRole: message.role} : {}),
      ...(interrupted ? {after: {timestamp: interrupted.timestamp, contentIndex: interrupted.content.length}} : {})};
    await this.#options.store.appendMessage(record);
    this.#emit({type: 'message_end', message: record});
    return {...message, metadata: {...(message as {metadata?: object}).metadata, steer: true, steeringMessageId: id}} as AgentMessage;
  }

  /** 9.1, a steer that interrupts: recorded as a steer, with `metadata.interruptSteer`; the current model call and tool
   * calls are aborted as the person's Stop aborts them (the reply that was streaming is neither written nor kept), and once
   * the loop is idle the message runs as its own turn, which the conversion turns into "this replaces the interrupted
   * request". When nothing is streaming it is a prompt. Given several rows (a channel message's framing, then its text), the
   * last is the message and the ones before it begin its turn with it. */
  async interruptSteer(message: UserMessage | UserMessage[]): Promise<'interrupted' | 'started_prompt'> {
    const rows = Array.isArray(message) ? message : [message], last = rows.at(-1)!;
    const marked = {...last, metadata: {...(last as {metadata?: object}).metadata, interruptSteer: true}} as UserMessage;
    // The rows that lead the message in its turn.
    const lead = rows.slice(0, -1);
    // A run paused on a card is interrupted as a streaming one is: its card is dismissed with it.
    const isInterruptible = () => this.acceptsSteering || (!!this.#run && this.status === 'suspended');
    if (!isInterruptible()) {
      this.#begin([...lead, marked]);
      return 'started_prompt';
    }
    this.#options.onSteer?.(marked);
    await new Promise(resolve => setImmediate(resolve));
    if (!isInterruptible()) {
      this.#begin([...lead, marked]);
      return 'started_prompt';
    }
    // Recorded as a steer, and not delivered into the run being stopped: it waits in the steering queue, as any steer does
    // (shown once, by its steering row), so another Stop or a restart keeps it, and begins the run after it, first.
    const run = this.#run!, steered = await this.#steeringRow(marked, run);
    const late = this.#settleLateSteer(run, [...lead, steered]);
    if (late) return late === 'queued' ? 'interrupted' : late;
    void this.#options.onInterrupt?.();
    this.#stop('interrupt');
    this.#steering.push(...lead, steered);
    this.#waitInQueue(run, [...lead, steered]).catch(() => {});
    await run.done.catch(() => {});
    return 'interrupted';
  }

  /** A message for when the run would otherwise end. When nothing is running it is a prompt. Several rows that belong
   * together are queued, or begin the turn, in order. */
  followUp(message: UserMessage | UserMessage[]): 'queued' | 'started_prompt' {
    if (!this.acceptsSteering && this.status !== 'suspended') {
      this.#begin(Array.isArray(message) ? message : [message]);
      return 'started_prompt';
    }
    this.#queued.push(...(Array.isArray(message) ? message : [message]));
    this.#persistQueues();
    return 'queued';
  }

  discardRoutineNotifications(routineId: string) {
    const kept = (queue: AgentMessage[]) => queue.filter(message => {
      const entry = message as {role?: string; kind?: string; metadata?: {routineId?: string}};
      return entry.role !== 'system-message' || entry.kind !== 'routine_notification' || entry.metadata?.routineId !== routineId;
    });
    const [queued, steering] = [kept(this.#queued), kept(this.#steering)];
    if (queued.length === this.#queued.length && steering.length === this.#steering.length) return;
    [this.#queued, this.#steering] = [queued, steering];
    this.#persistQueues();
  }

  /** The user's Stop: the run ends as `interrupted`, without waiting for the loop to wind down. */
  interrupt(): void {
    void this.#options.onInterrupt?.();
    // A Stop while the run is ending: nothing begins after it, and what waited for that stays queued.
    this.#run?.next?.times.clear();
    this.#stop('interrupt');
  }

  /** A turn Aux's quit cut off, closed in the transcript: a record of why (never sent to the model), then its `finished`
   * row. The projection reads its abort reason, `shutdown`, from the record (data/turns.ts). */
  async #closeQuit(turnId: string) {
    const model = this.model, record = {role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id, usage: zeroUsage(),
      stopReason: 'aborted', errorMessage: QUIT, abortKind: 'shutdown', timestamp: Date.now()} as unknown as AssistantMessage;
    await this.#options.store.appendMessage({...record, completedAt: Date.now()} as AgentMessage);
    this.messages.push(record);
    this.#emit({type: 'message_end', message: record});
    await this.#lifecycle('finished', turnId);
  }

  closeQuitTurn(turnId: string): Promise<void> {
    return this.#closeQuit(turnId);
  }

  /** The system's stop (archive, delete, shutdown): the run ends as `aborted`; resolves when the loop has. A `shutdown`
   * (Aux quitting) also closes the turn in the transcript with a record of why it stopped, since the chat stays. */
  async abort(cause: 'system' | 'shutdown' = 'system'): Promise<void> {
    const run = this.#run;
    if (run) {
      run.closed = true;
      if (cause === 'shutdown' && !run.stop) run.quit = true;
      run.next?.times.clear();
    }
    this.#stop('abort');
    await run?.done;
  }

  /** A tool (or the gate) pauses the run for the user: an approval, a question, a confirmation. Resolves with the answer.
   * The chat shows one card at a time: one asked while another waits goes up once that one is answered, in the order asked. */
  suspend(kind: SuspensionKind, toolCallId: string, request: unknown, {beforeExecution = false, signal}: {beforeExecution?: boolean; signal?: AbortSignal} = {}): Promise<unknown> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const stored = this.#preAnswered;
    if (stored?.toolCallId === toolCallId) {
      this.#preAnswered = undefined;
      return stored.error !== undefined ? Promise.reject(new Error(stored.error)) : Promise.resolve(stored.response);
    }
    if (!this.#run || this.#run.controller.signal.aborted || this.#disposed) return Promise.reject(new Error('The chat is not running.'));
    if (this.suspension && !this.suspension.resolvedAt) {
      if (!this.#waiting) return Promise.reject(new Error('The chat is already waiting for another answer.'));
      const answered = this.#answered;
      return new Promise<unknown>((resolve, reject) => {
        const cancel = () => reject(signal!.reason);
        signal?.addEventListener('abort', cancel, {once: true});
        void answered.then(() => {
          signal?.removeEventListener('abort', cancel);
          if (!signal?.aborted) this.suspend(kind, toolCallId, request, {beforeExecution, ...(signal && {signal})}).then(resolve, reject);
        });
      });
    }
    this.suspension = {id: (this.#options.uuid ?? randomUUID)(), kind, toolCallId, request, createdAt: new Date(Date.now()).toISOString(), ...(beforeExecution ? {beforeExecution} : {})};
    this.#options.store.setSuspension(this.suspension);
    this.#setStatus('suspended');
    const pending = new Promise<unknown>((resolve, reject) => { this.#waiting = {resolve, reject}; });
    this.#answered = pending.then(() => undefined, () => undefined);
    if (!signal) return pending;
    const id = this.suspension.id;
    const cancel = () => {
      if (this.suspension?.id === id && !this.suspension.resolvedAt && this.#waiting)
        this.rejectSuspension(toolCallId, signal.reason instanceof Error ? signal.reason.message : 'The pending tool was cancelled.', id);
    };
    signal.addEventListener('abort', cancel, {once: true});
    if (signal.aborted) cancel();
    return pending.finally(() => signal.removeEventListener('abort', cancel));
  }

  /** The user's answer. The chat must be waiting for this tool call; with no live run it is kept for `reenter` (9.5). */
  resolveSuspension(toolCallId: string, response: unknown, suspensionId?: string): void {
    const waiting = this.#answerable(toolCallId, suspensionId);
    // A secret question's or secret-request's answer goes to the asker only: the record kept and shown has it masked
    // (`keptAnswer`), and the value stays in the daemon's private answer state for a re-entry (`secretAnswers`).
    const isSecretRequest = this.suspension!.kind === 'secret-request';
    const given = isSecretRequest ? response : answeredOnce(this.suspension!.request, response);
    const kept = isSecretRequest
      ? ((given as {mode?: string} | null)?.mode === 'cancel'
        ? {mode: 'cancel', cancelled: true}
        : {mode: (given as {mode?: string} | null)?.mode ?? 'value', provided: true, masked: '(given privately)'})
      : keptAnswer(this.suspension!.request, given);
    if (kept !== given && !(isSecretRequest && (given as {mode?: string} | null)?.mode === 'cancel')) {
      secretAnswers.keep(this.suspension!.id, given);
    }
    this.suspension = {...this.suspension!, response: kept, resolvedAt: new Date(Date.now()).toISOString()};
    this.#options.store.setSuspension(this.suspension);
    if (!waiting) return;
    this.#setStatus('running');
    waiting.resolve(given);
  }

  rejectSuspension(toolCallId: string, error: string, suspensionId?: string): void {
    const waiting = this.#answerable(toolCallId, suspensionId);
    this.suspension = {...this.suspension!, error, resolvedAt: new Date(Date.now()).toISOString()};
    this.#options.store.setSuspension(this.suspension);
    if (!waiting) return;
    if (!this.#run?.stop) this.#setStatus('running');
    waiting.reject(new Error(error));
  }

  /** An answered suspension whose run is gone (a restart): `reenter` continues it. */
  get reentryDue(): boolean {
    return !this.#run && !!this.suspension?.resolvedAt;
  }

  /** 9.5 re-entry: the suspended call is run again with its stored answer (an approval asked before it ran decides whether
   * it runs; one asked mid-call is not run again), the message's other unrun calls are skipped, the record is cleared and a
   * run continues from those results, in the open turn `turnId` when given. */
  async reenter(turnId?: string): Promise<void> {
    const record = this.suspension;
    if (this.#run || !record?.resolvedAt) return;
    this.suspension = null;
    this.#options.store.setSuspension(null);
    const holder = this.messages.findLast(message => isAssistant(message) && toolCallsOf(message).some(call => call.id === record.toolCallId)) as AssistantMessage | undefined;
    if (!holder) return this.#setStatus('idle');
    if ((record.request as {recovery?: boolean} | null)?.recovery) {
      const call = toolCallsOf(holder).find(candidate => candidate.id === record.toolCallId)!;
      const answer = record.response as {verdict?: string; instruction?: string} | undefined;
      const retry = !record.error && answer?.verdict === 'confirm';
      const given = retry ? await this.#options.permit?.({toolCallId: call.id, tool: call.name, args: call.arguments}) ?? 'allow' : 'allow';
      const verdict = typeof given === 'string' ? given : given.verdict;
      // The recovery card is a one-time choice to retry. A current policy denial still wins.
      const result = retry && verdict !== 'deny' ? await this.#rerun(holder, call, record) : toolResult(call,
        retry ? denialReason(call.name) :
        `${RECOVERY_SKIPPED}${answer?.instruction ? ` User instruction: ${answer.instruction}` : ''}`, true);
      await this.#options.store.appendMessage(result);
      this.messages.push(result);
      return this.resumeAfterCrash(turnId);
    }
    for (const call of toolCallsOf(holder)) {
      if (this.messages.some(message => (message as ToolResultMessage).toolCallId === call.id)) continue;
      const result = call.id === record.toolCallId ? await this.#rerun(holder, call, record) : toolResult(call, SKIPPED_SUSPENDED, true);
      await this.#options.store.appendMessage(result);
      this.messages.push(result);
    }
    this.#resumeTurn = turnId;
    return this.#start(undefined);
  }

  async #rerun(holder: AssistantMessage, call: ReturnType<typeof toolCallsOf>[number], record: Suspension): Promise<ToolResultMessage> {
    const tool = this.#options.tools.find(candidate => candidate.name === call.name);
    if (!tool) return toolResult(call, RESTARTED, true);
    try {
      if (record.kind === 'approval' && record.beforeExecution) {
        if (record.error !== undefined) return toolResult(call, record.error, true);
        const given = record.response as Record<string, unknown> | undefined, answer = normaliseApprovalAnswer({...given, verdict: given?.verdict ?? given?.choice});
        const outcome = preExecutionAnswer(answer, denialReason(call.name, answer));
        if (outcome && 'block' in outcome) return toolResult(call, outcome.reason, true);
        const scope = (record.request as {scope?: {type?: string}} | null)?.scope;
        if (scope?.type === 'file') {
          const live = await this.#options.permit?.({toolCallId: call.id, tool: call.name, args: call.arguments});
          if ((typeof live === 'string' ? live : live?.verdict) === 'deny') return toolResult(call, denialReason(call.name), true);
        }
        this.#options.approveFileOnce?.(call.id, scope);
        if (outcome?.decision === 'always-for-this-chat' || answer.always || answer.grant === 'command') this.#options.remember?.({tool: call.name, args: call.arguments, scope: (record.request as {scope?: unknown} | null)?.scope, ...answer.grant ? {grant: answer.grant} : {}});
      // A card dismissed with what ended its call (a workflow left by a restart, 12.7) says that instead.
      } else if (record.kind === 'approval' && call.name !== 'subagent') return toolResult(call, record.error ?? STOPPED_WAITING, true);
      else this.#preAnswered = {toolCallId: call.id, response: secretAnswers.given(record.id, record.response), error: record.error};
      const ran = await tool.execute(call.id, call.arguments as never), fitted = this.#options.fitResult?.(holder, call.name, call.id, ran as never) ?? ran;
      return {role: 'toolResult', toolCallId: call.id, toolName: call.name, content: fitted.content, details: fitted.details, isError: (ran as {isError?: boolean}).isError === true, timestamp: Date.now()} as ToolResultMessage;
    } catch (error) {
      return toolResult(call, (error as Error).message, true);
    } finally {
      this.#preAnswered = undefined;
      secretAnswers.forget(record.id);
    }
  }

  dropPending(message: AgentMessage): void {
    const at = this.#pending.indexOf(message);
    if (at >= 0) this.#pending.splice(at, 1);
  }

  #retryPolicy() {
    const raw = typeof this.#options.retry === 'function' ? this.#options.retry() : this.#options.retry;
    const baseDelayMs = Math.max(0, Math.trunc(raw?.baseDelayMs ?? DEFAULT_RETRY.baseDelayMs));
    const maxDelayMs = Math.max(baseDelayMs, Math.trunc(raw?.maxDelayMs ?? DEFAULT_RETRY.maxDelayMs));
    return {enabled: raw?.enabled !== false, maxRetries: Math.max(0, Math.trunc(raw?.maxRetries ?? DEFAULT_RETRY.maxRetries)), baseDelayMs, maxDelayMs};
  }

  async dispose(reason: 'closed' | 'idle' = 'closed'): Promise<void> {
    this.#liveStart?.cancel.abort();
    cancelPostTurnReview(this.#sessionId);
    this.#warmer?.cancel();
    this.#clearPreExpiryTimer();
    this.#lastShape = undefined;
    this.#held?.controller.abort();
    this.#held = undefined;
    try {
      await this.abort();
    } finally {
      this.#disposed = true;
      this.#listeners.clear();
      await this.#options.onDispose?.(reason);
    }
  }

  #answerable(toolCallId: string, suspensionId?: string) {
    const record = this.suspension;
    const activeId = record?.id ?? (record as {suspensionId?: string} | null)?.suspensionId;
    // A record with no live run (a restart) is answerable too: the answer is kept for re-entry.
    if (!record || record.resolvedAt || record.toolCallId !== toolCallId || (suspensionId !== undefined && activeId !== suspensionId) || (!this.#waiting && this.#run)) throw Object.assign(new Error('No pending request matches this answer.'), {code: 'NOT_FOUND'});
    const waiting = this.#waiting;
    this.#waiting = undefined;
    return waiting;
  }

  #emit(event: SessionEvent) {
    for (const listener of [...this.#listeners]) listener(event);
  }

  #setStatus(status: ChatStatus) {
    if (this.#disposed || this.status === status) return;
    this.status = status;
    this.#options.store.setStatus(status);
    this.#run?.overrides?.onStatus?.(status);
  }

  get #writingSummary(): boolean {
    return !!this.#held && !this.#held.written && !this.#held.failed;
  }

  #saveSummaries() {
    const held = this.#held, written = held?.written;
    this.#options.store.setSummaries?.({firstAt: timeOf(firstOf(this.messages)),
      ...written ? {held: {text: written.text, ...written.usage ? {usage: written.usage} : {}, anchorAt: timeOf(held.anchor)!, tailLimit: held.tailLimit}} : {},
      ...this.#spent ? {spent: this.#spent} : {}});
  }

  #persistQueues() {
    this.#options.store.setQueues({queuedMessages: [...this.#queued], steeringMessages: [...this.#steering]});
  }

  #stop(kind: 'interrupt' | 'abort') {
    const run = this.#run;
    if (!run || run.stop) return;
    run.stop = kind;
    if (this.suspension && !this.suspension.resolvedAt && this.#waiting) this.rejectSuspension(this.suspension.toolCallId, kind === 'interrupt' ? INTERRUPTED : ABORTED);
    this.#setStatus(kind === 'interrupt' ? 'interrupted' : 'aborted');
    run.retryWait?.abort();
    run.controller.abort();
  }

  /** A turn-lifecycle row (15, 16): `finished` is written and not sent; a retry's `started` is sent and not written again;
   * a queued message's turn is written and not sent, since the view sees it begin from `turn_start`. */
  async #lifecycle(event: 'started' | 'final-started' | 'resumed' | 'finished', turnId: string, {write = true, send = event !== 'finished'}: {write?: boolean; send?: boolean} = {}) {
    const row: RecordRow = {role: 'turn-lifecycle', event, turnId, timestamp: Date.now()};
    if (write) await this.#options.store.appendMessage(row);
    if (send && this.#run?.stop !== 'interrupt') this.#emit({type: 'message_end', message: row});
  }

  async #title(message: UserMessage, signal: AbortSignal, local = false) {
    const title = this.#options.title;
    if (!title) return;
    const current = title.current();
    const cliTask = title.temporaryCli && current === 'Aux CLI';
    if (!cliTask && !DEFAULT_TITLES.has(current)) return;
    const words = typeof message.content === 'string' ? message.content : message.content.filter(part => part.type === 'text').map(part => part.text).join(' ');
    const fallback = fallbackTitle(words);
    // Give isolated CLI jobs distinct names in every feed, without a second provider call.
    if (cliTask) {
      if (words.trim()) title.set(`CLI · ${fallback}`);
      return;
    }
    title.set(fallback);
    if (local || !words.trim()) return;
    const watch = title.watch?.();
    try {
      // The display limit applies to the result. The task can be on a later line or after a long introduction.
      const reply = await title.generate?.(words.trim(), signal);
      // A write of the fallback itself can still be an intentional manual title.
      if (signal.aborted || !reply || (reply.stopReason && reply.stopReason !== 'stop') || watch?.unchanged() === false) return;
      const cleaned = cleanTitle(reply.text);
      if (cleaned && title.current() === fallback) title.set(cleaned);
    } finally {
      watch?.close();
    }
  }

  /** The messages as a request sends them: the goal's reminder (9.6) right after the latest compaction, where every
   * request puts it, so new turns and tool calls extend the cached prefix. */
  #reminded(messages: readonly AgentMessage[], reminder = this.#options.reminder?.(messages)): AgentMessage[] {
    if (!reminder) return [...messages];
    const at = Math.max(role(messages[0]) === 'system' ? 1 : 0, messages.findLastIndex(message => role(message) === 'compaction') + 1);
    return [...messages.slice(0, at), reminder, ...messages.slice(at)];
  }

  /** The context as its next request sends it (11.2), estimated from that request: converted as the run converts it,
   * with what a side chat or a fork inherited (`snapshot`, the chat's own unless given), the goal's reminder and the
   * declared tools. `fixed` is the system message with those declarations. */
  async #measure(messages: readonly AgentMessage[] = this.messages, snapshot?: readonly AgentMessage[]): Promise<{size: number; fixed: number}> {
    const sent = await (this.#run?.shape ?? this.#shape()).llm(this.#reminded(messages), snapshot);
    const measured = {size: requestTokens(messages, sent), fixed: sentTokens(sent.slice(0, 1))};
    if (messages === this.messages) this.#measured = {length: messages.length, last: messages.at(-1), size: measured.size};
    return measured;
  }

  /** The context meter's estimate (11.5): the last measure while the context is as it was then; else (a chat on a local
   * agent CLI, which never measures) the stored rows with the runtime prompt and every tool's declaration. */
  estimatedContext(): number {
    const measured = this.#measured;
    if (measured && measured.length === this.messages.length && measured.last === this.messages.at(-1)) return measured.size;
    const stored = role(this.messages[0]) === 'system' ? tokensOf(this.messages.slice(0, 1)) : 0;
    const tools = this.tools.reduce((total, tool) => total + Math.ceil((tool.name.length + tool.description.length + JSON.stringify(tool.parameters).length) / 4), 0);
    return tokensOf(this.messages) + Math.max(0, Math.ceil(this.#options.systemPrompt().length / 4) - stored) + tools;
  }

  /** Compacts the context now, for `reason`. True when it did. Emits the start and end events either way. */
  async #compact(reason: CompactionReason, signal: AbortSignal, instructions?: string): Promise<boolean> {
    const {summarize, store} = this.#options, configured = {...DEFAULT_COMPACTION, ...this.#options.compaction};
    const isCrossModelOverflow = reason === 'overflow' && this.messages.some(message => isAssistant(message) && ((message as AssistantMessage).provider !== this.model.provider || (message as AssistantMessage).model !== this.model.id));
    if ((!summarize && !isCrossModelOverflow) || !configured.enabled) return false;
    const settings = {...configured, ...compactionBudget(configured, this.model)}, room = outputRoom(this.model.contextWindow);
    const {size: before, fixed: fixedTokens} = await this.#measure();
    settings.reserveTokens = Math.max(1, Math.min(settings.reserveTokens, Math.floor((this.model.contextWindow - fixedTokens - room) / 2)));
    const window = this.#options.model.contextWindow, threshold = settings.threshold ?? compactionThreshold(window);
    const held = this.#held;
    this.#held = undefined;
    if (held) this.#saveSummaries();
    this.#emit({type: 'auto_compaction_start', reason});
    const end = (fields: Record<string, unknown>) => this.#emit({type: 'auto_compaction_end', aborted: signal.aborted, willRetry: false, ...fields});
    // The failure memo (11.4): out of credits or rate limited, and nothing new since, is not tried again.
    if (this.#memo && this.#memo.last === this.messages.at(-1)) {
      held?.controller.abort();
      end({errorMessage: this.#memo.text});
      return false;
    }
    // A preparation is usable when the context it leaves (a summary of up to `reserveTokens`, the tail) fits.
    const fits = (preparation: Preparation) => {
      const after = settings.reserveTokens + tokensOf(preparation.kept) + fixedTokens;
      return window - after >= room && (reason === 'manual' || after < threshold);
    };
    // A summary held from the background covers everything before its reply, which is kept with all that followed (11.4a).
    const anchor = held && held.first === this.messages.find(message => role(message) !== 'system') && !instructions ? this.messages.indexOf(held.anchor) : -1;
    const start = role(this.messages[0]) === 'system' ? 1 : 0, kept = anchor > start ? this.messages.slice(anchor) : undefined;
    const pinnedForSwapped = kept && this.#pinnedKeys.size ? extractPinnedFromSlice(this.messages.slice(start, anchor), this.#pinnedKeys) : [];
    const swappedKept = kept ? (pinnedForSwapped.length ? [...pinnedForSwapped, ...kept] : kept) : undefined;
    const swapped: Preparation | undefined = swappedKept && tokensOf(swappedKept) <= held!.tailLimit ? {strength: 'normal', toSummarise: this.messages.slice(start, anchor), kept: swappedKept, firstKeptIndex: anchor} : undefined;
    // What a side chat or a fork inherited is summarised with its own older messages, as a prefix the summary covers.
    const folded = this.#snapshot.length > 0;
    // Waited for when it is still being written; a background summary that failed is written again, as any other.
    let summary = swapped && fits(swapped) ? await this.#heldSummary(held!, signal) : undefined;
    held?.controller.abort();
    const chosen = summary ? swapped : preparations(this.messages, settings, this.#pinnedKeys.size ? this.#pinnedKeys : undefined).find(fits);
    if (!chosen || signal.aborted) {
      end({errorMessage: signal.aborted ? ABORTED : reason === 'manual' ? 'Nothing to compact (session too small)' : NOT_REDUCED});
      return false;
    }
    if (!summary) {
      if (summarize) {
        try {
          summary = await this.#summarise(folded ? {...chosen, toSummarise: [...this.#snapshot, ...chosen.toSummarise]} : chosen, {reason, signal, maxTokens: settings.reserveTokens, background: false, ...instructions ? {instructions} : {},
            request: await this.#summaryRequest(this.messages, chosen.firstKeptIndex, before)});
          this.#spent = addUsage(this.#spent, summary.usage);
          this.#saveSummaries();
        } catch (error) {
          if (isCrossModelOverflow && !signal.aborted) {
            summary = {text: buildDeterministicHandoffSummary((folded ? [...this.#snapshot, ...chosen.toSummarise] : chosen.toSummarise) as unknown as Row[], this.model.contextWindow)};
          } else {
            const message = (error as Error).message, memo = /credit|quota|insufficient|payment|\b402\b/i.test(message) ? COMPACTION_NO_CREDITS : /rate[ _-]?limit|too many requests|\b429\b/i.test(message) ? COMPACTION_RATE_LIMITED : undefined;
            if (memo) this.#memo = {last: this.messages.at(-1), text: memo};
            end({errorMessage: memo ?? message});
            return false;
          }
        }
      } else if (isCrossModelOverflow && !signal.aborted) {
        summary = {text: buildDeterministicHandoffSummary((folded ? [...this.#snapshot, ...chosen.toSummarise] : chosen.toSummarise) as unknown as Row[], this.model.contextWindow)};
      } else {
        end({errorMessage: NOT_REDUCED});
        return false;
      }
    }
    // Preserve active `<subagents>` across compaction so the model never forgets running background children.
    const activeSubagents = this.#options.activeSubagents?.() ?? [];
    if (activeSubagents.length) {
      summary = {...summary, text: appendActiveSubagentsToSummary(summary.text, activeSubagents)};
    }
    // The kept tail is found again on load by its first message's time (data/chat-store.ts `chatContext`).
    const firstKept = chosen.kept[0] as {timestamp?: number} | undefined;
    const row = {role: 'compaction', summary: summary.text, firstKeptIndex: chosen.firstKeptIndex, ...typeof firstKept?.timestamp === 'number' ? {firstKeptMessageTimestamp: firstKept.timestamp} : {},
      tokensBefore: before, timestamp: Date.now(), ...this.#spent ? {usage: this.#spent} : {},
      // The model the summary was written on, so the usage report attributes the row (the chat's own: 11.4).
      ...summary.model ?? stampOf({api: this.model.api, provider: this.model.provider, model: this.model.id}),
      ...folded ? {details: {...filesOf([...this.#snapshot, ...chosen.toSummarise]), sidechatSummarizedParentPrefix: true}} : {}} as unknown as AgentMessage;
    const next = compacted(this.messages, row, chosen), after = (await this.#measure(next, folded ? [] : undefined)).size;
    if (window - after < room || (reason === 'manual' ? after >= before : after >= threshold)) {
      end({errorMessage: NOT_REDUCED});
      return false;
    }
    await store.appendMessage(row);
    this.messages.splice(0, this.messages.length, ...next);
    this.#measured = {length: next.length, last: next.at(-1), size: after};
    this.#spent = undefined;
    this.#saveSummaries();
    this.#memo = undefined;
    if (folded) this.#snapshot = [];
    store.setContextWindow?.({usedTokens: after, totalTokens: window, estimated: true});
    this.#emit({type: 'message_end', message: row as never});
    end({result: {summary: summary.text, tokensBefore: before, firstKeptIndex: chosen.firstKeptIndex}});
    // The compaction stands whatever the tools make of it. It adopted the prompt in effect (5.2a: an instructions update
    // it summarised is in that prompt now), which the run's next requests send.
    try { await this.#options.onCompacted?.(); } catch {}
    this.#run?.shape?.refresh();
    return true;
  }

  /** The user asked for a compaction (11.4, manual). */
  /** The user's compaction; `instructions` say what the summary must also keep (11.4, "Manual"). */
  async compact(instructions?: string): Promise<boolean> {
    if (this.#run) await this.abort();
    if ((this.messages.at(-1) as {role?: string} | undefined)?.role === 'compaction') throw new DaemonError('PRECONDITION_FAILED', 'Already compacted', {appCode: 'ALREADY_COMPACTED'});
    return this.#compact('manual', new AbortController().signal, instructions);
  }

  /** A chat left `running` when the daemon stopped: read-only calls may replay. Each uncertain action waits for a person
   * to check its outcome and decide whether to retry before the model receives any further context. */
  async resumeAfterCrash(turnId?: string, pendingInput?: AgentMessage[]): Promise<void> {
    // The turn is resumed, not restarted: the run carries on with the open turn's id. What waited in the queues (restored
    // at load, or queued while a recovery card was up) is delivered by that run.
    this.#resumeTurn = turnId;
    // Surface background subagents that were running when the daemon restarted so the parent doesn't wait forever.
    const lost = this.#options.lostSubagents?.() ?? [];
    if (lost.length) {
      const summary = lost.map(c => `- ${c.taskId}${c.description ? ` (${c.description})` : ''}: interrupted by daemon restart`).join('\n');
      const notice = {
        role: 'system-message',
        kind: 'lost_subagents',
        content: `The following background subagents were running when Aux restarted and may have been interrupted:\n${summary}\nCheck their status with \`subagent\` (action: "status") or re-spawn if needed.`,
        metadata: {lost},
        timestamp: Date.now(),
      } as unknown as AgentMessage;
      await this.#options.store.appendMessage(notice);
      this.messages.push(notice);
      this.#emit({type: 'message_end', message: notice as never});
    }
    const last = this.messages.findLast(isAssistant);
    // Crash recovery also replays idempotent `write_todos` without prompting unless the caller supplied a custom set.
    const safe = this.#options.replayableTools ?? new Set([...REPLAYABLE_TOOLS, 'write_todos']);
    const missing = last ? toolCallsOf(last).filter(call => !this.messages.some(message => (message as ToolResultMessage).toolCallId === call.id)) : [];
    if (missing.length) return this.#start(pendingInput?.length ? pendingInput : undefined, undefined, signal => this.#recoverCalls(missing, safe, signal));
    const run = pendingInput?.length ? this.#start(pendingInput) : this.continue();
    this.#resumeTurn = undefined;
    return run;
  }

  async #recoverCalls(missing: ReturnType<typeof toolCallsOf>, safe: ReadonlySet<string>, signal: AbortSignal): Promise<boolean> {
    for (const call of missing) {
      signal.throwIfAborted();
      const tool = this.#options.tools.find(candidate => candidate.name === call.name);
      let result: ToolResultMessage;
      if (tool && safe.has(call.name)) {
        try {
          const ran = await tool.execute(call.id, call.arguments as never, signal);
          result = {role: 'toolResult', toolCallId: call.id, toolName: call.name, content: ran.content, details: ran.details, isError: (ran as {isError?: boolean}).isError === true, timestamp: Date.now()} as ToolResultMessage;
        } catch (error) {
          result = {role: 'toolResult', toolCallId: call.id, toolName: call.name, content: [{type: 'text', text: (error as Error).message}], isError: true, timestamp: Date.now()} as ToolResultMessage;
        }
      } else {
        const probe = await probeInterruptedCall(call, this.#options.cwd);
        this.suspension = {id: (this.#options.uuid ?? randomUUID)(), kind: 'action-confirmation', toolCallId: call.id,
          request: {recovery: true, title: 'Check this action before continuing',
            ...(probe ? {probe} : {}),
            message: `Aux restarted while ${recoveryAction(call)} was in progress. It may have already run.${probe ? ` ${probe}` : ''} Check the result before choosing Retry action or Continue without retrying.`},
          createdAt: new Date().toISOString()};
        this.#options.store.setSuspension(this.suspension);
        this.#setStatus('suspended');
        return false;
      }
      signal.throwIfAborted();
      await this.#options.store.appendMessage(result);
      this.messages.push(result);
    }
    return true;
  }

  /** The images a request's rows refer to (attachments), when the model reads images. */
  async #readImages(rows: Row[]) {
    const {attachmentFolder, model} = this.#options;
    if (!attachmentFolder || !model.input?.includes('image')) return;
    const directive = this.#options.inherited?.directive as Row | undefined;
    return attachmentImages(directive && rows.includes(directive) ? rows.slice(rows.indexOf(directive) + 1) : rows, attachmentFolder, this.#options.prepareImage, attachmentImageBudget(model));
  }

  /** How a request is made from the context (6.1, 6.4): the tools declared, the system message and the conversion. A run
   * makes one and its requests use it, and so does its compaction's summary, which is then the same request as the run's
   * own with one more message, read from the provider's cache. */
  #shape(overrides?: RunOverrides, runtime?: {
    beforeToolCall?: AgentLoopConfig['beforeToolCall'];
    afterToolCall?: AgentLoopConfig['afterToolCall'];
    repairsByArgs?: WeakMap<object, readonly string[]>;
    repairsByKey?: Map<string, readonly string[]>;
    inFlightSpeculative?: Map<string, Promise<{content: unknown[]; details?: unknown; isError?: boolean}>>;
    speculativeControllers?: Map<string, AbortController>;
    onToolActive?: (delta: number) => void;
  }): RequestShape {
    const options = this.#options, rawTools = overrides?.tools ? toolsForModel(overrides.tools, options.model) : options.tools;
    const repairsByArgs = runtime?.repairsByArgs ?? new WeakMap<object, readonly string[]>();
    const repairsByKey = runtime?.repairsByKey ?? new Map<string, readonly string[]>();

    const wrapTool = (tool: AgentTool<any>): WrappedAgentTool => {
      // Cache prepared/repaired arguments by raw args object identity so speculative execution and pi-agent-core
      // never invoke `tool.prepareArguments()` or `repairToolInput()` twice for the same tool call.
      const preparedCache = new WeakMap<object, unknown>();
      const executeDirect = async (toolCallId: string, args: unknown, signal: AbortSignal | undefined, onUpdate?: Parameters<AgentTool<any>['execute']>[3]) => {
        const runExec = async () => {
          runtime?.onToolActive?.(1);
          try {
            const wake = this.#steering.some(row => role(row) === 'user') ? AbortSignal.abort(STEERED_WAIT) : this.#wakeWaits.signal;
            return await withSteering(tool, args, signal, wake, current => tool.execute(toolCallId, args as never, current, onUpdate));
          } finally {
            runtime?.onToolActive?.(-1);
          }
        };
        if (HEAVY_TOOLS.has(tool.name)) {
          return this.#heavySlot(signal, runExec);
        }
        return runExec();
      };
      return {
        ...tool,
        [SPECULATIVE_EXEC]: (toolCallId: string, args: unknown, signal: AbortSignal) => executeDirect(toolCallId, args, signal),
        prepareArguments(rawArgs: unknown) {
          if (rawArgs && typeof rawArgs === 'object' && preparedCache.has(rawArgs)) {
            return preparedCache.get(rawArgs);
          }
          const prepared = tool.prepareArguments ? tool.prepareArguments(rawArgs as never) : rawArgs;
          const repaired = repairToolInput(tool.parameters, prepared);
          if (rawArgs && typeof rawArgs === 'object') {
            preparedCache.set(rawArgs, repaired.args);
          }
          if (repaired.repairs.length > 0 && repaired.args && typeof repaired.args === 'object') {
            repairsByArgs.set(repaired.args as object, repaired.repairs);
            try {
              repairsByKey.set(`${tool.name}\0${JSON.stringify(repaired.args)}`, repaired.repairs);
            } catch {}
          }
          return repaired.args;
        },
        async execute(toolCallId, args, signal, onUpdate) {
          const spec = runtime?.inFlightSpeculative?.get(toolCallId);
          if (spec) {
            runtime?.inFlightSpeculative?.delete(toolCallId);
            runtime?.speculativeControllers?.delete(toolCallId);
            try {
              return await spec as never;
            } catch (error) {
              if (error !== SPECULATIVE_SKIPPED) throw error;
              if (signal?.aborted) throw error;
            }
          }
          return executeDirect(toolCallId, args, signal, onUpdate);
        },
      };
    };

    const allTools = rawTools.map(wrapTool);
    const catalog = !options.cli && !overrides?.tools
      ? smallToolCatalog(allTools, options.model.contextWindow, {
        executeTool: async (target, subCallId, args, signal) => {
          if (runtime?.beforeToolCall) {
            const assistantPlaceholder = {role: 'assistant', content: [{type: 'toolCall', id: subCallId, name: target.name, arguments: args}]} as unknown as AssistantMessage;
            const decision = await runtime.beforeToolCall({assistantMessage: assistantPlaceholder, toolCall: {type: 'toolCall', id: subCallId, name: target.name, arguments: args} as never, args, context: {messages: this.messages, tools: allTools} as never}, signal);
            if (decision && typeof decision === 'object' && 'block' in decision && decision.block) {
              return {content: [{type: 'text', text: String((decision as {reason?: string}).reason ?? denialReason(target.name))}], details: {blocked: true}, isError: true};
            }
          }
          const result = await target.execute(subCallId, args as never, signal);
          const typedResult = result as {content: unknown[]; details?: unknown; isError?: boolean; terminate?: boolean; endTurn?: 'park' | 'stop'};
          const lifecycle = {
            ...(typedResult.terminate === true ? {terminate: true} : {}),
            ...(typedResult.endTurn === 'park' || typedResult.endTurn === 'stop' ? {endTurn: typedResult.endTurn} : {}),
          };
          if (runtime?.afterToolCall) {
            const assistantPlaceholder = {role: 'assistant', content: [{type: 'toolCall', id: subCallId, name: target.name, arguments: args}]} as unknown as AssistantMessage;
            const adjusted = await runtime.afterToolCall({assistantMessage: assistantPlaceholder, toolCall: {type: 'toolCall', id: subCallId, name: target.name, arguments: args} as never, args, result: result as never, isError: typedResult.isError === true, context: {messages: this.messages, tools: allTools} as never}, signal);
            if (adjusted) {
              return {
                content: adjusted.content ?? result.content,
                details: adjusted.details !== undefined ? adjusted.details : result.details,
                ...adjusted.isError !== undefined ? {isError: adjusted.isError} : {},
                ...lifecycle,
              };
            }
          }
          return {...result, ...lifecycle};
        },
      })
      : undefined;
    const tools = catalog?.tools() ?? allTools;
    const render = () => {
      const base = options.systemPrompt(overrides?.tools ? allTools.map(tool => tool.name) : undefined);
      const note = catalog?.promptNote();
      return note ? `${base}\n\n${note}` : base;
    };
    let prompt = render();
    // Old transcript declarations belong to the previous model and access mode. Define the
    // current executable set for each provider request, including an explicitly empty set.
    const declarations = tools.map(({name, description, parameters, constrainedSampling}) => ({name, description, parameters, ...constrainedSampling !== undefined ? {constrainedSampling} : {}}));
    // Read for each request: a run's section can depend on what its prelude found.
    const addition = () => overrides?.system ? `\n\n${overrides.system}` : '';
    const sameShallowArray = (a: unknown, b: unknown) =>
      a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => item === b[index]));
    const samePreparedRow = (a: unknown, b: unknown, index: number): boolean => {
      if (a === b) return true;
      if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
      const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
      if (index === 0 && left.role === 'system' && right.role === 'system') {
        return left.content === right.content && left.timestamp === right.timestamp
          && sameShallowArray(left.toolsAdded, right.toolsAdded)
          && sameShallowArray(left.toolsRemoved, right.toolsRemoved);
      }
      // `goals.reminder()` constructs a fresh system-message object with identical fields on each pass.
      if (left.role === 'system-message' && right.role === 'system-message' && left.kind === 'goal' && right.kind === 'goal') {
        const lm = left.metadata as Record<string, unknown> | undefined, rm = right.metadata as Record<string, unknown> | undefined;
        return left.content === right.content && left.timestamp === right.timestamp
          && lm?.goalId === rm?.goalId && lm?.event === rm?.event;
      }
      return false;
    };
    let lastConversion: {input: readonly AgentMessage[]; model: ChatSession['model']; thinkingSize: number; mediaLimit: unknown; excludedRevision: number; converted: Row[]} | undefined;
    const convertMessages = async (messages: AgentMessage[], recordLast: boolean): Promise<Message[]> => {
      if (options.convertToLlm) return await options.convertToLlm(messages);
      const thinkingSize = this.#thinkingHealer.size;
      const mediaLimit = routeMediaLimits.get(this.#routeKey());
      const excludedRevision = this.#excludedRevision;
      if (lastConversion && lastConversion.model === this.model && lastConversion.thinkingSize === thinkingSize
        && lastConversion.mediaLimit === mediaLimit && lastConversion.excludedRevision === excludedRevision && lastConversion.input.length === messages.length
        && messages.every((row, index) => samePreparedRow(row, lastConversion!.input[index], index))) {
        if (recordLast) this.#lastConvertedRows = lastConversion.converted;
        return lastConversion.converted.slice() as never;
      }
      const given = messages as unknown as Row[], images = await this.#readImages(given);
      const converted = convertRows(given, {
        model: this.model,
        ...(images ? {attachmentImages: images} : {}),
        attachmentFolder: options.attachmentFolder,
        skillFile: options.skillFile,
        ...(options.trustedWithRawToolOutput ? {trustedWithRawToolOutput: options.trustedWithRawToolOutput} : {}),
        ...(thinkingSize > 0 ? {suppressedThinkingHashes: this.#thinkingHealer.hashes} : {}),
        ...(mediaLimit ? {mediaLimit} : {}),
        ...(this.#excludedKeys.size ? {excludedKeys: this.#excludedKeys} : {}),
      });
      if (recordLast) {
        lastConversion = {input: messages.slice(), model: this.model, thinkingSize, mediaLimit, excludedRevision, converted};
        this.#lastConvertedRows = converted;
      }
      return converted.slice() as never;
    };
    const convertToLlm: AgentLoopConfig['convertToLlm'] = (messages: AgentMessage[]) => convertMessages(messages, true);
    const prepare = (messages: readonly AgentMessage[], snapshot: readonly AgentMessage[] = this.#snapshot): AgentMessage[] => {
      const system = messages.find(message => (message as {role?: string}).role === 'system') ?? {role: 'system', timestamp: 0};
      const prefix = options.inherited ? [...snapshot, options.inherited.directive] : [];
      return [{...system, content: prompt + addition(), toolsAdded: catalog?.declarations() ?? declarations, toolsRemoved: []} as unknown as AgentMessage, ...prefix,
        ...messages.filter(message => (message as {role?: string}).role !== 'system')];
    };
    return {tools, catalog, prompt: () => prompt, refresh: () => void (prompt = render()), addition, convertToLlm, prepare, llm: async (messages: readonly AgentMessage[], snapshot?: readonly AgentMessage[]) => await convertMessages(prepare(messages, snapshot), false)};
  }

  /** What a summary is written from (summary.ts): the conversation as the chat's requests send it, through the same model,
   * session id and reasoning. `keptFrom`: where the tail the compaction keeps begins. */
  async #summaryRequest(messages: readonly AgentMessage[], keptFrom: number, measured: number, purpose: 'compaction' | 'goal' = 'compaction'): Promise<SummaryRequest> {
    const shape = this.#run?.shape ?? this.#shape(), {model, reasoning, streamFn} = this.#options;
    const routeKey = this.#routeKey();
    const at = messages.findLastIndex(message => role(message) === 'compaction'), previous = at < 0 ? undefined : String((messages[at] as {summary?: unknown}).summary ?? '');
    const leadEnd = at < 0 ? Math.max(0, messages.findIndex(message => role(message) !== 'system')) : at + 1;
    // Compaction summaries should not burn full xhigh/high reasoning budgets; clamp above 'low' to 'low' while keeping
    // Goal checks on the chat's configured reasoning level.
    const summaryReasoning = purpose === 'compaction' && reasoning
      ? (reasoning === 'minimal' || reasoning === 'low' ? reasoning : 'low')
      : reasoning;
    const guardedStreamFn = preemptible(streamFn, {
      waitForProviderOnAbort: !!this.#options.cli,
      ...(this.#options.watchdog ? {watchdog: this.#options.watchdog} : {}),
    }).streamFn;
    const sendOnce = async (sent: Message[], maxTokens: number, signal: AbortSignal) => {
      const recovered = applyParamRecovery(routeKey, {
        ...(summaryReasoning ? {reasoning: summaryReasoning} : {}),
        ...(this.#options.cacheRetention ? {cacheRetention: this.#options.cacheRetention} : {}),
        maxTokens,
        signal,
      });
      const made = await guardedStreamFn(model, normalizeContext({messages: sent}), recovered.options as never);
      return (made as unknown as {result(): Promise<AssistantMessage>}).result();
    };
    const send = async (sent: Message[], maxTokens: number, signal: AbortSignal) => {
      let reply = await sendOnce(sent, maxTokens, signal);
      if (reply.stopReason === 'error' && !signal.aborted) {
        const rejected = detectRejectedParams(reply.errorMessage);
        if (rejected.length > 0 && recordRejectedParams(routeKey, rejected)) {
          reply = await sendOnce(sent, maxTokens, signal);
        }
      }
      return reply;
    };
    // A summary or goal check is the chat's next request. Compute the transient reminder once from the full conversation
    // and insert it in the same compaction-anchored position so the cached prefix stays byte-identical across slices.
    const reminder = this.#options.reminder?.(messages);
    const llm = async (input: readonly AgentMessage[]) => await shape.llm(this.#reminded(input, reminder));
    const [conversation, lead] = await Promise.all([
      llm(messages),
      leadEnd > 0 ? llm(messages.slice(0, leadEnd)) : Promise.resolve([] as Message[]),
    ]);
    const history = keptFrom < messages.length
      ? (keptFrom === leadEnd ? lead : keptFrom > 0 ? await llm(messages.slice(0, keptFrom)) : [])
      : undefined;
    return {conversation, ...history ? {history} : {}, lead, previous, measured, window: model.contextWindow, maxTokens: model.maxTokens,
      // A transient failure is tried once more (11.4 step 4).
      send: async (sent, maxTokens, signal) => {
        const retry = this.#retryPolicy();
        const reply = await send(sent, maxTokens, signal);
        if (reply.stopReason !== 'error' || !retry.enabled || !isRetryable(reply.errorMessage) || signal.aborted) return reply;
        await (this.#options.sleep ?? defaultSleep)(retryDelay(reply.errorMessage, retry, 1), signal);
        return send(sent, maxTokens, signal);
      }};
  }

  /** A held background summary once written, stopped with the run; undefined when it failed or was stopped. */
  async #heldSummary(held: Held, signal: AbortSignal): Promise<Summary | undefined> {
    const stop = () => held.controller.abort();
    signal.addEventListener('abort', stop, {once: true});
    try {
      return await held.summary;
    } catch {
      return undefined;
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }

  /** The summary function's answer, as text and the usage it took. */
  async #summarise(preparation: Preparation, options: Parameters<NonNullable<SessionOptions['summarize']>>[1]): Promise<Summary> {
    const written = await this.#options.summarize!(preparation, options);
    return typeof written === 'string' ? {text: written} : written;
  }

  /** 11.4a: once the context is within 60,000 tokens of the threshold (half the room left after the last compaction, when
   * that is less), a summary of everything before the latest reply is written in the background. That is the prefix the
   * provider has just read, so the summary is read from its cache; it is held, not used, until compaction is due, when it
   * takes the place of the summary that would be written then, and the messages since it are kept as they are. One is held
   * at a time; it starts only while the latest reply's cache is warm, and never on a reply from another model. It never
   * holds up a turn: a turn's own requests go on beside it, and what they add stays in the tail it keeps. */
  #precompute(size: number) {
    const options = this.#options, configured = {...DEFAULT_COMPACTION, ...options.compaction}, settings = {...configured, ...compactionBudget(configured, this.model)};
    if (!options.summarize || !configured.enabled || configured.background === false || options.cli) return;
    const threshold = configured.threshold ?? compactionThreshold(this.model.contextWindow);
    const measured = (message: AgentMessage) => isAssistant(message) && !['aborted', 'error'].includes(message.stopReason) && message.provider === this.model.provider && message.model === this.model.id && promptTokens(message) > 0;
    const anchorIndex = this.messages.findLastIndex(measured), anchor = this.messages[anchorIndex] as AssistantMessage | undefined, since = this.messages.findLastIndex(message => role(message) === 'compaction');
    if (!Number.isFinite(threshold) || !anchor || anchorIndex <= since + 1) return;
    const cycleStart = promptTokens(this.messages.slice(since + 1).find(measured) as AssistantMessage);
    if (size < threshold - Math.min(PRECOMPUTE_LEAD, (threshold - cycleStart) / 2)) return;
    const first = this.messages.find(message => role(message) !== 'system'), held = this.#held;
    if (held) {
      const index = held.first === first ? this.messages.indexOf(held.anchor) : -1;
      if (index >= 0 && !held.failed && tokensOf(this.messages.slice(index)) <= held.tailLimit) return;
      // Summarising up to the same reply again would be the same request.
      if (index >= 0 && (held.anchor === anchor || held.failures >= PRECOMPUTE_MAX_FAILURES)) return;
      held.controller.abort();
      this.#held = undefined;
      this.#saveSummaries();
    }
    if (Date.now() - anchor.timestamp > cacheLifetime(this.model, options.cacheRetention) - CACHE_MARGIN) return;
    const controller = new AbortController(), messages = this.messages.slice(0, anchorIndex);
    const next: Held = {first, anchor, tailLimit: Math.floor(threshold * PRECOMPUTED_TAIL_SHARE), failures: held && held.first === first ? held.failures : 0, failed: false, controller,
      summary: this.#summaryRequest(messages, messages.length, promptTokens(anchor)).then(request => this.#summarise({strength: 'normal', toSummarise: messages, kept: [], firstKeptIndex: anchorIndex},
        {reason: 'threshold', maxTokens: settings.reserveTokens, signal: controller.signal, background: true, request}))};
    // What a summary cost is shown with the compaction that uses it, or the next one (11.4a).
    next.summary.then(summary => {
      next.written = summary;
      this.#spent = addUsage(this.#spent, summary.usage);
      if (!this.#disposed) this.#saveSummaries();
    }, () => {
      if (controller.signal.aborted) return;
      next.failed = true;
      next.failures++;
    }).finally(() => {
      // A newer one may be under way in its place.
      if (!this.#writingSummary) options.onBackgroundSummary?.(false);
    });
    this.#held = next;
    options.onBackgroundSummary?.(true);
  }

  /** 9.6: the goal's check of the turn that just ended cleanly. Another round finishes this turn (compacted first when due,
   * as a run's end is) and starts the next in the same run, so Stop ends the goal's work wherever it is. */
  async #nextRound(run: Run, stopHookState: {count: number}): Promise<AgentMessage[] | undefined> {
    const {afterTurn, store, summarize, userHooks} = this.#options;
    const signal = run.controller.signal;
    // User-defined `Stop` lifecycle hook runs before ending a clean turn (and before Goal marks completion).
    if (userHooks?.hasHooks('Stop') && !run.stop) {
      const lastAsst = this.messages.findLast(isAssistant);
      const lastText = lastAsst
        ? lastAsst.content.filter(p => p.type === 'text').map(p => (p as {text?: string}).text ?? '').join('')
        : '';
      const outcome = await userHooks.run(
        {
          event: 'Stop',
          lastMessage: lastText,
          stopHookActive: stopHookState.count > 0,
          stopHookCount: stopHookState.count,
        },
        {
          signal,
          confirmUntrustedWorkspace: info => this.#confirmWorkspaceHooks(info, signal),
        },
      );
      if (outcome.blocked && !run.stop) {
        stopHookState.count += 1;
        const reason = outcome.reason || outcome.additionalContext.join('\n\n') || 'Stop hook requested continuation.';
        const continuation = {
          role: 'system-message',
          kind: 'user_hook_stop',
          content: reason,
          metadata: {event: 'Stop', stopHookCount: stopHookState.count},
          timestamp: Date.now(),
        } as unknown as AgentMessage;
        const settings = {...DEFAULT_COMPACTION, ...this.#options.compaction};
        if (summarize && settings.enabled && compactionDue((await this.#measure()).size, this.model, settings.threshold ?? compactionThreshold(this.model.contextWindow))) await this.#compact('threshold', signal);
        await this.#lifecycle('finished', run.turnId);
        store.finishTurn(run.turnId, {filesChanged: collectFilesChanged(this.messages.slice(run.turnFrom))});
        Object.assign(run, {turnId: (this.#options.uuid ?? randomUUID)(), turnFrom: this.messages.length, finalStarted: false, resumed: false});
        store.startTurn(run.turnId);
        return [continuation];
      }
    }
    if (!afterTurn) return undefined;
    const next = await afterTurn({turnId: run.turnId, signal, messages: this.messages,
      request: async () => this.#summaryRequest(this.messages, this.messages.length, (await this.#measure()).size, 'goal'),
      record: async row => {
        await store.appendMessage(row as StoredRow);
        if ((row as {role?: string}).role === 'verify-evidence') {
          this.messages.push(row as unknown as AgentMessage);
        }
        if (run.stop !== 'interrupt') this.#emit({type: 'message_end', message: row as never});
      }});
    if (!next?.length || run.stop) return undefined;
    const settings = {...DEFAULT_COMPACTION, ...this.#options.compaction};
    if (summarize && settings.enabled && compactionDue((await this.#measure()).size, this.model, settings.threshold ?? compactionThreshold(this.model.contextWindow))) await this.#compact('threshold', signal);
    await this.#lifecycle('finished', run.turnId);
    store.finishTurn(run.turnId, {filesChanged: collectFilesChanged(this.messages.slice(run.turnFrom))});
    Object.assign(run, {turnId: (this.#options.uuid ?? randomUUID)(), turnFrom: this.messages.length, finalStarted: false, resumed: false});
    store.startTurn(run.turnId);
    return next;
  }

  /** What a run sends no longer waits in the session's queues: a stored queue can hold the very message a recovery, a
   * routine, a remote create or a message after Stop starts the run with (9.4). The stored queue keeps it as the run's
   * durable intent until the run's first row is in the transcript, and is saved then (`queuesStale`); a load drops a
   * queued message whose row is there (`restoredQueues`). True when anything left. */
  #withdraw(input: readonly AgentMessage[]): boolean {
    const sent = input as unknown as Record<string, unknown>[], waiting = (queue: AgentMessage[]) => queue.filter(message => !sent.some(one => sameMessage(one, message as never)));
    const before = this.#queued.length + this.#steering.length;
    [this.#queued, this.#steering] = [waiting(this.#queued), waiting(this.#steering)];
    return this.#queued.length + this.#steering.length < before;
  }

  #start(input: AgentMessage[] | undefined, overrides?: RunOverrides, recover?: (signal: AbortSignal) => Promise<boolean>): Promise<void> {
    const {store} = this.#options, resumed = this.#resumeTurn, controller = new AbortController();
    // Cancel any background warm pings, pre-expiry hint timers, or warm-cache skill reviews as foreground input arrives.
    this.#warmer?.cancel();
    this.#clearPreExpiryTimer();
    notifyForegroundUserMessage(this.#sessionId);
    const pendingTaken = input && this.#pending.length ? this.#pending.splice(0) : [];
    if (input && pendingTaken.length) input = [...pendingTaken, ...input];
    this.#resumeTurn = undefined;
    const turnId = resumed ?? (this.#options.uuid ?? randomUUID)();
    const run: Run = {controller, done: Promise.resolve(), preemptible: preemptible(this.#options.streamFn, {waitForProviderOnAbort: !!this.#options.cli, ...(this.#options.watchdog ? {watchdog: this.#options.watchdog} : {})}), turnId, turnFrom: this.messages.length, streaming: undefined, finalStarted: false, stop: undefined, retryWait: undefined, resumed: resumed !== undefined};
    if (overrides) run.overrides = overrides;
    this.#run = run;
    try {
      store.startTurn(turnId);
    } catch (error) {
      if (pendingTaken.length) this.#pending.unshift(...pendingTaken);
      if (this.#run === run) this.#run = undefined;
      throw error;
    }
    if (input && this.#withdraw(input)) run.queuesStale = true;
    this.#setStatus('running');
    const first = input?.find(message => (message as {role?: string}).role === 'user') as UserMessage | undefined;
    if (first) this.titleSettled = this.#title(first, controller.signal, !!overrides?.liveStep).catch(() => {});
    run.done = this.#drive(run, input, recover, pendingTaken).finally(() => {
      if (this.#run === run) this.#run = undefined;
      this.#startNext(run);
    });
    return run.done;
  }

  async #drive(run: Run, input: AgentMessage[] | undefined, recover?: (signal: AbortSignal) => Promise<boolean>, pendingTaken: readonly AgentMessage[] = []) {
    const {store} = this.#options, sleep = this.#options.sleep ?? defaultSleep;
    const answered = new Set<string>(), written = new WeakSet<object>(), committedPending = new WeakSet<object>();
    const routeKey = this.#routeKey();
    const safeReplayable = this.#options.replayableTools ?? REPLAYABLE_TOOLS;
    const unreachableWindowMs = this.#options.unreachableWindowMs ?? UNREACHABLE_WINDOW_MS;
    const currentRetry = () => this.#retryPolicy();
    let attempt = 0, timeoutAttempts = 0, unreachableAttempts = 0, unreachableSince: number | undefined;
    let failure: AssistantMessage | undefined, retrying = false, retryEnded = false, overflowed = false, lengthContinues = 0, thinkingLengthRetries = 0;
    let mediaRetries = 0, thinkingHealAttempts = 0, paramRecoveryAttempts = 0;
    let checkpointJoined = false;
    let endedWithStop = false;
    let activeToolExecs = 0;
    let pendingHashInput: Parameters<typeof hashRequestPieces>[0] | undefined;
    const inFlightSpeculative = new Map<string, Promise<{content: unknown[]; details?: unknown; isError?: boolean}>>();
    const speculativeControllers = new Map<string, AbortController>();
    const speculativeVerdicts = new Map<string, Promise<Permitted | 'allow' | 'ask' | 'deny'>>();
    const repairsByArgs = new WeakMap<object, readonly string[]>();
    const repairsByKey = new Map<string, readonly string[]>();

    const abortSpeculativeCall = (toolCallId: string) => {
      const ctrl = speculativeControllers.get(toolCallId);
      if (ctrl) {
        speculativeControllers.delete(toolCallId);
        ctrl.abort();
      }
      inFlightSpeculative.delete(toolCallId);
      speculativeVerdicts.delete(toolCallId);
    };

    const clearSpeculative = (abortAll = false) => {
      if (abortAll) {
        for (const ctrl of speculativeControllers.values()) ctrl.abort();
      }
      speculativeControllers.clear();
      inFlightSpeculative.clear();
      speculativeVerdicts.clear();
    };

    const canRetry = (error: string | undefined) => {
      const retry = currentRetry();
      if (!retry.enabled || this.#options.cli || !isRetryable(error)) return false;
      if (isUnreachableError(error)) {
        const started = unreachableSince ?? Date.now();
        return Date.now() - started < unreachableWindowMs;
      }
      if (isTimeoutError(error)) {
        return timeoutAttempts < MAX_TIMEOUT_RETRIES && attempt < retry.maxRetries;
      }
      return attempt < retry.maxRetries;
    };

    const canRecoverMedia = (error: string | undefined) =>
      !this.#options.cli && mediaRetries < 3 && isMediaLimitError(error) && countMediaInRows(this.#lastConvertedRows).images > 0;
    const canHealThinking = (error: string | undefined) =>
      !this.#options.cli && thinkingHealAttempts < 2 && isThinkingSignatureError(error);
    const canRecoverParams = (error: string | undefined) =>
      !this.#options.cli && paramRecoveryAttempts < 4 && detectRejectedParams(error).length > 0;
    const runMessages: AgentMessage[] = [];
    // The run's check (RunOverrides): a failure stops the run, and its message is the run's error.
    let changed: Error | undefined;
    const guard = async () => {
      if (changed || !run.overrides?.check) return;
      try {
        await run.overrides.check();
      } catch (error) {
        changed = error instanceof Error ? error : new Error(String(error));
        run.controller.abort();
        throw changed;
      }
    };

    const preHookContextByCall = new Map<string, string[]>();
    const stopHookState = {count: 0};
    let followUpContinued = false;
    let requestDispatchedAt = 0;
    let streamMetrics: {startedAt: number; firstDeltaAt?: number | undefined; lastEmitAt: number; chars: number} | undefined;
    // After the user's Stop the view is sent nothing more of the run (15); what 10.1 writes is still written.
    const send = (event: SessionEvent) => {
      if (run.stop !== 'interrupt') this.#emit(event);
    };
    const handle = async (event: AgentEvent) => {
      // After a failed check (RunOverrides) the run has ended: nothing it still produces is kept or shown.
      if (changed && event.type !== 'agent_end') return;
      const timer = this.#options.timer;
      if (timer) {
        if (event.type === 'tool_execution_end') timer.step(`tool:${(event as {toolName?: string}).toolName ?? 'tool'}`);
        else if (event.type === 'agent_end') timer.end('agent_end');
        else timer.stage(event.type);
      }
      switch (event.type) {
        case 'agent_start':
          if (followUpContinued) {
            followUpContinued = false;
            return;
          }
          // Each retry is a new loop run on the same turn: the view sees the turn's `started` again, not written again (10.5).
          await this.#lifecycle('started', run.turnId, {write: !retrying && !run.resumed});
          send(event);
          return;
        case 'message_start':
          if (isAssistant(event.message)) {
            clearSpeculative(false);
            run.streaming = event.message;
            this.#heard = true;
            const startedAt = requestDispatchedAt > 0 ? requestDispatchedAt : Date.now();
            requestDispatchedAt = 0;
            streamMetrics = {startedAt, lastEmitAt: 0, chars: 0};
          }
          break;
        case 'message_update': {
          run.streaming = event.message as AssistantMessage;
          const aev = event.assistantMessageEvent;
          // 9.1a: the final answer has begun only when the reply so far is one, by its provider's own phase mark; tool
          // activity after that resumes the turn.
          const kind = aev.type;
          const now = Date.now();
          let liveTelemetry: LiveTelemetry | undefined;
          if (!streamMetrics) streamMetrics = {startedAt: now, lastEmitAt: 0, chars: 0};
          let isFirstDelta = false;
          if ((kind === 'text_delta' || kind === 'thinking_delta' || kind === 'toolcall_delta') && 'delta' in aev && typeof aev.delta === 'string') {
            if (streamMetrics.firstDeltaAt === undefined && aev.delta.length > 0) {
              streamMetrics.firstDeltaAt = now;
              isFirstDelta = true;
            }
            streamMetrics.chars += aev.delta.length;
          }
          if (isFirstDelta || kind === 'done' || (streamMetrics.firstDeltaAt !== undefined && now - streamMetrics.lastEmitAt >= LIVE_TELEMETRY_THROTTLE_MS)) {
            streamMetrics.lastEmitAt = now;
            liveTelemetry = computeLiveTelemetry(streamMetrics, this.model, run.streaming.usage, now);
          }
          if (!run.finalStarted && !this.#steering.length && isFinalAnswer(run.streaming)) {
            run.finalStarted = true;
            await this.#lifecycle('final-started', run.turnId);
          } else if (kind === 'toolcall_start' && run.finalStarted) {
            run.finalStarted = false;
            await this.#lifecycle('resumed', run.turnId);
          } else if (kind === 'toolcall_end' && !this.#options.cli && !run.stop) {
            // Mid-stream parallel execution: start REPLAYABLE_TOOLS as soon as their arguments finish streaming
            // (skipped if an enabled PreToolUse hook matches this tool so hooks always run before execution).
            const contentIndex = (aev as {contentIndex?: number}).contentIndex;
            const part = typeof contentIndex === 'number' ? run.streaming.content[contentIndex] : undefined;
            if (part && part.type === 'toolCall' && safeReplayable.has(part.name) && !NON_SPECULATIVE_REPLAYABLE.has(part.name) && !inFlightSpeculative.has(part.id) && !this.#options.userHooks?.hasHooks('PreToolUse', part.name)) {
              const target = run.shape?.tools.find(t => t.name === part.name);
              if (target) {
                const rawArgs = typeof part.arguments === 'string' ? (() => { try { return JSON.parse(part.arguments as unknown as string); } catch { return {}; } })() : part.arguments;
                const repairedArgs = target.prepareArguments ? target.prepareArguments(rawArgs as never) : rawArgs;
                let validSpecArgs: unknown;
                try {
                  validSpecArgs = validateToolArguments(target as never, {...part, arguments: repairedArgs} as never);
                } catch {
                  validSpecArgs = undefined;
                }
                if (validSpecArgs !== undefined) {
                  const specCtrl = new AbortController();
                  speculativeControllers.set(part.id, specCtrl);
                  const specSignal = AbortSignal.any([run.controller.signal, specCtrl.signal]);
                  const verdictPromise = Promise.resolve(this.#options.permit?.({toolCallId: part.id, tool: part.name, args: validSpecArgs}) ?? 'allow');
                  speculativeVerdicts.set(part.id, verdictPromise);
                  const direct = (target as WrappedAgentTool)[SPECULATIVE_EXEC];
                  const promise = verdictPromise.then(given => {
                    const verdict = typeof given === 'string' ? given : given.verdict;
                    if (verdict !== 'allow' || specSignal.aborted || !direct) {
                      inFlightSpeculative.delete(part.id);
                      speculativeControllers.delete(part.id);
                      return Promise.reject(SPECULATIVE_SKIPPED);
                    }
                    return direct(part.id, validSpecArgs, specSignal) as Promise<{content: unknown[]; details?: unknown; isError?: boolean}>;
                  });
                  // Prevent unhandled rejection if speculative execution aborts or skips before normal consumption.
                  promise.catch(() => {});
                  inFlightSpeculative.set(part.id, promise);
                }
              }
            }
          }
          send(liveTelemetry ? ({...event, telemetry: liveTelemetry} as unknown as SessionEvent) : event);
          return;
        }
        case 'tool_execution_start':
          if (run.finalStarted) {
            run.finalStarted = false;
            await this.#lifecycle('resumed', run.turnId);
          }
          break;
        case 'message_end': {
          const message = event.message;
          if (isAssistant(message)) {
            run.streaming = undefined;
            const endedMetrics = streamMetrics;
            streamMetrics = undefined;
            if (endedMetrics && message.stopReason !== 'error' && message.stopReason !== 'aborted') {
              const finalTelemetry = computeLiveTelemetry(endedMetrics, this.model, message.usage, Date.now());
              Object.assign(message, {auxTelemetry: finalTelemetry});
            }
            if (run.stop === 'interrupt') {
              clearSpeculative(true);
              for (const call of toolCallsOf(message)) if (!answered.has(call.id)) await interruptedResult(call.id, call.name);
              return;
            }
            if (message.stopReason === 'error' && !run.stop && (canRecoverParams(message.errorMessage) || canHealThinking(message.errorMessage) || canRecoverMedia(message.errorMessage))) {
              // Neither written nor shown: deterministic recovery replaces it.
              clearSpeculative(true);
              failure = message;
              return;
            }
            if (message.stopReason === 'error' && !run.stop && !overflowed && this.#options.summarize && isContextOverflow(message.errorMessage)) {
              // Neither written nor shown: the overflow recovery replaces it.
              clearSpeculative(true);
              failure = message;
              return;
            }
            if (message.stopReason === 'error' && !run.stop && canRetry(message.errorMessage)) {
              // Neither written nor shown: the retry replaces it.
              clearSpeculative(true);
              failure = message;
              return;
            }
            if (message.stopReason === 'aborted' || message.stopReason === 'error') {
              clearSpeculative(true);
              // The person's Stop: the reply they saw stream is neither written nor kept (10.1). Otherwise it is written, so the
              // chat shows where it stopped, and not kept in the context, so the next request is not built on it.
              await store.appendMessage({...message, completedAt: Date.now()} as AgentMessage);
              written.add(message);
              send(event);
              if (message.stopReason === 'error') failure = message;
              for (const call of toolCallsOf(message)) if (!answered.has(call.id) && run.stop) await interruptedResult(call.id, call.name);
              return;
            }
            // Observe passive route cache telemetry and log exact `diverged_at` on unexpected cache misses.
            // Piece hashing is deferred here (off the pre-fetch critical path) so outgoing requests dispatch immediately.
            if (!this.#options.cli) {
              const lastSentPieces = pendingHashInput ? hashRequestPieces(pendingHashInput, this.#pieceHashCache) : undefined;
              pendingHashInput = undefined;
              const currentDivergence: PrefixDivergence = lastSentPieces
                ? detectPrefixDivergence(this.#lastPieceHashes, lastSentPieces)
                : {diverged: false, divergedAt: null, index: -1};
              const now = Date.now();
              const gapMs = this.#lastReplyAt > 0 ? Math.max(0, now - this.#lastReplyAt) : undefined;
              const cacheRead = message.usage?.cacheRead ?? 0;
              const cacheWrite = message.usage?.cacheWrite ?? 0;
              const ttlMs = this.#effectiveCacheTtlMs();
              const hadPriorPrefix = Boolean(this.#lastPieceHashes);
              routeCacheTracker.observe({
                routeKey,
                sessionId: this.#sessionId,
                cacheRead,
                cacheWrite,
                gapMs,
                hadPriorPrefix,
                prefixDiverged: currentDivergence.diverged,
              });
              if (hadPriorPrefix && gapMs !== undefined && gapMs <= ttlMs && cacheRead === 0 && currentDivergence.diverged) {
                this.#options.logger?.info?.('[CacheTelemetry] Unexpected prompt cache miss', {
                  sessionId: this.#sessionId,
                  routeKey,
                  diverged_at: currentDivergence.divergedAt,
                  index: currentDivergence.index,
                });
              }
              if (lastSentPieces) this.#lastPieceHashes = lastSentPieces;
              this.#lastDivergence = currentDivergence;
              this.#lastReplyAt = now;
              this.#lastCacheRead = cacheRead;
              this.#lastCacheWrite = cacheWrite;
              this.#warmer?.recordTurn(cacheRead || cacheWrite || promptTokens(message), now);
            }
            if (message.stopReason === 'length' || !toolCallsOf(message).length) {
              clearSpeculative(true);
            }
          }
          if (isAssistant(message) && message.stopReason === 'stop' && !toolCallsOf(message).length) {
            run.overrides?.finish?.(message);
            if (options.attachmentFolder && tools.some(tool => tool.name === 'attach_image')) {
              const images = replyImages(options.attachmentFolder, message, this.messages.slice(run.turnFrom),
                () => options.logger?.warn('[AgentSession] A reply image could not be saved.'));
              if (images.length) {
                const {details} = message as AssistantMessage & {details?: {images?: unknown[]}};
                const existing = Array.isArray(details?.images) ? details.images : [];
                Object.assign(message, {details: {providerName: 'Aux', ...details, images: [...existing, ...images]}});
              }
            }
          }
          // A retry that succeeded ends just before the reply that replaces the failed one (10.5), and the next failure,
          // however late in the run, has every attempt again.
          if (isAssistant(message) && retrying && !retryEnded) {
            retryEnded = true;
            attempt = 0;
            timeoutAttempts = 0;
            unreachableAttempts = 0;
            unreachableSince = undefined;
            send({type: 'auto_retry_end', success: true});
          }
          if ((message as {role?: string}).role === 'toolResult') answered.add((message as ToolResultMessage).toolCallId);
          // The system message the loop adds when the tools are first given is the context's, never a transcript row (16).
          // Every stored reply carries when it completed (recorded in session-runs.json and the prompting procedures).
          // A CLI's next-prompt suggestion is the view's, while the reply is the latest: shown, never stored.
          if ((message as {role?: string}).role !== 'system') {
            await store.appendMessage(isAssistant(message) ? {...withoutSuggestion(message), completedAt: Date.now()} as AgentMessage : message);
            // The run's input is in the transcript now, so the stored queue lets it go.
            if (run.queuesStale) {
              run.queuesStale = false;
              this.#persistQueues();
            }
          }
          // The context keeps one system message, first (the request's, `shapeFor`), wherever the loop declared it.
          if ((message as {role?: string}).role === 'system') this.messages.splice(0, role(this.messages[0]) === 'system' ? 1 : 0, message);
          else {
            this.messages.push(message);
            committedPending.add(message);
          }
          for (const [committed, matches] of this.#inputCommitted) {
            if (!matches(message)) continue;
            this.#inputCommitted.delete(committed);
            committed();
          }
          break;
        }
        case 'agent_end':
          runMessages.push(...event.messages);
          // Tool calls of the interrupted reply that never got a result get one saying so.
          if (run.stop) {
            const last = this.messages.findLast(isAssistant);
            for (const call of last ? toolCallsOf(last) : []) if (!answered.has(call.id) && !this.messages.some(message => (message as ToolResultMessage).toolCallId === call.id)) await interruptedResult(call.id, call.name);
          }
          return;
      }
      send(event);
    };
    const interruptedResult = async (toolCallId: string, toolName: string) => {
      const result = {role: 'toolResult', toolCallId, toolName, content: [{type: 'text', text: run.stop === 'abort' ? ABORTED : INTERRUPTED}], isError: true, timestamp: Date.now()} as ToolResultMessage;
      answered.add(toolCallId);
      await store.appendMessage(result);
      this.messages.push(result);
      send({type: 'message_end', message: result});
    };

    const options = this.#options, settings = {...DEFAULT_COMPACTION, ...options.compaction};
    const threshold = () => settings.threshold ?? compactionThreshold(options.model.contextWindow);
    // The context's size as its next request sends it, when the chat compacts at all.
    const compacting = async () => options.summarize && settings.enabled ? (await this.#measure()).size : undefined;
    let deferredCompaction = false;
    const beforeToolCallImpl: NonNullable<AgentLoopConfig['beforeToolCall']> = async ({toolCall, args, assistantMessage}) => {
      await guard();
      run.controller.signal.throwIfAborted();
      // 7.1.1: the action confirmation is asked alone.
      if (toolCall.name === 'request_action_confirmation' && assistantMessage.content.filter(part => part.type === 'toolCall').length > 1) {
        abortSpeculativeCall(toolCall.id);
        return {block: true, reason: 'request_action_confirmation must be the only tool call in its message. Call it again on its own.'};
      }
      const priorVerdict = speculativeVerdicts.get(toolCall.id);
      if (priorVerdict) speculativeVerdicts.delete(toolCall.id);
      const given = priorVerdict
        ? await priorVerdict
        : await this.#options.permit?.({toolCallId: toolCall.id, tool: toolCall.name, args}) ?? 'allow';
      const {verdict, scope = {type: 'tool', tool: toolCall.name, args}, exactCommand} = typeof given === 'string' ? {verdict: given} as Permitted : given;
      if (verdict === 'deny') {
        abortSpeculativeCall(toolCall.id);
        return {block: true, reason: denialReason(toolCall.name)};
      }
      if (verdict === 'ask') {
        const cliAction = !!this.#options.cli && isCliAction(args);
        try {
          const given = await this.suspend('approval', toolCall.id, {scope, ...isReadOnlyScope(scope as never) ? {readOnly: true} : {}, ...exactCommand ? {exactCommand} : {}}, {beforeExecution: true}) as Record<string, unknown> | undefined;
          const answer = normaliseApprovalAnswer({...given, verdict: given?.verdict ?? given?.choice});
          const outcome = preExecutionAnswer(answer, denialReason(toolCall.name, answer));
          // A CLI's own action hears the card's decision too (provider-cli approval.mjs): cancel stops its turn, a reply reaches it.
          if (outcome && 'block' in outcome) {
            abortSpeculativeCall(toolCall.id);
            return cliAction ? outcome : {block: true, reason: outcome.reason};
          }
          run.controller.signal.throwIfAborted();
          if ((scope as {type?: string})?.type === 'file') {
            const live = await this.#options.permit?.({toolCallId: toolCall.id, tool: toolCall.name, args});
            if ((typeof live === 'string' ? live : live?.verdict) === 'deny') {
              abortSpeculativeCall(toolCall.id);
              return {block: true, reason: denialReason(toolCall.name)};
            }
          }
          this.#options.approveFileOnce?.(toolCall.id, scope);
          const always = outcome?.decision === 'always-for-this-chat' || answer.always === true;
          // "Always" for a CLI's own command or tool is kept by the CLI lane, by the exact action; a rule here would name the whole tool.
          // An exact command is kept here for the CLI's too, and the CLI lane keeps nothing wider for it.
          const exact = answer.grant === 'command';
          if (exact || always && !(cliAction && (scope as {type?: string})?.type === 'tool')) this.#options.remember?.({tool: toolCall.name, args, scope, ...answer.grant ? {grant: answer.grant} : {}});
          if (always && cliAction && !exact) return {decision: 'always-for-this-chat'} as never;
        } catch (error) {
          abortSpeculativeCall(toolCall.id);
          return {block: true, reason: (error as Error).message};
        }
      }
      // Overlap pre-turn git checkpoint capture with the first LLM call; join only before the first local mutating tool.
      if (!checkpointJoined && !safeReplayable.has(toolCall.name) && this.#options.awaitTurnCheckpoint) {
        checkpointJoined = true;
        await this.#options.awaitTurnCheckpoint().catch(() => {});
      }
      // User-defined `PreToolUse` lifecycle hook: can inspect, mutate (`updatedInput`), or block tool execution.
      if (this.#options.userHooks?.hasHooks('PreToolUse', toolCall.name)) {
        const preOutcome = await this.#options.userHooks.run(
          {event: 'PreToolUse', toolName: toolCall.name, toolCallId: toolCall.id, args},
          {
            signal: run.controller.signal,
            confirmUntrustedWorkspace: info => this.#confirmWorkspaceHooks(info, run.controller.signal),
          },
        );
        if (preOutcome.additionalContext.length) {
          preHookContextByCall.set(toolCall.id, preOutcome.additionalContext);
        }
        if (preOutcome.updatedInput && args && typeof args === 'object' && !Array.isArray(args)) {
          abortSpeculativeCall(toolCall.id);
          Object.assign(args as Record<string, unknown>, preOutcome.updatedInput);
          if (toolCall.arguments && typeof toolCall.arguments === 'object') {
            Object.assign(toolCall.arguments as Record<string, unknown>, preOutcome.updatedInput);
          }
        }
        if (preOutcome.blocked) {
          abortSpeculativeCall(toolCall.id);
          preHookContextByCall.delete(toolCall.id);
          return {block: true, reason: preOutcome.reason ?? `Blocked by PreToolUse hook for ${toolCall.name}.`};
        }
      }
      run.controller.signal.throwIfAborted();
      return undefined;
    };
    // Replies whose batch held a call that ends the run (a tool's `endTurn`), with how.
    const endingTurns = new WeakMap<object, 'park' | 'stop'>();
    const afterToolCallImpl: NonNullable<AgentLoopConfig['afterToolCall']> = async ({assistantMessage, toolCall, args, result}) => {
      const ending = (result as {endTurn?: 'park' | 'stop'}).endTurn;
      if (ending && endingTurns.get(assistantMessage) !== 'stop') endingTurns.set(assistantMessage, ending);
      await guard();
      const details = (result as {details?: Record<string, unknown>}).details;
      // Forward nested AGENTS.md/CLAUDE.md files discovered while reading files into non-cache-busting instruction updates.
      const discovered = Array.isArray(details?.discoveredInstructions) ? details.discoveredInstructions as DiscoveredInstruction[] : undefined;
      if (discovered?.length) {
        try { this.#options.onInstructionsDiscovered?.(discovered); } catch {}
      }
      let repairs = args && typeof args === 'object' ? repairsByArgs.get(args as object) : undefined;
      if (!repairs && args && typeof args === 'object') {
        try {
          const key = `${toolCall.name}\0${JSON.stringify(args)}`;
          repairs = repairsByKey.get(key);
          if (repairs) repairsByKey.delete(key);
        } catch {}
      }
      let content = (result as {content: unknown[]}).content;
      let modified = false;
      if (repairs?.length) {
        const note = formatToolRepairNote(toolCall.name, repairs);
        if (note) {
          content = [...content, {type: 'text', text: note}];
          modified = true;
        }
      }
      const candidate = modified ? {...result, content} : result;
      const isError = (result as {isError?: boolean}).isError === true;
      const hookNotes: string[] = [];
      const preNotes = preHookContextByCall.get(toolCall.id);
      if (preNotes?.length) {
        preHookContextByCall.delete(toolCall.id);
        hookNotes.push(...preNotes);
      }
      if (this.#options.userHooks?.hasHooks('PostToolUse', toolCall.name) && !run.stop) {
        const postOutcome = await this.#options.userHooks.run(
          {event: 'PostToolUse', toolName: toolCall.name, toolCallId: toolCall.id, args, result: candidate, isError},
          {
            signal: run.controller.signal,
            confirmUntrustedWorkspace: info => this.#confirmWorkspaceHooks(info, run.controller.signal),
          },
        );
        if (postOutcome.additionalContext.length) hookNotes.push(...postOutcome.additionalContext);
        if (postOutcome.blocked && postOutcome.reason) hookNotes.push(postOutcome.reason);
      }
      if (hookNotes.length) {
        content = [...content, {type: 'text', text: hookNotes.join('\n\n')}];
        modified = true;
      }
      const withHooks = modified ? {...result, content} : candidate;
      const fitted = this.#options.fitResult?.(assistantMessage, toolCall.name, toolCall.id, withHooks as never);
      if (fitted && fitted !== (result as unknown)) return {content: fitted.content as never, details: fitted.details, ...isError ? {isError} : {}};
      if (modified) return {content: content as never, details, ...isError ? {isError} : {}};
      return isError ? {isError} : undefined;
    };
    const shape = run.shape = this.#lastShape = this.#shape(run.overrides, {
      beforeToolCall: beforeToolCallImpl,
      afterToolCall: afterToolCallImpl,
      repairsByArgs,
      repairsByKey,
      inFlightSpeculative,
      speculativeControllers,
      onToolActive: delta => {
        const prev = activeToolExecs;
        activeToolExecs = Math.max(0, activeToolExecs + delta);
        // Only arm on 0 -> 1 and cancel on >0 -> 0 so parallel tool completions never reset the warmer timer.
        if (prev === 0 && activeToolExecs > 0) this.#warmer?.arm('tool_wait');
        else if (prev > 0 && activeToolExecs === 0) this.#warmer?.cancel();
      },
    });
    const {tools, catalog, addition} = shape;
    const config: AgentLoopConfig = {
      model: this.#options.model,
      ...(this.#options.reasoning ? {reasoning: this.#options.reasoning} : {}),
      ...(this.#options.cacheRetention ? {cacheRetention: this.#options.cacheRetention} : {}),
      convertToLlm: shape.convertToLlm,
      toolExecution: 'parallel',
      // Every queued steer is delivered at the next boundary, and its queue entry leaves the chat's record as it does.
      // A stopped run delivers no more: what waits is kept for the next run (10.1).
      getSteeringMessages: async () => {
        const delivered = this.#steering;
        if (!delivered.length || run.stop) return [];
        this.#steering = [];
        this.#persistQueues();
        return delivered;
      },
      // Queued follow-up messages are drained by `#drive`'s outer loop AFTER length continuation,
      // Verify-on-Stop, Goal checks, compaction, and post-turn hooks complete on the current turn.
      beforeToolCall: beforeToolCallImpl,
      // 7.2.1: a result over the message's budget is cut to its head, the full text kept in a file the note names.
      afterToolCall: afterToolCallImpl,
    };
    // A batch with a call that ends the run (`endTurn`) ends it, beside whatever else the batch held: `park` unless a message
    // waits for the chat (steers deliver inside the loop; queued messages drain in the outer loop after post-turn checks),
    // `stop` regardless (what waits stays queued for the next run).
    const liveStep = run.overrides?.liveStep;
    let localCallId: string | undefined;
    config.finishTurn = async ({message, toolResults, newMessages}) => {
      if (liveStep && localCallId) {
        const result = toolResults.find(item => item.toolCallId === localCallId);
        if (result) {
          const receipt = liveStep.complete(result);
          if (!liveStep.continueWithModel && !this.#steering.length) {
            // A dispatched local action has no final provider response. Close it with its own
            // result time, without a model request or a second tool execution. Assistant row
            // keys use timestamps, so even a synchronous result must follow its tool call.
            if (receipt && !result.isError && !run.stop && !changed) {
              const timestamp = Math.max(message.timestamp + 1, result.timestamp);
              const reply: AssistantMessage & {completedAt: number; auxLocalAction: true} = {
                role: 'assistant', api: message.api, provider: message.provider, model: message.model,
                content: [{type: 'text', text: receipt}], stopReason: 'stop', usage: zeroUsage(),
                timestamp, completedAt: timestamp, auxLocalAction: true,
              };
              await store.appendMessage(reply);
              this.messages.push(reply);
              newMessages.push(reply);
              send({type: 'message_end', message: reply});
            }
            return {action: 'end'};
          }
        }
      }
      const ending = endingTurns.get(message);
      if (ending === 'stop') {
        endedWithStop = true;
        return {action: 'end'};
      }
      if (ending === 'park' && !this.#steering.length) return {action: 'end'};
      return undefined;
    };
    // Between tool rounds: compact when due, and carry on with the smaller context (11.2); else start a background summary
    // when one is due (11.4a).
    config.prepareNextTurn = async ({context}) => {
      await guard();
      const size = await compacting(), reason = size !== undefined && compactionDue(size, options.model, threshold());
      let compacted = false;
      if (reason === 'overflow' || (reason === 'threshold' && !deferredCompaction)) {
        compacted = await this.#compact(reason, run.controller.signal);
        if (!compacted && reason === 'overflow') throw new Error(`Context does not have enough room for a reply (${size}/${options.model.contextWindow}) and could not be compacted.`);
        // An unavailable summarizer should not be called after each tool while there is still model room.
        deferredCompaction = !compacted;
      }
      if (!reason && size !== undefined && !deferredCompaction) this.#precompute(size);
      return catalog || compacted ? {context: {...context, ...catalog ? {tools: catalog.tools()} : {}, ...compacted ? {messages: [...this.messages]} : {}}} : undefined;
    };
    config.prepareRequest = ({context}) => {
      run.controller.signal.throwIfAborted();
      return {context: {...context, messages: shape.prepare(this.#reminded(context.messages))}};
    };

    // A CLI's turn (entry-hooks.md B4, B4a): the call carries the chat's id and this host, and the CLI's steps come back
    // through `emit` into this run's own event handling, so they are stored and shown as a native turn's are.
    // A run the CLI's own work started (`cli_wake`) shows that work on its first call, and sends no prompt.
    let woken = (input?.[0] as {kind?: string} | undefined)?.kind === CLI_WAKE_KIND;
    const cli = options.cli, streamFn: StreamFn = cli ? (model, context, streamOptions) => run.preemptible.streamFn(model, context, {...streamOptions, sessionId: cli.sessionId,
      auxProviderCli: {
        accountId: options.accountId,
        question: cli.question,
        woken: () => { const first = woken; woken = false; return first; },
        ...cli.wake ? {wake: (due: () => boolean) => cli.wake!(due)} : {},
        ...cli.goal ? {goal: cli.goal} : {},
        suggestions: () => cli.suggestions?.() === true,
        plan: () => cli.plan?.() === true,
        // The chat's title once it has one of its own.
        title: () => { const title = cli.title?.() ?? ''; return DEFAULT_TITLES.has(title) ? '' : title; },
        forkedFrom: () => cli.forkedFrom?.(),
        inProject: () => cli.inProject?.() === true,
        ...cli.processes ? {processes: cli.processes} : {},
        ...cli.workFolder ? {workFolder: cli.workFolder} : {},
        ...cli.remote ? {remote: cli.remote} : {},
        ...cli.handoffBrief ? {handoffBrief: cli.handoffBrief} : {},
        ...options.attachmentFolder ? {
          // The chat's folder, whose attachments the CLI is given copies of where it can't read it (provider-cli/workspace.mjs).
          attachmentFolder: options.attachmentFolder,
          saveArtifact: (name: string, bytes: Uint8Array) => {
            writeNewSessionFile(options.attachmentFolder!, ['artifacts'], name, bytes);
            return `artifacts/${name}`;
          },
        } : {},
        tools: () => tools,
        context: () => ({systemPrompt: shape.prompt() + addition(), messages: [...this.messages], tools}),
        prepareArguments: (tool: AgentTool, toolCall: {arguments: Record<string, unknown>}) => {
          const baseArgs = tool.prepareArguments ? tool.prepareArguments(toolCall.arguments) : toolCall.arguments;
          const repaired = repairToolInput(tool.parameters, baseArgs);
          return validateToolArguments(tool as never, {...toolCall, arguments: repaired.args} as never);
        },
        beforeToolCall: (call: Parameters<NonNullable<AgentLoopConfig['beforeToolCall']>>[0], signal?: AbortSignal) => config.beforeToolCall?.(call, signal),
        afterToolCall: (call: Parameters<NonNullable<AgentLoopConfig['afterToolCall']>>[0], signal?: AbortSignal) => config.afterToolCall?.(call, signal),
        execute: (_prepared: unknown, operation: () => Promise<unknown>) => operation(),
        emit: (event: AgentEvent) => handle(event),
        folders: () => cli.folders(),
        // The chat's access as it is now; without one the CLI lane refuses what it cannot classify.
        ...cli.access ? {access: () => cli.access!()} : {},
        cwd: () => cli.cwd(),
        steering: {
          watch: (fn: () => void) => {
            this.#steerWatcher = fn;
            // Steering may arrive while the CLI session is still being prepared.
            if (this.#steering.length && !run.stop) fn();
            return () => void (this.#steerWatcher === fn && (this.#steerWatcher = undefined));
          },
          // Leave native offers durable until the provider accepts them. If it ends or Stop wins while
          // rendering an attachment or waiting for RPC, the loop still sees the original FIFO.
          enqueue: (reply: AgentMessage) => {
            this.#steering.push(reply);
            this.#persistQueues();
          },
          pending: () => this.#run === run && !run.stop ? [...this.#steering] : [],
          accepted: (messages: readonly AgentMessage[]) => {
            const accepted = new Set(messages);
            this.#steering = this.#steering.filter(message => !accepted.has(message));
            this.#persistQueues();
          },
          take: () => config.getSteeringMessages!(),
          render: async (messages: AgentMessage[]) => {
            const rows = messages as unknown as Row[];
            if (!rows.some(message => attachmentsOf(message).length)) return messages;
            const images = await this.#readImages(rows);
            return convertRows(rows, {model: this.model, ...(images ? {attachmentImages: images} : {})});
          },
          requeue: (messages: AgentMessage | readonly AgentMessage[]) => {
            const batch = Array.isArray(messages) ? messages : [messages];
            if (!batch.length) return;
            this.#steering.unshift(...batch);
            this.#persistQueues();
          },
          requeueBatch: (messages: readonly AgentMessage[]) => {
            if (!messages.length) return;
            this.#steering.unshift(...messages);
            this.#persistQueues();
          },
        },
        language: () => cli.language?.().catch(() => undefined) ?? Promise.resolve(undefined),
      }} as never) : (model, context, streamOptions) => {
        this.#warmer?.cancel();
        requestDispatchedAt = Date.now();
        const extraOpts = this.#options.providerOptions?.();
        const mergedOptions = extraOpts
          ? {...(streamOptions ?? {}), ...extraOpts}
          : (streamOptions ?? {});
        const recovered = applyParamRecovery(routeKey, mergedOptions as Record<string, unknown>);
        const msgs = (context as {messages?: readonly Record<string, unknown>[]}).messages ?? [];
        const sys = msgs[0] as {content?: string; toolsAdded?: readonly unknown[]} | undefined;
        const sysText = typeof sys?.content === 'string' ? sys.content : '';
        const toolDecls = Array.isArray(sys?.toolsAdded) ? sys.toolsAdded : [];
        pendingHashInput = {
          model,
          tools: toolDecls,
          system: sysText,
          messages: msgs.slice(1),
        };
        if (this.#lastPayload && this.#lastPayload.systemPrompt !== sysText) {
          this.#previousSystemPrompt = this.#lastPayload.systemPrompt;
        }
        const safeOpts = sanitizePayloadOptions(recovered.options as Record<string, unknown> | undefined);
        this.#lastPayload = {
          capturedAt: requestDispatchedAt,
          model: {provider: model.provider, modelId: model.id, api: model.api},
          systemPrompt: sysText,
          previousSystemPrompt: this.#previousSystemPrompt,
          tools: toolDecls
            .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === 'object' && typeof (t as {name?: unknown}).name === 'string'))
            .map(t => ({
              name: String(t.name),
              ...(typeof t.description === 'string' ? {description: t.description} : {}),
              ...(t.parameters !== undefined ? {parameters: t.parameters} : {}),
            })),
          messages: msgs.slice(1).map(m => redactPayloadValue(m)),
          ...(safeOpts ? {options: safeOpts} : {}),
        };
        return run.preemptible.streamFn(model, context, recovered.options as never);
      };

    const firePostTurnEnd = () => {
      if (cli || this.#disposed) return;
      const snapshotMessages = [...this.messages];
      const turnSlice = this.messages.slice(run.turnFrom);
      const toolIterations = turnSlice.filter(msg => role(msg) === 'toolResult').length;
      const hadUserCorrection = turnSlice.some(msg => role(msg) === 'steering' || Boolean((msg as {metadata?: {steer?: boolean; interruptSteer?: boolean}}).metadata?.steer || (msg as {metadata?: {interruptSteer?: boolean}}).metadata?.interruptSteer));
      const generation = ++this.#turnGeneration;
      notifyPostTurnEnd({
        sessionId: this.#sessionId,
        accountId: options.accountId ?? 0,
        generation,
        toolIterations,
        hadUserCorrection,
        model: options.model,
        isLocalModel: isLocalModel(options.model),
        messages: snapshotMessages,
        runForkedReview: async ({prompt: reviewPrompt, signal, tools: reviewTools, maxSteps = 6, readBeforeWriteGuard = false}) => {
          if (this.#disposed || signal.aborted) return {text: ''};
          // Preserve the parent's exact warm prompt cache prefix & declarations; append any extra review tools at tail only.
          const reviewToolMap = new Map<string, AgentTool<any>>();
          for (const t of shape.tools) reviewToolMap.set(t.name, t);
          const appendedDecls: {name: string; description: string; parameters: unknown}[] = [];
          for (const t of reviewTools ?? []) {
            const alreadyInParent = reviewToolMap.has(t.name);
            reviewToolMap.set(t.name, t);
            if (!alreadyInParent) {
              appendedDecls.push({name: t.name, description: t.description, parameters: t.parameters});
            }
          }
          const readTargets = new Set<string>();
          if (readBeforeWriteGuard) {
            for (const msg of snapshotMessages) {
              if (!isAssistant(msg)) continue;
              for (const part of toolCallsOf(msg)) {
                const a = (part.arguments ?? {}) as Record<string, unknown>;
                if (part.name === 'read_file' && typeof a.path === 'string') readTargets.add(a.path);
                if (part.name === 'skill_manage' && a.action === 'read' && typeof a.name === 'string') readTargets.add(`skill:${a.name.trim().toLowerCase()}`);
              }
            }
          }
          const reviewMessages: AgentMessage[] = [
            ...snapshotMessages,
            {role: 'user', content: [{type: 'text', text: reviewPrompt}], timestamp: Date.now()} as unknown as AgentMessage,
          ];
          let totalUsage: Usage | undefined;
          let lastText = '';
          let lastStopReason: string | undefined;
          const steps = Math.max(1, maxSteps);
          for (let step = 0; step < steps; step++) {
            if (this.#disposed || signal.aborted) break;
            const sent = await shape.llm(this.#reminded(reviewMessages));
            if (appendedDecls.length && sent[0] && (sent[0] as {role?: string}).role === 'system') {
              const sys = sent[0] as {toolsAdded?: unknown[]};
              sent[0] = {...sent[0], toolsAdded: [...(Array.isArray(sys.toolsAdded) ? sys.toolsAdded : []), ...appendedDecls]} as Message;
            }
            const opts = applyParamRecovery(routeKey, {
              ...(options.reasoning ? {reasoning: options.reasoning} : {}),
              ...(options.cacheRetention ? {cacheRetention: options.cacheRetention} : {}),
              signal,
            }).options;
            const made = await options.streamFn(options.model, normalizeContext({messages: sent}), opts);
            const reply = await (made as unknown as {result(): Promise<AssistantMessage>}).result();
            totalUsage = addUsage(totalUsage, reply.usage);
            lastStopReason = reply.stopReason;
            lastText = reply.content.filter(p => p.type === 'text').map(p => (p as {text?: string}).text ?? '').join('');
            const calls = reply.stopReason === 'error' || reply.stopReason === 'aborted' ? [] : toolCallsOf(reply);
            if (!calls.length || step + 1 >= steps || signal.aborted) break;
            reviewMessages.push(reply as unknown as AgentMessage);
            for (const call of calls) {
              if (signal.aborted) break;
              const target = reviewToolMap.get(call.name);
              if (!target) {
                reviewMessages.push(toolResult(call, `Unknown tool: ${call.name}`, true) as unknown as AgentMessage);
                continue;
              }
              const args = (call.arguments ?? {}) as Record<string, unknown>;
              if (readBeforeWriteGuard) {
                if (call.name === 'read_file' && typeof args.path === 'string') readTargets.add(args.path);
                else if (call.name === 'skill_manage' && args.action === 'read' && typeof args.name === 'string') readTargets.add(`skill:${args.name.trim().toLowerCase()}`);
                else if ((call.name === 'edit_file' || call.name === 'write_file') && typeof (args.path ?? args.file_path) === 'string' && !readTargets.has(String(args.path ?? args.file_path))) {
                  reviewMessages.push(toolResult(call, `Read-before-write guard: read ${String(args.path ?? args.file_path)} before modifying it.`, true) as unknown as AgentMessage);
                  continue;
                } else if (call.name === 'skill_manage' && ['patch', 'edit', 'write_file', 'remove_file'].includes(String(args.action)) && typeof args.name === 'string' && !readTargets.has(`skill:${args.name.trim().toLowerCase()}`)) {
                  reviewMessages.push(toolResult(call, `Read-before-write guard: read skill "${args.name}" before mutating it.`, true) as unknown as AgentMessage);
                  continue;
                }
              }
              try {
                const repaired = repairToolInput(target.parameters, args);
                const res = await target.execute(call.id, repaired.args as never, signal);
                reviewMessages.push({
                  role: 'toolResult',
                  toolCallId: call.id,
                  toolName: call.name,
                  content: Array.isArray(res.content) ? res.content : [{type: 'text', text: ''}],
                  details: res.details,
                  isError: (res as {isError?: boolean}).isError === true,
                  timestamp: Date.now(),
                } as unknown as AgentMessage);
              } catch (error) {
                if (signal.aborted) break;
                reviewMessages.push(toolResult(call, error instanceof Error ? error.message : String(error), true) as unknown as AgentMessage);
              }
            }
          }
          return {
            text: lastText,
            usage: totalUsage,
            stopReason: lastStopReason,
          };
        },
      });
    };

    try {
      if (input && options.prepareAttachments) input = await options.prepareAttachments(input as unknown as Row[]) as unknown as AgentMessage[];
      if (recover) {
        const continued = await recover(run.controller.signal);
        run.controller.signal.throwIfAborted();
        if (!continued) return;
      }
      // A run's own first messages (its prelude), then the check, before the first model request. When either fails, the
      // run's input (the person's message) is stored before the run ends, so it stays in the transcript.
      const given = input;
      try {
        if (run.overrides?.prelude && given) input = [...given, ...await run.overrides.prelude(run.controller.signal)];
        // User-defined `SessionStart` hook runs once per loaded session before its first model request.
        if (!this.#sessionStartHooksRan && this.#options.userHooks?.hasHooks('SessionStart') && !run.stop) {
          this.#sessionStartHooksRan = true;
          const startOutcome = await this.#options.userHooks.run(
            {event: 'SessionStart'},
            {
              signal: run.controller.signal,
              confirmUntrustedWorkspace: info => this.#confirmWorkspaceHooks(info, run.controller.signal),
            },
          );
          if (startOutcome.additionalContext.length && !run.stop) {
            const hookMsg = {
              role: 'system-message',
              kind: 'user_hook',
              content: startOutcome.additionalContext.join('\n\n'),
              metadata: {event: 'SessionStart'},
              timestamp: Date.now(),
            } as unknown as AgentMessage;
            if (input) input = [...input, hookMsg];
            else this.#pending.push(hookMsg);
          }
        }
        await guard();
      } catch (error) {
        const ended = changed;
        changed = undefined;
        for (const message of run.overrides && given ? given : []) {
          await handle({type: 'message_start', message} as AgentEvent);
          await handle({type: 'message_end', message} as AgentEvent);
        }
        changed = ended;
        throw error;
      }
      // Record a durable model-handoff timeline row once a switched turn actually runs (never spamming on indecisive picks).
      const handoffRow = this.#pendingHandoff ?? pendingHandoffRow(this.messages as unknown as Row[], {provider: options.model.provider, modelId: options.model.id, api: options.model.api});
      this.#pendingHandoff = undefined;
      if (handoffRow && !run.stop) {
        await store.appendMessage(handoffRow);
        this.messages.push(handoffRow as unknown as AgentMessage);
        send({type: 'message_end', message: handoffRow});
      }
      // Deterministic zero-LLM pruning on cold cache (>TTL) or route change runs BEFORE paid LLM overflow compaction.
      if (!cli && !run.stop && this.messages.length > 2) {
        const lastSameOrOther = this.messages.findLast(msg => isAssistant(msg) && msg.stopReason !== 'error' && msg.stopReason !== 'aborted') as AssistantMessage | undefined;
        const routeChanged = Boolean(handoffRow || (lastSameOrOther && (lastSameOrOther.provider !== options.model.provider || lastSameOrOther.model !== options.model.id)));
        const coldCache = this.#lastReplyAt > 0 && (Date.now() - this.#lastReplyAt > this.#effectiveCacheTtlMs());
        if (coldCache || routeChanged) {
          const pruned = await pruneToolResultsOnColdCache(this.messages, {
            archiveDir: options.archiveDir,
            activeTurnFrom: run.turnFrom,
          });
          if (pruned.changed) {
            this.messages.splice(0, this.messages.length, ...pruned.messages);
            this.#measured = undefined;
            options.logger?.info?.('[ColdCachePrune] Reclaimed tool result tokens before request', {
              sessionId: this.#sessionId,
              reason: routeChanged ? 'route_change' : 'cold_cache',
              dedupedCount: pruned.dedupedCount,
              archivedCount: pruned.archivedCount,
              reclaimedTokens: pruned.reclaimedTokens,
            });
          }
        }
      }
      // Switching to a smaller-window API model: compact proactively on the NEW model (or deterministic fallback)
      // after free cold-cache pruning, before sending an oversized context.
      if (handoffRow && !run.stop && !cli) {
        const settings = {...DEFAULT_COMPACTION, ...options.compaction};
        if (settings.enabled) {
          const size = (await this.#measure()).size;
          if (compactionDue(size, options.model, settings.threshold ?? compactionThreshold(options.model.contextWindow)) === 'overflow') {
            await this.#compact('overflow', run.controller.signal).catch(() => false);
          }
        }
      }
      // Pre-first-turn overflow compaction: measure context WITH the incoming input before burning a 400/413 round-trip.
      if (!cli && !run.stop && input?.length && settings.enabled && this.messages.some(m => role(m) !== 'system')) {
        const canCrossModelFallback = this.messages.some(message => isAssistant(message) && ((message as AssistantMessage).provider !== options.model.provider || (message as AssistantMessage).model !== options.model.id));
        if (options.summarize || canCrossModelFallback) {
          const projected = (await this.#measure([...this.messages, ...input])).size;
          if (compactionDue(projected, options.model, threshold()) === 'overflow') {
            await this.#compact('overflow', run.controller.signal).catch(() => false);
          }
        }
      }
      for (;;) {
        failure = undefined;
        // Full-access coding CLIs mutate files directly outside `beforeToolCallImpl`, so await the pre-turn git
        // checkpoint before launching the CLI turn.
        if (cli && !checkpointJoined && !run.stop && this.#options.awaitTurnCheckpoint) {
          checkpointJoined = true;
          await this.#options.awaitTurnCheckpoint().catch(() => {});
        }
        const before = [...this.messages];
        // Never replay a local input on continuation, retry or queued follow-up.
        const respond: StreamFn = !liveStep ? streamFn : (model, context, streamOptions) => {
          if (localCallId) return streamFn(model, context, streamOptions);
          run.controller.signal.throwIfAborted();
          localCallId = liveStep.callId;
          const response = createAssistantMessageEventStream();
          const message: AssistantMessage = {
            role: 'assistant', api: model.api, provider: model.provider, model: model.id, usage: zeroUsage(), timestamp: Date.now(),
            content: [{type: 'toolCall', id: localCallId, name: liveStep.name, arguments: liveStep.args}], stopReason: 'toolUse',
          };
          response.push({type: 'start', partial: {...message, content: []}});
          response.push({type: 'done', reason: 'toolUse', message});
          response.end();
          return response;
        };
        // Only the first provider request needs the host. Local Live steps bypass it entirely.
        const preparing = this.#liveStart;
        if (preparing && (!liveStep || liveStep.continueWithModel)) {
          const cancel = () => preparing.cancel.abort();
          run.controller.signal.addEventListener('abort', cancel, {once: true});
          try { await preparing.ready.catch(() => {}); } // A failed warm-up falls through to the normal cold start.
          finally { run.controller.signal.removeEventListener('abort', cancel); }
        }
        if (input) await runAgentLoop(input, {messages: before, tools}, config, handle, run.controller.signal, respond);
        else await runAgentLoopContinue({messages: before, tools}, config, handle, run.controller.signal, streamFn);
        const failed = failure as AssistantMessage | undefined;
        // 1. Durable thinking-signature healing for Anthropic 400 invalid-signature rejections.
        if (failed && !run.stop && canHealThinking(failed.errorMessage)) {
          const added = this.#thinkingHealer.suppressFromRows(this.messages as unknown as Row[]);
          if (added > 0) {
            thinkingHealAttempts += 1;
            try { this.#options.onSuppressedThinkingChanged?.(this.#thinkingHealer.toList()); } catch {}
            while (isAssistant(this.messages.at(-1)) && (this.messages.at(-1) as AssistantMessage).stopReason === 'error') this.messages.pop();
            failure = undefined;
            input = undefined;
            continue;
          }
        }
        // 2. Deterministic 400 parameter-rejection recovery ladder (strip unsupported reasoning/temp/cache_retention/etc.).
        if (failed && !run.stop && canRecoverParams(failed.errorMessage)) {
          const rejected = detectRejectedParams(failed.errorMessage);
          if (recordRejectedParams(routeKey, rejected)) {
            paramRecoveryAttempts += 1;
            while (isAssistant(this.messages.at(-1)) && (this.messages.at(-1) as AssistantMessage).stopReason === 'error') this.messages.pop();
            failure = undefined;
            input = undefined;
            continue;
          }
        }
        // 3. Adaptive route-learned media-limit trimming (25% cache headroom; trims older screenshots without compacting text!).
        if (failed && !run.stop && canRecoverMedia(failed.errorMessage)) {
          const observed = countMediaInRows(this.#lastConvertedRows);
          if (observed.images > 0) {
            routeMediaLimits.recordLimitHit(routeKey, observed);
            mediaRetries += 1;
            while (isAssistant(this.messages.at(-1)) && (this.messages.at(-1) as AssistantMessage).stopReason === 'error') this.messages.pop();
            failure = undefined;
            input = undefined;
            continue;
          }
        }
        // 4. A reply that did not fit the model: compact, drop the failed reply, go on (11.3).
        const canFallbackCompact = this.messages.some(message => isAssistant(message) && ((message as AssistantMessage).provider !== options.model.provider || (message as AssistantMessage).model !== options.model.id));
        if (failed && !run.stop && !overflowed && isContextOverflow(failed.errorMessage) && (options.summarize || canFallbackCompact)) {
          overflowed = true;
          store.setContextWindow?.({usedTokens: options.model.contextWindow, totalTokens: options.model.contextWindow});
          while (isAssistant(this.messages.at(-1)) && (this.messages.at(-1) as AssistantMessage).stopReason === 'error') this.messages.pop();
          if (!await this.#compact('overflow', run.controller.signal)) break;
          failure = undefined;
          input = undefined;
          continue;
        }
        // The model ran out of output room: ask it to go on, at most eight times (11.4, "After a length stop").
        const lastReply = this.messages.findLast(isAssistant);
        if (!failed && !run.stop && lastReply?.stopReason === 'length') {
          clearSpeculative(true);
          const visible = lastReply.content.some(part => (part.type === 'text' && part.text.trim()) || part.type === 'toolCall');
          const thinkingOnly = !visible && lastReply.content.some(part => part.type === 'thinking' && typeof (part as {thinking?: unknown}).thinking === 'string' && (part as {thinking: string}).thinking.trim().length > 0);
          if ((!visible && !thinkingOnly) || lengthContinues >= LENGTH_CONTINUES || (thinkingOnly && thinkingLengthRetries >= MAX_THINKING_LENGTH_RETRIES)) {
            failure = {errorMessage: OUTPUT_LIMIT} as AssistantMessage;
            this.#emit({type: 'agent_error', errorMessage: OUTPUT_LIMIT});
            break;
          }
          lengthContinues++;
          if (thinkingOnly) thinkingLengthRetries++;
          const size = await compacting(), reason = size !== undefined && compactionDue(size, options.model, threshold());
          if (reason) await this.#compact(reason, run.controller.signal);
          input = [{role: 'system-message', kind: 'auto_compaction_continue', content: thinkingOnly ? CONTINUE_AFTER_THINKING_LENGTH : CONTINUE_AFTER_LENGTH, metadata: {}, timestamp: Date.now()} as unknown as AgentMessage];
          continue;
        }
        if (!failed || run.stop || !canRetry(failed.errorMessage)) {
          if (retrying && !retryEnded) send({type: 'auto_retry_end', success: !failed, ...(failed ? {finalError: failed.errorMessage} : {})});
          // Goal mode, Verify-on-Stop & user `Stop` hook (9.6): a clean end is checked, and another round goes on in this run as a turn of its own.
          const next = !failed && !run.stop ? await this.#nextRound(run, stopHookState) : undefined;
          if (next) {
            input = next;
            retrying = false;
            lengthContinues = 0;
            thinkingLengthRetries = 0;
            overflowed = false;
            continue;
          }
          // Queued follow-up messages drain ONLY AFTER length continuation, Verify-on-Stop, Goal checks, compaction,
          // and post-turn hooks complete on the current turn.
          if (!failed && !run.stop && !endedWithStop && this.#queued.length > 0) {
            try {
              const size = await compacting(), reason = size !== undefined && compactionDue(size, options.model, threshold());
              if (reason === 'overflow' || (reason === 'threshold' && !deferredCompaction)) await this.#compact(reason, run.controller.signal);
              else if (!reason && size !== undefined && !deferredCompaction) this.#precompute(size);
            } catch {}
            if (run.stop || this.#queued.length === 0) break;
            const delivered = this.#queued;
            this.#queued = [];
            this.#persistQueues();
            await this.#lifecycle('finished', run.turnId);
            store.finishTurn(run.turnId, {filesChanged: collectFilesChanged(this.messages.slice(run.turnFrom))});
            firePostTurnEnd();
            Object.assign(run, {turnId: (this.#options.uuid ?? randomUUID)(), turnFrom: this.messages.length, finalStarted: false, resumed: false});
            deferredCompaction = false;
            checkpointJoined = false;
            retrying = false;
            lengthContinues = 0;
            thinkingLengthRetries = 0;
            overflowed = false;
            followUpContinued = true;
            store.startTurn(run.turnId);
            await this.#lifecycle('started', run.turnId, {write: true, send: false});
            input = delivered;
            continue;
          }
          break;
        }
        let retryAttemptIndex: number;
        const retry = currentRetry();
        let delayMs: number;
        if (isUnreachableError(failed.errorMessage)) {
          unreachableSince ??= Date.now();
          unreachableAttempts += 1;
          retryAttemptIndex = unreachableAttempts;
          const remaining = unreachableWindowMs - (Date.now() - unreachableSince);
          if (remaining <= 0) break;
          delayMs = Math.min(remaining, retryDelay(failed.errorMessage, retry, retryAttemptIndex));
        } else {
          if (isTimeoutError(failed.errorMessage)) timeoutAttempts += 1;
          attempt++;
          retryAttemptIndex = attempt;
          delayMs = retryDelay(failed.errorMessage, retry, retryAttemptIndex);
        }
        retrying = true;
        retryEnded = false;
        this.#heard = true;
        send({type: 'auto_retry_start', attempt: retryAttemptIndex, maxAttempts: isUnreachableError(failed.errorMessage) ? retry.maxRetries : isTimeoutError(failed.errorMessage) ? Math.min(retry.maxRetries, MAX_TIMEOUT_RETRIES) : retry.maxRetries, delayMs, errorMessage: failed.errorMessage});
        run.retryWait = new AbortController();
        try {
          if (!this.#steering.some(row => role(row) === 'user')) await sleep(delayMs, run.retryWait.signal);
        } catch {
          if (run.stop || run.retryWait.signal.reason !== STEERED_WAIT) {
            send({type: 'auto_retry_end', success: false, finalError: 'Retry cancelled'});
            break;
          }
        } finally {
          run.retryWait = undefined;
        }
        // The input is already in the context; the next attempt continues from it.
        input = undefined;
      }
    } catch (error) {
      failure = {errorMessage: error instanceof Error ? error.message : String(error)} as AssistantMessage;
      if (!changed) send({type: 'agent_error', errorMessage: failure.errorMessage});
    } finally {
      clearSpeculative(true);
    }
    if (pendingTaken.length) {
      const uncommitted = pendingTaken.filter(message => !committedPending.has(message));
      if (uncommitted.length) this.#pending.unshift(...uncommitted);
    }
    if (changed) {
      // A call the check stopped gets its result, so the chat's context stays whole.
      const last = this.messages.findLast(isAssistant);
      for (const call of last ? toolCallsOf(last) : []) {
        if (answered.has(call.id) || this.messages.some(message => (message as ToolResultMessage).toolCallId === call.id)) continue;
        const result = toolResult(call, changed.message, true);
        await store.appendMessage(result);
        this.messages.push(result);
        this.#emit({type: 'message_end', message: result});
      }
      failure = {errorMessage: changed.message} as AssistantMessage;
      this.#emit({type: 'agent_error', errorMessage: changed.message});
    }

    if (this.suspension?.resolvedAt) {
      this.suspension = null;
      store.setSuspension(null);
    }
    // 12.10 item 6: a run that failed ends with its error reply in the transcript (one the loop never wrote, such as a
    // thrown failure, the output limit or a cancelled retry, is written now), so the turn reads its abort from it.
    if (failure && !run.stop && !written.has(failure)) {
      const model = options.model, message = {role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id, usage: zeroUsage(),
        stopReason: 'error', errorMessage: failure.errorMessage, timestamp: Date.now()} as unknown as AssistantMessage;
      await store.appendMessage({...message, completedAt: Date.now()} as AgentMessage);
      send({type: 'message_end', message});
    }
    if (run.stop === 'interrupt') {
      store.finishTurn(run.turnId, {filesChanged: collectFilesChanged(this.messages.slice(run.turnFrom)), interrupted: true});
      this.#emit({type: 'agent_end', messages: [], interrupted: true});
      return;
    }
    // The channel projection reads the run's messages. The chat's status and turn settle afterward.
    send({type: 'agent_end', messages: runMessages} as AgentEvent);
    // A turn the system stopped (archive, delete, shutdown) is finished too: what it changed is recorded, and what was
    // kept for it while it ran is let go. Its status is the stop's.
    if (run.stop === 'abort') {
      // A quit leaves the chat: its turn ends with a record of why, then its `finished` row, so the turn reads as one Aux's
      // quit stopped (abort reason `shutdown`) and the page says so, on the next load as at once.
      if (run.quit) await this.#closeQuit(run.turnId);
      store.finishTurn(run.turnId, {filesChanged: collectFilesChanged(this.messages.slice(run.turnFrom))});
    }
    if (!run.stop) {
      if (failure) {
        // The failed turn is finished as a clean one is, so its overview reads `interrupted` with the error (12.10).
        await this.#lifecycle('finished', run.turnId);
        store.finishTurn(run.turnId, {filesChanged: collectFilesChanged(this.messages.slice(run.turnFrom))});
        this.#setStatus('errored');
      } else {
        // So the next turn starts small: compact now when due; a failure here only means the next message tries again.
        try {
          const size = await compacting(), reason = size !== undefined && compactionDue(size, options.model, threshold());
          if (reason === 'overflow' || (reason === 'threshold' && !deferredCompaction)) await this.#compact(reason, run.controller.signal);
          else if (!reason && size !== undefined && !deferredCompaction) this.#precompute(size);
        } catch {}
        await this.#lifecycle('finished', run.turnId);
        // A Stop that came while the compaction ran is the turn's end, and the chat's status stays the stop's.
        store.finishTurn(run.turnId, {filesChanged: collectFilesChanged(this.messages.slice(run.turnFrom)), ...run.stop === 'interrupt' ? {interrupted: true as const} : {}});
        if (!run.stop) {
          this.#setStatus('idle');
          // Arm capped human-pause cache warmer and pre-expiry compaction hint timer while cache is warm.
          this.#warmer?.arm('human_pause');
          this.#armPreExpiryHint();
          // Notify post-turn warm-cache background hooks (e.g. skill review from tools-skills-lsp) using parent prefix.
          firePostTurnEnd();
        }
      }
    }
  }
}

export function collectFilesChanged(messages: readonly AgentMessage[]): unknown[] {
  const reported: {type: string; path: string}[] = [];
  for (const message of messages) {
    const changes = (message as {role?: string; details?: {filesChanged?: {type: string; path: string}[]}}).role === 'toolResult' ? (message as {details?: {filesChanged?: {type: string; path: string}[]}}).details?.filesChanged : undefined;
    reported.push(...changes ?? []);
  }
  return mergeFilesChanged(reported);
}

/** A chat store that remembers in memory (tests, and the engine benchmark). */
/** The files a stretch of messages read and changed, by their tools' `path` (the details of a compaction that folded in what a chat inherited). */
function filesOf(messages: readonly AgentMessage[]): {readFiles: string[]; modifiedFiles: string[]} {
  const readFiles = new Set<string>(), modifiedFiles = new Set<string>();
  for (const message of messages) for (const part of (message as {role?: string; content?: unknown}).role === 'assistant' ? (message as AssistantMessage).content : []) {
    if (part.type !== 'toolCall') continue;
    if (part.name === PATCH_TOOL_NAME) for (const file of patchPaths((part.arguments as {input?: unknown})?.input)) modifiedFiles.add(file);
    const file = (part.arguments as {path?: unknown; file_path?: unknown})?.path ?? (part.arguments as {file_path?: unknown})?.file_path;
    if (typeof file !== 'string') continue;
    if (part.name === 'read_file') readFiles.add(file);
    else if (part.name === 'write_file' || part.name === 'edit_file') modifiedFiles.add(file);
  }
  return {readFiles: [...readFiles], modifiedFiles: [...modifiedFiles]};
}

export function memoryChatStore() {
  const state = {rows: [] as StoredRow[], statuses: [] as ChatStatus[], queues: {queuedMessages: [] as AgentMessage[], steeringMessages: [] as AgentMessage[]}, suspension: null as Suspension | null,
    turns: [] as {turnId: string; finished?: {filesChanged: unknown[]}}[], summaries: undefined as SavedSummaries | undefined};
  const store: ChatStore = {
    appendMessage: row => void state.rows.push(structuredClone(row)),
    setStatus: status => void state.statuses.push(status),
    setQueues: queues => { state.queues = structuredClone(queues); },
    setSuspension: suspension => { state.suspension = structuredClone(suspension); },
    startTurn: turnId => void state.turns.push({turnId}),
    finishTurn: (turnId, result) => { state.turns.find(turn => turn.turnId === turnId)!.finished = result; },
    setSummaries: saved => { state.summaries = structuredClone(saved); },
  };
  return {store, state};
}
