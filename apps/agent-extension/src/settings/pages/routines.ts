import type {PageDefinition} from '../search.ts';
import {describeRoutine} from './describe-routine.ts';
import {t} from '../../strings/t.ts';

export const ROUTINES: PageDefinition = {
  page: 'routines',
  title: t('Routines'),
  terms: ['schedules', 'automation'],
  sections: [
    {title: t('My routines'), terms: ['schedule', 'triggers', 'webhook', 'file watch', 'Git events', t('Proactive triggers')], fields: [{title: t('Create')}]},
    {title: t('On other Macs'), fields: []},
    {title: t('Heartbeat check-in'), fields: [
      {title: t('Check in'), terms: ['heartbeat', 'periodic check']},
      {title: t('Interval'), terms: [t('Heartbeat interval')]},
      {title: t('Active hours')},
      {title: t('Last run'), terms: [t('Run heartbeat now')]},
      {title: 'HEARTBEAT.md', terms: [t('HEARTBEAT.md checklist')]},
    ]},
  ],
};

export type Routine = {
  id: string;
  name: string;
  type?: 'standalone' | 'child' | 'internal';
  readOnly?: boolean;
  environment: 'device' | 'cloud';
  status: 'active' | 'paused' | 'completed';
  revision?: number | null;
  appliedRevision?: number | null;
  parentSessionId?: string;
  runsOn?: {deviceName?: string};
  nextRunAt?: string | Date | null;
  timezone?: string;
  lastRun?: {at: string | Date; status: string} | null;
  /** assumed field: the schedule as the dialog stores it. */
  rrule?: string;
  metadata?: {githubTrigger?: {eventOnly?: boolean}; lastSkip?: {at: string; reason: 'archived' | 'missing' | 'unavailable' | 'failed'}};
};

/** Mine, and the read-only ones synced from other Macs; internal routines are never listed. */
export function split(routines: readonly Routine[]): {mine: Routine[]; others: Routine[]} {
  const listed = routines.filter(routine => routine.type !== 'internal');
  return {mine: listed.filter(routine => !routine.readOnly), others: listed.filter(routine => routine.readOnly)};
}

export function runTime(at: string | Date, timezone?: string) {
  const options: Intl.DateTimeFormatOptions = {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short'};
  const date = new Date(at);
  if (date.getFullYear() !== new Date().getFullYear()) options.year = 'numeric';
  try {
    return date.toLocaleString(undefined, {...options, timeZone: timezone});
  } catch {
    return date.toLocaleString(undefined, options);
  }
}

export function activity(routine: Routine) {
  if (routine.environment === 'cloud') return [];
  const {lastRun, metadata, nextRunAt, timezone} = routine;
  const skipped = metadata?.lastSkip;
  const lines: string[] = [];
  if (routine.status === 'active' && nextRunAt && !metadata?.githubTrigger?.eventOnly) {
    lines.push(t('Next run on {1} · {2}', routine.runsOn?.deviceName || t('this Mac'), runTime(nextRunAt, timezone)));
  }
  if (skipped && (!lastRun || +new Date(skipped.at) >= +new Date(lastRun.at))) {
    const reason = {archived: t('Skipped · Parent task archived'), missing: t('Skipped · Parent task missing'),
      unavailable: t('Skipped · Target unavailable'), failed: t('Failed to start')}[skipped.reason];
    lines.push([reason, runTime(skipped.at, timezone)].join(' · '));
  } else if (lastRun) {
    const states: Record<string, string> = {idle: t('Finished'), running: t('Running'), suspended: t('Paused'), errored: t('Failed'), aborted: t('Stopped'), interrupted: t('Interrupted')};
    lines.push(t('Last run · {1} · {2}', states[lastRun.status] ?? lastRun.status, runTime(lastRun.at, timezone)));
  } else if (routine.status === 'completed' && lastRun === null) {
    lines.push(t('Schedule ended without a run'));
  }
  return lines;
}

const words = (routine: Routine) => describeRoutine(routine);
const isPendingSync = (routine: Routine) => routine.environment === 'device' && routine.revision != null && (routine.appliedRevision == null || routine.appliedRevision < routine.revision);

/** The parts of a row's description, shown 8 apart. */
export const description = (routine: Routine): string[] => [routine.environment === 'cloud' ? t('Cloud routine unavailable · Preserved') : words(routine), ...(isPendingSync(routine) ? [t('Pending sync')] : [])].filter(Boolean);

export const STATE = {active: t('Active'), paused: t('Paused'), completed: t('Completed')} as const;
export const otherDescription = (routine: Routine): string => [words(routine), t('Runs on {1}', routine.runsOn?.deviceName || t('another Mac')), STATE[routine.status], routine.nextRunAt && routine.status === 'active' && t('Next run · {1}', runTime(routine.nextRunAt, routine.timezone))].filter(Boolean).join(' · ');

export type RowState = {isBusy: boolean};
/** Which of a row's controls are off (section 3's table). */
export function disabled(routine: Routine, {isBusy}: RowState) {
  const isDevice = routine.environment === 'device';
  return {
    toggle: isBusy || !isDevice || routine.status === 'completed',
    runNow: isBusy || !isDevice || routine.status === 'paused',
    history: routine.environment === 'cloud',
    edit: !isDevice,
    remove: isBusy || !isDevice,
  };
}

export const toggled = (routine: Routine): 'active' | 'paused' => (routine.status === 'active' ? 'paused' : 'active');
export const switchLabel = (routine: Routine): string => `${routine.name}: ${STATE[routine.status].toLowerCase()}`;
