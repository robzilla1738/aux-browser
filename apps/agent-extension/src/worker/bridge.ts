import {shortId, STILL_WAITING_S, type Trace} from './trace.ts';
import type {Lease} from './lease.ts';
import type {Slot} from './state.ts';

export type Route = {accountId: number; profileId: string; browserMode: 'default' | 'incognito'};

/** The part of a WebSocket the bridge uses. */
export type Socket = {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((event: {data: unknown}) => void) | null;
  onclose: ((event: {code: number; reason: string}) => void) | null;
  onerror: (() => void) | null;
};

export type CommandContext = {
  signal: AbortSignal;
  /** The route this worker registered with. */
  route: Route;
  /** The window the daemon named for this command, if it named one. */
  windowId: number | undefined;
  /** Whether the daemon named this worker's account and profile itself, rather than leaving them out. */
  isExplicit: boolean;
  /** Sends a message on the command's own connection; false once that connection is gone. */
  emit(message: object): boolean;
};

export type Commands = {
  has(method: string): boolean;
  run(method: string, params: Record<string, unknown>, context: CommandContext): Promise<unknown>;
};

export type BridgeDeps = {
  resolveRoute(): Promise<Route>;
  openSocket(route: Route): Promise<Socket>;
  /** GET /extension-bridge for the route: whether the daemon holds a connection for it. Rejects when the daemon does not answer. */
  httpStatus(route: Route): Promise<boolean>;
  commands: Commands;
  lease: Lease;
  /** The route this worker was displaced on by a newer connection, kept across worker restarts. */
  displaced: Slot<string | null>;
  now(): number;
  /** Calls `fire` after `ms`; the returned function cancels it. */
  timer(fire: () => void, ms: number): () => void;
  uuid(): string;
  /** A frame arrived: the daemon is alive (platform/daemon.ts, its stall check). */
  heard?(): void;
  /** The socket is gone: close the browser tasks held open for the daemon. */
  onDisconnected(reason: string): void;
  warn(message: string, detail?: unknown): void;
  /** Every change of the bridge's state, for whoever needs to see it (the worker's console, `aux-worker:state`). */
  report?(state: BridgeState): void;
  /** The opt-in trace (trace.ts). */
  trace?: Trace;
};

/** What the bridge is doing, as last reported. */
export type BridgeState =
  | {phase: 'connecting'; route: Route; attempt: number}
  | {phase: 'connected'; route: Route; connectionId: string}
  | {phase: 'failed'; error: string; route?: Route}
  | {phase: 'closed'; code: number; reason: string; route: Route}
  | {phase: 'displaced'; route: Route};

export type Bridge = {
  /** Brings the bridge up, or reconciles an open socket with the daemon (at most every 30 s per socket). */
  ensure(): Promise<void>;
  /** The browser profile's context changed: reconnect when the route did. */
  profileChanged(): Promise<void>;
  /** Sends an unasked event (aux.organizationSyncChanged). */
  emit(message: object): boolean;
  route(): Route | undefined;
  stop(): void;
};

export const BACKOFF_MS = [0, 250, 750, 1500, 3000];
/** After a failed attempt while started, the next one comes after these waits, the last repeating until one connects: a
 * daemon that restarts is reconnected within the last wait of being ready, not at the next 30 s keepalive. */
export const RETRY_MS = [250, 500, 1000, 2000];
export const VERIFY_EVERY_MS = 30_000;
export const STATUS_LIMIT_MS = 2_000;
export const REGISTER_LIMIT_MS = 5_000;
export const WRONG_ROUTE = 'The command does not match this browser profile and browsing mode';
const OPEN = 1;
const REPLACED = /replaced by newer connection/;

type Connection = {socket: Socket; route: Route; connectionId: string; verifiedAt: number};
type Frame = {method?: string; id?: number; connected?: boolean; connectionId?: string; command?: {method: string; params?: Record<string, unknown>}; route?: Partial<Route> & {windowId?: number}};

const keyOf = (route: Route) => `${route.accountId}:${route.profileId}:${route.browserMode}`;
const messageOf = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure));

export function createBridge(deps: BridgeDeps): Bridge {
  let generation = 0;
  let current: Connection | undefined;
  let reconciling: Promise<void> | undefined;
  let isStarted = false;
  let nextStatusId = 1;
  let retries = 0;
  let cancelRetry: (() => void) | undefined;
  const running = new Map<number, AbortController>();
  const statusAsks = new Map<number, (connected: boolean | undefined) => void>();

  const isOpen = (connection: Connection | undefined): connection is Connection => connection?.socket.readyState === OPEN;
  const wait = (ms: number) => new Promise<void>(resolve => deps.timer(resolve, ms));

  /** `work`, or undefined when it has not settled within `ms`. */
  function within<Value>(work: Promise<Value>, ms: number): Promise<Value | undefined> {
    return new Promise((resolve, reject) => {
      const cancel = deps.timer(() => resolve(undefined), ms);
      work.then(resolve, reject).finally(cancel);
    });
  }

  function stopRetrying() {
    cancelRetry?.();
    cancelRetry = undefined;
    retries = 0;
  }

  /** The attempt failed while started: try again soon, then every last wait, until one connects or the worker stops. */
  function retryLater() {
    cancelRetry?.();
    cancelRetry = undefined;
    if (!isStarted) return;
    cancelRetry = deps.timer(() => {
      cancelRetry = undefined;
      // Its failure schedules the next try.
      ensure().catch(() => {});
    }, RETRY_MS[Math.min(retries++, RETRY_MS.length - 1)]!);
  }

  function send(connection: Connection, message: object): boolean {
    if (!isOpen(connection)) return false;
    connection.socket.send(JSON.stringify(message));
    return true;
  }

  function dropped(connection: Connection, reason: string) {
    if (current === connection) current = undefined;
    for (const controller of running.values()) controller.abort(new Error(`Extension bridge disconnected: ${reason}`));
    running.clear();
    for (const answer of statusAsks.values()) answer(undefined);
    statusAsks.clear();
    deps.onDisconnected(reason);
  }

  function close(connection: Connection, reason: string) {
    connection.socket.onclose = connection.socket.onmessage = null;
    connection.socket.close(1000, reason);
    dropped(connection, reason);
  }

  async function runCommand(connection: Connection, {id, command, route}: Frame) {
    if (typeof id !== 'number' || typeof command?.method !== 'string') return;
    // The daemon reads a reply with `{id: number, result: unknown, error?: string}` (bridge/commands.mjs), and under
    // Zod 4 `result` is a required key: an error without it is dropped and the daemon waits out its timeout.
    // Today's extension answers an error as `{id, result: null, error}`.
    // A failure that names its kind (relay.ts `PageMoved`) carries `code` and `data` beside its words, so the daemon
    // reads the kind, not the words.
    const fail = (error: string, coded?: unknown) => {
      const {code, data} = (coded ?? {}) as {code?: unknown; data?: unknown};
      send(connection, {id, result: null, error, ...typeof code === 'string' ? {code} : {}, ...data && typeof data === 'object' ? {data} : {}});
    };
    if (!deps.commands.has(command.method)) return fail(`Unsupported command: ${command.method}`);
    const ours = connection.route;
    if (route?.browserMode !== ours.browserMode || (route.accountId !== undefined && route.accountId !== ours.accountId) || (route.profileId !== undefined && route.profileId !== ours.profileId)) return fail(WRONG_ROUTE);
    const controller = new AbortController();
    running.set(id, controller);
    const inner = (command.params as {command?: {method?: unknown; params?: {method?: unknown; sessionId?: unknown}}} | undefined)?.command;
    const named = [command.method, inner?.method, inner?.params?.method].filter(name => typeof name === 'string').join(' ');
    const traced = deps.trace?.isOn ? traceCommand(id, named, typeof inner?.params?.sessionId === 'string' ? inner.params.sessionId : undefined) : undefined;
    const context: CommandContext = {signal: controller.signal, route: ours, windowId: route.windowId, isExplicit: route.accountId === ours.accountId && route.profileId === ours.profileId, emit: message => send(connection, message)};
    try {
      const result = await deps.lease.producer('bridge-command', {method: command.method, params: command.params ?? {}}, work => deps.commands.run(work.method, work.params, context));
      // A cancelled command answers with an error even when its handler finished anyway.
      if (controller.signal.aborted) {
        traced?.done(`cancelled: ${messageOf(controller.signal.reason)}`);
        fail(messageOf(controller.signal.reason));
      } else {
        traced?.done('ok');
        send(connection, {id, result: result ?? {}});
      }
    } catch (failure) {
      // Logged as well as answered: the daemon may only time out above it, and the trial reads this console.
      deps.warn(`command failed: ${named}`, messageOf(failure));
      traced?.done(`error: ${messageOf(failure)}`);
      fail(messageOf(failure), failure);
    } finally {
      running.delete(id);
    }
  }

  /** The trace of one command: sent, still waiting at 5, 15, 30, 60 and 110 s, and how it ended. */
  function traceCommand(id: number, named: string, sessionId: string | undefined) {
    const started = deps.now();
    const session = sessionId ? ` session=${shortId(sessionId)}` : '';
    deps.trace!.line(`→ #${id} ${named}${session}`);
    const cancels = STILL_WAITING_S.map(seconds => deps.timer(() => deps.trace!.line(`… #${id} ${named}${session} no reply after ${seconds} s`), seconds * 1000));
    return {
      done(outcome: string) {
        cancels.forEach(cancel => cancel());
        deps.trace!.line(`← #${id} ${named}${session} ${deps.now() - started} ms ${outcome}`);
      },
    };
  }

  function onFrame(connection: Connection, frame: Frame) {
    if (frame.method === 'ping') send(connection, {method: 'pong'});
    else if (frame.method === 'aux.bridgeStatus' && typeof frame.id === 'number') statusAsks.get(frame.id)?.(frame.connected === true);
    else if (frame.method === 'cancelCommand' && typeof frame.id === 'number') {
      deps.trace?.line(`cancel #${frame.id}${running.has(frame.id) ? '' : ' (not running)'}`);
      running.get(frame.id)?.abort(new Error('Extension command was cancelled'));
    }
    else if (frame.method === 'runCommand') void runCommand(connection, frame);
  }

  function onClose(connection: Connection, event: {code: number; reason: string}) {
    if (current !== connection) return;
    dropped(connection, event.reason || `code ${event.code}`);
    const isReplaced = event.code === 1012 && REPLACED.test(event.reason);
    deps.report?.(isReplaced ? {phase: 'displaced', route: connection.route} : {phase: 'closed', code: event.code, reason: event.reason, route: connection.route});
    if (isReplaced) {
      // A newer connection holds this route: stay away until the daemon reports none.
      void deps.displaced.update(() => keyOf(connection.route));
      return;
    }
    const mine = generation;
    const reconnect = () => {
      if (isStarted && mine === generation) ensure().catch(failure => deps.warn('Extension bridge did not reconnect', messageOf(failure)));
    };
    // A status check may still be reconciling this socket. Let it finish before asking for a new one.
    if (reconciling) void reconciling.then(reconnect, reconnect);
    else reconnect();
  }

  /** Opens one socket and registers on it; resolves once the daemon has confirmed this connection. */
  async function open(route: Route, mine: number): Promise<void> {
    const socket = await deps.lease.physical('bridge-connect', () => deps.openSocket(route));
    const connection: Connection = {socket, route, connectionId: deps.uuid(), verifiedAt: 0};
    const register = () => socket.send(JSON.stringify({method: 'register', connectionId: connection.connectionId, route}));
    const registered = new Promise<void>((resolve, reject) => {
      let isRegistered = false;
      socket.onopen = register;
      socket.onerror = () => reject(new Error('Extension bridge socket failed'));
      socket.onclose = event => (isRegistered ? onClose(connection, event) : reject(new Error(`Extension bridge closed before registering: ${event.reason || event.code}`)));
      socket.onmessage = ({data}) => {
        deps.heard?.();
        let frame: Frame;
        try {
          frame = JSON.parse(String(data));
        } catch {
          return;
        }
        if (isRegistered) return onFrame(connection, frame);
        if (frame.method !== 'registered' || frame.connectionId !== connection.connectionId) return;
        isRegistered = true;
        resolve();
      };
      if (socket.readyState === OPEN) register();
    });
    const abandon = (reason: string) => {
      socket.onclose = socket.onmessage = socket.onerror = null;
      socket.close(1000, reason);
    };
    try {
      if ((await within(registered.then(() => true), REGISTER_LIMIT_MS)) === undefined) throw new Error('Extension bridge registration timed out');
    } catch (failure) {
      abandon('registration_failed');
      throw failure;
    }
    if (mine !== generation) return abandon('stale_attempt');
    connection.verifiedAt = deps.now();
    current = connection;
    stopRetrying();
    deps.report?.({phase: 'connected', route, connectionId: connection.connectionId});
  }

  async function connect(route: Route, mine: number): Promise<void> {
    let last: unknown;
    for (const [attempt, pause] of BACKOFF_MS.entries()) {
      if (pause) await wait(pause);
      if (mine !== generation) return;
      deps.report?.({phase: 'connecting', route, attempt: attempt + 1});
      try {
        return await open(route, mine);
      } catch (failure) {
        last = failure;
      }
    }
    throw last;
  }

  /** Whether the daemon holds a connection for the route: asked on the open socket, else over HTTP. */
  async function daemonSaysConnected(open: Connection | undefined, route: Route): Promise<boolean> {
    if (open) {
      const id = nextStatusId++;
      const asked = new Promise<boolean | undefined>(resolve => statusAsks.set(id, resolve));
      send(open, {method: 'aux.bridgeStatus', id});
      const answer = await within(asked, STATUS_LIMIT_MS);
      statusAsks.delete(id);
      if (answer !== undefined) return answer;
    }
    const answer = await within(
      deps.httpStatus(route).catch(() => undefined),
      STATUS_LIMIT_MS,
    );
    if (answer === undefined) throw new Error('daemon disconnected');
    return answer;
  }

  async function reconcile(mine: number): Promise<void> {
    const open = isOpen(current) ? current : undefined;
    if (open && deps.now() - open.verifiedAt < VERIFY_EVERY_MS) return;
    const route = open?.route ?? (await deps.resolveRoute());
    if (mine !== generation) return;
    const isConnected = await daemonSaysConnected(open, route);
    if (mine !== generation || (open && (current !== open || !isOpen(open)))) return;
    if (open && isConnected) {
      open.verifiedAt = deps.now();
      stopRetrying();
      return;
    }
    // An open socket the daemon does not know is of no use.
    if (open) close(open, 'bridge_status_mismatch');
    else if ((await deps.displaced.read()) === keyOf(route)) {
      if (isConnected) return;
      await deps.displaced.update(() => null);
    }
    await connect(route, mine);
  }

  function ensure(): Promise<void> {
    isStarted = true;
    if (!reconciling) {
      const mine: Promise<void> = reconcile(generation).catch(failure => {
        deps.report?.({phase: 'failed', error: failure instanceof Error ? failure.message : String(failure), ...(current ? {route: current.route} : {})});
        retryLater();
        throw failure;
      }).finally(() => {
        if (reconciling === mine) reconciling = undefined;
      });
      reconciling = mine;
    }
    return reconciling;
  }

  return {
    ensure,
    async profileChanged() {
      const next = await deps.resolveRoute();
      if (isOpen(current) && keyOf(next) === keyOf(current.route)) return;
      // Work begun for the old profile stops at its next step.
      generation++;
      reconciling = undefined;
      stopRetrying();
      if (current) close(current, 'profile_context_changed');
      await ensure();
    },
    emit: message => current !== undefined && send(current, message),
    route: () => current?.route,
    stop() {
      isStarted = false;
      generation++;
      stopRetrying();
      if (current) close(current, 'worker_stopped');
    },
  };
}
