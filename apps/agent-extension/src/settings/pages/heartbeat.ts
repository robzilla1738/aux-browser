// Settings › Routines › Heartbeat check-in (`routines.getHeartbeat`, `setHeartbeat`, `runHeartbeatNow`). The target is
// the Space's own heartbeat or a Project's; an empty projectId is never sent.
import dayjs from 'dayjs';
import {channelDeliveryInput, channelDraftOf, whyChannelNotValid, type ChannelDelivery, type ChannelDraft} from './routine-triggers.ts';
import {t} from '../../strings/t.ts';

export type Status = 'ok' | 'alert' | 'error';
export type Heartbeat = {
  filePath: string | null;
  exists: boolean;
  content: string;
  enabled: boolean;
  intervalMs: number;
  activeHours: {start: string; end: string} | null;
  channelDelivery: ChannelDelivery | null;
  lastRunAt: number | null;
  lastStatus: Status | null;
  lastSummary: string | null;
};
export type RunReply = {ran: boolean; status: Status | 'skipped'; summary: string; sessionId?: string | null; ranAt: number};
export type Interval = 'custom' | `${number}`;
export type Draft = {enabled: boolean; interval: Interval; customMinutes: string; hasActiveHours: boolean; start: string; end: string; channel: ChannelDraft};

const MINUTE = 60_000;
export const MINUTES = {min: 1, max: 10_080};
export const INTERVALS: readonly {value: Interval; label: string}[] = [
  {value: `${15 * MINUTE}`, label: t('Every 15 minutes')},
  {value: `${30 * MINUTE}`, label: t('Every 30 minutes')},
  {value: `${60 * MINUTE}`, label: t('Every hour')},
  {value: `${240 * MINUTE}`, label: t('Every 4 hours')},
  {value: `${1440 * MINUTE}`, label: t('Daily')},
  {value: 'custom', label: t('Custom')},
];
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const isTime = (text: string): boolean => TIME.test(text);

/** The daemon's reply, or null for one from before heartbeats. */
export const heartbeatOf = (value: unknown): Heartbeat | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && typeof (value as Heartbeat).enabled === 'boolean' && typeof (value as Heartbeat).intervalMs === 'number' ? (value as Heartbeat) : null;

/** The target's part of every input: the Space's heartbeat sends only the account. */
export const scopeOf = (accountId: unknown, projectId: string | undefined) => ({accountId, ...(projectId ? {projectId} : {})});

export const draftOf = (heartbeat: Heartbeat): Draft => {
  const preset = INTERVALS.find(each => each.value === String(heartbeat.intervalMs));
  return {
    enabled: heartbeat.enabled,
    interval: preset ? preset.value : 'custom',
    customMinutes: String(Math.round(heartbeat.intervalMs / MINUTE)),
    hasActiveHours: heartbeat.activeHours !== null,
    start: heartbeat.activeHours?.start ?? '09:00',
    end: heartbeat.activeHours?.end ?? '17:00',
    channel: channelDraftOf(heartbeat.channelDelivery),
  };
};

/** Milliseconds for the chosen interval, NaN for custom minutes outside 1 to 10080. */
export const intervalMsOf = (draft: Draft): number => {
  if (draft.interval !== 'custom') return Number(draft.interval);
  const minutes = Number(draft.customMinutes.trim());
  return draft.customMinutes.trim() && Number.isInteger(minutes) && minutes >= MINUTES.min && minutes <= MINUTES.max ? minutes * MINUTE : NaN;
};

export function whyNotValid(draft: Draft): string | undefined {
  if (Number.isNaN(intervalMsOf(draft))) return t('Enter whole minutes from {1} to {2}.', MINUTES.min, MINUTES.max);
  if (draft.hasActiveHours && (!isTime(draft.start) || !isTime(draft.end))) return t('Active hours use 24-hour HH:MM.');
  return whyChannelNotValid(draft.channel);
}

export const settingsInput = (accountId: unknown, projectId: string | undefined, draft: Draft) => ({
  ...scopeOf(accountId, projectId),
  enabled: draft.enabled,
  intervalMs: intervalMsOf(draft),
  activeHours: draft.hasActiveHours ? {start: draft.start, end: draft.end} : null,
  channelDelivery: channelDeliveryInput(draft.channel),
});

export const isDirty = (draft: Draft, saved: Heartbeat): boolean => JSON.stringify(draft) !== JSON.stringify(draftOf(saved));

const STATUS_WORDS: Record<Status | 'skipped', string> = {ok: t('OK'), alert: t('Alert'), error: t('Error'), skipped: t('Skipped')};
export const statusWord = (status: Status | 'skipped'): string => STATUS_WORDS[status];

/** "Dec 14, 9:30 AM · OK · summary", or that it has not run. */
export function lastRunLine(heartbeat: Pick<Heartbeat, 'lastRunAt' | 'lastStatus' | 'lastSummary'>): string {
  if (heartbeat.lastRunAt === null) return t('Not run yet');
  return [dayjs(heartbeat.lastRunAt).format('MMM D, h:mm A'), heartbeat.lastStatus ? statusWord(heartbeat.lastStatus) : '', heartbeat.lastSummary?.trim() ?? ''].filter(Boolean).join(' · ');
}
