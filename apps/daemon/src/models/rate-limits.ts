// Passive rate-limit header capture, BYOK multi-key rotation, cache-aware fallback routing,
// and deterministic 400 parameter-rejection recovery for model providers.
import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import type {ResolvedModel} from './manager.ts';

export const MAX_RETRY_AFTER_MS = 15 * 60_000;
/** Offline / Wi-Fi-wake unreachable errors get their own 1-hour wall-clock recovery window. */
export const UNREACHABLE_WINDOW_MS = 60 * 60_000;
/** Timeout errors are bounded to at most 3 retries so hung routes fail cleanly. */
export const MAX_TIMEOUT_RETRIES = 3;

const UNREACHABLE_PATTERN = /\b(?:enotfound|eai_again|enetunreach|ehostunreach|enetdown)\b|getaddrinfo|dns lookup failed|network is unreachable|no internet|offline/i;
const TIMEOUT_PATTERN = /\b(?:etimedout|timeout|timed out|stalled)\b|waiting for first token|without chunks/i;
const RETRYABLE_PATTERN = /\b5\d\d\b|overloaded|unavailable|server error|internal error|connection (?:reset|refused|error)|econnreset|econnrefused|etimedout|epipe|eai_again|enotfound|enetunreach|ehostunreach|enetdown|fetch failed|socket hang up|ended (?:early|unexpectedly|without)|premature close|terminated|timed? ?out|timeout|stalled|websocket|response\.failed|at capacity|high demand|invisible deltas/i;
const NOT_RETRYABLE_PATTERN = /context (?:length|window)|too many tokens|maximum context|unauthori[sz]ed|authentication|invalid api key|\b401\b|\b403\b|rate limit|\b429\b|quota|is unavailable\. Connect its provider/i;

/** Offline / DNS / Wi-Fi-wake unreachable errors that should wait through the 1h unreachable window.
 * Excludes ECONNREFUSED so stopped local servers (Ollama/LM Studio) fail cleanly under `maxRetries`. */
export function isUnreachableError(error: string | undefined): boolean {
  return !!error && !error.includes('Provider declined automatic retry.') && UNREACHABLE_PATTERN.test(error);
}

/** Timeout / stall errors subject to MAX_TIMEOUT_RETRIES. */
export function isTimeoutError(error: string | undefined): boolean {
  return !!error && !error.includes('Provider declined automatic retry.') && TIMEOUT_PATTERN.test(error);
}

/** Parsed Retry-After / "try again in Xs" wait in milliseconds, capped at 15 minutes (caller checks rate-limit eligibility). */
export function retryAfterHintMs(error: string | undefined): number | undefined {
  if (!error) return undefined;
  const hint = error.match(/(?:retry[- ]after(?:-ms)?["']?\s*[:=]\s*["']?|(?:try again|retry) in\s+)(\d+(?:\.\d+)?)(?:\s*(milliseconds?|ms|seconds?|s))?(?=[\s.,;"'})\]]|$)/i);
  if (!hint) return undefined;
  const raw = Math.ceil(Number(hint[1]) * (/retry-after-ms|millisecond|\d\s*ms/i.test(hint[0]) ? 1 : 1000));
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, raw));
}

/** Transient server, network, or timeout errors (excluding 429/rate-limit, which callers gate with `isRateLimited`). */
export function isTransientProviderError(errorMessage: string | undefined): boolean {
  return !!errorMessage
    && !errorMessage.includes('Provider declined automatic retry.')
    && !NOT_RETRYABLE_PATTERN.test(errorMessage)
    && RETRYABLE_PATTERN.test(errorMessage);
}

/** Apply ±25% jitter around `baseMs` to spread thundering-herd retries. */
export function jitteredDelay(baseMs: number, random: () => number = Math.random): number {
  if (baseMs <= 0) return 0;
  const factor = 0.75 + Math.min(1, Math.max(0, random())) * 0.5;
  return Math.max(0, Math.round(baseMs * factor));
}

/** Delay before retry `attempt` (1-based): honors explicit Retry-After (capped at 15m) when rate-limited, else jittered exponential backoff. */
export function computeRetryDelay(
  errorMessage: string | undefined,
  policy: {baseDelayMs: number; maxDelayMs: number},
  attempt: number,
  options: {jitter?: boolean; random?: () => number; rateLimited?: boolean} = {},
): number {
  const hint = options.rateLimited !== false ? retryAfterHintMs(errorMessage) : undefined;
  if (hint !== undefined) return hint;
  const base = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.max(0, attempt - 1));
  return options.jitter === false ? base : jitteredDelay(base, options.random);
}

export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, {once: true});
  });
}

export interface RateLimitSnapshot {
  provider: string;
  routeKey?: string;
  requestsRemaining?: number;
  requestsLimit?: number;
  requestsResetAt?: number;
  tokensRemaining?: number;
  tokensLimit?: number;
  tokensResetAt?: number;
  inputTokensRemaining?: number;
  inputTokensLimit?: number;
  outputTokensRemaining?: number;
  outputTokensLimit?: number;
  retryAfterMs?: number;
  updatedAt: number;
}

type HeaderSource = Headers | Record<string, string | string[] | undefined>;

function readHeader(headers: HeaderSource, name: string): string | undefined {
  if (typeof (headers as Headers).get === 'function') {
    const value = (headers as Headers).get(name);
    return value === null ? undefined : value;
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers as Record<string, string | string[] | undefined>)) {
    if (key.toLowerCase() !== target) continue;
    if (Array.isArray(value)) return value[0];
    return value;
  }
  return undefined;
}

function parseNonNegInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/** Parse a `Retry-After` or `retry-after-ms` header into bounded milliseconds (capped at 15 min). */
export function parseRetryAfterMs(headers: HeaderSource, now = Date.now()): number | undefined {
  const msRaw = readHeader(headers, 'retry-after-ms');
  if (msRaw !== undefined && /^\s*\d+(?:\.\d+)?\s*$/.test(msRaw)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.ceil(Number(msRaw))));
  }
  const raw = readHeader(headers, 'retry-after')?.trim();
  if (!raw) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.ceil(Number(raw) * 1000)));
  }
  const date = Date.parse(raw);
  if (!Number.isFinite(date)) return undefined;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, date - now));
}

/** Parse rate-limit reset headers: Go durations (`1m30s`, `250ms`), ISO timestamps, or epoch/relative seconds. */
export function parseResetTime(raw: string | undefined, now = Date.now()): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num)) return undefined;
    if (num >= 1e12) return Math.round(num);
    if (num >= 1e9) return Math.round(num * 1000);
    return Math.round(now + num * 1000);
  }
  // Compound duration strings like "1h2m3.5s", "1m30s", "500ms", "12s".
  const durationPattern = /(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?/i;
  const match = trimmed.match(new RegExp(`^${durationPattern.source}$`, 'i'));
  if (match && (match[1] || match[2] || match[3] || match[4])) {
    const ms = (Number(match[1] ?? 0) * 3_600_000)
      + (Number(match[2] ?? 0) * 60_000)
      + (Number(match[3] ?? 0) * 1000)
      + Number(match[4] ?? 0);
    return Math.round(now + ms);
  }
  const iso = Date.parse(trimmed);
  return Number.isFinite(iso) ? iso : undefined;
}

/** Extract provider rate-limit headers from an HTTP response without issuing extra requests. */
export function parseRateLimitHeaders(
  provider: string,
  headers: HeaderSource,
  options: {routeKey?: string; now?: number} = {},
): RateLimitSnapshot | undefined {
  const now = options.now ?? Date.now();
  const requestsLimit = parseNonNegInt(
    readHeader(headers, 'anthropic-ratelimit-requests-limit')
    ?? readHeader(headers, 'x-ratelimit-limit-requests')
    ?? readHeader(headers, 'x-ratelimit-limit'),
  );
  const requestsRemaining = parseNonNegInt(
    readHeader(headers, 'anthropic-ratelimit-requests-remaining')
    ?? readHeader(headers, 'x-ratelimit-remaining-requests')
    ?? readHeader(headers, 'x-ratelimit-remaining'),
  );
  const requestsResetAt = parseResetTime(
    readHeader(headers, 'anthropic-ratelimit-requests-reset')
    ?? readHeader(headers, 'x-ratelimit-reset-requests')
    ?? readHeader(headers, 'x-ratelimit-reset'),
    now,
  );
  const tokensLimit = parseNonNegInt(
    readHeader(headers, 'anthropic-ratelimit-tokens-limit')
    ?? readHeader(headers, 'x-ratelimit-limit-tokens'),
  );
  const tokensRemaining = parseNonNegInt(
    readHeader(headers, 'anthropic-ratelimit-tokens-remaining')
    ?? readHeader(headers, 'x-ratelimit-remaining-tokens'),
  );
  const tokensResetAt = parseResetTime(
    readHeader(headers, 'anthropic-ratelimit-tokens-reset')
    ?? readHeader(headers, 'x-ratelimit-reset-tokens'),
    now,
  );
  const inputTokensLimit = parseNonNegInt(readHeader(headers, 'anthropic-ratelimit-input-tokens-limit'));
  const inputTokensRemaining = parseNonNegInt(readHeader(headers, 'anthropic-ratelimit-input-tokens-remaining'));
  const outputTokensLimit = parseNonNegInt(readHeader(headers, 'anthropic-ratelimit-output-tokens-limit'));
  const outputTokensRemaining = parseNonNegInt(readHeader(headers, 'anthropic-ratelimit-output-tokens-remaining'));
  const retryAfterMs = parseRetryAfterMs(headers, now);

  if (
    requestsLimit === undefined && requestsRemaining === undefined && requestsResetAt === undefined
    && tokensLimit === undefined && tokensRemaining === undefined && tokensResetAt === undefined
    && inputTokensLimit === undefined && inputTokensRemaining === undefined
    && outputTokensLimit === undefined && outputTokensRemaining === undefined
    && retryAfterMs === undefined
  ) {
    return undefined;
  }

  return {
    provider,
    ...options.routeKey ? {routeKey: options.routeKey} : {},
    ...requestsRemaining !== undefined ? {requestsRemaining} : {},
    ...requestsLimit !== undefined ? {requestsLimit} : {},
    ...requestsResetAt !== undefined ? {requestsResetAt} : {},
    ...tokensRemaining !== undefined ? {tokensRemaining} : {},
    ...tokensLimit !== undefined ? {tokensLimit} : {},
    ...tokensResetAt !== undefined ? {tokensResetAt} : {},
    ...inputTokensRemaining !== undefined ? {inputTokensRemaining} : {},
    ...inputTokensLimit !== undefined ? {inputTokensLimit} : {},
    ...outputTokensRemaining !== undefined ? {outputTokensRemaining} : {},
    ...outputTokensLimit !== undefined ? {outputTokensLimit} : {},
    ...retryAfterMs !== undefined ? {retryAfterMs} : {},
    updatedAt: now,
  };
}

const byProvider = new Map<string, RateLimitSnapshot>();
const byRoute = new Map<string, RateLimitSnapshot>();

export function captureRateLimitHeaders(
  provider: string,
  headers: HeaderSource,
  options: {routeKey?: string; now?: number} = {},
): RateLimitSnapshot | undefined {
  const snapshot = parseRateLimitHeaders(provider, headers, options);
  if (!snapshot) return undefined;
  byProvider.set(provider, snapshot);
  if (options.routeKey) byRoute.set(options.routeKey, snapshot);
  return snapshot;
}

export function getRateLimits(provider: string, routeKey?: string): RateLimitSnapshot | undefined {
  if (routeKey) {
    const exact = byRoute.get(routeKey);
    if (exact) return exact;
  }
  return byProvider.get(provider);
}

export function clearRateLimits(): void {
  byProvider.clear();
  byRoute.clear();
}

// ---------------------------------------------------------------------------
// BYOK multi-key credential pool with sticky cache affinity & cooldowns
// ---------------------------------------------------------------------------

export type CredentialFailureKind = 'rate_limit' | 'server' | 'quota' | 'denied' | 'revoked';

const COOLDOWN_MS: Record<Exclude<CredentialFailureKind, 'revoked'>, number> = {
  rate_limit: 60_000,
  server: 30_000,
  denied: 30_000,
  quota: 60 * 60_000,
};

interface KeyEntry {
  key: string;
  masked: string;
  dead: boolean;
  cooldownUntil: number;
  failures: number;
}

function maskKey(key: string): string {
  if (key.length <= 8) return '***';
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

/** Split a single or comma/newline-delimited BYOK key string into unique trimmed keys. */
export function parseCredentialKeys(input: string | readonly string[] | undefined): string[] {
  if (!input) return [];
  const raw = typeof input === 'string' ? input.split(/[\r\n,]+/) : input;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const key = item.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

export interface CredentialPick {
  key: string;
  index: number;
  waitMs: number;
}

export function createCredentialPool() {
  const pools = new Map<string, {entries: KeyEntry[]; stickyIndex: number}>();

  const ensurePool = (provider: string, keys: readonly string[]) => {
    const existing = pools.get(provider);
    if (existing && existing.entries.length === keys.length && existing.entries.every((e, i) => e.key === keys[i])) {
      return existing;
    }
    const priorByKey = new Map(existing?.entries.map(e => [e.key, e]));
    const entries = keys.map(key => priorByKey.get(key) ?? {key, masked: maskKey(key), dead: false, cooldownUntil: 0, failures: 0});
    const next = {entries, stickyIndex: existing && existing.stickyIndex < entries.length ? existing.stickyIndex : 0};
    pools.set(provider, next);
    return next;
  };

  return {
    register(provider: string, keys: string | readonly string[]): void {
      ensurePool(provider, parseCredentialKeys(keys));
    },

    /** Pick a key, keeping the sticky key when healthy for prompt-cache affinity. */
    acquire(provider: string, keys?: string | readonly string[], now = Date.now(), tried?: ReadonlySet<string>): CredentialPick | undefined {
      const pool = keys !== undefined ? ensurePool(provider, parseCredentialKeys(keys)) : pools.get(provider);
      if (!pool || pool.entries.length === 0) return undefined;
      // Prefer the sticky key to preserve prompt-cache affinity.
      const sticky = pool.entries[pool.stickyIndex];
      if (sticky && !sticky.dead && sticky.cooldownUntil <= now && !tried?.has(sticky.key)) {
        return {key: sticky.key, index: pool.stickyIndex, waitMs: 0};
      }
      // Otherwise pick the first healthy alternative.
      for (let i = 0; i < pool.entries.length; i++) {
        const idx = (pool.stickyIndex + 1 + i) % pool.entries.length;
        const entry = pool.entries[idx]!;
        if (!entry.dead && entry.cooldownUntil <= now && !tried?.has(entry.key)) {
          pool.stickyIndex = idx;
          return {key: entry.key, index: idx, waitMs: 0};
        }
      }
      // All non-dead keys are cooling down: return the soonest-recovering one with waitMs.
      let bestIdx = -1;
      let bestUntil = Infinity;
      for (let i = 0; i < pool.entries.length; i++) {
        const entry = pool.entries[i]!;
        if (!entry.dead && entry.cooldownUntil < bestUntil && !tried?.has(entry.key)) {
          bestUntil = entry.cooldownUntil;
          bestIdx = i;
        }
      }
      if (bestIdx === -1) return undefined;
      pool.stickyIndex = bestIdx;
      return {key: pool.entries[bestIdx]!.key, index: bestIdx, waitMs: Math.max(0, bestUntil - now)};
    },

    recordFailure(
      provider: string,
      key: string,
      kind: CredentialFailureKind,
      options: {retryAfterMs?: number; resetAt?: number; now?: number} = {},
    ): void {
      const pool = pools.get(provider);
      const entry = pool?.entries.find(e => e.key === key);
      if (!entry) return;
      const now = options.now ?? Date.now();
      entry.failures += 1;
      if (kind === 'revoked') {
        entry.dead = true;
        entry.cooldownUntil = Infinity;
        return;
      }
      const explicitWait = options.retryAfterMs !== undefined
        ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, options.retryAfterMs))
        : options.resetAt !== undefined
          ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, options.resetAt - now))
          : undefined;
      const waitMs = explicitWait ?? COOLDOWN_MS[kind];
      entry.cooldownUntil = Math.max(entry.cooldownUntil, now + waitMs);
    },

    recordSuccess(provider: string, key: string): void {
      const pool = pools.get(provider);
      const entry = pool?.entries.find(e => e.key === key);
      if (!entry) return;
      entry.failures = 0;
      entry.cooldownUntil = 0;
    },

    status(provider: string, now = Date.now()) {
      const pool = pools.get(provider);
      if (!pool) return [];
      return pool.entries.map((entry, index) => ({
        index,
        masked: entry.masked,
        active: index === pool.stickyIndex,
        state: entry.dead ? 'dead' as const : entry.cooldownUntil > now ? 'cooldown' as const : 'ready' as const,
        cooldownRemainingMs: entry.dead ? null : Math.max(0, entry.cooldownUntil - now),
        failures: entry.failures,
      }));
    },
  };
}

export type CredentialPool = ReturnType<typeof createCredentialPool>;

let _sharedCredentialPool: CredentialPool = createCredentialPool();

/** Shared process-wide BYOK credential pool scoped by `(accountId, provider)`. */
export function getSharedCredentialPool(): CredentialPool {
  return _sharedCredentialPool;
}

/** Reset the shared credential pool (for test isolation). */
export function resetSharedCredentialPool(): void {
  _sharedCredentialPool = createCredentialPool();
}

/** Scope key isolating credential cooldowns and stickiness per account and provider. */
export function credentialPoolKey(accountId: number | string | undefined, provider: string): string {
  return `${accountId ?? 'default'}:${provider}`;
}

export interface ClassifiedCredentialFailure {
  kind: CredentialFailureKind;
  retryAfterMs?: number;
}

function readStructuredStatus(value: Record<string, unknown>): number | undefined {
  const candidates = [value.status, value.statusCode, (value.failure as Record<string, unknown> | undefined)?.status, (value.cause as Record<string, unknown> | undefined)?.status];
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 100 && candidate < 600) return candidate;
  }
  return undefined;
}

function readStructuredRetryAfterMs(value: Record<string, unknown>): number | undefined {
  const raw = value.retryAfterMs ?? (value.failure as Record<string, unknown> | undefined)?.retryAfterMs;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return Math.min(MAX_RETRY_AFTER_MS, Math.ceil(raw));
  return undefined;
}

/** Classify a provider error or error reply into a credential failure kind, preferring structured fields over text. */
export function classifyCredentialFailure(outcome: unknown): ClassifiedCredentialFailure | undefined {
  if (!outcome) return undefined;
  const obj = typeof outcome === 'object' ? outcome as Record<string, unknown> : undefined;
  const message = typeof outcome === 'string'
    ? outcome
    : typeof obj?.errorMessage === 'string'
      ? obj.errorMessage
      : typeof obj?.message === 'string'
        ? obj.message
        : '';
  const quotaMessage = /quota|credit|insufficient|payment|billing/i.test(message);
  const retryAfterMs = (obj ? readStructuredRetryAfterMs(obj) : undefined) ?? retryAfterHintMs(message);
  const withHint = (kind: CredentialFailureKind): ClassifiedCredentialFailure =>
    retryAfterMs !== undefined ? {kind, retryAfterMs} : {kind};

  if (obj) {
    const status = readStructuredStatus(obj);
    if (status === 401) return withHint('revoked');
    if (status === 402) return withHint('quota');
    if (status === 429) return withHint(quotaMessage ? 'quota' : 'rate_limit');
    if (status !== undefined && status >= 500 && status <= 599) return withHint('server');

    const rawClass = [
      (obj.failure as Record<string, unknown> | undefined)?.class,
      obj.code,
      obj.type,
    ].find((entry): entry is string => typeof entry === 'string' && entry.length > 0)?.toLowerCase();
    if (rawClass) {
      if (rawClass === 'quota' || rawClass === 'insufficient_quota' || rawClass === 'billing') return withHint('quota');
      if (rawClass === 'invalid_api_key' || rawClass === 'revoked') return withHint('revoked');
      if (rawClass === 'auth' || rawClass === 'authentication' || rawClass === 'authentication_error' || rawClass === 'unauthorized') return withHint('denied');
      if (rawClass === 'rate_limit' || rawClass === 'rate_limit_error' || rawClass === 'rate_limit_exceeded' || rawClass === 'too_many_requests') return withHint('rate_limit');
      if (rawClass === 'server' || rawClass === 'server_error' || rawClass === 'overloaded' || rawClass === 'overloaded_error' || rawClass === 'service_unavailable') return withHint('server');
    }
    if (status === 403) return withHint('denied');
    if (status !== undefined) return undefined;
  }

  // A proxy or model can reject a request without revoking its key. Never retire a key from prose.
  if (!message) return undefined;
  if (/^(?:HTTP(?:\/[\d.]+)?\s+)?40[13]\b|^(?:invalid api key|unauthori[sz]ed|authentication failed|forbidden)\b/i.test(message.trim())) return withHint('denied');
  if (quotaMessage) return withHint('quota');
  if (/\b429\b|rate[ _-]?limit|too many requests/i.test(message)) return withHint('rate_limit');
  if (/\b5\d\d\b|overloaded|unavailable|server error|internal error/i.test(message)) return withHint('server');
  return undefined;
}

function isAbortLike(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!error || typeof error !== 'object') return false;
  const e = error as {name?: unknown; code?: unknown};
  return e.name === 'AbortError' || e.code === 'ABORT_ERR';
}

/** Observe a streaming provider response so exactly one credential pool outcome is recorded without disturbing consumers. */
export function observeCredentialStream<T>(
  pool: CredentialPool,
  scope: string,
  key: string,
  stream: T,
  signal?: AbortSignal,
): T {
  if (!stream || typeof stream !== 'object') return stream;
  let reported = false;
  const reportReply = (reply: {stopReason?: string; errorMessage?: string} | undefined) => {
    if (reported || !reply || signal?.aborted || reply.stopReason === 'aborted') return;
    reported = true;
    if (reply.stopReason === 'error') {
      const classified = classifyCredentialFailure(reply);
      if (classified) pool.recordFailure(scope, key, classified.kind, classified.retryAfterMs !== undefined ? {retryAfterMs: classified.retryAfterMs} : {});
    } else {
      pool.recordSuccess(scope, key);
    }
  };
  const reportError = (error: unknown) => {
    if (reported || isAbortLike(error, signal)) return;
    reported = true;
    const classified = classifyCredentialFailure(error);
    if (classified) pool.recordFailure(scope, key, classified.kind, classified.retryAfterMs !== undefined ? {retryAfterMs: classified.retryAfterMs} : {});
  };

  const target = stream as Record<PropertyKey, unknown>;
  const origIter = target[Symbol.asyncIterator];
  const origResult = target.result;
  if (Symbol.asyncIterator in stream && typeof origIter === 'function') {
    const inner = stream as AsyncIterable<{type?: string; message?: {stopReason?: string; errorMessage?: string}; error?: {stopReason?: string; errorMessage?: string}}>;
    return {
      [Symbol.asyncIterator]: async function* () {
        try {
          for await (const event of inner) {
            if (event?.type === 'done') reportReply(event.message);
            else if (event?.type === 'error') reportReply(event.error);
            yield event;
          }
        } catch (error) {
          reportError(error);
          throw error;
        }
      },
      ...(typeof origResult === 'function' ? {
        result: async () => {
          try {
            const res = await (origResult as () => Promise<{stopReason?: string; errorMessage?: string}>).call(stream);
            reportReply(res);
            return res;
          } catch (error) {
            reportError(error);
            throw error;
          }
        },
      } : {}),
    } as T;
  }
  if (typeof origResult === 'function') {
    return {
      ...target,
      result: async () => {
        try {
          const res = await (origResult as () => Promise<{stopReason?: string; errorMessage?: string}>).call(stream);
          reportReply(res);
          return res;
        } catch (error) {
          reportError(error);
          throw error;
        }
      },
    } as T;
  }
  return stream;
}

// The Cursor SDK uses the CLI transport but authenticates with the account's own API key.
function requestKeys(model: {api?: string | undefined; provider: string}, raw?: string) {
  return model.api === 'aux-provider-cli' && model.provider !== 'cursor-sdk' ? [] : parseCredentialKeys(raw);
}

/** Select at the outermost provider boundary with immediate healthy-key failover on pre-content errors.
 * Nested manager calls see a single key. */
export async function streamWithCredentials<T>(
  accountId: number, model: {provider: string; api: string}, raw: string | undefined,
  signal: AbortSignal | undefined, start: (key: string | undefined) => Promise<T>,
): Promise<T> {
  const keys = requestKeys(model, raw);
  if (keys.length < 2) return start(keys[0] ?? raw);
  signal?.throwIfAborted();
  const pool = getSharedCredentialPool(), scope = credentialPoolKey(accountId, model.provider);
  const tried = new Set<string>();

  const nextHealthyKey = (): string | undefined => {
    if (tried.size >= keys.length || signal?.aborted) return undefined;
    const pick = pool.acquire(scope, keys, Date.now(), tried);
    if (!pick) return undefined;
    if (tried.size > 0 && pick.waitMs > 0) return undefined;
    return pick.key;
  };

  const openFirst = async (): Promise<{key: string; stream: T}> => {
    let key = nextHealthyKey() ?? keys[0]!;
    for (;;) {
      signal?.throwIfAborted();
      tried.add(key);
      try {
        return {key, stream: await start(key)};
      } catch (error) {
        const failure = !isAbortLike(error, signal) && classifyCredentialFailure(error);
        if (failure) {
          pool.recordFailure(scope, key, failure.kind, failure.retryAfterMs === undefined ? {} : {retryAfterMs: failure.retryAfterMs});
          const backup = nextHealthyKey();
          if (backup) {
            key = backup;
            continue;
          }
        }
        throw error;
      }
    }
  };

  const initial = await openFirst();
  const target = initial.stream as Record<PropertyKey, unknown> | null | undefined;
  const hasIter = !!target && typeof target === 'object' && Symbol.asyncIterator in target && typeof target[Symbol.asyncIterator] === 'function';
  const hasResult = !!target && typeof target === 'object' && typeof target.result === 'function';

  if (!hasIter && hasResult) {
    // Result-only stream wrapper: fail over transparently across healthy keys when `.result()` returns a credential failure.
    let resultPromise: Promise<unknown> | undefined;
    const runResult = () => resultPromise ??= (async () => {
      let currentKey = initial.key;
      let currentStream: unknown = initial.stream;
      for (;;) {
        try {
          const reply = await (currentStream as {result(): Promise<{stopReason?: string; errorMessage?: string}>}).result();
          if (signal?.aborted || reply?.stopReason === 'aborted') return reply;
          if (reply?.stopReason === 'error') {
            const classified = classifyCredentialFailure(reply);
            if (classified) {
              pool.recordFailure(scope, currentKey, classified.kind, classified.retryAfterMs === undefined ? {} : {retryAfterMs: classified.retryAfterMs});
              const backup = nextHealthyKey();
              if (backup) {
                currentKey = backup;
                tried.add(backup);
                try {
                  currentStream = await start(backup);
                  continue;
                } catch (err) {
                  const startFail = !isAbortLike(err, signal) && classifyCredentialFailure(err);
                  if (startFail) {
                    pool.recordFailure(scope, backup, startFail.kind, startFail.retryAfterMs === undefined ? {} : {retryAfterMs: startFail.retryAfterMs});
                    const another = nextHealthyKey();
                    if (another) {
                      currentKey = another;
                      tried.add(another);
                      currentStream = await start(another);
                      continue;
                    }
                  }
                  throw err;
                }
              }
            }
            return reply;
          }
          pool.recordSuccess(scope, currentKey);
          return reply;
        } catch (error) {
          if (!isAbortLike(error, signal)) {
            const classified = classifyCredentialFailure(error);
            if (classified) {
              pool.recordFailure(scope, currentKey, classified.kind, classified.retryAfterMs === undefined ? {} : {retryAfterMs: classified.retryAfterMs});
              const backup = nextHealthyKey();
              if (backup) {
                currentKey = backup;
                tried.add(backup);
                currentStream = await start(backup);
                continue;
              }
            }
          }
          throw error;
        }
      }
    })();
    return {...target, result: runResult} as T;
  }

  if (!hasIter) return observeCredentialStream(pool, scope, initial.key, initial.stream, signal);

  // Full AsyncIterable + `.result()` live failover wrapper: buffers pre-content `start` events so if key 1 fails
  // immediately with 429/401/403/5xx before any visible delta, key 2 starts seamlessly within the same stream!
  type StreamEv = {type?: string; message?: {stopReason?: string; errorMessage?: string}; error?: {stopReason?: string; errorMessage?: string}};
  const isVisibleEvent = (ev: StreamEv | undefined) => {
    const t = ev?.type;
    return t === 'text_start' || t === 'text_delta' || t === 'text_end'
      || t === 'thinking_start' || t === 'thinking_delta' || t === 'thinking_end'
      || t === 'toolcall_start' || t === 'toolcall_delta' || t === 'toolcall_end'
      || t === 'done';
  };

  let settledResult: Promise<{stopReason?: string; errorMessage?: string} | undefined> | undefined;
  let resolveFinal!: (value: {stopReason?: string; errorMessage?: string} | undefined) => void;
  let rejectFinal!: (error: unknown) => void;
  const finalPromise = new Promise<{stopReason?: string; errorMessage?: string} | undefined>((resolve, reject) => {
    resolveFinal = resolve;
    rejectFinal = reject;
  });
  finalPromise.catch(() => {});

  let startedIter = false;
  async function* drive(): AsyncGenerator<StreamEv> {
    startedIter = true;
    let currentKey = initial.key;
    let currentStream: unknown = initial.stream;
    let finalOutcome: {stopReason?: string; errorMessage?: string} | undefined;
    try {
      for (;;) {
        const inner = currentStream as AsyncIterable<StreamEv>;
        let committed = false;
        const buffered: StreamEv[] = [];
        let failOverTo: string | undefined;

        try {
          for await (const event of inner) {
            if (!committed) {
              if (event?.type === 'error') {
                const errReply = event.error;
                const classified = !signal?.aborted && errReply?.stopReason !== 'aborted' ? classifyCredentialFailure(errReply) : undefined;
                if (classified) {
                  pool.recordFailure(scope, currentKey, classified.kind, classified.retryAfterMs === undefined ? {} : {retryAfterMs: classified.retryAfterMs});
                  const backup = nextHealthyKey();
                  if (backup) {
                    failOverTo = backup;
                    break;
                  }
                }
                for (const b of buffered) yield b;
                buffered.length = 0;
                committed = true;
                finalOutcome = errReply;
                yield event;
                continue;
              }
              if (isVisibleEvent(event)) {
                committed = true;
                for (const b of buffered) yield b;
                buffered.length = 0;
                if (event.type === 'done') {
                  finalOutcome = event.message;
                  if (event.message && !signal?.aborted && event.message.stopReason !== 'aborted') pool.recordSuccess(scope, currentKey);
                }
                yield event;
                continue;
              }
              buffered.push(event);
              continue;
            }
            if (event?.type === 'done') {
              finalOutcome = event.message;
              if (event.message && !signal?.aborted && event.message.stopReason !== 'aborted') pool.recordSuccess(scope, currentKey);
            } else if (event?.type === 'error') {
              finalOutcome = event.error;
              const classified = !signal?.aborted && event.error?.stopReason !== 'aborted' ? classifyCredentialFailure(event.error) : undefined;
              if (classified) pool.recordFailure(scope, currentKey, classified.kind, classified.retryAfterMs === undefined ? {} : {retryAfterMs: classified.retryAfterMs});
            }
            yield event;
          }
        } catch (error) {
          const classified = !isAbortLike(error, signal) ? classifyCredentialFailure(error) : undefined;
          if (classified) {
            pool.recordFailure(scope, currentKey, classified.kind, classified.retryAfterMs === undefined ? {} : {retryAfterMs: classified.retryAfterMs});
            if (!committed) {
              const backup = nextHealthyKey();
              if (backup) failOverTo = backup;
            }
          }
          if (!failOverTo) throw error;
        }

        if (failOverTo) {
          let nextKey: string | undefined = failOverTo;
          let opened = false;
          while (nextKey) {
            signal?.throwIfAborted();
            tried.add(nextKey);
            try {
              currentKey = nextKey;
              currentStream = await start(nextKey);
              opened = true;
              break;
            } catch (err) {
              const startFail = !isAbortLike(err, signal) ? classifyCredentialFailure(err) : undefined;
              if (startFail) {
                pool.recordFailure(scope, nextKey, startFail.kind, startFail.retryAfterMs === undefined ? {} : {retryAfterMs: startFail.retryAfterMs});
                nextKey = nextHealthyKey();
                if (nextKey) continue;
              }
              throw err;
            }
          }
          if (opened) continue;
        }

        if (!committed && buffered.length) {
          for (const b of buffered) yield b;
        }
        resolveFinal(finalOutcome);
        return;
      }
    } catch (error) {
      rejectFinal(error);
      throw error;
    }
  }

  const generator = drive();
  return {
    [Symbol.asyncIterator]() {
      return generator;
    },
    ...(hasResult ? {
      result: () => {
        if (!settledResult) {
          settledResult = (async () => {
            if (!startedIter) {
              while (!(await generator.next()).done) { /* drain through failover runner */ }
            }
            return finalPromise;
          })();
        }
        return settledResult;
      },
    } : {}),
  } as T;
}

/** Run a single-response provider call with account/provider-scoped multi-key selection and healthy-key rotation.
 * Single-key, keyless, and CLI calls bypass the pool so they never double-rotate or alter caller behavior. */
export async function runWithMultiKeyRotation<T extends {stopReason?: string; errorMessage?: string}>(
  params: {
    accountId?: number | string | undefined;
    provider: string;
    api?: string | undefined;
    rawApiKey?: string | undefined;
    signal?: AbortSignal | undefined;
    pool?: CredentialPool | undefined;
  },
  attempt: (apiKey: string | undefined) => Promise<T>,
): Promise<T> {
  const parsedKeys = requestKeys(params, params.rawApiKey);
  if (parsedKeys.length <= 1) {
    return attempt(parsedKeys[0] ?? params.rawApiKey);
  }

  const pool = params.pool ?? getSharedCredentialPool();
  const scope = credentialPoolKey(params.accountId, params.provider);
  const tried = new Set<string>();
  let chosenKey = pool.acquire(scope, parsedKeys)?.key ?? parsedKeys[0]!;

  for (;;) {
    params.signal?.throwIfAborted();
    tried.add(chosenKey);

    let reply: T | undefined;
    let thrown: unknown;
    try {
      reply = await attempt(chosenKey);
    } catch (error) {
      thrown = error;
    }

    if (params.signal?.aborted || (thrown !== undefined && isAbortLike(thrown, params.signal))) {
      if (thrown !== undefined) throw thrown;
      return reply!;
    }

    if (thrown === undefined && reply && reply.stopReason !== 'error') {
      if (reply.stopReason !== 'aborted') pool.recordSuccess(scope, chosenKey);
      return reply;
    }

    const classified = classifyCredentialFailure(thrown !== undefined ? thrown : reply);
    if (classified) {
      pool.recordFailure(scope, chosenKey, classified.kind, classified.retryAfterMs !== undefined ? {retryAfterMs: classified.retryAfterMs} : {});
      if (tried.size < parsedKeys.length && !params.signal?.aborted) {
        const nextPick = pool.acquire(scope, parsedKeys, Date.now(), tried);
        if (nextPick?.waitMs === 0) {
          chosenKey = nextPick.key;
          continue;
        }
      }
    }

    if (thrown !== undefined) throw thrown;
    return reply!;
  }
}

// ---------------------------------------------------------------------------
// Cache-aware fallback route selector
// ---------------------------------------------------------------------------

export interface FallbackDecision {
  action: 'wait' | 'switch';
  route: string;
  waitMs: number;
  reason: string;
}

export function createFallbackRouter({minSwitchResetMs = 30_000, defaultCooldownMs = 60_000} = {}) {
  const cooldownUntil = new Map<string, number>();

  return {
    recordCooldown(route: string, waitMs = defaultCooldownMs, now = Date.now()): void {
      const bounded = Math.min(MAX_RETRY_AFTER_MS, Math.max(0, waitMs));
      cooldownUntil.set(route, Math.max(cooldownUntil.get(route) ?? 0, now + bounded));
    },

    clearCooldown(route: string): void {
      cooldownUntil.delete(route);
    },

    /** Choose whether to wait on the primary route (preserving cache) or switch to a healthy fallback. */
    decide(
      primary: string,
      fallbacks: readonly string[],
      options: {retryAfterMs?: number; resetAt?: number; now?: number; minSwitchResetMs?: number} = {},
    ): FallbackDecision {
      const now = options.now ?? Date.now();
      const threshold = options.minSwitchResetMs ?? minSwitchResetMs;
      const primaryWait = options.retryAfterMs !== undefined
        ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, options.retryAfterMs))
        : options.resetAt !== undefined
          ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, options.resetAt - now))
          : Math.max(0, (cooldownUntil.get(primary) ?? 0) - now);

      if (primaryWait <= threshold) {
        return {
          action: 'wait',
          route: primary,
          waitMs: primaryWait,
          reason: `Primary resets in ${Math.ceil(primaryWait / 1000)}s (<= ${Math.ceil(threshold / 1000)}s); waiting preserves prompt cache.`,
        };
      }

      for (const candidate of fallbacks) {
        if (candidate === primary) continue;
        const until = cooldownUntil.get(candidate) ?? 0;
        if (until <= now) {
          return {
            action: 'switch',
            route: candidate,
            waitMs: 0,
            reason: `Primary cooling down for ${Math.ceil(primaryWait / 1000)}s; switching to healthy fallback ${candidate}.`,
          };
        }
      }

      return {
        action: 'wait',
        route: primary,
        waitMs: primaryWait,
        reason: 'All fallback routes are also in cooldown; waiting on primary.',
      };
    },
  };
}

export type FallbackRouter = ReturnType<typeof createFallbackRouter>;

export interface ModelFallbackSelection {
  provider: string;
  modelId: string;
}

export interface ModelFallbackConfig {
  enabled: boolean;
  minSwitchResetMs: number;
  chains: Record<string, ModelFallbackSelection[]>;
  defaultChain: ModelFallbackSelection[];
}

// Cooldown is only one reason a backup may be unusable. Resolve eligible routes
// lazily in the chosen order so one stale entry cannot mask later backups.
export async function pickFallbackModel(
  router: FallbackRouter,
  primary: string,
  candidates: readonly ModelFallbackSelection[],
  timing: {retryAfterMs?: number; minSwitchResetMs: number},
  resolve: (candidate: ModelFallbackSelection) => Promise<ResolvedModel | undefined>,
) {
  const seen = new Set([primary]);
  for (const candidate of candidates) {
    const route = candidate.provider + '/' + candidate.modelId;
    if (seen.has(route)) continue;
    seen.add(route);
    if (router.decide(primary, [route], timing).action !== 'switch') continue;
    let resolved;
    try {
      resolved = await resolve(candidate);
    } catch {
      continue;
    }
    if (resolved && resolved.model.api !== 'aux-provider-cli') return {...resolved, selection: candidate};
  }
  return undefined;
}

export const DEFAULT_MODEL_FALLBACK_CONFIG: ModelFallbackConfig = Object.freeze({
  enabled: false,
  minSwitchResetMs: 30_000,
  chains: {},
  defaultChain: [],
});

const sanitizeSelection = (item: unknown): ModelFallbackSelection | undefined => {
  if (!item || typeof item !== 'object') return undefined;
  const {provider, modelId} = item as {provider?: unknown; modelId?: unknown};
  if (typeof provider !== 'string' || !provider.trim() || typeof modelId !== 'string' || !modelId.trim()) return undefined;
  return {provider: provider.trim(), modelId: modelId.trim()};
};

export function normalizeModelFallbackConfig(raw: Partial<ModelFallbackConfig> | null | undefined): ModelFallbackConfig {
  const enabled = raw?.enabled === true;
  const minSwitchResetMs = typeof raw?.minSwitchResetMs === 'number' && Number.isFinite(raw.minSwitchResetMs)
    ? Math.max(0, Math.min(MAX_RETRY_AFTER_MS, Math.round(raw.minSwitchResetMs)))
    : DEFAULT_MODEL_FALLBACK_CONFIG.minSwitchResetMs;
  const defaultChain = Array.isArray(raw?.defaultChain)
    ? raw.defaultChain.map(sanitizeSelection).filter((x): x is ModelFallbackSelection => !!x).slice(0, 12)
    : [];
  const chains: Record<string, ModelFallbackSelection[]> = {};
  if (raw?.chains && typeof raw.chains === 'object' && !Array.isArray(raw.chains)) {
    for (const [k, list] of Object.entries(raw.chains)) {
      const cleanKey = k.trim();
      if (!cleanKey || !Array.isArray(list)) continue;
      const items = list.map(sanitizeSelection).filter((x): x is ModelFallbackSelection => !!x).slice(0, 12);
      if (items.length) chains[cleanKey] = items;
    }
  }
  return {enabled, minSwitchResetMs, chains, defaultChain};
}

/** Account-scoped fallback chain store (`<accountRoot>/model-fallbacks.json`). */
export function createModelFallbackStore(accountRoot: (accountId: number) => string, write: <R>(work: () => R) => R = work => work()) {
  const filePath = (accountId: number) => path.join(accountRoot(accountId), 'model-fallbacks.json');
  return {
    get(accountId: number): ModelFallbackConfig {
      const target = filePath(accountId);
      if (!existsSync(target)) return {...DEFAULT_MODEL_FALLBACK_CONFIG, chains: {}, defaultChain: []};
      try {
        return normalizeModelFallbackConfig(JSON.parse(readFileSync(target, 'utf8')) as Partial<ModelFallbackConfig>);
      } catch {
        return {...DEFAULT_MODEL_FALLBACK_CONFIG, chains: {}, defaultChain: []};
      }
    },
    set(accountId: number, patch: Partial<ModelFallbackConfig>): ModelFallbackConfig {
      const current = this.get(accountId);
      const next = normalizeModelFallbackConfig({
        ...current,
        ...patch,
        ...(patch.chains !== undefined ? {chains: patch.chains} : {}),
        ...(patch.defaultChain !== undefined ? {defaultChain: patch.defaultChain} : {}),
      });
      write(() => {
        const target = filePath(accountId);
        mkdirSync(path.dirname(target), {recursive: true});
        const tmp = `${target}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify({version: 1, ...next}, null, 2), {mode: 0o600});
        renameSync(tmp, target);
      });
      return next;
    },
  };
}

const sharedFallbackRouters = new Map<number, FallbackRouter>();
export function getSharedFallbackRouter(accountId: number): FallbackRouter {
  let router = sharedFallbackRouters.get(accountId);
  if (!router) {
    router = createFallbackRouter();
    sharedFallbackRouters.set(accountId, router);
  }
  return router;
}
export function resetSharedFallbackRouter(accountId?: number): void {
  if (accountId !== undefined) sharedFallbackRouters.delete(accountId);
  else sharedFallbackRouters.clear();
}

// ---------------------------------------------------------------------------
// Deterministic 400 parameter-rejection recovery ladder
// ---------------------------------------------------------------------------

export type UnsupportedParam =
  | 'reasoning'
  | 'temperature'
  | 'top_p'
  | 'max_tokens_compat'
  | 'prompt_cache_retention'
  | 'parallel_tool_calls';

const PARAM_PATTERNS: ReadonlyArray<{param: UnsupportedParam; pattern: RegExp}> = [
  {
    param: 'reasoning',
    pattern: /(?:unsupported|unknown|unrecognized|invalid|not supported|unexpected|extra)[^.\n]{0,80}\b(?:reasoning_effort|reasoning|thinking_budget|budget_tokens)\b|\b(?:reasoning_effort|reasoning|thinking_budget)\b[^.\n]{0,60}(?:not supported|unsupported|unknown|unrecognized|not allowed)/i,
  },
  {
    param: 'temperature',
    pattern: /(?:unsupported|unknown|unrecognized|invalid|not supported|does not support)[^.\n]{0,80}\btemperature\b|\btemperature\b[^.\n]{0,60}(?:not supported|unsupported|must be 1|cannot be set)/i,
  },
  {
    param: 'top_p',
    pattern: /(?:unsupported|unknown|unrecognized|invalid|not supported|does not support)[^.\n]{0,80}\btop_p\b|\btop_p\b[^.\n]{0,60}(?:not supported|unsupported|cannot be set)/i,
  },
  {
    param: 'max_tokens_compat',
    pattern: /use ['"`]?max_completion_tokens['"`]? instead|unsupported parameter[^.\n]{0,40}['"`]?max_tokens['"`]?|['"`]?max_tokens['"`]? is not supported with this model/i,
  },
  {
    param: 'prompt_cache_retention',
    pattern: /(?:unsupported|unknown|unrecognized|invalid|not supported|unexpected|extra)[^.\n]{0,80}\b(?:prompt_cache_retention|cache_retention|cache_control)\b|\b(?:prompt_cache_retention|cache_retention)\b[^.\n]{0,60}(?:not supported|unsupported|unknown)/i,
  },
  {
    param: 'parallel_tool_calls',
    pattern: /(?:unsupported|unknown|unrecognized|invalid|not supported|unexpected|extra)[^.\n]{0,80}\bparallel_tool_calls\b|\bparallel_tool_calls\b[^.\n]{0,60}(?:not supported|unsupported|unknown)/i,
  },
];

const rejectedByRoute = new Map<string, Set<UnsupportedParam>>();

/** Classify a 400 parameter-rejection error into deterministic parameter flags. */
export function detectRejectedParams(errorMessage: string | undefined): UnsupportedParam[] {
  if (!errorMessage) return [];
  const found: UnsupportedParam[] = [];
  for (const {param, pattern} of PARAM_PATTERNS) {
    if (pattern.test(errorMessage)) found.push(param);
  }
  return found;
}

export function recordRejectedParams(routeKey: string, params: readonly UnsupportedParam[]): boolean {
  if (params.length === 0) return false;
  let set = rejectedByRoute.get(routeKey);
  if (!set) {
    set = new Set<UnsupportedParam>();
    rejectedByRoute.set(routeKey, set);
  }
  let added = false;
  for (const param of params) {
    if (!set.has(param)) {
      set.add(param);
      added = true;
    }
  }
  return added;
}

export function getRejectedParams(routeKey: string): ReadonlySet<UnsupportedParam> {
  return rejectedByRoute.get(routeKey) ?? new Set<UnsupportedParam>();
}

export function clearRejectedParams(routeKey?: string): void {
  if (routeKey) rejectedByRoute.delete(routeKey);
  else rejectedByRoute.clear();
}

/** Apply learned parameter-rejection recoveries to an outgoing stream options object without mutating the input. */
export function applyParamRecovery<T extends Record<string, unknown>>(
  routeKey: string,
  options: T,
): {options: T; stripped: UnsupportedParam[]} {
  const rejected = rejectedByRoute.get(routeKey);
  if (!rejected || rejected.size === 0) return {options, stripped: []};
  const next: Record<string, unknown> = {...options};
  const stripped: UnsupportedParam[] = [];
  if (rejected.has('reasoning') && ('reasoning' in next || 'reasoningEffort' in next)) {
    delete next.reasoning;
    delete next.reasoningEffort;
    stripped.push('reasoning');
  }
  if (rejected.has('temperature') && 'temperature' in next) {
    delete next.temperature;
    stripped.push('temperature');
  }
  if (rejected.has('top_p') && ('topP' in next || 'top_p' in next)) {
    delete next.topP;
    delete next.top_p;
    stripped.push('top_p');
  }
  if (rejected.has('prompt_cache_retention') && ('cacheRetention' in next || 'promptCacheRetention' in next)) {
    delete next.cacheRetention;
    delete next.promptCacheRetention;
    stripped.push('prompt_cache_retention');
  }
  if (rejected.has('parallel_tool_calls') && ('parallelToolCalls' in next || 'parallel_tool_calls' in next)) {
    delete next.parallelToolCalls;
    delete next.parallel_tool_calls;
    stripped.push('parallel_tool_calls');
  }
  if (rejected.has('max_tokens_compat') && 'maxTokens' in next) {
    // Let provider default output size apply when max_tokens was explicitly rejected on this route.
    delete next.maxTokens;
    stripped.push('max_tokens_compat');
  }
  return {options: next as T, stripped};
}
