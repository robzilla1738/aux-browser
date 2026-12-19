
export type WatchPhase = 'idle' | 'watching' | 'holding' | 'lingering' | 'closed';
export type WatchEvent = 'start' | 'end' | 'rest' | 'quiet' | 'tick' | 'expire' | 'detach';

/** The table of 5.5: from each phase, where each event leads; anything else is illegal. */
export const WATCH_TABLE: Readonly<Record<WatchPhase, Partial<Record<WatchEvent, WatchPhase>>>> = {
  idle: {start: 'watching', detach: 'closed'},
  watching: {start: 'watching', end: 'watching', rest: 'holding', quiet: 'lingering', detach: 'closed'},
  holding: {start: 'watching', tick: 'holding', expire: 'idle', detach: 'closed'},
  lingering: {start: 'watching', expire: 'idle', detach: 'closed'},
  closed: {},
};
export const WATCH_STEP_MS = 1000;

type Timers = {set(run: () => void, ms: number): unknown; clear(handle: unknown): void};
const realTimers: Timers = {set: (run, ms) => { const timer = setTimeout(run, ms); timer.unref?.(); return timer; }, clear: handle => clearTimeout(handle as NodeJS.Timeout)};

/**
 * One page session's watch. A command's end is `end` while others still run; `rest` when the chat's turn still runs and
 * agent script ran in it (checked again every second: `tick`); else `quiet` (a 1 s linger). The timer ends in `tick` while
 * the turn runs, else `expire`. Each timer carries the attempt that armed it, and a stale one is dropped. Expire and
 * detach release Ask first's hold. An illegal move throws when `strict` (the table's test), else is logged once.
 */
export function sessionWatch({turnRunning, release, onIllegal = () => {}, strict = false, timers = realTimers}: {
  turnRunning(): boolean; release(): void; onIllegal?(from: WatchPhase, event: WatchEvent): void; strict?: boolean; timers?: Timers;
}) {
  let phase: WatchPhase = 'idle', running = 0, attempt = 0, timer: unknown, warned = false, scriptRan = false;
  const clearTimer = () => {
    if (timer !== undefined) {
      timers.clear(timer);
      timer = undefined;
    }
  };
  const move = (event: WatchEvent): boolean => {
    const next = WATCH_TABLE[phase][event];
    if (!next) {
      if (strict) throw new Error(`Illegal session watch move: ${event} from ${phase}`);
      if (!warned) onIllegal(phase, event);
      warned = true;
      return false;
    }
    phase = next;
    if (event === 'expire' || event === 'detach') {
      scriptRan = false;
      release();
    }
    return true;
  };
  const arm = () => {
    clearTimer();
    const armed = ++attempt;
    timer = timers.set(() => fire(armed), WATCH_STEP_MS);
  };
  const fire = (armed: number) => {
    if (armed !== attempt || (phase !== 'holding' && phase !== 'lingering')) return;
    timer = undefined;
    if (phase === 'holding' && turnRunning()) {
      move('tick');
      arm();
    } else move('expire');
  };
  return {
    get phase() { return phase; },
    commandStarted() {
      if (!move('start')) return;
      clearTimer();
      running++;
      attempt++;
    },
    commandEnded({agentScriptRan}: {agentScriptRan: boolean}) {
      if (running > 0) running--;
      if (running > 0) {
        if (agentScriptRan) scriptRan = true;
        move('end');
        return;
      }
      const hadScript = agentScriptRan || scriptRan;
      if (move(turnRunning() && hadScript ? 'rest' : 'quiet')) {
        scriptRan = phase === 'holding';
        arm();
      }
    },
    detach() {
      attempt++;
      clearTimer();
      running = 0;
      move('detach');
    },
  };
}

/** A paused request as the Fetch domain reports it. */
export interface PausedRequest {sessionId: string; requestId: string; networkId?: string; resourceType: string; request: {url: string; method: string}}
export interface FetchPolicy {
  /** Policies are judged in this order whatever order they hold in: site limits before Ask first. */
  name: 'sites' | 'ask';
  types: ReadonlySet<string>;
  /** `continue`, or `fail` to refuse; a throw refuses. */
  judge(request: PausedRequest): 'continue' | 'fail' | Promise<'continue' | 'fail'>;
}
const ORDER = ['sites', 'ask'];

/**
 * The one owner of the Fetch domain on a DevTools client (5.5). Each policy holds a session for its resource types; the
 * session pauses their union at the Request stage. A paused request is judged by the policies holding its type, site
 * limits first, and answered exactly once: continued, or failed as `BlockedByClient`. With no holds left Fetch is
 * disabled; a `Fetch.enable` that fails is tried again on the next hold or release.
 */
export function fetchCoordinator(send: (sessionId: string, method: string, params?: object) => Promise<unknown>) {
  type HoldEntry = {policy: FetchPolicy};
  const holds = new Map<string, Set<HoldEntry>>(), enabled = new Map<string, string>(), answered = new Set<string>();
  const syncing = new Map<string, Promise<void>>();
  const typesFor = (sessionId: string) => [...new Set([...(holds.get(sessionId) ?? [])].flatMap(({policy}) => [...policy.types]))].sort();
  const apply = async (sessionId: string) => {
    for (;;) {
      const types = typesFor(sessionId), want = types.join(',');
      if ((enabled.get(sessionId) ?? '') === want) return;
      if (!types.length) {
        enabled.delete(sessionId);
        await send(sessionId, 'Fetch.disable').catch(() => {});
      } else {
        try {
          await send(sessionId, 'Fetch.enable', {patterns: types.map(resourceType => ({resourceType, requestStage: 'Request'}))});
          enabled.set(sessionId, want);
        } catch {
          // Not enabled: the next hold or release tries again.
          enabled.delete(sessionId);
          return;
        }
      }
      if (typesFor(sessionId).join(',') === (enabled.get(sessionId) ?? '')) return;
    }
  };
  const sync = (sessionId: string) => {
    const next = (syncing.get(sessionId) ?? Promise.resolve()).then(() => apply(sessionId));
    const settled = next.finally(() => { if (syncing.get(sessionId) === settled) syncing.delete(sessionId); });
    syncing.set(sessionId, settled);
    return settled;
  };
  return {
    async hold(sessionId: string, policy: FetchPolicy): Promise<() => Promise<void>> {
      const entries = holds.get(sessionId) ?? new Set<HoldEntry>();
      const entry: HoldEntry = {policy};
      holds.set(sessionId, entries.add(entry));
      await sync(sessionId);
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        entries.delete(entry);
        if (!entries.size) holds.delete(sessionId);
        await sync(sessionId);
      };
    },
    async paused(event: PausedRequest): Promise<void> {
      const key = `${event.sessionId}:${event.requestId}`;
      if (answered.has(key)) return;
      answered.add(key);
      const policies = new Set([...(holds.get(event.sessionId) ?? [])].map(entry => entry.policy));
      const judges = [...policies].filter(policy => policy.types.has(event.resourceType)).sort((a, b) => ORDER.indexOf(a.name) - ORDER.indexOf(b.name));
      let verdict: 'continue' | 'fail' = 'continue';
      for (const policy of judges) {
        try {
          verdict = await policy.judge(event);
        } catch {
          verdict = 'fail';
        }
        if (verdict === 'fail') break;
      }
      await (verdict === 'continue' ? send(event.sessionId, 'Fetch.continueRequest', {requestId: event.requestId})
        : send(event.sessionId, 'Fetch.failRequest', {requestId: event.requestId, errorReason: 'BlockedByClient'})).catch(() => {});
      if (answered.size > 4096) answered.clear();
    },
  };
}

/** A DevTools client the coordinator can own Fetch on: its calls, and its events (`Fetch.requestPaused` among them). */
export interface FetchClient {
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown>;
  onEvent(listener: (event: {method: string; params: unknown; sessionId?: string}) => void): () => void;
}
const coordinators = new WeakMap<object, ReturnType<typeof fetchCoordinator>>();
/**
 * The one Fetch coordinator of a client (5.5, `entry-hooks.md` A7's `page.cdp.auxFetch`): made with the first ask, fed by
 * the client's `Fetch.requestPaused` events. Site limits (`sites`) and Ask first (`ask`) both hold through it.
 */
export function fetchCoordinatorFor(client: FetchClient): ReturnType<typeof fetchCoordinator> {
  let made = coordinators.get(client);
  if (!made) {
    const coordinator = made = fetchCoordinator((sessionId, method, params) => client.send(method, params as Record<string, unknown> | undefined, sessionId));
    client.onEvent(({method, params, sessionId}) => {
      if (method !== 'Fetch.requestPaused' || !sessionId) return;
      const {requestId, networkId, resourceType, request} = params as {requestId: string; networkId?: string; resourceType: string; request: {url: string; method: string}};
      void coordinator.paused({sessionId, requestId, ...typeof networkId === 'string' && networkId ? {networkId} : {}, resourceType, request});
    });
    coordinators.set(client, made);
  }
  return made;
}
