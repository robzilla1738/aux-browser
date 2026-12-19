// What the worker must remember across its own restarts. A service worker is stopped when idle, so nothing
// here is kept only in a variable: each slot is one key of chrome.storage.session (shared by the worker's
// lifetimes, gone when the browser quits, never written to disk), read once on first use after a wake.
//
// Changes to one slot are applied one at a time, so two handlers cannot lose each other's write.
import type {Lease} from './lease.ts';
import type {StorageArea} from './chrome.ts';

export type Slot<Value> = {
  read(): Promise<Value>;
  /** Applies `change` to the current value and stores the result; returning the same object stores nothing. */
  update(change: (value: Value) => Value): Promise<Value>;
};

export type WorkerState = {slot<Value>(name: string, initial: Value): Slot<Value>};

/** The storage key of a slot. Session-only names of Aux's worker; not one of the supplied formats. */
export const slotKey = (name: string) => `aux.worker.${name}.v1`;

export function createState(session: StorageArea, lease: Lease): WorkerState {
  return {
    slot<Value>(name: string, initial: Value): Slot<Value> {
      const key = slotKey(name);
      let loaded: Promise<Value> | undefined;
      let queue: Promise<unknown> = Promise.resolve();
      const read = () => {
        if (!loaded) {
          const pending = session.get(key).then(
            stored => (key in stored ? (stored[key] as Value) : initial),
            error => {
              if (loaded === pending) loaded = undefined;
              throw error;
            },
          );
          loaded = pending;
        }
        return loaded;
      };
      return {
        read,
        update(change) {
          const done = queue.then(async () => {
            const before = await read();
            const after = change(before);
            if (after === before) return before;
            await lease.physical('chrome-session-set', () => session.set({[key]: after}));
            loaded = Promise.resolve(after);
            return after;
          });
          queue = done.catch(() => {});
          return done;
        },
      };
    },
  };
}

/** A record keyed by tab id with one entry set. */
export const withEntry = <Entry>(record: Record<string, Entry>, id: number, entry: Entry): Record<string, Entry> => ({...record, [id]: entry});

/** The record without one entry; the same object when the entry is absent, so nothing is stored. */
export function withoutEntry<Entry>(record: Record<string, Entry>, id: number): Record<string, Entry> {
  if (!(id in record)) return record;
  const {[id]: _, ...rest} = record;
  return rest;
}
