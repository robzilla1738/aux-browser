import {accessSync, constants, statSync} from 'node:fs';
import {userInfo} from 'node:os';
import path from 'node:path';
import type {Readable, Writable} from 'node:stream';
import {processNotStarted, type Launched, type Launcher} from './direct-launcher.ts';

/** The process module's names the adapter uses (10a.1). */
export interface ProcessModule {
  launch(file: string, args: string[], options: {cwd: string; env: Record<string, string>; stdin: 'ignore' | 'pipe'; unconfined?: boolean}): {pid?: number; stdout: Readable; stderr: Readable; stdin?: Writable | null};
  settled(child: unknown, drainMs?: number): Promise<{exitCode: number | null; signal: string | null; error?: Error}>;
  terminate(child: unknown, graceMs?: number): Promise<void>;
  installExitCleanup(): void;
  admitChildren(open: boolean): void;
  terminateAll(graceMs?: number): Promise<unknown>;
}

/** The nested-agent markers a child never inherits, as the CLIs' child environment drops them (10a.2). */
const MARKERS = /^(AUX_|CODEX_SANDBOX)|^(CLAUDECODE|CLAUDE_CODE_ENTRYPOINT|CODEX_THREAD_ID|CURSOR_AGENT|GROK_SESSION_ID)$/;

/** 10a.2 step 1: an absolute path. A path with `/` against `cwd`; a bare name on the given PATH, the first executable file. */
export function resolveProgram(file: string, cwd: string, envPath: string | undefined): string {
  if (file.includes('/')) return path.resolve(cwd, file);
  for (const folder of (envPath ?? '').split(':').filter(Boolean)) {
    const candidate = path.join(folder, file);
    try {
      if (statSync(candidate).isFile()) {
        accessSync(candidate, constants.X_OK);
        return candidate;
      }
    } catch {
      // Not here.
    }
  }
  throw Object.assign(new Error(`${file}: command not found`), {code: 'ENOENT'});
}

/** 10a.2 step 2: the caller's environment, the account's identity added where missing, AUX_* and the markers dropped. */
export function childEnvironment(env: Record<string, string>, account: {homedir: string; username: string; shell?: string | null} = userInfo()): Record<string, string> {
  const kept = Object.fromEntries(Object.entries(env).filter(([name]) => !MARKERS.test(name)));
  const identity: Record<string, string | undefined> = {HOME: account.homedir, USER: account.username, LOGNAME: account.username, SHELL: account.shell ?? undefined};
  for (const [name, value] of Object.entries(identity)) if (kept[name] === undefined && value) kept[name] = value;
  return kept;
}

// A registered symbol: main.ts marks its before-ready launcher with it without loading this module.
export const PRODUCT = Symbol.for('aux.productLauncher');
export const isProductLauncher = (launcher: unknown): boolean => typeof launcher === 'function' && (launcher as {[PRODUCT]?: boolean})[PRODUCT] === true;

/** The adapter (10a.2, 10a.3): a `Launcher` on the process module. */
export function supervisedLauncher(module: ProcessModule): Launcher {
  const launcher: Launcher = (file, args, {cwd, env, onStdout, onStderr, stdin = 'ignore', unconfined = false}) => {
    const program = resolveProgram(file, cwd, env.PATH);
    // Throws synchronously when refused (admission closed, the native's EPERM); every call site catches that.
    const child = module.launch(program, args, {cwd, env: childEnvironment(env), stdin, ...unconfined ? {unconfined} : {}});
    child.stdout.on('data', (chunk: Buffer) => onStdout(Buffer.from(chunk)));
    child.stderr.on('data', (chunk: Buffer) => onStderr(Buffer.from(chunk)));
    const pid = child.pid;
    // The result alone: a program that leaves something running (a server started in the background) keeps it, as
    // directLauncher does; captures empty their own group once they have the result (launch.ts, code/processes.ts).
    const done = module.settled(child).then(({exitCode, signal, error}) => {
      if (error) throw pid === undefined ? processNotStarted(error) : error;
      return {exitCode, signal};
    });
    const launched: Launched = {
      pid,
      done,
      kill(signal) {
        try {
          if (pid) process.kill(-pid, signal);
        } catch {
          try {
            if (pid) process.kill(pid, signal);
          } catch {
            // The group is empty.
          }
        }
      },
      ...stdin === 'pipe' && child.stdin ? {stdin: child.stdin} : {},
    };
    return launched;
  };
  return Object.assign(launcher, {[PRODUCT]: true});
}

/** The product's launcher, once its module has loaded after ready (10a.6): the adapter, and the daemon's own stop. */
export async function loadProductLauncher(importModule: () => Promise<ProcessModule> = () => import('./provider-cli/process.mjs') as unknown as Promise<ProcessModule>) {
  const module = await importModule();
  module.installExitCleanup();
  return {
    launcher: supervisedLauncher(module),
    /** The daemon's own stop (10a.3): admission closed and every live child ended, the CLIs' and the daemon's alike. */
    async stop() {
      module.admitChildren(false);
      await module.terminateAll();
    },
  };
}
