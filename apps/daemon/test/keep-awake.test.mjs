import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createKeepAwake} from '../src/keep-awake.ts';

function harness(on = new Set([1])) {
  const started = [], killed = [];
  const launcher = (file, args) => {
    const launched = {file, args, done: new Promise(() => {}), kill: signal => void killed.push(signal)};
    started.push(launched);
    return launched;
  };
  return {started, killed, on, keepAwake: createKeepAwake({launcher, enabled: accountId => on.has(accountId), pid: 4242, graceMs: 20, warn: () => assert.fail('no warning')})};
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('one hold for overlapping and back-to-back runs, let go a grace after the last', async () => {
  const {started, killed, keepAwake} = harness();
  const first = keepAwake.hold(1), second = keepAwake.hold(1);
  assert.deepEqual(started.map(({file, args}) => [file, args]), [['/usr/bin/caffeinate', ['-i', '-w', '4242']]]);
  first();
  second();
  second();
  const next = keepAwake.hold(1);
  await pause(40);
  assert.deepEqual([started.length, killed], [1, []], 'a run inside the grace keeps the same hold');
  next();
  await pause(40);
  assert.deepEqual(killed, ['SIGTERM']);
  keepAwake.hold(1);
  assert.equal(started.length, 2);
});

test('only accounts with the switch on hold; switching off lets go at once, switching on mid-run holds', () => {
  const {started, killed, on, keepAwake} = harness(new Set());
  const release = keepAwake.hold(2);
  assert.equal(started.length, 0);
  on.add(2);
  keepAwake.refresh();
  assert.equal(started.length, 1);
  on.delete(2);
  keepAwake.refresh();
  assert.deepEqual(killed, ['SIGTERM']);
  release();
});
