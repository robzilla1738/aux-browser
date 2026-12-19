// Direct process launcher primitives (split from tools/shell.ts so startup/core modules
// can launch supervised or direct child processes without pulling in tool schema libraries or the tools chunk).
import {spawn, type ChildProcessByStdio} from 'node:child_process';
import type {Readable, Writable} from 'node:stream';
import {nativeBinding} from './native.ts';

export interface Launched {
  /** Resolves when the process has ended. */
  done: Promise<{exitCode: number | null; signal: string | null}>;
  /** Signals the whole process group. */
  kill(signal: 'SIGINT' | 'SIGTERM' | 'SIGKILL'): void;
  /** The group leader's process id, when the launcher knows it (the group is checked by it). */
  pid?: number | undefined;
  /** The program's input, when it was started with `stdin: 'pipe'` (a terminal's shell, a Project's scripts). */
  stdin?: Writable;
}
const NOT_STARTED = Symbol.for('aux.processNotStarted');
/** The launcher observed spawn failure before a process id existed; no process needs termination. */
export function processNotStarted(error: Error): Error {
  Object.defineProperty(error, NOT_STARTED, {value: true});
  return error;
}
export const isProcessNotStarted = (error: unknown): boolean => !!error && typeof error === 'object' && (error as {[NOT_STARTED]?: boolean})[NOT_STARTED] === true;
export interface LaunchOptions {
  cwd: string;
  env: Record<string, string>;
  onStdout(chunk: Buffer): void;
  onStderr(chunk: Buffer): void;
  /** `pipe` gives the program an input the caller writes to; otherwise it reads nothing. */
  stdin?: 'ignore' | 'pipe';
  /** Full access, or a run the person allowed outside the sandbox: Aux's launcher adds no sandbox profile, so the program
   * may use its own (process.mjs `UNCONFINED`). Nothing differs outside Aux. */
  unconfined?: boolean;
}
export type Launcher = (file: string, args: string[], options: LaunchOptions) => Launched;

/** Starts the process directly, as the leader of its own group so the group can be signalled. A process forked in the
 * same instant as a signal to its group can miss that signal (seen on macOS under load: the shell died, its `sleep`
 * lived on and held the output open). So once the group leader has exited after a stop, the group is sent SIGKILL
 * again, and the result waits for the leader's exit rather than for every holder of its output to let go. */
export const directLauncher: Launcher = (file, args, {cwd, env, onStdout, onStderr, stdin = 'ignore'}) => {
  if (nativeBinding()) throw Object.assign(new Error(`A direct start of ${file} inside Aux: it must go through the daemon's launcher (provider-clis.md 10a)`), {name: 'AuxDirectLaunchRefused', code: 'AUX_DIRECT_LAUNCH_REFUSED'});
  const child = spawn(file, args, {cwd, env, detached: true, stdio: [stdin, 'pipe', 'pipe']}) as ChildProcessByStdio<Writable | null, Readable, Readable>;
  child.stdout.on('data', onStdout);
  child.stderr.on('data', onStderr);
  let stopped = false;
  const signalGroup = (signal: 'SIGINT' | 'SIGTERM' | 'SIGKILL') => {
    try {
      if (child.pid) process.kill(-child.pid, signal);
    } catch {
      // The group is gone.
    }
  };
  return {
    done: new Promise((resolve, reject) => {
      child.once('error', error => reject(child.pid === undefined ? processNotStarted(error) : error));
      child.once('exit', (exitCode, signal) => {
        if (stopped) {
          signalGroup('SIGKILL');
          // What the stopped command printed is what was read by now; a straggler cannot hold the result open.
          resolve({exitCode, signal});
          return;
        }
        // A command that ended by itself: its output is complete once the streams close.
        child.once('close', () => resolve({exitCode, signal}));
      });
    }),
    kill(signal) {
      stopped = true;
      signalGroup(signal);
    },
    ...child.stdin ? {stdin: child.stdin} : {},
    pid: child.pid,
  };
};

/** The daemon's own environment, as a launcher takes it. */
export const processEnv = (): Record<string, string> => Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
