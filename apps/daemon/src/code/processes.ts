// How the `code` namespace's commands start when the daemon is given Aux's supervised launcher (`daemon.launcher`): the
// shape Aux's code modules take (`capture`, `launch`, `terminate`; vendor/aux-daemon/namespaces/code-git.mjs), made on
// that launcher. Without one (tests, the daemon outside Aux) the modules start their children directly, as
// `Daemon.launcher` allows.
import {EventEmitter} from 'node:events';
import {PassThrough, type Writable} from 'node:stream';
import type {Launched, Launcher} from '../tools/shell.ts';

export interface Captured {
  exitCode: number;
  stdout: string;
  stderr: string;
  error?: Error;
  /** Output past `maxBytes` was dropped. */
  truncated?: true;
}

/** A launched program as the code modules use one: its output streams, its input, `exit` and `error`. */
export interface CodeChild extends EventEmitter {
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: Writable | null;
  /** Its process group's id (the launcher makes it a group leader), when the launcher knows it. */
  pid: number | undefined;
  exitCode: number | null;
  signalCode: string | null;
}

export interface CodeProcesses {
  /** Runs a program to its end and keeps what it printed, up to `maxBytes` of each stream. `signal` stops it as the timeout
   * does. Never rejects. */
  capture(file: string, args: string[], options: {cwd: string; env: Record<string, string>; timeoutMs?: number; maxBytes?: number; input?: string; signal?: AbortSignal; unconfined?: boolean}): Promise<Captured>;
  /** Starts a program that keeps running: a terminal's shell or a project's script, its input piped when asked. */
  /** `unconfined`: with no launcher profile (a dev server, Full access), in Aux's Tasks root too (launcher.ts). */
  launch(file: string, args: string[], options: {cwd: string; env: Record<string, string>; stdin?: 'pipe' | 'ignore'; unconfined?: boolean}): CodeChild;
  /** Ends what `launch` started: its whole group, gently and then for sure. */
  terminate(child: CodeChild): Promise<void>;
}

const GRACE_MS = 2000;

/** The code modules' process calls on Aux's launcher, which runs every program in a group of its own. */
export function supervisedProcesses(launcher: Launcher): CodeProcesses {
  const launched = new WeakMap<CodeChild, Launched>();
  return {
    capture(file, args, {cwd, env, input, timeoutMs, maxBytes = 32 * 1024 * 1024, signal, unconfined = false}) {
      return new Promise(resolve => {
        const streams = {stdout: [] as Buffer[], stderr: [] as Buffer[]}, sizes = {stdout: 0, stderr: 0};
        let truncated = false;
        const take = (name: 'stdout' | 'stderr') => (chunk: Buffer) => {
          if (sizes[name] >= maxBytes) return void (truncated = true);
          streams[name].push(chunk);
          sizes[name] += chunk.length;
        };
        const text = (name: 'stdout' | 'stderr') => Buffer.concat(streams[name]).toString('utf8');
        let program: Launched;
        try {
          program = launcher(file, args, {cwd, env, ...(input !== undefined && {stdin: 'pipe'}), ...unconfined ? {unconfined} : {}, onStdout: take('stdout'), onStderr: take('stderr')});
        } catch (error) {
          resolve({exitCode: -1, stdout: '', stderr: '', error: error as Error});
          return;
        }
        let inputError: NodeJS.ErrnoException | undefined;
        if (input !== undefined && program.stdin) {
          program.stdin.on('error', (error: NodeJS.ErrnoException) => { inputError = error; });
          program.stdin.end(input);
        }
        let timedOut = false, stopped = false;
        const stop = () => {
          program.kill('SIGTERM');
          setTimeout(() => program.kill('SIGKILL'), GRACE_MS).unref();
        };
        const timer = timeoutMs ? setTimeout(() => {
          timedOut = true;
          stop();
        }, timeoutMs) : undefined;
        timer?.unref();
        const abort = () => {
          stopped = true;
          stop();
        };
        if (signal?.aborted) abort();
        else signal?.addEventListener('abort', abort, {once: true});
        const finish = (result: Captured) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          program.kill('SIGKILL');
          resolve({...result, ...truncated ? {truncated: true as const} : {}});
        };
        program.done.then(({exitCode, signal: ended}) => {
          // A program that failed before reading all its input closes the pipe under the write (EPIPE): its own exit code
          // and stderr say what happened, not the broken write. One that exited 0 without reading it all still failed.
          const failedInput = inputError?.code === 'EPIPE' && exitCode ? undefined : inputError;
          finish({
            exitCode: timedOut || stopped || failedInput || exitCode === null ? -1 : exitCode, stdout: text('stdout'), stderr: text('stderr'),
            ...failedInput ? {error: failedInput} : timedOut ? {error: new Error(`${file} timed out after ${timeoutMs} ms`)}
              : stopped ? {error: new Error(`${file} was stopped`)} : ended ? {error: new Error(`${file} was stopped by ${ended}`)} : {},
          });
        }, (error: Error) => finish({exitCode: -1, stdout: text('stdout'), stderr: text('stderr'), error}));
      });
    },
    launch(file, args, {cwd, env, stdin = 'ignore', unconfined = false}) {
      const child = Object.assign(new EventEmitter(), {stdout: new PassThrough(), stderr: new PassThrough(), stdin: null, pid: undefined, exitCode: null, signalCode: null}) as CodeChild;
      const program = launcher(file, args, {cwd, env, stdin, ...unconfined ? {unconfined} : {}, onStdout: chunk => child.stdout.write(chunk), onStderr: chunk => child.stderr.write(chunk)});
      Object.assign(child, {stdin: program.stdin ?? null, pid: program.pid});
      launched.set(child, program);
      program.done.then(({exitCode, signal}) => {
        Object.assign(child, {exitCode, signalCode: signal});
        child.stdout.end();
        child.stderr.end();
        child.emit('exit', exitCode, signal);
      }, (error: Error) => child.emit('error', error));
      return child;
    },
    async terminate(child) {
      const program = launched.get(child);
      if (!program) return;
      if (child.exitCode !== null || child.signalCode !== null) return void program.kill('SIGKILL');
      const kill = setTimeout(() => program.kill('SIGKILL'), GRACE_MS);
      program.kill('SIGTERM');
      await program.done.catch(() => undefined);
      clearTimeout(kill);
      // Anything the group left behind goes too, even once its leader is gone.
      program.kill('SIGKILL');
    },
  };
}
