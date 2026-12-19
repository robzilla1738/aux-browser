// The release path for the actor's localhost confirmations (decision 18): only the user's yes,
// through the guard's own approval step, grants, and only for the exact origin asked.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {guardConfirmations} from './computer/confirmations.mjs';

/** A bridge that records respond calls and lets the test raise events. */
function fakeBridge({handled = true} = {}) {
  const listeners = new Set(), calls = [];
  return {
    calls,
    call: async (method, params) => { calls.push({method, params}); return {contract: 'aux.actor.v1', handled}; },
    onEvent: listener => (listeners.add(listener), () => listeners.delete(listener)),
    emit: (event, params) => { for (const listener of listeners) listener(event, params); },
  };
}
const settle = () => new Promise(resolve => setImmediate(resolve));
const ask = (bridge, params = {}) => bridge.emit('confirmationRequested', {surfaceId: 's1', dialogId: 'd1', origin: 'http://localhost:3000', reason: 'sensitive-origin', ...params});

test("the user's yes grants exactly the origin asked, through respond", async () => {
  const bridge = fakeBridge(), asked = [], audit = [];
  guardConfirmations({bridge, chatId: 'c1', surfaceId: 's1', audit: e => audit.push(e), confirm: async q => (asked.push(q), true)});
  ask(bridge);
  await settle();
  assert.equal(asked.length, 1);
  assert.equal(asked[0].risk, 'consequential');
  assert.equal(asked[0].origin, 'http://localhost:3000');
  assert.deepEqual(bridge.calls, [{method: 'respond', params: {chat: 'c1', surfaceId: 's1', dialogId: 'd1', accept: true, origin: 'http://localhost:3000'}}]);
  assert.deepEqual(audit.map(e => [e.confirmation, e.granted ?? null]), [['requested', null], ['decided', true]]);
});

test("the user's no, a thrown or non-true answer, all respond no without an origin", async () => {
  for (const answer of [async () => false, async () => { throw Error('closed'); }, async () => 'yes']) {
    const bridge = fakeBridge();
    guardConfirmations({bridge, chatId: 'c1', surfaceId: 's1', confirm: answer});
    ask(bridge);
    await settle();
    assert.deepEqual(bridge.calls.map(c => c.params), [{chat: 'c1', surfaceId: 's1', dialogId: 'd1', accept: false}]);
  }
});

test('unattended, read-only or with no way to ask: no, and the user is never asked', async () => {
  for (const options of [{unattended: true}, {readOnly: true}, {confirm: undefined}]) {
    const bridge = fakeBridge(), asked = [], audit = [];
    guardConfirmations({bridge, chatId: 'c1', surfaceId: 's1', confirm: async () => (asked.push(1), true), audit: e => audit.push(e), ...options});
    ask(bridge);
    await settle();
    assert.equal(asked.length, 0);
    assert.equal(bridge.calls[0].params.accept, false);
    assert.notEqual(audit.find(e => e.confirmation === 'decided').by, 'user');
  }
});

test("another surface's request is not answered here, and a malformed origin is refused unasked", async () => {
  const bridge = fakeBridge(), asked = [];
  guardConfirmations({bridge, chatId: 'c1', surfaceId: 's1', confirm: async () => (asked.push(1), true)});
  ask(bridge, {surfaceId: 's2'});
  ask(bridge, {dialogId: 'd2', origin: 'http://localhost:3000/path'});
  await settle();
  assert.equal(asked.length, 0);
  assert.deepEqual(bridge.calls.map(c => [c.params.dialogId, c.params.accept]), [['d2', false]]);
});

test('every outcome reaches the audit log with its origin, including a late answer the bridge no longer holds', async () => {
  const bridge = fakeBridge({handled: false}), audit = [];
  const stop = guardConfirmations({bridge, chatId: 'c1', surfaceId: 's1', confirm: async () => true, audit: e => audit.push(e)});
  ask(bridge);
  await settle();
  bridge.emit('confirmationAnswered', {surfaceId: 's1', dialogId: 'd1', origin: 'http://localhost:3000', granted: false, by: 'timeout'});
  assert.deepEqual(audit.map(e => e.confirmation), ['requested', 'decided', 'not-handled', 'answered']);
  assert(audit.every(e => e.origin === 'http://localhost:3000' && e.chat === 'c1'));
  assert.equal(audit.at(-1).by, 'timeout');
  stop();
  ask(bridge, {dialogId: 'd3'});
  await settle();
  assert.equal(bridge.calls.length, 1, 'nothing is answered after it stops listening');
});

test('release: a surface asks only with an approval flow attached, and nothing is answered before the user decides', async () => {
  const {confirmationsMode} = await import('./computer/confirmations.mjs');
  assert.equal(confirmationsMode({confirm: async () => true}), 'ask');
  for (const options of [{}, {confirm: undefined}, {confirm: 'yes'}, {confirm: async () => true, unattended: true}, {confirm: async () => true, readOnly: true}])
    assert.equal(confirmationsMode(options), 'refuse', JSON.stringify(Object.keys(options)));

  // The user hasn't answered: the request waits on them, and the module sends nothing by itself.
  const bridge = fakeBridge();
  let decide;
  guardConfirmations({bridge, chatId: 'c1', surfaceId: 's1', confirm: () => new Promise(resolve => { decide = resolve; })});
  ask(bridge);
  for (let i = 0; i < 5; i++) await settle();
  assert.deepEqual(bridge.calls, [], 'no respond before the user decides');
  decide(true);
  await settle();
  assert.deepEqual(bridge.calls.map(c => [c.params.accept, c.params.origin]), [[true, 'http://localhost:3000']], 'the yes is the user’s, for the origin asked');

  // Repeated or replayed events for the same request can't turn one yes into more.
  const replay = fakeBridge({handled: false}), audit = [];
  guardConfirmations({bridge: replay, chatId: 'c1', surfaceId: 's1', confirm: async () => false, audit: e => audit.push(e)});
  ask(replay); ask(replay);
  await settle();
  assert(replay.calls.every(c => c.params.accept === false));
});
