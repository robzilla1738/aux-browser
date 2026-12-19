// ProviderCommitBatch: coalesces up to 64 concurrent subagent/provider SQLite commits into 1 single
// BEGIN IMMEDIATE ... COMMIT transaction with per-item SAVEPOINT error isolation, prioritizing
// active visible threads strictly ahead of background/subagent threads while preserving per-session order.

export const MAX_COMMIT_BATCH_SIZE = 64;
const DEFAULT_COALESCE_MS = 2;

export type CommitPriority = 'active-visible' | 'normal' | 'background';

export interface CommitBatchSqlite {
  exec(sql: string): unknown;
}

export interface CommitBatchMetrics {
  batchesCommitted: number;
  itemsCommitted: number;
  itemsFailed: number;
  maxBatchSize: number;
  prioritizedItems: number;
}

export interface CommitBatchOptions {
  sqlite: CommitBatchSqlite;
  maxBatchSize?: number;
  coalesceMs?: number;
  isActiveVisible?: (sessionId: string) => boolean;
}

interface PendingCommit<T = unknown> {
  sessionId: string;
  priority: CommitPriority;
  seq: number;
  work: () => T;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

const PRIORITY_RANK: Record<CommitPriority, number> = {
  'active-visible': 0,
  normal: 1,
  background: 2,
};

export interface ProviderCommitBatch {
  enqueue<T>(sessionId: string, work: () => T, priority?: CommitPriority): Promise<T>;
  flushNow(): void;
  metrics(): CommitBatchMetrics;
  pendingCount(): number;
}

export function createProviderCommitBatch(options: CommitBatchOptions): ProviderCommitBatch {
  const maxBatchSize = Math.max(1, Math.min(MAX_COMMIT_BATCH_SIZE, options.maxBatchSize ?? MAX_COMMIT_BATCH_SIZE));
  const coalesceMs = Math.max(0, options.coalesceMs ?? DEFAULT_COALESCE_MS);
  const {sqlite} = options;

  let seqCounter = 0;
  const queue: PendingCommit[] = [];
  let flushTimer: NodeJS.Timeout | undefined;
  let microtaskScheduled = false;
  let flushing = false;
  const stats: CommitBatchMetrics = {
    batchesCommitted: 0,
    itemsCommitted: 0,
    itemsFailed: 0,
    maxBatchSize: 0,
    prioritizedItems: 0,
  };

  const resolvePriority = (sessionId: string, explicit?: CommitPriority): CommitPriority => {
    if (explicit) return explicit;
    return options.isActiveVisible?.(sessionId) ? 'active-visible' : 'normal';
  };

  const pickBatch = (): PendingCommit[] => {
    // Re-evaluate live visibility so a thread the user just clicked jumps to the front immediately.
    for (const item of queue) {
      if (item.priority !== 'active-visible' && options.isActiveVisible?.(item.sessionId)) {
        item.priority = 'active-visible';
      }
    }
    // Group priority by session's highest priority so no session's own writes ever reorder relative to each other.
    const sessionBestRank = new Map<string, number>();
    for (const item of queue) {
      const rank = PRIORITY_RANK[item.priority];
      const existing = sessionBestRank.get(item.sessionId);
      if (existing === undefined || rank < existing) sessionBestRank.set(item.sessionId, rank);
    }
    queue.sort((a, b) => {
      const rankDiff = (sessionBestRank.get(a.sessionId) ?? 1) - (sessionBestRank.get(b.sessionId) ?? 1);
      if (rankDiff !== 0) return rankDiff;
      return a.seq - b.seq;
    });
    return queue.splice(0, maxBatchSize);
  };

  const flushOnce = () => {
    if (flushing || queue.length === 0) return;
    flushing = true;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    try {
      while (queue.length > 0) {
        const batch = pickBatch();
        const outcomes: Array<{ok: true; value: unknown} | {ok: false; error: unknown}> = [];
        try {
          sqlite.exec('BEGIN IMMEDIATE');
        } catch (beginError) {
          for (const item of batch) {
            stats.itemsFailed += 1;
            item.reject(beginError);
          }
          continue;
        }
        try {
          for (let i = 0; i < batch.length; i += 1) {
            const item = batch[i]!;
            const sp = `aux_cb_${i}`;
            sqlite.exec(`SAVEPOINT ${sp}`);
            try {
              const value = item.work();
              sqlite.exec(`RELEASE SAVEPOINT ${sp}`);
              outcomes.push({ok: true, value});
            } catch (error) {
              try { sqlite.exec(`ROLLBACK TO SAVEPOINT ${sp}`); } catch {}
              try { sqlite.exec(`RELEASE SAVEPOINT ${sp}`); } catch {}
              outcomes.push({ok: false, error});
            }
          }
          sqlite.exec('COMMIT');
        } catch (txError) {
          try { sqlite.exec('ROLLBACK'); } catch {}
          for (let i = outcomes.length; i < batch.length; i += 1) {
            outcomes.push({ok: false, error: txError});
          }
          // If COMMIT itself threw, reject every item cleanly.
          for (let i = 0; i < batch.length; i += 1) {
            stats.itemsFailed += 1;
            batch[i]!.reject(txError);
          }
          continue;
        }

        stats.batchesCommitted += 1;
        stats.maxBatchSize = Math.max(stats.maxBatchSize, batch.length);
        for (let i = 0; i < batch.length; i += 1) {
          const item = batch[i]!;
          const outcome = outcomes[i]!;
          if (item.priority === 'active-visible') stats.prioritizedItems += 1;
          if (outcome.ok) {
            stats.itemsCommitted += 1;
            item.resolve(outcome.value);
          } else {
            stats.itemsFailed += 1;
            item.reject(outcome.error);
          }
        }
      }
    } finally {
      flushing = false;
    }
  };

  const scheduleFlush = (priority: CommitPriority) => {
    if (queue.length >= maxBatchSize) {
      flushOnce();
      return;
    }
    // Active visible threads commit on the next microtask instead of waiting for background batching timers.
    if (priority === 'active-visible' || coalesceMs === 0) {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      if (!microtaskScheduled) {
        microtaskScheduled = true;
        queueMicrotask(() => {
          microtaskScheduled = false;
          flushOnce();
        });
      }
      return;
    }
    if (flushTimer || microtaskScheduled) return;
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      flushOnce();
    }, coalesceMs);
    flushTimer.unref?.();
  };

  return {
    enqueue<T>(sessionId: string, work: () => T, priority?: CommitPriority): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        const resolvedPriority = resolvePriority(sessionId, priority);
        queue.push({
          sessionId,
          priority: resolvedPriority,
          seq: ++seqCounter,
          work,
          resolve: resolve as (value: unknown) => void,
          reject,
        });
        scheduleFlush(resolvedPriority);
      });
    },
    flushNow() {
      flushOnce();
    },
    metrics() {
      return {...stats};
    },
    pendingCount() {
      return queue.length;
    },
  };
}
