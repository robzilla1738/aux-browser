import {StringDecoder} from 'node:string_decoder';
import type {Launched, Launcher} from '../tools/shell.ts';

export interface HelperFiles {
  /** The helper program (`aux-memory`). */
  executable: string;
  /** The model bundle's folder, the helper's first argument. */
  modelDir: string;
}

/** Starts the helper with its output going to `io`; a `close()` on the answer is the native host's orderly end. */
export type StartHelper = (io: {onStdout(chunk: Buffer): void; onStderr(chunk: Buffer): void}) => Launched & {close?(): void};

/** 1.4: the helper program from its files, through the launcher, its input piped. */
export const launchFromFiles = (launcher: Launcher, files: HelperFiles, home: string): StartHelper => io =>
  launcher(files.executable, [files.modelDir, ''], {cwd: home, stdin: 'pipe', env: {PATH: '/usr/bin:/bin', ORT_DISABLE_TELEMETRY: '1', HOME: home}, ...io});

export interface HelperProcess {
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  /** Asks the helper to stop, then makes sure it has. */
  close(): Promise<void>;
  readonly running: boolean;
}

interface Pending {
  method: string;
  line: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
  /** A method that may load a model: its time stops while the helper's load waits for another helper's. */
  pausable: boolean;
  /** Time left on that clock. */
  remaining: number;
  timer?: NodeJS.Timeout | undefined;
  armedAt?: number;
  /** The wall-clock ceiling, armed when the request is sent and never paused: its time plus LOCK_WAITS of the helper's
   * longest wait. */
  ceiling?: NodeJS.Timeout | undefined;
}

const MAX_LINE = 1024 * 1024, MAX_IN_FLIGHT = 64, TIMEOUT_MS = 30_000, IDLE_MS = 300_000, CLOSE_GRACE_MS = 1000, STDERR_KEEP = 4096;
/** A bulk sync may take minutes; the accelerator probe compiles the 512-token graph once. */
const TIMEOUTS_MS: Record<string, number> = {sync: 600_000, accelerator: 120_000};
/** The methods that may load a model, and so wait for another helper's load. */
const LOADING_METHODS = new Set(['search', 'sync', 'embed', 'embed_batch', 'query_signals', 'accelerator']);
/** The longest the helper's load waits for another helper's (`ModelCache.lockWait`), and how many such waits a request's
 * ceiling allows for: a sync loads two graphs. */
const LOCK_WAIT_MS = 300_000, LOCK_WAITS = 2;
/** How long a helper started from its files may finish a model load after SIGTERM: the native host's own bound. */
const LOAD_DRAIN_MS = 30_000;
/** The native close waits this long, looking every 25 ms, for answers still due (1.3, "How the client closes"). */
const NATIVE_DRAIN_MS = 3000, NATIVE_DRAIN_STEP_MS = 25;

type Child = Launched & {close?(): void};
/** A running helper and what only it has said: its unfinished output line, and whether its load is waiting. */
interface Current {
  proc: Child;
  buffered: string;
  decoder: StringDecoder;
  waiting: boolean;
}

export function createHelperProcess({start: launch, logger, idleMs = IDLE_MS, timeoutsMs = {}, lockWaitMs = LOCK_WAIT_MS, closeStage}: {
  start: StartHelper; logger?: {warn?(message: string, details?: object): void} | undefined; idleMs?: number;
  /** Per method, with `default` for the rest: what each request may take. */
  timeoutsMs?: Record<string, number>;
  lockWaitMs?: number;
  /** The native close's stage lines (`memory.native-close.start|settled|failed`), printed while the daemon shuts down. */
  closeStage?: ((line: string) => void) | undefined;
}): HelperProcess {
  let current: Current | null = null, nextId = 1, idle: NodeJS.Timeout | undefined, retired = false;
  /** Settles once every helper stopped or closed so far has ended; a new one starts only after. It never rejects. */
  let ended: Promise<void> = Promise.resolve(), launching = false;
  const pending = new Map<number, Pending>();
  const budget = (method: string) => timeoutsMs[method] ?? TIMEOUTS_MS[method] ?? timeoutsMs.default ?? TIMEOUT_MS;

  const retire = (stopped: Child) => {
    ended = Promise.all([ended, stopped.done.catch(() => undefined)]).then(() => undefined);
  };
  /** SIGTERM lets a model load in progress finish; the native host escalates on its own, a helper from its files gets
   * SIGKILL if it has not ended by LOAD_DRAIN_MS. */
  const stop = (stopping: Child) => {
    retire(stopping);
    stopping.kill('SIGTERM');
    if (stopping.close) return;
    const killer = setTimeout(() => stopping.kill('SIGKILL'), LOAD_DRAIN_MS);
    killer.unref();
    void stopping.done.finally(() => clearTimeout(killer)).catch(() => undefined);
  };

  const expire = (entry: Pending) => () => failAll(new Error(`Memory ${entry.method} timed out`));
  const arm = (entry: Pending) => {
    if (entry.timer || (entry.pausable && current?.waiting)) return;
    entry.armedAt = Date.now();
    entry.timer = setTimeout(expire(entry), Math.max(0, entry.remaining));
    entry.timer.unref();
  };
  const disarm = (entry: Pending) => {
    if (!entry.timer) return;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.remaining -= Date.now() - (entry.armedAt ?? Date.now());
  };
  const send = (entry: Pending) => {
    clearTimeout(entry.timer);
    entry.timer = undefined;
    clearTimeout(entry.ceiling);
    current?.proc.stdin?.write(entry.line);
    entry.ceiling = setTimeout(expire(entry), entry.remaining + LOCK_WAITS * lockWaitMs);
    entry.ceiling.unref();
    arm(entry);
  };

  /** Everything in flight fails with `error`, and the helper is stopped: the next request starts a fresh one. */
  const failAll = (error: Error) => {
    const stopping = current?.proc;
    current = null;
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      clearTimeout(entry.ceiling);
      pending.delete(id);
      entry.reject(error);
    }
    if (stopping) stop(stopping);
  };
  const readLine = (line: string) => {
    let reply: {id?: unknown; result?: unknown; error?: unknown; event?: unknown; waiting?: unknown};
    try {
      reply = JSON.parse(line);
    } catch {
      return failAll(new Error('The memory helper sent a reply that is not JSON.'));
    }
    if (reply.event === 'compile-lock' && typeof reply.waiting === 'boolean') {
      if (current) current.waiting = reply.waiting;
      for (const entry of pending.values()) {
        if (!entry.pausable || !entry.ceiling) continue;
        if (reply.waiting) disarm(entry);
        else arm(entry);
      }
      return;
    }
    if (!Number.isSafeInteger(reply.id)) return failAll(new Error('The memory helper sent a reply without a request id.'));
    const entry = pending.get(reply.id as number);
    if (!entry) return;
    pending.delete(reply.id as number);
    clearTimeout(entry.timer);
    clearTimeout(entry.ceiling);
    if (reply.error !== undefined) entry.reject(new Error(String(reply.error)));
    else entry.resolve(reply.result);
    if (!pending.size) armIdle();
  };
  /** Its own reader per helper: output from one that is no longer current (one draining after a stop) is dropped. */
  const reader = (own: Current) => (chunk: Buffer) => {
    if (current !== own) return;
    own.buffered += own.decoder.write(chunk);
    for (let end = own.buffered.indexOf('\n'); end >= 0 && current === own; end = own.buffered.indexOf('\n')) {
      const line = own.buffered.slice(0, end);
      own.buffered = own.buffered.slice(end + 1);
      if (line.trim()) readLine(line);
    }
    if (current === own && own.buffered.length > MAX_LINE) failAll(new Error('The memory helper sent a reply over 1 MiB.'));
  };
  const launchNow = () => {
    launching = false;
    if (retired || current || !pending.size) return;
    try {
      // Its reader exists before the helper does; `proc` is set as soon as the launch returns.
      const own = {buffered: '', decoder: new StringDecoder('utf8'), waiting: false} as Current;
      const started: Child = launch({onStdout: reader(own), onStderr: chunk => logger?.warn?.('[memory] helper', {stderr: chunk.toString('utf8').slice(0, STDERR_KEEP)})});
      own.proc = started;
      current = own;
      started.stdin?.on('error', error => {
        if (current === own) failAll(error instanceof Error ? error : new Error(String(error)));
      });
      started.done.then(({exitCode, signal}) => {
        if (current === own) failAll(new Error(`The memory helper ended (${signal ?? `exit ${exitCode}`}).`));
      }, (error: Error) => {
        if (current === own) failAll(error);
      });
      for (const entry of pending.values()) send(entry);
    } catch (error) {
      // A helper that can't start (none installed, the account's owner gone, a refused launch) fails what waits for it.
      failAll(error instanceof Error ? error : new Error(String(error)));
    }
  };
  /** Starts a helper for the requests waiting, once every earlier one has ended. */
  const launchWhenEnded = () => {
    if (current || launching) return;
    launching = true;
    void ended.then(launchNow).catch((error: unknown) => failAll(error instanceof Error ? error : new Error(String(error))));
  };
  function armIdle() {
    clearTimeout(idle);
    idle = setTimeout(() => void stopHelper(false), idleMs);
    idle.unref();
  }

  function request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    clearTimeout(idle);
    if (retired && method !== 'shutdown') return Promise.reject(new Error('Memory account closed'));
    if (pending.size >= MAX_IN_FLIGHT + (method === 'shutdown' ? 1 : 0)) return Promise.reject(new Error('Too many memory requests are waiting.'));
    const id = nextId++, line = `${JSON.stringify({id, method, params})}\n`;
    if (Buffer.byteLength(line) > MAX_LINE) return Promise.reject(new Error('Memory request exceeds size limit'));
    return new Promise<T>((resolve, reject) => {
      const entry: Pending = {method, line, resolve: resolve as (value: unknown) => void, reject, pausable: LOADING_METHODS.has(method), remaining: budget(method)};
      pending.set(id, entry);
      if (current) send(entry);
      else launchWhenEnded();
    });
  }

  async function stopHelper(permanently: boolean) {
    if (permanently) retired = true;
    clearTimeout(idle);
    const closing = current?.proc;
    if (!closing) {
      if (permanently || retired) failAll(new Error('Memory account closed'));
      await ended;
      return;
    }
    if (closing.close) {
      // The native host's orderly end: answers still due get up to 3 s, then the host closes its side and settles the helper.
      for (const deadline = Date.now() + NATIVE_DRAIN_MS; pending.size && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, NATIVE_DRAIN_STEP_MS));
      if (current?.proc === closing) current = null;
      retire(closing);
      closeStage?.('memory.native-close.start');
      try {
        closing.close();
        await closing.done.catch(() => undefined);
        closeStage?.('memory.native-close.settled');
      } catch (error) {
        closeStage?.(`memory.native-close.failed ${(error as Error).message}`);
      }
      if (permanently || retired) failAll(new Error('Memory account closed'));
      else if (pending.size && !current) launchWhenEnded();
      await ended;
      return;
    }
    // The helper ends at once on end of input, dropping what it was doing, so input stays open until it has answered.
    await Promise.race([request('shutdown').catch(() => undefined), new Promise(resolve => setTimeout(resolve, CLOSE_GRACE_MS).unref())]);
    if (current?.proc === closing) current = null;
    retire(closing);
    closing.stdin?.end();
    const stopper = setTimeout(() => stop(closing), CLOSE_GRACE_MS);
    stopper.unref();
    await closing.done.catch(() => undefined);
    clearTimeout(stopper);
    if (permanently || retired) failAll(new Error('Memory account closed'));
    else if (pending.size && !current) launchWhenEnded();
    await ended;
  }

  const close = () => stopHelper(true);

  return {request, close, get running() { return current !== null || launching; }};
}
