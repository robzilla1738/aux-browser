import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync} from 'node:crypto';
import {test} from 'node:test';
import {encodeReleaseBundle, encodeReleaseManifest, signReleaseManifest} from './pq-manifest.mjs';
import {effectiveReleaseFloor, installedReleaseRootMaterial, parseInstalledReleaseRoots, recordAcceptedReleaseFloor,
  verifyReleaseWithInstalledRoots} from './pq-release-trust.mjs';

const old = generateKeyPairSync('ml-dsa-65');
const next = generateKeyPairSync('ml-dsa-65');
const spki = key => key.export({format: 'der', type: 'spki'}).toString('base64');
const installed = {
  format: 'aux-pq-release-roots-v1', generation: 2, kind: 'mac', channel: 'stable',
  minimumSequence: 760, minimumBuild: 760, minimumEpoch: 1,
  roots: [
    {id: 'old-root', epoch: 1, fromSequence: 760, throughSequence: 800, spki: spki(old.publicKey)},
    {id: 'new-root', epoch: 2, fromSequence: 790, throughSequence: null, spki: spki(next.publicKey)},
  ],
};
const payload = Buffer.from('exact Aux archive bytes');
const artifact = {name: 'Aux-790.zip', size: payload.length,
  sha256: createHash('sha256').update(payload).digest('hex')};
function signed(key, keyId, sequence, build = sequence, overrides = {}) {
  const manifest = encodeReleaseManifest({keyId, sequence, kind: 'mac', channel: 'stable',
    version: '1.0.0', build, artifacts: [artifact], ...overrides});
  return encodeReleaseBundle(manifest, signReleaseManifest(manifest, key.privateKey));
}
class Records {
  constructor(rows = []) { this.rows = rows; }
  async readAll() { return this.rows.map(row => ({...row})); }
  async appendIfCurrent(row, check) { check(this.rows.map(value => ({...value}))); this.rows.push({...row}); }
}

test('overlapping roots allow a bridge, then a durable new-root floor retires the old root', async () => {
  const registry = parseInstalledReleaseRoots(installed);
  const rows = [];
  const store = new Records(rows);
  await verifyReleaseWithInstalledRoots(signed(old, 'old-root', 795), registry, store);
  const newRoot = await verifyReleaseWithInstalledRoots(signed(next, 'new-root', 795), registry, store);
  assert.deepEqual(newRoot.floor, {sequence: 760, build: 760, epoch: 1});
  assert.deepEqual(await recordAcceptedReleaseFloor(store, newRoot), {sequence: 795, build: 795, epoch: 2});
  const reopened = new Records(rows);
  await assert.rejects(verifyReleaseWithInstalledRoots(signed(old, 'old-root', 796), registry, reopened), /outside its installed trust window/);
  await assert.rejects(verifyReleaseWithInstalledRoots(signed(next, 'new-root', 794), registry, reopened), /Release rollback/);
  await assert.rejects(verifyReleaseWithInstalledRoots(signed(next, 'new-root', 796, 794), registry, reopened), /Release rollback/);
  const later = await verifyReleaseWithInstalledRoots(signed(next, 'new-root', 796), registry, reopened);
  assert.deepEqual(await recordAcceptedReleaseFloor(reopened, later), {sequence: 796, build: 796, epoch: 2});
  assert.equal(rows.length, 2);
});

test('root windows, target, signature and installed key identity are enforced', async () => {
  const registry = parseInstalledReleaseRoots(installed);
  const store = new Records();
  await assert.rejects(verifyReleaseWithInstalledRoots(signed(next, 'new-root', 789), registry, store), /outside its installed trust window/);
  await assert.rejects(verifyReleaseWithInstalledRoots(signed(old, 'old-root', 801), registry, store), /outside its installed trust window/);
  await assert.rejects(verifyReleaseWithInstalledRoots(signed(old, 'unknown-root', 795), registry, store), /Untrusted release key/);
  await assert.rejects(verifyReleaseWithInstalledRoots(signed(old, 'old-root', 795, 795, {kind: 'cli'}), registry, store), /Wrong release target/);
  await assert.rejects(verifyReleaseWithInstalledRoots(signed(old, 'old-root', 795, 795, {channel: 'beta'}), registry, store), /Wrong release target/);
  const altered = Buffer.from(signed(old, 'old-root', 795));
  altered[altered.length - 1] ^= 1;
  await assert.rejects(verifyReleaseWithInstalledRoots(altered, registry, store), /Invalid release signature/);
});

test('malformed registries and missing or corrupt floor records fail closed', async () => {
  assert.throws(() => parseInstalledReleaseRoots({...installed, format: 'unknown'}), /Unknown release root registry format/);
  assert.throws(() => parseInstalledReleaseRoots({...installed, extra: true}), /Invalid release root registry/);
  assert.throws(() => parseInstalledReleaseRoots({...installed, roots: [installed.roots[0],
    {...installed.roots[1], fromSequence: 801}]}), /must overlap/);
  assert.throws(() => parseInstalledReleaseRoots({...installed, roots: [installed.roots[0],
    {...installed.roots[1], id: 'old-root'}]}), /Invalid release root ID/);
  assert.throws(() => parseInstalledReleaseRoots({...installed, roots: [installed.roots[0],
    {...installed.roots[1], spki: installed.roots[0].spki}]}), /distinct keys/);
  assert.throws(() => parseInstalledReleaseRoots({...installed, roots: [installed.roots[0],
    {...installed.roots[1], spki: spki(generateKeyPairSync('ed25519').publicKey)}]}), /ML-DSA-65/);
  const registry = parseInstalledReleaseRoots(installed);
  assert.throws(() => effectiveReleaseFloor(registry, [{format: 'aux-pq-release-floor-v1', kind: 'mac',
    channel: 'stable', sequence: 795, build: 795, epoch: 3}]), /older than the floor/);
  await assert.rejects(verifyReleaseWithInstalledRoots(signed(old, 'old-root', 795), registry,
    new Records([{format: 'aux-pq-release-floor-v1', kind: 'mac', channel: 'beta',
      sequence: 795, build: 795, epoch: 1}])), /Wrong release floor record/);
});

test('a floor write must be visible; unverified decisions cannot advance it', async () => {
  const registry = parseInstalledReleaseRoots(installed);
  const store = new Records();
  const decision = await verifyReleaseWithInstalledRoots(signed(next, 'new-root', 795), registry, store);
  await assert.rejects(recordAcceptedReleaseFloor(store, {...decision}), /not verified/);
  await assert.rejects(recordAcceptedReleaseFloor({readAll: () => [], appendIfCurrent: (_row, check) => check([])}, decision), /not durably recorded/);
  assert.deepEqual(await store.readAll(), []);
  await assert.rejects(recordAcceptedReleaseFloor({readAll: () => [], appendIfCurrent: () => {throw new Error('Keychain unavailable');}}, decision), /Keychain unavailable/);
});

test('a decision verified before rotation cannot commit after the new-root floor', async () => {
  const registry = parseInstalledReleaseRoots(installed);
  const store = new Records();
  const stale = await verifyReleaseWithInstalledRoots(signed(old, 'old-root', 796), registry, store);
  const promoted = await verifyReleaseWithInstalledRoots(signed(next, 'new-root', 795), registry, store);
  await recordAcceptedReleaseFloor(store, promoted);
  await assert.rejects(recordAcceptedReleaseFloor(store, stale), /Release decision is stale/);
  assert.equal((await store.readAll()).length, 1);
});

test('roots parse on Node 24.7 to 24.14, which has ML-DSA but no raw-public export', async t => {
  const publicKeys = Object.getPrototypeOf(old.publicKey);
  const exportKey = publicKeys.export;
  t.mock.method(publicKeys, 'export', function (options) {
    if (options?.format === 'raw-public') throw new TypeError('Invalid format raw-public (Node before 24.15)');
    return exportKey.call(this, options);
  });
  assert.throws(() => next.publicKey.export({format: 'raw-public'}), /before 24\.15/);
  const registry = parseInstalledReleaseRoots(installed);
  const raw = installedReleaseRootMaterial(registry).map(root => root.rawPublicKey);
  assert.deepEqual(raw, [old, next].map(key => key.publicKey.export({format: 'der', type: 'spki'}).subarray(22)));
  assert.ok(raw.every(key => key.length === 1952));
  await verifyReleaseWithInstalledRoots(signed(old, 'old-root', 795), registry, new Records());
  const ed25519 = generateKeyPairSync('ed25519').publicKey;
  assert.throws(() => parseInstalledReleaseRoots({...installed, roots: [{...installed.roots[0], spki: spki(ed25519)}, installed.roots[1]]}),
    /must be ML-DSA-65/);
});
