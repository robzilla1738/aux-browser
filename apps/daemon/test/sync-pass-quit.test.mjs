import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';

const {managedProducers} = await import(new URL('../src/lifecycle/producers.ts', import.meta.url).href);

function standIn() {
  const unknown = [];
  const daemon = {shuttingDown: false, logger: {warn() {}}, onStop() {},
    boundary: {awaited: work => Promise.resolve().then(work).catch(error => (unknown.push(error), Promise.reject(error))), registerProducerStop() {}}};
  return {daemon, unknown};
}

test('settled: the caller gets the failure, the boundary sees the work settle, and the stop is clean', async () => {
  const {daemon, unknown} = standIn(), producers = managedProducers(daemon);
  await assert.rejects(producers.settled(async () => { throw new Error('Drive head failed: 400'); }), /Drive head failed: 400/);
  assert.equal(await producers.settled(() => 7), 7);
  await producers.stop();
  assert.deepEqual(unknown, []);
  // run keeps its rule: a failure inside is the boundary's unknown work.
  const other = standIn();
  await assert.rejects(managedProducers(other.daemon).run(async () => { throw new Error('it broke'); }));
  assert.equal(other.unknown.length, 1);
});

test('the agent sync pass runs through settled', () => {
  const source = readFileSync(new URL('../src/namespaces/sync.ts', import.meta.url), 'utf8');
  assert.match(source, /managedProducers\(daemon\)\.settled\(\(\) => tracked\(progress, accountId, 'agent'/);
});
