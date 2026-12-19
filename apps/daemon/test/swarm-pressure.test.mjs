import {test} from 'node:test';
import assert from 'node:assert/strict';
import {SwarmPressure} from '../src/swarm/pressure.ts';
import {LOW_STORAGE_BYTES} from '../src/swarm/storage.ts';

const board = () => ({
  meta: {cwd:'/project'}, dir:'/home/aux',
  members: {
    a:{state:'working',workspace:{path:'/project'}},
    b:{state:'working',workspace:{path:'/other'}},
    retired:{state:'killed',workspace:{path:'/gone'}},
  },
});
const settle = () => new Promise(resolve => setImmediate(resolve));
test('a working swarm warns for the tightest volume, then clears on recovery and disarms on stop', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const swarm = board();
  const volumes = new Map([['/home/aux', LOW_STORAGE_BYTES], ['/project', 9.55e9]]);
  const read = [];
  const monitor = new SwarmPressure(async path => {
    read.push(path);
    if (!volumes.has(path)) throw new Error('disconnected external drive');
    return volumes.get(path);
  });
  t.after(() => monitor.close());
  let changes = 0;
  const sample = () => monitor.observe(swarm, () => changes++);
  sample();sample();
  await settle();
  assert.deepEqual(read, ['/home/aux','/project','/other']);
  assert.deepEqual(sample(), {area:'project',availableGB:9.5});
  volumes.set('/home/aux',0);
  t.mock.timers.tick(15000);
  await settle();
  assert.deepEqual(sample(), {area:'aux',availableGB:0});
  volumes.set('/home/aux',LOW_STORAGE_BYTES);
  volumes.set('/project',LOW_STORAGE_BYTES);
  t.mock.timers.tick(15000);
  await settle();
  assert.equal(sample(),undefined);
  assert.equal(changes,3);
  swarm.meta.stopped = true;
  sample();
  t.mock.timers.tick(60000);
  await settle();
  assert.equal(read.length,9);
});
test('an outstanding sample cannot wake a closed daemon', async () => {
  const monitor = new SwarmPressure(async () => 0);
  let changes = 0;
  monitor.observe(board(), () => changes++);
  monitor.close();
  await settle();
  assert.equal(changes,0);
});
