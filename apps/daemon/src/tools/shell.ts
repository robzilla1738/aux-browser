import {realpathSync} from 'node:fs';
import path from 'node:path';
import {Type} from 'typebox';
import {RESULT_BUDGET_BYTES, text, type Tool, type ToolResult} from './common.ts';
import {BASH_TEXT} from '../prompts/tool-results.ts';
import {directLauncher, isProcessNotStarted, processEnv, processNotStarted, type Launched, type LaunchOptions, type Launcher} from '../direct-launcher.ts';
import type {CommandLogHome} from './processes.ts';
import {ptyAvailable} from './pty.ts';
import {commandPrefixOf, extractCommandPrefixes, hasProcessSubstitution, parseShell} from './shell-lexer.ts';

export {directLauncher, isProcessNotStarted, processEnv, processNotStarted, type Launched, type LaunchOptions, type Launcher};
export {commandPrefixOf, extractCommandPrefixes, hasProcessSubstitution, parseShell};

// A command runs 10 minutes unless the model says otherwise, and up to a day when it does: Stop ends any of them sooner.
export const DEFAULT_TIMEOUT_MS = 600_000, BACKGROUND_TIMEOUT_MS = 120_000, MIN_TIMEOUT_MS = 1000, MAX_TIMEOUT_MS = 24 * 3_600_000;
export const LONG_SLEEP_SECONDS = 25;
export const CWD_TRAILER = '__AUX_FINAL_CWD__';
const real = (folder: string) => {
  try {
    return realpathSync(folder);
  } catch {
    return folder;
  }
};

/** A command ready to launch: the program, under the chat's sandbox or `unconfined` (Full access, or outside it). `cwd`: the
 * folder on this Mac it starts from, when not the command's own (a command on an SSH host starts its ssh client elsewhere). */
export type Prepared = {file: string; args: string[]; env: Record<string, string>; unconfined?: boolean; cwd?: string};

export interface ShellContext {
  /** The chat's shell state (`tool_state.bash`): where the next command starts. Updated when a command changes folder. */
  shell: {cwd: string};
  launch?: Launcher;
  /** The environment and wrapping a command gets: the agent runtime's folders and the sandbox built from the chat's permission.
   * `outside` is a run the person allowed outside the sandbox (`escalate`). */
  prepare?: (command: {file: string; args: string[]; cwd: string}, options?: {outside?: boolean; tty?: boolean}) => Promise<Prepared> | Prepared;
  /** A sandboxed command failed on something the sandbox closed (a secret, a write outside the chat's folders): the person is
   * asked to run it outside the sandbox, as Codex asks. True runs it again with `prepare(…, {outside: true})`. Absent where
   * there is nobody to ask, in Read only (it writes nothing) and in Full access (nothing is closed but Aux's own files). */
  escalate?: (request: {toolCallId: string; command: string; program: string; cwd: string; refusal: string}, signal?: AbortSignal) => Promise<boolean>;
  /** The timers the time limit runs on (tests pass their own, so a limit fires when the test says, not when a clock does). */
  timers?: {set(callback: () => void, ms: number): unknown; clear(handle: unknown): void};
  /** The account's time zone (the `timezone` setting), for `get_time`. */
  timeZone?: () => string | undefined;
  now?: () => Date;
  /** The chat's exec sessions: `yield_ms` starts one (5.1's session form, 5.3a). Without them the form is refused. */
  execSessions?: import('./processes.ts').ExecSessions;
  /** A coding chat's background registry: a command still running at its limit moves there (5.1 rule 5). */
  background?: Pick<import('./processes.ts').BackgroundProcesses, 'adopt'>;
  /** The chat's foreground commands that may move to the background, each by its `move` (a message for the agent arrived). */
  foreground?: Set<(reason: string) => boolean>;
  pty?: () => import('./pty.ts').PtyModule;
  /** A prepared SSH terminal already names the local ssh client. Don't wrap it in SSH a second time. */
  ttyLauncher?: Launcher;
  /** Full output spills into the chat's artifacts before an oversized result is materialized. */
  logs?: CommandLogHome;
  inlineBytes?: () => number;
  /** Hears every program a command starts, by its process group's id: the chat's own processes, whose servers are its outputs. */
  ownProcess?: (pid: number | undefined) => void;
}

/** `bash -c command` in `cwd`, prepared (the sandbox, unless the person allowed this one `outside` it) and launched with the
 * given output handlers. */
export async function launchCommand(context: Pick<ShellContext, 'launch' | 'prepare' | 'ownProcess'>, command: string, cwd: string, onStdout: (chunk: Buffer) => void, onStderr: (chunk: Buffer) => void, outside = false): Promise<Launched> {
  const base = {file: '/bin/bash', args: ['-c', command], cwd};
  const prepared = await context.prepare?.(base, outside ? {outside} : undefined) ?? {...base, env: processEnv()};
  const launched = (context.launch ?? directLauncher)(prepared.file, prepared.args, {cwd: prepared.cwd ?? cwd, env: prepared.env, onStdout, onStderr, ...prepared.unconfined ? {unconfined: true} : {}});
  context.ownProcess?.(launched.pid);
  return launched;
}
export const YIELD_MIN_MS = 250, YIELD_MAX_MS = 30_000;

/** A program's run as `runProgram` reports it. `outside`: it ran outside the sandbox after the person's yes. */
export type ProgramRun = {stdout: string; stderr: string; exitCode: number; timedOut: boolean; outside: boolean; ms: number};
/** One program (not a shell line) run exactly as `bash` runs a command: prepared under the chat's sandbox or unconfined by
 * its access mode, through the daemon's launcher, stopped at its time limit or the call's abort, and, when the sandbox
 * refused it and the person says yes (`escalate`), run once more outside it. Computer Use's `mac_script` runs this way, so
 * it asks and allows in each mode exactly as `bash` does. */
export async function runProgram(context: Pick<ShellContext, 'launch' | 'prepare' | 'escalate' | 'ownProcess' | 'timers'>,
  {file, args, cwd, toolCallId, signal, timeoutMs}: {file: string; args: string[]; cwd: string; toolCallId: string; signal?: AbortSignal | undefined; timeoutMs?: number | undefined}): Promise<ProgramRun> {
  const limitMs = clampTimeout(timeoutMs);
  const timers = context.timers ?? {set: (callback: () => void, ms: number) => setTimeout(callback, ms), clear: (handle: unknown) => clearTimeout(handle as NodeJS.Timeout)};
  const once = async (outside: boolean): Promise<ProgramRun> => {
    signal?.throwIfAborted();
    const started = performance.now(), out: Buffer[] = [], err: Buffer[] = [];
    const prepared = await context.prepare?.({file, args, cwd}, outside ? {outside} : undefined) ?? {file, args, env: processEnv()};
    signal?.throwIfAborted();
    const child = (context.launch ?? directLauncher)(prepared.file, prepared.args, {cwd: prepared.cwd ?? cwd, env: prepared.env, onStdout: chunk => out.push(chunk), onStderr: chunk => err.push(chunk),
      ...prepared.unconfined ? {unconfined: true} : {}});
    context.ownProcess?.(child.pid);
    let timedOut = false, forced: unknown;
    const timer = timers.set(() => {
      timedOut = true;
      child.kill('SIGTERM');
      forced = timers.set(() => child.kill('SIGKILL'), 1000);
    }, limitMs);
    const onAbort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', onAbort, {once: true});
    try {
      const ended = await child.done;
      signal?.throwIfAborted();
      return {stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), exitCode: ended.exitCode ?? (ended.signal ? 128 : 1), timedOut, outside, ms: Math.round(performance.now() - started)};
    } finally {
      timers.clear(timer);
      if (forced !== undefined) timers.clear(forced);
      signal?.removeEventListener('abort', onAbort);
    }
  };
  const first = await once(false);
  if (!context.escalate || first.exitCode === 0 || first.timedOut) return first;
  const refusal = sandboxRefusal(`${first.stdout}\n${first.stderr}`) || automationRefusal(file, first.stderr);
  if (!refusal) return first;
  const command = [file, ...args].map(word => /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`).join(' ');
  if (!await context.escalate({toolCallId, command, program: path.basename(file), cwd, refusal}, signal)) return first;
  return once(true);
}

/** A supervised automation program can report a closed service through its own error protocol. Ordinary shell commands
 * keep their existing sandbox diagnostics and approval behavior. */
function automationRefusal(file: string, output: string): string {
  return output.split('\n').findLast(line => {
    const diagnostic = line.trim().replaceAll('’', "'");
    if (file === '/usr/bin/osascript') {
      const code = Number(diagnostic.match(/ \((-?\d+)\)$/)?.[1]);
      return code === -600 || code === -10827 || diagnostic === 'Connection Invalid error for service com.apple.hiservices-xpcservice.';
    }
    if (file === '/usr/bin/shortcuts') return diagnostic === "Error: Couldn't communicate with a helper application.";
    return file === '/usr/bin/open' && diagnostic.match(/"([^"]+)"$/)?.[1] === 'kLSExecutableIncorrectFormat';
  })?.trim() ?? '';
}

/** A macOS sandbox refusal is the cue to offer a supervised run outside that sandbox. */
const SANDBOX_REFUSAL = /Operation not permitted|not permitted by sandbox|deny\(\d+\) |Sandbox: /;
export const sandboxRefused = (output: string) => SANDBOX_REFUSAL.test(output);
/** The line in which the sandbox refused: the last that says so ("touch: ~/Desktop/x: Operation not permitted"), never
 * the result's `[exit code N]` line under it. What the person is shown when asked to run the command outside it. */
export const sandboxRefusal = (output: string) => output.split('\n').findLast(line => SANDBOX_REFUSAL.test(line))?.trim() ?? '';
/** The program a command starts (parsed with a real POSIX shell lexer handling quotes, escapes, pipelines, redirects,
 * and leading `VAR=value` assignments, replacing naive `split(/\s+/)`). */
export function commandProgram(command: string): string {
  const first = extractCommandPrefixes(command)[0];
  return first?.program ?? '';
}

/** Multi-word subcommand prefixes for every command in a shell script (e.g. `git stash *`, `docker compose *`). */
export function commandPrefixes(command: string): string[] {
  return [...new Set(extractCommandPrefixes(command).map(info => info.prefix))];
}

/** Primary subcommand-aware label for a command (e.g. `git stash`, `docker compose`, or `ls`). */
export function commandSubcommand(command: string): string {
  const first = extractCommandPrefixes(command)[0];
  if (!first) return '';
  return first.subcommand ? `${first.program} ${first.subcommand}` : first.program;
}

export function isLongSleep(command: string): boolean {
  const found = command.match(/^\s*sleep\s+(\d+(?:\.\d+)?)([smhd]?)\s*(?:(?:;|&&)[\s\S]*)?$/);
  if (!found) return false;
  return Number(found[1]) * ({'': 1, s: 1, m: 60, h: 3600, d: 86_400}[found[2]!] ?? 1) >= LONG_SLEEP_SECONDS;
}

export const clampTimeout = (given: number | undefined, fallback = DEFAULT_TIMEOUT_MS) => given === undefined || !Number.isFinite(given) ? fallback : Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(given)));

const GATEKEEPER_HINT = '[hint] For a process killed at startup on macOS, check whether the executable is quarantined. If you trust the file or build folder, clear its quarantine with `xattr -dr com.apple.quarantine <path>` and retry.';
const HINTS: readonly {pattern: RegExp; hint: string; terminal?: boolean; mac?: boolean}[] = [
  {pattern: /sudo: Operation not permitted/i, hint: '[hint] This command needs a terminal outside Aux. Ask the user to run it there with sudo.'},
  {pattern: /not a (?:tty|terminal)|no tty present|EOFError|a terminal is required|must be run (?:in|from) a terminal|inappropriate ioctl for device|could not read (?:username|password)|host key verification failed/i,
    hint: '[hint] Run this command with tty:true to allow prompts. Send input with bash_interact.', terminal: true},
  {pattern: /Killed: 9|killed by signal 9|signal: killed/i, hint: GATEKEEPER_HINT, mac: true},
];
export function failureHint(output: string, {tty = false, canTty = true}: {tty?: boolean; canTty?: boolean} = {}): string | undefined {
  return HINTS.find(({pattern, terminal, mac}) => !(terminal && (tty || !canTty)) && !(mac && process.platform !== 'darwin') && pattern.test(output))?.hint;
}

export function createBashTool(context: ShellContext, {background = false}: {background?: boolean} = {}, description = ''): Tool<{title: string; command: string; tty?: boolean; yield_ms?: number; timeout_ms?: number}> {
  return {
    name: 'bash', label: 'Run command', description,
    parameters: Type.Object({title: Type.String(), command: Type.String(), tty: Type.Optional(Type.Boolean()), yield_ms: Type.Optional(Type.Number()), timeout_ms: Type.Optional(Type.Number())}),
    async execute(toolCallId, args, signal, onUpdate): Promise<ToolResult> {
      const yielded = args.tty || args.yield_ms !== undefined;
      if (yielded && !context.execSessions) throw Error('tty and yield_ms are not available in this chat: run the command without them.');
      const runAttempt = (outside: boolean) => yielded
        // The session form (5.5 (a)): it waits min(30 s, max(250 ms, yield_ms ?? 1 s)).
        ? runYielded(context, context.execSessions!, args.command, Math.min(YIELD_MAX_MS, Math.max(YIELD_MIN_MS, args.yield_ms ?? 1000)), !!args.tty, signal, outside, onUpdate)
        : run(outside);
      signal?.throwIfAborted();
      const first = await runAttempt(false);
      // The sandbox closed something this command needed: with the person's yes it runs again outside it, once.
      const failed = first.details as {exitCode?: number; timedOut?: boolean; backgrounded?: boolean; status?: string} | undefined;
      const output = first.content.map(part => part.type === 'text' ? part.text : '').join('\n');
      const nonZero = typeof failed?.exitCode === 'number' && failed.exitCode !== 0;
      if (!context.escalate || (!first.isError && !nonZero) || failed?.timedOut || failed?.backgrounded || failed?.status === 'running' || !sandboxRefused(output)) return first;
      if (!await context.escalate({toolCallId, command: args.command, program: commandProgram(args.command), cwd: context.shell.cwd, refusal: sandboxRefusal(output)}, signal)) return first;
      signal?.throwIfAborted();
      return runAttempt(true);
    async function run(outside: boolean): Promise<ToolResult> {
      // Its limit is its own `timeout_ms` (up to 24 h), else 709's 10 min. The background variant moves it to the background
      // sooner, after 2 min unless `timeout_ms` says otherwise.
      const limitMs = clampTimeout(args.timeout_ms), moveMs = background ? clampTimeout(args.timeout_ms, BACKGROUND_TIMEOUT_MS) : limitMs;
      const startedIn = context.shell.cwd, started = performance.now();
      // On exit the shell says where it ended up, so the next command starts there. Not with process substitution, whose
      // readers can outlive the command.
      const tracked = !hasProcessSubstitution(args.command);
      const script = tracked ? `${args.command}\n__aux_status=$?\nprintf '\\n${CWD_TRAILER}%s\\n' "$PWD"\nexit $__aux_status` : args.command;
      // Output goes to this call until the command moves to the background, then to its registry entry.
      const name = `bash-${toolCallId.replace(/[^A-Za-z0-9_-]/g, '_')}`;
      const {captureStream, createTrailerFilter} = await import('./processes.ts');
      const inlineBytes = context.inlineBytes?.() ?? RESULT_BUDGET_BYTES;
      const out = captureStream(context.logs, `${name}.stdout.log`, inlineBytes), err = captureStream(context.logs, `${name}.stderr.log`, inlineBytes);
      const emitDelta = onUpdate ? (delta: string) => { if (delta) onUpdate({content: [], details: {outputDelta: delta}}); } : undefined;
      const outDecoder = emitDelta ? new TextDecoder() : undefined;
      const errDecoder = emitDelta ? new TextDecoder() : undefined;
      const outFilter = emitDelta && tracked ? createTrailerFilter(CWD_TRAILER, emitDelta) : undefined;
      let sink = {
        onStdout: (chunk: Buffer) => {
          out.push(chunk);
          if (emitDelta && outDecoder) {
            const piece = typeof chunk === 'string' ? chunk : outDecoder.decode(chunk, {stream: true});
            if (piece) {
              if (outFilter) outFilter.push(piece);
              else emitDelta(piece);
            }
          }
        },
        onStderr: (chunk: Buffer) => {
          err.push(chunk);
          if (emitDelta && errDecoder) {
            const piece = typeof chunk === 'string' ? chunk : errDecoder.decode(chunk, {stream: true});
            if (piece) emitDelta(piece);
          }
        },
      };
      const child = await launchCommand(context, script, startedIn, chunk => sink.onStdout(chunk), chunk => sink.onStderr(chunk), outside)
        .catch(error => { out.close(); err.close(); throw error; });
      const timers = context.timers ?? {set: (callback: () => void, ms: number) => setTimeout(callback, ms), clear: (handle: unknown) => clearTimeout(handle as NodeJS.Timeout)};
      let timedOut = false, forced: unknown, moved: ((text: string) => void) | undefined;
      const movedTo = new Promise<string>(resolve => moved = resolve);
      // The background variant hands the running command to the registry (5.5 (e)): at its move point, or when a message for
      // the agent arrives. With 8 already running it goes on in the foreground to its limit, tries once more there, and only
      // then stops, so nothing ends sooner than it would have in 709.
      const move = (reason: string) => {
        const stdout = out.archive(), stderr = err.archive();
        const adopted = background ? context.background?.adopt({title: args.title, cwd: startedIn, launched: child,
          stdout: stdout ?? out.text(), stderr: stderr ?? err.text()}) : undefined;
        if (!adopted) return false;
        if (stdout) out.release();
        if (stderr) err.release();
        sink = adopted.sinks;
        context.foreground?.delete(move);
        const {id, pid, logs} = adopted.entry;
        moved!(`Command ${reason}. It is still running in the background as ${id} (pid ${pid ?? '?'}). Logs are at ${logs.stdout} and ${logs.stderr}.\n`
          + `Continue your work and wait for the completion message. It runs until it ends, the chat is stopped or you stop it: use bg_status(id: "${id}") to inspect it or bg_kill to stop it.`);
        return true;
      };
      if (background && context.background) context.foreground?.add(move);
      const stop = () => {
        timedOut = true;
        child.kill('SIGTERM');
        forced = timers.set(() => child.kill('SIGKILL'), 1000);
      };
      const atLimit = () => move(`did not complete within its ${Math.round(limitMs / 1000)}s timeout`) || stop();
      let timer = timers.set(() => {
        if (moveMs >= limitMs) return atLimit();
        if (!move(`did not complete within its ${Math.round(moveMs / 1000)}s timeout`)) timer = timers.set(atLimit, limitMs - moveMs);
      }, moveMs);
      const onAbort = () => child.kill('SIGKILL');
      signal?.addEventListener('abort', onAbort, {once: true});
      let ended;
      try {
        ended = await Promise.race([child.done, movedTo]);
      } finally {
        timers.clear(timer);
        if (forced !== undefined) timers.clear(forced);
        signal?.removeEventListener('abort', onAbort);
        context.foreground?.delete(move);
        if (emitDelta && typeof ended !== 'string') {
          const outTail = outDecoder?.decode();
          if (outTail) {
            if (outFilter) outFilter.push(outTail);
            else emitDelta(outTail);
          }
          outFilter?.flush();
          const errTail = errDecoder?.decode();
          if (errTail) emitDelta(errTail);
        }
        out.close();
        err.close();
      }
      if (typeof ended === 'string') return text(ended, {runtime: 'local-bash', backgrounded: true});
      signal?.throwIfAborted();
      let stdout = out.text();
      const trailer = stdout.lastIndexOf(`\n${CWD_TRAILER}`), endedIn = trailer === -1 ? undefined : stdout.slice(trailer + CWD_TRAILER.length + 1).split('\n')[0];
      if (trailer !== -1) stdout = stdout.slice(0, trailer);
      const stderr = err.text().trimEnd(), exitCode = ended.exitCode ?? (ended.signal ? 128 : 1), sections: string[] = [];
      if (stdout.trim()) sections.push(stdout.trimEnd());
      // The same folder reached through a link (/var and /private/var on macOS) is not a change.
      if (endedIn && endedIn !== startedIn && real(endedIn) !== real(startedIn)) {
        context.shell.cwd = endedIn;
        sections.push(`[bash] current cwd changed to ${endedIn}`);
      }
      if (stderr) sections.push(`[stderr]\n${stderr}`);
      if (!timedOut && exitCode !== 0) sections.push(`[exit code ${exitCode}]`);
      // 5.5's hints; also Gatekeeper's for a program killed as it started with nothing printed about it.
      const canTty = !!context.execSessions && (!!context.pty || ptyAvailable());
      const hint = failureHint(`${stdout}\n${stderr}`, {canTty})
        ?? (process.platform === 'darwin' && ended.signal === 'SIGKILL' && !timedOut && performance.now() - started < 1500 ? GATEKEEPER_HINT : undefined);
      // A hint only for a failed exit; a timeout note replaces it.
      if (hint && exitCode !== 0 && !timedOut) sections.push(hint);
      let value = sections.join('\n\n');
      if (timedOut) value = `${value}\n\n${BASH_TEXT.timedOut(Math.round(limitMs / 1000))}`;
      const refusedBySandbox = !outside && !timedOut && exitCode !== 0 && sandboxRefused(`${stdout}\n${stderr}`);
      const isExecutionError = timedOut || ended.signal != null || refusedBySandbox;
      return {
        ...text(value, {
          runtime: Math.round(performance.now() - started),
          exitCode,
          cwd: startedIn,
          ...(timedOut ? {timedOut: true} : {}),
          ...(ended.signal ? {signal: ended.signal} : {}),
          ...(outside ? {outsideSandbox: true} : {}),
        }),
        ...(isExecutionError ? {isError: true} : {}),
      };
    }
    },
  };
}

export function createGetTimeTool(context: Pick<ShellContext, 'timeZone' | 'now'>, description = ''): Tool<Record<string, never>> {
  return {
    name: 'get_time', label: 'Get time', description, parameters: Type.Object({}),
    // The date and time in the account's time zone, as one line: "Wednesday, December 31, 2025 at 6:00:00 PM CST".
    async execute(): Promise<ToolResult> {
      const zone = context.timeZone?.() || undefined, at = context.now?.() ?? new Date();
      return {content: [{type: 'text', text: at.toLocaleString('en-US', {dateStyle: 'full', timeStyle: 'long', ...(zone ? {timeZone: zone} : {})})}]};
    },
  };
}

export type Todo = {id: string; content: string; status: 'pending' | 'in_progress' | 'completed' | 'cancelled'};

/** With `merge`, items are merged by id and unknown ids added; without, the list is replaced. */
export const mergeTodos = (previous: readonly Todo[], given: readonly Todo[], merge = true): Todo[] => {
  if (!merge) return given.map(todo => ({...todo}));
  const next = previous.map(todo => ({...todo, ...given.find(change => change.id === todo.id)}));
  return [...next, ...given.filter(todo => !previous.some(known => known.id === todo.id)).map(todo => ({...todo}))];
};

export function createTodosTool(state: {todos: Todo[]}, description = ''): Tool<{todos: Todo[]; merge?: boolean}> {
  const status = Type.Union([Type.Literal('pending'), Type.Literal('in_progress'), Type.Literal('completed'), Type.Literal('cancelled')]);
  return {
    name: 'write_todos', label: 'Update to-dos', description,
    parameters: Type.Object({todos: Type.Array(Type.Object({id: Type.String(), content: Type.String({maxLength: 1000}), status})), merge: Type.Optional(Type.Boolean())}),
    async execute(_id, args): Promise<ToolResult> {
      const previousTodos = state.todos, updatedTodos = mergeTodos(previousTodos, args.todos, args.merge ?? true);
      state.todos = updatedTodos;
      return text(updatedTodos.length ? `Todo list updated:\n${updatedTodos.map(todo => `- [${todo.status}] ${todo.id}: ${todo.content}`).join('\n')}` : 'Todo list updated.', {previousTodos, updatedTodos});
    },
  };
}

/** 5.1's session form (5.5 (a)): the command becomes an exec session, on a terminal with `tty`; the call returns after
 * `yieldMs` with what it printed and one line, still running or its exit code, then on failure a hint. */
async function runYielded(
  context: ShellContext,
  sessions: import('./processes.ts').ExecSessions,
  command: string,
  yieldMs: number,
  tty: boolean,
  signal?: AbortSignal,
  outside = false,
  onUpdate?: (partial: ToolResult) => void,
): Promise<ToolResult> {
  const cwd = context.shell.cwd;
  const tracked = !tty && !hasProcessSubstitution(command);
  const script = tracked ? `${command}\n__aux_status=$?\nprintf '\\n${CWD_TRAILER}%s\\n' "$PWD"\nexit $__aux_status` : command;
  const session = await sessions.start(async onOutput => {
    if (!tty) return launchCommand(context, script, cwd, onOutput, onOutput, outside);
    const {loadPty, startTerminal} = await import('./pty.ts');
    const pty = context.pty?.() ?? loadPty({launcher: context.ttyLauncher ?? context.launch ?? directLauncher});
    const base = {file: '/bin/bash', args: ['-c', command], cwd};
    const prepared = await context.prepare?.(base, {...outside ? {outside} : {}, tty: true}) ?? {...base, env: processEnv()};
    const terminal = startTerminal(pty, prepared, prepared.cwd ?? cwd, onOutput);
    context.ownProcess?.(terminal.pid);
    return terminal;
  }, tracked ? {
    cwdTrailer: {
      marker: CWD_TRAILER,
      onCwd: endedIn => {
        if (endedIn && endedIn !== cwd && real(endedIn) !== real(cwd)) {
          context.shell.cwd = endedIn;
          return endedIn;
        }
        return undefined;
      },
    },
  } : undefined);
  const {text: output, status, exitCode, signal: endedSignal, cwdChanged} = await session.interact({
    waitMs: yieldMs,
    ...(onUpdate ? {onOutput: delta => onUpdate({content: [], details: {outputDelta: delta}})} : {}),
  }, signal);
  const running = status === 'running', code = exitCode ?? (endedSignal ? 128 : 1);
  const line = running ? `[still running — exec_session_id: ${session.id}. Continue with bash_interact.]` : `[exit code ${code}]`;
  const canTty = !!context.pty || ptyAvailable();
  const hint = !running && code !== 0 ? failureHint(output, {tty, canTty}) : undefined;
  const killed = !running && (status === 'killed' || endedSignal != null);
  const refusedBySandbox = !running && !outside && code !== 0 && sandboxRefused(output);
  return {
    ...text([output, cwdChanged ? `[bash] current cwd changed to ${cwdChanged}` : undefined, line, hint].filter(Boolean).join('\n'), {
      runtime: 'local-bash',
      tty,
      ...running ? {execSessionId: session.id} : {},
      status,
      exitCode: running ? undefined : code,
      ...endedSignal ? {signal: endedSignal} : {},
      ...outside ? {outsideSandbox: true} : {},
    }),
    ...(killed || refusedBySandbox ? {isError: true} : {}),
  };
}
