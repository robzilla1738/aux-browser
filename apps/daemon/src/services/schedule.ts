import * as recurrence from 'rrule';
import {instantOf, instantsOf, isZone, offsetAt, wallAsUtc, wallFormat, wallOf, type Wall} from './wall-time.ts';
export {oneTimeRRule, resolveOneTimeRunAt} from './wall-time.ts';

const refuse = (message: string) => new Error(message);
const DAY = 86_400_000;
// The published CommonJS entry exposes its namespace as default when Node loads the
// source directly. The daemon bundle and the package's types expose the named export.
const RRule = recurrence.RRule ?? (recurrence.default as unknown as typeof recurrence).RRule;

interface Parsed {
  zone: string;
  start: Wall;
  options: ReturnType<typeof RRule.parseString>;
  until?: number;
}
function parse(rule: string, accountZone: string): Parsed {
  const lines = rule.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length !== 2 || !/^DTSTART[:;]/i.test(lines[0]!) || !/^RRULE:/i.test(lines[1]!)) throw refuse('Use one DTSTART line followed by one RRULE.');
  const start = lines[0]!.match(/^DTSTART(?:;TZID=([^:]+))?:(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/i);
  if (!start) throw refuse('Invalid DTSTART date.');
  const [, tzid, year, month, day, hour, minute, second, utc] = start;
  if (tzid && utc) throw refuse('Invalid DTSTART date.');
  const zone = utc ? 'UTC' : tzid ?? accountZone;
  if (!isZone(zone)) throw refuse(`${zone} is not a time zone.`);
  const wall = {year: +year!, month: +month!, day: +day!, hour: +hour!, minute: +minute!, second: +second!};
  const back = new Date(Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second));
  if (back.getUTCMonth() !== wall.month - 1 || back.getUTCDate() !== wall.day || wall.hour > 23 || wall.minute > 59 || wall.second > 59) throw refuse('Invalid DTSTART date.');
  let options: ReturnType<typeof RRule.parseString>;
  // The package's own errors: a rule that does not parse, and (from its first use) a frequency it does not know.
  options = RRule.parseString(lines[1]!.replace(/^RRULE:/i, ''));
  if (/EXRULE|RDATE|EXDATE/i.test(lines[1]!)) throw refuse('Use a single RRULE.');
  if (options.count != null && options.until != null) throw refuse('Use COUNT or UNTIL, not both.');
  if (options.freq === undefined) new RRule({...options, dtstart: new Date(0)}).after(new Date(0));
  const whole = (value: number | null | undefined) => value == null || Number.isInteger(value) && value >= 1;
  if (!whole(options.interval) || !whole(options.count)) throw refuse('Invalid recurrence.');
  const within = (values: unknown, low: number, high: number) => (Array.isArray(values) ? values : values == null ? [] : [values]).every(value => Number.isInteger(value) && value >= low && value <= high);
  if (!within(options.byhour, 0, 23) || !within(options.byminute, 0, 59) || !within(options.bysecond, 0, 59) || !within(options.bymonth, 1, 12)) throw refuse('Invalid recurrence time or month.');
  // An UNTIL with Z is an instant; one without is a wall-clock time in the rule's zone.
  const untilWall = options.until, untilIsInstant = /UNTIL=\d{8}(?:T\d{6})?Z/i.test(lines[1]!);
  const until = !untilWall ? undefined : untilIsInstant || zone === 'UTC' ? untilWall.getTime() : instantOf(untilWall.getTime(), wallFormat(zone));
  return {zone, start: wall, options: {...options, until: null}, ...until !== undefined ? {until} : {}};
}

const stamp = (wall: Wall) => `${String(wall.year).padStart(4, '0')}${String(wall.month).padStart(2, '0')}${String(wall.day).padStart(2, '0')}T${String(wall.hour).padStart(2, '0')}${String(wall.minute).padStart(2, '0')}${String(wall.second).padStart(2, '0')}`;
export function normalizeRRule(text: string, now: Date | number = Date.now(), timeZone = 'UTC'): string {
  let lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  // A rule of only spaces or line breaks (the routine schemas let it through): today's words are the rrule library's own.
  if (!lines.length) throw refuse("Unknown RRULE property ''");
  if (lines.length === 1 && !/^(?:RRULE|DTSTART)[:;]/i.test(lines[0]!)) lines = [`RRULE:${lines[0]}`];
  const zone = isZone(timeZone) ? timeZone : 'UTC';
  if (!lines.some(line => /^DTSTART[:;]/i.test(line))) lines = [`DTSTART:${stamp(wallOf(new Date(now).getTime(), wallFormat(zone)))}`, ...lines];
  const rule = lines.join('\n');
  parse(rule, zone);
  return rule;
}

/** The first occurrence strictly after `after`, or null when the rule is exhausted. */
/** `options.timezone` is the account's, for a DTSTART with neither TZID nor Z (UTC when not given), as Aux's routine
 * store passes it: `getNextRunAt(rule, after, {timezone})`. */
export function getNextRunAt(rule: string, after: Date | number, options: {timezone?: string | undefined} | undefined): Date | null {
  const zone0 = options?.timezone && isZone(options.timezone) ? options.timezone : 'UTC';
  const {zone, start, options: ruleOptions, until} = parse(rule, zone0), limit = new Date(after).getTime();
  if (until !== undefined && limit >= until) return null;
  const startAt = wallAsUtc(start);
  const {freq, interval = 1, count} = ruleOptions;
  // A simple clock interval has no calendar filters. Seek directly on its original phase, even years after DTSTART.
  // WKST has no calendar effect on SECONDLY/MINUTELY/HOURLY rules without BY* filters.
  const unit = freq === RRule.SECONDLY ? 1000 : freq === RRule.MINUTELY ? 60_000 : freq === RRule.HOURLY ? 3_600_000 : undefined;
  const fixed = unit !== undefined && Object.entries(ruleOptions).every(([key, value]) => value == null || ['freq', 'interval', 'count', 'until', 'wkst'].includes(key)) ? unit * (interval ?? 1) : undefined;
  if (fixed !== undefined) {
    // SECONDLY/MINUTELY/HOURLY are elapsed-time intervals, as Temporal's
    // ZonedDateTime.add treats time units. Keeping their phase in wall-clock
    // time would skip one occurrence across a fall-back clock change.
    const startInstant = zone === 'UTC' ? startAt : instantOf(startAt, wallFormat(zone));
    const index = Math.max(0, Math.floor((limit - startInstant) / fixed) + 1);
    const next = count != null && index >= count ? undefined : startInstant + index * fixed;
    return next === undefined || (until !== undefined && next > until) ? null : new Date(next);
  }
  const floating = new RRule({...ruleOptions, dtstart: new Date(startAt), tzid: null});
  const nextWall = (after: number) => floating.after(new Date(Math.floor(after)), false)?.getTime();
  if (zone === 'UTC') {
    const next = nextWall(limit);
    return next === undefined || (until !== undefined && next > until) ? null : new Date(next);
  }
  const format = wallFormat(zone);
  const offset = offsetAt(limit, format);
  const nearby = [offset, offsetAt(limit - DAY, format), offsetAt(limit + DAY, format)];
  const shift = Math.max(...nearby) - Math.min(...nearby);
  const active = shift ? [offset, offsetAt(limit - shift, format), offsetAt(limit + shift, format)] : nearby;
  const firstWall = limit + Math.min(...active);
  const lastWall = limit + Math.max(...active);
  // Usually both bounds are the same and this is one seek. During a clock change, check the wall times that could
  // map to either side of the requested instant. Ask rrule for the whole interval once to avoid replaying it per match.
  const window = lastWall > firstWall ? floating.between(new Date(Math.floor(firstWall)), new Date(Math.floor(lastWall)), true)
    .map(date => date.getTime()) : [];
  const next = nextWall(lastWall);
  if (next !== undefined) window.push(next);
  let earliest = Infinity;
  for (const wall of window) {
    // Sub-daily rules with BY* filters (e.g. FREQ=HOURLY;BYMINUTE=30) fire on both passes of a fall-back overlap hour.
    const candidates = unit !== undefined ? instantsOf(wall, format) : [instantOf(wall, format)];
    for (const instant of candidates) {
      if (instant > limit && instant < earliest) earliest = instant;
    }
  }
  return Number.isFinite(earliest) && (until === undefined || earliest <= until) ? new Date(earliest) : null;
}
