import type {DatabaseSync} from 'node:sqlite';
import {nativeBinding} from './native.ts';

export interface NativeBroker {
  assertBrokerOwner(): void;
  withBrokerSync<T>(fn: () => T): T;
  /** `fn` must answer a native Promise; a rejection always counts as unknown work. */
  withBrokerAwaited<T>(fn: () => Promise<T>): Promise<T>;
  closeBrokerWriteAdmission(): void;
  noteUntrackedBrokerWork(): void;
  captureSelectedBuiltinSession(accountId: number, sessionId: string, identity: Buffer): unknown;
}

const NATIVE_MEMBERS = ['assertBrokerOwner', 'withBrokerSync', 'withBrokerAwaited', 'closeBrokerWriteAdmission', 'noteUntrackedBrokerWork', 'captureSelectedBuiltinSession'] as const;

const refusal = (code: string) => Object.assign(new Error(code), {code});

/** The six functions, each an own data property holding a function, neither writable nor configurable. Undefined when
 * the process has no binding at all; a binding with any member missing or replaced refuses the start. */
export function nativeBroker(binding: Record<string, unknown> | undefined = nativeBinding()): NativeBroker | undefined {
  if (!binding) return undefined;
  const members: Record<string, (...args: never[]) => unknown> = {};
  for (const name of NATIVE_MEMBERS) {
    const descriptor = Object.getOwnPropertyDescriptor(binding, name);
    if (!descriptor || !('value' in descriptor) || descriptor.writable || descriptor.configurable || typeof descriptor.value !== 'function') throw refusal('AUX_BROKER_NATIVE_UNAVAILABLE');
    const member = descriptor.value as (...args: never[]) => unknown;
    members[name] = (...args) => member.call(binding, ...args);
  }
  return members as unknown as NativeBroker;
}

/** Outside Aux: the native half's refusals (closed admission, a Promise from a synchronous writer, a writer that
 * answers no Promise) without a host to own the home. Like the test binding, it cannot take a chat's lease. */
export function standInBroker(): NativeBroker & {readonly untracked: boolean} {
  let closed = false, untracked = false;
  const admit = (fn: unknown) => {
    if (typeof fn !== 'function') throw refusal('AUX_BROKER_OWNER_UNAVAILABLE');
    if (closed) throw refusal('AUX_BROKER_CLOSED');
  };
  return {
    assertBrokerOwner() {},
    withBrokerSync(fn) {
      admit(fn);
      const answer = fn();
      if (answer instanceof Promise) {
        untracked = true;
        throw refusal('AUX_BROKER_UNTRACKED_ASYNC');
      }
      return answer;
    },
    withBrokerAwaited(fn) {
      admit(fn);
      const answer = fn();
      if (!(answer instanceof Promise)) throw refusal('AUX_BROKER_EXPECTED_PROMISE');
      return answer.catch(error => {
        untracked = true;
        throw error;
      });
    },
    closeBrokerWriteAdmission() {
      closed = true;
    },
    noteUntrackedBrokerWork() {
      untracked = true;
    },
    captureSelectedBuiltinSession() {
      throw new Error('Actual selected account/session snapshot is required');
    },
    get untracked() {
      return untracked;
    },
  };
}

/** A known failure after an operation has settled. The caller gets the failure, and the broker can drain. */
const settledErrors = new WeakSet<object>();
export function markSettledBrokerError<E extends object>(error: E): E {
  settledErrors.add(error);
  return error;
}
export const isSettledBrokerError = (error: unknown): boolean => typeof error === 'object' && error !== null && settledErrors.has(error);

/** A browser action that was sent and got no answer (a timeout, a cancel nobody settled, an abort after the send): what it
 * may still be doing in the browser ends when the browser answers late or when the connection it went out on ends, since the
 * worker closes every task of a connection that is gone. `awaited` throws the error to its caller at once and holds the
 * operation until `ended`: not a failure remembered for the rest of the daemon's life (642's first quit: a notification
 * the worker never answered made the quit 91 s later unclean), and not work taken as finished while it may still run. */
const unanswered = new WeakMap<object, Promise<unknown>>();
export function holdUntilBrowserActionEnds<E extends object>(error: E, ended: Promise<unknown>): E {
  const earlier = unanswered.get(error);
  unanswered.set(error, earlier ? Promise.all([earlier, ended]) : ended);
  return error;
}
export const isHeldBrowserAction = (error: unknown) => typeof error === 'object' && error !== null && unanswered.has(error);

interface Closable {
  close(): unknown;
}
interface Stream {
  end(): unknown;
  once(event: 'close' | 'error', listener: (error?: unknown) => void): unknown;
}

export interface WriteBoundary {
  /** Refused once closing; otherwise the write runs in `withBrokerSync`. It does not assert ownership itself. */
  sync<T>(write: () => T): T;
  /** Ownership asserted, then the write runs in `withBrokerAwaited`, held as an operation until it settles. */
  awaited<T>(write: () => T | Promise<T>): Promise<T>;
  /** A connection made inside a lifetime that lasts until it closes; only `exec`, `prepare`, `close` and read-only `isOpen` are offered. */
  database(open: () => DatabaseSync): DatabaseSync;
  /** A stream the boundary ends at shutdown (the daily log). */
  logStream<S extends Stream>(open: () => S): S;
  /** A stream its writer ends itself; shutdown only waits for its `close`. */
  outputStream<S extends Stream>(open: () => S): S;
  /** A file watcher whose lifetime ends when its `close()` settles. */
  watcher<W extends Closable>(open: () => W): W;
  /** Something that starts work later: stopped first at shutdown. */
  registerProducerStop(stop: () => unknown): void;
  /** Request stage 4e, the account checks, each file log line. */
  assertOwner(): void;
  captureSelectedBuiltinSession(accountId: number, sessionId: string, identity: Buffer): unknown;
  beginShutdown(): Promise<void>;
  /** Native admission closed, alone. */
  close(): void;
  noteUntracked(): void;
}

export interface BoundaryCounts {
  producers: number; watchers: number; operations: number; databases: number; streams: number; lifetimes: number;
  operationFailure: boolean; lifetimeFailure: boolean;
}

const STATEMENT_METHODS = new Set(['run', 'get', 'all', 'iterate', 'columns', 'setReadBigInts', 'setReturnArrays', 'setAllowBareNamedParameters', 'setAllowUnknownNamedParameters']);

export function createWriteBoundary({native, diagnostic}: {
  /** The native broker; the stand-in when not given. */
  native?: NativeBroker | undefined;
  /** Each close stage, `broker.<stage>.start|.settled`, with what is still open. */
  diagnostic?: ((label: string, counts: BoundaryCounts) => void) | undefined;
} = {}): WriteBoundary {
  const broker = native ?? standInBroker();
  let stopping = false, closing = false, shutdown: Promise<void> | undefined;
  const producers = new Set<() => unknown>(), watchers = new Set<Closable>(), operations = new Set<Promise<unknown>>();
  const databases = new Set<{close(): unknown}>(), streams = new Map<Stream, {endOnShutdown: boolean; closed: Promise<void>}>(), lifetimes = new Set<Promise<unknown>>();
  let operationFailure: {error: unknown} | undefined, lifetimeFailure: {error: unknown} | undefined;

  const admit = () => {
    if (closing) throw refusal('AUX_BROKER_CLOSED');
    broker.assertBrokerOwner();
  };
  const admitNew = () => {
    if (stopping) throw refusal('AUX_BROKER_CLOSED');
    admit();
  };
  const sync = <T>(write: () => T): T => {
    if (closing) throw refusal('AUX_BROKER_CLOSED');
    return broker.withBrokerSync(write);
  };
  /** A promise the native side holds as admitted work until `end` is called. */
  const lifetime = () => {
    let end!: (error?: unknown) => void;
    const held = broker.withBrokerAwaited(() => new Promise<void>((resolve, reject) => {
      end = error => error === undefined ? resolve() : reject(error);
    }));
    const tracked = held.then(() => {}, error => {
      lifetimeFailure ??= {error};
    });
    lifetimes.add(tracked);
    void tracked.then(() => lifetimes.delete(tracked));
    return {end, held};
  };
  const counts = (): BoundaryCounts => ({producers: producers.size, watchers: watchers.size, operations: operations.size, databases: databases.size, streams: streams.size,
    lifetimes: lifetimes.size, operationFailure: Boolean(operationFailure), lifetimeFailure: Boolean(lifetimeFailure)});
  const stage = async (name: string, work: () => unknown) => {
    diagnostic?.(`broker.${name}.start`, counts());
    await work();
    diagnostic?.(`broker.${name}.settled`, counts());
  };

  const unreviewed = () => {
    throw refusal('AUX_BROKER_SQLITE_METHOD_UNREVIEWED');
  };
  const iteratorProxy = (iterator: Iterator<unknown>) => {
    const raw = iterator as unknown as Record<string, ((...args: unknown[]) => unknown) | undefined>;
    let nextFn: ((...args: unknown[]) => unknown) | undefined;
    let returnFn: ((...args: unknown[]) => unknown) | undefined;
    let throwFn: ((...args: unknown[]) => unknown) | undefined;
    const self = function (this: unknown) { return this; };
    return new Proxy(iterator, {
      get(target, key) {
        if (key === Symbol.iterator) return self;
        if (key === 'next') return nextFn ??= (...args: unknown[]) => sync(() => raw.next!.apply(target, args));
        if (key === 'return') return returnFn ??= (...args: unknown[]) => sync(() => raw.return!.apply(target, args));
        if (key === 'throw') return throwFn ??= (...args: unknown[]) => sync(() => raw.throw!.apply(target, args));
        return unreviewed();
      },
    });
  };
  const statementProxy = (statement: object) => {
    const bound: Record<string, ((...args: unknown[]) => unknown) | undefined> = Object.create(null);
    return new Proxy(statement, {
      get(target, key) {
        if (typeof key !== 'string' || !STATEMENT_METHODS.has(key)) return unreviewed();
        let wrapped = bound[key];
        if (!wrapped) {
          const method = (target as Record<string, (...args: unknown[]) => unknown>)[key]!;
          wrapped = key === 'iterate'
            ? (...args: unknown[]) => iteratorProxy(sync(() => method.apply(target, args)) as Iterator<unknown>)
            : (...args: unknown[]) => sync(() => method.apply(target, args));
          bound[key] = wrapped;
        }
        return wrapped;
      },
    });
  };

  return {
    sync,
    awaited<T>(write: () => T | Promise<T>): Promise<T> {
      admit();
      let settledError: {error: unknown} | undefined, tellNow!: (error: unknown) => void;
      // The caller of an unanswered browser action is told while the operation is still held.
      const told = new Promise<never>((_, reject) => { tellNow = reject; });
      told.catch(() => {});
      const operation = broker.withBrokerAwaited(async () => {
        try {
          return await write();
        } catch (error) {
          // A browser-settled error is a known outcome: the native side sees the work complete. So is work the stop itself
          // ended (shutdown's abort reason carries AUX_BACKGROUND_ADMISSION_CLOSED; a refused admission is an Error whose
          // message is it: background.ts), and a browser action the daemon refused before sending (AUX_BROWSER_ACTION_UNAVAILABLE,
          // bound-actions.ts: no window, the task changed or closed), or the next quit fails (the dev-ui-186 host run).
          const {code, message} = (error ?? {}) as {code?: unknown; message?: unknown};
          if (isSettledBrokerError(error) || code === 'AUX_BROWSER_ACTION_UNAVAILABLE' || [code, message].includes('AUX_BACKGROUND_ADMISSION_CLOSED')) {
            settledError = {error};
            return undefined as T;
          }
          const ended = error && typeof error === 'object' ? unanswered.get(error) : undefined;
          if (ended) {
            settledError = {error};
            tellNow(error);
            await ended.catch(() => {});
            return undefined as T;
          }
          throw error;
        }
      });
      const tracked = operation.then(() => {}, error => {
        operationFailure ??= {error};
      });
      operations.add(tracked);
      void tracked.then(() => operations.delete(tracked));
      return Promise.race([told, operation.then(value => {
        if (settledError) throw settledError.error;
        return value;
      })]);
    },
    database(open) {
      admitNew();
      const {end} = lifetime();
      let raw: DatabaseSync;
      try {
        raw = open();
      } catch (error) {
        end(error);
        throw error;
      }
      if (!raw || typeof raw !== 'object') {
        const error = refusal('AUX_BROKER_DATABASE_CONSTRUCTION_FAILED');
        end(error);
        throw error;
      }
      // Closed once: the close sequence may have closed it before its owner does.
      let isOpen = true;
      const close = () => {
        if (!isOpen) return;
        isOpen = false;
        databases.delete(entry);
        try {
          broker.withBrokerSync(() => raw.close());
        } catch (error) {
          end(error);
          throw error;
        }
        end();
      };
      const entry = {close};
      databases.add(entry);
      const execFn = (sql: string) => (admit(), sync(() => raw.exec(sql)));
      const prepareFn = (sql: string) => (admit(), statementProxy(sync(() => raw.prepare(sql))));
      return new Proxy(raw, {
        get(target, key) {
          if (key === 'close') return close;
          if (key === 'exec') return execFn;
          if (key === 'prepare') return prepareFn;
          if (key === 'isOpen') return isOpen && target.isOpen !== false;
          return unreviewed();
        },
      });
    },
    logStream<S extends Stream>(open: () => S) {
      return openStream(open, true, 'AUX_BROKER_LOG_CONSTRUCTION_FAILED');
    },
    outputStream<S extends Stream>(open: () => S) {
      return openStream(open, false, 'AUX_BROKER_LOG_CONSTRUCTION_FAILED');
    },
    watcher<W extends Closable>(open: () => W) {
      admitNew();
      const {end} = lifetime();
      let made: W;
      try {
        made = open();
      } catch (error) {
        end(error);
        throw error;
      }
      if (!made || typeof made.close !== 'function') {
        const error = refusal('AUX_BROKER_WATCH_CONSTRUCTION_FAILED');
        end(error);
        throw error;
      }
      const closeWatcher = made.close.bind(made);
      let closed: Promise<void> | undefined;
      made.close = () => closed ??= Promise.resolve().then(closeWatcher).then(() => {
        watchers.delete(made);
        end();
      }, error => {
        watchers.delete(made);
        end(error);
        throw error;
      });
      watchers.add(made);
      return made;
    },
    registerProducerStop(stop) {
      admitNew();
      producers.add(stop);
    },
    assertOwner: admit,
    captureSelectedBuiltinSession(accountId, sessionId, identity) {
      admit();
      return broker.captureSelectedBuiltinSession(accountId, sessionId, identity);
    },
    beginShutdown() {
      return shutdown ??= (async () => {
        let failure: {error: unknown} | undefined, untracked = false;
        const settle = async (work: Iterable<unknown>) => {
          for (const outcome of await Promise.allSettled(work)) {
            if (outcome.status === 'rejected') {
              failure ??= {error: outcome.reason};
              untracked = true;
            }
          }
        };
        // 1. Nothing new is registered; every producer stops (a timeout is never taken as finished).
        stopping = true;
        await stage('producers', () => settle([...producers].map(stop => Promise.resolve().then(stop))));
        // 2. Nothing new is admitted; the watchers close.
        closing = true;
        await stage('watchers', () => settle([...watchers].map(watcher => Promise.resolve().then(() => watcher.close()))));
        // 3. Every awaited write in flight finishes.
        await stage('operations', () => Promise.all([...operations]));
        // 4. Anything that rejected may have left work behind.
        if (operationFailure) failure ??= operationFailure;
        if (untracked || operationFailure) broker.noteUntrackedBrokerWork();
        // 5. Every database still open closes (SQLite's own close checkpoints the write-ahead log).
        await stage('databases', () => {
          for (const database of [...databases]) {
            try {
              database.close();
            } catch (error) {
              failure ??= {error};
            }
          }
        });
        // 6. Log streams end; every stream's close is waited for.
        await stage('streams', async () => {
          for (const [stream, {endOnShutdown}] of streams) {
            if (!endOnShutdown) continue;
            try {
              stream.end();
            } catch (error) {
              broker.noteUntrackedBrokerWork();
              failure ??= {error};
              streams.delete(stream);
            }
          }
          await Promise.allSettled([...streams.values()].map(({closed}) => closed));
        });
        // 7. Every lifetime: connections, streams, watchers.
        await stage('lifetimes', () => Promise.all([...lifetimes]));
        if (lifetimeFailure) failure ??= lifetimeFailure;
        // 8. Native admission closes.
        await stage('admission', () => broker.closeBrokerWriteAdmission());
        // 9. The first failure, if any.
        if (failure) throw failure.error;
      })();
    },
    close() {
      broker.closeBrokerWriteAdmission();
    },
    noteUntracked() {
      broker.noteUntrackedBrokerWork();
    },
  };

  function openStream<S extends Stream>(open: () => S, endOnShutdown: boolean, failureCode: string): S {
    admitNew();
    const {end, held} = lifetime();
    let stream: S;
    try {
      stream = open();
    } catch (error) {
      end(error);
      throw error;
    }
    if (!stream || typeof stream.once !== 'function' || typeof stream.end !== 'function') {
      const error = refusal(failureCode);
      end(error);
      throw error;
    }
    let failed: unknown;
    stream.once('error', error => { failed = error ?? new Error('stream error'); });
    stream.once('close', () => {
      streams.delete(stream);
      end(failed);
    });
    streams.set(stream, {endOnShutdown, closed: held.then(() => {}, () => {})});
    return stream;
  }
}
