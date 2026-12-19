import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {loadBundle, tempHome} from './helpers.mjs';

const services = await (await loadBundle()).loadServices();
const made = tempHome('aux-daemon-services-');
after(made.remove);

test('a recurrence rule: normalised to two lines, validated, and its next run in its own zone across a clock change', () => {
  const {normalizeRRule, getNextRunAt} = services;
  // A missing start is now as wall-clock time in the account's routine time zone, written with no zone (answer to question 40).
  assert.equal(normalizeRRule('FREQ=DAILY;BYHOUR=9;BYMINUTE=0', Date.UTC(2026, 2, 1, 15, 4, 5), 'America/Chicago'), 'DTSTART:20260301T090405\nRRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0', 'Chicago\'s wall clock, no zone');
  assert.equal(normalizeRRule('FREQ=DAILY', Date.UTC(2026, 2, 1, 15, 4, 5), 'Asia/Tokyo'), 'DTSTART:20260302T000405\nRRULE:FREQ=DAILY', 'Tokyo\'s, whatever this Mac\'s');
  const rule = 'DTSTART;TZID=America/Chicago:20260301T090000\nRRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=0';
  assert.equal(normalizeRRule(rule, Date.now(), 'UTC'), rule, 'a whole rule is stored as given');
  // Every day at 9 in Chicago: 15:00 UTC before the March change, 14:00 UTC after it.
  assert.equal(getNextRunAt(rule, Date.UTC(2026, 2, 6, 16), {timezone: 'UTC'}).toISOString(), '2026-03-07T15:00:00.000Z');
  assert.equal(getNextRunAt(rule, Date.UTC(2026, 2, 7, 16), {timezone: 'UTC'}).toISOString(), '2026-03-08T14:00:00.000Z');
  assert.equal(getNextRunAt(rule, Date.UTC(2026, 2, 8, 14), {timezone: 'UTC'}).toISOString(), '2026-03-09T14:00:00.000Z', 'not strictly after');
  // A DTSTART without a zone is read in the account's; Z is UTC.
  assert.equal(getNextRunAt('DTSTART:20260101T080000\nRRULE:FREQ=WEEKLY', Date.UTC(2026, 0, 1), {timezone: 'Asia/Tokyo'}).toISOString(), '2025-12-31T23:00:00.000Z'.replace('2025-12-31', '2026-01-07'));
  assert.equal(getNextRunAt('DTSTART:20260101T080000Z\nRRULE:FREQ=DAILY;COUNT=2', Date.UTC(2026, 0, 1, 9), 'Asia/Tokyo').toISOString(), '2026-01-02T08:00:00.000Z');
  assert.equal(getNextRunAt('DTSTART:20260101T080000Z\nRRULE:FREQ=DAILY;COUNT=2', Date.UTC(2026, 0, 2, 9), 'UTC'), null, 'COUNT used up');
  assert.equal(getNextRunAt('DTSTART;TZID=Europe/Paris:20260101T100000\nRRULE:FREQ=DAILY;UNTIL=20260103T100000', Date.UTC(2026, 0, 3, 8), 'UTC').toISOString(), '2026-01-03T09:00:00.000Z');
  assert.equal(getNextRunAt('DTSTART;TZID=Europe/Paris:20260101T100000\nRRULE:FREQ=DAILY;UNTIL=20260103T100000', Date.UTC(2026, 0, 3, 10), 'UTC'), null, 'past UNTIL');
  for (const rule of ['DTSTART:20260101T080000\nRRULE:FREQ=MINUTELY;INTERVAL=5', 'DTSTART:20260101T080000\nRRULE:FREQ=SECONDLY']) assert.equal(normalizeRRule(rule, Date.now(), 'UTC'), rule);
  assert.equal(getNextRunAt('DTSTART:20260101T080000Z\nRRULE:FREQ=MINUTELY;INTERVAL=5', Date.UTC(2026, 0, 1, 8, 7), 'UTC').toISOString(), '2026-01-01T08:10:00.000Z');
  // The parser's own words; an unknown frequency is the package's error.
  for (const [bad, message] of [['DTSTART:20260101T080000\nRRULE:FREQ=DAILY;COUNT=2;UNTIL=20260105T000000Z', 'Use COUNT or UNTIL, not both.'], ['DTSTART:20260230T080000\nRRULE:FREQ=DAILY', 'Invalid DTSTART date.'],
    ['DTSTART:20260101T080000\nRRULE:FREQ=DAILY;BYHOUR=24', 'Invalid recurrence time or month.'], ['RRULE:FREQ=DAILY\nDTSTART:20260101T080000', 'Use one DTSTART line followed by one RRULE.'],
    ['DTSTART:20260101T080000\nRRULE:FREQ=DAILY\nRRULE:FREQ=WEEKLY', 'Use one DTSTART line followed by one RRULE.'], ['DTSTART:20260101T080000\nRRULE:FREQ=DAILY;INTERVAL=0', 'Invalid recurrence.'],
    ['DTSTART:20260101T080000\nRRULE:FREQ=DAILY;COUNT=0', 'Invalid recurrence.'], ['DTSTART:20260101T080000\nRRULE:FREQ=FORTNIGHTLY', /^Invalid frequency/], ['DTSTART;TZID=Mars/Olympus:20260101T080000\nRRULE:FREQ=DAILY', /time zone/]])
    assert.throws(() => normalizeRRule(bad, Date.now(), 'UTC'), error => error instanceof Error && !error.code && (typeof message === 'string' ? error.message === message : message.test(error.message)), bad);
  for (const [name, count] of [['normalizeRRule', 1], ['getNextRunAt', 3]]) assert.equal(services[name].length, count, name);
});

test('long-lived high-frequency routines seek on their phase and keep COUNT and UNTIL', () => {
  const {getNextRunAt} = services;
  const rules = 'DTSTART:20200101T080023Z\nRRULE:FREQ=MINUTELY;INTERVAL=5';
  assert.equal(getNextRunAt(rules, Date.parse('2026-11-12T13:08:00Z')).toISOString(), '2026-11-12T13:10:23.000Z');
  assert.equal(getNextRunAt(rules + ';COUNT=3', Date.parse('2020-01-01T08:08:00Z')).toISOString(), '2020-01-01T08:10:23.000Z');
  assert.equal(getNextRunAt(rules + ';COUNT=3', Date.parse('2026-11-12T13:08:00Z')), null);
  assert.equal(getNextRunAt(rules + ';UNTIL=20200101T081023Z', Date.parse('2020-01-01T08:08:00Z')).toISOString(), '2020-01-01T08:10:23.000Z');
  assert.equal(getNextRunAt(rules + ';UNTIL=20200101T081023Z', Date.parse('2026-11-12T13:08:00Z')), null);
});

test('hourly and minutely routines keep exact elapsed time across a clock change', () => {
  const {getNextRunAt} = services;
  const hourly = 'DTSTART;TZID=America/Chicago:20261031T230000\nRRULE:FREQ=HOURLY';
  assert.equal(getNextRunAt(hourly, Date.parse('2026-11-01T06:30:00Z'), {timezone: 'UTC'})?.toISOString(), '2026-11-01T07:00:00.000Z');
  const hourlyWkst = 'DTSTART;TZID=America/Chicago:20261031T230000\nRRULE:FREQ=HOURLY;WKST=MO';
  assert.equal(getNextRunAt(hourlyWkst, Date.parse('2026-11-01T06:30:00Z'), {timezone: 'UTC'})?.toISOString(), '2026-11-01T07:00:00.000Z');
  const hourlyByMinute = 'DTSTART;TZID=America/Chicago:20261031T233000\nRRULE:FREQ=HOURLY;BYMINUTE=30';
  assert.equal(getNextRunAt(hourlyByMinute, Date.parse('2026-11-01T06:30:00Z'), {timezone: 'UTC'})?.toISOString(), '2026-11-01T07:30:00.000Z');
  const minutely = 'DTSTART;TZID=America/Chicago:20261031T230000\nRRULE:FREQ=MINUTELY;INTERVAL=30';
  assert.equal(getNextRunAt(minutely, Date.parse('2026-11-01T06:30:00Z'), {timezone: 'UTC'})?.toISOString(), '2026-11-01T07:00:00.000Z');
  // Daily and slower calendar rules still follow the wall clock across the same change.
  const daily = 'DTSTART;TZID=America/Chicago:20261031T090000\nRRULE:FREQ=DAILY';
  assert.equal(getNextRunAt(daily, Date.parse('2026-11-01T06:30:00Z'), {timezone: 'UTC'})?.toISOString(), '2026-11-01T15:00:00.000Z');
});

test('a skipped wall time moves forward and a repeated wall time fires only once', () => {
  const {getNextRunAt} = services;
  for (const [zone, before, expected] of [
    ['America/Chicago', '2026-03-08T08:01:00Z', '2026-03-08T08:30:00.000Z'],
    ['Europe/Paris', '2026-03-29T01:01:00Z', '2026-03-29T01:30:00.000Z'],
    ['Australia/Lord_Howe', '2026-10-03T15:31:00Z', '2026-10-03T15:45:00.000Z'],
  ]) {
    const minute = zone === 'Australia/Lord_Howe' ? 15 : 30;
    const rule = `DTSTART;TZID=${zone}:20260101T020000\nRRULE:FREQ=DAILY;BYHOUR=2;BYMINUTE=${minute}`;
    assert.equal(getNextRunAt(rule, Date.parse(before)).toISOString(), expected);
  }
  const fall = 'DTSTART;TZID=America/Chicago:20260101T010000\nRRULE:FREQ=DAILY;BYHOUR=1;BYMINUTE=30';
  assert.equal(getNextRunAt(fall, Date.parse('2026-11-01T06:00:00Z')).toISOString(), '2026-11-01T06:30:00.000Z');
  assert.equal(getNextRunAt(fall, Date.parse('2026-11-01T07:00:00Z')).toISOString(), '2026-11-02T07:30:00.000Z');
});

test('memory files: where pages and the history live, a locked write through a temporary file, entries appended with their offsets and read back newest first', async () => {
  const controlHome = path.join(made.home, 'control'), taskHome = path.join(made.home, 'task'), admitted = [];
  const memory = services.createMemoryFiles({controlHome, taskHome, boundary: {awaited: write => (admitted.push('write'), write())}});
  const root = path.join(taskHome, 'u/0');
  assert.deepEqual([memory.memoryDir(root), memory.historyPath(root), memory.historyPath(path.join(controlHome, 'u/0'))],
    [path.join(taskHome, 'u/0/memory'), path.join(controlHome, 'u/0/memory-private/.history.jsonl'), path.join(controlHome, 'u/0/memory-private/.history.jsonl')]);
  const page = path.join(memory.memoryDir(root), 'people/jane.md');
  await memory.atomicWrite(page, '# Jane\n');
  assert.equal(readFileSync(page, 'utf8'), '# Jane\n');
  // One write at a time per page.
  const order = [], first = await services.lockFor(page).acquire(), waiting = services.lockFor(page).acquire().then(lock => { order.push('second'); lock.release(); });
  await new Promise(resolve => setImmediate(resolve));
  order.push('first done');
  first[Symbol.dispose]();
  await waiting;
  assert.deepEqual(order, ['first done', 'second']);
  const changes = services.diffMemorySnapshots(new Map([['people/jane.md', '# Jane\n'], ['old.md', 'x\n'], ['episodic/context-awareness-2026-11-12.md', 'a']]),
    new Map([['people/jane.md', '# Jane\n- Works at Globex\n'], ['new.md', 'y\n'], ['episodic/context-awareness-2026-11-12.md', 'b']]));
  assert.deepEqual(changes.map(change => [change.path, change.status, change.addedLines, change.removedLines]), [['new.md', 'added', 1, 0], ['old.md', 'deleted', 0, 1], ['people/jane.md', 'modified', 1, 0]]);
  assert.equal(changes[2].beforeSha256.length, 64);
  const entry = services.createMemoryHistoryEntry({type: 'edit', status: 'success', changes, messages: [{role: 'assistant', content: [{type: 'text', text: 'ok', textSignature: 'sig'}], thinkingSignature: 't'}]});
  assert.deepEqual([typeof entry.id, entry.messages], ['string', [{role: 'assistant', content: [{type: 'text', text: 'ok'}]}]]);
  const offsets = await Promise.all([0, 1, 2].map(index => memory.appendMemoryHistoryEntry(root, {...entry, id: `e${index}`, big: 'x'.repeat(40_000)})));
  const file = memory.historyPath(root), lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  assert.deepEqual(offsets, [0, Buffer.byteLength(lines[0]) + 1, Buffer.byteLength(lines[0]) + Buffer.byteLength(lines[1]) + 2]);
  assert.equal((statSync(path.dirname(file)).mode & 0o777).toString(8), '700');
  const read = [];
  for await (const item of services.readHistoryLinesReverse(file)) read.push([item.offset, JSON.parse(item.line).id]);
  assert.deepEqual(read, [[offsets[2], 'e2'], [offsets[1], 'e1'], [offsets[0], 'e0']]);
  const fromCursor = [];
  for await (const item of services.readHistoryLinesReverse(file, String(offsets[2]))) fromCursor.push(JSON.parse(item.line).id);
  assert.deepEqual(fromCursor, ['e1', 'e0']);
  const summary = services.parseMemoryHistorySummary(lines[0]);
  assert.deepEqual([summary.messages, summary.changes[0], 'beforeContent' in summary.changes[0]], [undefined, {path: 'new.md', status: 'added', beforeSha256: null, afterSha256: createHash('sha256').update('y\n').digest('hex'), addedLines: 1, removedLines: 0}, false]);
  assert.ok(admitted.length >= 4, 'a write ran outside the boundary');
  assert.deepEqual(['episodic/context-awareness-2026-11-12.md', 'episodic\\context-awareness-2026-11-12.md', 'spaces/home/episodic/context-awareness-notes.md', 'episodic/2026-11-12.md', 'context-awareness-2026-11-12.md']
    .map(services.isContextAwarenessMemoryPath), [true, true, true, false, false]);
  assert.equal((await services.readHistoryLinesReverse(path.join(made.home, 'none.jsonl')).next()).done, true, 'read a missing file');
  writeFileSync(path.join(made.home, 'nothing'), '');
});
