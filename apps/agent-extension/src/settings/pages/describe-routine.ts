import {t} from '../../strings/t.ts';

export type Described = {
  rrule?: string | null;
  metadata?: {githubTrigger?: {eventOnly?: boolean}};
  triggerKind?: string;
  scheduleKind?: string;
  scheduledAt?: string | null;
  eventFilter?: {source?: string; from?: string; externalConversationId?: string} | null;
};

const DAY_DATES: Record<string, number> = {MO: 16, TU: 17, WE: 18, TH: 19, FR: 20, SA: 21, SU: 22};
const dayName = (code: string) => new Date(2026, 10, DAY_DATES[code]!).toLocaleDateString(undefined, {weekday: 'long'});
const SOURCES: Record<string, string> = {'web-push-notification': t('web push'), webhook: t('webhook'), 'agent-to-agent': t('agent message'), email: t('email')};
const list = (items: readonly string[]) => new Intl.ListFormat(undefined, {type: 'conjunction'}).format(items);

/** "9AM", "9:30PM": no space, no minutes on the hour. */
export const clockOf = (hour: number, minute: number): string => `${hour % 12 || 12}${minute ? `:${String(minute).padStart(2, '0')}` : ''}${hour < 12 ? 'AM' : 'PM'}`;
const numbers = (value: string | undefined) => (value ? value.split(',').map(Number).filter(Number.isFinite) : []);

/** Every hour and minute the rule names, joined; past four, the first three and "<n> more". */
function timesOf(parts: Map<string, string>): string {
  const hours = numbers(parts.get('BYHOUR'));
  const minutes = numbers(parts.get('BYMINUTE'));
  const times = hours.flatMap(hour => (minutes.length ? minutes : [0]).map(minute => clockOf(hour, minute)));
  if (!times.length) return '';
  return times.length > 4 ? list([...times.slice(0, 3), t('{1} more', times.length - 3)]) : list(times);
}

/** A one-off run as one sentence: "Today 9AM", "Tomorrow 9AM", "Nov 20 9AM". */
function onceAt(date: Date, now: Date): string {
  const day = (when: Date) => new Date(when).setHours(0, 0, 0, 0);
  const days = Math.round((day(date) - day(now)) / 86_400_000);
  const time = clockOf(date.getHours(), date.getMinutes());
  if (days === 0) return t('Today {1}', time);
  if (days === 1) return t('Tomorrow {1}', time);
  const options: Intl.DateTimeFormatOptions = date.getFullYear() !== now.getFullYear()
    ? {month: 'short', day: 'numeric', year: 'numeric'}
    : {month: 'short', day: 'numeric'};
  return t('{1} {2}', date.toLocaleDateString(undefined, options), time);
}

export function describeRoutine(routine: Described, now = new Date()): string {
  if (routine.metadata?.githubTrigger?.eventOnly) return t('On GitHub events');
  if (routine.triggerKind === 'event') {
    const filter = routine.eventFilter ?? {};
    const source = filter.source ? (SOURCES[filter.source] ?? filter.source) : t('event');
    const from = filter.from?.replace(/^https?:\/\//, '');
    const where = filter.externalConversationId;
    // One whole sentence per case, so a language can order its own parts.
    if (from && where) return t('When {1} from {2} in {3} arrives', source, from, where);
    if (from) return t('When {1} from {2} arrives', source, from);
    if (where) return t('When {1} in {2} arrives', source, where);
    return t('When {1} arrives', source);
  }
  const lines = (routine.rrule ?? '').split('\n');
  const rule = (lines.find(line => line.startsWith('RRULE:')) ?? lines.find(line => /FREQ=/.test(line)) ?? '').replace(/^RRULE:/, '');
  const parts = new Map(rule.split(';').filter(Boolean).map(part => part.split('=') as [string, string]));
  const start = /DTSTART[^:]*:(\d{8}T\d{6}Z?)/.exec(routine.rrule ?? '')?.[1];
  if (routine.scheduleKind === 'once' || (start && parts.get('COUNT') === '1')) {
    const at = routine.scheduledAt ? new Date(routine.scheduledAt) : start ? new Date(start.replace(/(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/, '$1-$2-$3T$4:$5:$6')) : undefined;
    return at && !Number.isNaN(at.getTime()) ? onceAt(at, now) : t('Once');
  }
  if (!rule) return t('Custom schedule');
  const interval = Math.max(1, Number(parts.get('INTERVAL') ?? 1) || 1);
  const times = timesOf(parts);
  switch (parts.get('FREQ')) {
    case 'MINUTELY':
      return interval === 1 ? t('Every minute') : t('Every {1} minutes', interval);
    case 'HOURLY':
      return interval === 1 ? t('Every hour') : t('Every {1} hours', interval);
    case 'DAILY': {
      const hours = numbers(parts.get('BYHOUR'));
      const minutes = numbers(parts.get('BYMINUTE')).sort((a, b) => a - b);
      const isRun = hours.length > 1 && hours.every((hour, index) => index === 0 || hour === hours[index - 1]! + 1);
      const step = minutes.length > 1 ? minutes[1]! - minutes[0]! : 60;
      const isEven = minutes.length <= 1 || (60 % step === 0 && minutes.every((minute, index) => minute === minutes[0]! + index * step) && minutes.length === 60 / step);
      if (interval === 1 && isRun && isEven && hours.length * Math.max(1, minutes.length) >= 4) {
        if (hours.length === 24) return step === 60 ? t('Every hour') : t('Every {1} minutes', step);
        const from = clockOf(hours[0]!, minutes[0] ?? 0);
        const to = clockOf(hours.at(-1)!, minutes.at(-1) ?? 0);
        return step === 60 ? t('Every hour, {1}–{2}', from, to) : t('Every {1} minutes, {2}–{3}', step, from, to);
      }
      if (interval === 1) return times ? t('Every day {1}', times) : t('Every day');
      return times ? t('Every {1} days {2}', interval, times) : t('Every {1} days', interval);
    }
    case 'WEEKLY': {
      const days = list((parts.get('BYDAY') ?? '').split(',').filter(day => day in DAY_DATES).map(dayName));
      if (interval === 1 && !days) return times ? t('Every week {1}', times) : t('Every week');
      if (interval === 1) return times ? t('Every {1} {2}', days, times) : t('Every {1}', days);
      return times ? t('Every {1} weeks on {2} {3}', interval, days, times) : t('Every {1} weeks on {2}', interval, days);
    }
    case 'MONTHLY': {
      const days = list(numbers(parts.get('BYMONTHDAY')).map(day => t('day {1}', day)));
      if (!days) return interval === 1 ? (times ? t('Every month {1}', times) : t('Every month')) : times ? t('Every {1} months {2}', interval, times) : t('Every {1} months', interval);
      if (interval === 1) return times ? t('Every month on {1} {2}', days, times) : t('Every month on {1}', days);
      return times ? t('Every {1} months on {2} {3}', interval, days, times) : t('Every {1} months on {2}', interval, days);
    }
    default:
      return t('Custom schedule');
  }
}
