import {randomUUID} from 'node:crypto';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {Hono, type Context, type MiddlewareHandler} from 'hono';
import {isClientKind, CLIENT_KINDS, NONCE_BYTES, parseNonce, tokenFromHeader, tokenFromProtocols, type ClientKind} from '../auth/authority.ts';
import {corsOrigins, trustedOrigins} from '../config.ts';
import {HTTP_ROUTES, PROCEDURE_MOUNTS} from '../contract/http.gen.ts';
import type {Daemon} from '../daemon.ts';
import {DaemonError, STATUS, badRequest, notFound, type ErrorCode} from '../errors.ts';
import {buildHealth} from '../health.ts';
import {lazy} from '../lazy.ts';
import {requestScope} from '../log.ts';
import type {Account} from '../data/accounts.ts';
import type {Api} from '../trpc/api.ts';
import {isLoopbackAddress, peerOf} from './peer.ts';

export type Variables = {clientKind: ClientKind; accountId: number; account: Account;
  /** Set by a route whose refusal is an answer it expects (a signed-out account's 401), which it logs itself: not a failure. */
  expectedRefusal?: true};
export type Env = {Variables: Variables};

const HELP_PAGES = ['slack', 'telegram', 'discord', 'grok-bot', 'dots', 'muse', 'duet'].map(name => `/help/channels-${name}.md`);
/** Answered without a token. */
const PUBLIC = new Set(['/', '/health', '/auth/daemon/challenge', '/auth/daemon/session', '/mcp/oauth/callback', ...HELP_PAGES]);
/** Answered while the daemon is still starting. */
const ALWAYS = new Set(['/', '/health', '/shutdown', '/auth/daemon/challenge', '/auth/daemon/session', '/auth/daemon/verify']);
/** Route groups scoped to an account, named by `accountId` in the query string. */
const ACCOUNT_SCOPED = ['/project/*', '/session/*', '/sessions/*', '/agent/*', '/agents/*', '/ws/*'];
/** A POST here with a body must be JSON. */
const JSON_ONLY = ['/auth/daemon/', '/session/for-chrome/'];
const NOT_OFFERED: ReadonlySet<string> = new Set(['ALL /stt/transcribe', 'POST /agents/debug/tools/webfetch', 'POST /agents/debug/tools/websearch', 'POST /auth/callback/exchange', 'POST /auth/callback/report', 'GET /auth/callback/status']);
const LOOPBACK_NAMES = ['localhost', '127.0.0.1', '[::1]'];
const CORS_METHODS = 'GET,POST,PUT,PATCH,DELETE,OPTIONS';
const CORS_HEADERS = 'Content-Type,Authorization,X-Consumer-Id,X-Lease-Id,X-Preview-Token,X-Poster-Width,X-Poster-Height,X-Capture-Id,X-Captured-At,X-Playback-Height,X-Playback-Id,X-Playback-Mime-Type,X-Playback-Width';
const STATIC_PATH = /(?:favicon\.ico|\.(?:js|css|svg|png|ico|woff2?))$|^\/docs\//;
const REASON: Record<number, string> = {200: 'OK', 204: 'No Content', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed', 409: 'Conflict',
  415: 'Unsupported Media Type', 500: 'Internal Server Error', 501: 'Not Implemented', 503: 'Service Unavailable'};

export const errorBody = (code: ErrorCode, message: string) => ({error: {code, message}});
export const isPublic = (method: string, path: string) => method === 'OPTIONS' || PUBLIC.has(path);

/** The provider-CLI layer's MCP paths (its `isMcpPath`). */
const AGENT_MCP_PREFIX = '/mcp/v1/';
/** Signed HTTP webhook triggers for proactive routines (`POST /webhooks/routines/:id`), outside the frozen 49-route contract. */
const ROUTINE_WEBHOOK_PREFIX = '/webhooks/routines/';
const ownHostsCache = new Map<number, Set<string>>();
function ownHostsFor(port: number): Set<string> {
  let hosts = ownHostsCache.get(port);
  if (!hosts) {
    if (ownHostsCache.size >= 32) ownHostsCache.clear();
    hosts = new Set(['localhost', '127.0.0.1', '[::1]', `localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]);
    ownHostsCache.set(port, hosts);
  }
  return hosts;
}
/** Whether `host` names this machine by a loopback name, bare or with the daemon's own port. */
export const isOwnHost = (host: string | undefined | null, port: number) => !!host && (ownHostsFor(port).has(host) || LOOPBACK_NAMES.some(name => host === name || host === `${name}:${port}`));

/** Whether a request's origin is acceptable (stage 4f). With no `Origin`, a cross-site fetch is refused, except a
 * top-level navigation to the OAuth callback or to a public help page. */
export function originAllowed(daemon: Daemon, request: {method: string; path: string; origin: string | undefined; fetchSite: string | undefined; fetchMode: string | undefined}): boolean {
  const open = isPublic(request.method, request.path);
  if (request.origin) return (open ? corsOrigins(daemon.config, daemon.port) : trustedOrigins(daemon.config, daemon.port)).has(request.origin);
  if (request.fetchSite !== 'cross-site') return true;
  return request.method === 'GET' && request.fetchMode === 'navigate' && (request.path === '/mcp/oauth/callback' || HELP_PAGES.includes(request.path));
}

const singleHeader = (value: string | string[] | undefined): string | undefined => typeof value === 'string' ? value : Array.isArray(value) ? value[0] : undefined;

const loadCompress = lazy('http-compress', () => import('./compress.ts'));

export function createApp(daemon: Daemon) {
  const {config, logger, authority} = daemon;
  let resolvedApi: Api | undefined;
  const loadApi = lazy('api', async () => {
    const api = (await import('../trpc/api.ts')).createApi(daemon);
    resolvedApi = api;
    return api;
  });
  const app = new Hono<Env>();
  const refuse = (c: Context, code: ErrorCode, message: string) => c.json(errorBody(code, message), STATUS[code]);
  let active = 0, lastActivity = 0;
  const idle = new Set<() => void>();
  // One shared shutdown AbortController replaces per-request AbortController + AbortSignal.any + Request cloning.
  const shutdownController = new AbortController();
  const attachShutdownSignal = (raw: Request) => {
    if (shutdownController.signal.aborted) {
      Object.defineProperty(raw, 'signal', {configurable: true, value: shutdownController.signal});
      return;
    }
    let combined: AbortSignal | undefined;
    const proto = Object.getPrototypeOf(raw) as object | null;
    Object.defineProperty(raw, 'signal', {
      configurable: true,
      get() {
        if (!combined) {
          const base = proto ? Reflect.get(proto, 'signal', raw) as AbortSignal | undefined : undefined;
          combined = base ? AbortSignal.any([base, shutdownController.signal]) : shutdownController.signal;
        }
        return combined;
      },
    });
  };
  const finishActive = () => {
    lastActivity = performance.now();
    if (--active === 0) for (const resolve of [...idle]) resolve();
  };

  const renderError = (error: unknown, c: Context<Env>): Response => {
    if (error instanceof DaemonError) return refuse(c, error.code, error.message);
    logger.error(`${c.req.method} ${c.req.path} – HTTP 500 Internal Server Error`, {error});
    return refuse(c, 'INTERNAL_SERVER_ERROR', 'Internal Server Error');
  };

  app.use(async (c, next) => {
    // 0. Shutdown gate.
    if (daemon.shuttingDown) return c.text('Aux is shutting down', 503);
    const {method, path} = c.req;
    if (path !== '/shutdown') attachShutdownSignal(c.req.raw);
    active++;
    try {
      // 1. CORS.
      const originHeader = c.req.header('origin');
      const corsAllowed = !!originHeader && corsOrigins(config, daemon.port).has(originHeader);
      const applyCors = () => {
        if (!corsAllowed) return;
        c.header('Access-Control-Allow-Origin', originHeader);
        c.header('Vary', 'Origin, Access-Control-Request-Private-Network');
        c.header('Access-Control-Allow-Methods', CORS_METHODS);
        c.header('Access-Control-Allow-Headers', CORS_HEADERS);
        if (c.req.header('access-control-request-private-network') === 'true') c.header('Access-Control-Allow-Private-Network', 'true');
      };
      if (method === 'OPTIONS') {
        applyCors();
        return c.body(null, 204);
      }

      // 2. Request id and request scope / logging.
      const requestId = c.req.header('x-request-id') || randomUUID(), started = performance.now();
      let response: Response | void;
      await requestScope.run({requestId}, async () => {
        try {
          // 3. Readiness.
          if (!daemon.ready && !ALWAYS.has(path)) {
            response = refuse(c, 'SERVICE_UNAVAILABLE', 'Daemon startup is still in progress.');
          } else if (path.startsWith(AGENT_MCP_PREFIX) && path !== '/mcp/v1/milestones') {
            // 4a. Local agent CLIs' MCP endpoint.
            if (!isLoopbackAddress(peerOf(c)) || !ownHostsFor(daemon.port).has(c.req.header('host') ?? '') || originHeader !== undefined || c.req.header('sec-fetch-site') !== undefined) {
              response = refuse(c, 'FORBIDDEN', 'Local provider CLI connections only.');
            } else {
              const cli = await (await import('../namespaces/models.ts')).providerCli(daemon);
              response = await cli.handleMcp(c.req.raw);
            }
          } else if (path.startsWith(ROUTINE_WEBHOOK_PREFIX)) {
            // 4a2. Signed routine webhook endpoint (authenticates via per-routine HMAC-SHA256 / Bearer secret).
            const {handleRoutineWebhook} = await import('../routes/webhooks.ts');
            response = await handleRoutineWebhook(daemon, async () => resolvedApi ?? loadApi(), c);
          } else if (!isLoopbackAddress(peerOf(c))) {
            // 4b. Peer.
            response = refuse(c, 'FORBIDDEN', 'Local connections only.');
          } else {
            // 4c. Host.
            const hostHeader = c.req.header('host'), open = PUBLIC.has(path);
            if (!(hostHeader !== undefined ? ownHostsFor(daemon.port).has(hostHeader) : open)) {
              response = refuse(c, 'FORBIDDEN', 'Invalid Host header.');
            } else {
              // 4d. Token + 4e. Owner.
              let tokenRefused: Response | undefined;
              if (!open) {
                const offered = tokenFromHeader(c.req.header('authorization')) ?? tokenFromProtocols(c.req.header('sec-websocket-protocol'))?.token;
                if (!offered) tokenRefused = refuse(c, 'UNAUTHORIZED', 'Missing or invalid daemon Authorization.');
                else {
                  const checked = authority.checkSync?.(offered) ?? await authority.check(offered);
                  if (!checked.ok) tokenRefused = checked.reason === 'malformed' ? refuse(c, 'BAD_REQUEST', 'Malformed daemon Authorization.') : refuse(c, 'UNAUTHORIZED', 'Missing or invalid daemon Authorization.');
                  else c.set('clientKind', checked.clientKind);
                }
              }
              if (tokenRefused) {
                response = tokenRefused;
              } else {
                if (!open) daemon.boundary.assertOwner();
                // 4f. Origin.
                if (!originAllowed(daemon, {method, path, origin: originHeader, fetchSite: c.req.header('sec-fetch-site'), fetchMode: c.req.header('sec-fetch-mode')})) {
                  response = refuse(c, 'FORBIDDEN', 'Untrusted request origin.');
                } else if (method === 'POST' && JSON_ONLY.some(prefix => path.startsWith(prefix)) && (() => {
                  const length = c.req.header('content-length'), empty = length === '0' || (length === undefined && c.req.header('transfer-encoding') === undefined);
                  return !empty && !/^application\/json(?:\s*;|$)/i.test(c.req.header('content-type') ?? '');
                })()) {
                  // 4g. Content-Type.
                  response = refuse(c, 'UNSUPPORTED_MEDIA_TYPE', 'Expected application/json.');
                } else {
                  await next();
                }
              }
            }
          }
        } catch (error) {
          response = renderError(error, c);
        }
        if (response) c.res = response;
        c.header('x-request-id', requestId);
        if (path.startsWith('/trpc/') || STATIC_PATH.test(path)) return;
        const status = c.res.status, ms = Math.round(performance.now() - started), line = `${method} ${path} – HTTP ${status} ${REASON[status] ?? ''} – ${ms}ms`;
        // A refused MCP discovery method is an ordinary protocol response.
        if (status >= 400 && status !== 501 && !(status === 405 && path === '/mcp/v1') && !c.get('expectedRefusal')) logger.error(line);
        else if (ms >= 500) logger.info(line);
      });
      applyCors();
      // Skip HTTP response compression on loopback peers (127.0.0.1 / ::1); zstd/br/gzip burns CPU on both sides over local memory.
      const acceptEncoding = method !== 'HEAD' && !path.startsWith(AGENT_MCP_PREFIX) && !isLoopbackAddress(peerOf(c)) ? c.req.header('accept-encoding') : undefined;
      if (acceptEncoding && c.res?.body) {
        c.res = await (await loadCompress()).maybeCompressResponse(c.res, acceptEncoding, {trpcAccept: c.req.header('trpc-accept')});
      }
    } finally {
      finishActive();
    }
  });

  /** The account a plain route is scoped to: `accountId` in the query string, or the current account. */
  const account: MiddlewareHandler<Env> = async (c, next) => {
    daemon.boundary.assertOwner();
    const given = c.req.query('accountId');
    let accountId: number;
    if (given === undefined) accountId = daemon.data.accounts.getCurrentAccountId();
    else if (/^\d+$/.test(given) && Number.isSafeInteger(Number(given))) accountId = Number(given);
    else throw badRequest('accountId must be a non-negative integer');
    const found = daemon.data.accounts.getAccount(accountId);
    if (!found) throw notFound('Account not found');
    c.set('accountId', accountId);
    c.set('account', found);
    return next();
  };
  for (const group of ACCOUNT_SCOPED) app.use(group, account);

  const health = (c: Context) => c.json(buildHealth({version: config.version, pid: process.pid, host: config.host, port: daemon.port, ready: daemon.ready,
    startedAt: daemon.startedAt, runningSessionCount: daemon.runs.runningSessionCount, semaphore: {available: daemon.runs.available, capacity: daemon.runs.capacity}}));
  app.get('/', health);
  app.get('/health', health);

  app.post('/shutdown', c => {
    // After the reply is on its way; this one request is not cut off by the shutdown it starts.
    setImmediate(() => void daemon.shutdown('POST /shutdown'));
    c.header('Connection', 'close');
    return c.json({status: 'shutting_down'});
  });

  app.get('/auth/daemon/challenge', async c => {
    const clientKind = c.req.query('clientKind'), given = c.req.query('nonce'), nonce = parseNonce(given);
    if (!isClientKind(clientKind)) throw badRequest(`clientKind must be one of: ${CLIENT_KINDS.join(', ')}`);
    if (given !== undefined && !nonce) throw badRequest(`nonce must be ${NONCE_BYTES} bytes in base64`);
    return c.json(await authority.challenge(clientKind, nonce));
  });
  app.post('/auth/daemon/session', async c => {
    const body = await c.req.json().catch(() => undefined) as {challengeId?: unknown; signedChallenge?: unknown} | undefined;
    const session = await authority.session(body?.challengeId, body?.signedChallenge);
    return session ? c.json(session) : refuse(c, 'UNAUTHORIZED', 'Invalid daemon authorization challenge.');
  });
  app.get('/auth/daemon/verify', c => c.json({ok: true}));

  app.all('/trpc/*', c => resolvedApi ? resolvedApi.handle(c.req.raw, c, c.get('clientKind')) : loadApi().then(api => api.handle(c.req.raw, c, c.get('clientKind'))));
  app.all('/mcp/v1/milestones', c => import('../mcp/milestone-hub.ts').then(m => m.handleDaemonMilestoneMcpRequest(daemon, c.req.raw)));

  /** Direct Node HTTP fast path for single-procedure, cache-authenticated `GET /trpc/<ns>.<proc>` queries.
   * Enforces every stage (shutdown, CORS, requestId/scope, readiness, peer, host, token, owner, origin) identically and falls
   * back to Hono (`return false`, or invokes `fallback` after warming an unloaded namespace if not a fast query). */
  const handleFastTrpcGet = (req: IncomingMessage, res: ServerResponse, fallback?: () => unknown): boolean => {
    if (req.method !== 'GET' || !daemon.ready || daemon.shuttingDown || !resolvedApi) return false;
    const rawUrl = req.url;
    if (!rawUrl || !rawUrl.startsWith('/trpc/')) return false;
    if (req.headers['trpc-accept'] !== undefined) return false;
    const accept = singleHeader(req.headers.accept);
    if (accept && accept.includes('text/event-stream')) return false;

    const qIdx = rawUrl.indexOf('?', 6);
    const encodedPath = qIdx === -1 ? rawUrl.slice(6) : rawUrl.slice(6, qIdx);
    if (!encodedPath || encodedPath.includes(',') || encodedPath.includes('/')) return false;
    const queryStr = qIdx === -1 ? '' : rawUrl.slice(qIdx + 1);
    if (queryStr.includes('batch=')) return false;

    // Stages 4b, 4c, 4d (sync cache hit only), 4f: fall back to Hono on any miss or refusal.
    if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;
    const hostHeader = singleHeader(req.headers.host);
    if (!hostHeader || !ownHostsFor(daemon.port).has(hostHeader)) return false;
    const offered = tokenFromHeader(singleHeader(req.headers.authorization));
    if (!offered) return false;
    const checked = authority.checkSync?.(offered);
    if (!checked?.ok) return false;
    const originHeader = singleHeader(req.headers.origin);
    const path = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
    if (!originAllowed(daemon, {method: 'GET', path, origin: originHeader, fetchSite: singleHeader(req.headers['sec-fetch-site']), fetchMode: singleHeader(req.headers['sec-fetch-mode'])})) return false;

    let procPath: string;
    try {
      procPath = encodedPath.includes('%') ? decodeURIComponent(encodedPath) : encodedPath;
    } catch {
      return false;
    }
    const prepared = resolvedApi.prepareFastQuery(procPath);
    const unloadedRoot = prepared ? undefined : fallback ? resolvedApi.unloadedFastRoot(procPath) : undefined;
    if (!prepared && !unloadedRoot) return false;

    let input: unknown;
    let parsedParams: URLSearchParams | undefined;
    if (queryStr) {
      try {
        if (queryStr.startsWith('input=') && !queryStr.includes('&') && !queryStr.includes('+')) {
          input = JSON.parse(decodeURIComponent(queryStr.slice(6)));
        } else {
          parsedParams = new URLSearchParams(queryStr);
          const rawInput = parsedParams.get('input');
          if (rawInput !== null) input = JSON.parse(rawInput);
        }
      } catch {
        return false;
      }
    }

    const rawRequestId = singleHeader(req.headers['x-request-id']);
    if (rawRequestId !== undefined && !/^[\t\x20-\x7e]*$/.test(rawRequestId)) return false;
    const requestId = rawRequestId || randomUUID();
    const corsAllowed = !!originHeader && corsOrigins(config, daemon.port).has(originHeader);
    const pna = corsAllowed && singleHeader(req.headers['access-control-request-private-network']) === 'true';
    const headers: Record<string, string> = {'content-type': 'application/json', vary: 'trpc-accept, accept', 'x-request-id': requestId};
    if (corsAllowed) {
      headers['Access-Control-Allow-Origin'] = originHeader!;
      headers.vary = 'trpc-accept, accept, Origin, Access-Control-Request-Private-Network';
      headers['Access-Control-Allow-Methods'] = CORS_METHODS;
      headers['Access-Control-Allow-Headers'] = CORS_HEADERS;
      if (pna) headers['Access-Control-Allow-Private-Network'] = 'true';
    }

    let abortController: AbortController | undefined;
    let onClose: (() => void) | undefined;
    let onShutdown: (() => void) | undefined;
    const fastReq = {
      get signal(): AbortSignal {
        if (!abortController) {
          abortController = new AbortController();
          if (shutdownController.signal.aborted || res.destroyed) {
            abortController.abort(shutdownController.signal.reason);
          } else {
            onShutdown = () => abortController?.abort(shutdownController.signal.reason);
            onClose = () => { if (!res.writableEnded) abortController?.abort(); };
            shutdownController.signal.addEventListener('abort', onShutdown, {once: true});
            res.once('close', onClose);
          }
        }
        return abortController.signal;
      },
    } as unknown as Request;

    const honoCtx = {
      env: {incoming: req, outgoing: res},
      req: {
        path,
        raw: fastReq,
        header: (name: string) => singleHeader(req.headers[name.toLowerCase()]),
        query: (name: string) => {
          if (!queryStr) return undefined;
          parsedParams ??= new URLSearchParams(queryStr);
          return parsedParams.get(name) ?? undefined;
        },
      },
    } as unknown as Context;

    active++;
    const api = resolvedApi;
    void requestScope.run({requestId}, async () => {
      try {
        // 4e. Owner assertion inside the request scope.
        daemon.boundary.assertOwner();
        let entry = prepared;
        if (!entry) {
          await api.warm([unloadedRoot!]);
          entry = api.prepareFastQuery(procPath);
          if (!entry) {
            if (onShutdown) shutdownController.signal.removeEventListener('abort', onShutdown);
            if (onClose) res.off('close', onClose);
            onShutdown = undefined;
            onClose = undefined;
            if (!res.writableEnded && !res.destroyed) await fallback!();
            return;
          }
        }
        const {status, payload} = await api.callFastQuery(entry, input, {req: fastReq, honoCtx, resHeaders: undefined, clientKind: checked.clientKind});
        if (!res.writableEnded) {
          // Fast tRPC GET only serves loopback peers (checked above), so send raw UTF-8 directly without loopback compression overhead.
          const rawBuf = Buffer.from(payload, 'utf8');
          headers['content-length'] = String(rawBuf.byteLength);
          res.writeHead(status, headers);
          res.end(rawBuf);
        }
      } catch (error) {
        if (!res.writableEnded) {
          try {
            if (error instanceof DaemonError) {
              const body = JSON.stringify(errorBody(error.code, error.message));
              headers['content-length'] = String(Buffer.byteLength(body));
              res.writeHead(STATUS[error.code], headers);
              res.end(body);
            } else {
              logger.error(`GET ${path} – HTTP 500 Internal Server Error`, {error});
              const body = JSON.stringify(errorBody('INTERNAL_SERVER_ERROR', 'Internal Server Error'));
              headers['content-length'] = String(Buffer.byteLength(body));
              res.writeHead(500, headers);
              res.end(body);
            }
          } catch {
            res.destroy();
          }
        }
      } finally {
        if (onShutdown) shutdownController.signal.removeEventListener('abort', onShutdown);
        if (onClose) res.off('close', onClose);
        finishActive();
      }
    });
    return true;
  };

  app.get('/extension-bridge', c => {
    const accountId = c.req.query('accountId'), browserMode = c.req.query('browserMode');
    if (accountId !== undefined && !/^\d+$/.test(accountId)) throw badRequest('accountId must be a non-negative integer');
    if (browserMode !== undefined && browserMode !== 'default' && browserMode !== 'incognito') throw badRequest('browserMode must be default or incognito');
    return c.json(daemon.bridge.status({accountId: accountId === undefined ? undefined : Number(accountId), profileId: c.req.query('profileId'), browserMode}));
  });

  // Routes other parts of the daemon add (a store's plain routes, the bridge's command route).
  const mounted = new Set<string>(['GET /', 'GET /health', 'POST /shutdown', 'GET /auth/daemon/challenge', 'POST /auth/daemon/session', 'GET /auth/daemon/verify', 'GET /extension-bridge']);
  const own = [...mounted], viaProcedure = new Map<string, string>();
  const extra = new Map<string, (c: Context<Env>) => Response | Promise<Response>>();

  // Procedures that are also plain routes: the path's values, the query and the JSON body are the input.
  for (const [path, method, route] of PROCEDURE_MOUNTS) {
    mounted.add(`${method} ${route}`);
    viaProcedure.set(`${method} ${route}`, path);
    app.on(method, route, async c => {
      const body = method === 'POST' ? await c.req.json().catch(() => ({})) as Record<string, unknown> : {};
      const reply = await (resolvedApi ?? await loadApi()).callPlain(path, {params: c.req.param() as Record<string, string>, query: c.req.query(), body: typeof body === 'object' && body !== null ? body : {}}, c, c.get('clientKind'));
      return reply instanceof Response ? reply : c.json(reply.body, reply.status as 200);
    });
  }
  for (const [method, route] of HTTP_ROUTES) {
    if (mounted.has(`${method} ${route}`) || NOT_OFFERED.has(`${method} ${route}`)) continue;
    app.on(method, route, c => extra.get(`${method} ${route}`)?.(c) ?? refuse(c, 'NOT_IMPLEMENTED', `${method} ${route} is not built in Aux's own daemon yet.`));
  }

  app.notFound(c => refuse(c, 'NOT_FOUND', 'API not found'));
  app.onError((error, c) => renderError(error, c));

  /** The contract's plain routes this daemon serves itself ("METHOD /path"). */
  const builtRoutes = async () => {
    const built = new Set((await (resolvedApi ?? await loadApi()).describe()).filter(procedure => procedure.built).map(procedure => procedure.path));
    return [...own, ...extra.keys(), ...[...viaProcedure].filter(([, path]) => built.has(path)).map(([route]) => route)];
  };
  /** Serves one of the contract's plain routes. */
  const route = (method: 'GET' | 'POST', path: string, handler: (c: Context<Env>) => Response | Promise<Response>) => {
    if (!HTTP_ROUTES.some(([wantedMethod, wanted]) => wantedMethod === method && wanted === path) || mounted.has(`${method} ${path}`)) throw Error(`${method} ${path} is not a free contract route`);
    extra.set(`${method} ${path}`, handler);
  };
  /** Resolves once no handler is running. */
  const whenIdle = () => active === 0 ? Promise.resolve() : new Promise<void>(resolve => {
    const done = () => {
      idle.delete(done);
      resolve();
    };
    idle.add(done);
  });

  /** Aborts every request still running, as shutdown starts. */
  const abortRequests = () => {
    if (!shutdownController.signal.aborted) {
      shutdownController.abort(Object.assign(new Error('Aux is shutting down'), {code: 'AUX_BACKGROUND_ADMISSION_CLOSED'}));
    }
  };

  return {app, loadApi, builtRoutes, route, whenIdle, abortRequests, handleFastTrpcGet, isActive: () => active > 0, lastActivityAt: () => lastActivity};
}
