// Pure wall-clock / IANA timezone math and one-time routine schedule helpers (zero CJS dependencies).
// Shared by `services/schedule.ts` (RRULE recurrence) and `tools/followup-routine.ts`.

const DAY = 86_400_000;
const ISO_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?)?$/i;

export type Wall = {year: number; month: number; day: number; hour: number; minute: number; second: number};

export const wallFormat = (zone: string) =>
  new Intl.DateTimeFormat('en-US', {timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'});

export function isZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', {timeZone: zone});
    return true;
  } catch {
    return false;
  }
}

/** The wall-clock time of an instant in a zone. */
export function wallOf(instant: number, format: Intl.DateTimeFormat): Wall {
  const parts = Object.fromEntries(format.formatToParts(instant).filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
  return {year: parts.year!, month: parts.month!, day: parts.day!, hour: parts.hour!, minute: parts.minute!, second: parts.second!};
}

export const wallAsUtc = (wall: Wall): number => Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);

export const offsetAt = (instant: number, format: Intl.DateTimeFormat): number =>
  wallAsUtc(wallOf(instant, format)) - Math.floor(instant / 1000) * 1000;

/** Earlier instant in an overlap, and the later offset-adjusted instant for a missing wall time. */
export function instantOf(wall: number, format: Intl.DateTimeFormat): number {
  const before = wall - offsetAt(wall - DAY * 2, format);
  const after = wall - offsetAt(wall + DAY * 2, format);
  if (before === after || wallAsUtc(wallOf(before, format)) === wall) return before;
  if (wallAsUtc(wallOf(after, format)) === wall) return after;
  return Math.max(before, after);
}

/** All valid instants for a wall-clock time: two during a fall-back DST overlap, otherwise one. */
export function instantsOf(wall: number, format: Intl.DateTimeFormat): number[] {
  const before = wall - offsetAt(wall - DAY * 2, format);
  const after = wall - offsetAt(wall + DAY * 2, format);
  const matchesBefore = wallAsUtc(wallOf(before, format)) === wall;
  const matchesAfter = before !== after && wallAsUtc(wallOf(after, format)) === wall;
  if (matchesBefore && matchesAfter) return [before, after];
  if (matchesBefore) return [before];
  if (matchesAfter) return [after];
  return [Math.max(before, after)];
}

function isValidWallDate(wall: Wall): boolean {
  if (wall.month < 1 || wall.month > 12 || wall.day < 1 || wall.day > 31 || wall.hour > 23 || wall.minute > 59 || wall.second > 59) return false;
  const check = new Date(Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second));
  return check.getUTCFullYear() === wall.year && check.getUTCMonth() === wall.month - 1 && check.getUTCDate() === wall.day;
}

/** Resolves an ISO-8601 date or date-time into a concrete UTC Date.
 * Strings with an explicit offset or `Z` keep that exact instant; floating local timestamps
 * (`YYYY-MM-DDTHH:mm[:ss]`) and date-only strings (`YYYY-MM-DD`, defaulting to 09:00) are interpreted
 * as wall-clock time in `timeZone` using DST-safe conversion. */
export function resolveOneTimeRunAt(input: string, timeZone = 'UTC'): Date {
  const trimmed = input.trim();
  const match = ISO_DATE_TIME.exec(trimmed);
  if (!match) throw new Error('Invalid runAt date/time. Use an ISO-8601 date or date-time such as "2026-12-11T09:00:00" or "2026-12-11T09:00:00-06:00".');
  const [, year, month, day, hour, minute, second, offset] = match;
  const wall: Wall = {
    year: Number(year),
    month: Number(month),
    day: Number(day),
    hour: hour === undefined ? 9 : Number(hour),
    minute: minute === undefined ? 0 : Number(minute),
    second: second === undefined ? 0 : Number(second),
  };
  if (!isValidWallDate(wall)) throw new Error('Invalid runAt calendar date or time.');
  if (offset) {
    if (offset.toUpperCase() === 'Z') return new Date(wallAsUtc(wall));
    const sign = offset[0] === '-' ? -1 : 1;
    const digits = offset.slice(1).replace(':', '');
    const offsetHours = Number(digits.slice(0, 2)), offsetMinutes = Number(digits.slice(2, 4));
    if (offsetHours > 23 || offsetMinutes > 59) throw new Error('Invalid runAt UTC offset.');
    return new Date(wallAsUtc(wall) - sign * (offsetHours * 60 + offsetMinutes) * 60_000);
  }
  const zone = isZone(timeZone) ? timeZone : 'UTC';
  const wallMs = wallAsUtc(wall);
  return new Date(zone === 'UTC' ? wallMs : instantOf(wallMs, wallFormat(zone)));
}

/** Canonical one-time RRULE for a concrete instant, matching extension `ruleOf({repeat: 'once', at})`. */
export function oneTimeRRule(at: Date): string {
  if (!Number.isFinite(at.getTime())) throw new Error('Invalid one-time routine date.');
  const utc = at.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  return `DTSTART:${utc}\nRRULE:FREQ=DAILY;COUNT=1`;
}
