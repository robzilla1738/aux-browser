// Each document shares one event stream per daemon client. The server applies the union of its active subscriptions,
// and the page delivers an event only to listeners for its pattern.
import type {Daemon} from './daemon.ts';

export type BusEvent = {name: string; data: Record<string, unknown>};
/** `onReconnected` runs when a subscription that was connected is again, having missed events meanwhile. `onConnected`
 * runs every time the daemon confirms the subscription, the first time included: a caller that read before subscribing
 * reads again there, as a change between its read and the confirmation sent no event it heard. */
export type Subscribe = (patterns: readonly string[], listener: (event: BusEvent) => void, onReconnected?: () => void, onConnected?: () => void) => () => void;

type Client = Pick<Daemon, 'socketAddress' | 'onBindingChanged' | 'heard'>;
type Subscription = {patterns: readonly string[]; matches: (name: string) => boolean; listener: (event: BusEvent) => void; onReconnected: (() => void) | undefined; onConnected: (() => void) | undefined; connected: boolean; wasConnected: boolean};
type Revision = {revision: number; patterns: Set<string>};
const FIRST_WAIT_MS = 500, MOST_WAIT_MS = 15_000, REVISION_WAIT_MS = 2_000, OPEN_TIMEOUT_MS = 15_000;
const buses = new WeakMap<Client, Subscribe>();

export function eventBus(daemon: Client): Subscribe {
  const existing = buses.get(daemon);
  if (existing) return existing;
  const subscribe = profileEvents(daemon);
  buses.set(daemon, subscribe);
  return subscribe;
}

function profileEvents(daemon: Client): Subscribe {
  const subscriptions = new Set<Subscription>();
  const wanted = () => new Set([...subscriptions].flatMap(subscription => subscription.patterns));
  const covers = (patterns: Set<string>, entries: Iterable<string>) => [...entries].every(name => patterns.has(name));
  let acknowledged = new Set<string>();
  let pending: Revision | undefined;
  let socket: WebSocket | undefined;
  let epoch = 0, revision = 0, wait = FIRST_WAIT_MS;
  let opening = false, scheduled = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let openTimer: ReturnType<typeof setTimeout> | undefined;
  let revisionTimer: ReturnType<typeof setTimeout> | undefined;
  let stopBinding: (() => void) | undefined;
  let stopWake: (() => void) | undefined;

  function reset() {
    ++epoch;
    opening = false;
    pending = undefined;
    acknowledged.clear();
    for (const subscription of subscriptions) subscription.connected = false;
    clearTimeout(retryTimer);
    clearTimeout(openTimer);
    clearTimeout(revisionTimer);
    retryTimer = openTimer = revisionTimer = undefined;
    const previous = socket;
    socket = undefined;
    previous?.close();
  }

  function wake() {
    if (!subscriptions.size || !retryTimer) return;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    wait = FIRST_WAIT_MS;
    schedule();
  }

  function attachWake(): (() => void) | undefined {
    if (typeof addEventListener !== 'function') return undefined;
    const visible = () => {
      if (typeof document === 'undefined' || !document.hidden) wake();
    };
    addEventListener('online', wake);
    addEventListener('focus', wake);
    document?.addEventListener?.('visibilitychange', visible);
    return () => {
      removeEventListener('online', wake);
      removeEventListener('focus', wake);
      document?.removeEventListener?.('visibilitychange', visible);
    };
  }

  function connected() {
    for (const subscription of subscriptions) {
      if (subscription.connected || !covers(acknowledged, subscription.patterns)) continue;
      subscription.connected = true;
      const again = subscription.wasConnected;
      subscription.wasConnected = true;
      // The first connection is the page's initial load, which callers already perform. This callback is for a
      // subscription that was connected, missed events while the socket was down, and must now catch up.
      if (again) try { subscription.onReconnected?.(); } catch (error) { globalThis.reportError?.(error); }
      try { subscription.onConnected?.(); } catch (error) { globalThis.reportError?.(error); }
    }
  }

  function again() {
    if (!subscriptions.size || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      schedule();
    }, wait);
    wait = Math.min(wait * 2, MOST_WAIT_MS);
  }

  async function open() {
    const mine = ++epoch;
    opening = true;
    try {
      const {url, protocol} = await daemon.socketAddress('/ws/event-bus');
      if (mine !== epoch || !subscriptions.size) return;
      const initial = wanted();
      const address = new URL(url);
      for (const name of initial) address.searchParams.append('pattern', name);
      const connection = socket = new WebSocket(address, protocol);
      openTimer = setTimeout(() => {
        openTimer = undefined;
        if (connection !== socket || connection.readyState === WebSocket.OPEN) return;
        reset();
        again();
      }, OPEN_TIMEOUT_MS);
      connection.onopen = () => {
        if (connection !== socket) return;
        clearTimeout(openTimer);
        openTimer = undefined;
        wait = FIRST_WAIT_MS;
        acknowledged = initial;
        connected();
        schedule();
      };
      connection.onmessage = message => {
        if (connection !== socket) return;
        daemon.heard?.();
        let frame: (Partial<BusEvent> & {op?: string; revision?: number}) | null;
        try { frame = JSON.parse(String(message.data)); } catch { return; }
        if (frame?.op === 'subscribed' && pending && frame.revision === pending.revision) {
          clearTimeout(revisionTimer);
          revisionTimer = undefined;
          acknowledged = pending.patterns;
          pending = undefined;
          connected();
          schedule();
        } else if (frame?.op === 'event' && typeof frame.name === 'string' && frame.data && typeof frame.data === 'object') {
          const event = {name: frame.name, data: frame.data};
          for (const subscription of subscriptions) {
            if (!subscription.matches(event.name)) continue;
            try { subscription.listener(event); } catch (error) { globalThis.reportError?.(error); }
          }
        }
      };
      connection.onclose = () => {
        if (connection !== socket) return;
        socket = undefined;
        reset();
        again();
      };
    } catch {
      if (mine === epoch) {
        // An initial connection outage means events could be missed before the first open succeeds.
        for (const subscription of subscriptions) subscription.wasConnected = true;
        again();
      }
    } finally {
      if (mine === epoch) opening = false;
    }
  }

  function reconcile() {
    if (!subscriptions.size) {
      stopBinding?.();
      stopBinding = undefined;
      stopWake?.();
      stopWake = undefined;
      reset();
      wait = FIRST_WAIT_MS;
      return;
    }
    if (!socket) {
      if (!opening && !retryTimer) void open();
      return;
    }
    if (socket.readyState !== WebSocket.OPEN || pending) return;
    const patterns = wanted();
    if (patterns.size === acknowledged.size && covers(acknowledged, patterns)) return connected();
    pending = {revision: ++revision, patterns};
    try {
      socket.send(JSON.stringify({op: 'subscribe', revision, patterns: [...patterns]}));
      // An older daemon only takes patterns at upgrade. Its existing filters stay in use until reopening with the new union.
      revisionTimer = setTimeout(() => { reset(); schedule(); }, REVISION_WAIT_MS);
    } catch {
      reset();
      again();
    }
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      reconcile();
    });
  }

  return (patterns, listener, onReconnected, onConnected) => {
    const names = [...new Set(patterns)];
    const expressions = names.map(pattern => new RegExp('^' + pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$'));
    const subscription = {patterns: names, matches: (name: string) => expressions.some(expression => expression.test(name)), listener, onReconnected, onConnected, connected: false, wasConnected: false};
    subscriptions.add(subscription);
    stopBinding ??= daemon.onBindingChanged?.(() => {
      reset();
      wait = FIRST_WAIT_MS;
      schedule();
    });
    stopWake ??= attachWake();
    schedule();
    return () => {
      subscriptions.delete(subscription);
      schedule();
    };
  };
}
