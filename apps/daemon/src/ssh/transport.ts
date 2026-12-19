// OpenSSH ControlMaster connection multiplexing, remote project detection, and remote git/file/command execution.
import {execFile, spawn} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import type {CodeChild, CodeProcesses} from '../code/processes.ts';
import {hostLine, shellQuote, validateRelativeRepoPath, validateRemotePath, type SshHostProfile} from './config.ts';
import {cleanupSocketFile, controlSocketPath} from './socket-path.ts';

export interface SshExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Why a host can't be used, for the states a Project and its chats show. `auth` and `hostKey` carry ssh's own words. */
export type RemoteFailure = {kind: 'unreachable' | 'auth' | 'hostKey' | 'folder' | 'failed'; message: string};

/** What ssh said when it couldn't reach or enter the host, by its own messages; undefined for a command's own failure. */
export function sshFailure(exitCode: number, stderr: string): RemoteFailure | undefined {
  const message = stderr.trim().split('\n').filter(line => !/^Warning: Permanently added/.test(line)).join('\n').trim();
  if (exitCode !== 255) return undefined;
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|No .* host key is known/i.test(message)) return {kind: 'hostKey', message};
  if (/Permission denied|Too many authentication failures|no mutual signature|Authentication failed/i.test(message)) return {kind: 'auth', message};
  return {kind: 'unreachable', message: message || 'The host didn’t answer.'};
}

export interface RemoteHostProbe {
  ok: boolean;
  latencyMs: number;
  socketPath: string;
  os?: string;
  arch?: string;
  hostname?: string;
  home?: string;
  shell?: string;
  gitVersion?: string;
  error?: string;
  /** What kept it from connecting, by ssh's own message. */
  failure?: RemoteFailure;
}

export interface RemoteDetectedProject {
  path: string;
  name: string;
  isGit: boolean;
  branch?: string;
  remoteUrl?: string;
}

export interface RemoteGitStatus {
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  dirty: number;
  files: {path: string; status: string}[];
}

export interface SshTransportOptions {
  runner?: CodeProcesses;
  sshBinary?: string;
  socketDir?: string;
  env?: () => Promise<Record<string, string>> | Record<string, string>;
  logger?: {info?(message: string, fields?: Record<string, unknown>): void; warn?(message: string, fields?: Record<string, unknown>): void};
}

const DEFAULT_SSH_BINARY = '/usr/bin/ssh';
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_READ_BYTES = 512 * 1024;

function defaultRunner(): CodeProcesses {
  return {
    capture(file, args, {cwd, env, timeoutMs, maxBytes = 16 * 1024 * 1024, input}) {
      return new Promise(resolve => {
        const child = execFile(file, args, {cwd, env, timeout: timeoutMs, maxBuffer: maxBytes}, (error, stdout, stderr) => {
          const exitCode = error
            ? (typeof (error as NodeJS.ErrnoException & {code?: unknown}).code === 'number' ? Number((error as {code: number}).code) : -1)
            : 0;
          resolve({exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), ...(error ? {error} : {})});
        });
        if (input !== undefined && child.stdin) {
          child.stdin.on('error', () => {});
          child.stdin.end(input);
        }
      });
    },
    launch(file, args, {cwd, env, stdin = 'ignore'}) {
      const child = spawn(file, args, {cwd, env, stdio: [stdin, 'pipe', 'pipe']});
      const wrapped = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdin: child.stdin,
        pid: child.pid,
        exitCode: child.exitCode,
        signalCode: child.signalCode,
      }) as CodeChild;
      child.stdout?.pipe(wrapped.stdout);
      child.stderr?.pipe(wrapped.stderr);
      child.on('exit', (code, signal) => {
        wrapped.exitCode = code;
        wrapped.signalCode = signal;
        wrapped.emit('exit', code, signal);
      });
      child.on('error', error => wrapped.emit('error', error));
      return wrapped;
    },
    async terminate(child) {
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (typeof child.pid === 'number' && child.pid > 0) {
        try { process.kill(child.pid, 'SIGTERM'); } catch {}
        await new Promise<void>(resolve => {
          const timer = setTimeout(() => {
            try { process.kill(child.pid!, 'SIGKILL'); } catch {}
            resolve();
          }, 1500);
          timer.unref?.();
          child.once('exit', () => { clearTimeout(timer); resolve(); });
        });
      }
    },
  };
}

export function sshDestination(profile: SshHostProfile): string {
  return profile.user ? `${profile.user}@${profile.host}` : profile.host;
}

export function sshHostKey(profile: SshHostProfile): string {
  return [profile.id, profile.user ?? '', profile.host, String(profile.port ?? 22), profile.proxyJump ?? ''].join('\0');
}

/** Builds OpenSSH CLI arguments using ControlMaster multiplexing and `--` to prevent option injection. */
export function buildSshBaseArgs(profile: SshHostProfile, socketPath: string, options: {
  controlMaster?: 'auto' | 'yes' | 'no';
  persistSeconds?: number;
  connectTimeoutSeconds?: number;
  extraOptions?: readonly string[];
} = {}): string[] {
  const persist = options.persistSeconds ?? profile.controlPersistSeconds ?? 300;
  const master = options.controlMaster ?? 'auto';
  const args: string[] = [
    '-o', 'BatchMode=yes',
    '-o', `ConnectTimeout=${options.connectTimeoutSeconds ?? 10}`,
    // SSH Projects: a dead link ends the connection within about 4 s (two unanswered checks 2 s apart),
    // so a CLI, terminal or tool on the host fails with ssh's own words instead of waiting on it.
    '-o', 'ServerAliveInterval=2',
    '-o', 'ServerAliveCountMax=2',
    '-o', `ControlMaster=${master}`,
    '-o', `ControlPath=${socketPath}`,
    '-o', `ControlPersist=${persist > 0 ? `${persist}s` : 'no'}`,
  ];
  if (profile.port) args.push('-p', String(profile.port));
  if (profile.identityFile) args.push('-i', profile.identityFile);
  if (profile.proxyJump) args.push('-J', profile.proxyJump);
  if (options.extraOptions) {
    for (const option of options.extraOptions) args.push('-o', option);
  }
  return args;
}

export function parseGitPorcelainV2(stdout: string): RemoteGitStatus {
  let branch: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const files: {path: string; status: string}[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith('# branch.head ')) {
      const value = line.slice('# branch.head '.length).trim();
      branch = value === '(detached)' ? null : value;
    } else if (line.startsWith('# branch.upstream ')) {
      upstream = line.slice('# branch.upstream '.length).trim() || null;
    } else if (line.startsWith('# branch.ab ')) {
      const match = /\+(\d+)\s+-(\d+)/.exec(line);
      if (match) {
        ahead = Number(match[1]);
        behind = Number(match[2]);
      }
    } else if (line.startsWith('1 ') || line.startsWith('2 ') || line.startsWith('u ')) {
      const parts = line.split(' ');
      const xy = parts[1] ?? 'M';
      const filePath = line.startsWith('2 ')
        ? line.split('\t')[0]!.split(' ').slice(9).join(' ')
        : parts.slice(line.startsWith('u ') ? 10 : 8).join(' ');
      if (filePath) files.push({path: filePath, status: xy});
    } else if (line.startsWith('? ')) {
      files.push({path: line.slice(2), status: '??'});
    }
  }
  return {branch, upstream, ahead, behind, dirty: files.length, files};
}

export function createSshTransport(options: SshTransportOptions = {}) {
  const runner = options.runner ?? defaultRunner();
  const sshBinary = options.sshBinary ?? DEFAULT_SSH_BINARY;
  const getEnv = async (): Promise<Record<string, string>> => {
    const base = options.env ? await options.env() : process.env;
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(base)) {
      if (typeof value === 'string' && !/^AUX_/.test(key)) clean[key] = value;
    }
    return clean;
  };
  const masters = new Map<string, {profile: SshHostProfile; socketPath: string; connectedAt: number; lastUsedAt: number}>();

  const socketFor = (profile: SshHostProfile): string => controlSocketPath(sshHostKey(profile), options.socketDir);

  async function checkMaster(profile: SshHostProfile): Promise<{connected: boolean; socketPath: string}> {
    const socketPath = socketFor(profile);
    const result = await runner.capture(sshBinary, ['-O', 'check', '-S', socketPath, '--', sshDestination(profile)], {
      cwd: '/',
      env: await getEnv(),
      timeoutMs: 5_000,
    });
    const connected = result.exitCode === 0;
    if (connected) {
      const now = Date.now();
      const existing = masters.get(profile.id);
      masters.set(profile.id, {profile, socketPath, connectedAt: existing?.connectedAt ?? now, lastUsedAt: now});
    }
    return {connected, socketPath};
  }

  async function exec(profile: SshHostProfile, remoteCommand: string, opts: {
    cwd?: string;
    timeoutMs?: number;
    input?: string;
    maxBytes?: number;
  } = {}): Promise<SshExecResult> {
    const socketPath = socketFor(profile);
    const target = sshDestination(profile);
    // A `/bin/sh` script on every host, whatever its login shell (`hostLine`).
    const command = hostLine(opts.cwd ? `cd ${expandRemoteHome(validateRemotePath(opts.cwd))} && ${remoteCommand}` : remoteCommand);
    const args = [...buildSshBaseArgs(profile, socketPath), '--', target, command];
    const result = await runner.capture(sshBinary, args, {
      cwd: '/',
      env: await getEnv(),
      timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      ...(opts.maxBytes !== undefined ? {maxBytes: opts.maxBytes} : {}),
      ...(opts.input !== undefined ? {input: opts.input} : {}),
    });
    if (result.exitCode === 0) {
      const now = Date.now();
      const existing = masters.get(profile.id);
      masters.set(profile.id, {profile, socketPath, connectedAt: existing?.connectedAt ?? now, lastUsedAt: now});
    }
    return {
      stdout: result.stdout,
      stderr: result.stderr || result.error?.message || '',
      exitCode: result.exitCode,
    };
  }

  async function execArgv(profile: SshHostProfile, argv: readonly string[], opts: {
    cwd?: string;
    timeoutMs?: number;
    input?: string;
    maxBytes?: number;
  } = {}): Promise<SshExecResult> {
    if (!argv.length) throw new Error('Remote command cannot be empty.');
    return exec(profile, argv.map(shellQuote).join(' '), opts);
  }

  async function testConnection(profile: SshHostProfile): Promise<RemoteHostProbe> {
    const socketPath = socketFor(profile);
    const startedAt = performance.now();
    const probeScript = [
      'printf "OS=%s\\n" "$(uname -s 2>/dev/null || echo unknown)"',
      'printf "ARCH=%s\\n" "$(uname -m 2>/dev/null || echo unknown)"',
      'printf "HOST=%s\\n" "$(hostname 2>/dev/null || echo unknown)"',
      'printf "HOME=%s\\n" "$HOME"',
      'printf "SHELL=%s\\n" "${SHELL:-/bin/sh}"',
      'printf "GIT=%s\\n" "$(git --version 2>/dev/null || true)"',
    ].join('; ');
    const result = await exec(profile, probeScript, {timeoutMs: 15_000});
    const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
    if (result.exitCode !== 0) {
      const error = result.stderr.trim() || `SSH exited with code ${result.exitCode}`;
      return {ok: false, latencyMs, socketPath, error, failure: sshFailure(result.exitCode, error) ?? {kind: 'failed', message: error}};
    }
    const fields: Record<string, string> = {};
    for (const line of result.stdout.split(/\r?\n/)) {
      const idx = line.indexOf('=');
      if (idx > 0) fields[line.slice(0, idx)] = line.slice(idx + 1).trim();
    }
    return {
      ok: true,
      latencyMs,
      socketPath,
      ...(fields.OS ? {os: fields.OS} : {}),
      ...(fields.ARCH ? {arch: fields.ARCH} : {}),
      ...(fields.HOST ? {hostname: fields.HOST} : {}),
      ...(fields.HOME ? {home: fields.HOME} : {}),
      ...(fields.SHELL ? {shell: fields.SHELL} : {}),
      ...(fields.GIT ? {gitVersion: fields.GIT} : {}),
    };
  }

  /** Detects git repositories and project folders up to depth 2 under `rootPath` (default `~`). */
  async function detectProjects(profile: SshHostProfile, rootPath = '~'): Promise<RemoteDetectedProject[]> {
    const normalizedRoot = validateRemotePath(rootPath);
    const rootExpr = expandRemoteHome(normalizedRoot);
    const script = [
      `root=${rootExpr}`,
      'if [ ! -d "$root" ]; then exit 0; fi',
      'emit_repo() {',
      '  d="$1"',
      '  b=$(git -C "$d" rev-parse --abbrev-ref HEAD 2>/dev/null || true)',
      '  u=$(git -C "$d" config --get remote.origin.url 2>/dev/null || true)',
      '  printf "GIT\\t%s\\t%s\\t%s\\n" "$d" "$b" "$u"',
      '}',
      'if [ -e "$root/.git" ]; then emit_repo "$root"; fi',
      'for d1 in "$root"/*; do',
      '  [ -d "$d1" ] || continue',
      '  if [ -e "$d1/.git" ]; then emit_repo "$d1"; continue; fi',
      '  for d2 in "$d1"/*; do',
      '    [ -d "$d2" ] || continue',
      '    if [ -e "$d2/.git" ]; then emit_repo "$d2"; fi',
      '  done',
      'done',
    ].join('\n');
    const result = await exec(profile, script, {timeoutMs: 15_000});
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.trim() || `Could not inspect remote projects on ${profile.name}.`);
    }
    const projects: RemoteDetectedProject[] = [];
    const seen = new Set<string>();
    for (const line of result.stdout.split(/\r?\n/)) {
      if (!line.startsWith('GIT\t')) continue;
      const [, projectPath, branch, remoteUrl] = line.split('\t');
      if (!projectPath || seen.has(projectPath)) continue;
      seen.add(projectPath);
      const name = projectPath.split('/').filter(Boolean).at(-1) || projectPath;
      projects.push({
        path: projectPath,
        name,
        isGit: true,
        ...(branch ? {branch} : {}),
        ...(remoteUrl ? {remoteUrl} : {}),
      });
    }
    return projects;
  }

  async function gitStatus(profile: SshHostProfile, remotePath: string): Promise<RemoteGitStatus> {
    const result = await execArgv(profile, ['git', 'status', '--porcelain=v2', '--branch'], {cwd: remotePath, timeoutMs: 15_000});
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.trim() || 'Could not read remote git status.');
    }
    return parseGitPorcelainV2(result.stdout);
  }

  async function listFiles(profile: SshHostProfile, remotePath: string, limit = 2000): Promise<{files: string[]; truncated: boolean}> {
    const capped = Math.max(1, Math.min(20_000, Math.trunc(limit)));
    const gitRes = await execArgv(profile, ['git', 'ls-files', '--cached', '--others', '--exclude-standard'], {cwd: remotePath, timeoutMs: 15_000});
    const raw = gitRes.exitCode === 0
      ? gitRes.stdout
      : (await exec(profile, `find . -maxdepth 4 -not -path '*/.git/*' -not -path '*/node_modules/*' -type f | sed 's|^\\./||'`, {cwd: remotePath, timeoutMs: 15_000})).stdout;
    const all = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    return {files: all.slice(0, capped), truncated: all.length > capped};
  }

  async function readFile(profile: SshHostProfile, remotePath: string, relativePath: string, maxBytes = MAX_READ_BYTES): Promise<{
    path: string;
    text: string | null;
    binary?: boolean;
    tooLarge?: boolean;
    missing?: boolean;
  }> {
    const safeRelative = validateRelativeRepoPath(relativePath);
    const quoted = shellQuote(safeRelative);
    const statRes = await exec(profile, `if [ ! -f ${quoted} ]; then echo MISSING; else wc -c < ${quoted}; fi`, {cwd: remotePath, timeoutMs: 10_000});
    if (statRes.exitCode !== 0) throw new Error(statRes.stderr.trim() || 'Could not inspect remote file.');
    const first = statRes.stdout.trim();
    if (first === 'MISSING') return {path: safeRelative, text: null, missing: true};
    const size = Number(first);
    if (Number.isFinite(size) && size > maxBytes) return {path: safeRelative, text: null, tooLarge: true};
    const readRes = await execArgv(profile, ['cat', '--', safeRelative], {cwd: remotePath, timeoutMs: 15_000, maxBytes: maxBytes + 4096});
    if (readRes.exitCode !== 0) throw new Error(readRes.stderr.trim() || 'Could not read remote file.');
    if (readRes.stdout.includes('\0')) return {path: safeRelative, text: null, binary: true};
    return {path: safeRelative, text: readRes.stdout};
  }

  function interactiveTerminalCommand(profile: SshHostProfile, remotePath: string): {file: string; args: string[]} {
    const socketPath = socketFor(profile);
    const cdExpr = expandRemoteHome(validateRemotePath(remotePath));
    const remoteShell = hostLine(`cd ${cdExpr} && exec "\${SHELL:-/bin/sh}" -l`);
    return {
      file: sshBinary,
      args: ['-tt', ...buildSshBaseArgs(profile, socketPath), '--', sshDestination(profile), remoteShell],
    };
  }

  async function disconnect(hostId: string, profile?: SshHostProfile): Promise<{closed: boolean}> {
    const tracked = masters.get(hostId);
    const activeProfile = tracked?.profile ?? profile;
    const socketPath = tracked?.socketPath ?? (activeProfile ? socketFor(activeProfile) : undefined);
    masters.delete(hostId);
    if (!activeProfile || !socketPath) return {closed: false};
    try {
      await runner.capture(sshBinary, ['-O', 'exit', '-S', socketPath, '--', sshDestination(activeProfile)], {
        cwd: '/',
        env: await getEnv(),
        timeoutMs: 5_000,
      });
    } catch (error) {
      options.logger?.warn?.('[ssh] ControlMaster exit failed', {hostId, error: error instanceof Error ? error.message : String(error)});
    }
    try {
      cleanupSocketFile(socketPath);
    } catch {
      // Best-effort socket cleanup on teardown.
    }
    return {closed: true};
  }

  async function closeAll(): Promise<void> {
    const entries = [...masters.entries()];
    await Promise.all(entries.map(([hostId, entry]) => disconnect(hostId, entry.profile)));
  }

  return {
    sshBinary,
    runner,
    getEnv,
    socketFor,
    checkMaster,
    exec,
    execArgv,
    testConnection,
    detectProjects,
    gitStatus,
    listFiles,
    readFile,
    interactiveTerminalCommand,
    disconnect,
    closeAll,
    connectedHostIds: () => [...masters.keys()],
    masterInfo: (hostId: string) => masters.get(hostId),
  };
}

/** Expands a leading `~` safely for POSIX shells while single-quoting the remainder. */
export function expandRemoteHome(remotePath: string): string {
  if (remotePath === '~') return '"$HOME"';
  if (remotePath.startsWith('~/')) return `"$HOME"/${shellQuote(remotePath.slice(2))}`;
  return shellQuote(remotePath);
}

export type SshTransport = ReturnType<typeof createSshTransport>;
