import {initTRPC, TRPCError} from '@trpc/server';
import type {Context as HonoContext} from 'hono';
import {z, ZodError} from 'zod';
import {BROWSER_UI_KINDS, type ClientKind} from '../auth/authority.ts';
import {EXTENSION_ORIGIN} from '../config.ts';
import type {Daemon} from '../daemon.ts';
import type {ChatSpace} from '../chat-space.ts';
import {DaemonError, STATUS, type ErrorCode} from '../errors.ts';
import {isLoopbackAddress, peerOf} from '../server/peer.ts';

export interface ApiContext {
  /** The Fetch request, or undefined for a call made inside the daemon. */
  req: Request | undefined;
  /** The Hono context: the socket peer, headers and query. */
  honoCtx: HonoContext | undefined;
  resHeaders: Headers | undefined;
  /** Who holds the token this call came with. */
  clientKind: ClientKind | undefined;
  /** An internal call originating from the browser's exact open-Space Project launcher. */
  cliProjectSpace?: string | undefined;
  chatSpace?: ChatSpace | undefined;
}

/** A procedure's plain HTTP mount. */
export interface RouteMeta {
  method: 'GET' | 'POST';
  path: string;
  responseStatusCode?: number;
}

/** Whether a call came over loopback. A call made inside the daemon counts. */
export const isLoopback = (context: Pick<ApiContext, 'honoCtx'>) => (address => address !== undefined && isLoopbackAddress(address))(peerOf(context.honoCtx));

/** A validation failure's sentence for the wire: the first issue's, as clients show it. */
export const firstIssue = (error: unknown): string | undefined => error instanceof ZodError ? error.issues[0]?.message : undefined;

const BY_STATUS = new Map<number, string>([[400, 'BAD_REQUEST'], [401, 'UNAUTHORIZED'], [402, 'PAYMENT_REQUIRED'], [403, 'FORBIDDEN'], [404, 'NOT_FOUND'], [405, 'METHOD_NOT_SUPPORTED'],
  [408, 'TIMEOUT'], [409, 'CONFLICT'], [412, 'PRECONDITION_FAILED'], [413, 'PAYLOAD_TOO_LARGE'], [415, 'UNSUPPORTED_MEDIA_TYPE'], [417, 'PRECONDITION_REQUIRED'], [422, 'UNPROCESSABLE_CONTENT'],
  [429, 'TOO_MANY_REQUESTS'], [499, 'CLIENT_CLOSED_REQUEST'], [500, 'INTERNAL_SERVER_ERROR'], [501, 'NOT_IMPLEMENTED'], [502, 'BAD_GATEWAY'], [503, 'SERVICE_UNAVAILABLE'], [504, 'GATEWAY_TIMEOUT']]);
const NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']);
export const NETWORK_UNREACHABLE = 'Aux could not reach the network. Check your connection and try again.';

type Loose = {status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown; error?: unknown; response?: unknown; cause?: unknown; body?: unknown; name?: unknown};
const record = (value: unknown): Loose | undefined => typeof value === 'object' && value !== null ? value as Loose : undefined;

/** A fetch that failed before any response, or a refused, reset or unresolved connection. */
function isNetworkFailure(cause: unknown): boolean {
  for (let at = record(cause), depth = 0; at && depth < 4; at = record(at.cause), depth++) {
    if (typeof at.code === 'string' && NETWORK_CODES.has(at.code)) return true;
    if (at.name === 'TypeError' && at.message === 'fetch failed') return true;
  }
  return false;
}

/** The HTTP status a cause carries: on itself, its `error`, its `response` or its own cause. */
function upstreamStatus(cause: unknown): {status: number; holder: Loose} | undefined {
  const top = record(cause);
  for (const holder of [top, record(top?.error), record(top?.response), record(top?.cause)]) {
    const status = holder?.status ?? holder?.statusCode;
    if (holder && typeof status === 'number' && status >= 400 && status <= 599) return {status, holder};
  }
  return undefined;
}

/** The most specific message an upstream failure has; an HTML page is reduced to the error text in it, or dropped. */
function upstreamMessage(cause: unknown, holder: Loose): string {
  const top = record(cause), body = record(holder.body) ?? record(top?.body) ?? record(top?.error);
  const candidates = [typeof body?.error === 'string' ? body.error : record(body?.error)?.message, body?.message, top?.message];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    if (!/<\s*(?:!doctype|html|body)\b/i.test(candidate)) return candidate;
    const embedded = candidate.match(/<(?:title|h1)[^>]*>([^<]{1,300})<\/(?:title|h1)>/i)?.[1]?.trim();
    if (embedded) return embedded;
  }
  return 'Internal server error';
}

/** An error rewritten by its cause before it leaves (section 6.3), or undefined to leave it as it is. */
export function mapError(error: TRPCError): TRPCError | undefined {
  const cause = error.cause;
  if (!cause || cause instanceof ZodError) return undefined;
  if (cause instanceof DaemonError) return error.code === 'INTERNAL_SERVER_ERROR' ? new TRPCError({code: cause.code, message: cause.message, cause}) : undefined;
  if (error.code !== 'INTERNAL_SERVER_ERROR') return undefined;
  if (isNetworkFailure(cause)) return new TRPCError({code: 'SERVICE_UNAVAILABLE', message: NETWORK_UNREACHABLE, cause});
  const upstream = upstreamStatus(cause);
  if (record(cause)?.name === 'AuthorizationError') return new TRPCError({code: upstream?.status === 403 ? 'FORBIDDEN' : 'UNAUTHORIZED', message: String(record(cause)?.message ?? ''), cause});
  if (upstream) return new TRPCError({code: (BY_STATUS.get(upstream.status) ?? 'INTERNAL_SERVER_ERROR') as TRPCError['code'], message: upstreamMessage(cause, upstream.holder), cause});
  return undefined;
}

/** The codes a procedure refuses a request with on purpose: the person's or the caller's request can't be done as asked. */
const REFUSALS: ReadonlySet<string> = new Set(['BAD_REQUEST', 'PAYMENT_REQUIRED', 'FORBIDDEN', 'NOT_FOUND', 'CONFLICT', 'PRECONDITION_FAILED', 'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE', 'PRECONDITION_REQUIRED', 'UNPROCESSABLE_CONTENT', 'TOO_MANY_REQUESTS'] satisfies TRPCError['code'][]);
export const statusOf = (code: string): number => (STATUS as Record<string, number>)[code] ?? [...BY_STATUS].find(([, name]) => name === code)?.[0] ?? 500;

export function createCore(daemon: Daemon) {
  const t = initTRPC.context<ApiContext>().meta<RouteMeta>().create({
    isDev: false,
    errorFormatter({shape, error}) {
      const cause = record(error.cause);
      // The daemon's finer code: a DaemonError's, or any cause's non-empty string `code`.
      const appCode = error.cause instanceof DaemonError ? error.cause.appCode : error.cause instanceof ZodError ? undefined : typeof cause?.code === 'string' && cause.code ? cause.code : undefined;
      return {...shape, message: firstIssue(error.cause) ?? shape.message, data: appCode ? {...shape.data, appCode} : shape.data};
    },
  });

  /** Every procedure: a slow success and every failure are logged, and a failure is rewritten by its cause. */
  const timed = t.middleware(async ({next, path, type}) => {
    const started = performance.now(), result = await next(), ms = Math.round(performance.now() - started);
    if (result.ok) {
      if (ms >= 500) daemon.logger.info(`tRPC ${path} – OK – ${ms}ms`);
      return result;
    }
    const mapped = mapError(result.error), error = mapped ?? result.error;
    // A refusal a procedure gave on purpose (nothing to compact, a chat deleted in another window, a server that won't start)
    // is an answer, not a failure. A service's 4xx mapped from its cause, a request that fails its input schema, and tRPC's
    // own PARSE_ERROR and METHOD_NOT_SUPPORTED (a client's bug), a TIMEOUT (something did not answer) and every 5xx stay
    // errors with their cause.
    const refused = REFUSALS.has(error.code) && (!mapped || error.cause instanceof DaemonError) && !(error.cause instanceof ZodError);
    // A session the service refused is a state the page shows ("Sign in again"), logged once where it changed (cloud-account.ts).
    if (error.code === 'UNAUTHORIZED' && error.cause instanceof DaemonError && error.cause.appCode === 'ACCESS_TOKEN_INVALID') daemon.logger.debug(`tRPC ${path} – signed out`);
    else if (error.code === 'UNAUTHORIZED') daemon.logger.error(error.message);
    else if (refused) {
      const cause = error.cause instanceof Error && !(error.cause instanceof DaemonError) && error.cause.message !== error.message ? error.cause.message : undefined;
      daemon.logger.info(`tRPC ${path} – ${error.code} – ${ms}ms`, {type, error: error.message, ...cause ? {cause} : {}});
    } else if (error.code !== 'NOT_IMPLEMENTED') daemon.logger.error(`tRPC ${path} – ${error.code} – ${ms}ms`, {type, error: error.cause ?? error.message});
    if (error !== result.error) throw error;
    return result;
  });

  const accountId = z.number().int().nonnegative();
  const publicProcedure = t.procedure.use(timed);
  /** Takes `accountId`; the account must exist. Adds `accountId` and `account` to the context. */
  const accountProcedure = publicProcedure.input(z.object({accountId})).use(async ({ctx, input, path, getRawInput, next}) => {
    daemon.boundary.assertOwner();
    const account = daemon.data.accounts.getAccount(input.accountId);
    if (!account) throw new TRPCError({code: 'NOT_FOUND', message: 'Account not found'});
    if (!daemon.isRecovered?.(input.accountId)) await daemon.whenRecovered(input.accountId);
    const raw = ctx.honoCtx?.req.query?.('chatSpace');
    const namespace = path.split('.')[0]!;
    if (raw === undefined && ['sessions', 'chats', 'projects', 'audioBrain', 'nativeSessions', 'swarm', 'memory', 'routines'].includes(namespace) && ctx.honoCtx?.req.header?.('origin') === EXTENSION_ORIGIN) {
      throw new TRPCError({code: 'BAD_REQUEST', message: 'Missing chat Space'});
    }
    let space = ctx.chatSpace;
    if (raw !== undefined || space) {
      const {chatSpace, checkChatInput} = await import('../chat-space.ts');
      if (raw !== undefined) space = chatSpace(daemon, input.accountId, raw);
      if (space && ['sessions', 'chats', 'projects', 'swarm', 'nativeSessions', 'memory', 'routines', 'code', 'sessionFeedback', 'playbooks', 'sessionTabs', 'chatFolders'].includes(namespace)) {
        checkChatInput(space, path, await getRawInput());
      }
    }
    const reply = await next({ctx: {...ctx, accountId: input.accountId, account, chatSpace: space}});
    if (space && namespace === 'routines' && reply.ok && reply.data && typeof reply.data === 'object' && !Array.isArray(reply.data)) {
      return {...reply, data: space.present(reply.data)};
    }
    if (space && namespace === 'sessions' && reply.ok && reply.data && typeof reply.data === 'object') {
      const data = space.present(reply.data);
      if ('session' in data) return {...reply, data: {...data, session: space.present(data.session)}};
      return {...reply, data};
    }
    return reply;
  });
  /** The account must be on one of `plans`. Aux takes no payment, so any existing account passes. */
  const planProcedure = (_plans: readonly string[]) => accountProcedure;
  /** For callers on this Mac only. */
  const localhostProcedure = publicProcedure.use(({ctx, next}) => {
    if (!isLoopback(ctx)) throw new TRPCError({code: 'FORBIDDEN', message: 'Forbidden'});
    return next();
  });
  const extensionOnlyProcedure = publicProcedure.use(({ctx, next}) => {
    const fromExtension = ctx.clientKind === 'agent-manager-extension' || ctx.honoCtx?.req.header('origin') === EXTENSION_ORIGIN;
    if (!ctx.honoCtx || !isLoopback(ctx) || !fromExtension) throw new TRPCError({code: 'FORBIDDEN', message: 'Forbidden'});
    const given = ctx.honoCtx.req.query('accountId'), id = given === undefined ? daemon.data.accounts.getCurrentAccountId() : /^\d+$/.test(given) ? Number(given) : NaN;
    const account = Number.isSafeInteger(id) ? daemon.data.accounts.getAccount(id) : undefined;
    if (!account) throw new TRPCError({code: 'NOT_FOUND', message: 'Account not found'});
    return next({ctx: {...ctx, accountId: id, account}});
  });
  /** Whether a call carries a token of the product's own UI. */
  const isBrowserUi = (context: Pick<ApiContext, 'clientKind'>) => !!context.clientKind && BROWSER_UI_KINDS.includes(context.clientKind);

  return {t, router: t.router, createCallerFactory: t.createCallerFactory, publicProcedure, accountProcedure, planProcedure, localhostProcedure, extensionOnlyProcedure, isBrowserUi,
    TRPCError, z, accountId};
}
export type Core = ReturnType<typeof createCore>;
export type {ErrorCode};
