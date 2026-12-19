// Prompt-cache lifecycle intelligence:
// 1. Deterministic zero-LLM pruning on cold cache (>TTL) or route change (dedup + fail-safe disk archive + >=16k reclaim floor).
// 2. Passive empirical route cache behavior learning (caching / no-cache / write-on-hit + real TTL across >=2 sessions).
// 3. Normalized blake2b/sha256 piece hashing & exact `diverged_at` telemetry on unexpected cache misses.
// 4. Economics-gated Prompt Cache Warmer (tool waits >5m & capped human pauses, self-disabling on 2 real misses, skipped for routines/subagents).
// 5. Pre-expiry idle compaction hint (>=200k tokens within 2m of cache expiry).
import {createHash} from 'node:crypto';
import {mkdir, open, rename, rm, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import type {AgentMessage} from '@earendil-works/pi-agent-core';
import type {Model} from '@earendil-works/pi-ai';

export const COLD_PRUNE_MIN_RECLAIM_TOKENS = 16_000;
export const PRE_EXPIRY_HINT_MIN_TOKENS = 200_000;
export const PRE_EXPIRY_HINT_LEAD_MS = 2 * 60_000;
export const WARMER_MAX_REAL_MISSES = 2;
export const WARMER_DEFAULT_HUMAN_PAUSE_CAP = 3;
export const WARMER_LONG_TOOL_MIN_MS = 5 * 60_000;

const SKIPPED_WARM_TRIGGERS = new Set(['routine', 'standalone-routine', 'subagent', 'agent']);

// ---------------------------------------------------------------------------
// 1. Deterministic cold-cache / route-change zero-LLM pruning
// ---------------------------------------------------------------------------

export interface ColdPruneOptions {
  /** Directory where full tool outputs are archived before replacing with 1-line stubs. Required for Pass B archival. */
  archiveDir?: string | undefined;
  /** Minimum total tokens reclaimed before mutating history (default 16,000). */
  minReclaimTokens?: number;
  /** Index where the active turn starts; nothing at or after this index is modified. */
  activeTurnFrom?: number;
  /** Number of recent user turns to keep completely untouched (default 1). */
  keepTailTurns?: number;
}

export interface ColdPruneResult {
  messages: AgentMessage[];
  changed: boolean;
  dedupedCount: number;
  archivedCount: number;
  reclaimedTokens: number;
  archivedPaths: string[];
}

function toolResultText(message: AgentMessage): string | undefined {
  const row = message as {role?: string; content?: unknown};
  if (row.role !== 'toolResult') return undefined;
  if (typeof row.content === 'string') return row.content;
  if (!Array.isArray(row.content)) return undefined;
  const parts = row.content as Array<{type?: string; text?: string}>;
  if (parts.some(p => p.type !== 'text')) return undefined;
  return parts.map(p => p.text ?? '').join('\n');
}

function alreadyPrunedStub(text: string): boolean {
  return /\|\s*archive:\s*\/|Identical output to later call \(/.test(text);
}

function firstLineSummary(text: string): string {
  const line = text.split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? 'output';
  return line.length > 100 ? `${line.slice(0, 97)}...` : line;
}

function sanitizeFileId(id: string): string {
  const clean = id.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 96);
  return clean || 'tool-output';
}

/** Archives `content` under its tool call and content hash, verified readable, off the event loop (a chat of hundreds of
 * large outputs archives them all on a route change). An archive already there with the same bytes is the same content,
 * named by its hash, and is kept as it is. */
async function writeVerifiedArchive(archiveDir: string, toolCallId: string, content: string): Promise<string | undefined> {
  const hash = createHash('sha256').update(content).digest('hex').slice(0, 12);
  const filePath = path.join(archiveDir, `${sanitizeFileId(toolCallId)}-${hash}.txt`);
  const tmpPath = `${filePath}.${process.pid}.${hash}.tmp`;
  const bytes = Buffer.from(content, 'utf8');
  try {
    if ((await stat(filePath).catch(() => undefined))?.size !== bytes.byteLength) {
      await writeFile(tmpPath, bytes, {mode: 0o600});
      if ((await stat(tmpPath)).size !== bytes.byteLength) {
        await rm(tmpPath, {force: true}).catch(() => {});
        return undefined;
      }
      await rename(tmpPath, filePath);
    }
    // Fail-safe verification: confirm readable archive matches exact byte length and its opening bytes before dropping in-memory text.
    const file = await open(filePath, 'r');
    try {
      const head = Buffer.alloc(Math.min(256, bytes.byteLength));
      const {bytesRead} = await file.read(head, 0, head.length, 0);
      return (await file.stat()).size === bytes.byteLength && bytesRead === head.length && head.equals(bytes.subarray(0, head.length)) ? filePath : undefined;
    } finally {
      await file.close();
    }
  } catch {
    await rm(tmpPath, {force: true}).catch(() => {});
    return undefined;
  }
}

/** Identify index of the oldest message that MUST remain untouched (active turn + tail turns + parallel tool groups). */
function protectedBoundary(messages: readonly AgentMessage[], activeTurnFrom: number | undefined, keepTailTurns: number): number {
  let boundary = activeTurnFrom !== undefined ? Math.min(messages.length, Math.max(0, activeTurnFrom)) : messages.length;
  let userTurnsSeen = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const r = (messages[i] as {role?: string}).role;
    if (r === 'user') {
      userTurnsSeen += 1;
      if (userTurnsSeen >= Math.max(1, keepTailTurns)) {
        boundary = Math.min(boundary, i);
        break;
      }
    }
  }
  // Never split a parallel tool-call group: if boundary lands inside toolResults, back up to the assistant call.
  while (boundary > 0 && (messages[boundary] as {role?: string})?.role === 'toolResult') {
    boundary -= 1;
  }
  if (boundary > 0 && (messages[boundary] as {role?: string})?.role === 'assistant') {
    const prev = messages[boundary - 1] as {role?: string} | undefined;
    if (prev?.role === 'toolResult') {
      while (boundary > 0 && (messages[boundary - 1] as {role?: string})?.role === 'toolResult') boundary -= 1;
    }
  }
  return Math.max(0, boundary);
}

/** Deterministic zero-LLM tool-result pruning for cold-cache (>TTL) or route-change turns.
 * Never mutates when reclaimed tokens are below `minReclaimTokens` (16k default) or when disk archival fails. */
export async function pruneToolResultsOnColdCache(
  messages: readonly AgentMessage[],
  options: ColdPruneOptions = {},
): Promise<ColdPruneResult> {
  const minReclaimTokens = options.minReclaimTokens ?? COLD_PRUNE_MIN_RECLAIM_TOKENS;
  const keepTailTurns = options.keepTailTurns ?? 1;
  const boundary = protectedBoundary(messages, options.activeTurnFrom, keepTailTurns);
  if (boundary <= 1) {
    return {messages: [...messages], changed: false, dedupedCount: 0, archivedCount: 0, reclaimedTokens: 0, archivedPaths: []};
  }

  // Track the newest occurrence of each substantial toolResult text across the ENTIRE conversation
  // so older byte-identical duplicates can point losslessly to the newer full copy.
  const newestByHash = new Map<string, {index: number; toolCallId: string}>();
  for (let i = 0; i < messages.length; i++) {
    const text = toolResultText(messages[i]!);
    if (!text || text.length < 256 || alreadyPrunedStub(text)) continue;
    const hash = createHash('sha256').update(text).digest('hex');
    const toolCallId = String((messages[i] as {toolCallId?: string}).toolCallId ?? `msg-${i}`);
    newestByHash.set(hash, {index: i, toolCallId});
  }

  interface Candidate {
    index: number;
    kind: 'dedup' | 'archive';
    toolName: string;
    toolCallId: string;
    text: string;
    replacementText?: string;
    savingsTokens: number;
  }

  const candidates: Candidate[] = [];
  for (let i = 0; i < boundary; i++) {
    const msg = messages[i]!;
    const text = toolResultText(msg);
    if (!text || text.length < 256 || alreadyPrunedStub(text)) continue;
    const toolName = String((msg as {toolName?: string}).toolName ?? 'tool');
    const toolCallId = String((msg as {toolCallId?: string}).toolCallId ?? `call-${i}`);
    const hash = createHash('sha256').update(text).digest('hex');
    const newest = newestByHash.get(hash);

    if (newest && newest.index > i) {
      const stub = `[${toolName}] Identical output to later call (${newest.toolCallId}); deduplicated to save context.`;
      const savings = Math.max(0, Math.floor((text.length - stub.length) / 4));
      if (savings > 0) {
        candidates.push({index: i, kind: 'dedup', toolName, toolCallId, text, replacementText: stub, savingsTokens: savings});
        continue;
      }
    }

    // `protectedBoundary` already keeps the active turn and recent tail turns (and any boundary parallel group) intact;
    // older non-tail parallel tool batches before `boundary` are eligible for fail-safe archival too.
    if (options.archiveDir && text.length >= 1024) {
      const approxStubLen = toolName.length + 140 + options.archiveDir.length;
      const savings = Math.max(0, Math.floor((text.length - approxStubLen) / 4));
      if (savings > 64) {
        candidates.push({index: i, kind: 'archive', toolName, toolCallId, text, savingsTokens: savings});
      }
    }
  }

  const potentialTokens = candidates.reduce((sum, c) => sum + c.savingsTokens, 0);
  if (potentialTokens < minReclaimTokens) {
    return {messages: [...messages], changed: false, dedupedCount: 0, archivedCount: 0, reclaimedTokens: 0, archivedPaths: []};
  }

  const next = [...messages];
  let dedupedCount = 0;
  let archivedCount = 0;
  let reclaimedTokens = 0;
  const archivedPaths: string[] = [];

  if (options.archiveDir) await mkdir(options.archiveDir, {recursive: true}).catch(() => {});
  // All archives are written at once; each candidate then reads its own outcome, in order.
  const archives = await Promise.all(candidates.map(candidate => candidate.kind === 'archive' && options.archiveDir ? writeVerifiedArchive(options.archiveDir, candidate.toolCallId, candidate.text) : undefined));
  for (const [at, candidate] of candidates.entries()) {
    const orig = next[candidate.index]!;
    if (candidate.kind === 'dedup' && candidate.replacementText) {
      next[candidate.index] = {
        ...orig,
        content: [{type: 'text', text: candidate.replacementText}],
      } as AgentMessage;
      dedupedCount += 1;
      reclaimedTokens += candidate.savingsTokens;
      continue;
    }
    if (candidate.kind === 'archive' && options.archiveDir) {
      const archived = archives[at];
      if (!archived) continue; // Fail-safe: keep original output intact if archive write/verify fails.
      const lines = candidate.text.split(/\r?\n/).length;
      const bytes = Buffer.byteLength(candidate.text, 'utf8');
      const stub = `[${candidate.toolName}] ${firstLineSummary(candidate.text)} (${lines} lines, ${bytes} B) | archive: ${archived}`;
      next[candidate.index] = {
        ...orig,
        content: [{type: 'text', text: stub}],
        details: {...(orig as {details?: Record<string, unknown>}).details, archivedPath: archived},
      } as AgentMessage;
      archivedCount += 1;
      archivedPaths.push(archived);
      reclaimedTokens += Math.max(0, Math.floor((candidate.text.length - stub.length) / 4));
    }
  }

  // Enforce the reclaim floor against ACTUALLY reclaimed tokens (e.g. if archiveDir was unwritable).
  if (reclaimedTokens < minReclaimTokens) {
    await Promise.all(archivedPaths.map(file => rm(file, {force: true}).catch(() => {})));
    return {messages: [...messages], changed: false, dedupedCount: 0, archivedCount: 0, reclaimedTokens: 0, archivedPaths: []};
  }
  const changed = dedupedCount > 0 || archivedCount > 0;
  return {messages: changed ? next : [...messages], changed, dedupedCount, archivedCount, reclaimedTokens, archivedPaths};
}

// ---------------------------------------------------------------------------
// 2. Passive empirical route cache behavior & TTL learner
// ---------------------------------------------------------------------------

export type RouteCacheBehavior = 'unknown' | 'caching' | 'no-cache' | 'write-on-hit';

export interface RouteCacheStats {
  routeKey: string;
  behavior: RouteCacheBehavior;
  sessionsObserved: number;
  totalCalls: number;
  hits: number;
  writes: number;
  writeOnHits: number;
  maxHitGapMs: number;
  minMissGapMs: number | null;
  learnedTtlMs: number | null;
}

interface InternalRouteState {
  sessions: Set<string>;
  totalCalls: number;
  hits: number;
  writes: number;
  writeOnHits: number;
  maxHitGapMs: number;
  minMissGapMs: number | null;
}

export function createRouteCacheTracker() {
  const routes = new Map<string, InternalRouteState>();

  const getOrCreate = (routeKey: string): InternalRouteState => {
    let state = routes.get(routeKey);
    if (!state) {
      state = {sessions: new Set(), totalCalls: 0, hits: 0, writes: 0, writeOnHits: 0, maxHitGapMs: 0, minMissGapMs: null};
      routes.set(routeKey, state);
    }
    return state;
  };

  const classify = (state: InternalRouteState): RouteCacheBehavior => {
    if (state.writeOnHits >= 2) return 'write-on-hit';
    if (state.hits >= 1) return 'caching';
    if (state.sessions.size >= 2 && state.totalCalls >= 4 && state.hits === 0 && state.writes === 0) return 'no-cache';
    return 'unknown';
  };

  const learnedTtl = (state: InternalRouteState): number | null => {
    // Require evidence across >= 2 sessions before publishing an empirically learned TTL.
    if (state.sessions.size < 2 || state.maxHitGapMs <= 0) return null;
    if (state.minMissGapMs !== null && state.minMissGapMs > state.maxHitGapMs) {
      return Math.max(60_000, Math.min(24 * 3_600_000, Math.round((state.maxHitGapMs + state.minMissGapMs) / 2)));
    }
    if (state.maxHitGapMs >= 60_000) {
      return Math.min(24 * 3_600_000, state.maxHitGapMs);
    }
    return null;
  };

  return {
    observe(sample: {
      routeKey: string;
      sessionId: string;
      cacheRead: number;
      cacheWrite: number;
      gapMs?: number | undefined;
      hadPriorPrefix?: boolean;
      prefixDiverged?: boolean;
    }): RouteCacheStats {
      const state = getOrCreate(sample.routeKey);
      state.sessions.add(sample.sessionId);
      state.totalCalls += 1;
      if (sample.cacheRead > 0) state.hits += 1;
      if (sample.cacheWrite > 0) state.writes += 1;
      if (sample.cacheRead > 0 && sample.cacheWrite > 0) state.writeOnHits += 1;

      if (sample.hadPriorPrefix && !sample.prefixDiverged && typeof sample.gapMs === 'number' && sample.gapMs > 0) {
        if (sample.cacheRead > 0) {
          state.maxHitGapMs = Math.max(state.maxHitGapMs, sample.gapMs);
        } else {
          state.minMissGapMs = state.minMissGapMs === null ? sample.gapMs : Math.min(state.minMissGapMs, sample.gapMs);
        }
      }
      return this.stats(sample.routeKey)!;
    },

    behavior(routeKey: string): RouteCacheBehavior {
      const state = routes.get(routeKey);
      return state ? classify(state) : 'unknown';
    },

    effectiveTtlMs(routeKey: string, defaultTtlMs: number): number {
      const state = routes.get(routeKey);
      if (!state) return defaultTtlMs;
      const learned = learnedTtl(state);
      return learned !== null ? learned : defaultTtlMs;
    },

    stats(routeKey: string): RouteCacheStats | undefined {
      const state = routes.get(routeKey);
      if (!state) return undefined;
      return {
        routeKey,
        behavior: classify(state),
        sessionsObserved: state.sessions.size,
        totalCalls: state.totalCalls,
        hits: state.hits,
        writes: state.writes,
        writeOnHits: state.writeOnHits,
        maxHitGapMs: state.maxHitGapMs,
        minMissGapMs: state.minMissGapMs,
        learnedTtlMs: learnedTtl(state),
      };
    },

    clear(routeKey?: string): void {
      if (routeKey) routes.delete(routeKey);
      else routes.clear();
    },
  };
}

export const routeCacheTracker = createRouteCacheTracker();

// ---------------------------------------------------------------------------
// 3. Normalized piece hashing & exact prefix-divergence telemetry
// ---------------------------------------------------------------------------

export interface RequestPieceHash {
  name: string;
  hash: string;
}

export interface PrefixDivergence {
  diverged: boolean;
  /** Exact piece name where the new request first differed from the previous cached prefix. */
  divergedAt: string | null;
  index: number;
  prevHash?: string;
  nextHash?: string;
}

function fastHash(text: string): string {
  try {
    return createHash('blake2b512').update(text).digest('hex').slice(0, 32);
  } catch {
    return createHash('sha256').update(text).digest('hex').slice(0, 32);
  }
}

function normalizeForHash(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(normalizeForHash);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    // Exclude non-wire timestamp/ephemeral metadata fields that don't affect provider prompt prefix bytes.
    if (key === 'timestamp' || key === 'completedAt' || key === 'usage') continue;
    const item = (value as Record<string, unknown>)[key];
    if (item !== undefined) out[key] = normalizeForHash(item);
  }
  return out;
}

/** Hash the normalized prefix pieces of an outgoing provider request (`model`, `tools`, `system`, `msg[0..n]`). */
export function hashRequestPieces(input: {
  model: {api?: string; provider?: string; id?: string};
  tools?: readonly unknown[];
  system?: string;
  messages: readonly unknown[];
}, memo?: WeakMap<object, string>): RequestPieceHash[] {
  const hashObject = (value: unknown): string => {
    if (memo && value && typeof value === 'object') {
      const cached = memo.get(value);
      if (cached !== undefined) return cached;
      const computed = fastHash(JSON.stringify(normalizeForHash(value)));
      memo.set(value, computed);
      return computed;
    }
    return fastHash(JSON.stringify(normalizeForHash(value)));
  };
  const tools = input.tools ?? [];
  const pieces: RequestPieceHash[] = [
    {name: 'model', hash: fastHash(JSON.stringify({api: input.model.api ?? '', provider: input.model.provider ?? '', id: input.model.id ?? ''}))},
    {name: 'tools', hash: hashObject(tools)},
    {name: 'system', hash: fastHash(input.system ?? '')},
  ];
  for (let i = 0; i < input.messages.length; i++) {
    const msg = input.messages[i] as {role?: string} | undefined;
    pieces.push({
      name: `msg[${i}]:${msg?.role ?? 'unknown'}`,
      hash: hashObject(msg),
    });
  }
  return pieces;
}

/** Compare a previous request's piece hashes against the current request to pinpoint the exact `diverged_at` piece. */
export function detectPrefixDivergence(
  previous: readonly RequestPieceHash[] | undefined,
  current: readonly RequestPieceHash[],
): PrefixDivergence {
  if (!previous || previous.length === 0) {
    return {diverged: false, divergedAt: null, index: -1};
  }
  const sharedLen = Math.min(previous.length, current.length);
  for (let i = 0; i < sharedLen; i++) {
    if (previous[i]!.hash !== current[i]!.hash) {
      return {
        diverged: true,
        divergedAt: current[i]!.name,
        index: i,
        prevHash: previous[i]!.hash,
        nextHash: current[i]!.hash,
      };
    }
  }
  if (current.length < previous.length) {
    return {
      diverged: true,
      divergedAt: `truncated_at:${previous[current.length]!.name}`,
      index: current.length,
      prevHash: previous[current.length]!.hash,
    };
  }
  return {diverged: false, divergedAt: null, index: -1};
}

// ---------------------------------------------------------------------------
// 4. Economics-gated Prompt Cache Warmer
// ---------------------------------------------------------------------------

export interface WarmEconomics {
  worthWarming: boolean;
  warmCostUsd: number;
  missCostUsd: number;
  spentUsd: number;
  reason: string;
}

/** Compute whether a 1-token keep-alive warm ping is strictly cheaper than paying a cold cache miss.
 * Gate: `spentUsd + warmCostUsd <= missCostUsd`. */
export function evaluateWarmEconomics(input: {
  cachedTokens: number;
  model: Pick<Model<any>, 'cost'>;
  spentUsd: number;
  warmOutputTokens?: number;
}): WarmEconomics {
  const {cachedTokens, model, spentUsd, warmOutputTokens = 1} = input;
  if (cachedTokens < 4096) {
    return {worthWarming: false, warmCostUsd: 0, missCostUsd: 0, spentUsd, reason: 'prefix_too_small'};
  }
  const inputPerM = model.cost?.input ?? 0;
  const outputPerM = model.cost?.output ?? 0;
  const cacheReadPerM = model.cost?.cacheRead ?? (inputPerM > 0 ? inputPerM * 0.1 : 0);
  const cacheWritePerM = model.cost?.cacheWrite ?? (inputPerM > 0 ? inputPerM * 1.25 : 0);
  if (cacheWritePerM <= 0 || cacheReadPerM <= 0) {
    return {worthWarming: false, warmCostUsd: 0, missCostUsd: 0, spentUsd, reason: 'no_cache_pricing'};
  }
  const warmCostUsd = (cachedTokens * cacheReadPerM + warmOutputTokens * outputPerM) / 1_000_000;
  const missCostUsd = (cachedTokens * cacheWritePerM) / 1_000_000;
  const worthWarming = (spentUsd + warmCostUsd) <= missCostUsd;
  return {
    worthWarming,
    warmCostUsd,
    missCostUsd,
    spentUsd,
    reason: worthWarming ? 'economical' : 'budget_exceeded',
  };
}

export interface PromptCacheWarmerOptions {
  sessionId: string;
  triggerType?: string | undefined;
  model: Model<any>;
  routeKey: string;
  ttlMs: () => number;
  routeBehavior: () => RouteCacheBehavior;
  /** Sends a minimal max_tokens=1 warm request on the current cached prefix and returns cacheRead tokens. */
  sendWarmPing: (signal: AbortSignal) => Promise<{cacheRead: number; cacheWrite?: number} | undefined>;
  /** Invoked when a warm ping hits the provider's prompt cache so the session updates `#lastReplyAt`. */
  onWarmHit?: (at: number, result: {cacheRead: number; cacheWrite?: number}) => void;
  maxHumanPauseWarms?: number;
  now?: () => number;
  onLog?: (message: string, details: Record<string, unknown>) => void;
}

export class PromptCacheWarmer {
  readonly #options: PromptCacheWarmerOptions;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #armedMode: 'tool_wait' | 'human_pause' | undefined;
  #controller: AbortController | undefined;
  #spentUsd = 0;
  #realMisses = 0;
  #humanPauseWarms = 0;
  #disabled = false;
  #cachedTokens = 0;
  #lastReplyAt = 0;

  constructor(options: PromptCacheWarmerOptions) {
    this.#options = options;
  }

  /** True while a warm ping timer is scheduled or a ping request is currently in flight. */
  get isArmed(): boolean {
    return this.#timer !== undefined || this.#controller !== undefined;
  }

  get disabled(): boolean {
    return this.#disabled || this.isSkippedTrigger();
  }

  get spentUsd(): number {
    return this.#spentUsd;
  }

  get realMisses(): number {
    return this.#realMisses;
  }

  get eligible(): boolean {
    if (this.disabled) return false;
    if (this.#options.model.api === 'aux-provider-cli') return false;
    if (this.#options.routeBehavior() === 'no-cache') return false;
    return evaluateWarmEconomics({
      cachedTokens: this.#cachedTokens,
      model: this.#options.model,
      spentUsd: this.#spentUsd,
    }).worthWarming;
  }

  isSkippedTrigger(): boolean {
    return !!this.#options.triggerType && SKIPPED_WARM_TRIGGERS.has(this.#options.triggerType);
  }

  /** Record a real turn's cache footprint so the warmer knows prefix size and resets per-pause counters. */
  recordTurn(cachedTokens: number, now = (this.#options.now ?? Date.now)()): void {
    this.cancel();
    this.#cachedTokens = cachedTokens;
    this.#lastReplyAt = now;
    this.#spentUsd = 0;
    this.#humanPauseWarms = 0;
  }

  /** Arm warming during a long-running tool execution (>5m waits) or capped human pause.
   * Schedules relative to `lastReplyAt + ttlMs * 0.85` and never resets an already-armed timer for the same mode. */
  arm(mode: 'tool_wait' | 'human_pause'): boolean {
    if (this.disabled || this.#options.model.api === 'aux-provider-cli') return false;
    if (this.#options.routeBehavior() === 'no-cache') return false;
    if (this.#timer !== undefined && this.#armedMode === mode) return true;
    this.cancel();
    const cap = this.#options.maxHumanPauseWarms ?? WARMER_DEFAULT_HUMAN_PAUSE_CAP;
    if (mode === 'human_pause' && this.#humanPauseWarms >= cap) return false;

    const econ = evaluateWarmEconomics({
      cachedTokens: this.#cachedTokens,
      model: this.#options.model,
      spentUsd: this.#spentUsd,
    });
    if (!econ.worthWarming) return false;

    const ttlMs = this.#options.ttlMs();
    if (ttlMs < 60_000) return false;
    // Schedule at 85% of TTL from the last cache touch (leaving 15% safety margin before expiry).
    const now = (this.#options.now ?? Date.now)();
    const leadMs = Math.floor(ttlMs * 0.85);
    const delayMs = this.#lastReplyAt > 0
      ? Math.max(1_000, this.#lastReplyAt + leadMs - now)
      : Math.max(1_000, leadMs);
    this.#armedMode = mode;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#armedMode = undefined;
      void this.#fire(mode, econ.warmCostUsd);
    }, delayMs);
    this.#timer.unref?.();
    return true;
  }

  #recordMiss(mode: 'tool_wait' | 'human_pause', reason: string): void {
    this.#realMisses += 1;
    this.#options.onLog?.('[PromptCacheWarmer] Warm ping missed cache', {
      sessionId: this.#options.sessionId,
      mode,
      reason,
      realMisses: this.#realMisses,
    });
    if (this.#realMisses >= WARMER_MAX_REAL_MISSES) {
      this.#disabled = true;
    }
  }

  async #fire(mode: 'tool_wait' | 'human_pause', warmCostUsd: number): Promise<void> {
    if (this.disabled) return;
    const controller = new AbortController();
    this.#controller = controller;
    try {
      const result = await this.#options.sendWarmPing(controller.signal);
      if (controller.signal.aborted) return;
      if (!result) {
        this.#recordMiss(mode, 'empty_or_rejected');
        return;
      }
      this.#spentUsd += warmCostUsd;
      if (mode === 'human_pause') this.#humanPauseWarms += 1;
      if (result.cacheRead > 0) {
        const hitAt = (this.#options.now ?? Date.now)();
        this.#lastReplyAt = hitAt;
        this.#options.onWarmHit?.(hitAt, result);
        this.#options.onLog?.('[PromptCacheWarmer] Cache kept warm', {
          sessionId: this.#options.sessionId,
          mode,
          cacheRead: result.cacheRead,
          spentUsd: this.#spentUsd,
        });
        // Re-arm for another cycle if still economical and under pause cap.
        this.arm(mode);
      } else {
        this.#recordMiss(mode, 'cache_read_zero');
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        this.#recordMiss(mode, error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (this.#controller === controller) this.#controller = undefined;
    }
  }

  cancel(): void {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.#armedMode = undefined;
    this.#controller?.abort();
    this.#controller = undefined;
  }
}

// ---------------------------------------------------------------------------
// 5. Pre-expiry idle compaction hint
// ---------------------------------------------------------------------------

export interface PreExpiryCompactionHint {
  type: 'pre_expiry_compaction_hint';
  sessionId: string;
  usedTokens: number;
  contextWindow: number;
  expiresAt: number;
  remainingMs: number;
}

/** Check whether an idle session with >=200k tokens is within 2 minutes of cache expiry. */
export function buildPreExpiryCompactionHint(input: {
  sessionId: string;
  usedTokens: number;
  contextWindow: number;
  lastReplyAt: number;
  ttlMs: number;
  now?: number;
  minTokens?: number;
  leadMs?: number;
}): PreExpiryCompactionHint | undefined {
  const now = input.now ?? Date.now();
  const minTokens = input.minTokens ?? PRE_EXPIRY_HINT_MIN_TOKENS;
  const leadMs = input.leadMs ?? PRE_EXPIRY_HINT_LEAD_MS;
  if (input.usedTokens < minTokens || input.lastReplyAt <= 0 || input.ttlMs <= 0) return undefined;
  const expiresAt = input.lastReplyAt + input.ttlMs;
  const remainingMs = expiresAt - now;
  if (remainingMs <= 0 || remainingMs > leadMs) return undefined;
  return {
    type: 'pre_expiry_compaction_hint',
    sessionId: input.sessionId,
    usedTokens: input.usedTokens,
    contextWindow: input.contextWindow,
    expiresAt,
    remainingMs,
  };
}
