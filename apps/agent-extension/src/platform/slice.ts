// One piece of a page's state with its own listeners, so a component can follow that piece alone
// (React's useSyncExternalStore takes `subscribe` and `get` as they are).

export type Slice<Value> = {get(): Value; subscribe(listener: () => void): () => void};

export function slice<Value>(initial: Value) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    set(next: Value) {
      if (next === value) return;
      value = next;
      for (const listener of listeners) listener();
    },
  };
}
