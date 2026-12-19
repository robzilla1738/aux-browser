import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';

export const STATISTICS: PageDefinition = {page: 'statistics', title: t('Statistics'), sections: [{title: t('Overview'), fields: []}, {title: t('Activity heatmap'), fields: []}]};

const WEEKS = 13;
const DAY_MS = 86_400_000;
export const LEGEND_OPACITIES = [0.1, 0.475, 0.65, 0.825, 1] as const;

export type Day = {date: string; count: number; opacity: number};
export type Statistics = {
  total: number;
  lastActive: string;
  average: string;
  /** Thirteen week columns from Sunday down; days after today are absent, so the last may be short. */
  weeks: Day[][];
  months: {week: number; label: string}[];
};

/** The browser's local day, as YYYY-MM-DD. */
export const dayOf = (time: Date): string => `${time.getFullYear()}-${String(time.getMonth() + 1).padStart(2, '0')}-${String(time.getDate()).padStart(2, '0')}`;

/** No chats that day (or on any day): 0.1; otherwise from 0.3 up to 1 for the busiest day. */
export const strength = (count: number, busiest: number): number => (count === 0 || busiest === 0 ? 0.1 : 0.3 + 0.7 * (count / busiest));

export function statistics(createdAt: readonly (string | number)[], now: Date): Statistics {
  const times = createdAt.map(each => new Date(each)).filter(time => !Number.isNaN(time.getTime()));
  const counts = new Map<string, number>();
  for (const time of times) counts.set(dayOf(time), (counts.get(dayOf(time)) ?? 0) + 1);
  // From the Sunday of the week twelve weeks before this one, to today.
  const first = new Date(now.getFullYear(), now.getMonth(), now.getDate() - now.getDay() - (WEEKS - 1) * 7);
  const dates: Date[][] = Array.from({length: WEEKS}, (_, week) => Array.from({length: 7}, (_, day) => new Date(first.getFullYear(), first.getMonth(), first.getDate() + week * 7 + day)).filter(date => date.getTime() <= now.getTime()));
  const inRange = dates.flat().map(date => counts.get(dayOf(date)) ?? 0);
  const busiest = Math.max(0, ...inRange);
  const newest = times.reduce<Date | undefined>((latest, time) => (!latest || time > latest ? time : latest), undefined);
  return {
    total: times.length,
    lastActive: newest ? dayOf(newest) : t('Never'),
    average: (inRange.reduce((sum, count) => sum + count, 0) / WEEKS).toFixed(1),
    weeks: dates.map(week => week.map(date => ({date: dayOf(date), count: counts.get(dayOf(date)) ?? 0, opacity: strength(counts.get(dayOf(date)) ?? 0, busiest)}))),
    months: dates.flatMap((week, index) => week.filter(date => date.getDate() === 1).map(date => ({week: index, label: date.toLocaleDateString('en-US', {month: 'short'})}))),
  };
}

export const WEEK_MS = 7 * DAY_MS;
