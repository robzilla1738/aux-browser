import assert from 'node:assert/strict';
import {test} from 'node:test';

const {createFailures} = await import(new URL('../src/sync/retry.ts', import.meta.url).href);
const {createRefreshKeys, REFRESH_BACKOFF} = await import(new URL('../src/lifecycle/refresh-keys.ts', import.meta.url).href);

function fakeClock() {
  let time = 0, timers = [];
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  };
  return {
    now: () => time,
    timer(fire, ms) {
      const entry = {at: time + ms, fire};
      timers.push(entry);
      return () => void (timers = timers.filter(other => other !== entry));
    },
    async advance(ms) {
      const end = time + ms;
      for (;;) {
        await settle();
        const due = timers.filter(entry => entry.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers = timers.filter(entry => entry !== due);
        time = Math.max(time, due.at);
        due.fire();
      }
      time = end;
      await settle();
    },
  };
}

function world({fails = () => true} = {}) {
  const clock = fakeClock(), lines = [], tries = [];
  const keys = createRefreshKeys({
    timer: clock.timer, isClosing: () => false, now: clock.now, random: () => 0.5,
    handler: key => key === 'drive' ? async () => {
      tries.push(clock.now());
      if (fails()) throw new Error('Drive head failed: 400');
    } : undefined,
    warn: (message, fields) => lines.push([message, fields.tries, fields.reason]),
    info: (message, fields) => lines.push([message, fields.tries]),
  });
  /** The poll reporting a Drive change every second, as it did on the VM. */
  const storm = async ms => {
    for (let at = 0; at < ms; at += 1000) {
      keys.event(7, 'drive', {type: 'drive.files-changed'});
      await clock.advance(1000);
    }
  };
  return {clock, keys, lines, tries, storm};
}

test('a refresh failing 100 times in a row backs off to a cap, and logs three lines, while events keep coming', async () => {
  const {lines, tries, storm} = world();
  await storm(60_000);
  // The first try, then one back-off of 30 to 60 s: not 316 tries a minute.
  assert.ok(tries.length <= 3, `tries in the first minute: ${tries.length}`);
  while (tries.length < 100) await storm(60_000);
  const gaps = tries.slice(1).map((at, i) => at - tries[i]);
  // Each wait is the back-off's (with this jitter 1.5 times the base), never more than the cap's, however many events came.
  assert.ok(gaps.every(gap => gap <= REFRESH_BACKOFF.capMs * 2 + 1000), `the longest wait: ${Math.max(...gaps)} ms`);
  assert.ok(gaps.slice(5).every(gap => gap >= REFRESH_BACKOFF.capMs), 'once at the cap it stays there');
  assert.deepEqual(lines, [
    ['[Events] Cache refresh failing', 1, 'Drive head failed: 400'],
    ['[Events] Cache refresh still failing', 10, 'Drive head failed: 400'],
    ['[Events] Cache refresh still failing', 100, 'Drive head failed: 400'],
  ]);
});

test('a success after failures logs "recovered" once and resets the back-off', async () => {
  let isFailing = true;
  const {clock, keys, lines, tries, storm} = world({fails: () => isFailing});
  while (tries.length < 6) await storm(60_000);
  isFailing = false;
  await storm(120_000);
  assert.deepEqual(lines.at(-1), ['[Events] Cache refresh recovered', 6]);
  // Healthy again: an event refreshes after its 250 ms debounce.
  const before = tries.length;
  keys.event(7, 'drive', {type: 'drive.files-changed'});
  await clock.advance(300);
  assert.equal(tries.length, before + 1);
  // And a new failure starts from the first back-off, logged as failing again.
  isFailing = true;
  keys.event(7, 'drive', {type: 'drive.files-changed'});
  await clock.advance(300);
  const failedAt = tries.at(-1);
  await storm(70_000);
  assert.ok(tries.at(-1) - failedAt <= REFRESH_BACKOFF.firstMs * 1.5 + 1000, 'the first back-off again');
  const afterRecovery = lines.slice(lines.findIndex(([message]) => message.endsWith('recovered')) + 1);
  assert.deepEqual(afterRecovery[0], ['[Events] Cache refresh failing', 1, 'Drive head failed: 400']);
});

test('the poll coming back (ready) tries a failing key at once', async () => {
  const {clock, keys, tries, storm} = world();
  while (tries.length < 4) await storm(60_000);
  const before = tries.length;
  keys.ready(7);
  await clock.advance(300);
  assert.equal(tries.length, before + 1);
});

test('createFailures: the wait doubles to the cap, a signal clears it once, and only state changes are logged', () => {
  const lines = [];
  const failures = createFailures({name: '[AgentSync] Pass', backoff: {firstMs: 2000, capMs: 60_000}, warn: message => lines.push(message), info: message => lines.push(message)});
  const waits = Array.from({length: 8}, () => failures.failed('7', 'Drive head failed: 400'));
  assert.deepEqual(waits, [2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000]);
  assert.equal(failures.wait('7'), 60_000);
  // Sync now: the next try goes at once; failing again waits the cap again.
  assert.deepEqual(failures.signal(), ['7']);
  assert.equal(failures.wait('7'), 0);
  failures.failed('7', 'Drive head failed: 400');
  assert.equal(failures.wait('7'), 60_000);
  // A new reason is a change of state.
  failures.failed('7', 'Sync is paused for this account.');
  failures.succeeded('7');
  failures.succeeded('7');
  assert.equal(failures.wait('7'), 0);
  assert.deepEqual(lines, ['[AgentSync] Pass failing', '[AgentSync] Pass failing', '[AgentSync] Pass recovered']);
});
