/** Calendar arithmetic uses UTC only after selecting the civil date in the
 * requested zone. This keeps day boundaries independent of the Mac's clock. */
export function calendarMonth(date: Date, zone?: string, language = new Intl.DateTimeFormat().resolvedOptions().locale) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, calendar: 'gregory', year: 'numeric', month: 'numeric', day: 'numeric',
  }).formatToParts(date);
  const part = (type: string) => Number(parts.find(p => p.type === type)?.value);
  const year = part('year');
  const month = part('month');
  const first = new Date(Date.UTC(year, month - 1, 1));
  const locale = new Intl.Locale(language);
  const week = locale as Intl.Locale & {getWeekInfo?(): {firstDay: number}; weekInfo?: {firstDay: number}};
  const start = (week.getWeekInfo?.() ?? week.weekInfo)?.firstDay ?? 7;
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const weekday = new Intl.DateTimeFormat(language, {timeZone: 'UTC', weekday: 'narrow'});
  return {
    day: part('day'),
    label: date.toLocaleDateString(language, {calendar: 'gregory', timeZone: zone, month: 'long', year: 'numeric'}),
    offset: (first.getUTCDay() + 7 - start) % 7,
    days,
    weekdays: Array.from({length: 7}, (_, i) => weekday.format(Date.UTC(2023, 0, 1 + start + i))),
  };
}
