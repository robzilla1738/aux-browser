// Standalone polling cadence helper shared by PanelChanges and the full-page Code card without pulling code.ts.
import type {CodeStatus} from './code.ts';

export const CODE_POLL_MS = 4_000;

/**
 * How long a shown card or drawer waits before reading the chat's repository status again: 4 s while the agent
 * works, a script runs or the status has just changed; then, the longer nothing changes, 10 s (after a minute)
 * and 30 s (after five). While the folder is watched, its changes come as they happen and the read is only a
 * fallback, every 30 s. Never again for a folder that isn't a repository and runs nothing. `floor` is the
 * least wait (the drawer alone reads less often). `seen` keeps when the status last changed.
 */
export function codePollDelay(read: {status: 'error' | 'ok'; data: CodeStatus | undefined}, seen: {mark?: string; since?: number}, busy: boolean, floor: number, now: number): number | false {
  const {data} = read;
  if (read.status === 'error') return 30_000;
  if (!data) return Math.max(floor, CODE_POLL_MS);
  const isRunning = (data.runs ?? []).some(run => run.running);
  if (!data.repo && !isRunning) return false;
  const mark = `${data.fingerprint}|${data.branch}|${data.checkpoint?.at}|${data.servers?.length}|${data.pr?.state}|${data.pr?.checks}|${data.setup?.sequence}`;
  const since = seen.mark === mark ? seen.since! : now;
  seen.mark = mark;
  seen.since = since;
  if (isRunning || data.setup?.phase === 'running') return Math.max(floor, CODE_POLL_MS);
  if (data.watching) return Math.max(floor, 30_000);
  const idle = now - since;
  return Math.max(floor, busy || idle < 60_000 ? CODE_POLL_MS : idle < 300_000 ? 10_000 : 30_000);
}
