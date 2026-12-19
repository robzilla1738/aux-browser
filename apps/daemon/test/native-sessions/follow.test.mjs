import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {followDelta, followQueue} from '../../src/native-sessions/follow.ts';
import {seedContext} from '../../src/native-sessions/seed.ts';
import {digestOf, prefixDigests} from '../../src/provider-cli/native-history.mjs';

test('newer revisions drain after a busy or interrupted application and obsolete queued reads collapse', async () => {
  const attempts = [], failures = [], first = Promise.withResolvers();
  const queue = followQueue(error => failures.push(error.message));
  queue.request('a', () => first.promise);
  queue.request('a', async () => { attempts.push(2); return true; });
  queue.request('a', async () => {
    attempts.push(3);
    if (attempts.length === 1) throw new Error('interrupted');
    return attempts.length > 2;
  });
  first.resolve(true);
  await setImmediate();
  assert.deepEqual(failures, ['interrupted']);
  queue.ready('a');
  await setImmediate();
  queue.ready('a');
  await setImmediate();
  queue.ready('a');
  assert.deepEqual(attempts, [3, 3, 3]);
  queue.stop();
});

test('native turn seeds retain every original prefix identity', () => {
  const rows = [10, 20, 20, 12, 30].map((timestamp, i) => ({timestamp, role: i % 2 ? 'assistant' : 'user'}));
  assert.deepEqual(prefixDigests(rows), Array.from({length: rows.length + 1}, (_, i) => digestOf(rows.slice(0, i))));
});

test('readiness arriving while a CLI check is pending is retained without waiting for fallback polling', async () => {
  const first = Promise.withResolvers();
  let attempts = 0;
  const queue = followQueue(assert.fail);
  queue.request('chat', async () => ++attempts === 1 ? first.promise : true);
  queue.ready('chat');
  first.resolve(false);
  await setImmediate();
  assert.equal(attempts, 2);
  queue.stop();
});

test('fifty followed chats can share a small heap without losing a pending change or rereading an obsolete revision', async () => {
  const hold = Promise.withResolvers(), started = [];
  const queue = followQueue(assert.fail, () => 2);
  for (let index = 0; index < 50; index++) queue.request(String(index), async () => {
    started.push(index);
    await hold.promise;
    return true;
  });
  queue.request('25', async () => { started.push('newest'); return true; });
  assert.deepEqual(started, [0, 1]);
  hold.resolve();
  await setImmediate();
  assert.equal(started.length, 50);
  assert.equal(started.includes(25), false);
  assert.equal(started.includes('newest'), true);
  queue.stop();
});

test('a reply written after its prompt extends that turn exactly once even when the native mark stays the same', () => {
  const prompt = {role: 'user', timestamp: 10, content: 'status'};
  const reply = {role: 'assistant', timestamp: 11, content: 'ok'};
  const first = {mark: 'one', rows: [prompt, reply]};
  const next = {mark: 'two', rows: [{role: 'user', timestamp: 11, content: 'thanks'}]};
  const seen = new Set(['one']);
  const result = followDelta([prompt], [first, next], seen);
  assert.deepEqual(result, {added: [first, next], rows: [reply, ...next.rows], extended: true});
  assert.deepEqual(followDelta([prompt, ...result.rows], [first, next], seen).rows, []);
  assert.deepEqual(followDelta([{...prompt, content: 'edited'}], [first], seen).rows, []);
});

test('distinct native rows with equal timestamps survive a repeated read', () => {
  const prompt = {role: 'user', timestamp: 10, content: 'status'};
  const reply = {role: 'assistant', timestamp: 10, content: 'done'};
  const turns = [{rows: [prompt, reply]}];
  assert.deepEqual(followDelta([prompt], turns, new Set()).rows, [reply]);
  assert.deepEqual(followDelta([prompt, reply], turns, new Set()).rows, []);
  const repeat = [{rows: [prompt]}, {rows: [{...prompt}]}];
  assert.deepEqual(followDelta([prompt], repeat, new Set()).rows, [prompt]);
});

test('native seeds match the original last timestamp lookup through compaction, tied or reordered rows, and partial turns', () => {
  const context = [10, 23, 21, 21, 30, 41, 40].map((timestamp, index) => ({timestamp, role: index % 2 ? 'assistant' : 'user'}));
  const turns = [[1, 2], [10, 20], [20, 21], [21, 23], [30, 40], [40, 41], [41]].map((times, index) =>
    ({mark: String(index), rows: times.map(timestamp => ({timestamp}))}));
  const upTo = at => context.findLastIndex(row => row.timestamp <= at) + 1;
  const expected = turns.slice(1).map(turn => {
    const given = upTo(turn.rows[0].timestamp), sent = upTo(turn.rows.at(-1).timestamp);
    return {given, sent, native: turn.mark, digest: digestOf(context.slice(0, given)), ...context[sent - 1].role !== 'assistant' ? {partial: true} : {}};
  });
  assert.deepEqual(seedContext(context, turns, prefixDigests(context)), {turns: expected, sent: context.length});
});
