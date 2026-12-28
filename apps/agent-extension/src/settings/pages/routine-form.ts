import type {Routine} from './routines.ts';
import {NEW_SCHEDULE, ruleOf, scheduleOf, startLineOf, type Schedule} from './schedule.ts';
import {t} from '../../strings/t.ts';

export type Model = {provider: string; modelId: string; thinkingLevel: string; fastMode: boolean};
export type Form = {name: string; prompt: string; schedule: Schedule; model: Model | undefined; permissionMode: string; notificationsEnabled: boolean; type: 'standalone' | 'child'; parentSessionId: string | undefined};
export type Saved = Routine & {prompt?: string; deviceId?: string; projectId?: string | null; sessionConfig?: {model?: Model; permissionMode?: string; notificationsEnabled?: boolean}};

export const READ_ONLY = t('Only routines on this computer can be changed. Cloud routines are preserved and unavailable.');

/** This computer is initialized for routines when the account has a routine device id; an existing routine must be this device's. */
export const isEditable = (deviceId: unknown, routine: Saved | undefined): boolean => typeof deviceId === 'string' && deviceId !== '' && (routine === undefined || (routine.environment === 'device' && routine.deviceId === deviceId));

export function titleOf(routine: Saved | undefined, isCreating: boolean): string {
  if (isCreating) return t('Create routine');
  return routine?.environment === 'cloud' ? t('Cloud routine unavailable') : t('Edit routine');
}
export const descriptionOf = (routine: Saved | undefined, canEdit: boolean): string =>
  canEdit ? t('Set the routine name, schedule, and prompt.') : routine?.environment === 'cloud' ? t('Cloud routine preserved. Cloud execution and changes are unavailable.') : t('This routine belongs to another device or this computer is not initialized.');

/** A new routine: daily at nine, the account's default model and access, notifications on, standalone. */
export const newForm = (defaults: {model: Model | undefined; permissionMode: string | undefined}): Form => ({name: '', prompt: '', schedule: NEW_SCHEDULE, model: defaults.model, permissionMode: defaults.permissionMode ?? 'guard', notificationsEnabled: true, type: 'standalone', parentSessionId: undefined});
export const formOf = (routine: Saved, defaults: {model: Model | undefined; permissionMode: string | undefined}): Form => ({
  name: routine.name,
  prompt: routine.prompt ?? '',
  schedule: routine.rrule ? scheduleOf(routine.rrule) : NEW_SCHEDULE,
  model: routine.sessionConfig?.model ?? defaults.model,
  permissionMode: routine.sessionConfig?.permissionMode ?? defaults.permissionMode ?? 'guard',
  notificationsEnabled: routine.sessionConfig?.notificationsEnabled ?? true,
  type: routine.type === 'child' ? 'child' : 'standalone',
  parentSessionId: routine.parentSessionId,
});

export const ruleOrUndefined = (schedule: Schedule): string | undefined => {
  if (schedule.repeat === 'interval' && !(Number.isInteger(schedule.minutes) && schedule.minutes > 0)) return undefined;
  if (schedule.repeat === 'custom' && !(Number.isInteger(schedule.interval) && schedule.interval > 0)) return undefined;
  if (schedule.repeat === 'once' && !Number.isFinite(schedule.at.getTime())) return undefined;
  if (schedule.repeat === 'raw' && !schedule.rule.trim()) return undefined;
  return ruleOf(schedule);
};
/** What the form still needs before it saves, first missing first: title and prompt after trimming, a schedule that makes
 * a rule, a model, and for a routine in a task its task. */
export function whyNotValid(form: Form): string | undefined {
  if (!form.name.trim()) return t('Add a name to continue.');
  if (!form.prompt.trim()) return t('Add a prompt to continue.');
  if (ruleOrUndefined(form.schedule) === undefined) return t('Finish the schedule to continue.');
  if (form.model === undefined) return t('Choose a model to continue.');
  if (form.type === 'child' && !form.parentSessionId) return t('Choose a task to continue.');
  return undefined;
}
export const isValid = (form: Form): boolean => whyNotValid(form) === undefined;
export const hasChanges = (form: Form, start: Form): boolean => JSON.stringify({...form, schedule: ruleOrUndefined(form.schedule)}) !== JSON.stringify({...start, schedule: ruleOrUndefined(start.schedule)});

/** A create sends everything, with the tab's binding. */
export const createInput = (accountId: number, form: Form, projectId: string | null, browserBinding: object | undefined) => ({
  accountId,
  name: form.name.trim(),
  prompt: form.prompt.trim(),
  rrule: ruleOf(form.schedule),
  projectId,
  type: form.type,
  ...(form.type === 'child' ? {parentSessionId: form.parentSessionId} : {}),
  environment: 'device' as const,
  ...(browserBinding ? {browserBinding} : {}),
  sessionConfig: {model: form.model, permissionMode: form.permissionMode, notificationsEnabled: form.notificationsEnabled},
});
/** A one-time instant is stored in UTC. Repeating times are wall times.
 * Preserve the selected start date without making the repeat hour UTC. */
export function editedRule(routine: Saved, schedule: Schedule, start: Schedule) {
  const rule = ruleOf(schedule);
  if (schedule.repeat === 'once' || schedule.repeat === 'raw') return rule;
  if (start.repeat === 'once') {
    // The scheduler interprets a floating DTSTART in the account's zone,
    // which can already be a day ahead of the Mac showing the editor.
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: routine.timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit',
    }).formatToParts(start.at);
    const part = (name: string) => parts.find(item => item.type === name)!.value;
    const day = part('year').padStart(4, '0') + part('month') + part('day');
    const two = (value: number) => String(value).padStart(2, '0');
    const time = 'time' in schedule ? two(schedule.time.hour) + two(schedule.time.minute) : part('hour') + part('minute');
    return `DTSTART:${day}T${time}00\nRRULE:${rule}`;
  }
  const originalStart = routine.rrule && startLineOf(routine.rrule);
  return originalStart ? `${originalStart}\nRRULE:${rule}` : rule;
}

export const hasPassed = (schedule: Schedule, now = Date.now()) => schedule.repeat === 'once' && schedule.at.getTime() <= now;
export function nextDay(at: Date, now = new Date()) {
  const next = new Date(now);
  next.setDate(next.getDate() + 1);
  next.setHours(at.getHours(), at.getMinutes(), 0, 0);
  return next;
}

/** An edit sends the name and prompt, the rule only if the schedule changed, and only the session fields that changed. */
export function updateInput(accountId: number, routine: Saved, form: Form, start: Form) {
  const rule = ruleOf(form.schedule);
  const rrule = editedRule(routine, form.schedule, start.schedule);
  const sessionConfig = {
    ...(JSON.stringify(form.model) === JSON.stringify(start.model) ? {} : {model: form.model}),
    ...(form.permissionMode === start.permissionMode ? {} : {permissionMode: form.permissionMode}),
    ...(form.notificationsEnabled === start.notificationsEnabled ? {} : {notificationsEnabled: form.notificationsEnabled}),
  };
  return {accountId, routineId: routine.id, revision: routine.revision, name: form.name.trim(), prompt: form.prompt.trim(), ...(rule === ruleOf(start.schedule) ? {} : {rrule}), ...(Object.keys(sessionConfig).length ? {sessionConfig} : {})};
}

/** What the Repeat select shows for a schedule: a raw rule sits under Custom. */
export const repeatOf = (schedule: Schedule): 'once' | 'interval' | 'daily' | 'weekdays' | 'weekly' | 'custom' => (schedule.repeat === 'raw' ? 'custom' : schedule.repeat);
