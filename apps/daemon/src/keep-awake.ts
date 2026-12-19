/* See THIRD_PARTY.md for applicable source credits. */
import type {Launched, Launcher} from './tools/shell.ts';

export const GRACE_MS = 60_000;

export function createKeepAwake({launcher, enabled, pid = process.pid, graceMs = GRACE_MS, warn}: {
  launcher: Launcher;
  /** Whether the account has "Keep Mac awake while agents work" on. */
  enabled(accountId: number): boolean;
  pid?: number;
  graceMs?: number;
  warn(message: string, fields?: Record<string, unknown>): void;
}) {
  const runs = new Map<number, number>();
  let held: Launched | undefined, letGo: NodeJS.Timeout | undefined;
  const release = () => {
    clearTimeout(letGo);
    letGo = undefined;
    held?.kill('SIGTERM');
    held = undefined;
  };
  const update = () => {
    if (![...runs.keys()].some(enabled)) {
      if (held && !letGo) letGo = setTimeout(release, graceMs).unref();
      return;
    }
    clearTimeout(letGo);
    letGo = undefined;
    if (held) return;
    try {
      const launched = held = launcher('/usr/bin/caffeinate', ['-i', '-w', String(pid)], {cwd: '/', env: {PATH: '/usr/bin:/bin'}, onStdout() {}, onStderr() {}});
      // One that ends by itself (stopped from outside) is started again by the next run's start or end.
      void launched.done.catch(error => warn('[KeepAwake] caffeinate stopped', {error: (error as Error).message})).finally(() => {
        if (held === launched) held = undefined;
      });
    } catch (error) {
      held = undefined;
      warn('[KeepAwake] caffeinate could not start', {error: (error as Error).message});
    }
  };
  return {
    /** A run started for the account: the Mac is held awake (when it has the setting on) until the returned release. */
    hold(accountId: number): () => void {
      runs.set(accountId, (runs.get(accountId) ?? 0) + 1);
      update();
      let done = false;
      return () => {
        if (done) return;
        done = true;
        const left = runs.get(accountId)! - 1;
        if (left) runs.set(accountId, left);
        else runs.delete(accountId);
        update();
      };
    },
    /** The setting changed: turned off, the hold goes at once; turned on during a run, it starts. */
    refresh() {
      if ([...runs.keys()].some(enabled)) update();
      else release();
    },
  };
}
export type KeepAwake = ReturnType<typeof createKeepAwake>;
