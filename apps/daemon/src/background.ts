import type {Daemon} from './daemon.ts';
import {isSettledBrokerError} from './boundary.ts';
import {managedProducers} from './lifecycle/producers.ts';

/** The refusal once shutdown has begun: a plain Error whose message is the code, which callers test for. */
export const BACKGROUND_CLOSED = 'AUX_BACKGROUND_ADMISSION_CLOSED';
export const shuttingDown = () => Object.assign(new Error('Aux is shutting down'), {code: BACKGROUND_CLOSED});
/** Work that ended because the stop ended it (aborted with `shuttingDown`, or refused admission) settled as asked: it is
 * not a failure of the stop. A model call the stop aborted is the usual case (memory's read of a quiet chat at quit). */
export const endedByStop = (error: unknown) => (error as {code?: unknown})?.code === BACKGROUND_CLOSED || (error as Error)?.message === BACKGROUND_CLOSED;

export interface BackgroundWriters {
  /** Runs `work` as admitted background work, or refuses once shutdown has begun. */
  run<T>(work: () => Promise<T>): Promise<T>;
  /** Clean-up that must still happen while closing (disposing a chat): never refused, always waited for. */
  cleanup<T>(work: () => Promise<T>): Promise<T>;
  /** Aborts `controller` at shutdown; call the answer when the work is done. Refused once stopping. */
  aborter(controller: AbortController): () => void;
  /** An agent run to abort at shutdown; call the answer when it is done. Refused once stopping. */
  agent(agent: {abort(): unknown}): () => void;
  /** Throws once shutdown has begun. */
  assertOpen(): void;
  stop(): Promise<void>;
}

const writers = new WeakMap<Daemon, BackgroundWriters>();

export function backgroundWriters(daemon: Daemon): BackgroundWriters {
  let made = writers.get(daemon);
  if (made) return made;
  let closed = false;
  const running = new Set<Promise<unknown>>(), controllers = new Set<AbortController>(), agents = new Set<{abort(): unknown}>(), failures: unknown[] = [];
  // A failure counts against the stop only for work it waits for: earlier ones were their callers'.
  const track = <T>(work: Promise<T>) => {
    const settled = work.then(() => {}, error => void (closed && !endedByStop(error) && !isSettledBrokerError(error) && failures.push(error)));
    running.add(settled);
    void settled.then(() => running.delete(settled));
    return work;
  };
  const assertOpen = () => {
    if (closed || daemon.shuttingDown) throw new Error(BACKGROUND_CLOSED);
  };
  made = {
    run: work => {
      assertOpen();
      daemon.boundary.assertOwner();
      return track(daemon.boundary.awaited(work));
    },
    cleanup: work => track(daemon.boundary.awaited(work)),
    aborter(controller) {
      assertOpen();
      controllers.add(controller);
      return () => void controllers.delete(controller);
    },
    agent(agent) {
      assertOpen();
      agents.add(agent);
      return () => void agents.delete(agent);
    },
    assertOpen,
    stop() {
      if (stopped) return stopped;
      closed = true;
      const producers = managedProducers(daemon).stop().catch(error => void failures.push(error));
      for (const controller of controllers) controller.abort(shuttingDown());
      for (const agent of agents) {
        try {
          void Promise.resolve(agent.abort()).catch(error => void failures.push(error));
        } catch (error) {
          failures.push(error);
        }
      }
      // Work registered while this waits is waited for too.
      return stopped = (async () => {
        await producers;
        while (running.size) await Promise.all([...running]);
        if (failures.length) {
          // The rejection reaches the shutdown log only as `[errors]: [Array]`: each failure is named here.
          for (const error of failures) daemon.logger.warn('[Background] work did not settle at shutdown', {name: (error as Error)?.name, message: (error as Error)?.message ?? String(error), at: (error as Error)?.stack?.split('\n')[1]?.trim()});
          daemon.boundary.noteUntracked();
          throw new AggregateError(failures, 'Aux background work did not settle successfully');
        }
      })();
    },
  };
  let stopped: Promise<void> | undefined;
  writers.set(daemon, made);
  daemon.onStop('background', () => made!.stop());
  daemon.boundary.registerProducerStop(() => made!.stop());
  return made;
}

/** `tick` every `ms` until shutdown, never two at once; shutdown waits for a tick in progress. */
export function managedInterval(daemon: Daemon, tick: () => unknown, ms: number): void {
  let current: Promise<unknown> | undefined;
  const timer = setInterval(() => {
    if (current || daemon.shuttingDown) return;
    current = Promise.resolve().then(tick).catch(error => daemon.logger.warn('A background check failed', {error})).finally(() => { current = undefined; });
  }, ms);
  timer.unref();
  daemon.boundary.registerProducerStop(async () => {
    clearInterval(timer);
    await current;
  });
}
