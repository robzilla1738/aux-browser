
/** What `acquire` gives: dispose it (or call `release`) to give the slot back. Doing so twice is harmless. */
export interface Slot {
  release(): void;
  [Symbol.dispose](): void;
}

type Waiter = {grant: () => void; signal?: AbortSignal | undefined; onAbort?: () => void};

/** A counting semaphore that serves waiters in arrival order. */
export class Semaphore {
  readonly capacity: number;
  #held = 0;
  readonly #waiting: Waiter[] = [];

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError('Semaphore capacity must be an integer >= 1');
    this.capacity = capacity;
  }

  get available(): number {
    return this.capacity - this.#held;
  }

  /** Resolves when a slot is free. Rejects with an AbortError if `signal` is, or becomes, aborted while waiting. */
  acquire(signal?: AbortSignal): Promise<Slot> {
    const aborted = () => Object.assign(new Error('Operation aborted'), {name: 'AbortError'});
    if (signal?.aborted) return Promise.reject(aborted());
    if (this.#held < this.capacity) {
      this.#held++;
      return Promise.resolve(this.#slot());
    }
    return new Promise((resolve, reject) => {
      const entry: Waiter = {grant: () => resolve(this.#slot()), signal};
      if (signal) {
        entry.onAbort = () => {
          this.#waiting.splice(this.#waiting.indexOf(entry), 1);
          reject(aborted());
        };
        signal.addEventListener('abort', entry.onAbort, {once: true});
      }
      this.#waiting.push(entry);
    });
  }

  /** Hands the slot to the oldest waiter, or returns it to the pool. */
  release(): void {
    const next = this.#waiting.shift();
    if (!next) {
      this.#held = Math.max(0, this.#held - 1);
      return;
    }
    if (next.onAbort) next.signal?.removeEventListener('abort', next.onAbort);
    next.grant();
  }

  #slot(): Slot {
    let done = false;
    const release = () => {
      if (done) return;
      done = true;
      this.release();
    };
    return {release, [Symbol.dispose]: release};
  }
}

export interface Runs {
  readonly semaphore: Semaphore;
  readonly capacity: number;
  readonly available: number;
  readonly runningSessionCount: number;
  acquire(signal?: AbortSignal): Promise<Slot>;
  /** Marks a chat as running until the returned function is called. */
  running(sessionId: string): () => void;
}

export function createRuns(capacity: number): Runs {
  const semaphore = new Semaphore(capacity), sessions = new Map<string, number>();
  return {
    semaphore, capacity,
    get available() { return semaphore.available; },
    get runningSessionCount() { return sessions.size; },
    acquire: signal => semaphore.acquire(signal),
    running(sessionId) {
      sessions.set(sessionId, (sessions.get(sessionId) ?? 0) + 1);
      let done = false;
      return () => {
        if (done) return;
        done = true;
        const count = (sessions.get(sessionId) ?? 1) - 1;
        if (count > 0) sessions.set(sessionId, count);
        else sessions.delete(sessionId);
      };
    },
  };
}
