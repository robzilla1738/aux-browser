import assert from 'node:assert/strict';
import { createHash, createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { encodeReleaseBundle, encodeReleaseManifest, signReleaseManifest } from '../../scripts/release/pq-manifest.mjs';
import { parseInstalledReleaseRoots } from '../../scripts/release/pq-release-trust.mjs';
import { cliReleaseNumber, releaseRegistry, syntheticFixtureInputs } from '../../scripts/release/pq-release-inputs.mjs';
import { cliFloorStore, installedCliRoots, portableCliArtifactName, preparePortableCliUpdate, recordPreparedPortableCliFloor,
  ReleaseRefusedError,
  updatePortableCli } from './pq-update.mjs';

const keys = generateKeyPairSync('ml-dsa-65');
const successor = generateKeyPairSync('ml-dsa-65');
const payload = Buffer.from('portable Aux CLI fixture');
const name = portableCliArtifactName(process.platform, process.arch, 'node');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const spki = key => key.export({format: 'der', type: 'spki'}).toString('base64');
const roots = (channel = 'stable', first = keys.publicKey) => parseInstalledReleaseRoots({
  format: 'aux-pq-release-roots-v1', generation: 2, kind: 'cli', channel,
  minimumSequence: 760, minimumBuild: 760, minimumEpoch: 1,
  roots: [
    {id: 'fixture-cli-root', epoch: 1, fromSequence: 760, throughSequence: 763, spki: spki(first)},
    {id: 'successor-cli-root', epoch: 2, fromSequence: 761, throughSequence: null, spki: spki(successor.publicKey)},
  ],
});
class FloorStore {
  constructor(records = []) { this.records = records; }
  async readAll() { return this.records.map(record => ({...record})); }
  async appendIfCurrent(record, check) { check(this.records.map(value => ({...value}))); this.records.push({...record}); }
}
const floor = (sequence, build = sequence, epoch = 1) => ({format: 'aux-pq-release-floor-v1',
  kind: 'cli', channel: 'stable', sequence, build, epoch});
const release = (overrides = {}) => ({
  keyId: 'fixture-cli-root', sequence: 761, kind: 'cli', channel: 'stable',
  version: '1.0.0', build: 761,
  artifacts: [{ name, size: payload.length, sha256: digest(payload) }],
  ...overrides,
});
const bundle = (value = release(), privateKey = keys.privateKey) => {
  const bytes = encodeReleaseManifest(value);
  return encodeReleaseBundle(bytes, signReleaseManifest(bytes, privateKey));
};

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'aux-cli-pq-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const artifactPath = join(directory, name);
  const stageParent = join(directory, 'staged');
  writeFileSync(artifactPath, payload);
  return { directory, artifactPath, stageParent };
}

function prepare(paths, options = {}) {
  return preparePortableCliUpdate({
    bundle: bundle(), installedRoots: roots(), floorStore: new FloorStore(), ...paths, ...options,
  });
}

test('signed CLI bytes are staged privately without replacing the live payload', async t => {
  const paths = fixture(t);
  const live = join(paths.directory, 'live-aux.mjs');
  writeFileSync(live, 'installed version');
  const prepared = await prepare(paths);
  assert.equal(prepared.artifactName, name);
  assert.equal(prepared.manifest.kind, 'cli');
  assert.deepEqual(readFileSync(prepared.stagedPath), payload);
  assert.equal(readFileSync(live, 'utf8'), 'installed version');
  assert.equal(lstatSync(prepared.stagingDirectory).mode & 0o777, 0o700);
  assert.equal(lstatSync(prepared.stagedPath).mode & 0o777, 0o600);
  assert.equal(readdirSync(paths.stageParent).length, 1);
});

test('bundle tampering, wrong root, target, channel and rollback are rejected', async t => {
  const paths = fixture(t);
  const changed = Buffer.from(bundle());
  changed[changed.length - 1] ^= 1;
  await assert.rejects(prepare(paths, { bundle: changed }), /Invalid release signature/);
  await assert.rejects(prepare(paths, { installedRoots: roots('stable', generateKeyPairSync('ml-dsa-65').publicKey) }), /Invalid release signature/);
  await assert.rejects(prepare(paths, { bundle: bundle(release({ kind: 'mac' })) }), /Wrong release target/);
  await assert.rejects(prepare(paths, { installedRoots: roots('beta') }), /Wrong release target/);
  await assert.rejects(prepare(paths, { floorStore: new FloorStore([floor(762, 760)]) }), /Release rollback/);
  await assert.rejects(prepare(paths, { floorStore: new FloorStore([floor(760, 762)]) }), /Release rollback/);
  assert.equal(lstatSync(paths.directory).isDirectory(), true);
});

test('a beta bundle is accepted only under the beta policy', async t => {
  const paths = fixture(t);
  const beta = bundle(release({ channel: 'beta' }));
  const prepared = await prepare(paths, { bundle: beta, installedRoots: roots('beta') });
  assert.deepEqual(readFileSync(prepared.stagedPath), payload);
  await assert.rejects(prepare(paths, { bundle: beta }), /Wrong release target/);
});

test('old and new CLI roots overlap, then a persisted new-root floor rejects a stale old decision', async t => {
  const paths = fixture(t);
  const store = new FloorStore();
  const oldPrepared = await prepare(paths, {floorStore: store, bundle: bundle(release({sequence: 762, build: 762}))});
  const newPrepared = await prepare(paths, {floorStore: store, bundle: bundle(release({
    keyId: 'successor-cli-root', sequence: 761, build: 761}), successor.privateKey)});
  assert.deepEqual(await recordPreparedPortableCliFloor(newPrepared, store), {sequence: 761, build: 761, epoch: 2});
  await assert.rejects(recordPreparedPortableCliFloor(oldPrepared, store), /Release decision is stale/);
  await assert.rejects(prepare(paths, {floorStore: store, bundle: bundle(release({sequence: 762, build: 762}))}), /outside its installed trust window/);
  assert.equal((await store.readAll()).length, 1);
});

test('a changed staged CLI cannot advance the rollback floor', async t => {
  const paths = fixture(t);
  const store = new FloorStore();
  const prepared = await prepare(paths, {floorStore: store});
  writeFileSync(prepared.stagedPath, Buffer.from('portable Aux CLI fixturE'));
  await assert.rejects(recordPreparedPortableCliFloor(prepared, store), /Artifact digest mismatch/);
  assert.deepEqual(await store.readAll(), []);
  await assert.rejects(recordPreparedPortableCliFloor({...prepared}, store), /not prepared/);
});

test('artifact name, platform selection, bytes and symlinks are enforced', async t => {
  const paths = fixture(t);
  assert.equal(portableCliArtifactName('linux', 'x64', 'sea'), 'aux-linux-x64');
  assert.equal(portableCliArtifactName('linux', 'arm64', 'sea'), 'aux-linux-arm64');
  assert.equal(portableCliArtifactName('linux', 'arm64', 'node'), 'aux.mjs');
  // Node runs aux.mjs on any machine, an Intel Mac included; only the single-file binary is per platform.
  assert.equal(portableCliArtifactName('darwin', 'x64', 'node'), 'aux.mjs');
  assert.equal(portableCliArtifactName('freebsd', 'riscv64', 'node'), 'aux.mjs');
  assert.throws(() => portableCliArtifactName('darwin', 'arm64', 'sea'), /no portable CLI binary for darwin-arm64/);
  await assert.rejects(prepare(paths, { artifactPath: join(paths.directory, 'wrong-name') }), /Wrong portable CLI artifact name/);
  await assert.rejects(prepare(paths, { bundle: bundle(release({ artifacts: [{ name: 'other.mjs', size: payload.length, sha256: digest(payload) }] })) }), /Artifact absent/);
  writeFileSync(paths.artifactPath, Buffer.from('portable Aux CLI fixturE'));
  await assert.rejects(prepare(paths), /Artifact digest mismatch/);
  rmSync(paths.artifactPath);
  const other = join(paths.directory, 'other');
  writeFileSync(other, payload);
  symlinkSync(other, paths.artifactPath);
  await assert.rejects(prepare(paths), /ELOOP|symbolic link/i);
  assert.equal(readdirSync(paths.directory).filter(entry => entry === 'staged').length, 0);
});

test('staging refuses a symlink or shared parent directory', async t => {
  const paths = fixture(t);
  const shared = join(paths.directory, 'shared');
  mkdirSync(shared);
  symlinkSync(shared, paths.stageParent);
  await assert.rejects(prepare(paths), /staging parent is not private/);
  rmSync(paths.stageParent);
  chmodSync(shared, 0o777);
  await assert.rejects(prepare(paths, {stageParent: shared}), /staging parent is not private/);
});

// aux update: a pinned synthetic root, a served bundle and payload, and the installed aux.mjs it replaces.
const pinned = syntheticFixtureInputs();
const cliRoots = () => parseInstalledReleaseRoots(releaseRegistry(pinned.inputs, 'cli'));
const cliBundle = (version, bytes = payload, privateKey = createPrivateKey(pinned.privateKeyPem)) => bundle({
  keyId: 'synthetic-fixture-root', sequence: cliReleaseNumber(version), kind: 'cli', channel: 'stable',
  version, build: cliReleaseNumber(version), artifacts: [{ name, size: bytes.length, sha256: digest(bytes) }],
}, privateKey);

function installed(t, served) {
  const directory = mkdtempSync(join(tmpdir(), 'aux-cli-update-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const target = join(directory, name);
  writeFileSync(target, 'installed 1.4.0');
  const fetched = [];
  const floorStore = cliFloorStore(join(directory, 'release-floor.jsonl'), work => work());
  const update = (options = {}) => updatePortableCli({ base: 'https://cli.test', target, version: '1.4.0',
    runtime: 'node', floorStore, installedRoots: cliRoots(), check: async () => {}, ...options,
    fetchImpl: async url => {
      fetched.push(url.slice('https://cli.test/'.length));
      const body = served[url.slice('https://cli.test/'.length)];
      return body ? new Response(body) : new Response('missing', { status: 404 });
    } });
  return { directory, target, fetched, floorStore, update };
}

test('aux update installs a newer signed CLI, records its floor, then finds itself up to date', async t => {
  const cli = installed(t, { [`${name}.aux-pq`]: cliBundle('1.4.1'), [name]: payload });
  assert.deepEqual(await cli.update(), { from: '1.4.0', to: '1.4.1', updated: true });
  assert.deepEqual(readFileSync(cli.target), payload);
  assert.equal(lstatSync(cli.target).mode & 0o777, 0o644);
  assert.deepEqual((await cli.floorStore.readAll()).map(record => record.sequence), [1004001]);
  assert.deepEqual(readdirSync(cli.directory).sort(), [name, 'release-floor.jsonl']);
  cli.fetched.length = 0;
  assert.deepEqual(await cli.update({ version: '1.4.1' }), { from: '1.4.1', to: '1.4.1', updated: false });
  assert.deepEqual(cli.fetched, [`${name}.aux-pq`]);
});

test('aux update refuses forged, substituted, rolled-back and unrunnable releases and leaves aux as it was', async t => {
  const forged = cliBundle('1.4.1', payload, generateKeyPairSync('ml-dsa-65').privateKey);
  // [served, options, error, refused]: only a refusal of the release itself is a ReleaseRefusedError (install.sh stops on it).
  const cases = [
    [{ [`${name}.aux-pq`]: forged, [name]: payload }, {}, /Invalid release signature/, true],
    [{ [`${name}.aux-pq`]: cliBundle('1.4.1'), [name]: Buffer.from('portable Aux CLI fixturE') }, {}, /digest mismatch/, true],
    [{ [`${name}.aux-pq`]: cliBundle('1.4.1'), [name]: Buffer.concat([payload, payload]) }, {}, /larger than its signed size/, true],
    [{ [`${name}.aux-pq`]: cliBundle('1.4.0'), [name]: payload }, { version: '1.4.2' }, /Release rollback/, true],
    [{ [`${name}.aux-pq`]: cliBundle('1.4.1') }, {}, /could not download/, false],
    [{ [name]: payload }, {}, /could not download/, false],
    [{ [`${name}.aux-pq`]: cliBundle('1.4.1'), [name]: payload },
      { check: async () => { throw new Error('the new CLI reports nothing'); } }, /reports nothing/, false],
  ];
  for (const [served, options, error, refused] of cases) {
    const cli = installed(t, served);
    await assert.rejects(cli.update(options), thrown => error.test(thrown.message) && (thrown instanceof ReleaseRefusedError) === refused);
    assert.equal(readFileSync(cli.target, 'utf8'), 'installed 1.4.0');
    assert.deepEqual(await cli.floorStore.readAll(), []);
    assert.deepEqual(readdirSync(cli.directory), [name]);
  }
  const cli = installed(t, { [`${name}.aux-pq`]: cliBundle('1.4.2'), [name]: payload });
  await cli.update();
  writeFileSync(cli.target, 'installed 1.4.0');
  // The floor outlives a reinstall: once 1.4.2 was accepted, a signed 1.4.1 is a rollback.
  await assert.rejects(installed(t, { [`${name}.aux-pq`]: cliBundle('1.4.1') }).update({ floorStore: cli.floorStore }),
    ReleaseRefusedError);
});

test('an append that never completed is ignored and overwritten; a complete bad record still refuses', async t => {
  const cli = installed(t, { [`${name}.aux-pq`]: cliBundle('1.4.1'), [name]: payload });
  const file = join(cli.directory, 'release-floor.jsonl');
  const record = JSON.stringify(floor(1004000));
  writeFileSync(file, `${record}\n${record.slice(0, 20)}`);
  assert.deepEqual((await cli.floorStore.readAll()).map(entry => entry.sequence), [1004000]);
  await cli.update();
  assert.deepEqual(readFileSync(file, 'utf8').split('\n').map(line => line && JSON.parse(line).sequence), [1004000, 1004001, '']);
  writeFileSync(file, `${record}\n{"format":\n`);
  await assert.rejects(cli.floorStore.readAll(), SyntaxError);
  await assert.rejects(installed(t, { [`${name}.aux-pq`]: cliBundle('1.4.2'), [name]: payload }).update({ floorStore: cli.floorStore }),
    thrown => thrown instanceof SyntaxError);
});

test('the CLI pins the production release root', () => {
  const roots = installedCliRoots();
  assert.equal(roots.kind, 'cli');
  assert.deepEqual(roots.roots.map(root => root.id), ['aux-release-root-1']);
});
