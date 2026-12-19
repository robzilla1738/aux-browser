// What an SSH Project's folder holds and runs, on its host: Verify-on-Stop's checks, found from
// the host folder's manifests and run there in the person's login shell, and a Project file copied here so Quick Look
// can draw its preview. Every read and run goes through the Project's RemoteWorkspace.
import {createWriteStream} from 'node:fs';
import {rm} from 'node:fs/promises';
import {pipeline} from 'node:stream/promises';
import type {Launched} from '../direct-launcher.ts';
import {runVerifyCommand, VERIFY_MARKER_FILES, type VerifyMarkers, type VerifyPlace} from '../engine/verify-on-stop.ts';
import {shellQuote as q} from './config.ts';
import {hostFolder, onHost, RemoteError, type RemoteWorkspace} from './remote-workspace.ts';
import {sshFailure} from './transport.ts';

/** The ssh client's environment: the daemon's, without Aux's own variables. */
const clientEnv = () => Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && !entry[0].startsWith('AUX_')));

/** A program started on the host as the code card starts one (`commandScript`): its input held open, so ending it here
 * (a Stop, a time limit) ends its whole job there. */
function launchOnHost(workspace: RemoteWorkspace, argv: string[], cwd: string, {onStdout, onStderr}: {onStdout(chunk: Buffer): void; onStderr(chunk: Buffer): void}): Launched {
  const {file, args} = workspace.command({file: argv[0]!, args: argv.slice(1), cwd});
  const {processes} = workspace.shell, child = processes.launch(file, args, {cwd: '/', env: clientEnv(), stdin: 'pipe'});
  child.stdout.on('data', onStdout);
  child.stderr.on('data', onStderr);
  child.stdin?.on('error', () => {});
  return {
    done: new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (exitCode: number | null, signal: string | null) => setImmediate(() => resolve({exitCode, signal})));
    }),
    kill: () => void processes.terminate(child),
    pid: child.pid,
  };
}

/** Verify-on-Stop for a folder on the host: its manifests read there, each check run there in the login shell (as `zsh -lc`
 * runs one here), with `CI` set and colour off. */
export function hostVerifyPlace(workspace: RemoteWorkspace, folder: string): VerifyPlace {
  return {
    async markers(): Promise<VerifyMarkers> {
      // Names of the markers present, each ended by a NUL, then one more NUL, then package.json's text.
      const script = [`cd ${hostFolder(folder)} 2>/dev/null || exit 3`,
        `for f in ${VERIFY_MARKER_FILES.map(q).join(' ')}; do [ -f "$f" ] && printf '%s\\0' "$f"; done`, `printf '\\0'`,
        '[ -f package.json ] && cat package.json; exit 0'].join('\n');
      const result = await workspace.access.run(script, {timeoutMs: 30_000});
      if (result.exitCode === 3) return {isDirectory: false, files: new Set()};
      if (result.exitCode !== 0) throw new Error(`Couldn’t read ${folder} on ${workspace.label}: ${result.stderr.toString('utf8').trim()}`);
      const text = result.stdout.toString('utf8'), end = text.indexOf('\0\0');
      const names = end < 0 ? [] : text.slice(0, end).split('\0'), body = text.slice(end < 0 ? text.indexOf('\0') + 1 : end + 2);
      const files = new Set(names.filter(Boolean));
      return {isDirectory: true, files, ...files.has('package.json') ? {packageJson: body} : {}};
    },
    async run(command, options) {
      await workspace.ready();
      return runVerifyCommand(command, folder, {...options,
        start: output => launchOnHost(workspace, ['env', 'CI=true', 'FORCE_COLOR=0', 'sh', '-c', 'exec "${SHELL:-/bin/sh}" -lc "$1"', 'sh', command], folder, output)});
    },
  };
}

/** What a host file is, once its real path is inside `folder`'s: its real path, size and modification time. */
export async function hostFileStamp(workspace: RemoteWorkspace, folder: string, file: string): Promise<{path: string; size: number; mtime: number; directory: boolean} | null> {
  const script = [`r=$(cd ${hostFolder(folder)} 2>/dev/null && pwd -P) || exit 3`,
    `f=$(readlink -f -- ${q(file)} 2>/dev/null || realpath -- ${q(file)} 2>/dev/null) || exit 3`,
    'case "$f" in "$r"/*) ;; *) exit 3 ;; esac',
    '[ -f "$f" ] || [ -d "$f" ] || exit 3',
    'if [ -d "$f" ]; then k=d; else k=f; fi',
    's=$(stat -c "%s %Y" -- "$f" 2>/dev/null || stat -f "%z %m" -- "$f") || exit 3',
    'printf "%s %s\\0%s" "$k" "$s" "$f"'].join('\n');
  const result = await workspace.access.run(script, {timeoutMs: 30_000});
  if (result.exitCode !== 0) return null;
  const [head, real] = result.stdout.toString('utf8').split('\0'), [kind, size, mtime] = head!.split(' ');
  return {path: real!, size: Number(size), mtime: Number(mtime) * 1000, directory: kind === 'd'};
}

/** Copies a host file to `to` here, streamed (a large file is never held in memory). */
export async function copyFromHost(workspace: RemoteWorkspace, file: string, to: string, {timeoutMs = 600_000}: {timeoutMs?: number} = {}) {
  const {path: searchPath} = await workspace.ready();
  const {file: program, args} = workspace.shell.argv(onHost(`export PATH=${q(searchPath)}\nexec cat -- ${q(file)}`));
  const {processes} = workspace.shell, child = processes.launch(program, args, {cwd: '/', env: clientEnv(), stdin: 'ignore'});
  const errors: Buffer[] = [];
  child.stderr.on('data', chunk => errors.push(chunk));
  const timer = setTimeout(() => void processes.terminate(child), timeoutMs);
  try {
    const [, exitCode] = await Promise.all([pipeline(child.stdout, createWriteStream(to, {mode: 0o600})),
      new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('exit', code => resolve(code)); })]);
    if (exitCode !== 0) {
      const stderr = Buffer.concat(errors).toString('utf8'), failure = sshFailure(exitCode ?? 255, stderr);
      throw failure ? new RemoteError(failure) : new Error(`Couldn’t copy ${file} from ${workspace.label}: ${stderr.trim() || `exit code ${exitCode}`}`);
    }
  } catch (error) {
    await rm(to, {force: true});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
