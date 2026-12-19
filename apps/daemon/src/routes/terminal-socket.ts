// `GET /code/terminal/:sessionId`: interactive WebSocket terminal stream (Item 11).
// Replaces per-keystroke HTTP POSTs and 10s HTTP long-polls with push output, marks/OSC 7 CWD,
// live resize, exit notifications, and in-buffer scrollback search. Supports both JSON frames
// (`input`/`resize`/`search`/`close`/`ping` ↔ `ready`/`output`/`marks`/`exit`/`searchResult`/`error`/`pong`)
// and raw binary UTF-8 frames (`binary=1` for stdout; raw binary frames always accepted for stdin).
import type {RawData, WebSocket} from 'ws';
import {registerSocketHeartbeat, sendOrDrop, touchSocketHeartbeat} from '../server/event-socket.ts';
import type {SocketRoute} from './index.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BUFFERED_BINARY = 16 * 1024 * 1024;
const MAX_INPUT_CHUNK = 65_536;

interface TerminalMarks {
  command: {label: string} | null;
  last: {label: string | null; exitCode: number | null; at: number} | null;
  cwd?: string;
}

interface TerminalBridge {
  open(accountId: number, sessionId: string, options: {slot?: string; cols: number; rows: number; create?: boolean}): Promise<{
    started: boolean;
    terminal: number;
    restored?: boolean;
  }>;
  snapshot(accountId: number, sessionId: string, slot: string | undefined, since: number, replay: boolean, writerId?: string): Promise<{
    ackSeq?: number;
    open: boolean;
    terminal: number | null;
    running: boolean;
    exitCode: number | null;
    cwd?: string;
    data: string;
    offset: number;
    reset: boolean;
    command: {label: string} | null;
    last: {label: string | null; exitCode: number | null; at: number} | null;
  }>;
  subscribe(accountId: number, sessionId: string, slot: string | undefined, listener: {
    onData(payload: {data: string; offset: number; reset?: boolean}): void;
    onMarks(payload: TerminalMarks): void;
    onExit(exitCode: number | null): void;
  }): () => void;
  write(accountId: number, sessionId: string, slot: string | undefined, data: string,
    packet?: {writerId?: string; seq?: number; terminal: number}): Promise<{ok: true; terminal?: number; ackSeq?: number; duplicate?: boolean}>;
  resize(accountId: number, sessionId: string, slot: string | undefined, size: {cols: number; rows: number}): Promise<{resized: boolean}>;
  close(accountId: number, sessionId: string, slot: string | undefined): Promise<{closed: boolean}>;
  search(accountId: number, sessionId: string, slot: string | undefined, options: {
    query: string;
    caseSensitive?: boolean;
    regex?: boolean;
    limit?: number;
  }): {matches: Array<{line: number; col: number; length: number; text: string}>; total: number; error?: string};
}

function clampInt(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw === null || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) return fallback;
  return value;
}

function sendBinaryOrDrop(socket: WebSocket, bytes: Buffer): boolean {
  if (socket.readyState !== 1) return false;
  if (socket.bufferedAmount > MAX_BUFFERED_BINARY) {
    socket.close(1013, 'Slow consumer');
    return false;
  }
  try {
    socket.send(bytes, {binary: true});
    touchSocketHeartbeat(socket);
    return true;
  } catch {
    socket.close(1011, 'Send failed');
    return false;
  }
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export const terminalSocket: SocketRoute = async (socket, {params, accountId, url}, daemon) => {
  const sessionId = params.sessionId!;
  const writerId = url.searchParams.get('writerId') || undefined;
  let generation: number;
  const rawSlot = url.searchParams.get('slot');
  if (rawSlot && !UUID_RE.test(rawSlot)) {
    sendOrDrop(socket, {op: 'error', message: 'Invalid terminal slot.'});
    socket.close(1008, 'Invalid terminal slot');
    return;
  }
  const slot = rawSlot ? rawSlot.toLowerCase() : undefined;
  const cols = clampInt(url.searchParams.get('cols'), 80, 10, 1000);
  const rows = clampInt(url.searchParams.get('rows'), 24, 2, 500);
  const create = url.searchParams.get('create') === '1' || url.searchParams.get('create') === 'true';
  const since = clampInt(url.searchParams.get('since'), 0, 0, Number.MAX_SAFE_INTEGER);
  const replay = url.searchParams.get('replay') !== '0' && url.searchParams.get('replay') !== 'false';
  const binaryStdout = url.searchParams.get('binary') === '1' || url.searchParams.get('binary') === 'true';

  const pendingMessages: Array<{data: RawData; isBinary: boolean}> = [];
  let attached = false;
  let disposed = false;
  let unsubscribe: (() => void) | undefined;
  let stopPing: (() => void) | undefined;
  let lastSentOffset = -1;

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    stopPing?.();
    stopPing = undefined;
    unsubscribe?.();
    unsubscribe = undefined;
    pendingMessages.length = 0;
  };
  socket.once('close', cleanup);

  let bridge: TerminalBridge | undefined;
  const sendOutput = (data: string, offset: number, reset = false) => {
    if (!data && !reset) return;
    if (offset <= lastSentOffset && !reset) return;
    lastSentOffset = offset;
    if (binaryStdout && !reset) sendBinaryOrDrop(socket, Buffer.from(data, 'utf8'));
    else sendOrDrop(socket, {op: 'output', data, offset, ...(reset ? {reset: true} : {})});
  };

  const writeChunked = async (text: string) => {
    if (!bridge) return;
    for (let i = 0; i < text.length;) {
      let size = Math.min(text.length - i, MAX_INPUT_CHUNK);
      if (i + size < text.length && /[\ud800-\udbff]/.test(text[i + size - 1]!)) size -= 1;
      await bridge.write(accountId, sessionId, slot, text.slice(i, i + size), {terminal: generation});
      i += size;
    }
  };

  const handleMessage = async (raw: RawData, isBinary: boolean) => {
    if (disposed || !bridge) return;
    if (isBinary) {
      const text = rawDataToBuffer(raw).toString('utf8');
      if (text) await writeChunked(text);
      return;
    }
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(rawDataToBuffer(raw).toString('utf8')) as Record<string, unknown>;
    } catch {
      sendOrDrop(socket, {op: 'error', message: 'Malformed terminal WebSocket frame.'});
      return;
    }
    const op = frame?.op;
    if (op === 'input') {
      if (typeof frame.data !== 'string') return;
      if (frame.seq === undefined) return writeChunked(frame.data);
      const writer = frame.writerId ?? writerId;
      if (typeof writer !== 'string' || !writer || (writerId && writer !== writerId) || typeof frame.seq !== 'number'
        || !Number.isSafeInteger(frame.seq) || frame.seq < 1 || (frame.terminal !== undefined && frame.terminal !== generation)) {
        sendOrDrop(socket, {op: 'error', message: 'Invalid terminal input sequence or generation.'});
        return;
      }
      const ack = await bridge.write(accountId, sessionId, slot, frame.data, {writerId: writer, seq: frame.seq, terminal: generation});
      if (ack.ackSeq !== undefined) sendOrDrop(socket, {op: 'ack', ...ack});
      return;
    }
    if (op === 'resize') {
      const nextCols = Number(frame.cols), nextRows = Number(frame.rows);
      if (!Number.isInteger(nextCols) || nextCols < 10 || nextCols > 1000 || !Number.isInteger(nextRows) || nextRows < 2 || nextRows > 500) {
        sendOrDrop(socket, {op: 'error', message: 'Invalid terminal dimensions.'});
        return;
      }
      await bridge.resize(accountId, sessionId, slot, {cols: nextCols, rows: nextRows});
      return;
    }
    if (op === 'search') {
      const id = typeof frame.id === 'string' ? frame.id : '';
      const query = typeof frame.query === 'string' ? frame.query : '';
      const result = bridge.search(accountId, sessionId, slot, {
        query,
        caseSensitive: frame.caseSensitive === true,
        regex: frame.regex === true,
        ...(typeof frame.limit === 'number' ? {limit: frame.limit} : {}),
      });
      sendOrDrop(socket, {op: 'searchResult', id, ...result});
      return;
    }
    if (op === 'close') {
      await bridge.close(accountId, sessionId, slot);
      return;
    }
    if (op === 'ping') {
      sendOrDrop(socket, {op: 'pong'});
      return;
    }
    sendOrDrop(socket, {op: 'error', message: `Unknown terminal op: ${String(op)}`});
  };

  let messageChain = Promise.resolve();
  const enqueueLiveMessage = (data: RawData, isBinary: boolean) => {
    messageChain = messageChain.then(async () => {
      if (disposed) return;
      await handleMessage(data, isBinary).catch(error => {
        sendOrDrop(socket, {op: 'error', message: error instanceof Error ? error.message : String(error)});
      });
    });
  };

  socket.on('message', (data, isBinary) => {
    if (!attached) {
      pendingMessages.push({data, isBinary});
      return;
    }
    enqueueLiveMessage(data, isBinary);
  });

  try {
    const api = await daemon.api();
    await api.warm(['code']);
    if (disposed || socket.readyState !== 1) return;
    bridge = (globalThis as {__auxCode?: {terminal?: TerminalBridge}}).__auxCode?.terminal;
    if (!bridge) {
      sendOrDrop(socket, {op: 'error', message: 'Terminal bridge is unavailable.'});
      socket.close(1011, 'Terminal bridge unavailable');
      return;
    }

    const opened = await bridge.open(accountId, sessionId, {
      ...(slot ? {slot} : {}),
      cols,
      rows,
      ...(create ? {create: true} : {}),
    });
    if (disposed || socket.readyState !== 1) return;

    generation = opened.terminal;
    // Subscribe before reading the initial snapshot so output emitted mid-handshake is never dropped.
    const bufferedEvents: Array<{kind: 'data'; payload: {data: string; offset: number; reset?: boolean}} | {kind: 'marks'; payload: TerminalMarks} | {kind: 'exit'; exitCode: number | null}> = [];
    let liveReady = false;
    unsubscribe = bridge.subscribe(accountId, sessionId, slot, {
      onData(payload) {
        if (!liveReady) bufferedEvents.push({kind: 'data', payload});
        else sendOutput(payload.data, payload.offset, payload.reset);
      },
      onMarks(payload) {
        if (!liveReady) bufferedEvents.push({kind: 'marks', payload});
        else sendOrDrop(socket, {op: 'marks', ...payload});
      },
      onExit(exitCode) {
        if (!liveReady) bufferedEvents.push({kind: 'exit', exitCode});
        else sendOrDrop(socket, {op: 'exit', exitCode});
      },
    });

    const initial = await bridge.snapshot(accountId, sessionId, slot, since, replay, writerId);
    if (disposed || socket.readyState !== 1) return;
    if (initial.terminal !== generation) throw new Error('The terminal has been replaced.');

    sendOrDrop(socket, {
      op: 'ready',
      ackSeq: initial.ackSeq,
      terminal: opened.terminal,
      started: opened.started,
      ...(opened.restored ? {restored: true} : {}),
      running: initial.running,
      ...(initial.cwd ? {cwd: initial.cwd} : {}),
      offset: initial.offset,
      command: initial.command,
      last: initial.last,
    });
    if (initial.data || initial.reset) sendOutput(initial.data, initial.offset, initial.reset);
    else lastSentOffset = initial.offset;

    liveReady = true;
    for (const item of bufferedEvents) {
      if (item.kind === 'data') sendOutput(item.payload.data, item.payload.offset, item.payload.reset);
      else if (item.kind === 'marks') sendOrDrop(socket, {op: 'marks', ...item.payload});
      else if (item.kind === 'exit') sendOrDrop(socket, {op: 'exit', exitCode: item.exitCode});
    }
    bufferedEvents.length = 0;

    if (!initial.running) sendOrDrop(socket, {op: 'exit', exitCode: initial.exitCode});

    stopPing = registerSocketHeartbeat(socket);
    while (pendingMessages.length && !disposed) {
      const queued = pendingMessages.shift()!;
      await handleMessage(queued.data, queued.isBinary).catch(error => {
        sendOrDrop(socket, {op: 'error', message: error instanceof Error ? error.message : String(error)});
      });
    }
    attached = true;
  } catch (error) {
    if (!disposed && socket.readyState === 1) {
      const message = error instanceof Error ? error.message : String(error);
      sendOrDrop(socket, {op: 'error', message});
      socket.close(1008, message.slice(0, 120));
    }
    cleanup();
  }
};
