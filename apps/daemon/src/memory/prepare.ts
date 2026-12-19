import path from 'node:path';
import type {Daemon} from '../daemon.ts';
import {nativeBinding} from '../native.ts';
import {startupLogLine} from '../startup/log.ts';
import type {HelperFiles} from './helper-process.ts';
import {MemorySearchUnavailableError} from './manager.ts';

/** Set by the line the build writes after the record (build.mjs), so a part loaded on demand can read it. */
const RECORD_KEY = Symbol.for('aux.memorySeed');
export const bundledSeedRecord = (): unknown => (globalThis as Record<symbol, unknown>)[RECORD_KEY];

const stopped = () => Object.assign(new Error('The memory seed was stopped.'), {code: 'AUX_MEMORY_SEED_STOPPED'});
type Seed = {roots: string; run: Promise<HelperFiles>; done?: HelperFiles | null; failure?: string};
const seeds = new WeakMap<Daemon, Seed>();
/** A seed expected but not started yet (its starter runs after ready or on first memory demand): callers wait for it to begin. */
const begun = new WeakMap<Daemon, {promise: Promise<void>; resolve(): void; cancel(): void}>();
const beginning = (daemon: Daemon) => {
  let held = begun.get(daemon);
  if (!held) {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    let settled = false;
    const promise = new Promise<void>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    // Prevent unhandledRejection when shutdown cancels an unawaited waiter handle.
    promise.catch(() => {});
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const cancel = () => {
      if (settled) return;
      settled = true;
      reject(stopped());
    };
    begun.set(daemon, held = {promise, resolve: finish, cancel});
    daemon.onStop?.('background', cancel);
    daemon.boundary?.registerProducerStop?.(cancel);
  }
  return held;
};

/** The bundle's `memory-distribution`, from the entry's folder (`<daemon resources>/node-development`). */
export const bundledSource = (entryFile: string) => path.resolve(path.dirname(entryFile), '..', '../../../../../memory-distribution');

/** Seeds once per process; a second call shares the run, unless the roots changed, which is refused. */
export function prepareBundledMemory(daemon: Daemon, {source, record = bundledSeedRecord(), startupLog = startupLogLine}: {source: string; record?: unknown; startupLog?: (line: string) => void}): Promise<HelperFiles> {
  const roots = `${daemon.config.controlHome}\0${daemon.config.taskHome}`, held = seeds.get(daemon);
  if (held) {
    if (held.roots !== roots) return Promise.reject(new Error('Aux memory seed generation changed'));
    return held.run;
  }
  let isStopped = daemon.shuttingDown;
  const check = () => {
    if (isStopped) throw stopped();
    daemon.boundary.assertOwner();
    if (`${daemon.config.controlHome}\0${daemon.config.taskHome}` !== roots) throw new Error('Aux memory seed owner changed');
  };
  // A stop is a known end, not work of unknown outcome: it settles inside the boundary and is thrown after it.
  const seeded = daemon.boundary.awaited(async (): Promise<{files: HelperFiles} | {stop: Error}> => {
    const {seedBundledMemory, seededHelper, checkRecord} = await import('./seed.ts');
    try {
      const result = await seedBundledMemory({source, home: daemon.config.taskHome, record, check});
      daemon.logger.info('[Memory] bundled memory seeded', {published: result.published, retained: result.retained});
      return {files: await seededHelper(daemon.config.taskHome, checkRecord(record))};
    } catch (error) {
      // A stop, or a refusal before anything was written (the bundle does not match its record), is a known end: it
      // settles inside the boundary and is thrown after it, so quitting is not held as for work of unknown outcome.
      if ((error as {code?: string}).code === 'AUX_MEMORY_SEED_STOPPED' || (error as {nothingWritten?: boolean}).nothingWritten) return {stop: error as Error};
      throw error;
    }
  });
  const entry: Seed = {roots, run: seeded.then(outcome => {
    if ('stop' in outcome) throw outcome.stop;
    return outcome.files;
  })};
  entry.run.then(files => { entry.done = files; }, error => {
    entry.done = null;
    entry.failure = error instanceof Error ? error.message : String(error);
    if ((error as {code?: string}).code === 'AUX_MEMORY_SEED_STOPPED') return;
    daemon.logger.error('[Memory] the bundled memory could not be seeded', {error});
    startupLog(`memory seed failed: ${entry.failure}`);
  });
  seeds.set(daemon, entry);
  beginning(daemon).resolve();
  daemon.boundary.registerProducerStop(async () => {
    isStopped = true;
    await entry.run.catch(() => {});
  });
  return entry.run;
}

/** The seeded helper for the memory index: its files; `'preparing'` while the seed runs or is expected; `{error}` when it
 * failed; undefined when no seed runs here (tests, a daemon started by hand). */
export function seededMemoryHelper(daemon: Daemon, expectSeed = !!nativeBinding()): HelperFiles | 'preparing' | {error: string} | undefined {
  const held = seeds.get(daemon);
  if (!held) return expectSeed ? 'preparing' : undefined;
  if (held.done === undefined) return 'preparing';
  return held.done ?? {error: unavailable(held.failure)};
}

const unavailable = (cause: string | undefined) => `Memory is unavailable: the bundled memory could not be prepared (${(cause ?? 'unknown cause').replace(/\.$/, '')}).`;

/**
 * Waits until the bundled memory is ready (every memory read and write, first). Resolves at once where no seed runs; inside
 * Aux it waits for the seed to begin and then to settle, and refuses with the cause when it failed.
 */
export async function memorySeedSettled(daemon: Daemon, expectSeed = !!nativeBinding()): Promise<void> {
  let held = seeds.get(daemon);
  if (!held) {
    if (!expectSeed) return;
    if (daemon.shuttingDown) throw new MemorySearchUnavailableError(unavailable(stopped().message));
    daemon.startMemorySeed?.();
    held = seeds.get(daemon);
    if (!held) {
      try {
        await beginning(daemon).promise;
      } catch (error) {
        throw new MemorySearchUnavailableError(unavailable(error instanceof Error ? error.message : String(error)));
      }
      held = seeds.get(daemon);
      if (!held) throw new MemorySearchUnavailableError(unavailable(stopped().message));
    }
  }
  try {
    await held.run;
  } catch {
    throw new MemorySearchUnavailableError(unavailable(held.failure));
  }
}
