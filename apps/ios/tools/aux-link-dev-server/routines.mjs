// Routines on the dev Mac: a small in-memory store and the RRULE subset the phone writes.
import crypto from 'node:crypto';

const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

/** Parses the rules the phone sends: DAILY, WEEKLY with BYDAY, or HOURLY with INTERVAL. */
export function parseRRule(rule) {
  if (typeof rule !== 'string') return null;
  const parts = Object.fromEntries(rule.split(';').map((part) => part.split('=')).filter((kv) => kv.length === 2));
  const freq = parts.FREQ;
  if (!['DAILY', 'WEEKLY', 'HOURLY'].includes(freq)) return null;
  const number = (value, max, fallback) => {
    const n = Number(value ?? fallback);
    return Number.isInteger(n) && n >= 0 && n <= max ? n : null;
  };
  const hour = number(parts.BYHOUR, 23, 9);
  const minute = number(parts.BYMINUTE, 59, 0);
  const interval = number(parts.INTERVAL, 24, 1);
  const days = parts.BYDAY ? parts.BYDAY.split(',').map((d) => DAYS.indexOf(d)) : [];
  if (hour == null || minute == null || !interval || days.some((d) => d < 0)) return null;
  return { freq, hour, minute, interval, days };
}

/** The first time the rule fires after `from`, in the server's local time. */
export function nextRunAt(rule, from = new Date()) {
  const parsed = parseRRule(rule);
  if (!parsed) return null;
  const candidate = new Date(from);
  candidate.setSeconds(0, 0);
  for (let i = 0; i < 24 * 60 * 8; i += 1) {
    candidate.setMinutes(candidate.getMinutes() + 1);
    if (candidate.getMinutes() !== parsed.minute) continue;
    const hour = candidate.getHours();
    if (parsed.freq === 'HOURLY') {
      if (((hour - parsed.hour) % parsed.interval + parsed.interval) % parsed.interval === 0) return candidate;
      continue;
    }
    if (hour !== parsed.hour) continue;
    if (parsed.freq === 'DAILY' || parsed.days.includes(candidate.getDay())) return candidate;
  }
  return null;
}

export function createRoutineStore() {
  const routines = new Map();

  const shape = (routine) => ({ ...routine, nextRunAt: routine.status === 'active' ? nextRunAt(routine.rrule) : null });

  return {
    list: () => [...routines.values()].sort((a, b) => b.createdAt - a.createdAt).map(shape),
    get: (id) => (routines.has(id) ? shape(routines.get(id)) : null),
    create({ name, prompt, rrule, details }) {
      const routine = {
        id: `routine-${crypto.randomUUID().slice(0, 8)}`, name, prompt, rrule, status: 'active',
        lastRunAt: null, details: details ?? null, createdAt: new Date(),
      };
      routines.set(routine.id, routine);
      return shape(routine);
    },
    update(id, changes) {
      const routine = routines.get(id);
      if (!routine) return null;
      for (const key of ['name', 'prompt', 'rrule', 'status', 'details']) {
        if (changes[key] !== undefined && changes[key] !== null) routine[key] = changes[key];
      }
      return shape(routine);
    },
    remove: (id) => routines.delete(id),
    markRun(id) {
      const routine = routines.get(id);
      if (routine) routine.lastRunAt = new Date();
    },
  };
}
