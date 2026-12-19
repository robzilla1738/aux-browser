import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';

export const TEN_MINUTES = 600_000;
const SETTLE_MS = 5_000, RESCAN_MS = 30 * 60_000, LEASE_MS = 10 * 60_000;

export type Kind = '10min' | '6h';
export interface Job {id: string; kind: Kind; windowFrom: number; windowTo: number; sourceIds: string[]; attemptCount: number}
export interface EventRow {id: string; occurredAt: number; source: string; kind: string; payload: Record<string, unknown>; contentBytes: number}

const ATTENTION_TRIGGERS = new Set(['navigation', 'activation', 'interaction']);
const ATTENTION_KINDS = new Set(['mouse.click', 'mouse.context_menu', 'mouse.drag', 'keyboard.shortcut', 'keyboard.text_input', 'keyboard.submit', 'selection.changed', 'session.started', 'session.ended']);
/** Not named by any spec yet: how a `window.changed` says a policy change caused it. Only the native helper writes them. */
const isPolicyChange = (payload: Record<string, unknown>) => payload.trigger === 'policy' || payload.reason === 'policy';

/** An attention sighting (4.1): a snapshot taken on navigation, activation or interaction; a window change not caused by a
 * policy change; or an input or session event. */
export function isAttentionSighting(event: Pick<EventRow, 'kind' | 'payload'>): boolean {
  if (event.kind === 'content.snapshot') return ATTENTION_TRIGGERS.has(String(event.payload.trigger));
  if (event.kind === 'window.changed') return !isPolicyChange(event.payload);
  return ATTENTION_KINDS.has(event.kind);
}

/** Content bearing (4.1): stored content of at least one byte, and not a discovery snapshot or a policy change. */
export function isContentBearing(event: Pick<EventRow, 'kind' | 'payload' | 'contentBytes'>): boolean {
  if (event.contentBytes < 1) return false;
  if (event.kind === 'content.snapshot' && event.payload.trigger === 'discovery') return false;
  return !(event.kind === 'window.changed' && isPolicyChange(event.payload));
}

/** The local six-hour block (00, 06, 12, 18) holding `at`. */
export function sixHourBlock(at: number): {from: number; to: number} {
  const start = new Date(at);
  start.setHours(Math.floor(start.getHours() / 6) * 6, 0, 0, 0);
  const end = new Date(start);
  end.setHours(start.getHours() + 6);
  return {from: start.getTime(), to: end.getTime()};
}
const localMidnight = (at: number) => new Date(at).setHours(0, 0, 0, 0);

const parse = (value: unknown, fallback: unknown) => {
  try {
    return typeof value === 'string' ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
};
const jobOf = (row: Record<string, unknown>): Job => ({id: String(row.id), kind: row.kind as Kind, windowFrom: Number(row.window_from), windowTo: Number(row.window_to),
  sourceIds: parse(row.source_ids, []) as string[], attemptCount: Number(row.attempt_count)});

/** A window's row is unique (kind, from, to): queueing it again does nothing. Answers whether a row was added. */
function insert(db: DatabaseSync, kind: Kind, from: number, to: number, sourceIds: string[], now: number): boolean {
  const added = db.prepare(`INSERT INTO context_awareness_summaries (id, kind, window_from, window_to, created_at, updated_at, source_ids, status, available_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?) ON CONFLICT (kind, window_from, window_to) DO NOTHING`).run(randomUUID(), kind, from, to, now, now, JSON.stringify(sourceIds), now);
  return Number(added.changes) > 0;
}

/** A window queued to be summarized again (the ledger store's `enqueueWindow`, after `contextAwareness.resummarize` dropped its
 * summary): one pending row, unless the window has one already. On the ledger's own connection, so inside its transaction. */
export const queueWindow = (db: DatabaseSync, kind: Kind, window: {from: number; to: number}, sourceIds: string[], now: number) => insert(db, kind, window.from, window.to, sourceIds, now);

/** Enqueuing (4.1): the settled ten-minute windows since the latest queued one (with the last 30 minutes scanned again
 * for late writes), then the ended six-hour blocks in order, stopping at the first that still has unsettled jobs. */
export function enqueue(db: DatabaseSync, now: number): number {
  let queued = 0;
  const last = Math.floor((now - SETTLE_MS) / TEN_MINUTES) * TEN_MINUTES; // the end of the last window over 5 s old
  const latest = (db.prepare("SELECT max(window_from) AS at FROM context_awareness_summaries WHERE kind = '10min'").get() as {at: number | null}).at;
  const scanFrom = latest === null ? 0 : Math.max(0, latest - RESCAN_MS);
  const rows = db.prepare(`SELECT e.id, e.occurred_at, e.source, e.kind, e.payload, coalesce(b.redacted_bytes, 0) AS content_bytes
    FROM context_awareness_events e LEFT JOIN context_awareness_blobs b ON b.id = e.blob_id WHERE e.occurred_at >= ? AND e.occurred_at < ? ORDER BY e.occurred_at, e.id`).all(scanFrom, last) as Record<string, unknown>[];
  const windows = new Map<number, string[]>();
  for (const row of rows) {
    const event: EventRow = {id: String(row.id), occurredAt: Number(row.occurred_at), source: String(row.source), kind: String(row.kind),
      payload: parse(row.payload, {}) as Record<string, unknown>, contentBytes: Number(row.content_bytes)};
    if (!isAttentionSighting(event) && !isContentBearing(event)) continue;
    const from = Math.floor(event.occurredAt / TEN_MINUTES) * TEN_MINUTES;
    windows.set(from, [...windows.get(from) ?? [], event.id]);
  }
  for (const [from, ids] of [...windows].sort(([a], [b]) => a - b)) if (insert(db, '10min', from, from + TEN_MINUTES, ids, now)) queued++;

  const tenMinute = db.prepare("SELECT id, window_from, window_to, status FROM context_awareness_summaries WHERE kind = '10min' ORDER BY window_from").all() as Record<string, unknown>[];
  const blocks = new Map<number, {to: number; done: string[]; unsettled: boolean}>();
  for (const row of tenMinute) {
    const block = sixHourBlock(Number(row.window_from)), held = blocks.get(block.from) ?? {to: block.to, done: [], unsettled: false};
    if (row.status === 'completed') held.done.push(String(row.id));
    else if (row.status === 'pending' || row.status === 'running') held.unsettled = true;
    blocks.set(block.from, held);
  }
  for (const [from, block] of [...blocks].sort(([a], [b]) => a - b)) {
    if (block.to > now) break;
    if (block.unsettled) break;
    if (block.done.length && insert(db, '6h', from, block.to, block.done, now)) queued++;
  }
  return queued;
}

/** Claiming (4.1): expired leases back to pending; then the earliest pending job, or one that failed before today and is
 * still inside retention (one more try a day), that is available and not leased; it runs with attempt + 1 under a lease. */
export function claim(db: DatabaseSync, now: number, retentionCutoff: number): Job | undefined {
  db.prepare("UPDATE context_awareness_summaries SET status = 'pending', lease_expires_at = NULL, updated_at = ? WHERE status = 'running' AND lease_expires_at <= ?").run(now, now);
  const row = db.prepare(`SELECT * FROM context_awareness_summaries WHERE available_at <= ? AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
    AND (status = 'pending' OR (status = 'failed' AND updated_at < ? AND window_to >= ?)) ORDER BY window_from, kind LIMIT 1`).get(now, now, localMidnight(now), retentionCutoff) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  const taken = db.prepare(`UPDATE context_awareness_summaries SET status = 'running', attempt_count = attempt_count + 1, lease_expires_at = ?, updated_at = ?
    WHERE id = ? AND status = ? AND attempt_count = ?`).run(now + LEASE_MS, now, row.id as string, row.status as string, row.attempt_count as number);
  if (Number(taken.changes) !== 1) return undefined;
  return {...jobOf(row), attemptCount: Number(row.attempt_count) + 1};
}

/** A write to a claimed job, fenced on {id, running, attempt}: false when the lease was lost meanwhile. */
function fenced(db: DatabaseSync, job: Job, set: string, values: (string | number | null)[]): boolean {
  return Number(db.prepare(`UPDATE context_awareness_summaries SET ${set} WHERE id = ? AND status = 'running' AND attempt_count = ?`).run(...values, job.id, job.attemptCount).changes) === 1;
}

export interface Record_ {title: string; description: string; body: string; apps: string[]; domains: string[]; citations: object[]; model: string; inputTokens: number; outputTokens: number; durationMs: number}
export const complete = (db: DatabaseSync, job: Job, record: Record_, now: number) => fenced(db, job,
  `status = 'completed', title = ?, description = ?, body = ?, apps = ?, domains = ?, citations = ?, model = ?, input_tokens = ?, output_tokens = ?, duration_ms = ?,
   error = NULL, lease_expires_at = NULL, updated_at = ?`,
  [record.title, record.description, record.body, JSON.stringify(record.apps), JSON.stringify(record.domains), JSON.stringify(record.citations), record.model, record.inputTokens,
    record.outputTokens, record.durationMs, now]);
export const skip = (db: DatabaseSync, job: Job, reason: string, now: number) =>
  fenced(db, job, "status = 'skipped', error = ?, lease_expires_at = NULL, updated_at = ?", [reason, now]);
/** A failure: retried with attempts left (60 s after the first, then 5 minutes), else failed. */
export function fail(db: DatabaseSync, job: Job, error: string, now: number): 'retried' | 'failed' {
  const retried = job.attemptCount < 3;
  fenced(db, job, 'status = ?, error = ?, available_at = ?, lease_expires_at = NULL, updated_at = ?',
    [retried ? 'pending' : 'failed', error, retried ? now + (job.attemptCount === 1 ? 60_000 : 5 * 60_000) : now, now]);
  return retried ? 'retried' : 'failed';
}
/** A six-hour job whose block still has unsettled children: back in five minutes, the attempt not counted. */
export const defer = (db: DatabaseSync, job: Job, now: number) =>
  fenced(db, job, "status = 'pending', attempt_count = attempt_count - 1, available_at = ?, lease_expires_at = NULL, updated_at = ?", [now + 5 * 60_000, now]);
export const hasUnsettledChildren = (db: DatabaseSync, job: Job) => !!db.prepare(`SELECT 1 FROM context_awareness_summaries WHERE kind = '10min' AND window_from >= ? AND window_to <= ?
  AND status IN ('pending', 'running') LIMIT 1`).get(job.windowFrom, job.windowTo);
/** The last error of a job, for the contract-retry budget (4.1: a retry of a contract failure halves the briefing). */
export const lastError = (db: DatabaseSync, job: Job) => (db.prepare('SELECT error FROM context_awareness_summaries WHERE id = ?').get(job.id) as {error: string | null} | undefined)?.error ?? null;
