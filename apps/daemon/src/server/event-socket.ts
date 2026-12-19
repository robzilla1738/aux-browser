import type {WebSocket} from 'ws';
import {matchesPattern, type EventData} from '../bus.ts';
import {EXTENSION_ORIGIN} from '../config.ts';
import type {Daemon} from '../daemon.ts';
import type {SocketHandler, SocketRequest} from './sockets.ts';

export const COALESCE_MS = 16, PING_MS = 15_000, MAX_BUFFERED = 1024 * 1024;
const PING_FRAME = JSON.stringify({op: 'ping'});
const MAX_PATTERNS = 64, MAX_PATTERN_LENGTH = 128, MAX_SUBSCRIPTION_BYTES = 16_384;

// Shared heartbeat timer across all local daemon WebSockets (/ws/event-bus, /ws/sessions, /ws/agent-chat, /ws/terminal):
// aligns all idle keepalives into one wakeup and skips redundant pings when frames were already sent recently.
const socketHeartbeats = new Map<WebSocket, {frame: string; lastSentAt: number}>();
let sharedPingTimer: NodeJS.Timeout | undefined;
const stopSharedPing = () => {
  if (!sharedPingTimer) return;
  clearInterval(sharedPingTimer);
  sharedPingTimer = undefined;
};
const ensureSharedPing = () => {
  if (sharedPingTimer || socketHeartbeats.size === 0) return;
  sharedPingTimer = setInterval(() => {
    const now = Date.now();
    for (const [socket, entry] of socketHeartbeats) {
      if (socket.readyState !== 1) {
        socketHeartbeats.delete(socket);
        continue;
      }
      if (now - entry.lastSentAt < PING_MS - 1_000) continue;
      if (!sendOrDrop(socket, entry.frame)) socketHeartbeats.delete(socket);
    }
    if (socketHeartbeats.size === 0) stopSharedPing();
  }, PING_MS);
  sharedPingTimer.unref();
};

/** Marks recent outbound traffic on `socket` so the shared heartbeat skips redundant pings while active. */
export function touchSocketHeartbeat(socket: WebSocket): void {
  const entry = socketHeartbeats.get(socket);
  if (entry) entry.lastSentAt = Date.now();
}

/** Registers `socket` on the shared 15 s heartbeat timer; returns its unregister cleanup. */
export function registerSocketHeartbeat(socket: WebSocket, frame = PING_FRAME): () => void {
  const entry = {frame, lastSentAt: Date.now()};
  socketHeartbeats.set(socket, entry);
  ensureSharedPing();
  return () => {
    if (socketHeartbeats.get(socket) === entry) socketHeartbeats.delete(socket);
    if (socketHeartbeats.size === 0) stopSharedPing();
  };
}
/** The engine's raw feed: one event per agent event of every chat, which the chat streams read in process. */
const ENGINE_EVENTS = 'session:event';

/** Whether `patterns` ask for `name`. A wildcard never takes the engine's feed: `session:*`, which phones before the list's
 * own events subscribed to, would otherwise hear every streamed token of every chat. */
const subscribes = (patterns: readonly string[], name: string) =>
  name === ENGINE_EVENTS ? patterns.includes(name) : patterns.some(pattern => matchesPattern(pattern, name));

/** `data` as a subscriber gets it: a chat inside it travels without its system prompt. */
export function withoutSystemPrompt(data: EventData): EventData {
  const session = data.session;
  if (!session || typeof session !== 'object' || !('systemPrompt' in session)) return data;
  const {systemPrompt: _dropped, ...rest} = session as Record<string, unknown>;
  return {...data, session: rest};
}

/** Sends with backpressure: a slow subscriber is closed (1013), a failed send closes it (1011). A string is an already encoded frame. */
export function sendOrDrop(socket: WebSocket, message: object | string): boolean {
  if (socket.readyState !== 1) return false;
  if (socket.bufferedAmount > MAX_BUFFERED) {
    socket.close(1013, 'subscriber too slow');
    return false;
  }
  try {
    socket.send(typeof message === 'string' ? message : JSON.stringify(message), error => {
      if (error) socket.close(1011, 'send failed');
    });
    touchSocketHeartbeat(socket);
    return true;
  } catch {
    socket.close(1011, 'send failed');
    return false;
  }
}

export function eventSocket(daemon: Daemon): SocketHandler {
  return (socket: WebSocket, {url, accountId, clientKind, request, chatSpace}: SocketRequest) => {
    let patterns = url.searchParams.getAll('pattern');
    const pending = new Map<string, {name: string; data: EventData; timer: NodeJS.Timeout}>();
    const listens = (name: string) => subscribes(patterns, name);
    // Paired and in-process clients retain their handshake's pattern limits. Only the local Agent extension can revise its subscription.
    if (clientKind === 'agent-manager-extension' && request.headers.origin === EXTENSION_ORIGIN) {
      socket.on('message', (data, binary) => {
        if (binary) return;
        const text = String(data);
        if (Buffer.byteLength(text) > MAX_SUBSCRIPTION_BYTES) return;
        let frame: {op?: unknown; revision?: unknown; patterns?: unknown} | null;
        try { frame = JSON.parse(text); } catch { return; }
        if (frame?.op !== 'subscribe' || typeof frame.revision !== 'number' || !Number.isSafeInteger(frame.revision) || frame.revision < 1 ||
          !Array.isArray(frame.patterns) || frame.patterns.length > MAX_PATTERNS || !frame.patterns.every(pattern => typeof pattern === 'string' && pattern.length > 0 && pattern.length <= MAX_PATTERN_LENGTH)) return;
        patterns = [...new Set<string>(frame.patterns)];
        for (const [key, entry] of pending) {
          if (listens(entry.name)) continue;
          clearTimeout(entry.timer);
          pending.delete(key);
        }
        sendOrDrop(socket, {op: 'subscribed', revision: frame.revision});
      });
    }
    // Deleted sessions are gone by publication time. Remember their ids, never their messages.
    const visible = chatSpace?.ids();
    const off = daemon.bus.onAny(({name, data}) => {
      if (typeof name !== 'string' || data?.accountId !== accountId) return;
      if (!chatSpace && request?.headers.origin === EXTENSION_ORIGIN &&
          (data.session || typeof data.projectId === 'string' || typeof data.routineId === 'string' || name === 'audio-brain:updated' || typeof data.sessionId === 'string' || typeof data.chatId === 'string' || typeof data.coordinatorId === 'string')) return;
      if (chatSpace && visible) {
        if (typeof data.projectId === 'string' && !chatSpace.hasProject(data.projectId)) return;
        if (typeof data.routineId === 'string' && !chatSpace.hasRoutine(data.routineId)) return;
        if (data.session) data = {...data, session: chatSpace.present(data.session)};
        const id = data.sessionId ?? data.chatId ?? data.coordinatorId ?? (data.session as {id?: unknown} | undefined)?.id;
        if (name === 'audio-brain:updated') {
          if ((data.spaceId ?? chatSpace.homeSpaceId) !== chatSpace.spaceId) return;
        } else if (typeof id === 'string') {
          if (name === 'session:deleted') {
            if (!visible.delete(id)) return;
          } else if (name === 'session:created' || name === 'session:updated') {
            const binding = (data.session as {browserBinding?: {spaceId?: string; profileId?: string}} | undefined)?.browserBinding;
            const belongs = binding?.spaceId && binding?.profileId
              ? binding.spaceId === chatSpace.spaceId && binding.profileId === chatSpace.profileId
              : chatSpace.includes(id);
            if (!belongs) {
              visible.delete(id);
              clearTimeout(pending.get(id)?.timer);
              pending.delete(id);
              return;
            }
            visible.add(id);
          } else if (!visible.has(id)) return;
        }
      }
      // A coalesced update sent after deletion would put this chat back on the phone.
      if (name === 'session:deleted' && typeof data.sessionId === 'string') {
        clearTimeout(pending.get(data.sessionId)?.timer);
        pending.delete(data.sessionId);
      }
      if (!listens(name)) return;
      if (name !== 'session:updated') return void sendOrDrop(socket, {op: 'event', name, data: withoutSystemPrompt(data)});
      const session = data.session as {id?: unknown} | undefined, key = String(data.sessionId ?? session?.id ?? ''), waiting = pending.get(key);
      // The first update arms the timer; later ones within it replace what will be sent.
      if (waiting) return void Object.assign(waiting, {name, data});
      const entry = {name, data, timer: setTimeout(() => {
        pending.delete(key);
        sendOrDrop(socket, {op: 'event', name: entry.name, data: withoutSystemPrompt(entry.data)});
      }, COALESCE_MS)};
      pending.set(key, entry);
    });
    const stopPing = registerSocketHeartbeat(socket);
    socket.on('close', () => {
      off();
      stopPing();
      for (const {timer} of pending.values()) clearTimeout(timer);
    });
    // Paired in-process streams wire their receiver immediately after attaching this route.
    if (url.searchParams.get('ready') === '1') queueMicrotask(() => sendOrDrop(socket, {op: 'ready'}));
  };
}
