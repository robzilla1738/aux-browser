import {t} from '../../strings/t.ts';

const startOfDay = (time: number) => new Date(time).setHours(0, 0, 0, 0);
const DAY_MS = 24 * 60 * 60 * 1000;

/** The separator above a turn that began on another day than the one before it: "Today", "Yesterday", a weekday within the week, else a date; with the time (7.1). */
export function daySeparator(time: number | undefined, before: number | undefined, now: number, locale?: string): string | undefined {
  if (time === undefined || (before !== undefined && startOfDay(before) === startOfDay(time))) return undefined;
  const days = Math.round((startOfDay(now) - startOfDay(time)) / DAY_MS);
  const clock = new Date(time).toLocaleTimeString(locale, {hour: 'numeric', minute: '2-digit'});
  const day = days === 0 ? t('Today') : days === 1 ? t('Yesterday') : days < 7 ? new Date(time).toLocaleDateString(locale, {weekday: 'long'}) : new Date(time).toLocaleDateString(locale, {month: 'short', day: 'numeric', ...(new Date(time).getFullYear() === new Date(now).getFullYear() ? {} : {year: 'numeric'})});
  return `${day} ${clock}`;
}
