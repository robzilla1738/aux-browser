// Starting a program for the daemon: through the launcher it was given (Aux's supervised launcher in the product, since the
// native policy refuses the daemon a direct spawn), else a direct start, loaded on first use.
import {accessSync, constants, statSync} from 'node:fs';
import path from 'node:path';
import {setLoginPath, setProcesses} from '../../../vendor/aux-daemon/namespaces/code-git.mjs';
import {supervisedProcesses} from './code/processes.ts';
import type {Daemon} from './daemon.ts';
import type {Launcher} from './tools/shell.ts';

export interface Captured {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

/** Runs a program through `launcher` and collects what it printed; the folder picker's way of asking. */
export const captureWith = (launcher: Launcher) => (file: string, args: string[], {timeoutMs}: {timeoutMs?: number} = {}) => new Promise<{exitCode: number | null; stdout: string; stderr: string; error?: Error}>(resolve => {
  const out: Buffer[] = [], err: Buffer[] = [];
  const launched = launcher(file, args, {cwd: '/', env: {...process.env} as Record<string, string>, onStdout: chunk => out.push(chunk), onStderr: chunk => err.push(chunk)});
  const timer = timeoutMs ? setTimeout(() => launched.kill('SIGTERM'), timeoutMs) : undefined;
  const text = (chunks: Buffer[]) => Buffer.concat(chunks).toString('utf8');
  const finish = (result: {exitCode: number | null; stdout: string; stderr: string; error?: Error}) => {
    clearTimeout(timer);
    launched.kill('SIGKILL');
    resolve(result);
  };
  launched.done.then(({exitCode}) => finish({exitCode, stdout: text(out), stderr: text(err)}), (error: Error) => finish({exitCode: null, stdout: text(out), stderr: text(err), error}));
});

/** `launcher` starts the folder picker (Aux's supervised launcher in the product); a direct start without one. */

/** Runs a program with the daemon's launcher and collects what it printed. */
export async function capture(daemon: Daemon, file: string, args: string[], options: {timeoutMs?: number} = {}): Promise<Captured> {
  const launcher = daemon.launcher ?? (await import('./direct-launcher.ts')).directLauncher;
  return captureWith(launcher)(file, args, options);
}

// ── Programs a module starts without a daemon at hand: the formatter, the language servers, Continue on another Mac's git
// and a chat's recovery probe, and Aux's own git, a Code card's scripts and its terminal (code-git.mjs). They go through the
// daemon's launcher, which the API sets as it loads (trpc/api.ts), and are found and run on the login shell's PATH: the app's
// daemon has only /usr/bin:/bin:/usr/sbin:/sbin, where gofmt, ruff, a Homebrew prettier, nvm's node or the node a project's
// prettier needs are not. Without a launcher (tests, a plain node run) they start directly, on the daemon's own PATH.
// Code-git's are set here, as the daemon starts, and not when the code namespace loads: Continue in Aux and `aux code` run
// git before any Code card has, and answered "spawn EPERM" (QA 792).
let programLauncherGiven: Launcher | undefined;
export const usePrograms = (launcher: Launcher | undefined): void => {
  programLauncherGiven = launcher;
  setProcesses(launcher ? supervisedProcesses(launcher) : null);
  setLoginPath(launcher ? loginPath : null);
};
export const programLauncher = async (): Promise<Launcher> => programLauncherGiven ?? (await import('./direct-launcher.ts')).directLauncher;

/** The login shell's PATH, asked through the launcher (and shared with MCP's servers, mcp.ts `launcherHost`); undefined
 * without a launcher or when the shell gave none. */
export async function loginPath(): Promise<string | undefined> {
  const launcher = programLauncherGiven;
  return launcher && await Promise.resolve((await import('./mcp/mcp.ts')).launcherHost(launcher).loginShellPath?.()).catch(() => undefined);
}

/** The PATH those programs are looked up on and run with: the login shell's, else the daemon's own. */
export async function programPath(): Promise<string> {
  return await loginPath() || process.env.PATH || '';
}

/** The daemon's environment with that PATH, which such a program runs with. */
export const programEnv = async (): Promise<Record<string, string>> =>
  ({...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), PATH: await programPath()});

/** `name`'s absolute path, the first executable file on `searchPath` (a path with `/` taken as it is), or undefined: the
 * launcher runs a program by its absolute path. */
export function findProgram(name: string, searchPath: string): string | undefined {
  const runnable = (file: string) => {
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  };
  if (name.includes('/')) return path.isAbsolute(name) && runnable(name) ? name : undefined;
  return searchPath.split(':').filter(folder => path.isAbsolute(folder)).map(folder => path.join(folder, name)).find(runnable);
}
