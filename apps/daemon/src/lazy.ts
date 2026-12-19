// Parts of the daemon that load on first use. Each is named, and the daemon records which ones were
// asked for before it reported ready: the start-up check (scripts/startup.mjs) fails if any was.

const loaded: {name: string; atMs: number}[] = [];

/** Wraps a dynamic import so it runs once, and its first use is recorded under `name`. */
export function lazy<T>(name: string, load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => pending ??= (loaded.push({name, atMs: Math.round(performance.now())}), load()).catch(error => {
    pending = undefined;
    throw error;
  });
}

/** The lazy parts used so far, in order, with the process time each was first asked for. */
export const lazyLoads = (): readonly {name: string; atMs: number}[] => loaded.slice();
