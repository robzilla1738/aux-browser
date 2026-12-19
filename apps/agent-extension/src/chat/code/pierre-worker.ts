// Shared @pierre/diffs worker pools (normal word-line + oversized plain fallback) and a single shared
// document scheme store so opening dozens of changed files never creates per-file MutationObservers.
import type {FileDiffMetadata, LineDiffTypes} from '@pierre/diffs';
import {WorkerPoolManager} from '@pierre/diffs/worker';
import {useEffect, useMemo, useSyncExternalStore} from 'react';

export type DiffPoolMode = 'word-line' | 'none';
export type PageScheme = 'light' | 'dark' | 'system';

/** Diffs larger than this (or with minified lines past this length) route to the fast plain-line pool. */
export const OVERSIZED_DIFF_LINES = 1_000;
export const OVERSIZED_LINE_CHARS = 1_000;

const POOL_SIZE = 2;
/** Tear down an unmounted @pierre/diffs worker pool after 120 s of inactivity so background chat tabs release worker RAM. */
export const IDLE_POOL_TTL_MS = 120_000;
const DIFF_THEMES = {light: 'github-light', dark: 'github-dark'} as const;

const pools = new Map<DiffPoolMode, WorkerPoolManager>();
const failedModes = new Set<DiffPoolMode>();
const poolRefs = new Map<DiffPoolMode, number>();
const poolIdleTimers = new Map<DiffPoolMode, ReturnType<typeof setTimeout>>();

function clearPoolIdleTimer(mode: DiffPoolMode): void {
  const timer = poolIdleTimers.get(mode);
  if (timer !== undefined) {
    clearTimeout(timer);
    poolIdleTimers.delete(mode);
  }
}

function retainPierreWorkerPool(mode: DiffPoolMode): () => void {
  clearPoolIdleTimer(mode);
  poolRefs.set(mode, (poolRefs.get(mode) ?? 0) + 1);
  return () => {
    const next = Math.max(0, (poolRefs.get(mode) ?? 1) - 1);
    if (next > 0) {
      poolRefs.set(mode, next);
      return;
    }
    poolRefs.delete(mode);
    if (!pools.has(mode)) return;
    clearPoolIdleTimer(mode);
    poolIdleTimers.set(mode, setTimeout(() => {
      poolIdleTimers.delete(mode);
      if ((poolRefs.get(mode) ?? 0) > 0) return;
      const idle = pools.get(mode);
      if (!idle) return;
      pools.delete(mode);
      try { idle.terminate(); } catch {}
    }, IDLE_POOL_TTL_MS));
  };
}

/** Chooses word-line diffing for normal files and plain line diffing for oversized or minified diffs. */
export function selectDiffPoolMode(diff: Pick<FileDiffMetadata, 'hunks' | 'deletionLines' | 'additionLines'>): DiffPoolMode {
  let totalLines = 0;
  for (const hunk of diff.hunks) {
    totalLines += Math.max(hunk.unifiedLineCount ?? 0, hunk.splitLineCount ?? 0, hunk.deletionCount + hunk.additionCount);
    if (totalLines > OVERSIZED_DIFF_LINES) return 'none';
  }
  for (const line of diff.deletionLines) if (line.length > OVERSIZED_LINE_CHARS) return 'none';
  for (const line of diff.additionLines) if (line.length > OVERSIZED_LINE_CHARS) return 'none';
  return 'word-line';
}

function createDiffWorker(): Worker {
  return new Worker(new URL('./pierre-worker-entry.ts', import.meta.url), {type: 'module'});
}

/** Lazy dual 2-worker pools for @pierre/diffs. Returns undefined in test/SSR runtimes without Web Workers. */
export function getPierreWorkerPool(mode: DiffPoolMode): WorkerPoolManager | undefined {
  if (typeof Worker !== 'function' || failedModes.has(mode)) return undefined;
  clearPoolIdleTimer(mode);
  const existing = pools.get(mode);
  if (existing) return existing.isWorkingPool() ? existing : undefined;
  const lineDiffType: LineDiffTypes = mode === 'word-line' ? 'word-line' : 'none';
  const pool = new WorkerPoolManager(
    {
      workerFactory: createDiffWorker,
      poolSize: POOL_SIZE,
      totalASTLRUCacheSize: mode === 'word-line' ? 120 : 60,
      onWorkerError(event) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        if (!pool.isWorkingPool()) {
          failedModes.add(mode);
          pools.delete(mode);
        }
      },
    },
    {
      theme: DIFF_THEMES,
      lineDiffType,
      maxLineDiffLength: mode === 'word-line' ? OVERSIZED_LINE_CHARS : 0,
      tokenizeMaxLineLength: mode === 'word-line' ? OVERSIZED_LINE_CHARS : 500,
      preferredHighlighter: 'shiki-js',
    },
  );
  pools.set(mode, pool);
  return pool;
}

/** Retains a @pierre/diffs worker pool while a diff view is mounted and schedules idle teardown after unmount. */
export function usePierreWorkerPool(mode: DiffPoolMode): WorkerPoolManager | undefined {
  const pool = useMemo(() => getPierreWorkerPool(mode), [mode]);
  useEffect(() => {
    if (!pool) return;
    return retainPierreWorkerPool(mode);
  }, [pool, mode]);
  return pool;
}

/** Tears down all active @pierre/diffs worker pools (used in tests and cleanup). */
export function terminatePierreWorkerPools(): void {
  for (const timer of poolIdleTimers.values()) clearTimeout(timer);
  poolIdleTimers.clear();
  poolRefs.clear();
  for (const pool of pools.values()) pool.terminate();
  pools.clear();
  failedModes.clear();
}

// ---- Single shared page color-scheme store (replaces per-file MutationObservers)

const schemeListeners = new Set<() => void>();
let schemeObserver: MutationObserver | undefined;
let cachedScheme: PageScheme = 'system';

export function readPageScheme(): PageScheme {
  if (typeof document === 'undefined') return 'system';
  const root = document.documentElement;
  if (root.dataset.auxScheme === 'dark' || root.classList.contains('dark')) return 'dark';
  if (root.dataset.auxScheme === 'light' || root.classList.contains('light')) return 'light';
  return 'system';
}

function notifyScheme() {
  const next = readPageScheme();
  if (next === cachedScheme) return;
  cachedScheme = next;
  for (const listener of schemeListeners) listener();
}

function subscribeScheme(listener: () => void): () => void {
  if (schemeListeners.size === 0) {
    cachedScheme = readPageScheme();
    if (typeof document !== 'undefined' && typeof MutationObserver === 'function') {
      schemeObserver = new MutationObserver(notifyScheme);
      schemeObserver.observe(document.documentElement, {attributes: true, attributeFilter: ['data-aux-scheme', 'class']});
    }
  }
  schemeListeners.add(listener);
  return () => {
    schemeListeners.delete(listener);
    if (schemeListeners.size === 0 && schemeObserver) {
      schemeObserver.disconnect();
      schemeObserver = undefined;
    }
  };
}

/** Current page light/dark scheme backed by a single ref-counted document MutationObserver. */
export function usePageScheme(): PageScheme {
  return useSyncExternalStore(subscribeScheme, () => (schemeListeners.size ? cachedScheme : readPageScheme()), () => 'system');
}
