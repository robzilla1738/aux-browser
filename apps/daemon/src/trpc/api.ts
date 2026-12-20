// The tRPC root: every namespace the contract names, each loaded on its first call (the list is src/namespaces/index.ts). This module and
// everything under it (the tRPC server, zod, the namespaces) is one lazy part of the daemon: nothing
// here loads before the daemon is ready.
import {lazy as lazyRouter, TRPCError, type AnyProcedure, type AnyRouter} from '@trpc/server';
import {fetchRequestHandler} from '@trpc/server/adapters/fetch';
import type {Context as HonoContext} from 'hono';
import {z, ZodError} from 'zod';
import type {ClientKind} from '../auth/authority.ts';
import type {ChatSpace} from '../chat-space.ts';
import type {Daemon} from '../daemon.ts';
import {DaemonError} from '../errors.ts';
import {lazy} from '../lazy.ts';
import {usePrograms} from '../launch.ts';
import type {Bindings} from '../bindings.ts';
import {createCore, firstIssue, statusOf, type ApiContext} from './core.ts';
import {complete, isPlaceholder, isProcedure, ROOTS, type ProcedureRecord} from './placeholders.ts';
import {NAMESPACES} from '../namespaces/index.ts';

export interface ProcedureDescription {
  path: string;
  namespace: string;
  name: string;
  kind: 'query' | 'mutation' | 'subscription';
  meta: {method: string; path: string} | null;
  inputs: unknown[];
  output: unknown;
  /** Served by Aux's own code (false: a placeholder). */
  built: boolean;
}

export interface PlainReply {
  status: number;
  body: unknown;
}

const contextOf = (honoCtx: HonoContext | undefined, clientKind: ClientKind | undefined, resHeaders?: Headers): ApiContext => ({req: honoCtx?.req.raw, honoCtx, resHeaders, clientKind});

type PlainField = {key: string; type: unknown; place: string | undefined};
const plainFieldsCache = new WeakMap<z.ZodType, PlainField[]>();
const jsonSchemaCache = new WeakMap<z.ZodType, unknown>();
const jsonInputSchemaCache = new WeakMap<z.ZodType, unknown>();

const toJsonSchema = (schema: z.ZodType) => {
  let cached = jsonSchemaCache.get(schema);
  if (cached === undefined) jsonSchemaCache.set(schema, cached = z.toJSONSchema(schema, {unrepresentable: 'any'}));
  return cached;
};
const toJsonInputSchema = (schema: z.ZodType) => {
  let cached = jsonInputSchemaCache.get(schema);
  if (cached === undefined) jsonInputSchemaCache.set(schema, cached = z.toJSONSchema(schema, {unrepresentable: 'any', io: 'input'}));
  return cached;
};
const plainFieldsOf = (schema: z.ZodType): PlainField[] => {
  let cached = plainFieldsCache.get(schema);
  if (!cached) {
    const described = toJsonSchema(schema) as {properties?: Record<string, {type?: unknown; param?: {in?: string}}>};
    cached = Object.entries(described.properties ?? {}).map(([key, property]) => ({key, type: property.type, place: property.param?.in}));
    plainFieldsCache.set(schema, cached);
  }
  return cached;
};

const TRPC_JSONRPC_CODES: Record<string, number> = {
  PARSE_ERROR: -32700, BAD_REQUEST: -32600, INTERNAL_SERVER_ERROR: -32603, NOT_IMPLEMENTED: -32603,
  BAD_GATEWAY: -32603, SERVICE_UNAVAILABLE: -32603, GATEWAY_TIMEOUT: -32603, UNAUTHORIZED: -32001,
  PAYMENT_REQUIRED: -32002, FORBIDDEN: -32003, NOT_FOUND: -32004, METHOD_NOT_SUPPORTED: -32005,
  TIMEOUT: -32008, CONFLICT: -32009, PRECONDITION_FAILED: -32012, PAYLOAD_TOO_LARGE: -32013,
  UNSUPPORTED_MEDIA_TYPE: -32015, UNPROCESSABLE_CONTENT: -32022, PRECONDITION_REQUIRED: -32028,
  TOO_MANY_REQUESTS: -32029, CLIENT_CLOSED_REQUEST: -32099,
};

const isoDateCache = new Map<number, string>();
function isoDate(value: Date): string | null {
  const ms = value.getTime();
  if (!Number.isFinite(ms)) return null;
  let cached = isoDateCache.get(ms);
  if (cached === undefined) {
    if (isoDateCache.size >= 4096) isoDateCache.clear();
    cached = value.toISOString();
    isoDateCache.set(ms, cached);
  }
  return cached;
}

/** Keeps V8 on its C++ FastJsonStringifier path for list responses carrying `Date` fields (exact `Date.prototype.toJSON` output). */
function prepareWireJson(value: unknown): unknown {
  if (value instanceof Date) return isoDate(value);
  if (!Array.isArray(value) || value.length === 0) return value;
  const first = value[0];
  if (!first || typeof first !== 'object' || Object.getPrototypeOf(first) !== Object.prototype) return value;
  let hasDate = false;
  for (const key in first as Record<string, unknown>) {
    if ((first as Record<string, unknown>)[key] instanceof Date) { hasDate = true; break; }
  }
  if (!hasDate) return value;
  const out = new Array<unknown>(value.length);
  for (let index = 0; index < value.length; index++) {
    const item = value[index];
    if (!item || typeof item !== 'object' || Object.getPrototypeOf(item) !== Object.prototype) {
      out[index] = item;
      continue;
    }
    const copy: Record<string, unknown> = {};
    for (const key in item as Record<string, unknown>) {
      const field = (item as Record<string, unknown>)[key];
      if (field !== undefined) copy[key] = field instanceof Date ? isoDate(field) : field;
    }
    out[index] = copy;
  }
  return out;
}

export interface FastQueryEntry {
  procedure: AnyProcedure;
  path: string;
}

export function createApi(daemon: Daemon) {
  // What a module starts without the daemon at hand (the formatter, language servers, a handoff's git) goes through its
  // launcher: every namespace and chat that reaches one is made from this API.
  usePrograms(daemon.launcher);
  const core = createCore(daemon);
  /** What Aux's modules bind to; made once, with the first namespace that needs it. */
  const loadBindings = lazy('bindings', async () => (await import('../bindings.ts')).createBindings(daemon, core));
  const records = new Map<string, Promise<ProcedureRecord>>();
  const loadedRecords = new Map<string, ProcedureRecord>();
  const foundProcedures = new Map<string, AnyProcedure>();
  const fastQueries = new Map<string, FastQueryEntry | null>();
  /** A root namespace's procedures: Aux's own where built, a placeholder for each of the rest. */
  const load = (root: string): Promise<ProcedureRecord> => {
    let record = records.get(root);
    if (!record) {
      const importer = Object.hasOwn(NAMESPACES, root) ? NAMESPACES[root] : undefined;
      record = importer
        ? lazy(`namespace:${root}`, async () => {
          const namespace = await importer();
          const built = complete(core, root, await namespace.create(core, daemon, (namespace.NEEDS_BINDINGS ? await loadBindings() : undefined) as Bindings));
          loadedRecords.set(root, built);
          return built;
        })()
        : (() => {
          const built = complete(core, root, {});
          loadedRecords.set(root, built);
          return Promise.resolve(built);
        })();
      records.set(root, record);
    }
    return record;
  };
  const router = core.router(Object.fromEntries(ROOTS.map(root => [root, NAMESPACES[root] ? lazyRouter(async () => core.router(await load(root)) as AnyRouter) : core.router(complete(core, root, {}))])));
  const callerOf = core.createCallerFactory(router);

  const find = async (path: string): Promise<AnyProcedure | undefined> => {
    const cached = foundProcedures.get(path);
    if (cached) return cached;
    const [root, ...rest] = path.split('.');
    let node: AnyProcedure | ProcedureRecord | undefined = root && ROOTS.includes(root) ? await load(root) : undefined;
    for (const part of rest) node = node && !isProcedure(node) ? node[part] : undefined;
    if (node && isProcedure(node)) {
      foundProcedures.set(path, node);
      return node;
    }
    return undefined;
  };

  /** Synchronous lookup for an already-loaded `query` procedure (no lazy router or fetchRequestHandler overhead). */
  const prepareFastQuery = (path: string): FastQueryEntry | undefined => {
    const cached = fastQueries.get(path);
    if (cached !== undefined) return cached ?? undefined;
    const parts = path.split('.'), root = parts[0];
    const rootRecord = root ? loadedRecords.get(root) : undefined;
    if (!rootRecord) return undefined;
    let node: AnyProcedure | ProcedureRecord | undefined = rootRecord;
    for (let index = 1; index < parts.length; index++) node = node && !isProcedure(node) ? node[parts[index]!] : undefined;
    if (!node || !isProcedure(node)) {
      fastQueries.set(path, null);
      return undefined;
    }
    const def = node._def as unknown as {type?: string};
    // Skip procedures that read `ctx.req.headers` (e.g. Range streaming on sessions.files.content) or non-queries.
    if (def.type !== 'query' || path === 'sessions.files.content') {
      fastQueries.set(path, null);
      return undefined;
    }
    const entry: FastQueryEntry = {procedure: node, path};
    fastQueries.set(path, entry);
    return entry;
  };

  const formatFastError = (error: TRPCError, path: string): {status: number; payload: string} => {
    const status = statusOf(error.code);
    const cause = typeof error.cause === 'object' && error.cause !== null ? error.cause as {code?: unknown} : undefined;
    const appCode = error.cause instanceof DaemonError ? error.cause.appCode : error.cause instanceof ZodError ? undefined : typeof cause?.code === 'string' && cause.code ? cause.code : undefined;
    const data: Record<string, unknown> = {code: error.code, httpStatus: status, path};
    if (appCode) data.appCode = appCode;
    return {status, payload: JSON.stringify({error: {message: firstIssue(error.cause) ?? error.message, code: TRPC_JSONRPC_CODES[error.code] ?? -32603, data}})};
  };

  return {
    router, core, bindings: loadBindings,

    /** Loads these namespaces now, so their first call does not wait for them (start.ts: the ones the pages ask for first). */
    warm(roots: readonly string[]): Promise<unknown> {
      return Promise.all(roots.map(load));
    },

    /** Serves a request under /trpc. */
    handle(request: Request, honoCtx: HonoContext, clientKind: ClientKind | undefined): Promise<Response> {
      return fetchRequestHandler({router, endpoint: '/trpc', req: request, createContext: ({resHeaders}) => contextOf(honoCtx, clientKind, resHeaders)});
    },

    prepareFastQuery,

    /** Returns the root namespace name if `path` targets a built unloaded namespace eligible for fast GET after warming. */
    unloadedFastRoot(path: string): string | undefined {
      if (path === 'sessions.files.content') return undefined;
      const dot = path.indexOf('.');
      if (dot <= 0) return undefined;
      const root = path.slice(0, dot);
      return Object.hasOwn(NAMESPACES, root) && !loadedRecords.has(root) ? root : undefined;
    },

    /** Executes an already-loaded single `query` procedure directly without Web Fetch Request/Response or Proxy caller overhead. */
    async callFastQuery(entry: FastQueryEntry, input: unknown, context: ApiContext): Promise<{status: number; payload: string}> {
      try {
        const invoke = entry.procedure as unknown as (options: {
          ctx: ApiContext;
          getRawInput: () => Promise<unknown>;
          path: string;
          type: 'query';
          signal: AbortSignal | undefined;
          batchIndex: number;
        }) => Promise<unknown>;
        const value = await invoke({
          ctx: context,
          getRawInput: () => Promise.resolve(input),
          path: entry.path,
          type: 'query',
          signal: undefined,
          batchIndex: 0,
        });
        return {status: 200, payload: JSON.stringify({result: {data: prepareWireJson(value)}})};
      } catch (error) {
        if (error instanceof TRPCError) return formatFastError(error, entry.path);
        const wrapped = new TRPCError({code: 'INTERNAL_SERVER_ERROR', cause: error});
        return formatFastError(wrapped, entry.path);
      }
    },

    async callPlain(path: string, parts: {params: Record<string, string>; query: Record<string, string | undefined>; body: Record<string, unknown>}, honoCtx: HonoContext, clientKind: ClientKind | undefined): Promise<PlainReply | Response> {
      const procedure = await find(path);
      if (!procedure) return {status: 404, body: {error: {code: 'NOT_FOUND', message: 'API not found'}}};
      const definition = procedure._def as unknown as {inputs: z.ZodType[]; meta?: {responseStatusCode?: number}};
      const typed = (value: unknown, type: unknown) => {
        if (typeof value !== 'string') return value;
        if ((type === 'integer' || type === 'number') && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
        if (type === 'boolean' && (value === 'true' || value === 'false')) return value === 'true';
        return value;
      };
      const input: Record<string, unknown> = {};
      for (const schema of definition.inputs) {
        for (const {key, type, place} of plainFieldsOf(schema)) {
          const found = place === 'path' ? parts.params[key] : place === 'query' ? parts.query[key] : place === 'body' ? parts.body[key]
            // Found by key, so a field sent as null is a null, not missing (`{projectId: null}` moves a chat out of its Project).
            : Object.hasOwn(parts.params, key) ? parts.params[key] : Object.hasOwn(parts.body, key) ? parts.body[key] : Object.hasOwn(parts.query, key) ? parts.query[key] : undefined;
          if (found !== undefined) input[key] = typed(found, type);
        }
      }
      for (const schema of definition.inputs) {
        const checked = schema.safeParse(input);
        if (!checked.success) return {status: 400, body: {error: {code: 'BAD_REQUEST', message: 'Invalid request', details: checked.error.issues}}};
      }
      try {
        let target: unknown = callerOf(contextOf(honoCtx, clientKind));
        for (const part of path.split('.')) target = (target as Record<string, unknown>)[part];
        const result = await (target as (input: unknown) => Promise<unknown>)(input), status = definition.meta?.responseStatusCode ?? 200;
        if (result instanceof Response) return result;
        if (result instanceof ReadableStream) return new Response(result, {status});
        if (typeof result === 'string') return new Response(result, {status, headers: {'content-type': 'text/plain; charset=UTF-8'}});
        if (result === undefined) return new Response(null, {status});
        return {status, body: result};
      } catch (error) {
        if (error instanceof TRPCError) return {status: statusOf(error.code), body: {error: {code: error.code, message: firstIssue(error.cause) ?? error.message}}};
        throw error;
      }
    },

    /** One procedure's kind and its inputs as JSON Schema, or undefined where there is none: what the agent's settings tool
     * tells the model before it calls one (agent/settings-control.ts). */
    async schemaOf(path: string): Promise<{kind: ProcedureDescription['kind']; inputs: unknown[]} | undefined> {
      const procedure = await find(path);
      if (!procedure) return undefined;
      const definition = procedure._def as unknown as {type: ProcedureDescription['kind']; inputs: z.ZodType[]};
      return {kind: definition.type, inputs: definition.inputs.map(toJsonInputSchema)};
    },

    /** Runs one procedure on a server-side caller, as the browser's pages call it (`clientKind` chromium). */
    async call(path: string, input: unknown, chatSpace?: ChatSpace): Promise<unknown> {
      let target: unknown = callerOf({...contextOf(undefined, 'chromium'), chatSpace});
      for (const part of path.split('.')) target = (target as Record<string, unknown> | undefined)?.[part];
      if (typeof target !== 'function') throw Object.assign(new Error(`No procedure ${path}`), {code: 'NOT_FOUND'});
      return (target as (input: unknown) => Promise<unknown>)(input);
    },

    /** Every procedure as this daemon serves it, in the contract file's form. Loads every namespace. */
    async describe(): Promise<ProcedureDescription[]> {
      const described: ProcedureDescription[] = [];
      const walk = (record: ProcedureRecord, prefix: string) => {
        for (const [name, value] of Object.entries(record)) {
          const path = `${prefix}${name}`;
          if (!isProcedure(value)) {
            walk(value, `${path}.`);
            continue;
          }
          const definition = value._def as unknown as {type: ProcedureDescription['kind']; meta?: {method: string; path: string}; inputs: z.ZodType[]; output?: z.ZodType};
          described.push({
            path, namespace: prefix.slice(0, -1), name, kind: definition.type, meta: definition.meta ?? null,
            inputs: definition.inputs.map(toJsonSchema),
            output: definition.output ? toJsonSchema(definition.output) : null,
            built: !isPlaceholder(value),
          });
        }
      };
      for (const root of ROOTS) walk(await load(root), `${root}.`);
      return described.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    },
  };
}
export type Api = ReturnType<typeof createApi>;
