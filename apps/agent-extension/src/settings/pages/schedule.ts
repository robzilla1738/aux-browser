import {t} from '../../strings/t.ts';

export const DAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const;
export type DayCode = (typeof DAYS)[number];
const DAY_NAMES: Record<DayCode, string> = {MO: 'Monday', TU: 'Tuesday', WE: 'Wednesday', TH: 'Thursday', FR: 'Friday', SA: 'Saturday', SU: 'Sunday'};
const WEEKDAYS: readonly DayCode[] = ['MO', 'TU', 'WE', 'TH', 'FR'];

export type Time = {hour: number; minute: number};
export type Schedule =
  | {repeat: 'interval'; minutes: number}
  | {repeat: 'daily'; time: Time}
  | {repeat: 'weekdays'; time: Time}
  | {repeat: 'weekly'; days: DayCode[]; time: Time}
  | {repeat: 'custom'; every: 'day' | 'week'; interval: number; days?: DayCode[]; time: Time}
  | {repeat: 'once'; at: Date}
  /** A rule the fields cannot express: kept and saved exactly as typed. */
  | {repeat: 'raw'; rule: string};

export const NEW_SCHEDULE: Schedule = {repeat: 'daily', time: {hour: 9, minute: 0}};
export const FIRST_INTERVAL_MINUTES = 30;

const inWeekOrder = (days: readonly DayCode[]) => DAYS.filter(day => days.includes(day));
const at = ({hour, minute}: Time) => `BYHOUR=${hour};BYMINUTE=${minute}`;
const utcStamp = (moment: Date) => moment.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

/** From the fields to the rule. */
export function ruleOf(schedule: Schedule): string {
  switch (schedule.repeat) {
    case 'interval':
      return `FREQ=MINUTELY;INTERVAL=${schedule.minutes}`;
    case 'daily':
      return `FREQ=DAILY;${at(schedule.time)}`;
    case 'weekdays':
      return `FREQ=WEEKLY;BYDAY=${WEEKDAYS.join(',')};${at(schedule.time)}`;
    case 'weekly':
      return `FREQ=WEEKLY;BYDAY=${inWeekOrder(schedule.days).join(',')};${at(schedule.time)}`;
    case 'custom': {
      const rule = schedule.every === 'day' ? `FREQ=DAILY;${at(schedule.time)}` : `FREQ=WEEKLY;BYDAY=${inWeekOrder(schedule.days ?? []).join(',')};${at(schedule.time)}`;
      return `${rule};INTERVAL=${schedule.interval}`;
    }
    case 'once':
      return `DTSTART:${utcStamp(schedule.at)}\nRRULE:FREQ=DAILY;COUNT=1`;
    case 'raw':
      return schedule.rule;
  }
}

const stampDate = (stamp: string): Date | undefined => {
  const [, year, month, day, hour, minute, second] = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(stamp) ?? [];
  return year ? new Date(Date.UTC(+year, +month! - 1, +day!, +hour!, +minute!, +second!)) : undefined;
};

export const startLineOf = (rule: string): string | undefined => rule.split(/\r?\n/).map(line => line.trim()).find(line => /^DTSTART[:;]/i.test(line));

/** From a rule to the fields; anything the fields cannot express stays the raw rule. */
export function scheduleOf(rule: string): Schedule {
  const raw: Schedule = {repeat: 'raw', rule};
  const lines = rule.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const start = startLineOf(rule);
  const fieldRule = start ? lines[1] : lines[0];
  if (lines.length !== (start ? 2 : 1) || (start && (lines[0] !== start || !/^RRULE:/i.test(fieldRule ?? '')))) return raw;
  const body = fieldRule?.replace(/^RRULE:/i, '').toUpperCase() ?? '';
  const parts = new Map(body.split(';').filter(Boolean).map(part => part.split('=') as [string, string]));
  const only = (...names: string[]) => [...parts.keys()].every(name => names.includes(name));
  const number = (name: string) => (/^\d+$/.test(parts.get(name) ?? '') ? Number(parts.get(name)) : undefined);
  const frequency = parts.get('FREQ');
  const interval = parts.has('INTERVAL') ? number('INTERVAL') : 1;
  if (!interval || !Number.isSafeInteger(interval)) return raw;
  if (start && parts.get('COUNT') === '1' && only('FREQ', 'COUNT')) {
    const moment = /^DTSTART:/i.test(start) ? stampDate(start.slice(8)) : undefined;
    return moment ? {repeat: 'once', at: moment} : raw;
  }
  if ((frequency === 'MINUTELY' || frequency === 'HOURLY') && only('FREQ', 'INTERVAL')) return {repeat: 'interval', minutes: interval * (frequency === 'HOURLY' ? 60 : 1)};
  const [hour, minute] = [number('BYHOUR'), number('BYMINUTE')];
  if (hour === undefined || minute === undefined || hour > 23 || minute > 59) return raw;
  const time = {hour, minute};
  const days = (parts.get('BYDAY') ?? '').split(',').filter(Boolean);
  if (!days.every((day): day is DayCode => (DAYS as readonly string[]).includes(day))) return raw;
  if (frequency === 'DAILY' && only('FREQ', 'INTERVAL', 'BYHOUR', 'BYMINUTE')) return interval === 1 ? {repeat: 'daily', time} : {repeat: 'custom', every: 'day', interval, time};
  if (frequency === 'WEEKLY' && days.length && only('FREQ', 'INTERVAL', 'BYDAY', 'BYHOUR', 'BYMINUTE')) {
    if (interval !== 1) return {repeat: 'custom', every: 'week', interval, days, time};
    return days.length === 5 && WEEKDAYS.every(day => days.includes(day)) ? {repeat: 'weekdays', time} : {repeat: 'weekly', days: inWeekOrder(days), time};
  }
  return raw;
}

/** "Weekdays", "Every day", or the names as a list. */
export function daysInWords(days: readonly DayCode[]): string {
  const chosen = inWeekOrder(days);
  if (chosen.length === 7) return t('Every day');
  if (chosen.length === 5 && WEEKDAYS.every(day => chosen.includes(day))) return t('Weekdays');
  return new Intl.ListFormat('en', {type: 'conjunction'}).format(chosen.map(day => DAY_NAMES[day]));
}

/** "9:00 AM". */
export const timeLabel = ({hour, minute}: Time): string => `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;

/** Every quarter hour, for the time picker's list. */
export const QUARTER_HOURS: Time[] = Array.from({length: 96}, (_, quarter) => ({hour: Math.floor(quarter / 4), minute: (quarter % 4) * 15}));

/**
 * A typed time: `9`, `930`, `9:30`, `9pm`, `9:30 p.m.`, `21:30`. Nothing for what cannot be read. An hour
 * from 1 to 12 with no AM or PM and no leading zero means the next such time after the one showing.
 */
export function typedTime(typed: string, showing: Time): Time | undefined {
  const [, digits, colonMinutes, meridiem] = /^(\d{1,4})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?$/i.exec(typed.trim()) ?? [];
  if (!digits || (colonMinutes !== undefined && digits.length > 2)) return undefined;
  const hourText = colonMinutes !== undefined || digits.length <= 2 ? digits : digits.slice(0, -2);
  const [hour, minute] = [Number(hourText), Number(colonMinutes ?? (digits.length > 2 && colonMinutes === undefined ? digits.slice(-2) : 0))];
  if (minute > 59 || hour > 23) return undefined;
  if (meridiem) return hour >= 1 && hour <= 12 ? {hour: (hour % 12) + (meridiem.toLowerCase().startsWith('p') ? 12 : 0), minute} : undefined;
  if (hour < 1 || hour > 12 || hourText.startsWith('0')) return {hour, minute};
  const [morning, evening] = [{hour: hour % 12, minute}, {hour: (hour % 12) + 12, minute}];
  const minutes = (time: Time) => time.hour * 60 + time.minute;
  return minutes(morning) > minutes(showing) || minutes(evening) <= minutes(showing) ? morning : evening;
}

/** assumed wording: the spec gives the days' words and the time's form, and leaves the sentence to "the shared schedule describer". */
export function scheduleInWords(schedule: Schedule, locale?: string): string {
  switch (schedule.repeat) {
    case 'interval':
      return schedule.minutes === 1 ? t('Every minute') : t('Every {1} minutes', schedule.minutes);
    case 'daily':
      return t('Daily at {1}', timeLabel(schedule.time));
    case 'weekdays':
      return t('Weekdays at {1}', timeLabel(schedule.time));
    case 'weekly':
      return `${daysInWords(schedule.days)} at ${timeLabel(schedule.time)}`;
    case 'custom':
      return schedule.every === 'day' ? t('Every {1} days at {2}', schedule.interval, timeLabel(schedule.time)) : t('Every {1} weeks on {2} at {3}', schedule.interval, daysInWords(schedule.days ?? []), timeLabel(schedule.time));
    case 'once':
      return t('Once on {1}', schedule.at.toLocaleString(locale, {dateStyle: 'medium', timeStyle: 'short'}));
    case 'raw':
      return schedule.rule;
  }
}
