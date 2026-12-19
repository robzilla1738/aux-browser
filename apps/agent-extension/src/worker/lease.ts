
export const LEASE_FORMAT = 'aux.ui-background-writer-lease.v1';
const DEFERRED_LIMIT = 4096;
const REPLY_LIMIT_BYTES = 65_536;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OPERATIONS = ['prepare', 'read', 'validate', 'release'] as const;
const SELECTORS = new Set(['requestId', 'operation', 'leaseId', 'revision']);

type Phase = 'open' | 'preparing' | 'held';
type Held = {id: string; requestId: string; revision: number | null; phase: 'preparing' | 'held'};
type Deferred = {kind: string; start(): void};

export type LeaseReport = {
  format: typeof LEASE_FORMAT;
  ok: boolean;
  retained: boolean;
  requestId: string | null;
  leaseId: string | null;
  revision: number | null;
  phase: Phase;
  closed: boolean;
  pendingCount: number;
  deferredCount: number;
  pendingKinds: Record<string, number>;
  unknownKinds: string[];
  released: boolean;
  error?: string;
  attemptState?: 'not-started';
  noLeaseCreated?: true;
  resumedCount?: number;
};

export type Lease = {
  /** A call that changes the browser or the daemon. Runs at once and is counted, unless a lease is held. */
  physical<Result>(kind: string, work: () => Promise<Result>): Promise<Result>;
  producer<Args, Result>(kind: string, args: Args, work: (args: Args) => Promise<Result>): Promise<Result>;
  /** Something happened that may have written without being counted: the lease cannot report `closed`. */
  noteUnknown(kind: string): void;
  /** Answers one request of chrome.auxBrowserPreferences.onUiMigrationWorkerControl. */
  control(request: unknown): Promise<LeaseReport>;
  /** The reply's JSON, cut to an error report when it would pass the browser's limit. */
  encode(report: LeaseReport): string;
};

export type LeaseOptions = {
  uuid(): string;
  /** False outside a service worker, where `prepare` is refused. */
  isServiceWorker: boolean;
  /** The worker's own inspection of its producers; `closed` needs it to pass. */
  inspect?(): boolean;
};

export function createLease({uuid, isServiceWorker, inspect = () => true}: LeaseOptions): Lease {
  // The inspection reports by throwing or by answering false; either keeps the report from `closed`.
  const isSound = () => {
    try {
      return inspect() !== false;
    } catch {
      return false;
    }
  };
  let lease: Held | undefined;
  let revision = 0;
  const pending = new Map<string, number>();
  const unknown = new Set<string>();
  const deferred: Deferred[] = [];
  let whenSettled: (() => void)[] = [];

  const pendingCount = () => [...pending.values()].reduce((sum, count) => sum + count, 0);

  function count(kind: string, by: 1 | -1) {
    revision++;
    const next = (pending.get(kind) ?? 0) + by;
    if (next > 0) pending.set(kind, next);
    else pending.delete(kind);
    if (pendingCount() === 0) for (const settled of whenSettled.splice(0)) settled();
  }

  function noteUnknown(kind: string) {
    // Only a lease can be spoiled; with none, there is nothing to report on.
    if (!lease) return;
    revision++;
    unknown.add(kind);
  }

  async function run<Result>(kind: string, work: () => Promise<Result>): Promise<Result> {
    count(kind, 1);
    try {
      return await work();
    } catch (failure) {
      // A write that failed may still have taken effect.
      noteUnknown(kind);
      throw failure;
    } finally {
      count(kind, -1);
    }
  }

  function putAside<Result>(kind: string, start: () => Promise<Result>): Promise<Result> {
    if (deferred.length >= DEFERRED_LIMIT) {
      noteUnknown(kind);
      return Promise.reject(new Error('Too much work is waiting for the worker lease.'));
    }
    return new Promise((resolve, reject) => deferred.push({kind, start: () => start().then(resolve, reject)}));
  }

  function report(extra: Partial<LeaseReport> = {}): LeaseReport {
    const closed = lease?.phase === 'held' && lease.revision === revision && pendingCount() === 0 && unknown.size === 0 && isSound();
    return {
      format: LEASE_FORMAT,
      ok: closed,
      retained: lease !== undefined,
      requestId: lease?.requestId ?? null,
      leaseId: lease?.id ?? null,
      revision: lease?.revision ?? null,
      phase: lease?.phase ?? 'open',
      closed,
      pendingCount: pendingCount(),
      deferredCount: deferred.length,
      pendingKinds: Object.fromEntries(pending),
      unknownKinds: [...unknown].sort(),
      released: false,
      ...extra,
    };
  }

  const refusal = (error: string): LeaseReport => report({ok: false, closed: false, error, ...(lease ? {} : {attemptState: 'not-started' as const, noLeaseCreated: true as const})});

  async function prepare(requestId: string): Promise<LeaseReport> {
    if (!isServiceWorker) return refusal('A worker lease can be prepared only in the service worker');
    if (lease && lease.requestId !== requestId) return refusal('Another worker lease is already retained');
    if (!lease) {
      const made: Held = (lease = {id: uuid(), requestId, revision: null, phase: 'preparing'});
      // No timer cuts this short: the lease is held only once every counted write has settled.
      if (pendingCount() > 0) await new Promise<void>(resolve => whenSettled.push(resolve));
      if (lease === made) {
        made.phase = 'held';
        made.revision = revision;
      }
    }
    return report();
  }

  function release(leaseId: string | undefined): LeaseReport {
    if (!lease || lease.id !== leaseId) return refusal('Worker lease changed');
    const released = lease;
    lease = undefined;
    unknown.clear();
    const resumed = deferred.splice(0);
    for (const work of resumed) work.start();
    return report({ok: true, released: true, requestId: released.requestId, leaseId: released.id, revision: released.revision, resumedCount: resumed.length, closed: false});
  }

  return {
    physical(kind, work) {
      return lease?.phase === 'held' ? putAside(kind, () => run(kind, work)) : run(kind, work);
    },
    producer(kind, args, work) {
      if (!lease) return work(args);
      let copy: typeof args;
      try {
        copy = structuredClone(args);
      } catch {
        noteUnknown(kind);
        return Promise.reject(new Error('Work for the worker lease could not be copied.'));
      }
      return putAside(kind, () => work(copy));
    },
    noteUnknown,
    async control(request) {
      if (typeof request !== 'object' || request === null) return refusal('Worker control request is invalid');
      const {requestId, operation, leaseId, revision: asked} = request as Record<string, unknown>;
      if (Object.keys(request).some(key => !SELECTORS.has(key))) return refusal('Unexpected worker selector');
      if (typeof requestId !== 'string' || !UUID.test(requestId)) return refusal('Worker control request id is invalid');
      if (leaseId !== undefined && (typeof leaseId !== 'string' || !UUID.test(leaseId))) return refusal('Worker lease id is invalid');
      if (!OPERATIONS.includes(operation as (typeof OPERATIONS)[number])) return refusal('Unknown worker control operation');
      if (operation === 'prepare') return prepare(requestId);
      if (operation === 'release') return release(leaseId);
      if (operation === 'validate' && (lease?.id !== leaseId || lease?.revision !== asked || revision !== asked)) return refusal('Worker lease changed');
      return report();
    },
    encode(given) {
      const json = JSON.stringify(given);
      if (new TextEncoder().encode(json).length <= REPLY_LIMIT_BYTES) return json;
      return JSON.stringify({...given, ok: false, closed: false, pendingKinds: {}, unknownKinds: [], error: 'Worker lease report is too large'});
    },
  };
}
