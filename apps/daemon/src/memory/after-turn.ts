import {readFile} from 'node:fs/promises';
import path from 'node:path';
import type {Bindings} from '../bindings.ts';
import {backgroundWriters, managedInterval} from '../background.ts';
import type {Daemon} from '../daemon.ts';

/** How often the scheduler looks for unread chats and a due overnight pass (memoryCuration.mjs's own). */
export const TICK_MS = 300_000;

// Before the first turn, load the scheduler only for an enabled account
// with unfinished work. A new nightly schedule also needs its initial record.
export async function needsMemoryTick(enabled: boolean, nightly: boolean, controlRoot: string) {
  if (!enabled || nightly) return enabled;
  try {
    const record = JSON.parse(await readFile(path.join(controlRoot, 'memory-private', '.dream-state.json'), 'utf8'));
    return Object.keys(record?.aux?.pending ?? {}).length > 0;
  } catch (error) {
    // Defer unexpected errors to the normal scheduler and its recovery path.
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

export function startMemoryWork(daemon: Daemon, loadBindings: () => Promise<Bindings>): void {
  const writers = backgroundWriters(daemon);
  let loading: Promise<{bindings: Bindings; curation: import('./curation.ts').MemoryCuration; module: typeof import('./curation.ts')}> | undefined;
  const load = () => loading ??= (async () => {
    // Memory work after a chat reads and writes memory: it waits for the bundled memory too (prepare.ts).
    await (await import('./prepare.ts')).memorySeedSettled(daemon);
    const [bindings, module] = await Promise.all([loadBindings(), import('./curation.ts')]);
    return {bindings, curation: await module.memoryCuration(daemon, bindings), module};
  })().catch(error => {
    loading = undefined;
    throw error;
  });
  const preference = (bindings: Bindings, accountId: number) =>
    bindings.settings(accountId).get('memory') as {enabled: boolean; nightly: boolean};
  managedInterval(daemon, async () => {
    if (!loading) {
      const bindings = await loadBindings();
      for (const accountId of daemon.data.accounts.allAccountIds()) {
        const {enabled, nightly} = preference(bindings, accountId);
        if (await needsMemoryTick(enabled, nightly, daemon.data.paths.accountRoot(accountId))) {
          if (!daemon.shuttingDown) await (await load()).curation.tick();
          return;
        }
      }
      return;
    }
    await (await loading).curation.tick();
  }, TICK_MS);
  const unsubscribe = daemon.bus.on('session:event', async ({data}) => {
    const {accountId, sessionId, event} = data as {accountId: number; sessionId: string; event?: {type?: string}};
    if (event?.type !== 'agent_end' || daemon.shuttingDown) return;
    try {
      await writers.run(async () => {
        if (!loading && !preference(await loadBindings(), accountId).enabled) return;
        const {bindings, curation, module} = await load();
        await module.noteFinishedTurn(daemon, bindings, curation, accountId, sessionId);
      });
    } catch (error) {
      daemon.logger.warn('[Memory] A finished turn was not noted', {sessionId, error});
    }
  });
  daemon.boundary.registerProducerStop(() => unsubscribe());
}
