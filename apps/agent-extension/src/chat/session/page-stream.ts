// A chat's stream as a page opens it: the daemon's socket for the chat, the page's clock and frames,
// dead-socket heartbeat detection, and immediate reconnect wake-up after sleep or focus return.
import type {Daemon} from '../../platform/daemon.ts';
import type {StoreOptions} from './store.ts';
import {openStream, type Socket} from './stream-client.ts';

// Daemon sends `{op: 'ping'}` every 15 s; 45 s of complete silence means a half-open zombie socket (e.g. post-sleep).
const HEARTBEAT_TIMEOUT_MS = 45_000;
const OPEN_TIMEOUT_MS = 15_000;
// Background tabs suspend requestAnimationFrame; flush batched deltas on a fallback timer so memory never grows unboundedly.
const FLUSH_FALLBACK_MS = 150;

function onWake(trigger: () => void) {
  const visible = () => {
    if (typeof document === 'undefined' || !document.hidden) trigger();
  };
  addEventListener('online', trigger);
  addEventListener('focus', trigger);
  document?.addEventListener?.('visibilitychange', visible);
  return () => {
    removeEventListener('online', trigger);
    removeEventListener('focus', trigger);
    document?.removeEventListener?.('visibilitychange', visible);
  };
}

export const pageStream =
  (daemon: Daemon): StoreOptions['openStream'] =>
  (id, handlers, accountId) =>
    openStream({
      ...handlers,
      connect: async cursor => {
        const {url, protocol} = await daemon.socketAddress(`/agents/chat/${encodeURIComponent(id)}`, accountId);
        const address = new URL(url);
        address.searchParams.set('checkpoint', '1');
        if (cursor) {
          address.searchParams.set('runId', cursor.runId);
          address.searchParams.set('afterSeq', String(cursor.afterSeq));
        }
        return new WebSocket(address, protocol) as unknown as Socket;
      },
      newId: () => crypto.randomUUID(),
      now: Date.now,
      later: (run, ms) => setTimeout(run, ms),
      cancel: timer => clearTimeout(timer as Parameters<typeof clearTimeout>[0]),
      nextFrame: run => void requestAnimationFrame(run),
      flushFallbackMs: FLUSH_FALLBACK_MS,
      // Loopback daemon sockets stay reachable even when navigator.onLine briefly drops on wake.
      onWake,
      heartbeatMs: HEARTBEAT_TIMEOUT_MS,
      openTimeoutMs: OPEN_TIMEOUT_MS,
    });
