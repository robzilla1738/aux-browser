// The host link's socket to the relay (host-link.ts RelaySocket): the `ws` client, its upgrade sealed in the post-quantum
// service channel once the relay's address is pinned (auth/service-fetch.ts). Sealed, the host token travels only inside
// the upgrade's sealed request, the relay's first message is its sealed answer (status and `aux-relay-features`), and
// `open` follows only once that answer authenticates; a renewal goes as a sealed `POST …/auth` instead of in band.
// Unpinned, it is the plain `ws` socket it always was.
import {EventEmitter} from 'node:events';
import type {WebSocket as Ws} from 'ws';
import {serviceFetch, serviceSocket} from '../auth/service-fetch.ts';
import type {RelaySocket, RenewalAnswer} from './host-link.ts';

const FORWARDED = ['upgrade', 'unexpected-response', 'open', 'message', 'error'] as const;

export function connectRelay(url: string, hostToken: string, WebSocket: typeof Ws): RelaySocket {
  const events = new EventEmitter();
  let ws: Ws | undefined, ended = false, sealed = false;
  const end = (code: number) => {
    if (ended) return;
    ended = true;
    events.emit('close', code);
  };
  void (async () => {
    const {url: address, headers, accept} = await serviceSocket(url, {authorization: `Bearer ${hostToken}`});
    if (ended) return;
    const socket = ws = new WebSocket(address, {headers});
    socket.on('close', code => end(code));
    socket.on('error', error => events.emit('error', error));
    if (!accept) {
      for (const name of FORWARDED.filter(name => name !== 'error')) socket.on(name, (...args: unknown[]) => events.emit(name, ...args));
      return;
    }
    sealed = true;
    // Frames that come while the answer is being checked wait for it, in order.
    let waiting: unknown[] | undefined = [];
    socket.on('unexpected-response', (request, response) => events.emit('unexpected-response', request, response));
    socket.on('message', data => {
      if (!waiting) return events.emit('message', data);
      if (waiting.length) return waiting.push(data);
      waiting.push(data);
      void accept(Buffer.isBuffer(data) ? data.toString('utf8') : String(data)).then(reply => {
        if (ended) return;
        if (reply.status !== 101) {
          events.emit('unexpected-response', undefined, {statusCode: reply.status});
          return;
        }
        const queued = waiting!.slice(1);
        waiting = undefined;
        events.emit('upgrade', {headers: Object.fromEntries(reply.headers)});
        events.emit('open');
        for (const frame of queued) events.emit('message', frame);
      }, error => {
        events.emit('error', error);
        socket.terminate();
      });
    });
  })().catch(error => {
    events.emit('error', error instanceof Error ? error : new Error(String(error)));
    end(1006);
  });
  return {
    send(text, callback) {
      if (ws) ws.send(text, callback);
      else callback?.(new Error('The relay socket is not open'));
    },
    close(code, reason) { if (ws) ws.close(code, reason); else end(code ?? 1000); },
    terminate() { if (ws) ws.terminate(); else end(1006); },
    on(event: string, listener: (...args: never[]) => void) { events.on(event, listener as (...args: unknown[]) => void); return this; },
    /** Sealed, the renewal is a sealed HTTP call to the relay, so the token never crosses the socket. */
    renew: token => sealed ? renewal(url, token) : undefined,
  } as RelaySocket;
}

async function renewal(connectUrl: string, token: string): Promise<RenewalAnswer> {
  const url = new URL(connectUrl.replace(/^ws/, 'http'));
  url.pathname = url.pathname.replace(/\/connect$/, '/auth');
  url.search = '';
  const response = await serviceFetch(url, {method: 'POST', headers: {authorization: `Bearer ${token}`, accept: 'application/json'}, signal: AbortSignal.timeout(20_000)});
  const body = await response.json().catch(() => null) as {ok?: unknown; expiresAt?: unknown} | null;
  if (!response.ok || typeof body?.ok !== 'boolean') throw new Error(`The relay answered the renewal ${response.status}`);
  return body.ok && (typeof body.expiresAt === 'number' || typeof body.expiresAt === 'string') ? {ok: true, expiresAt: body.expiresAt} : {ok: false};
}
