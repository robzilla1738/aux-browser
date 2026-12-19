import type {Daemon} from '../daemon.ts';

export const MANAGED_PRODUCER_CLOSED = 'AUX_MANAGED_PRODUCER_CLOSED';

export interface ManagedProducers {
  /** Runs `work` inside the boundary's `awaited`, kept until it settles; refused once the set or the daemon is closing.
   * A failure of the work itself is the caller's. */
  run<T>(work: () => T | Promise<T>): Promise<T>;
  settled<T>(work: () => T | Promise<T>): Promise<T>;
  /** `work` after `ms` (and every `ms` with `repeat`); a firing once closing is skipped. Answers its cancel. */
  timer(work: () => unknown, ms: number, repeat?: boolean): () => void;
  /** `register(listener)` answers the unsubscribe; each event, unless closing, runs `work` with it. Answers the cancel. */
  subscribe<E>(register: (listener: (event: E) => void) => () => void, work: (event: E) => unknown): () => void;
  /** True once stopping. */
  readonly closing: boolean;
  stop(): Promise<void>;
}

const made = new WeakMap<Daemon, ManagedProducers>();

export function managedProducers(daemon: Daemon): ManagedProducers {
  let set = made.get(daemon);
  if (set) return set;
  let closing = false, stopped: Promise<void> | undefined;
  const admitted = new Set<Promise<unknown>>(), cancels = new Set<() => void>();
  const refuseIfClosing = () => {
    if (closing || daemon.shuttingDown) throw new Error(MANAGED_PRODUCER_CLOSED);
  };
  const failures: unknown[] = [];
  const run = <T>(work: () => T | Promise<T>): Promise<T> => {
    refuseIfClosing();
    const done = daemon.boundary.awaited(work);
    // A failure counts against the stop only for work it waits for: earlier ones were their callers'.
    const kept = done.then(() => {}, error => void (closing && failures.push(error))).finally(() => admitted.delete(kept));
    admitted.add(kept);
    return done;
  };
  /** A firing or an event: skipped once closing, else admitted work whose failure is logged. */
  const fire = (work: () => unknown) => {
    if (closing || daemon.shuttingDown) return;
    void run(work).catch(error => daemon.logger.warn('[Lifecycle] Background work failed', {error}));
  };
  const keep = (cancel: () => void) => {
    const once = () => {
      cancels.delete(once);
      cancel();
    };
    cancels.add(once);
    return once;
  };
  set = {
    run,
    async settled(work) {
      const outcome = await run(async () => {
        try {
          return {value: await work()};
        } catch (error) {
          return {error};
        }
      });
      if ('error' in outcome) throw outcome.error;
      return outcome.value;
    },
    timer(work, ms, repeat = false) {
      refuseIfClosing();
      if (repeat) {
        const timer = setInterval(() => fire(work), ms);
        timer.unref();
        return keep(() => clearInterval(timer));
      }
      // A one-shot timer forgets itself when it fires.
      const timer = setTimeout(() => {
        cancel();
        fire(work);
      }, ms);
      timer.unref();
      const cancel = keep(() => clearTimeout(timer));
      return cancel;
    },
    subscribe(register, work) {
      refuseIfClosing();
      return keep(register(event => fire(() => work(event))));
    },
    get closing() {
      return closing;
    },
    stop() {
      return stopped ??= (async () => {
        closing = true;
        for (const cancel of [...cancels]) cancel();
        // Admitted work may admit no more (the set is closing), but waiting repeats until nothing is left.
        while (admitted.size) await Promise.all([...admitted]);
        if (failures.length) throw new AggregateError(failures, 'Aux managed producers did not settle');
      })();
    },
  };
  made.set(daemon, set);
  daemon.onStop('intervals', () => set.stop());
  daemon.boundary.registerProducerStop(() => set.stop());
  return set;
}
