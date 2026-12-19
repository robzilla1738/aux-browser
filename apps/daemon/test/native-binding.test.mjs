import assert from 'node:assert/strict';
import {test} from 'node:test';
import {loadBundle} from './helpers.mjs';

const bundle = await loadBundle();
/** A binding with the real host's member shapes. */
const realShape = ({run = () => JSON.stringify({ok: true}), strict = {}, supervised = false} = {}) => {
  const binding = {run, withAccountRegistryLock: fn => fn()};
  for (const [name, value] of Object.entries({...strict, supervisedTasksEnabled: supervised})) Object.defineProperty(binding, name, {value, writable: false, configurable: false, enumerable: true});
  return binding;
};

test('a writable, configurable run is the real host\'s: read, and called detached', () => {
  const seen = [];
  const run = bundle.nativeRun(realShape({run: function (command, json) { seen.push([this, command, JSON.parse(json)]); return '{"answer":1}'; }}));
  assert.deepEqual(run('get-public-keys', {a: 1}), {answer: 1});
  assert.deepEqual(seen, [[undefined, 'get-public-keys', {a: 1}]]);
  assert.throws(() => bundle.nativeRun({}), /native host's run is missing/);
  assert.throws(() => bundle.nativeRun(Object.defineProperty({}, 'run', {get: () => () => '{}'})), /native host's run is missing/);
});

test('a strict member must be a read-only, non-configurable data property, and is called on the binding', () => {
  const binding = realShape({strict: {validateMemoryRegistryTarget() { return this; }}});
  assert.equal(bundle.nativeFunction(binding, 'validateMemoryRegistryTarget')(), binding);
  for (const shape of [{writable: true}, {configurable: true}]) {
    const tampered = Object.defineProperty({}, 'finishMemoryRegistryTarget', {value() {}, writable: false, configurable: false, ...shape});
    assert.throws(() => bundle.nativeFunction(tampered, 'finishMemoryRegistryTarget', 'Native memory/account publication coordination unavailable'), /coordination unavailable/);
  }
});

test('ordinary native mode is a read-only, non-configurable supervisedTasksEnabled of false', () => {
  assert.equal(bundle.ordinaryNativeMode(realShape()), true);
  assert.equal(bundle.ordinaryNativeMode(realShape({supervised: true})), false);
  assert.equal(bundle.ordinaryNativeMode({supervisedTasksEnabled: false}), false);
  assert.equal(bundle.ordinaryNativeMode(undefined), false);
});

test('in ordinary native mode each accounts.json write is validated with its bytes first and finished after; a refusal writes nothing', async () => {
  const {readFileSync, existsSync} = await import('node:fs'), path = await import('node:path');
  const {tempHome} = await import('./helpers.mjs'), {home, remove} = tempHome();
  const seen = [], file = path.join(home, 'control/accounts.json');
  let refuse = false;
  const binding = realShape({strict: {
    validateMemoryRegistryTarget(bytes) { seen.push(['validate', existsSync(file) ? readFileSync(file).equals(bytes) : 'none', this === binding]); if (refuse) throw Error('refused'); },
    finishMemoryRegistryTarget(bytes) { seen.push(['finish', readFileSync(file).equals(bytes), this === binding]); },
  }});
  const publication = bundle.nativeRegistryPublication(binding);
  const data = bundle.createDataLayer({controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')}, {registryLock: fn => fn(), registryPublication: publication});
  data.accounts.ensureInitial();
  assert.deepEqual(seen, [['validate', 'none', true], ['finish', true, true]]);
  const before = readFileSync(file, 'utf8');
  refuse = true;
  assert.throws(() => data.accounts.updateAccount(0, {name: 'Renamed'}), /refused/);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.notEqual(data.accounts.getAccount(0).name, 'Renamed');
  data.close();
  // Not ordinary native mode, or a member replaced.
  assert.equal(bundle.nativeRegistryPublication(realShape({supervised: true})), undefined);
  assert.throws(() => bundle.nativeRegistryPublication(realShape()).validate(Buffer.from('{}')), /Native memory\/account publication coordination unavailable/);
  remove();
});
