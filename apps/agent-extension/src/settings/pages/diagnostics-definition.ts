// Settings › Developers › Diagnostics: pure definition and formatting helpers (No DOM, safe in Node tests).
import {t} from '../../strings/t.ts';
import type {PageDefinition} from '../search.ts';

export const DIAGNOSTICS_PAGE: PageDefinition = {
  page: 'developers/diagnostics',
  title: t('Diagnostics'),
  sections: [
    {title: t('Memory & runtime'), fields: [{title: t('Daemon memory'), terms: ['heap', 'resident set', 'diagnostics']}, {title: t('Renderer JS heap')}, {title: t('Export heap snapshot')}]},
    {title: t('Child processes'), fields: [{title: t('Running child processes')}]},
    {title: t('Trace & latency summary'), fields: [{title: t('Recent latency')}]},
  ],
};

export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib.toFixed(1)} KB`;
  const mib = kib / 1024;
  if (mib < 1024) return `${mib.toFixed(1)} MB`;
  return `${(mib / 1024).toFixed(2)} GB`;
}

export function formatUptime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}
