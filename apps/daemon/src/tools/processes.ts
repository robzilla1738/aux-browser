import {closeSync, constants, mkdirSync, openSync, readdirSync, realpathSync, rmSync, writeFileSync, writeSync} from 'node:fs';
import path from 'node:path';
import {neutralizePromptInjectionSyntax} from '../history/context-helpers.ts';
import {formatSize, type ToolContext, type ToolResult} from './common.ts';
import {openNewSessionTmpFile} from './session-tmp.ts';
import type {Launched} from './shell.ts';
import type {Terminal} from './pty.ts';
import {BACKGROUND_TEXT} from '../prompts/tool-results.ts';

/** Starts the command with the given output handlers; resolves once it has been launched. */
export type Start = (onStdout: (chunk: Buffer) => void, onStderr: (chunk: Buffer) => void) => Promise<Launched>;
type Ended = {exitCode: number | null; signal: string | null};

const delay = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(done, ms);
  function done() {
    clearTimeout(timer);
    signal?.removeEventListener('abort', done);
    resolve();
  }
  signal?.addEventListener('abort', done, {once: true});
});
const failure = (code: string, message: string) => Object.assign(new Error(`${code}: ${message}`), {code});

/** Whether any process of the group is still alive; without a pid, whether the leader has not ended. */
function groupAlive(launched: Launched, settled: boolean): boolean {
  // Only a real group's leader: never 0 (the daemon's own group) or a value whose negation means every process.
  if (launched.pid === undefined || !(launched.pid > 1)) return !settled;
  try {
    process.kill(-launched.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** SIGTERM to the group, up to `graceMs` for it to be gone (checked every 50 ms), then SIGKILL; true when it is gone.
 * `signalled` hears when a signal was actually sent (a group already gone gets none). */
async function stopGroup(launched: Launched, settled: () => boolean, graceMs: number, signalled: () => void = () => {}): Promise<boolean> {
  const gone = () => !groupAlive(launched, settled());
  if (gone()) return true;
  signalled();
  launched.kill('SIGTERM');
  for (const deadline = Date.now() + graceMs; !gone() && Date.now() < deadline;) await delay(50);
  if (gone()) return true;
  launched.kill('SIGKILL');
  for (const deadline = Date.now() + graceMs; !gone() && Date.now() < deadline;) await delay(50);
  return gone();
}

/** The last `bytes` and `lines` of a text, and whether that is not all of it. */
function lastOf(value: string, bytes: number, lines: number): {value: string; cut: boolean} {
  let kept = value, cut = false;
  const buffer = Buffer.from(kept);
  if (buffer.length > bytes) {
    kept = buffer.subarray(buffer.length - bytes).toString('utf8').replace(/^�+/, '');
    cut = true;
  }
  const split = kept.split('\n');
  if (split.length > lines) {
    kept = split.slice(-lines).join('\n');
    cut = true;
  }
  return {value: kept, cut};
}

// --- exec sessions (5.3a) ------------------------------------------------------------------------------------------

export const EXEC_LIMITS = Object.freeze({headCharacters: 8000, tailCharacters: 12_000, exitedMs: 5 * 60_000, sweepMs: 60_000, killGraceMs: 2000});
/** Exec session ids count up from 1000 per daemon process. */
let nextExecId = 1000;

/** A session's output: the first 8,000 characters and the last 12,000 are kept; each read returns only what was not read
 * before, with a marker for what was dropped in between. */
export function sessionOutput(headLimit: number = EXEC_LIMITS.headCharacters, tailLimit: number = EXEC_LIMITS.tailCharacters, log?: ReturnType<typeof commandLog>) {
  let head = '', tail = '', total = 0, read = 0;
  const decoder = new TextDecoder();
  return {
    push(chunk: Buffer | string) {
      log?.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      const value = typeof chunk === 'string' ? chunk : decoder.decode(chunk, {stream: true});
      const toHead = value.slice(0, Math.max(0, headLimit - head.length));
      head += toHead;
      tail = (tail + value.slice(toHead.length)).slice(-tailLimit);
      total += value.length;
    },
    unread(): string {
      const tailStart = total - tail.length;
      let out = '';
      if (read < head.length) {
        out += head.slice(read);
        read = head.length;
      }
      if (read < tailStart) {
        out += log?.file && !log.error
          ? `\n[... ${tailStart - read} characters omitted from this preview. Full terminal log: ${log.file}]\n`
          : `\n[... ${tailStart - read} characters of output dropped${log?.error ? `: ${log.error}` : ' ...'}]\n`;
        read = tailStart;
      }
      out += tail.slice(read - tailStart);
      read = total;
      return out;
    },
  };
}

/** Strips an appended `\n<marker><value>\n` trailer cleanly from streamed live chunks without delaying normal newlines. */
export function createTrailerFilter(marker: string, onEmit: (text: string) => void) {
  let pending = '', skipping = false;
  return {
    push(chunk: string) {
      if (!chunk || skipping) return;
      const text = pending + chunk;
      pending = '';
      const hit = text.indexOf(marker);
      if (hit !== -1) {
        const before = hit > 0 && text[hit - 1] === '\n' ? text.slice(0, hit - 1) : text.slice(0, hit);
        if (before) onEmit(before);
        skipping = true;
        return;
      }
      // Hold only if the tail matches a non-empty prefix of `marker` (never holds bare `\n`).
      let hold = 0;
      const maxPrefix = Math.min(text.length, marker.length - 1);
      for (let len = maxPrefix; len > 0; len--) {
        if (text.endsWith(marker.slice(0, len))) {
          hold = len;
          break;
        }
      }
      if (hold > 0) {
        const emit = text.slice(0, -hold);
        if (emit) onEmit(emit);
        pending = text.slice(-hold);
      } else {
        onEmit(text);
      }
    },
    flush() {
      if (!skipping && pending) onEmit(pending);
      pending = '';
    },
  };
}

export type ExecStatus = 'running' | 'exited' | 'killed';
export interface ExecSession {
  readonly id: number;
  readonly tty: boolean;
  readonly status: ExecStatus;
  readonly exitCode: number | undefined;
  readonly signal: string | undefined;
  /** Resolves when the command has ended. */
  readonly ended: Promise<void>;
  /** One interaction at a time (a second waits): send the input, signal or resize, then wait up to `waitMs` (less when the
   * command ends) and read what is new. */
  interact(action: {input?: string | undefined; signal?: 'interrupt' | 'terminate' | 'kill' | undefined; resize?: {cols: number; rows: number} | undefined; waitMs: number; onOutput?: ((delta: string) => void) | undefined}, abort?: AbortSignal):
    Promise<{text: string; status: ExecStatus; exitCode: number | undefined; signal: string | undefined; cwdChanged?: string | undefined}>;
}

/** The bracketed line after a session's output in `bash_interact` (Aux's own tools/shell.mjs). */
export const sessionState = ({id, status, exitCode}: Pick<ExecSession, 'id' | 'status' | 'exitCode'>) =>
  status === 'running' ? `[session ${id} still running]` : `[session ${id} ${status}${exitCode === undefined ? '' : ` with exit code ${exitCode}`}]`;

/** A running session keeps its handle until it exits or the chat stops it. Finished handles expire after five minutes. */
export function createExecSessions({limits = EXEC_LIMITS, now = Date.now, logs}: {limits?: typeof EXEC_LIMITS; now?: () => number; logs?: CommandLogHome} = {}) {
  type Held = ExecSession & {launched: Launched; endedAt: number | undefined; signalled: boolean};
  const sessions = new Map<number, Held>();
  let sweep: NodeJS.Timeout | undefined;
  const sweepLater = () => sweep ??= setInterval(() => {
    for (const session of sessions.values()) {
      const gone = session.endedAt !== undefined && now() - session.endedAt > limits.exitedMs;
      if (gone) sessions.delete(session.id);
    }
    if (!sessions.size) {
      clearInterval(sweep);
      sweep = undefined;
    }
  }, limits.sweepMs).unref();

  return {
    get size() { return sessions.size; },
    /** Starts the command as a session: on a terminal when `start` gives one (its output merged), else with pipes. */
    async start(
      start: (onOutput: (chunk: Buffer) => void) => Promise<Launched | Terminal>,
      options?: {cwdTrailer?: {marker: string; onCwd: (cwd: string) => string | undefined}},
    ): Promise<ExecSession> {
      const id = nextExecId++, log = logs && commandLog(logs, `terminal-${id}.log`);
      log?.open();
      const output = sessionOutput(limits.headCharacters, limits.tailCharacters, log);
      const streamDecoder = new TextDecoder();
      let activeOutput: ((delta: string) => void) | undefined;
      const filter = options?.cwdTrailer
        ? createTrailerFilter(options.cwdTrailer.marker, delta => activeOutput?.(delta))
        : undefined;
      const launched = await start(chunk => {
        output.push(chunk);
        if (activeOutput || filter) {
          const piece = typeof chunk === 'string' ? chunk : streamDecoder.decode(chunk, {stream: true});
          if (piece) {
            if (filter) filter.push(piece);
            else activeOutput?.(piece);
          }
        }
      }).catch(error => { log?.close(); throw error; });
      const terminal = 'write' in launched ? launched as Terminal : undefined;
      let status: ExecStatus = 'running', exitCode: number | undefined, endedSignal: string | undefined, queue: Promise<unknown> = Promise.resolve();
      const notRunning = () => failure('SESSION_NOT_RUNNING', `exec session ${session.id} has ${status}.`);
      const session: Held = {
        id, tty: !!terminal, launched, endedAt: undefined, signalled: false,
        get status() { return status; },
        get exitCode() { return exitCode; },
        get signal() { return endedSignal; },
        ended: launched.done.then((end: Ended) => {
          status = session.signalled && end.signal ? 'killed' : 'exited';
          exitCode = end.exitCode ?? undefined;
          endedSignal = end.signal ?? undefined;
        }, () => {
          status = 'exited';
        }).finally(() => {
          const tail = streamDecoder.decode();
          if (tail) {
            if (filter) filter.push(tail);
            else activeOutput?.(tail);
          }
          filter?.flush();
          log?.close();
          session.endedAt = now();
        }),
        interact(action, abort) {
          const turn = queue.then(async () => {
            if (action.input !== undefined) {
              if (!terminal) throw failure('NOT_A_TTY', `exec session ${session.id} has no terminal, so it takes no input. Start the command with tty: true to type into it.`);
              if (status !== 'running') throw notRunning();
              terminal.write(action.input);
            }
            if (action.resize) {
              if (status !== 'running') throw notRunning();
              if (!terminal) throw failure('NOT_A_TTY', `exec session ${session.id} has no terminal to resize.`);
              const size = (value: number) => Math.min(1000, Math.max(1, Math.round(value)));
              terminal.resize(size(action.resize.cols), size(action.resize.rows));
            }
            if (action.signal) {
              if (status !== 'running') throw notRunning();
              session.signalled = true;
              if (action.signal === 'interrupt') launched.kill('SIGINT');
              else if (action.signal === 'kill') launched.kill('SIGKILL');
              else void stopGroup(launched, () => session.endedAt !== undefined, limits.killGraceMs);
            }
            activeOutput = action.onOutput;
            // The wait ends with the command, the call's abort, or `waitMs`; its timer goes with it.
            const waited = new AbortController();
            try {
              await Promise.race([session.ended, delay(action.waitMs, abort ? AbortSignal.any([abort, waited.signal]) : waited.signal)]);
            } finally {
              waited.abort();
              activeOutput = undefined;
            }
            let textOut = output.unread();
            let cwdChanged: string | undefined;
            if (status !== 'running' && options?.cwdTrailer) {
              const needle = `\n${options.cwdTrailer.marker}`;
              const idx = textOut.lastIndexOf(needle);
              if (idx !== -1) {
                const endedIn = textOut.slice(idx + needle.length).split('\n')[0];
                textOut = textOut.slice(0, idx);
                if (endedIn) cwdChanged = options.cwdTrailer.onCwd(endedIn);
              }
            }
            return {text: textOut, status, exitCode, signal: endedSignal, ...(cwdChanged ? {cwdChanged} : {})};
          });
          queue = turn.catch(() => {});
          return turn;
        },
      };
      sessions.set(session.id, session);
      sweepLater();
      return session;
    },
    get(id: number): ExecSession {
      const session = sessions.get(id);
      if (!session) throw failure('SESSION_NOT_FOUND', `no exec session ${id}: it ended and was removed, or never existed.`);
      return session;
    },
    /** Every running session killed (SIGKILL to its group) and waited for; the registry is emptied. */
    async terminateAll() {
      const all = [...sessions.values()];
      sessions.clear();
      for (const session of all) if (session.status === 'running') {
        session.signalled = true;
        session.launched.kill('SIGKILL');
      }
      await Promise.allSettled(all.map(session => session.ended));
    },
  };
}
export type ExecSessions = ReturnType<typeof createExecSessions>;

export type CommandLogHome = Pick<ToolContext, 'taskDir' | 'write'>;
export type CommandArchive = {file: string; fd: number; bytes: number; tail: Buffer};

/** Keep the same artifact and its write position if a command moves into the background. */
export function commandLog({taskDir, write = work => work()}: CommandLogHome, name: string) {
  let file: string | undefined, fd: number | undefined, error: string | undefined;
  return {
    open() {
      try {
        ({file, fd} = write(() => openNewSessionTmpFile(taskDir, name)));
      } catch (cause) {
        error = `could not open the full log: ${String(cause)}`;
      }
    },
    get file() {return file;},
    get error() {return error;},
    push(chunk: Buffer) {
      if (fd === undefined || error) return;
      try {
        write(() => writeFileSync(fd!, chunk));
      } catch (cause) {
        error = `could not write the full log: ${String(cause)}`;
      }
    },
    archive(bytes: number, tail: Buffer): CommandArchive | undefined {
      return fd === undefined || error ? undefined : {file: file!, fd, bytes, tail};
    },
    release() {fd = undefined;},
    close() {
      if (fd === undefined) return;
      closeSync(fd);
      fd = undefined;
    },
  };
}

/** Small outputs stay inline. Large outputs keep a bounded preview and append to an artifact as they arrive. */
export function captureStream(home: CommandLogHome | undefined, name: string, inlineBytes: number) {
  const chunks: Buffer[] = [], keep = Math.min(inlineBytes, 32 * 1024), log = home && commandLog(home, name);
  let bytes = 0, head: Buffer | undefined, tail: Buffer = Buffer.alloc(0);
  const appendTail = (chunk: Buffer) => {
    tail = chunk.length >= keep ? Buffer.from(chunk.subarray(-keep)) : Buffer.concat([tail.subarray(-Math.max(0, keep - chunk.length)), chunk]);
  };
  return {
    push(chunk: Buffer) {
      bytes += chunk.length;
      if (!head && (!log || bytes <= inlineBytes)) {
        chunks.push(chunk);
        return;
      }
      if (!head) {
        head = Buffer.concat([...chunks, chunk], keep);
        log!.open();
        for (const previous of chunks) { log!.push(previous); appendTail(previous); }
        chunks.length = 0;
      }
      log!.push(chunk);
      appendTail(chunk);
    },
    text() {
      if (!head) return Buffer.concat(chunks, bytes).toString('utf8');
      const trailing = tail.subarray(Math.max(0, tail.length - (bytes - head.length)));
      const note = log!.error ? `[${log!.error}]` : `[Output exceeds the inline preview. Full log: ${log!.file}]`;
      return [head.toString('utf8').replace(/�$/, ''), note, trailing.toString('utf8').replace(/^�+/, '')].join('\n');
    },
    archive: () => log?.archive(bytes, tail),
    close: () => log?.close(),
    release: () => log?.release(),
  };
}

// --- background processes (5.3, 5.5) -------------------------------------------------------------------------------

export const BACKGROUND_LIMITS = Object.freeze({
  // A moved or started process has no deadline: it runs until it ends, `bg_kill`, the chat's Stop or its disposal.
  running: 8, killGraceMs: 2000,
  status: {stdout: {bytes: 16_384, lines: 400}, stderr: {bytes: 8192, lines: 200}},
  ending: {stdout: {bytes: 8192, lines: 40}, stderr: {bytes: 4096, lines: 20}},
  monitor: {batchMs: 200, lineCharacters: 2000, eventsPerMinute: 200, defaultMs: 5 * 60_000, minMs: 1000, maxMs: 24 * 3_600_000, batch: {bytes: 8192, lines: 60}},
  watch: {cooldownMs: 5_000, maxStrikes: 8, lineCharacters: 500},
});

const SECRET_PATTERNS: readonly {kind: string; pattern: RegExp; keepPrefix?: boolean}[] = [
  {kind: 'private-key', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{10,4096}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g},
  {kind: 'anthropic-key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g},
  {kind: 'openai-key', pattern: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g},
  {kind: 'github-token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/g},
  {kind: 'gitlab-token', pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/g},
  {kind: 'slack-token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g},
  {kind: 'aws-access-key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g},
  {kind: 'stripe-key', pattern: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/g},
  {kind: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g},
  {kind: 'hf-token', pattern: /\bhf_[A-Za-z0-9]{20,}\b/g},
  {kind: 'npm-token', pattern: /\bnpm_[A-Za-z0-9]{20,}\b/g},
  {kind: 'pypi-token', pattern: /\bpypi-[A-Za-z0-9_-]{24,}\b/g},
  {kind: 'bearer-token', pattern: /(\bBearer\s+)[A-Za-z0-9._-]{24,}/g, keepPrefix: true},
  {kind: 'env-secret', pattern: /(\b(?:[A-Z0-9_]*_)?(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|PASSWORD)\s*=\s*['"]?)(?!\[REDACTED)([^\s'"`]{12,})/g, keepPrefix: true},
];

/** Redacts high-confidence API keys, tokens, and private keys from text. */
export function scrubSecrets(value: string): string {
  let out = value;
  for (const {kind, pattern, keepPrefix} of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    out = keepPrefix
      ? out.replace(pattern, (_m, prefix: string) => `${prefix}[REDACTED:${kind}]`)
      : out.replace(pattern, `[REDACTED:${kind}]`);
  }
  return out;
}

/** Boundary-safe streaming secret scrubber: holds at most an incomplete line / overlap suffix so secrets split
 * across arbitrary pipe chunk boundaries are still cleanly redacted while `peek()` stays synchronously readable. */
export class StreamingSecretScrubber {
  readonly #decoder = new TextDecoder();
  readonly #overlapChars: number;
  #pending = '';

  constructor(overlapChars = 160) {
    this.#overlapChars = Math.max(32, overlapChars);
  }

  push(chunk: Buffer | string): string {
    const piece = typeof chunk === 'string' ? chunk : this.#decoder.decode(chunk, {stream: true});
    if (!piece) return '';
    this.#pending += piece;
    // If inside an unfinished PEM block, wait until END or cap at 8 KiB.
    const beginPem = this.#pending.lastIndexOf('-----BEGIN ');
    if (beginPem !== -1 && this.#pending.indexOf('-----END ', beginPem) === -1 && this.#pending.length - beginPem < 8192) {
      return '';
    }
    const lastNewline = this.#pending.lastIndexOf('\n');
    if (lastNewline !== -1) {
      const complete = this.#pending.slice(0, lastNewline + 1);
      this.#pending = this.#pending.slice(lastNewline + 1);
      return scrubSecrets(complete);
    }
    if (this.#pending.length > this.#overlapChars * 2) {
      const cut = this.#pending.length - this.#overlapChars;
      const head = this.#pending.slice(0, cut);
      this.#pending = this.#pending.slice(cut);
      return scrubSecrets(head);
    }
    return '';
  }

  /** Synchronously previews scrubbed pending bytes without committing them yet. */
  peek(): string {
    return this.#pending ? scrubSecrets(this.#pending) : '';
  }

  /** Flushes any remaining bytes at stream end. */
  flush(): string {
    const rest = this.#pending + this.#decoder.decode();
    this.#pending = '';
    return rest ? scrubSecrets(rest) : '';
  }
}

export interface WatchPatternOption {
  pattern: string | RegExp;
  cooldownMs?: number | undefined;
  maxStrikes?: number | undefined;
}

export interface BackgroundStartOptions {
  title: string;
  cwd: string;
  watchPatterns?: readonly (string | RegExp | WatchPatternOption)[] | undefined;
  watchCooldownMs?: number | undefined;
  watchMaxStrikes?: number | undefined;
  heartbeatSeconds?: number | undefined;
  onOutput?: ((delta: string) => void) | undefined;
}
type BackgroundStatus = 'running' | 'exited' | 'killed' | 'failed';
export interface BackgroundEntry {
  id: string;
  title: string;
  kind: 'terminal' | 'monitor';
  pid: number | undefined;
  cwd: string;
  startedAt: number;
  endedAt?: number;
  state: {status: BackgroundStatus; exitCode?: number | null; signal?: string | null; error?: string};
  /** Why the daemon stopped it: its deadline, a monitor's flood, `bg_kill`, or cleanup. */
  stoppedFor?: 'deadline' | 'events' | 'kill' | 'cleanup';
  /** Set when it ends (unless `bg_kill` or cleanup stopped it); cleared by `bg_status` and by the message that tells it. */
  unreported: boolean;
  /** A monitor's events so far. */
  events: number;
  stdout: ReturnType<typeof streamLog>;
  stderr: ReturnType<typeof streamLog>;
  logs: {stdout: string; stderr: string};
}

/** A stream's last 16 KB (boundary-safe secret-scrubbed), and how many raw bytes came in all. */
function streamLog(keep = 16_384) {
  let kept = Buffer.alloc(0), total = 0;
  const scrubber = new StreamingSecretScrubber();
  const appendKept = (text: string) => {
    if (!text) return;
    const bytes = Buffer.from(text, 'utf8');
    kept = Buffer.concat([kept, bytes]);
    if (kept.length > keep) kept = kept.subarray(kept.length - keep);
  };
  return {
    push(chunk: Buffer, bytes = chunk.length) {
      total += bytes;
      appendKept(scrubber.push(chunk));
    },
    flush() {
      appendKept(scrubber.flush());
    },
    get total() { return total; },
    get text() {
      const committed = kept.toString('utf8').replace(/^�+/, '');
      const tail = scrubber.peek();
      if (!tail) return committed;
      const combined = committed + tail;
      const buf = Buffer.from(combined, 'utf8');
      return buf.length > keep ? buf.subarray(buf.length - keep).toString('utf8').replace(/^�+/, '') : combined;
    },
  };
}

/** `<s>s` under a minute, else `<m>m<ss>s`. */
const elapsed = (ms: number) => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`;
};
/** How it ended, as a process line says it. */
function exitOf(entry: BackgroundEntry): string {
  if (entry.state.status === 'running') return 'exit -';
  if (entry.stoppedFor === 'deadline') return 'expired';
  if (entry.stoppedFor === 'events') return 'event limit';
  if (entry.state.signal) return entry.state.signal;
  if (entry.state.exitCode !== undefined && entry.state.exitCode !== null) return `exit ${entry.state.exitCode}`;
  return entry.state.status;
}
/** A process line (`describe`). */
export function describe(entry: BackgroundEntry, now = Date.now()): string {
  return `${entry.id} [${entry.state.status}] "${entry.title}" (pid ${entry.pid ?? '?'}, ${elapsed((entry.endedAt ?? now) - entry.startedAt)}, ${exitOf(entry)}, ${entry.cwd}, `
    + `stdout ${formatSize(entry.stdout.total)}, stderr ${formatSize(entry.stderr.total)})`;
}
/** A stream's section: `stdout: (empty)`, or its neutralised tail, with where the full log is when cut. */
export function outputSection(label: 'stdout' | 'stderr', entry: BackgroundEntry, limits: {bytes: number; lines: number}): string {
  const log = entry[label];
  if (!log.total) return `${label}: (empty)`;
  // A moved command's own folder line (the shell tool's trailer) is not its output.
  const {value, cut} = lastOf(log.text.replace(/\n?__AUX_FINAL_CWD__[^\n]*\n?$/, '').replace(/\n+$/, ''), limits.bytes, limits.lines), partial = cut || log.total > Buffer.byteLength(log.text);
  return `${label}:\n${neutralizePromptInjectionSyntax(value)}${partial ? `\n[${label} truncated: showing last ${formatSize(Buffer.byteLength(value))} of ${formatSize(log.total)}. Full log: ${entry.logs[label]}]` : ''}`;
}
/** The message when a process ends (5.5 (c)). */
export function endingText(entry: BackgroundEntry, {eventsPerMinute = BACKGROUND_LIMITS.monitor.eventsPerMinute, limits = BACKGROUND_LIMITS.ending} = {}): string {
  const label = `${entry.id} "${entry.title}"`, took = elapsed((entry.endedAt ?? Date.now()) - entry.startedAt), events = `${entry.events} event(s)`;
  const error = entry.state.status === 'failed' && entry.state.error ? `Error: ${entry.state.error}` : undefined;
  const stderr = entry.stderr.total ? outputSection('stderr', entry, limits.stderr) : undefined;
  if (entry.kind === 'monitor') {
    const head = entry.stoppedFor === 'deadline'
      ? `Monitor ${label} expired after ${took} with ${events}. Call bg_monitor again to continue watching.${entry.events ? '' : ' No events arrived. Check the filter and make sure each pipe flushes on every line.'}`
      : entry.stoppedFor === 'events' ? `Monitor ${label} was stopped after ${events}: more than ${eventsPerMinute} events within a minute. Restart with a filter that emits only actionable lines.`
        : `Monitor ${label} exited (${exitOf(entry)}) after ${took} with ${events}.`;
    return [head, error, stderr].filter(Boolean).join('\n\n');
  }
  const how = entry.stoppedFor === 'deadline' ? 'was stopped at its deadline' : entry.state.status === 'killed' ? 'was killed' : `exited (${exitOf(entry)})`;
  return [`Background terminal ${label} ${how} after ${took}.`, error, outputSection('stdout', entry, limits.stdout), stderr].filter(Boolean).join('\n\n');
}

// The full logs are written by the daemon, outside the sandbox, so they are never opened through a path a chat's command
// can prepare. They go to `background` in the account's task folder, which a chat's sandbox reads but (read-only, Auto)
// cannot write; neither that folder nor one above it can be renamed by any sandbox, so making `background` follows no link.
// Under full access only Aux's control home is closed to a command, so each file is also made new with no link followed
// anywhere in its path (macOS's O_NOFOLLOW_ANY, which Node has no name for) and written through the descriptor kept from then.
const NEW_LOG = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_EXCL | (process.platform === 'darwin' ? 0x2000_0000 : constants.O_NOFOLLOW);

/** Removes a chat's background log files from `folder` (its account's `background`): the registry's own upkeep, and a
 * deleted chat's, whose registry may never have been made in this run of the daemon. Each step goes through `step` (the write
 * boundary, quietly). */
export function removeBackgroundLogs(folder: string, chat: string, step: <R>(work: () => R) => R | undefined = work => { try { return work(); } catch { return undefined; } }): void {
  for (const name of step(() => readdirSync(folder)) ?? []) {
    if (name.startsWith(`${chat}.`) && /^\.(?:bt|mon)-\d+\.std(?:out|err)\.log$/.test(name.slice(chat.length))) step(() => rmSync(path.join(folder, name), {force: true}));
  }
}

/** A chat's background processes: at most 8 running; each one's output kept as a tail and written in full to the account's
 * `background` folder while the registry lives. Endings nobody has seen and monitors' lines reach the chat as one message
 * (`deliver`); one that fails is kept for the next. `stopAll` (the chat archived or deleted, the daemon's `coder` stop) stops
 * every one, removes the logs and admits no more. */
export function createBackgroundProcesses({taskDir, write = work => work(), deliver, limits = BACKGROUND_LIMITS, now = Date.now}: {
  /** The chat's task folder, `<account's task folder>/sessions/<chat id>`. */
  taskDir: string;
  /** The write boundary's `sync`, for the log files. */
  write?: <R>(work: () => R) => R;
  /** Sends the chat a system message of kind `background_process` with this text. */
  deliver(text: string): Promise<unknown>;
  limits?: typeof BACKGROUND_LIMITS;
  now?: () => number;
}) {
  type Own = {launched?: Launched; settled: boolean; signalled: boolean; done: Promise<void>; timers: NodeJS.Timeout[]};
  const entries: BackgroundEntry[] = [], held = new Map<BackgroundEntry, Own>();
  /** Stops the group, remembering that the daemon signalled it: whatever code it then ends with, it was killed. */
  const stop = (own: Own) => stopGroup(own.launched!, () => own.settled, limits.killGraceMs, () => void (own.signalled = true));
  const counters = {terminal: 0, monitor: 0};
  let closed = false, batches: string[] = [], sending: Promise<void> | undefined, again = false;
  const running = () => entries.filter(entry => entry.state.status === 'running').length;
  const chat = path.basename(taskDir), account = path.dirname(path.dirname(taskDir)), open = new Map<BackgroundEntry, {stdout: number | undefined; stderr: number | undefined}>();
  /** A step of the logs' upkeep through the boundary; one refused (the daemon is closing) or failed is left out: the tail
   * still has the output. */
  const quietly = <R>(work: () => R): R | undefined => {
    try {
      return write(work);
    } catch {
      return undefined;
    }
  };
  /** Removes this chat's log files: an earlier run's with the first process, this one's when the registry closes. */
  const clearLogs = (folder: string) => removeBackgroundLogs(folder, chat, quietly);
  let logDir: string | undefined;
  /** The logs' folder, made with the first process; without it there are no log files, only the tails. */
  const logFolder = () => {
    if (logDir) return logDir;
    logDir = quietly(() => {
      const folder = path.join(realpathSync(account), 'background');
      mkdirSync(folder, {recursive: true, mode: 0o700});
      return folder;
    });
    if (logDir) clearLogs(logDir);
    return logDir ?? path.join(account, 'background');
  };
  const log = (entry: BackgroundEntry, stream: 'stdout' | 'stderr', chunk: Buffer) => {
    const fd = open.get(entry)?.[stream];
    if (fd !== undefined) quietly(() => writeSync(fd, chunk));
  };
  /** An ended process's logs are closed; what a straggler of its group prints after is kept by the tail alone. */
  const closeLogs = (entry: BackgroundEntry) => {
    for (const fd of Object.values(open.get(entry) ?? {})) {
      try {
        if (fd !== undefined) closeSync(fd);
      } catch {
        // Closed already.
      }
    }
    open.delete(entry);
  };

  /** Sends what is pending as one message, one send at a time; a failure puts it back for the next. */
  function send() {
    if (sending) {
      again = true;
      return;
    }
    sending = (async () => {
      await new Promise(resolve => setImmediate(resolve));
      const endings = entries.filter(entry => entry.unreported);
      const parts = [...batches, ...endings.map(entry => endingText(entry, {eventsPerMinute: limits.monitor.eventsPerMinute, limits: limits.ending}))];
      if (!parts.length || closed) return;
      const taken = batches;
      batches = [];
      for (const entry of endings) entry.unreported = false;
      try {
        await deliver(parts.join('\n\n'));
      } catch {
        batches = [...taken, ...batches];
        for (const entry of endings) entry.unreported = true;
      }
    })().finally(() => {
      sending = undefined;
      if (again) {
        again = false;
        send();
      }
    });
  }

  function admit(kind: 'terminal' | 'monitor', title: string, cwd: string, archives: Partial<Record<'stdout' | 'stderr', CommandArchive>> = {}): BackgroundEntry {
    if (closed) throw new Error(BACKGROUND_TEXT.closed);
    if (running() >= limits.running) throw new Error(BACKGROUND_TEXT.tooMany(limits.running));
    const id = kind === 'monitor' ? `mon-${++counters.monitor}` : `bt-${++counters.terminal}`, folder = logFolder();
    const logPath = (stream: 'stdout' | 'stderr') => archives[stream]?.file ?? path.join(folder, `${chat}.${id}.${stream}.log`);
    const entry: BackgroundEntry = {id, title, kind, pid: undefined, cwd, startedAt: now(), state: {status: 'running'}, unreported: false, events: 0,
      stdout: streamLog(), stderr: streamLog(), logs: {stdout: logPath('stdout'), stderr: logPath('stderr')}};
    const openLog = (stream: 'stdout' | 'stderr') => {
      const archive = archives[stream];
      if (!archive) return quietly(() => openSync(entry.logs[stream], NEW_LOG, 0o600));
      entry[stream].push(archive.tail, archive.bytes);
      return archive.fd;
    };
    open.set(entry, {stdout: openLog('stdout'), stderr: openLog('stderr')});
    entries.push(entry);
    return entry;
  }

  /** Follows a launched process to its end; an ending the daemon did not cause by `bg_kill` or cleanup is marked unreported
   * and sent. */
  function follow(entry: BackgroundEntry, launched: Launched, onEnd: () => void = () => {}) {
    entry.pid = launched.pid;
    const own: Own = {launched, settled: false, signalled: false, timers: [], done: Promise.resolve()};
    held.set(entry, own);
    own.done = launched.done.then((end: Ended) => {
      entry.state = {status: end.signal || own.signalled ? 'killed' : 'exited', exitCode: end.exitCode, signal: end.signal};
    }, (error: unknown) => {
      entry.state = {status: 'failed', error: error instanceof Error ? error.message : String(error)};
    }).finally(() => {
      own.settled = true;
      entry.endedAt = now();
      entry.stdout.flush();
      entry.stderr.flush();
      for (const timer of own.timers) clearTimeout(timer);
      onEnd();
      closeLogs(entry);
      if (entry.stoppedFor === 'kill' || entry.stoppedFor === 'cleanup' || closed) return;
      entry.unreported = true;
      send();
    });
  }
  /** Stops it for a reason the chat is told with its ending (its deadline, a monitor's flood). */
  function expire(entry: BackgroundEntry, reason: 'deadline' | 'events') {
    const own = held.get(entry);
    if (!own?.launched || entry.state.status !== 'running' || entry.stoppedFor) return;
    entry.stoppedFor = reason;
    void stop(own);
  }
  const sinks = (entry: BackgroundEntry, onStdoutChunk?: (chunk: Buffer) => void, onStderrChunk?: (chunk: Buffer) => void) => ({
    onStdout(chunk: Buffer) {
      entry.stdout.push(chunk);
      log(entry, 'stdout', chunk);
      onStdoutChunk?.(chunk);
    },
    onStderr(chunk: Buffer) {
      entry.stderr.push(chunk);
      log(entry, 'stderr', chunk);
      onStderrChunk?.(chunk);
    },
  });

  function compileWatchers(
    entry: BackgroundEntry,
    specs: readonly (string | RegExp | WatchPatternOption)[],
    defaultCooldownMs: number,
    defaultMaxStrikes: number,
  ) {
    const rules = specs.map(spec => {
      const raw = typeof spec === 'string' || spec instanceof RegExp ? {pattern: spec} : spec;
      const regex = raw.pattern instanceof RegExp
        ? new RegExp(raw.pattern.source, raw.pattern.flags.replace(/g/g, ''))
        : new RegExp(raw.pattern);
      return {
        label: regex.source,
        regex,
        cooldownMs: Math.max(0, raw.cooldownMs ?? defaultCooldownMs),
        maxStrikes: Math.max(1, raw.maxStrikes ?? defaultMaxStrikes),
        lastMatchedAt: -Infinity,
        strikes: 0,
        tripped: false,
      };
    });
    const lineLimit = limits.watch?.lineCharacters ?? 500;
    const makeStreamWatcher = (streamName: 'stdout' | 'stderr') => {
      const scrubber = new StreamingSecretScrubber();
      let partial = '';
      const checkLine = (rawLine: string) => {
        const line = rawLine.trimEnd();
        if (!line) return;
        const ts = now();
        for (const rule of rules) {
          if (rule.tripped) continue;
          if (!rule.regex.test(line)) continue;
          if (ts - rule.lastMatchedAt < rule.cooldownMs) {
            rule.strikes++;
            if (rule.strikes >= rule.maxStrikes) {
              rule.tripped = true;
              batches.push(
                `Watch pattern /${rule.label}/ on ${entry.id} "${entry.title}" muted after ${rule.strikes} rapid matches within cooldown (circuit breaker). `
                + `Full output remains available via bg_status(id: "${entry.id}").`,
              );
              send();
            }
            continue;
          }
          rule.lastMatchedAt = ts;
          rule.strikes = 0;
          const clipped = line.length > lineLimit ? `${line.slice(0, lineLimit - 1)}…` : line;
          batches.push(
            `Watch match on ${entry.id} "${entry.title}" (${streamName}, /${rule.label}/):\n${neutralizePromptInjectionSyntax(clipped)}`,
          );
          send();
        }
      };
      const feed = (text: string) => {
        if (!text) return;
        let start = 0;
        for (let end = text.indexOf('\n'); end >= 0; start = end + 1, end = text.indexOf('\n', start)) {
          checkLine(partial + text.slice(start, end));
          partial = '';
        }
        partial += text.slice(start);
        if (partial.length > lineLimit * 2) partial = partial.slice(0, lineLimit * 2);
      };
      return {
        push(chunk: Buffer) { feed(scrubber.push(chunk)); },
        flush() {
          feed(scrubber.flush());
          if (partial) {
            checkLine(partial);
            partial = '';
          }
        },
      };
    };
    const stdoutWatcher = makeStreamWatcher('stdout');
    const stderrWatcher = makeStreamWatcher('stderr');
    return {
      onStdout: (chunk: Buffer) => stdoutWatcher.push(chunk),
      onStderr: (chunk: Buffer) => stderrWatcher.push(chunk),
      flush: () => { stdoutWatcher.flush(); stderrWatcher.flush(); },
    };
  }

  function attachHeartbeat(entry: BackgroundEntry, heartbeatSeconds: number | undefined) {
    if (!heartbeatSeconds || !Number.isFinite(heartbeatSeconds) || heartbeatSeconds <= 0) return;
    const intervalMs = Math.max(100, Math.round(heartbeatSeconds * 1000));
    const own = held.get(entry);
    if (!own) return;
    const timer = setInterval(() => {
      if (closed || own.settled || entry.state.status !== 'running') return;
      const lastLine = entry.stdout.text.trimEnd().split('\n').at(-1)?.slice(0, 200) ?? '';
      const pulse = [
        `Heartbeat for ${entry.id} "${entry.title}" (${elapsed(now() - entry.startedAt)}, stdout ${formatSize(entry.stdout.total)}, stderr ${formatSize(entry.stderr.total)}).`,
        ...(lastLine ? [`Last stdout: ${neutralizePromptInjectionSyntax(lastLine)}`] : []),
      ].join('\n');
      batches.push(pulse);
      send();
    }, intervalMs);
    timer.unref?.();
    own.timers.push(timer);
  }
  async function launch(entry: BackgroundEntry, start: Start, own: ReturnType<typeof sinks>, onEnd?: () => void) {
    try {
      follow(entry, await start(own.onStdout, own.onStderr), onEnd);
    } catch (error) {
      entry.state = {status: 'failed', error: error instanceof Error ? error.message : String(error)};
      entry.endedAt = now();
      closeLogs(entry);
      throw error;
    }
  }

  return {
    entries: () => [...entries],
    /** `bg_start`: a terminal with no input; supports optional regex `watchPatterns` (cooldown + strike circuit breaker)
     * and opt-in `heartbeatSeconds`; the chat is told when it ends. */
    async start(
      {title, cwd, watchPatterns, watchCooldownMs, watchMaxStrikes, heartbeatSeconds, onOutput}: BackgroundStartOptions,
      start: Start,
    ): Promise<BackgroundEntry> {
      const entry = admit('terminal', title, cwd);
      const watchers = watchPatterns?.length
        ? compileWatchers(
            entry,
            watchPatterns,
            watchCooldownMs ?? limits.watch?.cooldownMs ?? 5_000,
            watchMaxStrikes ?? limits.watch?.maxStrikes ?? 8,
          )
        : undefined;
      const outDec = onOutput ? new TextDecoder() : undefined;
      const errDec = onOutput ? new TextDecoder() : undefined;
      const onStdoutChunk = (chunk: Buffer) => {
        watchers?.onStdout(chunk);
        if (onOutput && outDec) {
          const piece = typeof chunk === 'string' ? chunk : outDec.decode(chunk, {stream: true});
          if (piece) onOutput(piece);
        }
      };
      const onStderrChunk = (chunk: Buffer) => {
        watchers?.onStderr(chunk);
        if (onOutput && errDec) {
          const piece = typeof chunk === 'string' ? chunk : errDec.decode(chunk, {stream: true});
          if (piece) onOutput(piece);
        }
      };
      await launch(
        entry,
        start,
        sinks(entry, (watchers || onOutput) ? onStdoutChunk : undefined, (watchers || onOutput) ? onStderrChunk : undefined),
        () => {
          watchers?.flush();
          if (onOutput && outDec) {
            const tail = outDec.decode();
            if (tail) onOutput(tail);
          }
          if (onOutput && errDec) {
            const tail = errDec.decode();
            if (tail) onOutput(tail);
          }
        },
      );
      attachHeartbeat(entry, heartbeatSeconds);
      return entry;
    },
    /** `bg_monitor`: every stdout line is an event; each 200 ms batch is sent to the chat (5.5 (d)), each line cut at 2,000
     * characters; it expires after `timeoutMs`, and is stopped when it gives more than 200 events in a minute. */
    async monitor({title, cwd, timeoutMs}: {title: string; cwd: string; timeoutMs: number}, start: Start): Promise<BackgroundEntry> {
      const entry = admit('monitor', title, cwd), {batchMs, lineCharacters, eventsPerMinute, batch: shown} = limits.monitor;
      let partial = '', pending: string[] = [], timer: NodeJS.Timeout | undefined;
      const recent: number[] = [];
      const flush = () => {
        timer = undefined;
        if (!pending.length) return;
        const lines = pending;
        pending = [];
        const {value, cut} = lastOf(lines.join('\n'), shown.bytes, shown.lines);
        batches.push(`Monitor ${entry.id} "${entry.title}": ${lines.length} new event(s).\n${neutralizePromptInjectionSyntax(value)}`
          + (cut ? `\n[Showing the newest ${value.split('\n').length} of ${lines.length} events. bg_status(id: "${entry.id}") has the full output.]` : ''));
        send();
      };
      const decoder = new TextDecoder();
      const event = (line: string) => {
        pending.push(line.length > lineCharacters ? line.slice(0, lineCharacters) : line);
        entry.events++;
        const minuteAgo = now() - 60_000;
        recent.push(now());
        while (recent.length && recent[0]! < minuteAgo) recent.shift();
        if (recent.length > eventsPerMinute) expire(entry, 'events');
      };
      // The line not yet ended keeps only what an event shows of it, and each chunk is searched for its own line ends: a
      // process that never prints a newline costs no more than one cut line.
      const keep = (piece: string) => {
        if (partial.length < lineCharacters) partial += piece.slice(0, lineCharacters - partial.length);
      };
      const onLine = (chunk: Buffer) => {
        const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, {stream: true});
        let start = 0;
        for (let end = text.indexOf('\n'); end >= 0; start = end + 1, end = text.indexOf('\n', start)) {
          keep(text.slice(start, end));
          event(partial);
          partial = '';
        }
        keep(text.slice(start));
        if (pending.length) timer ??= setTimeout(flush, batchMs);
      };
      await launch(entry, start, sinks(entry, onLine), () => {
        if (partial) event(partial);
        clearTimeout(timer);
        flush();
      });
      held.get(entry)!.timers.push(setTimeout(() => expire(entry, 'deadline'), timeoutMs).unref());
      return entry;
    },
    /** A coding chat's foreground command moved here (5.1 rule 5), running until it ends or is stopped; undefined when 8
     * are already running or the registry is closed (the caller goes on as before). */
    adopt({title, cwd, launched, stdout, stderr}: {title: string; cwd: string; launched: Launched; stdout: string | CommandArchive; stderr: string | CommandArchive}): {entry: BackgroundEntry; sinks: {onStdout(chunk: Buffer): void; onStderr(chunk: Buffer): void}} | undefined {
      if (closed || running() >= limits.running) return undefined;
      const entry = admit('terminal', title, cwd, {...typeof stdout !== 'string' && {stdout}, ...typeof stderr !== 'string' && {stderr}}), own = sinks(entry);
      if (typeof stdout === 'string' && stdout) own.onStdout(Buffer.from(stdout));
      if (typeof stderr === 'string' && stderr) own.onStderr(Buffer.from(stderr));
      follow(entry, launched);
      return {entry, sinks: own};
    },
    find(id: string): BackgroundEntry {
      const entry = entries.find(candidate => candidate.id === id);
      if (!entry) throw new Error(`Unknown terminal id "${id}". Known: ${entries.map(known => known.id).join(', ') || 'none'}.`);
      return entry;
    },
    /** `bg_kill` for one: what it says of the process, having stopped it (Aux's own tools/shell.mjs). */
    async kill(entry: BackgroundEntry): Promise<string> {
      const own = held.get(entry), wasRunning = entry.state.status === 'running';
      const leftovers = !wasRunning && !!own?.launched && groupAlive(own.launched, own.settled);
      let stopped = true;
      if (own?.launched && (wasRunning || leftovers)) {
        if (wasRunning) entry.stoppedFor = 'kill';
        stopped = await stop(own);
        if (wasRunning) await own.done;
      }
      entry.unreported = false;
      const label = `${entry.id} "${entry.title}"`, how = exitOf(entry);
      if (!stopped) return BACKGROUND_TEXT.notStopped(label);
      if (!wasRunning) return BACKGROUND_TEXT.alreadyEnded(label, entry.state.status, how, leftovers);
      return entry.state.status === 'killed' ? BACKGROUND_TEXT.killed(label, how) : BACKGROUND_TEXT.endedFirst(label, how);
    },
    /** Every process stopped (SIGTERM, 2 s, SIGKILL) and waited for; none start after, and nothing more is sent. */
    async stopAll() {
      closed = true;
      await Promise.allSettled([...held.entries()].map(async ([entry, own]) => {
        for (const timer of own.timers) clearTimeout(timer);
        if (!own.launched || own.settled) return;
        entry.stoppedFor = 'cleanup';
        await stop(own);
        await own.done;
      }));
      for (const entry of [...open.keys()]) closeLogs(entry);
      if (logDir) clearLogs(logDir);
    },
  };
}
export type BackgroundProcesses = ReturnType<typeof createBackgroundProcesses>;

// --- the tools -----------------------------------------------------------------------------------------------------

type Text = {content: {type: 'text'; text: string}[]; details: Record<string, unknown>; isError?: boolean};
const reply = (value: string, details: Record<string, unknown> = {}): Text => ({content: [{type: 'text', text: value}], details});

/** `bash_interact` (5.3a): a failure is an error result, never a throw. */
export function bashInteract(sessions: ExecSessions, {readOnly = false}: {readOnly?: boolean} = {}) {
  return async (
    _toolCallId: string,
    input: {exec_session_id: number; input?: string; signal?: 'interrupt' | 'terminate' | 'kill'; resize?: {cols: number; rows: number}; wait_ms?: number},
    signal?: AbortSignal,
    onUpdate?: (partial: ToolResult) => void,
  ): Promise<Text> => {
    try {
      if (readOnly && input.input !== undefined) throw new Error(BACKGROUND_TEXT.readOnlyInput);
      const session = sessions.get(input.exec_session_id);
      const acted = input.input !== undefined || !!input.signal || !!input.resize;
      const waitMs = Math.min(30_000, Math.max(250, input.wait_ms ?? (acted ? 250 : 5000)));
      const {text: output, status, exitCode, cwdChanged} = await session.interact({
        input: input.input,
        resize: input.resize,
        signal: input.signal,
        waitMs,
        ...(onUpdate ? {onOutput: delta => onUpdate({content: [], details: {outputDelta: delta}})} : {}),
      }, signal);
      const parts = [output, cwdChanged ? `[bash] current cwd changed to ${cwdChanged}` : undefined, sessionState(session)].filter(Boolean);
      return {...reply(parts.join('\n'), {runtime: 'local-terminal', tty: session.tty, execSessionId: session.id, status, exitCode}), isError: false};
    } catch (error) {
      return {...reply(error instanceof Error ? error.message : String(error), {runtime: 'local-terminal'}), isError: true};
    }
  };
}

/** The `bg_*` tools (5.3) on a chat's registry; `start` launches a command in a folder. */
export function backgroundTools(registry: BackgroundProcesses, {start, folder, readOnly = false, limits = BACKGROUND_LIMITS}: {
  start: (command: string, cwd: string) => Start;
  /** The folder a `working_dir` names (the chat's shell folder when none). */
  folder: (given?: string) => string;
  readOnly?: boolean;
  limits?: typeof BACKGROUND_LIMITS;
}) {
  const writable = (tool: string) => {
    if (readOnly) throw new Error(BACKGROUND_TEXT.readOnlyTool(tool));
  };
  return {
    bg_start: async (
      _toolCallId: string,
      {title, command, working_dir, watch_patterns, watch_cooldown_ms, heartbeat_seconds}: {
        title: string;
        command: string;
        working_dir?: string;
        watch_patterns?: string[];
        watch_cooldown_ms?: number;
        heartbeat_seconds?: number;
      },
      _signal?: AbortSignal,
      onUpdate?: (partial: ToolResult) => void,
    ) => {
      writable('bg_start');
      const cwd = folder(working_dir);
      let active = true;
      try {
        const {id, pid} = await registry.start(
          {
            title,
            cwd,
            ...(watch_patterns?.length ? {watchPatterns: watch_patterns} : {}),
            ...(watch_cooldown_ms !== undefined ? {watchCooldownMs: watch_cooldown_ms} : {}),
            ...(heartbeat_seconds !== undefined ? {heartbeatSeconds: heartbeat_seconds} : {}),
            ...(onUpdate ? {
              onOutput: delta => {
                if (active) onUpdate({content: [], details: {outputDelta: delta}});
              },
            } : {}),
          },
          start(command, cwd),
        );
        return reply(`Started background terminal ${id} "${title}" (pid ${pid ?? '?'}, ${cwd}).\nThe command runs without stdin. Aux posts an event when it exits. Use bg_status(id: "${id}") to peek, bg_kill to stop it, bg_list to see all.`, {id, pid, cwd});
      } finally {
        active = false;
      }
    },
    bg_monitor: async (_toolCallId: string, {description, command, working_dir, timeout_ms: requested}: {description: string; command: string; working_dir?: string; timeout_ms?: number}) => {
      writable('bg_monitor');
      const {minMs, maxMs, defaultMs} = limits.monitor, timeoutMs = Math.min(Math.max(Math.round(requested ?? defaultMs), minMs), maxMs);
      const cwd = folder(working_dir), {id, pid} = await registry.monitor({title: description, cwd, timeoutMs}, start(command, cwd));
      return reply(`Monitor ${id} is watching "${description}" (pid ${pid ?? '?'}, ${cwd}) for ${Math.round(timeoutMs / 6e4)}m. End the turn to wait for stdout events. To stop watching, call bg_kill with ids: ["${id}"].`, {id, pid, cwd});
    },
    bg_status: async (_toolCallId: string, {id}: {id: string}) => {
      const entry = registry.find(id);
      entry.unreported = false;
      return reply([describe(entry), entry.state.status === 'failed' && entry.state.error && `Error: ${entry.state.error}`, outputSection('stdout', entry, limits.status.stdout),
        outputSection('stderr', entry, limits.status.stderr)].filter(Boolean).join('\n\n'), {id, status: entry.state.status});
    },
    bg_list: async () => {
      const entries = registry.entries();
      return reply(entries.length ? entries.map(entry => describe(entry)).join('\n') : 'No background terminals.', {count: entries.length});
    },
    bg_kill: async (_toolCallId: string, {ids: given}: {ids: string[]}) => {
      const ids = [...new Set(given)];
      if (ids.length === 0) throw new Error(BACKGROUND_TEXT.noIds);
      const entries = ids.map(id => registry.find(id));
      return reply((await Promise.all(entries.map(entry => registry.kill(entry)))).join('\n'), {ids});
    },
  };
}
