import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime.js';
import type {Routine} from '../settings/pages/routines.ts';
import {deviceName, type Device} from '../settings/pages/account.ts';
import {t} from '../strings/t.ts';

dayjs.extend(relativeTime);

/** `routines.summary`: the routine, when it last ran, and whether it runs on this Mac. */
export type RoutineSummary = Routine & {deviceId?: string | null; nextRunAt?: string | null; lastRunAt?: string | null; isCurrentDevice?: boolean};

/** The summary the card shows: none for a missing or deleted routine. */
export const shownSummary = (found: unknown): RoutineSummary | undefined => (found && (found as {status: string}).status !== 'deleted' ? (found as RoutineSummary) : undefined);

/** Whether naming its device needs `accounts.auth.devices`: a device routine on another Mac. */
export const needsDevices = (summary: RoutineSummary): boolean => summary.environment === 'device' && !summary.isCurrentDevice;

/** Runs on: Cloud, This computer, or the other device by name. */
export function runsOn(summary: RoutineSummary, devices: readonly Device[] | undefined): string {
  if (summary.environment === 'cloud') return t('Cloud');
  if (summary.isCurrentDevice) return t('This computer');
  const device = devices?.find(each => each.id === summary.deviceId);
  return device ? deviceName(device) : summary.runsOn?.deviceName || t('Another computer');
}

/** A run's time in words ("2 hours ago", "in 3 hours"), and in full for its tooltip. */
export const when = (at: string, now: number) => ({words: dayjs(at).from(dayjs(now)), full: dayjs(at).format('MMM D, YYYY, h:mm:ss A')});

export const DEVICES_KEPT_MS = 5 * 60_000;
