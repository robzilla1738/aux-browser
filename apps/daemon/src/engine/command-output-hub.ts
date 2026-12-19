// In-memory CommandOutputHub for streaming live command stdout/stderr only to expanded UI subscribers.
// Collapsed commands never bloat the transcript or flood the main chat WebSocket:
// - 100ms coalesced incremental appends (`mode: 'append'`) for normal output rates;
// - 500ms tail-replace (`mode: 'replace'`) when output bursts or wraps the bounded ring buffer.
import type {WebSocket} from 'ws';

export const COMMAND_OUTPUT_MAX_BYTES = 512 * 1024;
export const COMMAND_OUTPUT_APPEND_MS = 100;
export const COMMAND_OUTPUT_REPLACE_MS = 500;
export const COMMAND_OUTPUT_BURST_BYTES = 32 * 1024;
const MAX_HUB_ENTRIES = 128;

export interface CommandOutputFrame {
  op: 'commandOutput';
  protocolVersion: 1;
  sessionId: string;
  toolCallId: string;
  mode: 'append' | 'replace';
  data: string;
  totalBytes: number;
  truncated: boolean;
}

type Sender = (frame: CommandOutputFrame) => boolean;

interface Subscriber {
  socket: WebSocket;
  send: Sender;
  pendingAppend: string;
  needsReplace: boolean;
  timer?: ReturnType<typeof setTimeout> | undefined;
  timerMode?: 'append' | 'replace' | undefined;
}

interface CommandEntry {
  accountId: number;
  sessionId: string;
  toolCallId: string;
  buffer: string;
  bufferBytes: number;
  totalBytes: number;
  truncated: boolean;
  subscribers: Map<WebSocket, Subscriber>;
  updatedAt: number;
}

function tailSliceUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return text;
  // Walk forward past any UTF-8 continuation bytes (10xxxxxx) so we never split a multibyte rune.
  let start = buf.byteLength - maxBytes;
  while (start < buf.byteLength && (buf[start]! & 0b1100_0000) === 0b1000_0000) start += 1;
  return buf.subarray(start).toString('utf8');
}

export interface CommandOutputHubOptions {
  maxBytes?: number;
  appendCoalesceMs?: number;
  replaceCoalesceMs?: number;
  burstBytes?: number;
  maxEntries?: number;
}

export function createCommandOutputHub(options: CommandOutputHubOptions = {}) {
  const maxBytes = options.maxBytes ?? COMMAND_OUTPUT_MAX_BYTES;
  const appendMs = options.appendCoalesceMs ?? COMMAND_OUTPUT_APPEND_MS;
  const replaceMs = options.replaceCoalesceMs ?? COMMAND_OUTPUT_REPLACE_MS;
  const burstBytes = options.burstBytes ?? COMMAND_OUTPUT_BURST_BYTES;
  const maxEntries = options.maxEntries ?? MAX_HUB_ENTRIES;

  const entries = new Map<string, CommandEntry>();
  const socketKeys = new Map<WebSocket, Set<string>>();

  const entryKey = (accountId: number, sessionId: string, toolCallId: string) => `${accountId}:${sessionId}:${toolCallId}`;

  const getOrCreate = (accountId: number, sessionId: string, toolCallId: string): CommandEntry => {
    const k = entryKey(accountId, sessionId, toolCallId);
    let entry = entries.get(k);
    if (entry) {
      entries.delete(k);
      entries.set(k, entry);
      return entry;
    }
    entry = {
      accountId,
      sessionId,
      toolCallId,
      buffer: '',
      bufferBytes: 0,
      totalBytes: 0,
      truncated: false,
      subscribers: new Map(),
      updatedAt: Date.now(),
    };
    entries.set(k, entry);
    // Evict oldest unsubscribed entry when above LRU cap.
    if (entries.size > maxEntries) {
      for (const [oldKey, oldEntry] of entries) {
        if (oldEntry.subscribers.size === 0) {
          entries.delete(oldKey);
          break;
        }
      }
    }
    return entry;
  };

  const clearSubTimer = (sub: Subscriber) => {
    if (sub.timer !== undefined) {
      clearTimeout(sub.timer);
      sub.timer = undefined;
      sub.timerMode = undefined;
    }
  };

  const removeSub = (k: string, entry: CommandEntry, socket: WebSocket) => {
    const sub = entry.subscribers.get(socket);
    if (!sub) return;
    clearSubTimer(sub);
    entry.subscribers.delete(socket);
    const set = socketKeys.get(socket);
    if (set) {
      set.delete(k);
      if (set.size === 0) socketKeys.delete(socket);
    }
  };

  const flushSubscriber = (k: string, entry: CommandEntry, sub: Subscriber) => {
    sub.timer = undefined;
    sub.timerMode = undefined;
    if (!entry.subscribers.has(sub.socket)) return;
    const mode: 'append' | 'replace' = sub.needsReplace ? 'replace' : 'append';
    const data = mode === 'replace' ? entry.buffer : sub.pendingAppend;
    sub.pendingAppend = '';
    sub.needsReplace = false;
    if (!data && mode === 'append') return;
    const ok = sub.send({
      op: 'commandOutput',
      protocolVersion: 1,
      sessionId: entry.sessionId,
      toolCallId: entry.toolCallId,
      mode,
      data,
      totalBytes: entry.totalBytes,
      truncated: entry.truncated,
    });
    if (!ok) removeSub(k, entry, sub.socket);
  };

  const scheduleFlush = (k: string, entry: CommandEntry, sub: Subscriber) => {
    const desiredMode: 'append' | 'replace' = sub.needsReplace ? 'replace' : 'append';
    const targetMs = desiredMode === 'replace' ? replaceMs : appendMs;
    if (sub.timer !== undefined) {
      // Only reschedule when upgrading from fast append (100ms) -> tail-replace (500ms), never resetting an active replace timer.
      if (desiredMode === 'replace' && sub.timerMode !== 'replace') {
        clearSubTimer(sub);
        sub.timerMode = 'replace';
        sub.timer = setTimeout(() => flushSubscriber(k, entry, sub), targetMs);
        sub.timer.unref?.();
      }
      return;
    }
    sub.timerMode = desiredMode;
    sub.timer = setTimeout(() => flushSubscriber(k, entry, sub), targetMs);
    sub.timer.unref?.();
  };

  return {
    /** Record a new output chunk in memory; delivers ONLY to expanded subscribers. */
    append(accountId: number, sessionId: string, toolCallId: string, chunk: string): void {
      if (!chunk) return;
      const k = entryKey(accountId, sessionId, toolCallId);
      const entry = getOrCreate(accountId, sessionId, toolCallId);
      const chunkBytes = Buffer.byteLength(chunk, 'utf8');
      entry.totalBytes += chunkBytes;
      entry.updatedAt = Date.now();

      let wrapped = false;
      if (entry.bufferBytes + chunkBytes <= maxBytes) {
        entry.buffer += chunk;
        entry.bufferBytes += chunkBytes;
      } else {
        entry.buffer = tailSliceUtf8(entry.buffer + chunk, maxBytes);
        entry.bufferBytes = Buffer.byteLength(entry.buffer, 'utf8');
        entry.truncated = true;
        wrapped = true;
      }

      if (entry.subscribers.size === 0) return;

      for (const sub of [...entry.subscribers.values()]) {
        if (wrapped || sub.needsReplace || Buffer.byteLength(sub.pendingAppend, 'utf8') + chunkBytes > burstBytes) {
          sub.needsReplace = true;
          sub.pendingAppend = '';
        } else {
          sub.pendingAppend += chunk;
        }
        scheduleFlush(k, entry, sub);
      }
    },

    /** Replace the current output snapshot (for tools that emit cumulative partial text). */
    replace(accountId: number, sessionId: string, toolCallId: string, fullText: string): void {
      const k = entryKey(accountId, sessionId, toolCallId);
      const entry = getOrCreate(accountId, sessionId, toolCallId);
      if (fullText === entry.buffer) return;
      // Fast incremental append path when `fullText` strictly extends `entry.buffer`!
      if (!entry.truncated && fullText.startsWith(entry.buffer)) {
        const delta = fullText.slice(entry.buffer.length);
        if (delta) this.append(accountId, sessionId, toolCallId, delta);
        return;
      }
      const rawBytes = Buffer.byteLength(fullText, 'utf8');
      entry.totalBytes = Math.max(entry.totalBytes, rawBytes);
      entry.updatedAt = Date.now();
      if (rawBytes > maxBytes) {
        entry.buffer = tailSliceUtf8(fullText, maxBytes);
        entry.bufferBytes = Buffer.byteLength(entry.buffer, 'utf8');
        entry.truncated = true;
      } else {
        entry.buffer = fullText;
        entry.bufferBytes = rawBytes;
      }
      for (const sub of [...entry.subscribers.values()]) {
        sub.needsReplace = true;
        sub.pendingAppend = '';
        scheduleFlush(k, entry, sub);
      }
    },

    /** Subscribe a socket when the user expands a command card; immediately delivers current tail. */
    subscribe(socket: WebSocket, accountId: number, sessionId: string, toolCallId: string, send: Sender): void {
      const k = entryKey(accountId, sessionId, toolCallId);
      const entry = getOrCreate(accountId, sessionId, toolCallId);
      const existing = entry.subscribers.get(socket);
      if (existing) {
        clearSubTimer(existing);
        existing.send = send;
        existing.pendingAppend = '';
        existing.needsReplace = false;
      } else {
        const sub: Subscriber = {socket, send, pendingAppend: '', needsReplace: false};
        entry.subscribers.set(socket, sub);
        let keys = socketKeys.get(socket);
        if (!keys) socketKeys.set(socket, keys = new Set());
        keys.add(k);
      }
      // Deliver current buffered snapshot immediately on expand (and on re-subscribe).
      const ok = send({
        op: 'commandOutput',
        protocolVersion: 1,
        sessionId,
        toolCallId,
        mode: 'replace',
        data: entry.buffer,
        totalBytes: entry.totalBytes,
        truncated: entry.truncated,
      });
      if (!ok) removeSub(k, entry, socket);
    },

    unsubscribe(socket: WebSocket, accountId: number, sessionId: string, toolCallId?: string): void {
      if (toolCallId) {
        const k = entryKey(accountId, sessionId, toolCallId);
        const entry = entries.get(k);
        if (entry) removeSub(k, entry, socket);
        return;
      }
      const prefix = `${accountId}:${sessionId}:`;
      for (const k of [...(socketKeys.get(socket) ?? [])]) {
        if (!k.startsWith(prefix)) continue;
        const entry = entries.get(k);
        if (entry) removeSub(k, entry, socket);
      }
    },

    detachSocket(socket: WebSocket): void {
      for (const k of [...(socketKeys.get(socket) ?? [])]) {
        const entry = entries.get(k);
        if (entry) removeSub(k, entry, socket);
      }
      socketKeys.delete(socket);
    },

    disposeSession(accountId: number, sessionId: string): void {
      const prefix = `${accountId}:${sessionId}:`;
      for (const [k, entry] of [...entries]) {
        if (!k.startsWith(prefix)) continue;
        for (const socket of [...entry.subscribers.keys()]) removeSub(k, entry, socket);
        entries.delete(k);
      }
    },

    snapshot(accountId: number, sessionId: string, toolCallId: string): {data: string; totalBytes: number; truncated: boolean} | undefined {
      const entry = entries.get(entryKey(accountId, sessionId, toolCallId));
      return entry ? {data: entry.buffer, totalBytes: entry.totalBytes, truncated: entry.truncated} : undefined;
    },

    subscriberCount(accountId: number, sessionId: string, toolCallId: string): number {
      return entries.get(entryKey(accountId, sessionId, toolCallId))?.subscribers.size ?? 0;
    },
  };
}

export type CommandOutputHub = ReturnType<typeof createCommandOutputHub>;
