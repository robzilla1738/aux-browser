// An SSH Project's folder on its host, as the chat's tools, the Code card and a CLI chat reach it: one multiplexed
// connection per host (transport.ts), commands that stream, time out and die as local ones do, and file reads and
// writes with the exact bytes. The shell under it is injected, so tests run it against a local `/bin/sh`.
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {execFile, spawn} from 'node:child_process';
import type {CodeChild, CodeProcesses} from '../code/processes.ts';
import type {RemoteFiles, RemoteWriteOptions} from '../tools/common.ts';
import {hostLine, shellQuote as q, type SshHostProfile} from './config.ts';
import {buildSshBaseArgs, sshDestination, sshFailure, type RemoteFailure, type SshTransport} from './transport.ts';
import type {LspManager} from '../lsp/manager.ts';
import {formatOnHost, hostInstructionsNear, hostLspManager, type HostAccess} from './remote-tooling.ts';
import {createHostEditor, type HostEditor} from './remote-editor.ts';
import {hostRunPorts, hostRunScript} from './remote-servers.ts';

export {sshFailure, type RemoteFailure};

/** How a command line reaches the host: the program and arguments that run it there, on a terminal when `tty`. */
export interface RemoteShell {
  argv(line: string, options?: {tty?: boolean}): {file: string; args: string[]};
  processes: CodeProcesses;
  /** Ends the host's connection (its ControlMaster) so the next command connects anew: for a link found dead. */
  reset?(): Promise<void>;
}

export interface RemoteRun {exitCode: number; stdout: Buffer; stderr: Buffer}

/** The host as ssh reaches it: through the host's ControlMaster, with the person's own config, keys and agent. */
export function sshShell(transport: SshTransport, profile: SshHostProfile): RemoteShell {
  return {
    processes: transport.runner,
    // With the host's connection open, a command rides it or fails at once: when that connection dies under it, ssh would
    // otherwise dial the dead host afresh and wait out ConnectTimeout before saying so. With none open, it connects.
    argv: (line, {tty = false} = {}) => {
      const socket = transport.socketFor(profile), open = existsSync(socket);
      const {proxyJump: _jump, ...direct} = profile;
      const base = open ? buildSshBaseArgs(direct, socket, {controlMaster: 'no', extraOptions: ['ProxyCommand=false']})
        : buildSshBaseArgs(profile, socket);
      return {file: transport.sshBinary, args: [tty ? '-tt' : '-T', ...base, '--', sshDestination(profile), line]};
    },
    reset: async () => { await transport.disconnect(profile.id, profile); },
  };
}

/** A stand-in host: this Mac's `/bin/sh`, for tests. */
export function localShell(): RemoteShell {
  return {processes: plainProcesses, argv: line => ({file: '/bin/sh', args: ['-c', line]})};
}

const plainProcesses: CodeProcesses = {
  capture: (file, args, {cwd, env, input, timeoutMs, maxBytes = 32 * 1024 * 1024}) => new Promise(resolve => {
    const child = execFile(file, args, {cwd, env, timeout: timeoutMs, maxBuffer: maxBytes, encoding: 'utf8'}, (error, stdout, stderr) =>
      resolve({exitCode: typeof child.exitCode === 'number' ? child.exitCode : error ? -1 : 0, stdout, stderr, ...(error && typeof child.exitCode !== 'number' && {error})}));
    if (input !== undefined) child.stdin?.end(input);
    else child.stdin?.end();
  }),
  launch(file, args, {cwd, env, stdin = 'ignore'}) {
    const child = spawn(file, args, {cwd, env, stdio: [stdin, 'pipe', 'pipe']});
    const wrapped = Object.assign(new EventEmitter(), {stdout: new PassThrough(), stderr: new PassThrough(), stdin: child.stdin, pid: child.pid, exitCode: null, signalCode: null}) as CodeChild;
    child.stdout!.pipe(wrapped.stdout);
    child.stderr!.pipe(wrapped.stderr);
    child.on('error', error => wrapped.emit('error', error));
    child.on('close', (code, signal) => Object.assign(wrapped, {exitCode: code, signalCode: signal}).emit('exit', code, signal));
    return wrapped;
  },
  async terminate(child) {
    if (child.exitCode === null && child.signalCode === null && child.pid) process.kill(child.pid, 'SIGKILL');
  },
};

/** A remote command line: run by `/bin/sh` whatever the person's login shell is (sshd hands the line to it). */
export const onHost = hostLine;

/** A folder as the host's shell reads it: `~` and `~/…` from its `$HOME`, anything else quoted. */
export const hostFolder = (folder: string) => folder === '~' ? '"$HOME"' : folder.startsWith('~/') ? `"$HOME"/${q(folder.slice(2))}` : q(folder);

/** The program a local command names, as the host finds it on its own `PATH` (a bundled ripgrep, `/bin/bash`). */
export const hostProgram = (file: string) => path.isAbsolute(file) ? path.basename(file) : file;

/** A program run in `cwd` on the host. Run with no input of its own, it is the job of a small watcher that ends the job's
 * whole group when the connection's input closes, so a Stop, a time limit or a dropped connection never leaves it running
 * there. With `input` the program reads the connection's input itself, and with `tty` the host's terminal hangs it up.
 * `path` is the login shell's PATH; `envFile`, a file of exports on the host (`stashEnv`), is read and removed first. */
export function commandScript(argv: readonly string[], {cwd, tty = false, input = false, path: searchPath, envFile, exact = false}:
  {cwd: string; tty?: boolean; input?: boolean; path?: string; envFile?: string; exact?: boolean}): string {
  const [file, ...args] = argv;
  // `exact`: the program is already the host's own (a path found there), not one named on this Mac.
  const run = [q(exact ? file! : hostProgram(file!)), ...args.map(q)].join(' ');
  const head = [...searchPath ? [`export PATH=${q(searchPath)}`] : [], ...envFile ? [`. ${q(envFile)}; rm -f -- ${q(envFile)}`] : [], `cd ${hostFolder(cwd)} || exit 1`];
  if (tty || input) return [...head, `exec ${run}`].join('\n');
  // Only the job owns a new group. On the Mac, /bin/sh's monitor mode races
  // parent and child setpgid calls, contaminating stderr even when the job succeeds.
  // Have the child start its own session exactly once, as setsid(1) does on Linux.
  // List-form exec preserves argv (including a single argument with metacharacters).
  const newSession = 'defined POSIX::setsid() or die "setsid: $!"; exec {$ARGV[0]} @ARGV; my $s = $!{ENOENT} ? 127 : 126; print STDERR "$ARGV[0]: $!\\n"; exit $s';
  const launch = [
    'if command -v setsid >/dev/null 2>&1; then',
    `  setsid ${run} </dev/null 3<&- &`,
    'elif [ -x /usr/bin/perl ] && [ -x /usr/bin/sw_vers ]; then',
    `  /usr/bin/perl -MPOSIX -e ${q(newSession)} -- ${run} </dev/null 3<&- &`,
    'else',
    '  set -m 2>/dev/null',
    `  ${run} </dev/null 3<&- &`,
    'fi',
  ];
  // The watcher stays in the shell's group and reads from fd 3 because a
  // background job can be given /dev/null as its standard input. Both jobs are
  // reaped by `wait` with the shell's own stderr closed off: bash reports a job a
  // signal ended ("Terminated: 15") on stderr whenever it notices, so the watcher
  // ended here, or a job a Stop ended, never adds a line to the command's stderr.
  return [...head, 'exec 3<&0', ...launch, 'c=$!', 'set +m 2>/dev/null',
    '{ cat <&3; kill -TERM -"$c" 2>/dev/null || kill -TERM "$c" 2>/dev/null; } >/dev/null 2>&1 &', 'w=$!',
    'wait "$c" 2>/dev/null; s=$?', '{ kill "$w"; wait "$w"; } 2>/dev/null', 'exit "$s"'].join('\n');
}

/** A host's sha256 of its input, as 64 hex digits: coreutils, else macOS's shasum, else OpenSSL. */
const HASH = 'h() { if command -v sha256sum >/dev/null 2>&1; then sha256sum; elif command -v shasum >/dev/null 2>&1; then shasum -a 256; else openssl dgst -sha256 -r; fi | cut -c1-64; }';
/** How a host write answers when it wrote nothing: the input arrived cut short, the path leads out of its folder, or the
 * file isn't the version expected. */
const WRITE_CUT = 6, WRITE_OUTSIDE = 3, WRITE_CONFLICT = 7;

/** A line that checks the file `$t` on the host holds exactly `data` (its length, then its sha256 by HASH's `h`), and
 * otherwise removes it and fails (WRITE_CUT) saying `outcome`. */
const arrivedWhole = (data: Buffer, outcome: string) => `[ "$(wc -c < "$t" | tr -d ' ')" = ${data.length} ] && [ "$(h < "$t")" = ${createHash('sha256').update(data).digest('hex')} ] || `
  + `{ rm -f -- "$t"; echo ${q(`Only part of the data arrived, so ${outcome}.`)} >&2; exit ${WRITE_CUT}; }`;

/** A host write that was refused before anything changed: the path leads outside its folder, or the file changed. */
export class HostWriteRefused extends Error {
  readonly reason: 'outside' | 'conflict';
  constructor(reason: 'outside' | 'conflict', message: string) {
    super(message);
    this.reason = reason;
  }
}

export class RemoteError extends Error {
  readonly failure: RemoteFailure;
  constructor(failure: RemoteFailure) {
    super(failure.message);
    this.failure = failure;
  }
}

/** Runs a command line on the host to its end: stdout and stderr as bytes, `input` on its stdin. A Stop or the time limit
 * ends the ssh client (and with it the job, `commandScript`); a lost connection is ssh's own error, never a hang. */
export function runOnHost(shell: RemoteShell, line: string, {input, timeoutMs = 60_000, signal}: {input?: Buffer | string; timeoutMs?: number; signal?: AbortSignal} = {}): Promise<RemoteRun> {
  signal?.throwIfAborted();
  const {file, args} = shell.argv(line);
  const child = shell.processes.launch(file, args, {cwd: '/', env: hostEnv(), stdin: 'pipe'});
  const out: Buffer[] = [], err: Buffer[] = [];
  child.stdout.on('data', chunk => out.push(chunk));
  child.stderr.on('data', chunk => err.push(chunk));
  child.stdin?.on('error', () => {});
  // With no input the connection's input stays open for the run: its closing is what ends a `commandScript` job on the
  // host (a Stop, the time limit, a lost connection), never the run's start.
  if (input !== undefined) child.stdin?.end(input);
  child.once('exit', () => child.stdin?.destroy());
  return new Promise((resolve, reject) => {
    const stop = () => void shell.processes.terminate(child);
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener('abort', stop, {once: true});
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', stop); };
    child.once('error', error => { done(); reject(error); });
    child.once('exit', (code: number | null) => {
      done();
      if (signal?.aborted) return reject(signal.reason);
      // The streams may still hold a last chunk when the process reports its end.
      setImmediate(() => resolve({exitCode: code ?? 255, stdout: Buffer.concat(out), stderr: Buffer.concat(err)}));
    });
  });
}

/** The daemon's environment for the ssh client, without Aux's own variables. */
const hostEnv = () => Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && !entry[0].startsWith('AUX_')));

/** What the host told on connecting: the folder's real path, its home, the login shell's PATH and the system. */
export interface HostFacts {root: string; home: string; path: string; os: string}

/** Connects (the first run opens the host's ControlMaster) and learns the folder's real path and the login PATH. */
export async function connectHost(shell: RemoteShell, folder: string, timeoutMs = 30_000): Promise<HostFacts> {
  const script = [`cd ${hostFolder(folder)} || exit 3`, 'printf "%s\\0%s\\0%s\\0" "$(pwd -P)" "$HOME" "$(uname -s)"',
    `p=$("\${SHELL:-/bin/sh}" -lc ${q(`/bin/sh -c ${q('printf "%s" "$PATH"')}`)} </dev/null 2>/dev/null) || p=$PATH`, 'printf "%s\\0" "${p:-$PATH}"'].join('\n');
  const result = await runOnHost(shell, onHost(script), {timeoutMs});
  const failure = sshFailure(result.exitCode, result.stderr.toString('utf8'));
  if (failure) throw new RemoteError(failure);
  if (result.exitCode === 3) throw new RemoteError({kind: 'folder', message: result.stderr.toString('utf8').trim() || `${folder} isn’t a folder on the host.`});
  // A login profile may print; the facts are the last four fields.
  const fields = result.stdout.toString('utf8').split('\0').slice(0, -1).slice(-4);
  if (result.exitCode !== 0 || fields.length !== 4) throw new RemoteError({kind: 'failed', message: result.stderr.toString('utf8').trim() || 'The host didn’t answer as expected.'});
  const [root, home, os, loginPath] = fields as [string, string, string, string];
  return {root, home, os, path: loginPath.split('\n').at(-1)!};
}

export type RemoteWorkspace = ReturnType<typeof createRemoteWorkspace>;

// ── SSH Projects, a live connection: begin ──
/** How long a connection may go unheard before the next use checks it, and how long that check waits for the host. */
export const QUIET_MS = 15_000, CHECK_MS = 5_000;
const connectedListeners = new Set<(workspace: RemoteWorkspace) => void>();
/** Hears every time a workspace connects to its host (the first time, and again after a lost connection), to do what
 * waited for the host (provider-cli sweeps the run folders of deleted chats). */
export function whenHostConnects(listener: (workspace: RemoteWorkspace) => void): () => void {
  connectedListeners.add(listener);
  return () => void connectedListeners.delete(listener);
}
// ── SSH Projects, a live connection: end ──

/** A Project's folder on its host. It connects on first use (`ready`), and again after a failed attempt; until then
 * `facts` is undefined. */
export function createRemoteWorkspace({shell, folder, label, hostId = ''}: {shell: RemoteShell; folder: string; label: string; hostId?: string}) {
  let connecting: Promise<HostFacts> | undefined, facts: HostFacts | undefined, checking: Promise<void> | undefined, heard = 0;
  // A connection unheard for a while is checked before it is used (a quick `true` there): one that doesn't answer is
  // half dead (a laptop that slept, a network that changed), so it is ended and the next command connects anew, rather
  // than waiting on a link ssh hasn't yet given up on. A command that found it unreachable has it checked next time.
  const check = () => checking ??= (async () => {
    const answer = await runOnHost(shell, onHost('true'), {timeoutMs: CHECK_MS}).catch(() => undefined);
    if (answer?.exitCode === 0) { heard = Date.now(); return; }
    await shell.reset?.().catch(() => {});
    connecting = undefined;
    facts = undefined;
  })().finally(() => { checking = undefined; });
  const ready = async (): Promise<HostFacts> => {
    if (connecting && Date.now() - heard > QUIET_MS) await check();
    return connecting ??= connectHost(shell, folder).then(found => {
      heard = Date.now();
      facts = found;
      for (const listener of connectedListeners) try { listener(workspace); } catch {}
      return found;
    }, error => {
      connecting = undefined;
      throw error;
    });
  };
  /** The host's facts learned again, and used from then on: its login PATH once the person installed something there
   * (a CLI added to ~/.profile) since Aux connected. Not a new connection, so nothing that waits for one hears it. */
  const refresh = async (): Promise<HostFacts> => {
    await ready();
    const found = await connectHost(shell, folder);
    heard = Date.now();
    facts = found;
    connecting = Promise.resolve(found);
    return found;
  };
  const run = async (script: string, options?: Parameters<typeof runOnHost>[2]) => {
    const {path: searchPath} = await ready();
    const result = await runOnHost(shell, onHost(`export PATH=${q(searchPath)}\n${script}`), options);
    const failure = sshFailure(result.exitCode, result.stderr.toString('utf8'));
    if (failure) { if (failure.kind === 'unreachable') heard = 0; throw new RemoteError(failure); }
    heard = Date.now();
    return result;
  };
  const failed = (what: string, result: RemoteRun) => new Error(`${what} on ${label}: ${result.stderr.toString('utf8').trim() || `exit code ${result.exitCode}`}`);
  // The host as the project's formatter, language servers and instructions reach it (remote-tooling.ts).
  const access: HostAccess = {label, run, read: file => files.read(file), write: (file, bytes, options) => files.write(file, bytes, options),
    async pipe(file, args, cwd) {
      const {path: searchPath} = await ready();
      return shell.argv(onHost(commandScript([file, ...args], {cwd, input: true, path: searchPath, exact: true})));
    }};
  let lsp: LspManager | undefined;
  const files: RemoteFiles = {
    format: (file, text, options) => formatOnHost(access, file, text, options),
    get lsp() { return lsp ??= hostLspManager(access); },
    instructionsNear: (file, root, known, maxBytes) => hostInstructionsNear(access, file, root, known, maxBytes),
    label,
    async stat(file) {
      const result = await run(`f=${q(file)}\nif [ -d "$f" ]; then echo d; elif [ -f "$f" ]; then printf 'f '; wc -c < "$f"; elif [ -e "$f" ]; then echo o; else echo n; fi`);
      if (result.exitCode !== 0) throw failed(`Couldn’t look at ${file}`, result);
      const [kind, size] = result.stdout.toString('utf8').trim().split(/\s+/);
      return kind === 'n' ? undefined : {type: kind === 'd' ? 'directory' : kind === 'f' ? 'file' : 'other', size: Number(size ?? 0)};
    },
    async read(file) {
      const result = await run(`cat -- ${q(file)}`, {timeoutMs: 120_000});
      if (result.exitCode !== 0) throw failed(`Couldn’t read ${file}`, result);
      return result.stdout;
    },
    async write(file, bytes, {expect, within}: RemoteWriteOptions = {}) {
      // Into a new file beside it, checked whole there (its length and sha256: a connection cut part way ends the host's
      // `cat` as if the input were done), then renamed over it: a reader never sees half a file, and a cut-off write
      // leaves the file as it was. A link is written through, and a file that was there keeps its mode; a new one gets
      // the host's usual mode. `within`: refused (WRITE_OUTSIDE) unless the real path is inside that folder's.
      // `expect`: refused (WRITE_CONFLICT) unless the file there is still that version (its sha256; null: none there),
      // checked right before the rename.
      const data = Buffer.from(bytes);
      const script = [`f=${q(file)}`, HASH,
        ...within === undefined ? [] : [`r=$(cd ${hostFolder(within)} 2>/dev/null && pwd -P) || exit ${WRITE_OUTSIDE}`,
          // The file, or the nearest folder above it that is there, by its real path (a link resolved).
          'p=$f; while [ ! -e "$p" ] && [ ! -L "$p" ]; do p=$(dirname -- "$p"); done',
          `p=$(readlink -f -- "$p" 2>/dev/null || realpath -- "$p" 2>/dev/null) || exit ${WRITE_OUTSIDE}`,
          `case "$p/" in "$r"/*) ;; *) exit ${WRITE_OUTSIDE} ;; esac`],
        '[ -L "$f" ] && f=$(readlink -f -- "$f" 2>/dev/null || printf "%s" "$f")',
        // A read-only file stays so, as writing it here would be refused, though its folder would let the rename replace it.
        'if [ -f "$f" ] && [ ! -w "$f" ]; then echo "It is read only." >&2; exit 1; fi', 'd=$(dirname -- "$f")',
        'mkdir -p -- "$d" || exit 1', 't=$(mktemp "$d/.aux-write.XXXXXX") || exit 1',
        'if [ -f "$f" ]; then m=$(stat -c %a -- "$f" 2>/dev/null || stat -f %Lp -- "$f"); else m=$(printf %o $((0666 & ~0$(umask)))); fi',
        'cat > "$t" || { rm -f -- "$t"; exit 1; }',
        arrivedWhole(data, 'the file there was left as it was'),
        ...expect === undefined ? [] : [`if [ -f "$f" ]; then n=$(h < "$f"); else n=none; fi`, `[ "$n" = ${expect ?? 'none'} ] || { rm -f -- "$t"; exit ${WRITE_CONFLICT}; }`],
        'chmod "$m" "$t" && mv -f -- "$t" "$f" || { rm -f -- "$t"; exit 1; }'].join('\n');
      const result = await run(script, {input: data, timeoutMs: 120_000});
      if (result.exitCode === WRITE_OUTSIDE) throw new HostWriteRefused('outside', `${file} isn’t inside ${within} on ${label}.`);
      if (result.exitCode === WRITE_CONFLICT) throw new HostWriteRefused('conflict', `${file} changed on ${label} since it was read.`);
      if (result.exitCode !== 0) throw failed(`Couldn’t write ${file}`, result);
    },
    async remove(file) {
      const result = await run(`rm -f -- ${q(file)}`);
      if (result.exitCode !== 0) throw failed(`Couldn’t delete ${file}`, result);
    },
  };
  let editor: HostEditor | undefined;
  const workspace = {
    label, hostId, folder, shell, files, ready, refresh, access,
    get facts() { return facts; },
    /** The Files editor's formatter and language servers for a file here (remote-editor.ts). */
    get editor() { return editor ??= createHostEditor(access, () => files.lsp!); },
    /** A local program's run as it happens on the host (`commandScript`): the ssh client's argv, once `ready`. */
    command: ({file, args, cwd}: {file: string; args: string[]; cwd: string}, {tty = false, input = false, envFile}: {tty?: boolean; input?: boolean; envFile?: string | undefined} = {}) =>
      shell.argv(onHost(commandScript([file, ...args], {cwd, tty, input, ...facts ? {path: facts.path} : {}, ...envFile ? {envFile} : {}})), {tty}),
    // ── SSH Projects, runs on the host (remote-servers.ts): begin ──
    /** A chat's run on the host (a dev server, a worktree's setup): the ssh client's argv for `argv` in `cwd` there, in a
     * group of its own the token names, once `ready`. */
    runArgv: ({argv, cwd, token}: {argv: readonly string[]; cwd: string; token: string}) =>
      shell.argv(onHost(hostRunScript({argv: [hostProgram(argv[0]!), ...argv.slice(1)], cwd: hostFolder(cwd), path: facts?.path ?? '', token}))),
    /** The ports that run's processes listen on there. */
    runPorts: (token: string) => hostRunPorts(run, token),
    // ── SSH Projects, runs on the host: end ──
    /** Variables a command needs that may not travel on its command line (a secret the person gave): a private file on the
     * host, which the command reads and removes as it starts. Undefined when there are none. */
    async stashEnv(env: Record<string, string>) {
      const lines = Object.entries(env).map(([name, value]) => `export ${name}=${q(value)}`);
      if (!lines.length) return undefined;
      const data = Buffer.from(`${lines.join('\n')}\n`);
      const result = await run([HASH, 'umask 077; t=$(mktemp "${TMPDIR:-/tmp}/aux-env.XXXXXX") || exit 1', 'cat > "$t" || { rm -f -- "$t"; exit 1; }',
        arrivedWhole(data, 'the command didn’t start'), 'printf %s "$t"'].join('\n'), {input: data});
      if (result.exitCode !== 0) throw failed('Couldn’t pass the command’s variables', result);
      return result.stdout.toString('utf8');
    },
    /** A program run on the host to its end, as the code modules' `capture` runs one (text out, exit code kept). */
    async capture(file: string, args: string[], {cwd, input, timeoutMs}: {cwd: string; input?: string; timeoutMs?: number}) {
      const result = await run(`cd ${hostFolder(cwd)} || exit 1\nexec ${[hostProgram(file), ...args].map(q).join(' ')}`, {...input !== undefined ? {input} : {}, ...timeoutMs ? {timeoutMs} : {}});
      return {exitCode: result.exitCode, stdout: result.stdout.toString('utf8'), stderr: result.stderr.toString('utf8')};
    },
    /** The folders under `folder` (one level, hidden ones left out), each marked when it is a git repository. */
    async folders(folder: string) {
      const script = [`cd ${hostFolder(folder)} || exit 3`, 'printf "%s\\0" "$(pwd -P)"',
        'for d in */; do [ -d "$d" ] || continue; n=${d%/}; if [ -e "$n/.git" ]; then printf "g%s\\0" "$n"; else printf "d%s\\0" "$n"; fi; done'].join('\n');
      const result = await run(script);
      if (result.exitCode === 3) throw new RemoteError({kind: 'folder', message: `${folder} isn’t a folder on ${label}.`});
      if (result.exitCode !== 0) throw failed(`Couldn’t list ${folder}`, result);
      const [at, ...entries] = result.stdout.toString('utf8').split('\0').slice(0, -1);
      return {path: at!, folders: entries.map(entry => ({name: entry.slice(1), git: entry[0] === 'g'}))};
    },
    /** The files right in `folder` (no links, hidden ones too), as a Project's Files card lists them here. */
    async fileNames(folder: string) {
      const script = [`cd ${hostFolder(folder)} || exit 3`, 'for f in * .[!.]* ..?*; do [ -f "$f" ] && [ ! -L "$f" ] && printf "%s\\0" "$f"; done; exit 0'].join('\n');
      const result = await run(script);
      if (result.exitCode === 3) throw new RemoteError({kind: 'folder', message: `${folder} isn’t a folder on ${label}.`});
      if (result.exitCode !== 0) throw failed(`Couldn’t list ${folder}`, result);
      return result.stdout.toString('utf8').split('\0').slice(0, -1);
    },
  };
  return workspace;
}
