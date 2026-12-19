import {growAssistant, type LiveCliAgent} from '../../../shared/assistant-stream.ts';
import {isAbortText, messageKey, type AssistantMessage, type Frame, type Message} from './messages.ts';

/** Max characters retained per tool call's live streamed output buffer in the extension. */
const MAX_LIVE_OUTPUT_CHARS = 512 * 1024;

export type CommandOutputFrame = {
  op: 'commandOutput';
  protocolVersion?: 1;
  sessionId?: string;
  toolCallId: string;
  mode: 'append' | 'replace';
  data: string;
  totalBytes: number;
  truncated: boolean;
};

export type StreamFrame = Frame | CommandOutputFrame;

export type LiveCommandOutput = {
  data: string;
  totalBytes: number;
  truncated: boolean;
};

export type LiveToolUpdate = {
  toolName: string;
  output?: string;
  status?: string;
  progress?: {progress?: number; total?: number; message?: string};
  details?: Record<string, unknown>;
};

export type LiveTelemetry = {
  ttftMs?: number;
  elapsedMs?: number;
  outputTokens?: number;
  tokensPerSec?: number;
  costUsd?: number;
  estimated?: boolean;
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
};

export type StreamState = {
  cliAgents?: Readonly<Record<string, LiveCliAgent>> | undefined;
  /** Live command stdout/stderr buffers keyed by toolCallId (from CommandOutputHub or tool_execution_update). */
  commandOutputs?: Readonly<Record<string, LiveCommandOutput>> | undefined;
  /** Live progress/partial updates for non-subagent tools keyed by toolCallId. */
  toolUpdates?: Readonly<Record<string, LiveToolUpdate>> | undefined;
  /** Live turn performance & cost telemetry emitted by the engine on stream events. */
  telemetry?: LiveTelemetry | undefined;
  /** The chat's messages: those loaded, then those that ended on the stream. */
  messages: readonly Message[];
  /** The assistant message still arriving. */
  live: AssistantMessage | undefined;
  isStreaming: boolean;
  /** The last sequence number taken for each run; a frame that does not follow it is dropped. */
  sequences: Readonly<Record<string, number>>;
  retry: {attempt: number; maxAttempts: number; delayMs: number; errorMessage: string} | undefined;
  compaction: {status: 'running' | 'failed'; errorMessage?: string} | undefined;
  error: string | undefined;
  /** Counts runs that ended, so the page knows to fetch the turn list, row ids, runs and files again. */
  runsEnded: number;
};

export const startStream = (messages: readonly Message[]): StreamState => ({messages, live: undefined, isStreaming: false, sequences: {}, retry: undefined, compaction: undefined, error: undefined, runsEnded: 0});

/** Clears a stale stream error (e.g. after switching away from an unavailable/failed model). */
export const clearStreamError = (state: StreamState): StreamState => (state.error === undefined ? state : {...state, error: undefined});

/** A persisted assistant message is complete, even when replay or a checkpoint still carries its earlier deltas. */
export function pendingReply(live: AssistantMessage | null | undefined, messages: readonly Message[]): AssistantMessage | undefined {
  return live && !messages.some(message => message.role === 'assistant' && message.timestamp === live.timestamp) ? live : undefined;
}

const ended = (state: StreamState): StreamState => ({
  ...state,
  isStreaming: false,
  live: undefined,
  cliAgents: undefined,
  commandOutputs: undefined,
  toolUpdates: undefined,
  retry: undefined,
  compaction: state.compaction?.status === 'running' ? undefined : state.compaction,
  runsEnded: state.runsEnded + 1,
});

/** Returns true if any event frame in `frames` skips ahead past `last + 1` for its runId, indicating a forward
 * sequence gap that requires a resync/reconnect so the stream never freezes permanently. */
export function hasForwardSeqGap(state: StreamState, frames: readonly StreamFrame[]): boolean {
  const seqs: Record<string, number> = {...state.sequences};
  for (const frame of frames) {
    if (frame.op === 'snapshot') {
      for (const key of Object.keys(seqs)) delete seqs[key];
      if (frame.checkpoint.runId) seqs[frame.checkpoint.runId] = frame.checkpoint.seq;
      continue;
    }
    if (frame.op !== 'event') continue;
    const last = seqs[frame.runId];
    if (last !== undefined) {
      if (frame.seq > last + 1) return true;
      if (frame.seq <= last) continue;
    }
    seqs[frame.runId] = frame.seq;
  }
  return false;
}

function tailChars(text: string, max: number): {text: string; truncated: boolean} {
  if (text.length <= max) return {text, truncated: false};
  return {text: text.slice(text.length - max), truncated: true};
}

export function applyCommandOutput(
  current: Readonly<Record<string, LiveCommandOutput>> | undefined,
  frame: CommandOutputFrame,
): Readonly<Record<string, LiveCommandOutput>> {
  const prev = current?.[frame.toolCallId];
  const combined = frame.mode === 'replace' ? frame.data : `${prev?.data ?? ''}${frame.data}`;
  const trimmed = tailChars(combined, MAX_LIVE_OUTPUT_CHARS);
  const next: LiveCommandOutput = {
    data: trimmed.text,
    totalBytes: Math.max(frame.totalBytes, trimmed.text.length),
    truncated: frame.truncated || trimmed.truncated || (frame.mode === 'append' && Boolean(prev?.truncated)),
  };
  if (prev && prev.data === next.data && prev.totalBytes === next.totalBytes && prev.truncated === next.truncated) {
    return current!;
  }
  return {...current, [frame.toolCallId]: next};
}

function readTelemetry(value: unknown): LiveTelemetry | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const out: LiveTelemetry = {};
  if (typeof raw.ttftMs === 'number' && Number.isFinite(raw.ttftMs)) out.ttftMs = raw.ttftMs;
  if (typeof raw.elapsedMs === 'number' && Number.isFinite(raw.elapsedMs)) out.elapsedMs = raw.elapsedMs;
  if (typeof raw.outputTokens === 'number' && Number.isFinite(raw.outputTokens)) out.outputTokens = raw.outputTokens;
  if (typeof raw.tokensPerSec === 'number' && Number.isFinite(raw.tokensPerSec)) out.tokensPerSec = raw.tokensPerSec;
  if (typeof raw.costUsd === 'number' && Number.isFinite(raw.costUsd)) out.costUsd = raw.costUsd;
  if (typeof raw.estimated === 'boolean') out.estimated = raw.estimated;
  if (typeof raw.inputTokens === 'number' && Number.isFinite(raw.inputTokens)) out.inputTokens = raw.inputTokens;
  if (typeof raw.cacheReadTokens === 'number' && Number.isFinite(raw.cacheReadTokens)) out.cacheReadTokens = raw.cacheReadTokens;
  if (typeof raw.cacheWriteTokens === 'number' && Number.isFinite(raw.cacheWriteTokens)) out.cacheWriteTokens = raw.cacheWriteTokens;
  return Object.keys(out).length ? out : undefined;
}

function mergeTelemetry(prev: LiveTelemetry | undefined, next: LiveTelemetry | undefined): LiveTelemetry | undefined {
  if (!next) return prev;
  if (!prev) return next;
  const merged = {...prev, ...next};
  if (
    merged.ttftMs === prev.ttftMs
    && merged.elapsedMs === prev.elapsedMs
    && merged.outputTokens === prev.outputTokens
    && merged.tokensPerSec === prev.tokensPerSec
    && merged.costUsd === prev.costUsd
    && merged.estimated === prev.estimated
    && merged.inputTokens === prev.inputTokens
    && merged.cacheReadTokens === prev.cacheReadTokens
    && merged.cacheWriteTokens === prev.cacheWriteTokens
  ) return prev;
  return merged;
}

function omitKey<T>(map: Readonly<Record<string, T>> | undefined, key: string): Readonly<Record<string, T>> | undefined {
  if (!map || !(key in map)) return map;
  const remaining = {...map};
  delete remaining[key];
  return Object.keys(remaining).length ? remaining : undefined;
}

function partialContentText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  let text = '';
  for (const block of content) {
    if (block && typeof block === 'object' && (block as {type?: unknown}).type === 'text' && typeof (block as {text?: unknown}).text === 'string') {
      text += (block as {text: string}).text;
    }
  }
  return text;
}

export function applyFrame(state: StreamState, frame: StreamFrame): StreamState {
  if (frame.op === 'commandOutput') {
    const commandOutputs = applyCommandOutput(state.commandOutputs, frame);
    return commandOutputs === state.commandOutputs ? state : {...state, commandOutputs};
  }
  if (frame.op === 'ready') {
    // The daemon says no run is live: a run the page thought was going has ended.
    if (state.isStreaming === frame.running) return state;
    return frame.running ? {...state, isStreaming: true, error: undefined} : ended(state);
  }
  if (frame.op === 'resync') return state;
  if (frame.op === 'snapshot') {
    const {runId, seq, live} = frame.checkpoint;
    const saved = frame.rows.map(row => row.msg);
    // A truncated tail cannot replace earlier pages the reader already loaded.
    const first = saved.length ? state.messages.findIndex(message => messageKey(message) === messageKey(saved[0]!)) : -1;
    const prefix = frame.truncated ? state.messages.slice(0, first < 0 ? state.messages.length : first) : [];
    const keys = new Set(saved.map(messageKey));
    const messages = [...prefix.filter(message => !keys.has(messageKey(message))), ...saved];
    const lastRunId = Object.keys(state.sequences)[0];
    const sameRun = Boolean(runId && runId === lastRunId);
    return {
      ...state,
      messages,
      live: pendingReply(live, messages),
      sequences: runId ? {[runId]: seq} : {},
      retry: frame.checkpoint.retry,
      compaction: frame.checkpoint.compaction,
      cliAgents: frame.checkpoint.cliAgents,
      commandOutputs: sameRun ? state.commandOutputs : undefined,
      toolUpdates: sameRun ? state.toolUpdates : undefined,
    };
  }
  const last = state.sequences[frame.runId];
  if (last !== undefined && frame.seq !== last + 1) return state;
  const taken: StreamState = {
    ...state,
    sequences: {...state.sequences, [frame.runId]: frame.seq},
  };
  const {event} = frame;
  const eventTelemetry = readTelemetry((event as {telemetry?: unknown}).telemetry);
  switch (event.type) {
    case 'agent_start':
      return {...taken, isStreaming: true, retry: undefined, compaction: undefined, error: undefined, telemetry: undefined, commandOutputs: undefined, toolUpdates: undefined};
    case 'message_start':
      // Every other kind of message is followed at once by its message_end, which is what adds it.
      return event.message.role === 'assistant' ? {...taken, live: pendingReply(event.message, state.messages), ...(eventTelemetry ? {telemetry: mergeTelemetry(state.telemetry, eventTelemetry)} : {})} : taken;
    case 'message_update': {
      const deltaTelemetry = eventTelemetry ?? readTelemetry((event.assistantMessageEvent as {telemetry?: unknown}).telemetry);
      const telemetry = mergeTelemetry(state.telemetry, deltaTelemetry);
      if (!state.live) return telemetry === state.telemetry ? taken : {...taken, telemetry};
      const live = growAssistant(state.live, event.assistantMessageEvent);
      return live === state.live && telemetry === state.telemetry ? taken : {...taken, live, ...(telemetry !== state.telemetry ? {telemetry} : {})};
    }
    case 'tool_execution_update': {
      const partial = event.partialResult as {content?: unknown; details?: Record<string, unknown>} | undefined;
      const details = partial?.details && typeof partial.details === 'object' ? partial.details : undefined;
      const cliAgent = details?.cliAgent as LiveCliAgent['cliAgent'] | undefined;
      if (event.toolName === 'subagent' && event.toolCallId && event.args && cliAgent) {
        return {...taken, cliAgents: {...state.cliAgents, [event.toolCallId]: {args: event.args, cliAgent}}};
      }
      if (!event.toolCallId) return taken;
      const toolName = event.toolName ?? 'tool';
      let commandOutputs = state.commandOutputs;
      let outputText = state.toolUpdates?.[event.toolCallId]?.output;
      const outputDelta = typeof details?.outputDelta === 'string' ? details.outputDelta : undefined;
      const cumulative = typeof details?.output === 'string' ? details.output : undefined;
      const contentText = partialContentText(partial?.content);
      const deferred = details?.outputDeferred === true;

      if (!deferred) {
        if (outputDelta) {
          const prevBytes = commandOutputs?.[event.toolCallId]?.totalBytes ?? 0;
          commandOutputs = applyCommandOutput(commandOutputs, {
            op: 'commandOutput',
            toolCallId: event.toolCallId,
            mode: 'append',
            data: outputDelta,
            totalBytes: prevBytes + outputDelta.length,
            truncated: false,
          });
          outputText = commandOutputs[event.toolCallId]?.data;
        } else if (cumulative !== undefined) {
          commandOutputs = applyCommandOutput(commandOutputs, {
            op: 'commandOutput',
            toolCallId: event.toolCallId,
            mode: 'replace',
            data: cumulative,
            totalBytes: cumulative.length,
            truncated: false,
          });
          outputText = commandOutputs[event.toolCallId]?.data;
        } else if (contentText) {
          commandOutputs = applyCommandOutput(commandOutputs, {
            op: 'commandOutput',
            toolCallId: event.toolCallId,
            mode: 'replace',
            data: contentText,
            totalBytes: contentText.length,
            truncated: false,
          });
          outputText = commandOutputs[event.toolCallId]?.data;
        }
      }

      const rawProgress = details?.mcpProgress && typeof details.mcpProgress === 'object'
        ? details.mcpProgress as {progress?: unknown; total?: unknown; message?: unknown}
        : undefined;
      const progress = rawProgress ? {
        ...(typeof rawProgress.progress === 'number' ? {progress: rawProgress.progress} : {}),
        ...(typeof rawProgress.total === 'number' ? {total: rawProgress.total} : {}),
        ...(typeof rawProgress.message === 'string' ? {message: rawProgress.message} : {}),
      } : state.toolUpdates?.[event.toolCallId]?.progress;
      const status = typeof details?.status === 'string'
        ? details.status
        : progress?.message ?? state.toolUpdates?.[event.toolCallId]?.status;

      const nextUpdate: LiveToolUpdate = {
        toolName,
        ...(outputText !== undefined ? {output: outputText} : {}),
        ...(status !== undefined ? {status} : {}),
        ...(progress !== undefined ? {progress} : {}),
        ...(details ? {details} : {}),
      };
      return {
        ...taken,
        ...(commandOutputs !== state.commandOutputs ? {commandOutputs} : {}),
        toolUpdates: {...state.toolUpdates, [event.toolCallId]: nextUpdate},
      };
    }
    case 'message_end': {
      const {message} = event;
      // A steering message is dropped in favour of its delivered user message (3.1a).
      const steerId = message.role === 'user' && message.metadata?.steer ? message.metadata.steeringMessageId : undefined;
      const kept = steerId === undefined ? state.messages : state.messages.filter(earlier => !(earlier.role === 'steering' && earlier.id === steerId));
      // The initial snapshot can already contain messages replayed when the socket connects.
      const at = kept.findIndex(earlier => messageKey(earlier) === messageKey(message));
      const messages = at < 0 ? [...kept, message] : kept.map((earlier, index) => index === at ? message : earlier);
      let cliAgents = state.cliAgents;
      let commandOutputs = state.commandOutputs;
      let toolUpdates = state.toolUpdates;
      if (message.role === 'toolResult') {
        if (cliAgents?.[message.toolCallId]) {
          const remaining = {...cliAgents};
          delete remaining[message.toolCallId];
          cliAgents = remaining;
        }
        commandOutputs = omitKey(commandOutputs, message.toolCallId);
        toolUpdates = omitKey(toolUpdates, message.toolCallId);
      }
      const messageTelemetry = message.role === 'assistant'
        ? mergeTelemetry(eventTelemetry, readTelemetry((message as AssistantMessage & {auxTelemetry?: unknown}).auxTelemetry))
        : eventTelemetry;
      const telemetry = mergeTelemetry(state.telemetry, messageTelemetry);
      return {
        ...taken,
        messages,
        cliAgents,
        commandOutputs,
        toolUpdates,
        telemetry,
        live: message.role === 'assistant' ? undefined : state.live,
      };
    }
    case 'auto_retry_start':
      return {...taken, retry: {attempt: event.attempt, maxAttempts: event.maxAttempts, delayMs: event.delayMs, errorMessage: event.errorMessage}};
    case 'auto_retry_end':
      return {...taken, retry: undefined};
    case 'auto_compaction_start':
      return {...taken, compaction: {status: 'running'}};
    case 'auto_compaction_end':
      // A failed compaction leaves no message: this is the only place it is known from.
      return {...taken, compaction: event.errorMessage ? {status: 'failed', errorMessage: event.errorMessage} : undefined};
    case 'agent_end':
      return ended(taken);
    case 'agent_error':
      return {...ended(taken), error: isAbortText(event.errorMessage) ? undefined : event.errorMessage};
    default:
      // tool_execution_*, turn_start, turn_end, and anything the loop adds later.
      return eventTelemetry ? {...taken, telemetry: mergeTelemetry(state.telemetry, eventTelemetry)} : taken;
  }
}
