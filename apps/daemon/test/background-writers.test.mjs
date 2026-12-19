import assert from 'node:assert/strict';
import {test} from 'node:test';

const {backgroundWriters, BACKGROUND_CLOSED, endedByStop} = await import(new URL('../src/background.ts', import.meta.url).href);
const {managedProducers} = await import(new URL('../src/lifecycle/producers.ts', import.meta.url).href);
const {markSettledBrokerError} = await import(new URL('../src/boundary.ts', import.meta.url).href);

function standIn() {
  const seen = {owner: 0, awaited: 0, untracked: 0};
  const daemon = {shuttingDown: false, logger: {warn: (msg, fields) => void (seen.warned ??= []).push([msg, fields.message])}, onStop() {},
    boundary: {assertOwner: () => void seen.owner++, awaited: work => (seen.awaited++, Promise.resolve().then(work)), noteUntracked: () => void seen.untracked++, registerProducerStop() {}}};
  return {daemon, seen};
}

test('work runs inside the boundary; the stop aborts controllers and agents, stops the producers, waits, then refuses and reports', async () => {
  const {daemon, seen} = standIn(), writers = backgroundWriters(daemon), controller = new AbortController();
  let aborted = 0, finished = false;
  writers.aborter(controller);
  writers.agent({abort: () => void aborted++});
  const slow = writers.run(async () => {
    await new Promise(resolve => setTimeout(resolve, 30));
    finished = true;
  });
  const failing = writers.run(async () => {
    await new Promise(resolve => setTimeout(resolve, 10));
    throw new Error('it broke');
  });
  assert.deepEqual([seen.owner, seen.awaited], [2, 2]);
  await assert.rejects(writers.stop(), {name: 'AggregateError', message: 'Aux background work did not settle successfully'});
  await slow;
  await assert.rejects(failing, /it broke/);
  assert.deepEqual([controller.signal.aborted, aborted, finished, managedProducers(daemon).closing, seen.untracked], [true, 1, true, true, 1]);
  // Each failure is named in the log (the rejection alone shows `[errors]: [Array]`).
  assert.deepEqual(seen.warned, [['[Background] work did not settle at shutdown', 'it broke']]);
  for (const late of [() => writers.run(async () => {}), () => writers.aborter(new AbortController()), () => writers.agent({abort() {}})]) assert.throws(late, {message: BACKGROUND_CLOSED});
});

test('a stop with nothing failing settles quietly', async () => {
  const {daemon, seen} = standIn(), writers = backgroundWriters(daemon);
  await writers.run(async () => {});
  await writers.stop();
  assert.equal(seen.untracked, 0);
});

test('a settled provider failure still reaches its caller and leaves shutdown clean', async () => {
  const {daemon, seen} = standIn(), writers = backgroundWriters(daemon), release = Promise.withResolvers();
  const failure = markSettledBrokerError(new Error('Provider connection lost'));
  const run = writers.run(() => release.promise.then(() => { throw failure; }));
  const stop = writers.stop();
  release.resolve();
  await assert.rejects(run, {message: failure.message});
  await stop;
  assert.deepEqual([seen.untracked, seen.warned], [0, undefined]);
});

test('work the stop itself ended (aborted with its reason, or refused) settled as asked; any other failure still counts', async () => {
  const {daemon, seen} = standIn(), writers = backgroundWriters(daemon), controller = new AbortController();
  writers.aborter(controller);
  // A model call waiting on its signal, failing with the abort's own reason, as memory's read of a quiet chat does at quit.
  const call = writers.run(() => new Promise((_resolve, reject) => {
    if (controller.signal.aborted) return reject(controller.signal.reason);
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {once: true});
  }));
  await writers.stop();
  await assert.rejects(call, {message: 'Aux is shutting down', code: BACKGROUND_CLOSED});
  assert.deepEqual([seen.untracked, seen.warned], [0, undefined]);
  assert.ok(endedByStop(new Error(BACKGROUND_CLOSED)) && !endedByStop(new Error('it broke')) && !endedByStop(undefined));
});
