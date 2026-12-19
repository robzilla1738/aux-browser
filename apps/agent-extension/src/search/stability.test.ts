import assert from 'node:assert/strict';
import {test} from 'node:test';
import {applyStage1Order, canStage1DisplaceTop, reconcileSelection, RETURN_SETTLE_MAX_MS, waitForStage1Settle} from './stability.ts';

test('a user-moved selection is never stolen while its item remains', () => {
  assert.deepEqual(reconcileSelection(['a', 'b', 'c'], 'c', 0), {selectedIndex: 2, selectedByUser: 'c'});
  assert.deepEqual(reconcileSelection(['a', 'b'], 'c', 1), {selectedIndex: 0, selectedByUser: undefined});
  assert.deepEqual(reconcileSelection(['a', 'b'], undefined, 8), {selectedIndex: 1, selectedByUser: undefined});
});

test('exact, answer and address stage-zero tops are shielded from stage one', () => {
  assert.equal(canStage1DisplaceTop({lexicalTier: 5}), false);
  assert.equal(canStage1DisplaceTop({lexicalTier: 3, isAnswer: true}), false);
  assert.equal(canStage1DisplaceTop({lexicalTier: 3, opensAddress: true}), false);
  assert.equal(canStage1DisplaceTop({lexicalTier: 4}), true);
  const stage0 = [{id: 'exact'}, {id: 'old'}];
  const stage1 = [{id: 'semantic'}, {id: 'exact'}, {id: 'old'}];
  assert.deepEqual(applyStage1Order(stage0, stage1, {stage0TopShielded: true}).map(item => item.id), ['exact', 'semantic', 'old']);
  assert.deepEqual(applyStage1Order(stage0, stage1, {stage0TopShielded: false}).map(item => item.id), ['semantic', 'exact', 'old']);
});

test('fast stage one settles inside the Return window', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const pending = waitForStage1Settle(new Promise(resolve => setTimeout(() => resolve(['done']), 5)), RETURN_SETTLE_MAX_MS);
  t.mock.timers.tick(5);
  assert.deepEqual(await pending, {settled: true, value: ['done']});
});

test('slow and rejected stage one do not block Return', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  let lateResolved = false;
  const late = new Promise<string>(resolve => setTimeout(() => {
    lateResolved = true;
    resolve('late');
  }, 200));
  const pending = waitForStage1Settle(late, 20);
  t.mock.timers.tick(20);
  assert.deepEqual(await pending, {settled: false});
  assert.equal(lateResolved, false);
  t.mock.timers.tick(180);
  assert.equal(await late, 'late');
  assert.equal(lateResolved, true);
  assert.deepEqual(await waitForStage1Settle(Promise.reject(new Error('no'))), {settled: false});
  assert.deepEqual(await waitForStage1Settle(undefined), {settled: false});
});
