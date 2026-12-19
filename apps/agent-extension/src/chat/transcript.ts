import type {CliRetry} from './composer/context-meter.ts';
import type {Frame, Message} from './messages.ts';
import {buildRows, type Row} from './rows.ts';
import {shared} from './share.ts';
import {applyFrame, clearStreamError, pendingReply, startStream, type StreamState} from './stream.ts';
import {isNamedCodexConnection} from './composer/models.ts';

const CLI_PROVIDERS = new Set([
  'openai-codex', 'claude-code', 'cursor-cli', 'cursor-sdk', 'grok-cli', 'opencode-cli',
  'muse-cli', 'droid-cli', 'fx-cli', 'pi-cli', 'kiro-cli', 'antigravity-cli', 'copilot-cli',
  'gemini-cli', 'local-agent-cli',
]);
const isCliProvider = (provider: string) => CLI_PROVIDERS.has(provider) || isNamedCodexConnection(provider);

export type Connection = {isReconnecting: boolean; since: number; lastError?: string};

export type TranscriptOptions = {
  now: number;
  connection?: Connection | undefined;
  waitingToolCallId?: string | undefined;
  startFrom?: number | undefined;
  cliRetry?: CliRetry | null | undefined;
  /** The chat's currently selected model: used to project a quiet pending handoff divider right after switching. */
  chatModel?: {provider: string; modelId: string} | undefined;
};

type SourceRow = Extract<Row, {type: 'user-message'}>;
const withAttachments = (rows: readonly Row[]): SourceRow[] =>
  rows.filter((row): row is SourceRow => row.type === 'user-message' && row.attachments.length > 0);

export type Transcript = {
  stream: StreamState;
  rows: readonly Row[];
  sourceRows: readonly SourceRow[];
  latestSourceRows: readonly SourceRow[];
  /** The rows of the messages before `sealed.count`, which no later event can change. */
  sealed: {count: number; rows: readonly Row[]; sourceRows: readonly SourceRow[]};
};

export const RECONNECT_GRACE_MS = 6_000;
const ROWS_COMPARED_WHILE_STREAMING = 8;

/** Where the latest turn starts: its user message, or the attachments entry just before that. */
function latestTurnStart(messages: readonly Message[]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role !== 'user' || message.metadata?.steer) continue;
    return messages[index - 1]?.role === 'user-message-metadata' ? index - 1 : index;
  }
  return 0;
}

function pendingHandoffRow(messages: readonly Message[], chatModel: {provider: string; modelId: string} | undefined): Extract<Row, {type: 'model-handoff'}> | undefined {
  if (!chatModel?.provider || !chatModel.modelId) return undefined;
  let lastAssistantIndex = -1;
  let from: {provider: string; modelId: string; failed: boolean} | undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role !== 'assistant') continue;
    const provider = typeof message.provider === 'string' ? message.provider : '';
    const modelId = typeof message.model === 'string' ? message.model : '';
    if (!provider || !modelId) continue;
    lastAssistantIndex = index;
    from = {provider, modelId, failed: message.stopReason === 'error'};
    break;
  }
  if (!from || (from.provider === chatModel.provider && from.modelId === chatModel.modelId)) return undefined;
  for (let index = messages.length - 1; index > lastAssistantIndex; index--) {
    const message = messages[index]!;
    if (message.role === 'model-handoff' && message.to.provider === chatModel.provider && message.to.modelId === chatModel.modelId) return undefined;
  }
  const mode = isCliProvider(from.provider) || isCliProvider(chatModel.provider) ? 'context-handoff' : 'model-switch';
  return {
    type: 'model-handoff',
    key: 'pending-model-handoff',
    from: {provider: from.provider, modelId: from.modelId},
    to: {provider: chatModel.provider, modelId: chatModel.modelId},
    mode,
    ...(from.failed ? {recoveredFromError: true} : {}),
    pending: true,
    timestamp: 0,
  };
}

function tailRows(stream: StreamState, options: TranscriptOptions): Row[] {
  const rows: Row[] = [];
  if (stream.compaction) rows.push({type: 'compacting', key: 'compacting', status: stream.compaction.status, summary: undefined});
  const {retry} = stream, cli = options.cliRetry;
  if (retry) rows.push({type: 'retrying', key: 'retrying', attempt: retry.attempt, maxAttempts: retry.maxAttempts, retryAt: undefined, errorMessage: retry.errorMessage});
  else if (cli) rows.push({type: 'retrying', key: 'retrying', attempt: cli.attempt, maxAttempts: cli.maxAttempts, retryAt: Date.parse(cli.retryAt ?? '') || undefined, errorMessage: cli.message});
  const {connection} = options;
  if (connection?.isReconnecting && options.now - connection.since >= RECONNECT_GRACE_MS) rows.push({type: 'reconnecting', key: 'reconnecting', lastError: connection.lastError});
  if (stream.error !== undefined) rows.push({type: 'error', key: 'error', message: stream.error});
  if (!stream.isStreaming) {
    const pending = pendingHandoffRow(stream.messages, options.chatModel);
    if (pending) rows.push(pending);
  }
  return rows;
}

function drawn(stream: StreamState, previous: Transcript | undefined, options: TranscriptOptions): Transcript {
  const {messages} = stream;
  const start = latestTurnStart(messages);
  const rowOptions = {waitingToolCallId: options.waitingToolCallId, startFrom: options.startFrom};
  let sealed = previous?.sealed ?? {count: 0, rows: [], sourceRows: []};
  // Messages only ever grow at the end, or are fetched afresh as new objects: checking the two ends of the
  // sealed part tells which, without walking a long chat on every event. A chat taken back to an earlier turn (Rewind,
  // Undo) can end inside the sealed part, its latest turn among the sealed rows: those are built again.
  const was = previous?.stream.messages;
  if (was && sealed.count > 0 && (start < sealed.count || was[0] !== messages[0] || was[sealed.count - 1] !== messages[sealed.count - 1])) sealed = {count: 0, rows: [], sourceRows: []};
  if (start > sealed.count) {
    // A new turn began: what was the latest turn is now finished and is built one last time.
    const finished = buildRows(messages.slice(sealed.count, start), {...rowOptions, isStreaming: false, isLatest: false});
    const finishedRows = shared(previous?.rows.slice(sealed.rows.length), finished);
    const newSources = withAttachments(finishedRows);
    sealed = {count: start, rows: [...sealed.rows, ...finishedRows], sourceRows: newSources.length ? [...sealed.sourceRows, ...newSources] : sealed.sourceRows};
  }
  // While a compaction runs the run is not shown as streaming (3.6).
  const isStreaming = stream.isStreaming && stream.compaction?.status !== 'running';
  const latest = [...buildRows(messages.slice(start), {...rowOptions, live: stream.live, cliAgents: stream.cliAgents, isStreaming, isLatest: true}), ...tailRows(stream, options)];
  const before = previous?.rows.slice(sealed.rows.length) ?? [];
  // While streaming only the last rows are compared; those before them are taken as they were (3.7).
  const settled = isStreaming ? Math.max(0, latest.length - ROWS_COMPARED_WHILE_STREAMING) : 0;
  const kept = latest.map((row, index) => (index < settled && before[index]?.key === row.key ? before[index]! : shared(before[index], row)));
  const rows = shared(previous?.rows, [...sealed.rows, ...kept]);
  if (previous && rows === previous.rows && stream === previous.stream && sealed.count === previous.sealed.count) return previous;
  const latestSourceRows = shared(previous?.latestSourceRows, withAttachments(kept));
  const sourceRows = previous && sealed.sourceRows === previous.sealed.sourceRows && latestSourceRows === previous.latestSourceRows
    ? previous.sourceRows : shared(previous?.sourceRows, [...sealed.sourceRows, ...latestSourceRows]);
  return {stream, rows, sealed, sourceRows, latestSourceRows};
}

/** A transcript of stored messages, with nothing streaming. */
export const openTranscript = (messages: readonly Message[], options: TranscriptOptions): Transcript => drawn(startStream(messages), undefined, options);

/** Reduce the whole socket batch in order before building the rows the screen will actually show. */
export function advance(transcript: Transcript, frames: Frame | Frame[], options: TranscriptOptions): Transcript {
  const stream = Array.isArray(frames) ? frames.reduce(applyFrame, transcript.stream) : applyFrame(transcript.stream, frames);
  return drawn(stream, transcript, options);
}

/** The transcript redrawn for the same stream: the clock moved, the connection changed, or the chat's suspension did. */
export const refreshed = (transcript: Transcript, options: TranscriptOptions): Transcript => drawn(transcript.stream, transcript, options);

/** The transcript with any stale stream error cleared and tail rows refreshed (e.g. after switching models). */
export const clearedError = (transcript: Transcript, options: TranscriptOptions): Transcript => drawn(clearStreamError(transcript.stream), transcript, options);

/** The transcript after its messages were fetched again (a run ended, an edit, a clear). The stream's state is kept.
 * Fetched messages are new objects: those equal to the ones shown keep their identity, so finished turns that did not
 * change stay built and only the rest is drawn again (3.7). */
export function reloaded(transcript: Transcript, messages: readonly Message[], options: TranscriptOptions): Transcript {
  const shown = transcript.stream.messages, kept = shared(shown, messages), {count} = transcript.sealed;
  const isSealedSame = kept.length >= count && kept.slice(0, count).every((message, index) => message === shown[index]);
  return drawn({...transcript.stream, messages: kept, live: pendingReply(transcript.stream.live, kept)}, isSealedSame ? transcript : {...transcript, sealed: {count: 0, rows: [], sourceRows: []}}, options);
}
