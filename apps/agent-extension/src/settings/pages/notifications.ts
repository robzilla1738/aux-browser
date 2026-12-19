// Settings → Notifications: single-sourced rules and definitions for Aux's desktop notifications,
// completion sound, macOS permission status, and browser site notification settings.
import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';

export type TaskNotifications = {needsAttention: boolean; taskCompletions: boolean; routineCompletions: boolean};

export const NOTIFICATION_KINDS = [
  {key: 'needsAttention', label: t('Needs attention'), description: t('Approvals, questions, and confirmations')},
  {key: 'taskCompletions', label: t('Task completions'), description: t('Tasks you start when they finish')},
  {key: 'routineCompletions', label: t('Routine completions'), description: t('Tasks started by routines when they finish')},
] as const;

export const ALL_NOTIFICATIONS: TaskNotifications = {needsAttention: true, taskCompletions: true, routineCompletions: true};

/** Summary label for enabled task notification categories. */
export function notificationSummary(value: TaskNotifications): string {
  const on = NOTIFICATION_KINDS.filter(kind => value[kind.key]);
  return on.length === NOTIFICATION_KINDS.length ? t('Everything') : on.length === 0 ? t('Off') : t('{1} categories', on.length);
}

export const notificationDescription = (value: TaskNotifications): string =>
  NOTIFICATION_KINDS.some(kind => value[kind.key])
    ? t('Aux can notify you when tasks finish while unfocused')
    : t('Task notifications are disabled');

export const SOUND_LIMIT_BYTES = 512 * 1024;
export type CompletionSound = {enabled?: boolean; fileName?: string; custom?: {fileName?: string}};
export const customSoundName = (sound: CompletionSound | undefined): string | undefined => sound?.custom?.fileName ?? sound?.fileName;

export const NOTIFICATIONS: PageDefinition = {
  page: 'notifications',
  title: t('Notifications'),
  sections: [
    {
      title: t('Task notifications'),
      fields: NOTIFICATION_KINDS.map(kind => ({title: kind.label, description: kind.description})),
    },
    {
      title: t('Sound'),
      fields: [{title: t('Completion sound'), description: t('Play a sound when agents finish or need attention')}],
    },
    {
      title: t('Websites'),
      fields: [{title: t('Site notifications'), description: t('Choose which websites can ask to send notifications.')}],
    },
  ],
};
