import {BACKGROUND_CLOSED, backgroundWriters, managedInterval} from '../background.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {contextStores} from './stores.ts';

export const RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000;

export function retentionDaysOf(value: unknown): number {
  const days = Number((value as {retentionDays?: unknown} | undefined)?.retentionDays);
  return Number.isFinite(days) ? Math.min(30, Math.max(1, Math.round(days))) : 14;
}

/** One pass over every account with a ledger. Each account is its own try: one failing does not stop the others. */
export async function runContextAwarenessRetention(daemon: Daemon, bindings: Bindings, now = Date.now()) {
  const {write, evidence, hasLedger} = contextStores(daemon, bindings), results: {accountId: number; deleted?: object; compacted?: object; failed?: string}[] = [];
  for (const {id: accountId} of daemon.data.accounts.getAll().accounts as {id: number}[]) {
    if (!hasLedger(accountId)) continue;
    // The account generation (its `createdAt`) the pass started with: a replaced account's ledger is not touched. Not the
    // write fence, which also watches the deletion epoch that this pass's own deletions move.
    const generation = daemon.data.accounts.getAccount(accountId)?.createdAt;
    const fence = () => generation !== undefined && daemon.data.accounts.getAccount(accountId)?.createdAt === generation;
    try {
      const days = retentionDaysOf(bindings.settings(accountId).get('contextAwareness'));
      const deleted = write.runContextAwarenessGc(accountId, days, now);
      if (!fence()) continue;
      const compacted = await evidence.compactDegradedContextAwarenessFrames(accountId);
      if (!fence()) continue;
      write.reclaimContextAwarenessSpace(accountId);
      results.push({accountId, deleted, compacted});
    } catch (error) {
      daemon.logger.warn('[ContextAwareness] Retention pass failed', {accountId, error});
      results.push({accountId, failed: error instanceof Error ? error.message : String(error)});
    }
  }
  return results;
}

export function startContextAwarenessRetention(daemon: Daemon, loadBindings: () => Promise<Bindings>): void {
  const writers = backgroundWriters(daemon);
  let running: Promise<unknown> | undefined;
  const pass = () => running ??= writers.run(async () => runContextAwarenessRetention(daemon, await loadBindings()))
    .catch(error => {
      if ((error as Error)?.message !== BACKGROUND_CLOSED) daemon.logger.warn('[ContextAwareness] Retention pass failed', {error});
    })
    .finally(() => { running = undefined; });
  void pass();
  managedInterval(daemon, pass, RETENTION_INTERVAL_MS);
}
