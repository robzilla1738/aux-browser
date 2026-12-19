import type {WebSocket} from 'ws';
import {BUILD_PORTS} from '../config.ts';

export const BROWSER_DEBUG_HOST = `127.0.0.1:${BUILD_PORTS.browserCdp}`;

/** A CDP error: `code` is CDP's (−32601 is a method this browser does not have). */
export class CdpError extends Error {
  override name = 'CdpError';
  readonly code: number | string;
  constructor(code: number | string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface BrowserCdpOptions {
  host?: string | (() => string);
  /** Signs the browser's challenge with the installation key (the native host's); without it nothing can be opened. */
  sign?: ((challenge: string) => string | Promise<string>) | undefined;
  timeoutMs?: number;
}

export interface BrowserCdp {
  /** One command; with `sessionId`, on that target's flattened session (`Target.attachToTarget` with `flatten: true`). */
  send<T = unknown>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T>;
  /** Every event the browser sends on this connection (`{method, params, sessionId?}`); answers the unsubscribe. */
  onEvent(listener: (event: CdpEvent) => void): () => void;
  /** Told each time the connection opens (the first time and after it closed). */
  onOpen(listener: () => void): () => void;
  close(): void;
}
export type CdpEvent = {method: string; params: Record<string, unknown>; sessionId?: string};

export function createBrowserCdp({host = BROWSER_DEBUG_HOST, sign, timeoutMs = 30_000}: BrowserCdpOptions): BrowserCdp {
  let socket: WebSocket | null = null, opening: Promise<WebSocket> | null = null, openingAbort: AbortController | null = null, closedEpoch = 0, next = 1;
  const pending = new Map<number, {resolve(value: unknown): void; reject(error: Error): void; socket: WebSocket}>();
  const events = new Set<(event: CdpEvent) => void>(), opens = new Set<() => void>();
  const base = () => `http://${typeof host === 'function' ? host() : host}`;
  const sessionClosed = () => new CdpError('session-closed', 'The browser session closed');

  async function json<T>(path: string, init: RequestInit = {}, signal?: AbortSignal): Promise<T> {
    const combined = signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await globalThis.fetch(`${base()}${path}`, {...init, signal: combined});
    } catch (error) {
      if (signal?.aborted) throw sessionClosed();
      throw error;
    }
    if (signal?.aborted) throw sessionClosed();
    const body = await response.json().catch(() => {
      if (signal?.aborted) throw sessionClosed();
      return {};
    }) as T & {error?: {message?: string}; message?: string};
    if (signal?.aborted) throw sessionClosed();
    if (!response.ok) throw new CdpError(response.status === 401 ? 'unauthorized' : 'unreachable', `${path}: ${response.status} ${body.error?.message ?? body.message ?? ''}`.trim());
    return body;
  }

  const retire = (ws: WebSocket) => {
    if (socket === ws) socket = null;
    for (const [id, call] of pending) {
      if (call.socket !== ws) continue;
      pending.delete(id);
      call.reject(sessionClosed());
    }
  };

  async function open(epoch: number, signal: AbortSignal): Promise<WebSocket> {
    if (!sign) throw new CdpError('unavailable', 'The browser\'s DevTools connection needs the installation key, which this daemon was not given.');
    const {challengeId, challenge} = await json<{challengeId: string; challenge: string}>('/json/challenge', {}, signal);
    const signedChallenge = await sign(challenge);
    if (signal.aborted || epoch !== closedEpoch) throw sessionClosed();
    const session = await json<{token_type?: string; access_token?: string}>('/json/auth/session', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({challengeId, signedChallenge})}, signal);
    if (session.token_type !== 'AuxSessionToken' || !session.access_token) throw new CdpError('unauthorized', 'The browser returned no session token');
    const authorization = `${session.token_type} ${session.access_token}`;
    const {webSocketDebuggerUrl: url} = await json<{webSocketDebuggerUrl?: string}>('/json/version', {headers: {authorization}}, signal);
    if (!url) throw new CdpError('unreachable', 'The browser gave no WebSocket address');
    const {WebSocket: Socket} = await import('ws');
    if (signal.aborted || epoch !== closedEpoch) throw sessionClosed();
    const ws = new Socket(url, {headers: {authorization}, handshakeTimeout: timeoutMs});
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        signal.removeEventListener('abort', onAbort);
        ws.off('open', onOpen);
        ws.off('error', onError);
        ws.off('close', onClose);
        if (error) {
          ws.on('error', () => {});
          ws.close();
          reject(error);
        } else {
          resolve();
        }
      };
      const onOpen = () => finish();
      const onError = () => finish(new CdpError('unreachable', 'The browser WebSocket did not open'));
      const onClose = () => finish(new CdpError('unreachable', 'The browser WebSocket closed before opening'));
      const onAbort = () => finish(sessionClosed());
      if (signal.aborted || epoch !== closedEpoch) return onAbort();
      signal.addEventListener('abort', onAbort, {once: true});
      ws.once('open', onOpen);
      ws.once('error', onError);
      ws.once('close', onClose);
    });
    if (signal.aborted || epoch !== closedEpoch) {
      ws.on('error', () => {});
      ws.close();
      throw sessionClosed();
    }
    ws.on('message', data => {
      let message: {id?: number; result?: unknown; error?: {code: number; message: string}; method?: string; params?: Record<string, unknown>; sessionId?: string};
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      if (message.id === undefined && typeof message.method === 'string') {
        const event: CdpEvent = {method: message.method, params: message.params ?? {}, ...message.sessionId ? {sessionId: message.sessionId} : {}};
        for (const listener of [...events]) listener(event);
        return;
      }
      const call = message.id === undefined ? undefined : pending.get(message.id);
      if (!call) return;
      pending.delete(message.id!);
      if (message.error) call.reject(new CdpError(message.error.code, message.error.message));
      else call.resolve(message.result ?? {});
    });
    ws.on('close', () => retire(ws));
    ws.on('error', () => retire(ws));
    return ws;
  }

  const connected = async () => {
    if (socket) return socket;
    if (!opening) {
      const epoch = closedEpoch;
      const abort = new AbortController();
      openingAbort = abort;
      const attempt = open(epoch, abort.signal).then(ws => {
        if (epoch !== closedEpoch || abort.signal.aborted) {
          ws.on('error', () => {});
          ws.close();
          throw sessionClosed();
        }
        socket = ws;
        for (const listener of [...opens]) listener();
        return ws;
      }).finally(() => {
        if (opening === attempt) {
          opening = null;
          openingAbort = null;
        }
      });
      opening = attempt;
    }
    return opening;
  };

  return {
    async send<T>(method: string, params: Record<string, unknown> = {}, sessionId?: string) {
      const ws = await connected(), id = next++;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (!pending.delete(id)) return;
          reject(new CdpError('timeout', `The browser did not answer ${method} in time`));
        }, timeoutMs);
        pending.set(id, {resolve: value => (clearTimeout(timer), resolve(value as T)), reject: error => (clearTimeout(timer), reject(error)), socket: ws});
        ws.send(JSON.stringify({id, method, params, ...sessionId === undefined ? {} : {sessionId}}), error => {
          if (!error || !pending.delete(id)) return;
          clearTimeout(timer);
          reject(error);
        });
      });
    },
    onEvent(listener) {
      events.add(listener);
      return () => void events.delete(listener);
    },
    onOpen(listener) {
      opens.add(listener);
      return () => void opens.delete(listener);
    },
    close() {
      closedEpoch++;
      const abort = openingAbort;
      opening = null;
      openingAbort = null;
      abort?.abort();
      const ws = socket;
      if (!ws) return;
      retire(ws);
      ws.close();
    },
  };
}
