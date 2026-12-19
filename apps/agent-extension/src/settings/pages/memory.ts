import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';

export type MemorySettings = {enabled: boolean; episodicRetentionDays: number; dreamingMinHours: number; dreamingMinSessions: number; nightly: boolean; nightlyHour: number; model: 'auto' | 'quick' | 'default'};

export const ROWS = {
  status: {title: t('Memory')},
  enabled: {title: t('Save memories from chats'), description: t('Let Aux remember useful information for later.')},
  retention: {title: t('Keep daily notes'), description: t('Choose how long Aux keeps its notes about recent activity.')},
  nightly: {title: t('Tidy memory overnight'), description: t('Organize memory once a night instead of after chats.')},
  nightlyHour: {title: t('Overnight time'), description: t('Runs while Aux is open, or at its next start.')},
  model: {title: t('Memory model'), description: t('Automatic saves with a quicker model and organizes with your default model.')},
} as const;

export const MEMORY: PageDefinition = {
  page: 'memories/settings',
  title: t('Memory settings'),
  sections: [
    {title: t('Memory'), fields: []},
    {title: t('Settings'), fields: [ROWS.enabled, ROWS.retention, ROWS.nightly, ROWS.nightlyHour, ROWS.model]},
  ],
};

export const RETENTIONS = [
  {value: 0, label: t('Never forget')},
  {value: 30, label: t('30 days')},
  {value: 90, label: t('90 days')},
] as const;
export const MODELS = [
  {value: 'auto', label: t('Automatic')},
  {value: 'quick', label: t('Quicker model')},
  {value: 'default', label: t('Default model')},
] as const;
/** The 24 hours of the overnight pass, each as this Mac writes a time ("3:00 AM"). */
export const hours = (locale?: string): {value: number; label: string}[] =>
  Array.from({length: 24}, (_, hour) => ({value: hour, label: new Date(2000, 0, 1, hour).toLocaleTimeString(locale, {hour: 'numeric', minute: '2-digit'})}));
export const shownRows = (memory: MemorySettings): (keyof typeof ROWS)[] =>
  memory.enabled ? ['enabled', 'retention', 'nightly', ...memory.nightly ? ['nightlyHour' as const] : [], 'model'] : ['enabled'];

export type IndexStatus = {
  phase: 'idle' | 'preparing' | 'indexing' | 'downloading' | 'ready' | 'error';
  errorKind?: string;
  updatedAt?: string | number;
  indexedChunks?: number;
  processedChunks?: number;
  totalChunks?: number;
  processedFiles?: number;
  totalFiles?: number;
  downloadedBytes?: number;
  totalDownloadBytes?: number;
};
export type IndexAnswer = {status: IndexStatus} | {error: string} | undefined;
export type Progress = {value: number; max: number; label: string};
export type IndexView = {title: string | undefined; description?: string; button?: 'rebuild' | 'ask-again' | 'retry-rebuild'; progress?: Progress};

const isWorking = (phase: IndexStatus['phase'] | undefined) => phase === 'downloading' || phase === 'preparing' || phase === 'indexing';
export const indexPollMs = (answer: IndexAnswer): number => (answer && 'status' in answer && isWorking(answer.status.phase) ? 1_000 : 10_000);

const known = (value: number | undefined, max: number | undefined): {value: number; max: number} | undefined => (value !== undefined && max !== undefined && max > 0 ? {value, max} : undefined);
export const percent = ({value, max}: {value: number; max: number}): number => Math.min(100, Math.max(0, Math.floor((value / max) * 100)));

/** The index row for an answer (section 3's table). `since` words `updatedAt` as a relative time. */
export function indexView(answer: IndexAnswer, since: (updatedAt: string | number) => string): IndexView {
  if (!answer) return {title: undefined};
  if ('error' in answer) return {title: t('Index status unavailable'), description: answer.error, button: 'ask-again'};
  const status = answer.status;
  const withPercent = (title: string, progress: {value: number; max: number} | undefined, label: string): IndexView => ({title: progress ? `${title} (${percent(progress)}%)` : title, ...(progress ? {progress: {...progress, label}} : {})});
  switch (status.phase) {
    case 'idle':
      return {title: t('Setting up memory'), button: 'rebuild'};
    case 'preparing':
    case 'indexing':
      return withPercent(t('Setting up memory'), known(status.processedChunks, status.totalChunks) ?? known(status.processedFiles, status.totalFiles), t('Memory indexing progress'));
    case 'downloading':
      return withPercent(t('Downloading engines'), known(status.downloadedBytes, status.totalDownloadBytes), t('Memory engine download progress'));
    case 'ready': {
      const parts = [status.updatedAt !== undefined ? t('Last updated at {1}', since(status.updatedAt)) : undefined, status.indexedChunks !== undefined ? t('{1} chunks', status.indexedChunks.toLocaleString('en-US')) : undefined].filter(Boolean);
      return {title: t('Running normal'), ...(parts.length ? {description: parts.join(', ')} : {}), button: 'rebuild', progress: {value: 1, max: 1, label: t('Memory indexing progress')}};
    }
    case 'error':
      return {title: t('Needs attention'), description: status.errorKind === 'download' ? t('Check your internet connection and try the download again.') : t('The memory index needs attention.'), button: 'retry-rebuild'};
  }
}
