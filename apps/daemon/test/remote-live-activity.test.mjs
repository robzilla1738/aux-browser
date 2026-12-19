import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {createLiveActivityDelivery} from '../src/remote/live-activity.ts';

const owner = {accountId: 9, deviceId: randomUUID(), generation: 3, scope: 'first enrolled account'};
const old = {...owner, generation: 2};

test('only the admitted pairing follows its local chat and loss of the pairing stops further stages', async () => {
  let approved = true, stage = 'working', now = 5_000;
  const calls = [], inspected = [];
  const following = createLiveActivityDelivery({
    approved: pair => approved && pair.accountId === owner.accountId && pair.deviceId === owner.deviceId &&
      pair.generation === owner.generation && pair.scope === owner.scope,
    stage: async (accountId, sessionId) => {
      inspected.push([accountId, sessionId]);
      return sessionId === 'local-chat' ? stage : undefined;
    },
    post: async (accountId, request) => { calls.push([accountId, request]); return {delivered: true}; },
    now: () => now,
  });
  const registrationId = randomUUID(), input = {accountId: owner.accountId, sessionId: 'local-chat', registrationId};
  await assert.rejects(() => following.claim(old, input), /pair/i);
  await assert.rejects(() => following.claim(owner, {...input, sessionId: 'unavailable-chat'}), /chat/i);
  assert.deepEqual(calls, []);
  assert.deepEqual(await following.claim(owner, input), {claimed: true});
  await following.tick();
  assert.deepEqual(calls, [
    [9, {action: 'claim', registrationId}],
    [9, {action: 'update', registrationId, phase: 'working'}],
  ]);
  stage = 'waiting';
  now += 8_000;
  await following.tick();
  await following.tick();
  assert.deepEqual(calls.at(-1), [9, {action: 'update', registrationId, phase: 'waiting'}]);
  assert.equal(calls.length, 3);
  now += 45_000;
  await following.tick();
  assert.equal(calls.length, 4);
  approved = false;
  stage = 'finished';
  await following.tick();
  assert.deepEqual(calls.at(-1), [9, {action: 'revoke', registrationId}]);
  assert.equal(calls.length, 5);
  await following.tick();
  assert.equal(calls.length, 5);
  assert.ok(inspected.every(([account]) => account === 9));
});

test('token rotation replaces the registration and the final update ends locally', async () => {
  let stage = 'working';
  const calls = [];
  const following = createLiveActivityDelivery({
    approved: () => true, stage: async () => stage,
    post: async (_, request) => { calls.push(request); return {delivered: true}; },
  });
  const advance = registrationId => following.claim(owner, {accountId: 9, sessionId: 'local-chat', registrationId});
  const first = randomUUID(), second = randomUUID();
  await advance(first);
  await advance(second);
  await following.tick();
  stage = 'finished';
  await following.tick();
  await following.tick();
  assert.deepEqual(calls.filter(request => request.action === 'update'), [
    {action: 'update', registrationId: second, phase: 'working'},
    {action: 'update', registrationId: second, phase: 'finished'},
  ]);
});

test('two receipts on one pairing follow, replace and finish independently', async () => {
  const calls = [], stages = new Map([['one', 'working'], ['two', 'waiting']]);
  const delivery = createLiveActivityDelivery({
    approved: () => true, stage: async (_, id) => stages.get(id),
    post: async (_, request) => { calls.push(request); return {delivered: true}; },
  });
  try {
    const one = {accountId: 9, sessionId: 'one', activityKey: randomUUID(), registrationId: randomUUID()};
    const two = {accountId: 9, sessionId: 'two', activityKey: randomUUID(), registrationId: randomUUID()};
    await Promise.all([delivery.claim(owner, one), delivery.claim(owner, two)]);
    await assert.rejects(delivery.claim(owner, {...one, sessionId: 'two'}), /belongs to another chat/);
    await delivery.tick();
    assert.deepEqual(new Map(calls.filter(row => row.action === 'update').map(row => [row.registrationId, row.phase])),
      new Map([[one.registrationId, 'working'], [two.registrationId, 'waiting']]));
    const rotated = {...one, activityKey: one.activityKey.toUpperCase(), registrationId: randomUUID()};
    await delivery.claim(owner, rotated);
    assert.deepEqual(calls.slice(-2), [
      {action: 'claim', registrationId: rotated.registrationId, activityKey: one.activityKey},
      {action: 'revoke', registrationId: one.registrationId},
    ]);
    stages.set('one', 'finished');
    await delivery.tick();
    await delivery.tick();
    assert.equal(calls.filter(row => row.registrationId === rotated.registrationId && row.action === 'update').length, 1);
    assert.deepEqual(calls.at(-1), {action: 'update', registrationId: rotated.registrationId, phase: 'finished'});
    delivery.revoke(owner.accountId, owner.deviceId);
    assert.deepEqual(calls.at(-1), {action: 'revoke', registrationId: two.registrationId});
  } finally {
    delivery.stop();
  }
});

test('unpair revokes active and pending receipts only for that device', async () => {
  const calls = [], connected = new Set([owner.deviceId]), another = {...owner, deviceId: randomUUID()};
  connected.add(another.deviceId);
  const active = {accountId: 9, sessionId: 'chat', activityKey: randomUUID(), registrationId: randomUUID()};
  const pending = {...active, activityKey: randomUUID(), registrationId: randomUUID()};
  const other = {...active, registrationId: randomUUID()};
  const sent = Promise.withResolvers(), ready = Promise.withResolvers();
  const delivery = createLiveActivityDelivery({
    approved: pair => connected.has(pair.deviceId), stage: async () => 'working',
    post: async (_, request) => {
      calls.push(request);
      if (request.action === 'claim' && request.registrationId === pending.registrationId) {
        sent.resolve();
        await ready.promise;
      }
      return {delivered: true};
    },
  });
  try {
    await delivery.claim(owner, active);
    await delivery.claim(another, other);
    const claiming = assert.rejects(delivery.claim(owner, pending), /unpaired/);
    await sent.promise;
    connected.delete(owner.deviceId);
    delivery.revoke(owner.accountId, owner.deviceId);
    ready.resolve();
    await claiming;
    await delivery.tick();
    assert.deepEqual(new Set(calls.filter(row => row.action === 'revoke').map(row => row.registrationId)),
      new Set([active.registrationId, pending.registrationId]));
    assert.deepEqual(calls.at(-1), {action: 'update', registrationId: other.registrationId, phase: 'working'});
  } finally {
    ready.resolve();
    delivery.stop();
  }
});

test('a push-started activity goes once per chat each half hour, never for a chat a phone already follows', async () => {
  let now = 1_000, fail = false;
  const calls = [];
  const delivery = createLiveActivityDelivery({
    approved: () => true, stage: async () => 'waiting',
    post: async (accountId, request) => { calls.push([accountId, request]); if (fail && request.action === 'start') throw Error('offline'); return {delivered: true}; },
    now: () => now,
  });
  try {
    await delivery.start(9, {id: 'one', title: 'Fix the build', provider: 'codex'}, 'waiting', 500);
    await delivery.start(9, {id: 'one', title: 'Fix the build'}, 'waiting');
    await delivery.start(8, {id: 'one'}, 'waiting');
    assert.deepEqual(calls, [
      [9, {action: 'start', sessionId: 'one', phase: 'waiting', title: 'Fix the build', provider: 'codex', startedAt: 500}],
      [8, {action: 'start', sessionId: 'one', phase: 'waiting'}],
    ]);
    now += 30 * 60_000;
    await delivery.start(9, {id: 'one'}, 'waiting');
    assert.equal(calls.length, 3, 'again after half an hour');
    await delivery.claim(owner, {accountId: 9, sessionId: 'two', registrationId: randomUUID()});
    await delivery.start(9, {id: 'two'}, 'waiting');
    assert.ok(!calls.some(([, request]) => request.action === 'start' && request.sessionId === 'two'), 'a phone already follows it');
    fail = true;
    await delivery.start(9, {id: 'three'}, 'waiting');
    fail = false;
    await delivery.start(9, {id: 'three'}, 'waiting');
    assert.equal(calls.filter(([, request]) => request.action === 'start' && request.sessionId === 'three').length, 2, 'a failed start is tried again');
  } finally {
    delivery.stop();
  }
});
