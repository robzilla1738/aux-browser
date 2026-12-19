// External MCP MilestoneHub: cursor-based monotonic event stream + MCP JSON-RPC 2.0 HTTP & SSE
// endpoint (/mcp/v1/milestones) so external agents, scripts, and iOS clients can subscribe cleanly
// to thread lifecycle milestones, Verify-on-Stop receipts, /moa completions, and drain transitions.
import {appendFileSync, existsSync, mkdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import type {Daemon} from '../daemon.ts';

export type MilestoneKind =
  | 'session.started'
  | 'session.completed'
  | 'session.needs_input'
  | 'session.errored'
  | 'session.aborted'
  | 'verify.completed'
  | 'moa.completed'
  | 'subagent.completed'
  | 'drain.requested'
  | 'drain.ready'
  | 'drain.cancelled';

export interface MilestoneEvent {
  cursor: number;
  timestamp: string;
  accountId: number;
  sessionId: string | null;
  kind: MilestoneKind;
  summary: string;
  data?: Record<string, unknown>;
}

export interface MilestonePollOptions {
  accountId: number;
  cursor?: number;
  sessionId?: string;
  kinds?: readonly MilestoneKind[];
  limit?: number;
  waitMs?: number;
  signal?: AbortSignal;
}

export interface MilestonePollResult {
  events: MilestoneEvent[];
  nextCursor: number;
  latestCursor: number;
  hasMore: boolean;
}

export interface MilestoneHubOptions {
  maxEvents?: number;
  logPathForAccount?: (accountId: number) => string;
  now?: () => number;
}

const DEFAULT_MAX_EVENTS = 4_096;
const MAX_WAIT_MS = 30_000;

export interface MilestoneHub {
  publish(input: Omit<MilestoneEvent, 'cursor' | 'timestamp'> & {timestamp?: string}): MilestoneEvent;
  latestCursor(accountId: number): number;
  readSince(options: Omit<MilestonePollOptions, 'waitMs' | 'signal'>): MilestonePollResult;
  poll(options: MilestonePollOptions): Promise<MilestonePollResult>;
  subscribe(filter: {accountId: number; sessionId?: string; kinds?: readonly MilestoneKind[]}, listener: (event: MilestoneEvent) => void): () => void;
}

export function createMilestoneHub(options: MilestoneHubOptions = {}): MilestoneHub {
  const maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
  const nowFn = options.now ?? (() => Date.now());
  const byAccount = new Map<number, {cursor: number; events: MilestoneEvent[]; loaded: boolean}>();
  const listeners = new Set<{
    accountId: number;
    sessionId?: string;
    kinds?: ReadonlySet<MilestoneKind>;
    fn: (event: MilestoneEvent) => void;
  }>();

  const bucketFor = (accountId: number) => {
    let bucket = byAccount.get(accountId);
    if (!bucket) {
      bucket = {cursor: 0, events: [], loaded: false};
      if (options.logPathForAccount) {
        const logFile = options.logPathForAccount(accountId);
        if (existsSync(logFile)) {
          try {
            const lines = readFileSync(logFile, 'utf8').split('\n').filter(Boolean).slice(-maxEvents);
            for (const line of lines) {
              try {
                const ev = JSON.parse(line) as MilestoneEvent;
                if (typeof ev?.cursor === 'number' && typeof ev.kind === 'string') {
                  bucket.events.push(ev);
                  bucket.cursor = Math.max(bucket.cursor, ev.cursor);
                }
              } catch {}
            }
          } catch {}
        }
      }
      bucket.loaded = true;
      byAccount.set(accountId, bucket);
    }
    return bucket;
  };

  const matches = (event: MilestoneEvent, sessionId?: string, kinds?: ReadonlySet<MilestoneKind>) => {
    if (sessionId && event.sessionId !== sessionId) return false;
    if (kinds && kinds.size > 0 && !kinds.has(event.kind)) return false;
    return true;
  };

  const readSince = (opts: Omit<MilestonePollOptions, 'waitMs' | 'signal'>): MilestonePollResult => {
    const bucket = bucketFor(opts.accountId);
    const after = Math.max(0, Math.trunc(opts.cursor ?? 0));
    const limit = Math.max(1, Math.min(200, Math.trunc(opts.limit ?? 50)));
    const kindSet = opts.kinds?.length ? new Set(opts.kinds) : undefined;
    const filtered = bucket.events.filter(ev => ev.cursor > after && matches(ev, opts.sessionId, kindSet));
    const slice = filtered.slice(0, limit);
    const nextCursor = slice.length ? slice[slice.length - 1]!.cursor : Math.max(after, bucket.cursor);
    return {
      events: slice,
      nextCursor,
      latestCursor: bucket.cursor,
      hasMore: filtered.length > slice.length,
    };
  };

  return {
    publish(input) {
      const bucket = bucketFor(input.accountId);
      const event: MilestoneEvent = {
        cursor: ++bucket.cursor,
        timestamp: input.timestamp ?? new Date(nowFn()).toISOString(),
        accountId: input.accountId,
        sessionId: input.sessionId ?? null,
        kind: input.kind,
        summary: input.summary,
        ...(input.data ? {data: input.data} : {}),
      };
      bucket.events.push(event);
      if (bucket.events.length > maxEvents) {
        bucket.events.splice(0, bucket.events.length - maxEvents);
      }
      if (options.logPathForAccount) {
        try {
          const file = options.logPathForAccount(input.accountId);
          mkdirSync(path.dirname(file), {recursive: true});
          appendFileSync(file, JSON.stringify(event) + '\n', {encoding: 'utf8', mode: 0o600});
        } catch {}
      }
      for (const sub of [...listeners]) {
        if (sub.accountId !== event.accountId) continue;
        if (!matches(event, sub.sessionId, sub.kinds)) continue;
        try { sub.fn(event); } catch {}
      }
      return event;
    },
    latestCursor(accountId) {
      return bucketFor(accountId).cursor;
    },
    readSince,
    async poll(opts) {
      const immediate = readSince(opts);
      const waitMs = Math.max(0, Math.min(MAX_WAIT_MS, Math.trunc(opts.waitMs ?? 0)));
      if (immediate.events.length > 0 || waitMs === 0) return immediate;

      return await new Promise<MilestonePollResult>(resolve => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          unsub();
          opts.signal?.removeEventListener('abort', finish);
          resolve(readSince(opts));
        };
        const unsub = this.subscribe(
          {accountId: opts.accountId, ...(opts.sessionId ? {sessionId: opts.sessionId} : {}), ...(opts.kinds ? {kinds: opts.kinds} : {})},
          () => finish(),
        );
        const timer = setTimeout(finish, waitMs);
        timer.unref?.();
        opts.signal?.addEventListener('abort', finish, {once: true});
      });
    },
    subscribe(filter, fn) {
      const entry = {
        accountId: filter.accountId,
        ...(filter.sessionId ? {sessionId: filter.sessionId} : {}),
        ...(filter.kinds?.length ? {kinds: new Set(filter.kinds)} : {}),
        fn,
      };
      listeners.add(entry);
      return () => { listeners.delete(entry); };
    },
  };
}

const hubs = new WeakMap<Daemon, MilestoneHub>();
const lastSessionStatus = new WeakMap<Daemon, Map<string, string>>();

/** Attaches the daemon-wide MilestoneHub once and bridges `daemon.bus` lifecycle events onto it. */
export function milestoneHubOf(daemon: Daemon): MilestoneHub {
  let hub = hubs.get(daemon);
  if (hub) return hub;
  hub = createMilestoneHub({
    logPathForAccount: accountId => path.join(daemon.data.paths.accountRoot(accountId), 'milestones.jsonl'),
  });
  hubs.set(daemon, hub);
  const statuses = new Map<string, string>();
  lastSessionStatus.set(daemon, statuses);

  const offSession = daemon.bus.on('session:updated', ({data}: {data?: {accountId?: number; sessionId?: string; session?: {status?: string; title?: string; parentId?: string | null; suspension?: unknown}}}) => {
    const accountId = typeof data?.accountId === 'number' ? data.accountId : 0;
    const sessionId = typeof data?.sessionId === 'string' ? data.sessionId : undefined;
    const status = data?.session?.status;
    if (!sessionId || !status) return;
    const key = `${accountId}:${sessionId}`;
    const prev = statuses.get(key);
    if (prev === status) return;
    statuses.set(key, status);

    const isChild = Boolean(data?.session?.parentId);
    let kind: MilestoneKind | undefined;
    let summary = '';
    if (status === 'running') {
      kind = 'session.started';
      summary = `Thread ${data?.session?.title || sessionId} started`;
    } else if (status === 'suspended') {
      kind = 'session.needs_input';
      summary = `Thread ${data?.session?.title || sessionId} needs user input`;
    } else if (status === 'errored') {
      kind = 'session.errored';
      summary = `Thread ${data?.session?.title || sessionId} encountered an error`;
    } else if (status === 'aborted' || status === 'interrupted') {
      kind = 'session.aborted';
      summary = `Thread ${data?.session?.title || sessionId} stopped`;
    } else if ((status === 'idle' || status === 'completed') && (prev === 'running' || prev === 'suspended')) {
      kind = isChild ? 'subagent.completed' : 'session.completed';
      summary = isChild
        ? `Subagent ${data?.session?.title || sessionId} completed`
        : `Thread ${data?.session?.title || sessionId} completed`;
    }
    if (kind) {
      hub!.publish({
        accountId,
        sessionId,
        kind,
        summary,
        data: {
          status,
          ...(data?.session?.title ? {title: data.session.title} : {}),
          ...(data?.session?.parentId ? {parentId: data.session.parentId} : {}),
        },
      });
    }
  });

  const offCustom = daemon.bus.on('milestone:custom', ({data}: {data?: {accountId?: number; sessionId?: string | null; kind?: MilestoneKind; summary?: string; data?: Record<string, unknown>}}) => {
    if (!data?.kind) return;
    hub!.publish({
      accountId: typeof data.accountId === 'number' ? data.accountId : 0,
      sessionId: typeof data.sessionId === 'string' ? data.sessionId : null,
      kind: data.kind,
      summary: data.summary ?? data.kind,
      ...(data.data ? {data: data.data} : {}),
    });
  });

  daemon.onStop('background', () => {
    offSession();
    offCustom();
  });
  return hub;
}

const MCP_TOOLS = [
  {
    name: 'milestones_poll',
    description: 'Read or long-poll Aux thread milestones after a cursor.',
    inputSchema: {
      type: 'object',
      properties: {
        accountId: {type: 'integer', minimum: 0},
        cursor: {type: 'integer', minimum: 0},
        sessionId: {type: 'string'},
        limit: {type: 'integer', minimum: 1, maximum: 200},
        waitMs: {type: 'integer', minimum: 0, maximum: 30000},
      },
    },
  },
  {
    name: 'milestones_latest_cursor',
    description: 'Return the latest monotonic milestone cursor for an account.',
    inputSchema: {
      type: 'object',
      properties: {accountId: {type: 'integer', minimum: 0}},
    },
  },
] as const;

export type MilestoneAccountResolver = (raw: unknown) => {ok: true; accountId: number} | {ok: false; status: number; message: string};

const defaultResolveAccountId: MilestoneAccountResolver = raw => {
  if (raw === undefined || raw === null || raw === '') return {ok: true, accountId: 0};
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return {ok: true, accountId: raw};
  if (typeof raw === 'string' && /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw))) return {ok: true, accountId: Number(raw)};
  return {ok: false, status: 400, message: 'accountId must be a non-negative integer'};
};

/** Handles external MCP Streamable HTTP (POST JSON-RPC 2.0) and SSE (GET) on `/mcp/v1/milestones`. */
export async function handleMilestoneMcpRequest(
  hub: MilestoneHub,
  req: Request,
  options: {resolveAccountId?: MilestoneAccountResolver} = {},
): Promise<Response> {
  const resolveAccountId = options.resolveAccountId ?? defaultResolveAccountId;
  const url = new URL(req.url);
  if (req.method === 'GET') {
    const resolved = resolveAccountId(url.searchParams.get('accountId'));
    if (!resolved.ok) {
      return new Response(JSON.stringify({error: resolved.message}), {
        status: resolved.status,
        headers: {'Content-Type': 'application/json'},
      });
    }
    const accountId = resolved.accountId;
    const sessionId = url.searchParams.get('sessionId') || undefined;
    const headerCursor = Number(req.headers.get('last-event-id') ?? '');
    const queryCursor = Number(url.searchParams.get('cursor') ?? '');
    const startCursor = Number.isFinite(headerCursor) && headerCursor > 0
      ? headerCursor
      : Number.isFinite(queryCursor) && queryCursor > 0
        ? queryCursor
        : 0;

    const encoder = new TextEncoder();
    let unsub: (() => void) | undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const pushEvent = (event: MilestoneEvent) => {
          const payload = JSON.stringify({jsonrpc: '2.0', method: 'notifications/aux/milestone', params: event});
          controller.enqueue(encoder.encode(`id: ${event.cursor}\nevent: milestone\ndata: ${payload}\n\n`));
        };
        const backlog = hub.readSince({accountId, cursor: startCursor, ...(sessionId ? {sessionId} : {}), limit: 200});
        for (const ev of backlog.events) pushEvent(ev);
        unsub = hub.subscribe({accountId, ...(sessionId ? {sessionId} : {})}, pushEvent);
        heartbeat = setInterval(() => {
          try { controller.enqueue(encoder.encode(': keep-alive\n\n')); } catch {}
        }, 25_000);
        heartbeat.unref?.();
        req.signal.addEventListener('abort', () => {
          unsub?.();
          if (heartbeat) clearInterval(heartbeat);
          try { controller.close(); } catch {}
        }, {once: true});
      },
      cancel() {
        unsub?.();
        if (heartbeat) clearInterval(heartbeat);
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      },
    });
  }

  if (req.method !== 'POST') {
    return new Response(JSON.stringify({error: 'Method not allowed'}), {status: 405, headers: {'Content-Type': 'application/json'}});
  }

  let body: {jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown>};
  try {
    body = await req.json() as typeof body;
  } catch {
    return new Response(JSON.stringify({jsonrpc: '2.0', id: null, error: {code: -32700, message: 'Parse error'}}), {
      status: 400,
      headers: {'Content-Type': 'application/json'},
    });
  }

  const id = body.id ?? null;
  const reply = (result: unknown) => new Response(JSON.stringify({jsonrpc: '2.0', id, result}), {
    status: 200,
    headers: {'Content-Type': 'application/json'},
  });
  const fail = (code: number, message: string) => new Response(JSON.stringify({jsonrpc: '2.0', id, error: {code, message}}), {
    status: 200,
    headers: {'Content-Type': 'application/json'},
  });

  switch (body.method) {
    case 'initialize':
      return reply({
        protocolVersion: '2025-03-26',
        serverInfo: {name: 'aux-milestone-hub', version: '1.0.0'},
        capabilities: {tools: {}, logging: {}},
      });
    case 'notifications/initialized':
      return new Response(null, {status: 202});
    case 'tools/list':
      return reply({tools: MCP_TOOLS});
    case 'tools/call': {
      const name = String(body.params?.name ?? '');
      const args = (body.params?.arguments ?? {}) as Record<string, unknown>;
      const resolved = resolveAccountId(args.accountId);
      if (!resolved.ok) return fail(-32602, resolved.message);
      const accountId = resolved.accountId;
      if (name === 'milestones_latest_cursor') {
        const data = {latestCursor: hub.latestCursor(accountId)};
        return reply({content: [{type: 'text', text: JSON.stringify(data)}], structuredContent: data});
      }
      if (name === 'milestones_poll') {
        const data = await hub.poll({
          accountId,
          ...(typeof args.cursor === 'number' ? {cursor: args.cursor} : {}),
          ...(typeof args.sessionId === 'string' ? {sessionId: args.sessionId} : {}),
          ...(typeof args.limit === 'number' ? {limit: args.limit} : {}),
          ...(typeof args.waitMs === 'number' ? {waitMs: args.waitMs} : {}),
          signal: req.signal,
        });
        return reply({content: [{type: 'text', text: JSON.stringify(data)}], structuredContent: data});
      }
      return fail(-32601, `Unknown MilestoneHub tool: ${name}`);
    }
    default:
      return fail(-32601, `Method not found: ${String(body.method ?? '')}`);
  }
}

/** Daemon HTTP entry for `/mcp/v1/milestones`: validates accountId against the daemon's accounts store. */
export function handleDaemonMilestoneMcpRequest(daemon: Daemon, req: Request): Promise<Response> {
  return handleMilestoneMcpRequest(milestoneHubOf(daemon), req, {
    resolveAccountId: raw => {
      let accountId: number;
      if (raw === undefined || raw === null || raw === '') {
        accountId = daemon.data.accounts.getCurrentAccountId();
      } else if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) {
        accountId = raw;
      } else if (typeof raw === 'string' && /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw))) {
        accountId = Number(raw);
      } else {
        return {ok: false, status: 400, message: 'accountId must be a non-negative integer'};
      }
      if (!daemon.data.accounts.getAccount(accountId)) {
        return {ok: false, status: 404, message: 'Account not found'};
      }
      return {ok: true, accountId};
    },
  });
}
