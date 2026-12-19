// Settings › Developers › CLI process pool: the warm agent CLI processes and OpenCode servers the daemon keeps ready
// (`models.providerCliPoolStatus`), and recycling them (`models.providerCliRecycleWarm`).
import type {Toast} from '../toasts.ts';
import {t} from '../../strings/t.ts';

export type PoolProcess = {
  pid: number;
  provider: string;
  cliId: string;
  driver: string;
  kind: 'warm' | 'opencode-server' | (string & {});
  sessionId: string | null;
  cwd: string | null;
  model: string | null;
  effort: string | null;
  state: 'busy' | 'idle' | (string & {});
  startedAt: number;
  uptimeMs: number;
  mcpStatus: string;
  rssBytes: number | null;
};
export type PoolStatus = {processes: PoolProcess[]; summary: {total: number; busy: number; idle: number; totalRssBytes: number}};
export type RecycleInput = {pid: number} | {all: true};
export type RecycleReply = {recycled: number; pids: number[]};

/** A daemon from before the pool answers null (or nothing like it): the section stays out of the page. */
export const isPoolStatus = (reply: unknown): reply is PoolStatus => {
  const status = reply as Partial<PoolStatus> | null;
  return !!status && typeof status === 'object' && Array.isArray(status.processes) && !!status.summary && typeof status.summary.total === 'number';
};

const UNITS = ['KB', 'MB', 'GB', 'TB'];
export const formatBytes = (bytes: number | null | undefined): string => {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return '';
  let value = bytes / 1024, unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) (value /= 1024, unit++);
  return `${value >= 10 || unit < 2 ? Math.round(value) : value.toFixed(1)} ${UNITS[unit]}`;
};

export const formatUptime = (ms: number): string => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const [days, hours, minutes] = [Math.floor(seconds / 86_400), Math.floor(seconds / 3600) % 24, Math.floor(seconds / 60) % 60];
  if (days) return hours ? `${days}d ${hours}h` : `${days}d`;
  if (hours) return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
  return minutes ? `${minutes}m` : `${seconds}s`;
};

export const summaryLine = ({summary}: PoolStatus): string => {
  if (!summary.total) return t('No warm CLI processes running');
  const memory = formatBytes(summary.totalRssBytes);
  return [t('{1} running', summary.total), t('{1} idle', summary.idle), memory].filter(Boolean).join(' · ');
};

export const kindLabel = (kind: string): string => (kind === 'opencode-server' ? t('OpenCode server') : t('Warm process'));
export const stateLabel = (state: string): string => (state === 'busy' ? t('Busy') : state === 'idle' ? t('Idle') : state);

/** One process, in the order a person scans it: what it is, how it's doing, then where it works. */
export const processLine = (process: PoolProcess): string =>
  [kindLabel(process.kind), t('PID {1}', process.pid), stateLabel(process.state), t('up {1}', formatUptime(process.uptimeMs)), formatBytes(process.rssBytes),
    process.mcpStatus ? t('MCP {1}', process.mcpStatus) : '', process.model ?? '', process.cwd ?? ''].filter(Boolean).join(' · ');

export const recycleToast = ({recycled}: RecycleReply): Omit<Toast, 'id'> =>
  recycled ? {kind: 'success', title: recycled === 1 ? t('Recycled 1 CLI process.') : t('Recycled {1} CLI processes.', recycled)} : {kind: 'success', title: t('No CLI processes to recycle.')};
