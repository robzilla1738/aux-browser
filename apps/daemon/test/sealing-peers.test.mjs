// Whether every other Mac of the account seals (src/sync/sealing-peers.ts): asked at most once in its interval, again after
// the account's devices event, and no until the service says yes.
import assert from 'node:assert/strict';
import {test} from 'node:test';

const {sealingPeers, SEALING_RECHECK_MS} = await import(new URL('../src/sync/sealing-peers.ts', import.meta.url).href);

test('asked once an interval, again on the devices event; a Worker before it (404) or an error is no', async () => {
  let clock = 0, answer = {othersSeal: false};
  const asked = [], peers = sealingPeers({now: () => clock, ask: async accountId => (asked.push(accountId), typeof answer === 'function' ? answer() : answer)});
  assert.equal(SEALING_RECHECK_MS, 6 * 60 * 60_000);
  assert.deepEqual(await Promise.all([peers.othersSeal(0), peers.othersSeal(0)]), [false, false]);
  assert.deepEqual(asked, [0], 'one question for both');
  answer = {othersSeal: true};
  clock += 60_000;
  assert.equal(await peers.othersSeal(0), false, 'not asked again within its interval');
  peers.changed(0);
  assert.equal(await peers.othersSeal(0), true, 'the 717 Mac updated: its devices event asks again');
  answer = () => { throw Object.assign(Error('Not found'), {status: 404}); };
  clock += SEALING_RECHECK_MS;
  assert.equal(await peers.othersSeal(0), false, 'a Worker before it');
  answer = {othersSeal: 'yes'};
  peers.changed(0);
  assert.equal(await peers.othersSeal(0), false, 'only an exact yes');
  assert.equal(asked.length, 4);
});
