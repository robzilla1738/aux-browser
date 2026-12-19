import {existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, watch, writeFileSync} from 'node:fs';
import path from 'node:path';
import type {WriteBoundary} from '../boundary.ts';
import {
  isPositiveEventId, maxEventId, nativeWatchFs, parseWatchCursor, relativePosixPath,
  type FsWatcherHandle, type WatchCursor, type WatchFs,
} from '../open-apps.ts';
import type {Launcher} from '../tools/shell.ts';
import {createHelperProcess, launchFromFiles, type HelperFiles, type HelperProcess, type StartHelper} from './helper-process.ts';
import type {NativeMemoryHost} from './native-process.ts';

/** Search is not possible now (no helper, a failed one, or an index still being prepared). Its message is shown as it is. */
export class MemorySearchUnavailableError extends Error {
  override name = 'MemorySearchUnavailableError';
}

export type IndexPhase = 'idle' | 'preparing' | 'indexing' | 'ready' | 'error';
export interface IndexStatus {
  engine: 'local';
  phase: IndexPhase;
  indexedChunks: number | null;
  processedFiles: number | null;
  totalFiles: number | null;
  error: string | null;
  updatedAt?: string;
}

export interface MemoryHit {
  /** The page's absolute path. */
  path: string;
  title: string;
  headings: string[];
  excerpt: string;
  /** The chunk's first line, 1-based. */
  line: number;
  score: number;
  chunkId: string;
  /** The chunk's cosine to the query, when the helper gave it. */
  similarity?: number;
}

export interface SearchOptions {
  queries: string[];
  maxResults?: number;
  /** Day pages (`episodic/YYYY-MM-DD…`) outside it are left out; other pages are kept. */
  range?: {from: string; to: string};
  excludeContextAwareness?: boolean;
}

export interface LauncherQuerySignals {
  intentProbs: number[];
  vectorSq8: string;
  scale: number;
}
export interface LauncherEmbedding {
  vectorSq8: string;
  scale: number;
}

export interface AccountMemory {
  getIndexStatus(): Promise<IndexStatus>;
  flushIfIndexed(): Promise<void>;
  startRebuild(): Promise<void>;
  searchMany(options: SearchOptions): Promise<MemoryHit[]>;
  querySignals(text: string, context: string): Promise<LauncherQuerySignals>;
  embedBatch(texts: string[]): Promise<LauncherEmbedding[]>;
  /** A sync or rebuild is running. */
  readonly indexing: boolean;
  close(): Promise<void>;
}

interface HelperStatus {count: number; error: string | null; indexing: boolean; processedFiles: number; totalFiles: number; indexUpdatedAt?: string | null}
interface HelperDoc {id: string; score: number; text: string; similarity?: number; source: {id: string; path: string; title: string; headings: string[]; lineStart: number; windowFrom?: string}}

const SYNC_DELAY_MS = 750, RECONCILE_MS = 5000, RETRY_MS = 30_000, FIRST_SEARCH_WAIT_MS = 5000, IDLE_RETIRE_MS = 300_000, EXCERPT = 3000, DAY_MS = 86_400_000;
const ACTIVATION = '.local-memory-activation';
const WATCH_CURSOR = path.join('.local-memory', 'fsevents-cursor.json');
const IGNORED = /(^|[/\\])(\.local-memory|\.moss-cache|memory-index[^/\\]*\.json)|(^|[/\\])\.[^/\\]*$|\.tmp$|~$/;
/** The old index's files, removed once the helper's index is ready. */
const OLD_INDEX = ['.moss-cache', '.moss-cache-schema', '.moss-local-namespace', '.moss-pending-push', 'memory-index.json'];
export const isContextAwarenessPage = (relative: string) => relative.replaceAll('\\', '/').includes('episodic/context-awareness-');
const dayOf = (relative: string) => /(?:^|\/)episodic\/(?:context-awareness-)?(\d{4}-\d\d-\d\d)/.exec(relative.replaceAll('\\', '/'))?.[1];
const words = (text: string) => new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(word => word.length > 2));

export function rerank(doc: HelperDoc, query: string, now: number, modifiedMs: number | undefined): number {
  const relative = doc.source.path, day = dayOf(relative), at = day ? Date.parse(`${day}T12:00:00Z`) : modifiedMs;
  const ageDays = at === undefined ? 365 : Math.max(0, (now - at) / DAY_MS);
  const recency = Math.exp(-ageDays / 30);
  const pathWords = words(relative), queryWords = [...words(query)];
  const overlap = queryWords.length ? queryWords.filter(word => [...pathWords].some(part => part.startsWith(word) || word.startsWith(part))).length / queryWords.length : 0;
  let score = 0.7 * doc.score + 0.15 * recency + 0.15 * overlap;
  // Context Awareness evidence fades: a ten-minute window over 7 days, anything else on such a page over 21.
  if (isContextAwarenessPage(relative)) score *= 0.5 ** (ageDays / (doc.source.windowFrom ? 7 : 21));
  return score;
}

export type MemoryBoundary = Pick<WriteBoundary, 'sync' | 'watcher' | 'assertOwner'>;
const OUTSIDE_AUX: MemoryBoundary = {sync: write => write(), watcher: open => open(), assertOwner() {}};

export function createMemoryManager({launcher, helper, memoryDir, logger, boundary = OUTSIDE_AUX, closeStage, now = Date.now, watchFs = nativeWatchFs()}: {
  launcher: Launcher;
  boundary?: MemoryBoundary | undefined;
  /** Where the helper and its model are, or the native host that starts it (the packaged Mac app); absent, the index
   * reports why it can't run. A function is asked at each use: the product's wait for the bundled memory seed, and
   * answer `'preparing'` until it has run. */
  helper?: HelperFiles | NativeMemoryHost | (() => HelperFiles | NativeMemoryHost | 'preparing' | {error: string} | undefined) | undefined;
  /** The native close's stage lines while the daemon shuts down. */
  closeStage?: ((line: string) => void) | undefined;
  memoryDir(accountId: number): string;
  logger?: {warn?(message: string, details?: object): void} | undefined;
  now?: () => number;
  watchFs?: WatchFs | null | undefined;
}) {
  const useWatchFs = typeof watchFs === 'function' ? watchFs : undefined;
  const accounts = new Map<number, AccountMemory>();
  /** How an account's helper starts now, or why it can't (`preparing` while the seed runs). */
  const current = (): {start(accountId: number, home: string): StartHelper} | {preparing: string} | {unavailable: string} => {
    const found = typeof helper === 'function' ? helper() : helper;
    if (found === 'preparing') return {preparing: 'The memory helper is being prepared.'};
    if (!found) return {unavailable: 'The memory helper is not set up on this Mac.'};
    if ('error' in found) return {unavailable: found.error};
    if ('start' in found) return {start: accountId => io => found.start(accountId, io)};
    if (!existsSync(found.executable)) return {unavailable: `The memory helper is missing: ${found.executable}`};
    if (!existsSync(found.modelDir)) return {unavailable: `The memory model is missing: ${found.modelDir}`};
    return {start: (_accountId, home) => launchFromFiles(launcher, found, home)};
  };

  function account(accountId: number): AccountMemory {
    const dir = memoryDir(accountId);
    let running: HelperProcess | null = null, syncing: Promise<void> | null = null, syncWanted = false, rebuildWanted = false, failure: {message: string; at: number} | null = null;
    let lastSyncedAt: number | undefined;
    let phase: IndexPhase = 'idle', watcher: {close(): unknown} | null = null, syncTimer: NodeJS.Timeout | undefined, idleTimer: NodeJS.Timeout | undefined;
    let watchHandle: FsWatcherHandle | null = null, seenCursor: WatchCursor | undefined, savedCursor: WatchCursor | undefined;
    let activeCalls = 0;
    // The helper being retired, until its close ends: it holds the index's lock until then, so a helper started in the
    // meantime waits for it before its first request instead of failing to open the index.
    let retiring: Promise<void> | undefined;
    // The accelerator probe's helper while it runs, and whether the account has been closed: a close stops the probe.
    let probe: HelperProcess | null = null, closed = false;
    const afterRetired = (next: HelperProcess, closing: Promise<void>): HelperProcess => {
      let retired = false;
      return {
        async request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
          if (retired) throw new Error('Memory account closed');
          await closing;
          if (retired) throw new Error('Memory account closed');
          return next.request<T>(method, params);
        },
        async close() {
          retired = true;
          await closing;
          await next.close();
        },
        get running() {
          return next.running;
        },
      };
    };

    const touchIdle = () => {
      clearTimeout(idleTimer);
      if (!running || closed) return;
      idleTimer = setTimeout(() => {
        if (syncing || activeCalls > 0 || !running) return;
        const stale = running;
        running = null;
        const closing: Promise<void> = stale.close().catch(() => undefined).finally(() => {
          if (retiring === closing) retiring = undefined;
        });
        retiring = closing;
      }, IDLE_RETIRE_MS);
      idleTimer.unref();
    };
    const withHelper = async <T>(work: (proc: HelperProcess) => Promise<T>): Promise<T> => {
      activeCalls++;
      clearTimeout(idleTimer);
      try {
        return await work(helperOf());
      } finally {
        activeCalls--;
        touchIdle();
      }
    };

    const helperOf = (): HelperProcess => {
      if (closed) throw new MemorySearchUnavailableError('Memory account closed');
      if (failure && now() - failure.at < RETRY_MS) throw new MemorySearchUnavailableError(failure.message);
      if (running) return running;
      const found = current();
      if (!('start' in found)) throw new MemorySearchUnavailableError('preparing' in found ? found.preparing : found.unavailable);
      const started = createHelperProcess({start: found.start(accountId, dir), logger, closeStage});
      running = retiring ? afterRetired(started, retiring) : started;
      touchIdle();
      return running;
    };
    const proveAccelerator = async (helper: HelperProcess): Promise<HelperProcess> => {
      const known = await helper.request<{accelerator?: string}>('accelerator', {directory: dir}).catch(() => undefined);
      const found = current();
      if (known?.accelerator !== 'unknown' || !('start' in found)) return helper;
      if (running === helper) running = null;
      const probing = (async () => {
        await helper.close().catch(() => undefined);
        if (closed) return;
        const prober = probe = createHelperProcess({start: found.start(accountId, dir), logger, closeStage});
        try {
          const proven = await prober.request<{accelerator?: string}>('accelerator', {directory: dir, probe: true});
          if (proven?.accelerator === 'unavailable') logger?.warn?.('[memory] the rebuild accelerator is unavailable on this macOS build; bulk builds use the CPU');
          else if (proven?.accelerator !== 'ready') logger?.warn?.('[memory] the rebuild accelerator probe did not load; this build uses the CPU, the next one probes again');
        } catch (error) {
          // A helper that ended inside the load left its record pending, which reads as unavailable; one stopped before it, unknown.
          logger?.warn?.('[memory] the rebuild accelerator probe ended; this build uses the CPU', {error: (error as Error).message});
        } finally {
          if (probe === prober) probe = null;
          await prober.close().catch(() => undefined);
        }
      })();
      const closing: Promise<void> = probing.finally(() => {
        if (retiring === closing) retiring = undefined;
      });
      retiring = closing;
      return helperOf();
    };
    const failed = (error: Error) => {
      failure = {message: error.message, at: now()};
      phase = 'error';
      logger?.warn?.('[memory] the memory index failed', {error: error.message});
    };
    /** A background change does nothing once this process no longer owns the home. */
    const owned = () => {
      if (closed) return false;
      try {
        boundary.assertOwner();
        return true;
      } catch {
        return false;
      }
    };
    const cursorFile = path.join(dir, WATCH_CURSOR);
    const readCursor = (): WatchCursor | undefined => {
      try {
        return parseWatchCursor(JSON.parse(readFileSync(cursorFile, 'utf8')));
      } catch {
        return undefined;
      }
    };
    const snapshotCursor = (): WatchCursor | undefined => {
      if (seenCursor) return {...seenCursor};
      const eid = watchHandle?.currentEventId();
      return isPositiveEventId(eid) ? {eventId: eid, deviceUuid: watchHandle?.deviceUuid ?? null} : undefined;
    };
    const writeCursor = (cursor: WatchCursor) => {
      if (savedCursor && savedCursor.deviceUuid === cursor.deviceUuid && BigInt(cursor.eventId) <= BigInt(savedCursor.eventId)) return;
      try {
        boundary.assertOwner();
        boundary.sync(() => {
          mkdirSync(path.dirname(cursorFile), {recursive: true});
          const tmp = `${cursorFile}.${process.pid}.tmp`;
          writeFileSync(tmp, JSON.stringify(cursor), {mode: 0o600});
          renameSync(tmp, cursorFile);
        });
        savedCursor = {...cursor};
      } catch {
        // Cursor persistence is best-effort; a missing cursor falls back to full reconcile.
      }
    };
    const scheduleSync = (minDelay = SYNC_DELAY_MS) => {
      clearTimeout(syncTimer);
      // Opening a helper can fail synchronously while the previous
      // account owner drains. Keep the edit until its retry window.
      const delay = failure ? Math.max(minDelay, failure.at + RETRY_MS - now()) : minDelay;
      syncTimer = setTimeout(() => {
        if (owned()) void sync(false).catch(() => undefined);
      }, delay);
      syncTimer.unref();
    };
    const watchFolder = (reconcileOnMismatch = true) => {
      if (watcher || !existsSync(dir)) return;
      try {
        if (useWatchFs) {
          const saved = savedCursor = readCursor();
          let handle: FsWatcherHandle | undefined;
          const made = watcher = boundary.watcher(() => {
            handle = useWatchFs([dir], {
              ...saved ? {sinceWhen: saved.eventId, ...saved.deviceUuid ? {expectedDeviceUuid: saved.deviceUuid} : {}} : {},
              latencyMs: 100, fileEvents: true, watchRoot: true, persistent: false,
            }, batch => {
              if (watcher !== made || !owned()) return;
              if (isPositiveEventId(batch.lastEventId)) {
                const nextId = maxEventId(seenCursor?.eventId, batch.lastEventId) ?? batch.lastEventId;
                seenCursor = {eventId: nextId, deviceUuid: batch.deviceUuid ?? handle?.deviceUuid ?? null};
              }
              const canonicalRoot = handle?.paths[0] ?? dir;
              const relevant = batch.mustRescan || batch.events.some(ev => {
                if (ev.mustScanSubDirs || ev.rootChanged) return true;
                const rel = relativePosixPath(canonicalRoot, ev.path);
                if (rel === undefined) return false;
                if (!rel) return true;
                if (IGNORED.test(rel)) return false;
                return rel.endsWith('.md') || ev.renamed || ev.isDir;
              });
              if (relevant) scheduleSync();
            });
            const initialId = handle.currentEventId();
            if (isPositiveEventId(initialId)) {
              seenCursor = {eventId: maxEventId(seenCursor?.eventId, initialId) ?? initialId, deviceUuid: handle.deviceUuid};
            }
            watchHandle = handle;
            return {
              close() {
                if (watchHandle === handle) watchHandle = null;
                handle?.stop();
              },
            };
          });
          if (reconcileOnMismatch && handle?.deviceUuidMismatch) scheduleSync(0);
          return;
        }
        const made = watcher = boundary.watcher(() => watch(dir, {recursive: true, persistent: false}, (event, name) => {
          const file = String(name ?? '');
          if (IGNORED.test(file) || !owned()) return;
          // A coalesced event may name only the folder, or nothing. A renamed folder can contain changed pages too.
          if (file && file !== path.basename(dir) && !file.endsWith('.md') && event !== 'rename') return;
          scheduleSync();
        }));
        made.on('error', () => {
          if (watcher === made) watcher = null;
          void Promise.resolve(made.close()).catch(() => undefined);
        });
      } catch {
        // No watch: the index is synced when asked.
      }
    };
    /** One sync at a time; a refresh or rebuild asked for while one runs follows it. The first sync of a store not yet activated
     * rebuilds, and then the old index's files go. */
    async function sync(rebuild: boolean): Promise<void> {
      if (rebuild) rebuildWanted = true;
      if (syncing) {
        syncWanted = true;
        return syncing;
      }
      let helperProcess = helperOf();
      watchFolder(false);
      syncing = (async () => {
        try {
          do {
            syncWanted = false;
            const full = rebuildWanted || readMarker() !== 'ready';
            rebuildWanted = false;
            const cursorSnap = useWatchFs ? snapshotCursor() : undefined;
            phase = 'indexing';
            if (full) helperProcess = await proveAccelerator(helperProcess);
            await helperProcess.request('sync', {directory: dir, ...full ? {rebuild: true} : {}});
            // The activation file and the old index's removal: ownership asserted, then inside the boundary.
            if (readMarker() !== 'ready') {
              boundary.assertOwner();
              boundary.sync(() => {
                writeFileSync(path.join(dir, ACTIVATION), 'ready');
                for (const name of OLD_INDEX) rmSync(path.join(dir, name), {recursive: true, force: true});
              });
            }
            if (cursorSnap) writeCursor(cursorSnap);
          } while (syncWanted || rebuildWanted);
          failure = null;
          lastSyncedAt = now();
          phase = 'ready';
        } catch (error) {
          failed(error as Error);
          throw error;
        } finally {
          syncing = null;
          touchIdle();
        }
      })();
      return syncing;
    }
    const readMarker = () => {
      try {
        return readFileSync(path.join(dir, ACTIVATION), 'utf8').trim();
      } catch {
        return null;
      }
    };
    const updatedAt = () => {
      try {
        return new Date(statSync(path.join(dir, '.local-memory', 'memory', 'CURRENT')).mtimeMs).toISOString();
      } catch {
        return undefined;
      }
    };
    const empty = (phaseNow: IndexPhase, error: string | null): IndexStatus => ({engine: 'local', phase: phaseNow, indexedChunks: null, processedFiles: null, totalFiles: null, error});

    const memory: AccountMemory = {
      get indexing() {
        return syncing !== null;
      },
      async getIndexStatus() {
        const found = current();
        if ('preparing' in found) return empty('preparing', null);
        if ('unavailable' in found) return empty('error', found.unavailable);
        if (failure && now() - failure.at < RETRY_MS) return empty('error', failure.message);
        if (syncing && phase !== 'indexing') return empty('preparing', null);
        let status: HelperStatus;
        try {
          status = await withHelper(proc => proc.request<HelperStatus>('status', {directory: dir}));
        } catch (error) {
          failed(error as Error);
          return empty('error', (error as Error).message);
        }
        if (status.error) return empty('error', status.error);
        const counts = {indexedChunks: status.count, processedFiles: status.processedFiles, totalFiles: status.totalFiles};
        if (status.indexing || syncing) return {...empty('indexing', null), ...counts};
        if (status.count === 0 && (readMarker() !== 'ready' || status.indexUpdatedAt === null)) return empty('idle', null);
        const at = status.indexUpdatedAt === undefined ? updatedAt() : status.indexUpdatedAt;
        return {...empty('ready', null), ...counts, ...at ? {updatedAt: at} : {}};
      },
      async flushIfIndexed() {
        if (readMarker() !== 'ready' || !('start' in current())) return;
        clearTimeout(syncTimer);
        await sync(false);
      },
      async startRebuild() {
        // A failure shows in the status; the request only starts the work.
        clearTimeout(syncTimer);
        phase = syncing ? phase : 'preparing';
        if (!('start' in current())) return;
        failure = null;
        void sync(true).catch(() => undefined);
      },
      async searchMany({queries, maxResults = 10, range, excludeContextAwareness = false}) {
        return withHelper(async helperProcess => {
          // Watchers can lose events. Active searches reconcile at most every five seconds, with the same bounded wait
          // as a first search; a large refresh can still serve the previous committed index.
          const status = await helperProcess.request<HelperStatus>('status', {directory: dir}).catch((error: Error) => { throw new MemorySearchUnavailableError(error.message); });
          if (status.count === 0 || lastSyncedAt === undefined || now() - lastSyncedAt >= RECONCILE_MS) {
            const first = syncing ?? sync(false).catch(() => undefined);
            await Promise.race([first, new Promise(resolve => setTimeout(resolve, FIRST_SEARCH_WAIT_MS).unref())]);
            if (syncing && status.count === 0) throw new MemorySearchUnavailableError('The memory index is being prepared; try again shortly.');
          }
          watchFolder();
          // A sync above may have retired the helper for an accelerator probe and started a successor; always query the live one.
          const active = helperOf();
          const seenQueries = new Set<string>();
          const uniqueQueries = queries.map(query => query.trim()).filter(query => {
            const key = query.toLowerCase();
            if (!key || seenQueries.has(key)) return false;
            seenQueries.add(key);
            return true;
          });
          if (!uniqueQueries.length) return [];
          const topK = Math.min(200, Math.max(range || excludeContextAwareness ? 80 : 40, maxResults * 4)), at = now();
          const best = new Map<string, MemoryHit>();
          const answers = new Array<{docs: HelperDoc[]}>(uniqueQueries.length);
          let nextQuery = 0;
          const searchWorker = async () => {
            while (nextQuery < uniqueQueries.length) {
              const index = nextQuery++;
              answers[index] = await active.request<{docs: HelperDoc[]}>('search', {directory: dir, query: uniqueQueries[index]!, topK})
                .catch((error: Error) => { throw new MemorySearchUnavailableError(error.message); });
            }
          };
          await Promise.all(Array.from({length: Math.min(6, uniqueQueries.length)}, searchWorker));
          for (const [index, query] of uniqueQueries.entries()) {
            const answer = answers[index]!;
            for (const doc of answer.docs) {
              const relative = doc.source.path, day = dayOf(relative);
              if (excludeContextAwareness && isContextAwarenessPage(relative)) continue;
              if (range && day && (day < range.from || day > range.to)) continue;
              let modified: number | undefined;
              try {
                modified = statSync(path.join(dir, relative)).mtimeMs;
              } catch {
                modified = undefined;
              }
              const score = rerank(doc, query, at, modified), seen = best.get(doc.id);
              if (seen && seen.score >= score) continue;
              const text = doc.text.trim();
              best.set(doc.id, {path: path.join(dir, relative), title: doc.source.title, headings: doc.source.headings, excerpt: text.length <= EXCERPT ? text : `${text.slice(0, EXCERPT - 3)}...`,
                line: doc.source.lineStart, score, chunkId: doc.id, ...doc.similarity === undefined ? {} : {similarity: doc.similarity}});
            }
          }
          // A page's second and later hits give way a little to other pages.
          const ranked = [...best.values()].sort((a, b) => b.score - a.score), perPage = new Map<string, number>();
          for (const hit of ranked) {
            const count = perPage.get(hit.path) ?? 0;
            if (count) hit.score *= 0.9 ** count;
            perPage.set(hit.path, count + 1);
          }
          return ranked.sort((a, b) => b.score - a.score).slice(0, maxResults);
        });
      },
      async querySignals(text, context) {
        return withHelper(proc => proc.request<LauncherQuerySignals>('query_signals', {text, context, directory: dir}));
      },
      async embedBatch(texts) {
        return withHelper(proc => proc.request<LauncherEmbedding[]>('embed_batch', {texts}));
      },
      async close() {
        closed = true;
        clearTimeout(syncTimer);
        clearTimeout(idleTimer);
        const closing = watcher;
        watcher = null;
        await closing?.close();
        await Promise.all([running?.close(), probe?.close()]);
        await retiring;
        running = null;
      },
    };
    return memory;
  }

  return {
    forAccount(accountId: number): AccountMemory {
      let memory = accounts.get(accountId);
      if (!memory) accounts.set(accountId, memory = account(accountId));
      return memory;
    },
    flushForAccountIfIndexed(accountId: number): Promise<void> {
      return this.forAccount(accountId).flushIfIndexed();
    },
    /** Before an account's folders go: its watcher and helper stop. A no-op when the account has none open. */
    async closeAccount(accountId: number) {
      const memory = accounts.get(accountId);
      accounts.delete(accountId);
      await memory?.close();
    },
    /** At shutdown: every helper is asked to stop. */
    async close() {
      await Promise.all([...accounts.values()].map(memory => memory.close()));
      accounts.clear();
    },
  };
}
export type MemoryManager = ReturnType<typeof createMemoryManager>;
