import {createHash, randomUUID} from 'node:crypto';
import type {WebSocket} from 'ws';
import type {AgentServer} from '../engine/server.ts';
import type {AssistantMessageEvent} from '@earendil-works/pi-ai';
import {growAssistant, partialArguments, type AssistantDelta, type AssistantMessage as LiveReply, type StreamCheckpoint, type LiveCliAgent} from '../../../shared/assistant-stream.ts';
import {encodeAssistantEvent} from '../engine/wire.ts';
import type {Daemon} from '../daemon.ts';
import {registerSocketHeartbeat, sendOrDrop} from '../server/event-socket.ts';
import {DurableCommandLedger, type CommandEntry} from './agent-chat-ledger.ts';
import {createCommandOutputHub, type CommandOutputHub} from '../engine/command-output-hub.ts';
import {cliStatus} from '../aux-modules.ts';
import type {SocketRoute} from './index.ts';

const PROTOCOL = {protocolVersion: 1} as const;
export const REPLAY_FRAMES = 2048, REPLAY_BYTES = 4 * 1024 * 1024, SEEN_COMMANDS = 128, LEDGER_CHATS = 256;
const STOPPED_BEFORE_COMPLETING = 'This task stopped before completing. Check the pending message and attachments, then retry after checking its model, tools and selected page.';

type Message = {role?: string; timestamp?: unknown; [field: string]: unknown};
const matchesPrompt = (commandId: string, fingerprint: string) => (message: {role?: string; metadata?: unknown}): boolean => {
  const command = (message.metadata as {auxCommand?: {id?: string; fingerprint?: string}} | undefined)?.auxCommand;
  return message.role === 'user' && command?.id === commandId && command.fingerprint === fingerprint;
};
type ProviderInvocation = {generation: string; provider: string; modelId: string; prefix: string; name: string};
export type Command = {type: 'prompt'; message: Message | Message[]; providerInvocations?: ProviderInvocation[]} | {type: 'queue'; message: Message | Message[]}
  | {type: 'steer'; message: Message | Message[]; interrupt?: boolean; fromQueue?: boolean}
  | {type: 'continue'} | {type: 'interrupt'; turnId?: string}
  | {type: 'subscribe_output'; toolCallId: string} | {type: 'unsubscribe_output'; toolCallId?: string};

type TranscriptRow = {id: string; msg: Message};
export type ChatSnapshot = {turnId: string | null; status: string; lastMessageId: string | null; truncated: boolean; rows: TranscriptRow[]};
const SNAPSHOT_ROWS = 64, SNAPSHOT_BYTES = 64 * 1024;
const publicMessage = (message: Message): Message => {
  const metadata = message.metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) || !('auxCommand' in metadata)) return message;
  const {auxCommand: _private, ...kept} = metadata as Record<string, unknown>;
  const {metadata: _old, ...rest} = message;
  return Object.keys(kept).length ? {...rest, metadata: kept} : rest;
};
const publicEvent = (event: {type?: string}) => {
  const value = event as {type?: string; message?: Message; messages?: Message[]; assistantMessageEvent?: AssistantMessageEvent; telemetry?: unknown};
  if (value.type === 'message_update' && value.assistantMessageEvent) {
    return {
      type: value.type,
      assistantMessageEvent: encodeAssistantEvent(value.assistantMessageEvent),
      ...(value.telemetry !== undefined ? {telemetry: value.telemetry} : {}),
    };
  }
  if (value.message?.role === 'user') return {...value, message: publicMessage(value.message)};
  if (Array.isArray(value.messages)) return {...value, messages: value.messages.map(message => message.role === 'user' ? publicMessage(message) : message)};
  return event;
};
/** A compact persisted baseline; older clients may ignore it and reload through sessions.messages. */
export function compactSnapshot(rows: TranscriptRow[], turnId: string | null, status: string, truncated = false): ChatSnapshot {
  const kept: TranscriptRow[] = [];
  let bytes = 0;
  for (let index = rows.length - 1; index >= 0 && kept.length < SNAPSHOT_ROWS; index--) {
    const row = rows[index]!, size = Buffer.byteLength(JSON.stringify(row));
    if (bytes + size > SNAPSHOT_BYTES) break;
    bytes += size;
    kept.unshift({id: row.id, msg: publicMessage(row.msg)});
  }
  return {turnId, status, lastMessageId: rows.at(-1)?.id ?? null, truncated: truncated || kept.length < rows.length, rows: kept};
}

/** The frames a reconnecting page is owed: the latest run's, within the frame and byte limits. */
export class ReplayBuffer {
  #ring: ({runId: string; seq: number; text: string; bytes: number} | undefined)[] = [];
  #head = 0;
  #size = 0;
  #bytes = 0;
  readonly limit: number;
  readonly maxBytes: number;
  constructor(limit = REPLAY_FRAMES, maxBytes = REPLAY_BYTES) {
    this.limit = limit;
    this.maxBytes = maxBytes;
  }
  append(runId: string, seq: number, text: string) {
    const bytes = text.length * 2;
    if (bytes > this.maxBytes || this.limit <= 0) return this.clear();
    while (this.#size > 0 && (this.#size >= this.limit || this.#bytes + bytes > this.maxBytes)) {
      const oldest = this.#ring[this.#head]!;
      this.#ring[this.#head] = undefined;
      this.#head = (this.#head + 1) % this.limit;
      this.#size--;
      this.#bytes -= oldest.bytes;
    }
    const slot = (this.#head + this.#size) % this.limit;
    this.#ring[slot] = {runId, seq, text, bytes};
    this.#size++;
    this.#bytes += bytes;
  }
  clear() {
    this.#ring.length = 0;
    this.#head = 0;
    this.#size = 0;
    this.#bytes = 0;
  }
  /** The frames of `runId` still held, oldest first. */
  of(runId: string | null) {
    if (!runId || this.#size === 0) return [];
    const out: string[] = [];
    for (let i = 0; i < this.#size; i++) {
      const frame = this.#ring[(this.#head + i) % this.limit]!;
      if (frame.runId === runId) out.push(frame.text);
    }
    return out;
  }
  since(runId: string, afterSeq: number) {
    let firstSeq = -1, lastSeq = -1;
    const texts: string[] = [];
    for (let i = 0; i < this.#size; i++) {
      const frame = this.#ring[(this.#head + i) % this.limit]!;
      if (frame.runId !== runId) continue;
      if (firstSeq === -1) firstSeq = frame.seq;
      lastSeq = frame.seq;
      if (frame.seq > afterSeq) texts.push(frame.text);
    }
    return {gap: firstSeq === -1 || firstSeq > afterSeq + 1 || lastSeq < afterSeq, texts};
  }
}

/** The recent command ids of a chat, each with its payload's sha256 and its answer: a resend is not run again but gets
 * that answer, once there is one. An id whose answer is an `error` is forgotten, so sending it again runs it again: a
 * refused command took nothing, and the phone's outbox sends the same id again after "already running". A reused id with
 * another payload is refused. */
export class CommandLedger {
  #seen = new Map<string, {fingerprint: string; reply: Promise<object>}>();
  register(commandId: string, fingerprint: string, answer: () => Promise<object>): {kind: 'new' | 'duplicate'; reply: Promise<object>} | {kind: 'conflict'} {
    const seen = this.#seen.get(commandId);
    if (seen) return seen.fingerprint === fingerprint ? {kind: 'duplicate', reply: seen.reply} : {kind: 'conflict'};
    const reply = answer();
    this.#seen.set(commandId, {fingerprint, reply});
    if (this.#seen.size > SEEN_COMMANDS) this.#seen.delete(this.#seen.keys().next().value!);
    void reply.then(answered => {
      if ((answered as {op?: string}).op === 'error' && this.#seen.get(commandId)?.reply === reply) this.#seen.delete(commandId);
    });
    return {kind: 'new', reply};
  }
}

const commandFingerprint = (command: Command) => createHash('sha256').update(JSON.stringify(command)).digest('hex');

/** One chat's stream: its sockets, its run's id and sequence, its replay buffer and its command ledger. */
type Run = Omit<StreamCheckpoint, 'cliAgents'> & {cliAgents: Map<string, LiveCliAgent>};
const emptyRun = (runId: string | null): Run => ({runId, seq: 0, live: null, cliAgents: new Map()});
type CheckpointEvent =
  | {type: 'message_start' | 'message_end'; message?: Message}
  | {type: 'message_update'; assistantMessageEvent?: AssistantDelta}
  | ({type: 'auto_retry_start'} & NonNullable<StreamCheckpoint['retry']>)
  | {type: 'auto_retry_end' | 'auto_compaction_start'}
  | {type: 'auto_compaction_end'; errorMessage?: string}
  | {type: 'tool_execution_update'; toolName: string; toolCallId: string; args: LiveCliAgent['args']; partialResult?: {details?: {cliAgent?: LiveCliAgent['cliAgent']}}};

function checkpointFor(run: Run): StreamCheckpoint {
  const checkpoint: StreamCheckpoint = {...run, cliAgents: Object.fromEntries(run.cliAgents)};
  if (checkpoint.live) checkpoint.live = {...checkpoint.live, content: checkpoint.live.content.map(block => {
    if (block.type !== 'toolCall' || block.partialJson === undefined) return block;
    return {...block, arguments: partialArguments(block.partialJson) ?? block.arguments};
  })};
  return checkpoint;
}

function updateCheckpoint(run: Run, update: CheckpointEvent) {
  if (update.type === 'message_start' && update.message?.role === 'assistant') {
    // A provider may keep mutating the message it handed us. Only wire events may advance this baseline.
    run.live = structuredClone(update.message) as LiveReply;
  } else if (update.type === 'message_update' && update.assistantMessageEvent && run.live) {
    run.live = growAssistant(run.live, update.assistantMessageEvent, {parseToolArguments: false});
  } else if (update.type === 'message_end' && update.message?.role === 'assistant') {
    run.live = null;
  } else if (update.type === 'auto_retry_start') {
    run.retry = {attempt: update.attempt, maxAttempts: update.maxAttempts, delayMs: update.delayMs, errorMessage: update.errorMessage};
  } else if (update.type === 'auto_retry_end') {
    delete run.retry;
  } else if (update.type === 'auto_compaction_start') {
    run.compaction = {status: 'running'};
  } else if (update.type === 'auto_compaction_end') {
    if (update.errorMessage) run.compaction = {status: 'failed', errorMessage: update.errorMessage};
    else delete run.compaction;
  } else if (update.type === 'tool_execution_update' && update.toolName === 'subagent' && update.toolCallId && update.partialResult?.details?.cliAgent) {
    run.cliAgents.set(update.toolCallId, {args: update.args, cliAgent: update.partialResult.details.cliAgent});
  } else if (update.type === 'message_end' && update.message?.role === 'toolResult' && typeof update.message.toolCallId === 'string') {
    const details = update.message.details as {status?: unknown} | undefined;
    if (details?.status !== 'running') run.cliAgents.delete(update.message.toolCallId);
  }
}

type Stream = {sockets: Set<WebSocket>; opening: Map<WebSocket, string[]>; inFlight: Set<string>; run: Run; replay: ReplayBuffer};
const COMMAND_OUTPUT_TOOLS = new Set(['bash', 'bg_start', 'bash_interact', 'shell', 'command_execution', 'exec', 'terminal', 'run_command']);

/** What a command runs on: the daemon's agent server and Aux's chat store (namespaces/agent-server.ts, chat-stores.ts). */
export interface Engine {
  chat(accountId: number, sessionId: string): {status?: string; model?: unknown} | undefined;
  isRunning(accountId: number, sessionId: string): boolean;
  latestTurn?(accountId: number, sessionId: string): {turnId: string; finishedAt?: Date | null} | undefined;
  hasWorktreeSetup?(accountId: number, sessionId: string, worktreeCommandId: string): Promise<boolean>;
  promptCommitted?(accountId: number, sessionId: string, commandId: string, fingerprint: string): Promise<boolean>;
  beginCommitted?(accountId: number, sessionId: string, message: Message, beforeStart: (() => void) | undefined, matches: ReturnType<typeof matchesPrompt>): Promise<unknown>;
  snapshot?(accountId: number, sessionId: string): Promise<ChatSnapshot>;
  /** The chat's coding-CLI status, if it has one (cli-status.mjs). */
  cliStatus?(sessionId: string): object | null;
  begin(accountId: number, sessionId: string, message: Message, beforeStart?: () => void): Promise<unknown>;
  steer(accountId: number, sessionId: string, message: Message): Promise<unknown>;
  interruptSteer(accountId: number, sessionId: string, message: Message): Promise<unknown>;
  queue(accountId: number, sessionId: string, message: Message): Promise<unknown>;
  /** Takes a queued message out of the queue (sending a queued message now steers it); whether it was there. */
  unqueue(accountId: number, sessionId: string, message: Message): Promise<boolean>;
  steerQueued(accountId: number, sessionId: string, timestamp: number): Promise<void>;
  continue(accountId: number, sessionId: string): Promise<unknown>;
  interrupt(accountId: number, sessionId: string): Promise<unknown>;
}

/** The streams of one daemon, fed by the engine's events (`session:event` on the bus). */
export function createChatStreams(engine: Engine, durable?: DurableCommandLedger, outputHub: CommandOutputHub = createCommandOutputHub()) {
  const streams = new Map<string, Stream>();
  const key = (accountId: number, sessionId: string) => `${accountId}:${sessionId}`;
  const streamOf = (accountId: number, sessionId: string) => {
    let stream = streams.get(key(accountId, sessionId));
    if (!stream) streams.set(key(accountId, sessionId), stream = {sockets: new Set(), opening: new Map(), inFlight: new Set(), run: emptyRun(null), replay: new ReplayBuffer()});
    return stream;
  };
  // A chat's command ledger outlives its stream, which goes once nothing is attached or running: a page that lost its
  // socket sends a command again on the next one, and must get the first send's answer, not a second run.
  const ledgers = new Map<string, CommandLedger>();
  const ledgerOf = (accountId: number, sessionId: string) => {
    const id = key(accountId, sessionId), ledger = ledgers.get(id) ?? new CommandLedger();
    ledgers.delete(id);
    ledgers.set(id, ledger);
    if (ledgers.size > LEDGER_CHATS) ledgers.delete(ledgers.keys().next().value!);
    return ledger;
  };
  /** A stream with no socket and no run is forgotten. */
  const release = (accountId: number, sessionId: string) => {
    const stream = streams.get(key(accountId, sessionId));
    if (stream && !stream.sockets.size && !stream.run.runId && !stream.inFlight.size) streams.delete(key(accountId, sessionId));
  };
  const send = (stream: Stream, socket: WebSocket, frame: object | string) => {
    if (sendOrDrop(socket, frame)) return true;
    stream.sockets.delete(socket);
    return false;
  };
  /** A frame to every socket on the chat; one still opening gets it after what it is owed. */
  const fanOut = (stream: Stream, frame: string) => {
    for (const socket of stream.sockets) {
      const opening = stream.opening.get(socket);
      if (opening) opening.push(frame);
      else send(stream, socket, frame);
    }
  };

  /** One agent event: numbered within its run, kept for replay, sent to every socket on the chat. */
  function publish(accountId: number, sessionId: string, event: {type?: string}) {
    // Route live command stdout/stderr through CommandOutputHub so collapsed shell output never bloats the main stream.
    const updateEv = event as {type?: string; toolName?: string; toolCallId?: string; partialResult?: {content?: unknown; details?: {outputDelta?: unknown; output?: unknown; cliAgent?: unknown}}};
    let forwardEvent: {type?: string} = event;
    const details = updateEv.partialResult?.details;
    const isCommandOutputUpdate = updateEv.type === 'tool_execution_update'
      && typeof updateEv.toolCallId === 'string' && updateEv.toolCallId.length > 0
      && !details?.cliAgent
      && (typeof details?.outputDelta === 'string'
        || typeof details?.output === 'string'
        || COMMAND_OUTPUT_TOOLS.has(updateEv.toolName ?? ''));
    if (isCommandOutputUpdate) {
      const toolCallId = updateEv.toolCallId!;
      const delta = details?.outputDelta;
      const cumulative = details?.output;
      let contentChars = 0;
      if (typeof delta === 'string' && delta.length > 0) {
        outputHub.append(accountId, sessionId, toolCallId, delta);
      } else if (typeof cumulative === 'string') {
        outputHub.replace(accountId, sessionId, toolCallId, cumulative);
      } else if (Array.isArray(updateEv.partialResult?.content)) {
        const parts = updateEv.partialResult!.content as Array<{type?: string; text?: string}>;
        let full = '';
        for (const p of parts) {
          if (p?.type === 'text' && typeof p.text === 'string') full += p.text;
        }
        contentChars = full.length;
        if (full) outputHub.replace(accountId, sessionId, toolCallId, full);
      }
      // Keep main chat socket & replay buffer lean when command output is large (> 4 KiB): expanded cards subscribe via outputHub.
      // Check known string lengths first so large cumulative bash outputs avoid full JSON.stringify on every chunk.
      const lowerBound = Math.max(
        typeof cumulative === 'string' ? cumulative.length : 0,
        typeof delta === 'string' ? delta.length : 0,
        contentChars,
      );
      const serializedSize = !updateEv.partialResult ? 0
        : lowerBound > 4096 ? lowerBound
        : Buffer.byteLength(JSON.stringify(updateEv.partialResult));
      if (serializedSize > 4096) {
        const snap = outputHub.snapshot(accountId, sessionId, toolCallId);
        forwardEvent = {
          ...event,
          partialResult: {
            content: [],
            details: {outputDeferred: true, totalBytes: snap?.totalBytes ?? serializedSize, truncated: snap?.truncated ?? false},
          },
        } as unknown as {type?: string};
      }
    }
    const stream = streamOf(accountId, sessionId);
    const hadRun = Boolean(stream.run.runId);
    if (!hadRun) {
      stream.run = emptyRun(randomUUID());
      stream.replay.clear();
    }
    const frame = {op: 'event', ...PROTOCOL, runId: stream.run.runId, seq: ++stream.run.seq, event: publicEvent(forwardEvent)}, text = JSON.stringify(frame);
    updateCheckpoint(stream.run, frame.event as CheckpointEvent);
    stream.replay.append(frame.runId!, frame.seq, text);
    fanOut(stream, text);
    // Keep the active run open across `agent_error` so trailing `message_end` and `agent_end` stay in the same runId
    // and never wipe the replay buffer; close immediately only on `agent_end` or a standalone idle `agent_error`.
    if (event.type === 'agent_end' || (event.type === 'agent_error' && !hadRun && !engine.isRunning(accountId, sessionId))) {
      stream.run = emptyRun(null);
      release(accountId, sessionId);
    }
  }

  /** A page opened the stream: `ready`, the CLI's status, the stopped-run error, then the live run's frames so far. */
  async function attach(socket: WebSocket, accountId: number, sessionId: string, cursor?: {runId: string; afterSeq: number}, checkpointRequested = false): Promise<boolean> {
    const chat = engine.chat(accountId, sessionId);
    if (!chat) {
      sendOrDrop(socket, {op: 'error', ...PROTOCOL, message: `Session not found: ${sessionId}`});
      socket.close(1008, 'Session not found');
      return false;
    }
    const stream = streamOf(accountId, sessionId), live = engine.isRunning(accountId, sessionId);
    stream.sockets.add(socket);
    const opening: string[] = [];
    stream.opening.set(socket, opening);
    let attached = false;
    try {
      if (!send(stream, socket, {op: 'ready', ...PROTOCOL, sessionId, running: live || chat.status === 'running'})) return false;
      const status = engine.cliStatus?.(sessionId);
      if (status && !send(stream, socket, {op: 'cliStatus', ...PROTOCOL, sessionId, status})) return false;
      if (chat.status === 'errored' && !live && !send(stream, socket, {op: 'error', ...PROTOCOL, message: STOPPED_BEFORE_COMPLETING})) return false;
      const runId = stream.run.runId, replay = live && runId ? stream.replay.since(runId, cursor?.runId === runId ? cursor.afterSeq : 0) : undefined;
      // An old cursor after daemon restart or after a run ended cannot be replayed from this process's memory.
      const repair = cursor ? !live || !runId || cursor.runId !== runId || !!replay?.gap : !!(live && runId && replay?.gap);
      // Capture the cursor and live state together before awaiting the persisted tail. Later events queue in opening.
      const checkpoint = repair && checkpointRequested && engine.snapshot ? checkpointFor(stream.run) : undefined;
      if (repair) {
        if (!send(stream, socket, {op: 'resync', ...PROTOCOL, reason: 'replay-gap'})) return false;
        if (engine.snapshot) {
          const snapshot = await engine.snapshot(accountId, sessionId);
          if (!send(stream, socket, {op: 'snapshot', ...PROTOCOL, sessionId, ...snapshot, ...(checkpoint && {checkpoint})})) return false;
        }
      }
      for (const text of checkpoint ? [] : replay?.texts ?? []) if (!send(stream, socket, text)) return false;
      for (const frame of opening) if (!send(stream, socket, frame)) return false;
      attached = socket.readyState === 1;
      return attached;
    } finally {
      stream.opening.delete(socket);
      if (!attached) detach(socket, accountId, sessionId);
    }
  }

  function detach(socket: WebSocket, accountId: number, sessionId: string) {
    outputHub.detachSocket(socket);
    const stream = streams.get(key(accountId, sessionId));
    stream?.sockets.delete(socket);
    stream?.opening.delete(socket);
    release(accountId, sessionId);
  }

  const oneMessage = (command: Extract<Command, {type: 'prompt' | 'queue' | 'steer'}>) => {
    const messages = Array.isArray(command.message) ? command.message : [command.message];
    const [attachments, user] = messages;
    // Keep the user and the attachments together in the durable command row and in the queue.
    if (messages.length === 2 && attachments?.role === 'user-message-metadata' && Array.isArray(attachments.attachments) && user?.role === 'user')
      return {...user, attachments: attachments.attachments};
    if (messages.length !== 1 || !messages[0] || typeof messages[0] !== 'object') throw new Error('A command carries one message.');
    return messages[0]!;
  };
  const ack = (commandId: string, type: string, duplicate = false) => ({op: 'ack', ...PROTOCOL, commandId, commandType: type, ...duplicate ? {duplicate: true} : {}});
  const selectedProviderCommand = (accountId: number, sessionId: string, command: Command) => {
    if (!('providerInvocations' in command)) return undefined;
    const invocations = command.providerInvocations as unknown;
    return () => {
      const chat = engine.chat(accountId, sessionId);
      const model = chat?.model as {provider?: unknown; modelId?: unknown} | undefined;
      const status = engine.cliStatus?.(sessionId) as {runtime?: ProviderInvocation & {commands?: {prefix: string; name: string}[]}} | null | undefined;
      const runtime = status?.runtime;
      if (command.type !== 'prompt' || !Array.isArray(invocations) || invocations.length < 1 || invocations.length > 16 ||
        !runtime || runtime.provider !== model?.provider || runtime.modelId !== model?.modelId ||
        invocations.some(input => !input || input.generation !== runtime.generation || input.provider !== runtime.provider || input.modelId !== runtime.modelId ||
          !runtime.commands?.some(advertised => advertised.prefix === input.prefix && advertised.name === input.name)))
        throw Error('This provider session changed. Choose the command again.');
      if (chat?.status === 'running' || chat?.status === 'suspended' || engine.isRunning(accountId, sessionId))
        throw Error('Finish the current turn before sending a provider command.');
    };
  };

  async function promptOnDisk(accountId: number, sessionId: string, commandId: string, fingerprint: string, wait = true) {
    if (!engine.promptCommitted) throw new Error('Durable prompt admission is unavailable.');
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await engine.promptCommitted(accountId, sessionId, commandId, fingerprint)) return true;
      if (!wait) return false;
      if (attempt > 0 && !engine.isRunning(accountId, sessionId) && engine.chat(accountId, sessionId)?.status !== 'running') return false;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return false;
  }

  async function durableCommand(accountId: number, sessionId: string, commandId: string, command: Extract<Command, {type: 'prompt' | 'interrupt'}>, fingerprint: string, worktreeCommandId: unknown): Promise<boolean> {
    const latest = engine.latestTurn?.(accountId, sessionId);
    const current = command.type === 'interrupt' && latest && !latest.finishedAt ? latest.turnId : null;
    const providerScope = selectedProviderCommand(accountId, sessionId, command);
    let original: Record<string, unknown> | undefined;
    let entry: Omit<CommandEntry, 'at'> | undefined;
    const validate = () => {
      original = command.type === 'prompt' ? oneMessage(command) : undefined;
      if (original && original.role !== 'user') throw new Error('A prompt command requires one user message.');
      if (command.type === 'interrupt' && command.turnId !== undefined && (typeof command.turnId !== 'string' || !command.turnId))
        throw new Error('Stop requires a valid turn ID.');
    };
    const {previous, mayHaveForgotten} = await durable!.admit(accountId, sessionId, commandId, {
      type: command.type,
      fingerprint,
      prepare: () => {
        validate();
        providerScope?.();
        if (command.type === 'interrupt' && command.turnId && command.turnId !== current) throw new Error('Stop targets a different turn.');
        entry = {
          type: command.type, fingerprint, state: 'pending', turnId: command.type === 'interrupt' ? command.turnId ?? current : null,
          ...original ? {messageAt: typeof original.timestamp === 'number' ? original.timestamp : null} : {},
        };
        return entry;
      },
      messageAt: () => original?.timestamp,
    });
    if (previous) validate();
    if (previous?.state === 'committed') {
      if (command.type === 'prompt' && !await promptOnDisk(accountId, sessionId, commandId, fingerprint, false))
        throw new Error('The accepted prompt is missing from the transcript; recovery is required.');
      return true;
    }
    if (command.type === 'prompt') {
      // Sent before, or so long ago that its entry may have been let go: the transcript says whether it was taken.
      const mayHaveRun = previous ? true : mayHaveForgotten;
      if (mayHaveRun && await promptOnDisk(accountId, sessionId, commandId, fingerprint, !!previous && !engine.beginCommitted)) {
        await durable!.commit(accountId, sessionId, commandId);
        return true;
      }
      if (previous && engine.isRunning(accountId, sessionId)) throw new Error('Prompt outcome is pending; reconnect and retry.');
      // A retry may be the first command to reach the Mac. Honor committed prompts above
      // even when the checkout has since changed, but never start a new turn on the wrong branch.
      if (worktreeCommandId !== undefined && (typeof worktreeCommandId !== 'string' || worktreeCommandId !== `worktree-setup:${commandId}`
        || !await engine.hasWorktreeSetup?.(accountId, sessionId, worktreeCommandId)))
        throw new Error('This chat’s worktree changed. Restore its original checkout and retry your message.');
      const metadata = original!.metadata && typeof original!.metadata === 'object' && !Array.isArray(original!.metadata) ? original!.metadata as Record<string, unknown> : {};
      const message = {...original!, metadata: {...metadata, auxCommand: {id: commandId, fingerprint}}};
      if (engine.beginCommitted) await engine.beginCommitted(accountId, sessionId, message, providerScope, matchesPrompt(commandId, fingerprint));
      else {
        await engine.begin(accountId, sessionId, message, providerScope);
        if (!await promptOnDisk(accountId, sessionId, commandId, fingerprint)) throw new Error('Prompt did not commit; reconnect and retry.');
      }
    } else {
      const target = previous ? previous.turnId : entry!.turnId;
      // A retry may finish an interrupted turn, but must never stop a newer turn with the same command ID.
      if ((!previous && target === null) || (target !== null && current === target)) await engine.interrupt(accountId, sessionId);
    }
    await durable!.commit(accountId, sessionId, commandId);
    return !!previous;
  }

  /** A `command` frame from the page: durable prompt/stop admission, then an ack or an error with its id. A resent id gets
   * the first send's answer (`duplicate` on an ack). */
  async function command(socket: WebSocket, accountId: number, sessionId: string, frame: unknown) {
    const stream = streamOf(accountId, sessionId), {commandId, command: given, worktreeCommandId} = (frame ?? {}) as {op?: unknown; commandId?: unknown; command?: Command; worktreeCommandId?: unknown};
    if ((frame as {op?: unknown})?.op !== 'command' || typeof commandId !== 'string' || !commandId || typeof given?.type !== 'string')
      return void send(stream, socket, {op: 'error', ...PROTOCOL, message: 'Expected a command frame: {op: "command", commandId, command: {type, …}}'});
    // Ephemeral subscribe-on-expand commands operate per-socket on CommandOutputHub (never written to the durable ledger).
    if (given.type === 'subscribe_output') {
      if (typeof given.toolCallId !== 'string' || !given.toolCallId) {
        return void send(stream, socket, {op: 'error', ...PROTOCOL, commandId, message: 'subscribe_output requires toolCallId'});
      }
      outputHub.subscribe(socket, accountId, sessionId, given.toolCallId, outFrame => send(stream, socket, outFrame));
      return void send(stream, socket, ack(commandId, given.type));
    }
    if (given.type === 'unsubscribe_output') {
      outputHub.unsubscribe(socket, accountId, sessionId, typeof given.toolCallId === 'string' ? given.toolCallId : undefined);
      return void send(stream, socket, ack(commandId, given.type));
    }
    const registered = ledgerOf(accountId, sessionId).register(commandId, commandFingerprint(given), async () => {
      // The stream stays while a command is answered, so its run and sockets are not forgotten under it.
      stream.inFlight.add(commandId);
      try {
        return await answer(accountId, sessionId, commandId, given, worktreeCommandId);
      } catch (error) {
        return {op: 'error', ...PROTOCOL, commandId, message: error instanceof Error ? error.message : String(error)};
      } finally {
        stream.inFlight.delete(commandId);
        release(accountId, sessionId);
      }
    });
    if (registered.kind === 'conflict') return void send(stream, socket, {op: 'error', ...PROTOCOL, commandId, message: 'Command id reused with different payload'});
    const reply = await registered.reply as {op: string};
    send(stream, socket, registered.kind === 'duplicate' && reply.op === 'ack' ? {...reply, duplicate: true} : reply);
  }

  /** What a new command id is answered: an ack once it was taken, or the error that refused it. Every command is in the
   * chat's durable ledger, so one sent again after a restart is answered as it was, never run twice. */
  async function answer(accountId: number, sessionId: string, commandId: string, given: Command, worktreeCommandId: unknown): Promise<object> {
    const fingerprint = commandFingerprint(given);
    if (given.type !== 'prompt' && 'providerInvocations' in given) throw new Error('Send the provider command once the chat is idle.');
    if (!durable) {
      await run(accountId, sessionId, given);
      return ack(commandId, given.type);
    }
    if (given.type === 'subscribe_output' || given.type === 'unsubscribe_output') return ack(commandId, given.type);
    if (given.type === 'prompt' || given.type === 'interrupt')
      return ack(commandId, given.type, await durableCommand(accountId, sessionId, commandId, given, fingerprint, worktreeCommandId));
    return ack(commandId, given.type, await takenOnce(accountId, sessionId, commandId, given, fingerprint));
  }

  /** A queue, steer or continue, recorded before it runs and settled after: one the daemon took is acknowledged again,
   * one it refused is forgotten (it took nothing), and one an earlier daemon ended with unsettled may or may not have been
   * taken, so it is neither run again nor said to be taken. */
  async function takenOnce(accountId: number, sessionId: string, commandId: string, command: Extract<Command, {type: 'queue' | 'steer' | 'continue'}>, fingerprint: string): Promise<boolean> {
    const previous = await durable!.reserve(accountId, sessionId, commandId, {type: command.type, fingerprint, state: 'pending', turnId: null});
    if (previous && (previous.type !== command.type || previous.fingerprint !== fingerprint)) throw new Error('Command id reused with different payload');
    if (previous?.state === 'committed') return true;
    if (previous) throw new Error('Aux restarted before it could say whether it took this message. Check the chat before sending it again.');
    try {
      await run(accountId, sessionId, command);
    } catch (error) {
      await durable!.abandon(accountId, sessionId, commandId);
      throw error;
    }
    await durable!.commit(accountId, sessionId, commandId);
    return false;
  }

  async function run(accountId: number, sessionId: string, command: Command) {
    if (command.type === 'interrupt') return void await engine.interrupt(accountId, sessionId);
    if (command.type === 'continue') return void await engine.continue(accountId, sessionId);
    if (command.type !== 'prompt' && command.type !== 'queue' && command.type !== 'steer') throw new Error(`Unknown command: ${(command as {type: string}).type}`);
    const message = oneMessage(command);
    if (command.type === 'prompt') return void await engine.begin(accountId, sessionId, message, selectedProviderCommand(accountId, sessionId, command));
    if (command.type === 'queue') return void await engine.queue(accountId, sessionId, message);
    if (command.type === 'steer') {
      if (command.fromQueue) {
        if (typeof message.timestamp !== 'number') throw new Error('A queued message needs its timestamp.');
        return engine.steerQueued(accountId, sessionId, message.timestamp);
      }
      // Older clients also use an ordinary steer to send a queued message now.
      if (message.timestamp !== undefined) await engine.unqueue(accountId, sessionId, message);
      return void await (command.interrupt ? engine.interruptSteer(accountId, sessionId, message) : engine.steer(accountId, sessionId, message));
    }
  }

  return {
    publish, attach, command, detach, outputHub,
    /** A coding CLI's status change for a chat, to its sockets; a chat's id is unique across accounts. */
    cliStatus(sessionId: string, status: object) {
      for (const [id, stream] of streams) if (id.endsWith(`:${sessionId}`)) fanOut(stream, JSON.stringify({op: 'cliStatus', ...PROTOCOL, sessionId, status}));
    },
    /** The chat's transcript changed outside a run (rows from a CLI it follows, a restore from another Mac): its open pages
     * read it again, as after a replay gap. */
    resync(accountId: number, sessionId: string) {
      const stream = streams.get(key(accountId, sessionId));
      if (stream) fanOut(stream, JSON.stringify({op: 'resync', ...PROTOCOL, reason: 'transcript-changed'}));
    },
    /** A deleted chat: its sockets close with 1001 and its stream is forgotten. */
    dispose(accountId: number, sessionId: string) {
      outputHub.disposeSession(accountId, sessionId);
      const stream = streams.get(key(accountId, sessionId));
      for (const socket of stream?.sockets ?? []) socket.close(1001, 'session disposed');
      streams.delete(key(accountId, sessionId));
      ledgers.delete(key(accountId, sessionId));
    },
    size: () => streams.size,
  };
}
export type ChatStreams = ReturnType<typeof createChatStreams>;

/** Subscribe when the agent server starts. A new chat can emit its opening frames before its first socket exists. */
export function serveChatStreams(daemon: Daemon, server: AgentServer, store: {
  get(accountId: number, sessionId: string): {status?: string; model?: unknown} | undefined;
  getLatestTurn(accountId: number, sessionId: string): {turnId: string; finishedAt?: Date | null} | undefined;
  listAllMessageRows(accountId: number, sessionId: string): Promise<TranscriptRow[]>;
  listRecentMessageRows(accountId: number, sessionId: string, maxBytes: number): Promise<{rows: TranscriptRow[]; truncated: boolean}>;
  stopSession(accountId: number, sessionId: string, status: string): boolean;
}): ChatStreams {
  const ledger = new DurableCommandLedger(daemon.data.paths.accountRoot, work => daemon.boundary.sync(work), work => daemon.boundary.awaited(work));
  const streams = createChatStreams({
    chat: (accountId, sessionId) => store.get(accountId, sessionId),
    isRunning: (accountId, sessionId) => server.isRunning(accountId, sessionId),
    latestTurn: (accountId, sessionId) => store.getLatestTurn(accountId, sessionId),
    hasWorktreeSetup: async (accountId, sessionId, worktreeCommandId) => {
      const api = await daemon.api();
      const caller = api.core.createCallerFactory(api.router)({req: undefined, resHeaders: undefined, honoCtx: undefined, clientKind: undefined}) as unknown as {
        code: {status(input: {accountId: number; sessionId: string; worktreeCommandId: string; setupOnly: true}): Promise<{worktreeCommandId?: string; host?: {state: string}}>};
      };
      // Local and SSH status expose this ID only after verifying the chat's Git metadata, path, branch and base.
      const status = await caller.code.status({accountId, sessionId, worktreeCommandId, setupOnly: true});
      if (status.host && status.host.state !== 'connected')
        throw new Error('The SSH workspace is unavailable. Reconnect to the host and retry your message.');
      return status.worktreeCommandId === worktreeCommandId;
    },
    promptCommitted: async (accountId, sessionId, commandId, fingerprint) => {
      const matches = matchesPrompt(commandId, fingerprint);
      return (await store.listAllMessageRows(accountId, sessionId)).some(row => matches(row.msg));
    },
    snapshot: async (accountId, sessionId) => {
      const {rows, truncated} = await store.listRecentMessageRows(accountId, sessionId, SNAPSHOT_BYTES);
      return compactSnapshot(rows, store.getLatestTurn(accountId, sessionId)?.turnId ?? null, store.get(accountId, sessionId)?.status ?? 'idle', truncated);
    },
    cliStatus: sessionId => cliStatus.get(sessionId),
    begin: (accountId, sessionId, message, beforeStart) => server.begin(accountId, sessionId, message as never, beforeStart),
    beginCommitted: (accountId, sessionId, message, beforeStart, matches) => server.begin(accountId, sessionId, message as never, beforeStart, matches),
    steer: (accountId, sessionId, message) => server.steer(accountId, sessionId, message as never),
    interruptSteer: (accountId, sessionId, message) => server.interruptSteer(accountId, sessionId, message as never),
    queue: (accountId, sessionId, message) => server.queue(accountId, sessionId, message as never),
    unqueue: (accountId, sessionId, message) => server.removeQueuedMessage(accountId, sessionId, message),
    steerQueued: (accountId, sessionId, timestamp) => server.steerQueued(accountId, sessionId, timestamp),
    continue: (accountId, sessionId) => server.startRun(accountId, sessionId, agent => agent.continue()),
    // As the sessions namespace's Stop: a chat with no live run is stopped in the store.
    interrupt: (accountId, sessionId) => server.interrupt(accountId, sessionId, () => void store.stopSession(accountId, sessionId, 'interrupted')),
  }, ledger);
  daemon.bus.on('session:event', ({data}: {data?: {accountId?: number; sessionId?: string; event?: {type?: string}}}) => {
    if (data?.accountId !== undefined && data.sessionId && data.event) streams.publish(data.accountId, data.sessionId, data.event);
  });
  daemon.bus.on('session:transcript-changed', ({data}: {data?: {accountId?: number; sessionId?: string}}) => {
    if (data?.accountId !== undefined && data.sessionId) streams.resync(data.accountId, data.sessionId);
  });
  daemon.bus.on('session:deleted', ({data}: {data?: {accountId?: number; sessionId?: string}}) => {
    if (data?.accountId === undefined || !data.sessionId) return;
    streams.dispose(data.accountId, data.sessionId);
    void ledger.remove(data.accountId, data.sessionId).catch(error => daemon.logger.warn('[agent-chat] A deleted chat\'s command ledger stayed', {error}));
  });
  // The status store is the process's: this daemon stops hearing it with its provider CLIs.
  daemon.onStop('provider-cli', cliStatus.watch((sessionId: string, status: object) => streams.cliStatus(sessionId, status)));
  return streams;
}

export const agentChatSocket: SocketRoute = async (socket, {params, accountId, url}, daemon, services) => {
  const {loadAgentServer} = await import('../namespaces/chat-stores.ts');
  const sessionId = params.sessionId!, {streams} = await loadAgentServer(daemon, await services.bindings());
  if (socket.readyState !== 1) return;
  const runId = url.searchParams.get('runId'), sequence = url.searchParams.get('afterSeq');
  const cursor = runId && sequence && /^\d+$/.test(sequence) && Number.isSafeInteger(Number(sequence))
    ? {runId, afterSeq: Number(sequence)} : undefined;
  // Frames that arrive while the stream is being opened wait for it.
  const pending: unknown[] = [];
  let attached = false;
  let stopPing: (() => void) | undefined;
  socket.once('close', () => {
    stopPing?.();
    stopPing = undefined;
    pending.length = 0;
    streams.detach(socket, accountId, sessionId);
  });
  socket.on('message', data => {
    let frame: unknown;
    try {
      frame = JSON.parse(String(data));
    } catch {
      frame = undefined;
    }
    if (attached) void streams.command(socket, accountId, sessionId, frame);
    else pending.push(frame);
  });
  try {
    if (!await streams.attach(socket, accountId, sessionId, cursor, url.searchParams.get('checkpoint') === '1') || socket.readyState !== 1) return;
  } catch (error) {
    sendOrDrop(socket, {op: 'error', ...PROTOCOL, message: error instanceof Error ? error.message : String(error)});
    socket.close(1011, 'Chat stream could not resume');
    return;
  }
  attached = true;
  stopPing = registerSocketHeartbeat(socket, JSON.stringify({op: 'ping', ...PROTOCOL}));
  for (const frame of pending) void streams.command(socket, accountId, sessionId, frame);
  pending.length = 0;
};
