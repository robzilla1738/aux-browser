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
  /** assumed field: the schedule as the dialog stores it. */
  rrule?: string;
  metadata?: {githubTrigger?: {eventOnly?: boolean}};
};

/** Mine, and the read-only ones synced from other Macs; internal routines are never listed. */
export function split(routines: readonly Routine[]): {mine: Routine[]; others: Routine[]} {
  const listed = routines.filter(routine => routine.type !== 'internal');
  return {mine: listed.filter(routine => !routine.readOnly), others: listed.filter(routine => routine.readOnly)};
}

const words = (routine: Routine) => describeRoutine(routine);
const isPendingSync = (routine: Routine) => routine.environment === 'device' && routine.revision != null && (routine.appliedRevision == null || routine.appliedRevision < routine.revision);

/** The parts of a row's description, shown 8 apart. */
export const description = (routine: Routine): string[] => [routine.environment === 'cloud' ? t('Cloud routine unavailable · Preserved') : words(routine), ...(isPendingSync(routine) ? [t('Pending sync')] : [])].filter(Boolean);

export const STATE = {active: t('Active'), paused: t('Paused'), completed: t('Completed')} as const;
export const otherDescription = (routine: Routine): string => [words(routine), t('Runs on {1}', routine.runsOn?.deviceName || t('another Mac')), STATE[routine.status]].filter(Boolean).join(' · ');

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
