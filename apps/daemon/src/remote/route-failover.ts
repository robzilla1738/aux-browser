// Automatic LAN -> Tailscale -> Relay route probing, failover, and `alwaysOn` route preference learning.
// Every route connects through Aux's sealed PQ v2/v3 handshake; cryptographic/pairing refusals NEVER
// downgrade or bypass authentication by failing over to another route.
import net from 'node:net';
import {FileJsonStoreBackend} from '../data/json-file.ts';

export type RouteKind = 'lan' | 'tailscale' | 'relay';
export type RoutePreference = 'auto' | RouteKind;

export const CANONICAL_ROUTE_ORDER: readonly RouteKind[] = Object.freeze(['lan', 'tailscale', 'relay']);
const DEFAULT_COOLDOWN_MS = 30_000;
const PROBE_TIMEOUT_MS = 2_000;
const ALWAYS_ON_INTERVAL_MS = 60_000;
const PROMOTION_CONSECUTIVE_WINS = 2;

/** Error codes representing an explicit cryptographic or pairing refusal: NEVER fail over past these! */
export const NON_FAILOVER_CODES = new Set([
  'PAIRING_REQUIRED',
  'PAIRING_FAILED',
  'UPDATE_REQUIRED',
  'PQ_CUSTODY_UNUSABLE',
  'LOCAL_ONLY',
  'HOST_FORBIDDEN',
  'HOST_DISABLED',
]);

export interface RouteCandidate {
  route: RouteKind;
  endpoint: string;
  host?: string;
  port?: number;
}

export interface RouteProbeSnapshot {
  route: RouteKind;
  available: boolean;
  reachable: boolean;
  latencyMs?: number;
  endpoint?: string;
  lastCheckedAt?: string;
  error?: string;
}

export interface RouteMetrics {
  ewmaLatencyMs?: number;
  successes: number;
  failures: number;
  consecutiveSuccesses: number;
  consecutiveFailures: number;
  lastSuccessAt?: string;
  lastFailureAt?: string;
  cooldownUntil?: number;
  lastError?: string;
}

interface HostRouteState {
  preferredRoute: RoutePreference;
  learnedRoute?: RouteKind;
  activeRoute: RouteKind | 'none';
  failoverCount: number;
  lastFailoverAt?: string;
  metrics: Record<RouteKind, RouteMetrics>;
  lastProbes: Partial<Record<RouteKind, RouteProbeSnapshot>>;
}

interface RoutePolicyFile {
  version: 1;
  alwaysOn: boolean;
  defaultPreferredRoute: RoutePreference;
  hosts: Record<string, HostRouteState>;
}

export interface RouteStatusView {
  activeRoute: RouteKind | 'none';
  order: RouteKind[];
  alwaysOn: boolean;
  preferredRoute: RoutePreference;
  learnedRoute?: RouteKind;
  routes: RouteProbeSnapshot[];
  failoverCount: number;
  lastFailoverAt?: string;
  tailscaleServeUrl?: string;
}

export type RouteProber = (candidate: RouteCandidate, timeoutMs: number) => Promise<{reachable: boolean; latencyMs?: number; error?: string}>;

const TAILSCALE_V4 = /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/;
const TAILSCALE_V6 = /^fd7a:115c:a1e0:/i;
const LAN_V4 = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|127\.)\d{1,3}(?:\.\d{1,3}){1,2}$/;

/** Classifies an IP, hostname, or URL into `'lan'`, `'tailscale'`, or `'relay'`. */
export function classifyRouteAddress(address: string): RouteKind {
  const trimmed = address.trim().toLowerCase();
  let host = trimmed;
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) {
    try {
      host = new URL(trimmed).hostname.toLowerCase();
    } catch {
      host = trimmed;
    }
  }
  const bare = host.replace(/^\[|\]$/g, '').split('%')[0]!;
  if (TAILSCALE_V4.test(bare) || TAILSCALE_V6.test(bare) || bare.endsWith('.ts.net')) return 'tailscale';
  if (LAN_V4.test(bare) || bare === 'localhost' || bare === '::1' || bare.endsWith('.local') || /^fe[89ab][0-9a-f]:/.test(bare) || /^f[cd][0-9a-f]{2}:/.test(bare)) {
    return 'lan';
  }
  return 'relay';
}

function emptyMetrics(): Record<RouteKind, RouteMetrics> {
  return {
    lan: {successes: 0, failures: 0, consecutiveSuccesses: 0, consecutiveFailures: 0},
    tailscale: {successes: 0, failures: 0, consecutiveSuccesses: 0, consecutiveFailures: 0},
    relay: {successes: 0, failures: 0, consecutiveSuccesses: 0, consecutiveFailures: 0},
  };
}

function emptyHostState(preferredRoute: RoutePreference): HostRouteState {
  return {
    preferredRoute,
    activeRoute: 'none',
    failoverCount: 0,
    metrics: emptyMetrics(),
    lastProbes: {},
  };
}

/** Default low-overhead connectivity prober (TCP dial for LAN/Tailscale TCP, HEAD/GET for HTTPS/Relay). */
export async function defaultProbeRoute(candidate: RouteCandidate, timeoutMs = PROBE_TIMEOUT_MS): Promise<{reachable: boolean; latencyMs?: number; error?: string}> {
  const startedAt = performance.now();
  if (candidate.endpoint.startsWith('http://') || candidate.endpoint.startsWith('https://')) {
    try {
      const response = await fetch(candidate.endpoint, {method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs)});
      // Any HTTP status (including 404 on `/remote/sealed` GET or 426 Upgrade Required) proves the endpoint is reachable.
      void response.body?.cancel?.().catch(() => {});
      return {reachable: response.status < 500 || response.status === 426, latencyMs: Math.max(1, Math.round(performance.now() - startedAt))};
    } catch (error) {
      return {reachable: false, error: error instanceof Error ? error.message : String(error)};
    }
  }
  const host = candidate.host ?? candidate.endpoint.replace(/:\d+$/, '');
  const port = candidate.port ?? (Number(/:(\d+)$/.exec(candidate.endpoint)?.[1]) || 21530);
  return new Promise(resolve => {
    const socket = net.connect({host, port});
    let settled = false;
    const finish = (result: {reachable: boolean; latencyMs?: number; error?: string}) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs, () => finish({reachable: false, error: 'Connection timed out'}));
    socket.once('connect', () => finish({reachable: true, latencyMs: Math.max(1, Math.round(performance.now() - startedAt))}));
    socket.once('error', error => finish({reachable: false, error: error.message}));
  });
}

/** Computes the failover order for a host honoring user preference, learned `alwaysOn` route, and failure cooldowns. */
export function computeRouteOrder(params: {
  preferredRoute: RoutePreference;
  alwaysOn: boolean;
  learnedRoute?: RouteKind;
  metrics: Record<RouteKind, RouteMetrics>;
  localOnly?: boolean;
  now?: number;
}): RouteKind[] {
  const now = params.now ?? Date.now();
  const allowed: RouteKind[] = params.localOnly ? ['lan', 'tailscale'] : ['lan', 'tailscale', 'relay'];
  const inCooldown = (route: RouteKind) => (params.metrics[route]?.cooldownUntil ?? 0) > now;

  let ordered: RouteKind[];
  if (params.preferredRoute !== 'auto' && allowed.includes(params.preferredRoute)) {
    ordered = [params.preferredRoute, ...allowed.filter(route => route !== params.preferredRoute)];
  } else if (params.alwaysOn && params.learnedRoute && allowed.includes(params.learnedRoute) && !inCooldown(params.learnedRoute)) {
    ordered = [params.learnedRoute, ...allowed.filter(route => route !== params.learnedRoute)];
  } else {
    ordered = [...allowed];
  }

  // Demote routes currently in failure cooldown behind healthy routes while preserving relative order.
  const healthy = ordered.filter(route => !inCooldown(route));
  const cooled = ordered.filter(route => inCooldown(route));
  return [...healthy, ...cooled];
}

export function isNonFailoverError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as {code?: unknown}).code;
  return typeof code === 'string' && NON_FAILOVER_CODES.has(code);
}

export interface RouteFailoverManagerOptions {
  filePath: string;
  write?: <R>(work: () => R) => R;
  prober?: RouteProber;
  cooldownMs?: number;
  probeTimeoutMs?: number;
  now?: () => number;
  alwaysOnIntervalMs?: number;
  backgroundCandidates?: () => Promise<{hostId: string; candidates: RouteCandidate[]}[]>;
}

const SELF_HOST_KEY = '__self__';

export function createRouteFailoverManager(options: RouteFailoverManagerOptions) {
  const store = new FileJsonStoreBackend<RoutePolicyFile>(
    options.filePath,
    {version: 1, alwaysOn: false, defaultPreferredRoute: 'auto', hosts: {}},
    options.write ? {write: options.write} : {},
  );
  const prober = options.prober ?? defaultProbeRoute;
  const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  const probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());
  let backgroundTimer: NodeJS.Timeout | undefined;

  const readHostState = (raw: RoutePolicyFile, hostId = SELF_HOST_KEY): HostRouteState =>
    raw.hosts[hostId] ?? emptyHostState(raw.defaultPreferredRoute);

  function updateHostState<R>(hostId: string, edit: (host: HostRouteState, file: RoutePolicyFile) => {result: R; nextHost: HostRouteState; nextFile?: Partial<RoutePolicyFile>}): R {
    return store.withLock(raw => {
      const current = readHostState(raw, hostId);
      const {result, nextHost, nextFile} = edit(structuredClone(current), raw);
      const next: RoutePolicyFile = {
        ...raw,
        ...nextFile,
        hosts: {...raw.hosts, [hostId]: nextHost},
      };
      return {result, next};
    });
  }

  function recordOutcome(hostId: string, route: RouteKind, outcome: {ok: boolean; latencyMs?: number; error?: string; endpoint?: string; failedOver?: boolean}): void {
    const timestamp = now();
    const iso = new Date(timestamp).toISOString();
    updateHostState(hostId, (host, file) => {
      const m = host.metrics[route];
      if (outcome.ok) {
        m.successes += 1;
        m.consecutiveSuccesses += 1;
        m.consecutiveFailures = 0;
        m.lastSuccessAt = iso;
        delete m.cooldownUntil;
        delete m.lastError;
        if (outcome.latencyMs !== undefined) {
          m.ewmaLatencyMs = m.ewmaLatencyMs === undefined
            ? outcome.latencyMs
            : Math.round(m.ewmaLatencyMs * 0.7 + outcome.latencyMs * 0.3);
        }
        host.activeRoute = route;
        if (outcome.failedOver) {
          host.failoverCount += 1;
          host.lastFailoverAt = iso;
        }
        // Always-on preference learning with hysteresis: adopt a route once it wins consecutively
        // or beats the currently learned route cleanly without flapping.
        if (file.alwaysOn) {
          const currentLearned = host.learnedRoute;
          if (!currentLearned || currentLearned === route) {
            if (m.consecutiveSuccesses >= 1) host.learnedRoute = route;
          } else {
            const currentMetrics = host.metrics[currentLearned];
            const currentUnhealthy = (currentMetrics.cooldownUntil ?? 0) > timestamp || currentMetrics.consecutiveFailures > 0;
            const higherPriority = CANONICAL_ROUTE_ORDER.indexOf(route) < CANONICAL_ROUTE_ORDER.indexOf(currentLearned);
            const muchFaster = m.ewmaLatencyMs !== undefined && currentMetrics.ewmaLatencyMs !== undefined
              && m.ewmaLatencyMs + 15 < currentMetrics.ewmaLatencyMs;
            if (currentUnhealthy || ((higherPriority || muchFaster) && m.consecutiveSuccesses >= PROMOTION_CONSECUTIVE_WINS)) {
              host.learnedRoute = route;
            }
          }
        }
      } else {
        m.failures += 1;
        m.consecutiveFailures += 1;
        m.consecutiveSuccesses = 0;
        m.lastFailureAt = iso;
        m.cooldownUntil = timestamp + cooldownMs;
        if (outcome.error !== undefined) m.lastError = outcome.error;
        else delete m.lastError;
      }
      host.lastProbes[route] = {
        route,
        available: true,
        reachable: outcome.ok,
        ...(outcome.latencyMs !== undefined ? {latencyMs: outcome.latencyMs} : {}),
        ...(outcome.endpoint ? {endpoint: outcome.endpoint} : {}),
        lastCheckedAt: iso,
        ...(outcome.error ? {error: outcome.error} : {}),
      };
      return {result: undefined, nextHost: host};
    });
  }

  /** Probes all provided candidates concurrently, updates metrics/learned route, and returns a fresh status view. */
  async function probe(hostId: string, candidates: RouteCandidate[], extra: {tailscaleServeUrl?: string; localOnly?: boolean} = {}): Promise<RouteStatusView> {
    const byRoute = new Map<RouteKind, RouteCandidate>();
    for (const candidate of candidates) {
      if (!byRoute.has(candidate.route)) byRoute.set(candidate.route, candidate);
    }
    const results = await Promise.all(CANONICAL_ROUTE_ORDER.map(async route => {
      const candidate = byRoute.get(route);
      if (!candidate) return {route, candidate: undefined, probe: undefined};
      const measured = await prober(candidate, probeTimeoutMs);
      return {route, candidate, probe: measured};
    }));
    const timestamp = now();
    const iso = new Date(timestamp).toISOString();
    return updateHostState(hostId, (host, file) => {
      for (const {route, candidate, probe: measured} of results) {
        if (!candidate || !measured) {
          host.lastProbes[route] = {route, available: false, reachable: false, lastCheckedAt: iso};
          continue;
        }
        const m = host.metrics[route];
        if (measured.reachable) {
          m.successes += 1;
          m.consecutiveSuccesses += 1;
          m.consecutiveFailures = 0;
          m.lastSuccessAt = iso;
          delete m.cooldownUntil;
          delete m.lastError;
          if (measured.latencyMs !== undefined) {
            m.ewmaLatencyMs = m.ewmaLatencyMs === undefined
              ? measured.latencyMs
              : Math.round(m.ewmaLatencyMs * 0.7 + measured.latencyMs * 0.3);
          }
        } else {
          m.failures += 1;
          m.consecutiveFailures += 1;
          m.consecutiveSuccesses = 0;
          m.lastFailureAt = iso;
          m.cooldownUntil = timestamp + cooldownMs;
          if (measured.error !== undefined) m.lastError = measured.error;
          else delete m.lastError;
        }
        host.lastProbes[route] = {
          route,
          available: true,
          reachable: measured.reachable,
          ...(measured.latencyMs !== undefined ? {latencyMs: measured.latencyMs} : {}),
          endpoint: candidate.endpoint,
          lastCheckedAt: iso,
          ...(measured.error ? {error: measured.error} : {}),
        };
      }
      const order = computeRouteOrder({
        preferredRoute: host.preferredRoute,
        alwaysOn: file.alwaysOn,
        ...(host.learnedRoute ? {learnedRoute: host.learnedRoute} : {}),
        metrics: host.metrics,
        ...(extra.localOnly !== undefined ? {localOnly: extra.localOnly} : {}),
        now: timestamp,
      });
      const best = order.find(route => host.lastProbes[route]?.reachable);
      const previousActive = host.activeRoute;
      host.activeRoute = best ?? 'none';
      if (best && previousActive !== 'none' && previousActive !== best) {
        host.failoverCount += 1;
        host.lastFailoverAt = iso;
      }
      if (best && file.alwaysOn) {
        const currentLearned = host.learnedRoute;
        if (!currentLearned || !host.lastProbes[currentLearned]?.reachable || host.metrics[best].consecutiveSuccesses >= PROMOTION_CONSECUTIVE_WINS) {
          host.learnedRoute = best;
        }
      }
      return {result: buildView(host, file, extra), nextHost: host};
    });
  }

  /** Connects using automatic LAN -> Tailscale -> Relay failover while strictly preserving sealed PQ auth refusals. */
  async function connectWithFailover<T>(
    hostId: string,
    candidates: RouteCandidate[],
    dialAndAuthenticate: (candidate: RouteCandidate) => Promise<T>,
    opts: {localOnly?: boolean} = {},
  ): Promise<{route: RouteKind; endpoint: string; connection: T; attempted: RouteKind[]; failedOver: boolean}> {
    const file = store.read();
    const host = readHostState(file, hostId);
    const order = computeRouteOrder({
      preferredRoute: host.preferredRoute,
      alwaysOn: file.alwaysOn,
      ...(host.learnedRoute ? {learnedRoute: host.learnedRoute} : {}),
      metrics: host.metrics,
      ...(opts.localOnly !== undefined ? {localOnly: opts.localOnly} : {}),
      now: now(),
    });
    const byRoute = new Map<RouteKind, RouteCandidate[]>();
    for (const candidate of candidates) {
      const list = byRoute.get(candidate.route) ?? [];
      list.push(candidate);
      byRoute.set(candidate.route, list);
    }

    const attempted: RouteKind[] = [];
    let lastError: unknown;
    for (const route of order) {
      const group = byRoute.get(route);
      if (!group?.length) continue;
      attempted.push(route);
      for (const candidate of group) {
        const startedAt = performance.now();
        try {
          const connection = await dialAndAuthenticate(candidate);
          const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
          const failedOver = attempted.length > 1;
          recordOutcome(hostId, route, {ok: true, latencyMs, endpoint: candidate.endpoint, failedOver});
          return {route, endpoint: candidate.endpoint, connection, attempted, failedOver};
        } catch (error) {
          // NEVER fail over past a cryptographic identity or pairing refusal!
          if (isNonFailoverError(error)) throw error;
          lastError = error;
          recordOutcome(hostId, route, {
            ok: false,
            endpoint: candidate.endpoint,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    throw lastError ?? new Error('No reachable route (LAN, Tailscale, or Relay) is available.');
  }

  function buildView(host: HostRouteState, file: RoutePolicyFile, extra: {tailscaleServeUrl?: string; localOnly?: boolean; availableRoutes?: Partial<Record<RouteKind, string>>} = {}): RouteStatusView {
    const order = computeRouteOrder({
      preferredRoute: host.preferredRoute,
      alwaysOn: file.alwaysOn,
      ...(host.learnedRoute ? {learnedRoute: host.learnedRoute} : {}),
      metrics: host.metrics,
      ...(extra.localOnly !== undefined ? {localOnly: extra.localOnly} : {}),
      now: now(),
    });
    const routes: RouteProbeSnapshot[] = CANONICAL_ROUTE_ORDER.map(route => {
      const stored = host.lastProbes[route];
      const liveEndpoint = extra.availableRoutes?.[route];
      if (stored) {
        return {
          ...stored,
          available: liveEndpoint !== undefined ? true : stored.available,
          ...(liveEndpoint ? {endpoint: liveEndpoint} : {}),
        };
      }
      return {
        route,
        available: liveEndpoint !== undefined,
        reachable: false,
        ...(liveEndpoint ? {endpoint: liveEndpoint} : {}),
      };
    });
    return {
      activeRoute: host.activeRoute,
      order,
      alwaysOn: file.alwaysOn,
      preferredRoute: host.preferredRoute,
      ...(host.learnedRoute ? {learnedRoute: host.learnedRoute} : {}),
      routes,
      failoverCount: host.failoverCount,
      ...(host.lastFailoverAt ? {lastFailoverAt: host.lastFailoverAt} : {}),
      ...(extra.tailscaleServeUrl ? {tailscaleServeUrl: extra.tailscaleServeUrl} : {}),
    };
  }

  function status(hostId = SELF_HOST_KEY, extra: {tailscaleServeUrl?: string; localOnly?: boolean; availableRoutes?: Partial<Record<RouteKind, string>>} = {}): RouteStatusView {
    const file = store.read();
    return buildView(readHostState(file, hostId), file, extra);
  }

  function reconcileBackground(): void {
    const enabled = store.read().alwaysOn;
    if (!enabled) {
      if (backgroundTimer) {
        clearInterval(backgroundTimer);
        backgroundTimer = undefined;
      }
      return;
    }
    if (backgroundTimer || !options.backgroundCandidates) return;
    backgroundTimer = setInterval(() => {
      void options.backgroundCandidates?.()
        .then(targets => Promise.all(targets.map(({hostId, candidates}) => probe(hostId, candidates).catch(() => undefined))))
        .catch(() => undefined);
    }, options.alwaysOnIntervalMs ?? ALWAYS_ON_INTERVAL_MS);
    backgroundTimer.unref?.();
  }

  function setPolicy(params: {alwaysOn?: boolean; preferredRoute?: RoutePreference; hostId?: string}, extra: {tailscaleServeUrl?: string; localOnly?: boolean; availableRoutes?: Partial<Record<RouteKind, string>>} = {}): RouteStatusView {
    const hostId = params.hostId ?? SELF_HOST_KEY;
    const view = updateHostState(hostId, (host, file) => {
      const nextAlwaysOn = params.alwaysOn ?? file.alwaysOn;
      const nextPreferred = params.preferredRoute ?? host.preferredRoute;
      host.preferredRoute = nextPreferred;
      if (params.preferredRoute && params.preferredRoute !== 'auto') {
        delete host.metrics[params.preferredRoute].cooldownUntil;
        host.metrics[params.preferredRoute].consecutiveFailures = 0;
      }
      const nextDefault = params.hostId ? file.defaultPreferredRoute : nextPreferred;
      const updatedFile: RoutePolicyFile = {...file, alwaysOn: nextAlwaysOn, defaultPreferredRoute: nextDefault};
      return {
        result: buildView(host, updatedFile, extra),
        nextHost: host,
        nextFile: {alwaysOn: nextAlwaysOn, defaultPreferredRoute: nextDefault},
      };
    });
    reconcileBackground();
    return view;
  }

  function start(): void {
    reconcileBackground();
  }

  function stop(): void {
    if (backgroundTimer) {
      clearInterval(backgroundTimer);
      backgroundTimer = undefined;
    }
  }

  return {
    status,
    probe,
    connectWithFailover,
    recordOutcome,
    setPolicy,
    start,
    stop,
  };
}

export type RouteFailoverManager = ReturnType<typeof createRouteFailoverManager>;
