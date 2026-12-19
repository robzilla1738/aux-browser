import type {Frame, Message} from '../messages.ts';
import type {CommandOutputFrame} from '../stream.ts';
import type {ProviderInvocation} from '../composer/context-meter.ts';
import {t} from '../../strings/t.ts';

export type {CommandOutputFrame};

/** The part of a WebSocket this needs, so a test can stand in for one. */
export type Socket = {
  send(text: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: {data: unknown}) => void) | null;
  onclose: ((closing?: {code?: number}) => void) | null;
};

export type Command =
  | {type: 'prompt'; message: Message | Message[]; providerInvocations?: readonly ProviderInvocation[]}
  | {type: 'queue'; message: Message | Message[]}
  | {type: 'steer'; message: Message | Message[]; interrupt?: boolean; fromQueue?: boolean}
  | {type: 'continue' | 'interrupt'}
  | {type: 'subscribe_output'; toolCallId: string}
  | {type: 'unsubscribe_output'; toolCallId?: string};

export type ConnectionState = {status: 'connecting' | 'open' | 'reconnecting' | 'closed'; since: number; lastError?: string};

export type ReplayCursor = {runId: string; afterSeq: number};
export type StreamOptions = {
  connect(cursor?: ReplayCursor): Promise<Socket>;
  onFrames(frames: Frame[]): void;
  /** Live command stdout/stderr frames from CommandOutputHub for subscribed tool calls. */
  onCommandOutput?(frame: CommandOutputFrame): void;
  onConnection(state: ConnectionState): void;
  /** The daemon refused a command, or the stream cannot go on. */
  onError(message: string, commandId: string | undefined): void;
  onCliStatus?(status: unknown): void;
  /** The chat no longer exists: the daemon closed its stream saying so, and nothing reconnects. */
  onGone?(): void;
  newId(): string;
  now(): number;
  later(run: () => void, ms: number): unknown;
  nextFrame(run: () => void): void;
  /** Fallback flush window when requestAnimationFrame is suspended in hidden tabs. */
  flushFallbackMs?: number;
  /** Runs `run` now, or once the browser is online again: attempts wait while it is offline (9.5). A returned function removes that wait. */
  whenOnline?(run: () => void): (() => void) | void;
  /** Wakes a pending reconnect immediately (e.g. on Mac wake, tab visibility, or network online). */
  onWake?(trigger: () => void): (() => void) | void;
  /** If set, closes an open socket that receives no frames (including daemon pings) within this window and reconnects. */
  heartbeatMs?: number;
  /** If set, closes a connecting socket that does not open within this window and reconnects. */
  openTimeoutMs?: number;
  /** Cancels a timer returned by `later`. */
  cancel?(timer: unknown): void;
};

/** The waits before the first five attempts; every later attempt waits 15 s, for as long as it takes (9.5). */
const RECONNECT_WAITS_MS = [500, 1000, 2000, 4000, 8000];
const LATER_WAIT_MS = 15_000;
const PROTOCOL = {protocolVersion: 1};
/** Bounds queued deltas even if requestAnimationFrame is paused in a background tab. */
const MAX_WAITING_FRAMES = 256;
const isGone = (closing?: {code?: number}) => closing?.code === 1008 || closing?.code === 1001;

/** The reply's own frames are applied in batches; everything else at once, after what was waiting. */
const isBatched = (frame: Frame) => frame.op === 'event' && (frame.event.type === 'message_update' || (frame.event.type === 'message_start' && frame.event.message.role === 'assistant'));

export type Stream = {
  send(command: Command): string;
  sendConfirmed(command: Command, onSent?: () => void): Promise<void>;
  /** Subscribe to live CommandOutputHub frames for a tool call (re-subscribed automatically on reconnect). */
  subscribeOutput?(toolCallId: string): void;
  /** Unsubscribe from live CommandOutputHub frames for a tool call (or all when omitted). */
  unsubscribeOutput?(toolCallId?: string): void;
  /** Trigger an immediate reconnect/resync after detecting a stream gap. */
  resync?(): void;
  close(): void;
};

export function openStream(options: StreamOptions): Stream {
  let socket: Socket | undefined;
  let cursor: ReplayCursor | undefined;
  let lastGapCursorKey: string | undefined;
  let attempts = 0;
  let isClosed = false;
  let isOpen = false;
  let isConnecting = false;
  let waiting: Frame[] = [];
  let isFlushScheduled = false;
  let flushTimer: unknown;
  const awaiting = new Map<string, {send(connection: Socket): void; settle(error?: string): void}>();
  /** Active CommandOutputHub subscriptions, ref-counted so multiple views or reconnects stay subscribed cleanly. */
  const outputSubs = new Map<string, number>();
  let retryTimer: unknown;
  let openTimer: unknown;
  let heartbeatTimer: unknown;
  let offlineWait: (() => void) | undefined;
  let stopWake: (() => void) | undefined;
  /** When the connection was lost: kept through every attempt until one opens, so the grace before "Reconnecting…" is counted once (9.5). */
  let lostSince: number | undefined;

  const clearFlushTimer = () => {
    if (flushTimer !== undefined) {
      options.cancel?.(flushTimer);
      flushTimer = undefined;
    }
  };

  const clearWatchdogs = () => {
    clearFlushTimer();
    if (openTimer !== undefined) {
      options.cancel?.(openTimer);
      openTimer = undefined;
    }
    if (heartbeatTimer !== undefined) {
      options.cancel?.(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };

  const armHeartbeat = (active: Socket) => {
    if (!options.heartbeatMs || isClosed) return;
    if (heartbeatTimer !== undefined) options.cancel?.(heartbeatTimer);
    heartbeatTimer = options.later(() => {
      heartbeatTimer = undefined;
      if (isClosed || socket !== active || !isOpen) return;
      socket = undefined;
      try { active.close(); } catch { /* ignore */ }
      lost(t('The connection to the chat went quiet.'));
    }, options.heartbeatMs);
  };

  const frameOf = (command: Command, commandId: string) => JSON.stringify({op: 'command', ...PROTOCOL, commandId, command});

  const sendRawCommand = (connection: Socket, command: Command) => {
    try {
      connection.send(frameOf(command, options.newId()));
    } catch {
      // Ignored: reconnect will re-subscribe active output streams.
    }
  };

  const flush = () => {
    clearFlushTimer();
    isFlushScheduled = false;
    if (isClosed || !waiting.length) return;
    const frames = waiting;
    waiting = [];
    options.onFrames(frames);
    for (const frame of frames) {
      if (frame.op === 'snapshot') {
        cursor = frame.checkpoint.runId ? {runId: frame.checkpoint.runId, afterSeq: frame.checkpoint.seq} : undefined;
        lastGapCursorKey = undefined;
      }
      if (frame.op === 'event' && (cursor?.runId !== frame.runId || cursor.afterSeq + 1 === frame.seq)) {
        cursor = {runId: frame.runId, afterSeq: frame.seq};
        lastGapCursorKey = undefined;
      }
    }
  };

  /** Returns the latest known sequence number for `runId` across delivered cursor and pending batched frames. */
  const knownSeqFor = (runId: string): number | undefined => {
    let seq = cursor?.runId === runId ? cursor.afterSeq : undefined;
    for (const queued of waiting) {
      if (queued.op === 'snapshot') seq = queued.checkpoint.runId === runId ? queued.checkpoint.seq : undefined;
      else if (queued.op === 'event' && queued.runId === runId) {
        if (seq === undefined || queued.seq === seq + 1) seq = queued.seq;
      }
    }
    return seq;
  };

  function triggerResync() {
    if (isClosed) return;
    flush();
    clearWatchdogs();
    const gapKey = cursor ? `${cursor.runId}:${cursor.afterSeq}` : '';
    if (gapKey && lastGapCursorKey === gapKey) {
      // A repeated gap at the exact same cursor means replay cannot bridge it; force a full checkpoint snapshot.
      cursor = undefined;
      lastGapCursorKey = undefined;
    } else {
      lastGapCursorKey = gapKey || undefined;
    }
    const previous = socket;
    socket = undefined;
    isOpen = false;
    isConnecting = false;
    if (retryTimer !== undefined) {
      options.cancel?.(retryTimer);
      retryTimer = undefined;
    }
    offlineWait?.();
    offlineWait = undefined;
    if (previous) {
      try { previous.close(); } catch { /* ignore */ }
    }
    attempts = 0;
    options.onFrames([{op: 'resync'}]);
    connect();
  }

  function received(active: Socket, data: unknown) {
    if (isClosed || socket !== active) return;
    armHeartbeat(active);
    const frame = JSON.parse(String(data)) as Frame | CommandOutputFrame | {op: 'error'; message: string; commandId?: string} | {op: 'cliStatus'; status?: unknown} | {op: 'ack'; commandId?: string} | {op: 'ping'};
    if (frame.op === 'ack') return frame.commandId ? awaiting.get(frame.commandId)?.settle() : undefined;
    if (frame.op === 'error') {
      const confirm = frame.commandId ? awaiting.get(frame.commandId) : undefined;
      return confirm ? confirm.settle(frame.message) : options.onError(frame.message, frame.commandId);
    }
    if (frame.op === 'cliStatus') return options.onCliStatus?.(frame.status ?? null);
    if (frame.op === 'commandOutput') {
      if (typeof frame.toolCallId === 'string' && frame.toolCallId) options.onCommandOutput?.(frame);
      return;
    }
    // Older daemons send only a persisted tail and follow it with replay. Only a checkpoint has a valid sequence baseline.
    if (frame.op !== 'event' && frame.op !== 'ready' && frame.op !== 'resync' && !(frame.op === 'snapshot' && frame.checkpoint)) return;
    // Detect forward sequence gaps immediately so the stream resyncs/reconnects instead of freezing permanently.
    if (frame.op === 'event') {
      const known = knownSeqFor(frame.runId);
      if (known !== undefined && frame.seq > known + 1) {
        triggerResync();
        return;
      }
    }
    waiting.push(frame);
    if (!isBatched(frame) || waiting.length >= MAX_WAITING_FRAMES) return flush();
    if (isFlushScheduled) return;
    isFlushScheduled = true;
    options.nextFrame(flush);
    if (options.flushFallbackMs && options.flushFallbackMs > 0) {
      flushTimer = options.later(flush, options.flushFallbackMs);
    }
  }

  /** The chat is gone: the stream ends as if closed, and says so once. */
  function gone(reason: string) {
    flush();
    clearWatchdogs();
    stopWake?.();
    stopWake = undefined;
    isClosed = true;
    isOpen = false;
    isConnecting = false;
    socket = undefined;
    for (const {settle} of [...awaiting.values()]) settle(reason);
    options.onConnection({status: 'closed', since: options.now(), lastError: reason});
    options.onGone?.();
  }

  function lost(reason: string) {
    if (isClosed) return;
    flush();
    clearWatchdogs();
    isOpen = false;
    isConnecting = false;
    socket = undefined;
    const wait = RECONNECT_WAITS_MS[attempts++] ?? LATER_WAIT_MS;
    lostSince ??= options.now();
    options.onConnection({status: 'reconnecting', since: lostSince, lastError: reason});
    retryTimer = options.later(() => {
      retryTimer = undefined;
      offlineWait = options.whenOnline ? options.whenOnline(connect) ?? undefined : undefined;
      if (!options.whenOnline) connect();
    }, wait);
  }

  function nudge() {
    if (isClosed) return;
    // Returning to a visible tab flushes any deltas held back while rAF was throttled.
    if (waiting.length) flush();
    if (isOpen || isConnecting) return;
    if (retryTimer === undefined && !offlineWait) return;
    if (retryTimer !== undefined) {
      options.cancel?.(retryTimer);
      retryTimer = undefined;
    }
    offlineWait?.();
    offlineWait = undefined;
    attempts = 0;
    connect();
  }

  function connect() {
    if (isClosed || isConnecting) return;
    isConnecting = true;
    options.connect(cursor).then(
      opened => {
        if (isClosed) {
          isConnecting = false;
          return opened.close();
        }
        socket = opened;
        if (options.openTimeoutMs) {
          openTimer = options.later(() => {
            openTimer = undefined;
            if (isClosed || socket !== opened || isOpen) return;
            socket = undefined;
            try { opened.close(); } catch { /* ignore */ }
            lost(t('The connection to the chat timed out.'));
          }, options.openTimeoutMs);
        }
        opened.onopen = () => {
          if (isClosed || socket !== opened) return;
          if (openTimer !== undefined) {
            options.cancel?.(openTimer);
            openTimer = undefined;
          }
          isConnecting = false;
          isOpen = true;
          attempts = 0;
          lostSince = undefined;
          armHeartbeat(opened);
          for (const pending of awaiting.values()) pending.send(opened);
          for (const toolCallId of outputSubs.keys()) sendRawCommand(opened, {type: 'subscribe_output', toolCallId});
          options.onConnection({status: 'open', since: options.now()});
        };
        opened.onmessage = event => received(opened, event.data);
        opened.onclose = closing => {
          if (isClosed || socket !== opened) return;
          if (isGone(closing)) gone(t('This chat was deleted.'));
          else lost(t('The connection to the chat closed.'));
        };
      },
      (failure: unknown) => {
        isConnecting = false;
        lost(failure instanceof Error ? failure.message : String(failure));
      },
    );
  }

  stopWake = options.onWake?.(nudge) ?? undefined;
  options.onConnection({status: 'connecting', since: options.now()});
  connect();
  const connectedSocket = () => {
    if (!socket || !isOpen || isClosed) throw Error(t('The chat is not connected.'));
    return socket;
  };

  return {
    /** Sends a command and returns its id; the daemon's refusal, if any, comes back through onError with that id. */
    send(command: Command): string {
      const connection = connectedSocket();
      const commandId = options.newId();
      connection.send(frameOf(command, commandId));
      return commandId;
    },
    /** Waits for a socket and reports its first write through onSent. Reconnects resend the same frame until the
     * daemon answers, this stream closes, or 25 s have passed since submission. */
    async sendConfirmed(command, onSent) {
      if (isClosed) throw Error(t('The connection to the chat closed.'));
      const commandId = options.newId(), frame = frameOf(command, commandId);
      return new Promise<void>((resolve, reject) => {
        const settle = (error?: string) => {
          clearTimeout(deadline);
          awaiting.delete(commandId);
          if (error) reject(Error(error)); else resolve();
        };
        let sent = false;
        const deadline = setTimeout(() => settle(sent ? t('Aux couldn’t confirm this command. Check the chat before sending again.') : t('The chat is not connected.')), 25_000);
        const send = (connection: Socket) => {
          try { connection.send(frame); }
          catch (error) { settle(error instanceof Error ? error.message : String(error)); return; }
          if (sent) return;
          sent = true;
          onSent?.();
        };
        awaiting.set(commandId, {send, settle});
        if (socket && isOpen) send(socket);
        else nudge();
      });
    },
    subscribeOutput(toolCallId: string) {
      if (isClosed || !toolCallId) return;
      const count = outputSubs.get(toolCallId) ?? 0;
      outputSubs.set(toolCallId, count + 1);
      if (count === 0 && socket && isOpen) sendRawCommand(socket, {type: 'subscribe_output', toolCallId});
    },
    unsubscribeOutput(toolCallId?: string) {
      if (isClosed) return;
      if (!toolCallId) {
        if (!outputSubs.size) return;
        outputSubs.clear();
        if (socket && isOpen) sendRawCommand(socket, {type: 'unsubscribe_output'});
        return;
      }
      const count = outputSubs.get(toolCallId) ?? 0;
      if (count <= 0) return;
      if (count > 1) {
        outputSubs.set(toolCallId, count - 1);
        return;
      }
      outputSubs.delete(toolCallId);
      if (socket && isOpen) sendRawCommand(socket, {type: 'unsubscribe_output', toolCallId});
    },
    resync() {
      triggerResync();
    },
    close() {
      isClosed = true;
      clearWatchdogs();
      stopWake?.();
      stopWake = undefined;
      outputSubs.clear();
      if (retryTimer !== undefined) options.cancel?.(retryTimer);
      offlineWait?.();
      offlineWait = undefined;
      for (const {settle} of [...awaiting.values()]) settle(t('The connection to the chat closed.'));
      socket?.close();
    },
  };
}
