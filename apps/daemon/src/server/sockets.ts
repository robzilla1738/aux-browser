// WebSockets. An upgrade passes the same checks as a request (readiness, Host, the token), with the
// token offered either in the Authorization header or as the subprotocol entry `aux.daemon.auth.<token>`,
// which the server answers with, as a browser requires. A path nothing has claimed is refused before
// the upgrade.
import type {IncomingMessage} from 'node:http';
import type {Duplex} from 'node:stream';
import type {WebSocket, WebSocketServer} from 'ws';
import {tokenFromHeader, tokenFromProtocols, type ClientKind} from '../auth/authority.ts';
import {HTTP_ROUTES} from '../contract/http.gen.ts';
import type {Daemon} from '../daemon.ts';
import {EXTENSION_ORIGIN} from '../config.ts';
import type {ChatSpace} from '../chat-space.ts';
import {STATUS, type ErrorCode} from '../errors.ts';
import {lazy} from '../lazy.ts';
import type {Account} from '../data/accounts.ts';
import {errorBody, isOwnHost, originAllowed} from './app.ts';
import {isLoopbackAddress} from './peer.ts';

export interface SocketRequest {
  url: URL;
  chatSpace?: ChatSpace | undefined;
  /** The values of the path's `:name` parts. */
  params: Record<string, string>;
  clientKind: ClientKind;
  /** The account the socket is scoped to: `accountId` in the query string, or the current account. */
  accountId: number;
  account: Account;
  request: IncomingMessage;
}
export type SocketHandler = (socket: WebSocket, request: SocketRequest) => void;

export interface Sockets {
  /** Claims a path (`/ws/sessions/:sessionId`). Returns the function that gives it up. */
  route(pattern: string, handler: SocketHandler): () => void;
  /** The paths claimed so far. */
  claimed(): string[];
  /** An in-process socket on a claimed path (Remote Control's host link carries a remote page's socket this way): the
   * route's handler gets `socket`, which must behave as a `ws` WebSocket, for `accountId`, as a token-holding `clientKind`
   * would. False when no route claims the path. The caller has made its own checks; this makes none. */
  attach(path: string, socket: WebSocket, options: {accountId: number; clientKind: ClientKind}): boolean;
  /** For the HTTP server's `upgrade` event. */
  upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void;
  /** Ends every open socket and waits for each to close. */
  close(): Promise<void>;
}

const STATUS_TEXT: Partial<Record<number, string>> = {400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 501: 'Not Implemented', 503: 'Service Unavailable'};

function matchPath(pattern: string, path: string): Record<string, string> | undefined {
  const wanted = pattern.split('/'), given = path.split('/');
  if (wanted.length !== given.length) return undefined;
  const params: Record<string, string> = {};
  for (const [index, part] of wanted.entries()) {
    const value = given[index]!;
    if (part.startsWith(':')) {
      if (!value) return undefined;
      params[part.slice(1)] = decodeURIComponent(value);
    } else if (part !== value) return undefined;
  }
  return params;
}

/** The contract's paths that are WebSockets. */
const SOCKET_PATHS = HTTP_ROUTES.filter(([method, route]) => method === 'GET' && (/^\/(ws|agents\/chat)\//.test(route) || route === '/extension-bridge/extension')).map(([, route]) => route);

export function createSockets(daemon: Daemon): Sockets {
  const routes = new Map<string, SocketHandler>();
  // The WebSocket library loads with the first upgrade, not at start.
  let server: WebSocketServer | undefined;
  let closed = false;
  const loadServer = lazy('websockets', async () => server = new (await import('ws')).WebSocketServer({noServer: true, maxPayload: 256 * 1024 * 1024,
    handleProtocols: protocols => [...protocols].find(protocol => protocol.startsWith('aux.daemon.auth.')) ?? false}));

  /** 4e: the write boundary asserts this process still owns the Aux home; a daemon that lost it refuses the upgrade. */
  const ownsHome = () => {
    try {
      daemon.boundary.assertOwner();
      return true;
    } catch (error) {
      daemon.logger.error('This daemon no longer owns the home', {error});
      return false;
    }
  };
  const refuse = (socket: Duplex, code: ErrorCode, message: string) => {
    const body = JSON.stringify(errorBody(code, message)), status = STATUS[code];
    socket.end(`HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? 'Error'}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
  };

  return {
    route(pattern, handler) {
      if (routes.has(pattern)) throw Error(`${pattern} is already claimed`);
      routes.set(pattern, handler);
      return () => void routes.delete(pattern);
    },
    claimed: () => [...routes.keys()],
    attach(target, socket, {accountId, clientKind}) {
      const url = new URL(target, `http://127.0.0.1:${daemon.port}`), account = daemon.data.accounts.getAccount(accountId);
      if (!account) return false;
      for (const [pattern, handler] of routes) {
        const params = matchPath(pattern, url.pathname);
        if (!params) continue;
        handler(socket, {url, params, clientKind, accountId, account, request: {headers: {}, socket: {remoteAddress: '127.0.0.1'}} as unknown as IncomingMessage});
        return true;
      }
      return false;
    },
    upgrade(request, socket, head) {
      socket.on('error', () => socket.destroy());
      void (async () => {
        if (daemon.shuttingDown || !daemon.ready) return refuse(socket, 'SERVICE_UNAVAILABLE', daemon.shuttingDown ? 'Aux is shutting down' : 'Daemon startup is still in progress.');
        if (!isLoopbackAddress(request.socket.remoteAddress)) return refuse(socket, 'FORBIDDEN', 'Local connections only.');
        if (!isOwnHost(request.headers.host, daemon.port)) return refuse(socket, 'FORBIDDEN', 'Invalid Host header.');
        const offered = tokenFromHeader(request.headers.authorization) ?? tokenFromProtocols(request.headers['sec-websocket-protocol'])?.token;
        const checked = offered ? await daemon.authority.check(offered) : undefined;
        if (!checked?.ok) return refuse(socket, 'UNAUTHORIZED', 'Missing or invalid daemon Authorization.');
        if (!ownsHome()) return refuse(socket, 'INTERNAL_SERVER_ERROR', 'Internal Server Error');
        const url = new URL(request.url ?? '/', `http://${request.headers.host}`), header = (name: string) => [request.headers[name]].flat()[0];
        if (!originAllowed(daemon, {method: 'GET', path: url.pathname, origin: header('origin'), fetchSite: header('sec-fetch-site'), fetchMode: header('sec-fetch-mode')}))
          return refuse(socket, 'FORBIDDEN', 'Untrusted request origin.');
        const given = url.searchParams.get('accountId');
        if (given !== null && !/^\d+$/.test(given)) return refuse(socket, 'BAD_REQUEST', 'accountId must be a non-negative integer');
        if (!ownsHome()) return refuse(socket, 'INTERNAL_SERVER_ERROR', 'Internal Server Error');
        const accountId = given === null ? daemon.data.accounts.getCurrentAccountId() : Number(given), account = daemon.data.accounts.getAccount(accountId);
        if (!account) return refuse(socket, 'NOT_FOUND', 'Account not found');
        for (const [pattern, handler] of routes) {
          const params = matchPath(pattern, url.pathname);
          if (!params) continue;
          const standalone = pattern === '/code/terminal/:sessionId' && (params.sessionId === '~' ||
            (await import('../../../../vendor/aux-daemon/namespaces/code-terminal-slots.mjs')).isTerminalTab(params.sessionId!));
          let space: ChatSpace | undefined;
          if (!standalone && params.sessionId && !url.searchParams.has('chatSpace') && header('origin') === EXTENSION_ORIGIN) {
            return refuse(socket, 'BAD_REQUEST', 'Missing chat Space');
          }
          if (url.searchParams.has('chatSpace')) {
            try {
              space = (await import('../chat-space.ts')).chatSpace(daemon, accountId, url.searchParams.get('chatSpace'));
            } catch { return refuse(socket, 'BAD_REQUEST', 'Invalid chat Space'); }
            if (space && params.sessionId && !standalone && !space.includes(params.sessionId)) return refuse(socket, 'NOT_FOUND', 'Session not found');
          }
          const wsServer = await loadServer();
          if (closed || daemon.shuttingDown) return refuse(socket, 'SERVICE_UNAVAILABLE', 'Aux is shutting down');
          wsServer.handleUpgrade(request, socket, head, opened => {
            if (closed || daemon.shuttingDown) return void opened.terminate();
            opened.on('error', error => daemon.logger.debug('socket error', {path: url.pathname, error}));
            handler(opened, {url, params, chatSpace: space, clientKind: checked.clientKind, accountId, account, request});
          });
          return;
        }
        if (SOCKET_PATHS.some(pattern => matchPath(pattern, url.pathname))) return refuse(socket, 'NOT_IMPLEMENTED', `${url.pathname} is not built in Aux's own daemon yet.`);
        return refuse(socket, 'NOT_FOUND', 'API not found');
      })().catch(error => {
        daemon.logger.error('upgrade failed', {error});
        socket.destroy();
      });
    },
    async close() {
      closed = true;
      const clients = [...server?.clients ?? []];
      await Promise.all(clients.map(client => new Promise<void>(resolve => {
        if (client.readyState === 3) return resolve();
        client.once('close', () => resolve());
        client.terminate();
      })));
      await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve());
    },
  };
}
