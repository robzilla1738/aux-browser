import {availableParallelism} from 'node:os';
import {isDeepStrictEqual} from 'node:util';
import {getHeapStatistics} from 'node:v8';

// Replaying every followed file at once can hold all their transcripts and converted rows in memory together.
// Scale concurrent reads with the machine and available heap. Every binding still gets its turn.
function readCapacity() {
  const {total_available_size, heap_size_limit} = getHeapStatistics();
  return Math.max(1, Math.ceil(availableParallelism() * Math.min(1, total_available_size / heap_size_limit)));
}

// Per binding, only the newest requested snapshot needs reading. A busy CLI, failed
// append or another notification during the read must never retire that snapshot.
export function followQueue(warn: (error: unknown) => void, capacity = readCapacity) {
  type Job = {apply: () => Promise<boolean>; retry?: ReturnType<typeof setTimeout>; delay: number};
  const pending = new Map<string, Job>(), running = new Set<string>(), waiting = new Set<string>();
  function schedule(key: string) {
    if (!pending.has(key)) return;
    waiting.add(key);
    pump();
  }
  function pump() {
    if (!waiting.size) return;
    const slots = capacity();
    for (const key of waiting) {
      if (running.size >= slots) break;
      if (running.has(key)) continue;
      waiting.delete(key);
      void drain(key);
    }
  }
  async function drain(key: string) {
    running.add(key);
    try {
      const job = pending.get(key)!;
      clearTimeout(job.retry);
      let applied = false;
      try { applied = await job.apply(); } catch (error) { warn(error); }
      if (pending.get(key) !== job) return;
      if (applied) {
        pending.delete(key);
        waiting.delete(key);
      } else if (!waiting.has(key)) {
        // A readiness event during the read already queued the next attempt.
        job.retry = setTimeout(() => schedule(key), job.delay);
        job.delay = Math.min(60_000, job.delay * 2);
        job.retry.unref();
      }
    } finally {
      running.delete(key);
      pump();
    }
  }
  return {
    request(key: string, apply: Job['apply']) {
      clearTimeout(pending.get(key)?.retry);
      pending.set(key, {apply, delay: 5000});
      schedule(key);
    },
    ready: schedule,
    stop() {
      for (const job of pending.values()) clearTimeout(job.retry);
      pending.clear();
      waiting.clear();
    },
  };
}

type Row = {timestamp: number; role: string; content?: unknown; toolCallId?: unknown; summary?: unknown};
const sameRow = (a: Row, b: Row) => a.timestamp === b.timestamp && a.role === b.role && a.toolCallId === b.toolCallId &&
  a.summary === b.summary && isDeepStrictEqual(a.content, b.content);

// A watcher can see a prompt before its reply. Match the stored suffix against the start of the
// turn before extending it. A timestamp alone cannot identify a row or prove it was already copied.
export function followDelta<M extends Row, T extends {rows: M[]; mark?: string}>(existing: readonly M[], turns: readonly T[], marks: ReadonlySet<string>) {
  const lastAt = existing.reduce((at, row) => Math.max(at, row.timestamp || 0), 0);
  const boundary = existing.filter(row => row.timestamp === lastAt);
  const added: T[] = [], rows: M[] = [];
  let extended = false;
  for (const turn of turns) {
    const first = turn.rows[0], last = turn.rows.at(-1);
    if (!first || !last || last.timestamp < lastAt) continue;
    if (!extended && first.timestamp <= lastAt && last.timestamp >= lastAt && existing.at(-1)?.timestamp === lastAt) {
      const end = turn.rows.findLastIndex(row => sameRow(row, existing.at(-1)!));
      if (end >= 0 && end < turn.rows.length - 1 && end < existing.length &&
          turn.rows.slice(0, end + 1).every((row, index) => sameRow(row, existing[existing.length - end - 1 + index]!))) {
        extended = true;
        added.push(turn);
        for (let index = end + 1; index < turn.rows.length; index++) rows.push(turn.rows[index]!);
        continue;
      }
    }
    if (first.timestamp < lastAt || (turn.mark && marks.has(turn.mark))) continue;
    if (first.timestamp === lastAt) {
      const seen = boundary.findIndex(row => sameRow(first, row));
      if (seen >= 0) { boundary.splice(seen, 1); continue; }
    }
    added.push(turn);
    for (const row of turn.rows) rows.push(row);
  }
  return {added, rows, extended};
}
