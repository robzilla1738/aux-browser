import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {test} from 'node:test';
import {encodeReleaseBundle, encodeReleaseManifest, signReleaseManifest} from './pq-manifest.mjs';

const include = process.env.AUX_PQ_BORINGSSL_INCLUDE;
const library = process.env.AUX_PQ_BORINGSSL_CRYPTO;

test('macOS 15 targeted BoringSSL verifier accepts only the signed feed and archive', {skip: !include || !library}, t => {
  const dir = mkdtempSync(join(tmpdir(), 'aux-pq-native-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const binary = join(dir, 'verify');
  execFileSync('clang++', ['-std=c++17', '-Wall', '-Wextra', '-Werror', '-mmacosx-version-min=15.0',
    '-I', include, resolve('scripts/release/pq-native-verifier.cc'),
    resolve('scripts/release/pq-native-verifier-test.cc'), library, '-o', binary]);
  const {privateKey, publicKey} = generateKeyPairSync('ml-dsa-65');
  const successor = generateKeyPairSync('ml-dsa-65');
  const feed = Buffer.from('<rss>signed update</rss>');
  const archive = Buffer.alloc(150000);
  for (let i = 0; i < archive.length; i++) archive[i] = i % 251;
  const artifact = (name, bytes) => ({name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex')});
  const manifest = encodeReleaseManifest({keyId: 'fixture-root', sequence: 760, kind: 'mac', channel: 'stable',
    version: '1.0.0', build: 760, artifacts: [artifact('appcast.xml', feed), artifact('Aux-760.zip', archive)]});
  const bundle = encodeReleaseBundle(manifest, signReleaseManifest(manifest, privateKey));
  const paths = {
    key: join(dir, 'root.raw'), successor: join(dir, 'successor.raw'), bundle: join(dir, 'release.pq'),
    feed: join(dir, 'appcast.xml'), archive: join(dir, 'Aux-760.zip'),
  };
  writeFileSync(paths.key, publicKey.export({format: 'raw-public'}));
  writeFileSync(paths.successor, successor.publicKey.export({format: 'raw-public'}));
  writeFileSync(paths.bundle, bundle);
  writeFileSync(paths.feed, feed);
  writeFileSync(paths.archive, archive);
  const check = (kind, path, name, overrides = {}) => spawnSync(binary, [kind,
    overrides.key ?? paths.key, overrides.successor ?? paths.successor,
    overrides.bundle ?? paths.bundle, path, overrides.channel ?? 'stable',
    String(overrides.sequence ?? 760), String(overrides.build ?? 760), name,
    String(overrides.selectedBuild ?? (kind.startsWith('feed') ? 0 : 760)),
    overrides.selectedVersion ?? (kind.startsWith('feed') ? '-' : '1.0.0'),
    String(overrides.floorSequence ?? 0), String(overrides.floorBuild ?? 0),
    String(overrides.floorEpoch ?? 0), overrides.floorStatus ?? 'available']).status;
  assert.equal(check('feed', paths.feed, 'appcast.xml'), 0);
  assert.equal(check('feed-bad-format', paths.feed, 'appcast.xml'), 1);
  assert.equal(check('feed-bad-generation', paths.feed, 'appcast.xml'), 1);
  assert.equal(check('feed-no-floor', paths.feed, 'appcast.xml'), 1);
  assert.equal(check('archive', paths.archive, 'Aux-760.zip'), 0);
  assert.equal(check('reader', paths.archive, 'Aux-760.zip'), 0);
  assert.equal(check('reader-tamper', paths.archive, 'Aux-760.zip'), 0);
  writeFileSync(paths.archive, archive);
  assert.equal(check('reader-truncate', paths.archive, 'Aux-760.zip'), 0);
  writeFileSync(paths.archive, archive);
  assert.equal(check('reader-reorder', paths.archive, 'Aux-760.zip'), 0);
  writeFileSync(paths.archive, archive);
  assert.equal(check('feed', paths.feed, 'Aux-760.zip'), 1);
  assert.equal(check('archive', paths.archive, 'appcast.xml'), 1);
  assert.equal(check('feed', paths.feed, 'appcast.xml', {sequence: 761}), 1);
  assert.equal(check('feed', paths.feed, 'appcast.xml', {build: 761}), 1);
  assert.equal(check('feed', paths.feed, 'appcast.xml', {channel: 'beta'}), 1);
  assert.equal(check('feed', paths.feed, 'appcast.xml', {floorStatus: 'unavailable'}), 1);
  assert.equal(check('archive', paths.archive, 'Aux-760.zip', {floorStatus: 'unavailable'}), 1);
  assert.equal(check('feed', paths.feed, 'appcast.xml', {floorSequence: 761, floorBuild: 760, floorEpoch: 1}), 1);
  assert.equal(check('feed', paths.feed, 'appcast.xml', {floorSequence: 760, floorBuild: 760, floorEpoch: 2}), 1);
  assert.equal(check('feed', paths.feed, 'appcast.xml', {floorSequence: 760, floorBuild: 0, floorEpoch: 1}), 1);
  assert.equal(check('feed', paths.feed, 'appcast.xml', {floorSequence: 760, floorBuild: 760, floorEpoch: 3}), 1);
  assert.equal(check('archive', paths.archive, 'Aux-760.zip', {selectedBuild: 761}), 1);
  assert.equal(check('archive', paths.archive, 'Aux-760.zip', {selectedVersion: '1.0.1'}), 1);
  assert.equal(check('archive', paths.archive, 'Aux-760.zip', {selectedBuild: 0}), 1);
  assert.equal(check('archive', paths.archive, 'Aux-760.zip', {selectedVersion: '-'}), 1);
  const successorManifest = encodeReleaseManifest({keyId: 'successor-root', sequence: 795,
    kind: 'mac', channel: 'stable', version: '1.0.0', build: 795,
    artifacts: [artifact('appcast.xml', feed), artifact('Aux-760.zip', archive)]});
  const successorBundle = encodeReleaseBundle(successorManifest,
    signReleaseManifest(successorManifest, successor.privateKey));
  const successorPath = join(dir, 'successor.pq');
  writeFileSync(successorPath, successorBundle);
  assert.equal(check('feed', paths.feed, 'appcast.xml', {bundle: successorPath,
    floorSequence: 795, floorBuild: 795, floorEpoch: 2}), 0);
  assert.equal(check('archive', paths.archive, 'Aux-760.zip', {bundle: successorPath,
    selectedBuild: 795, floorSequence: 795, floorBuild: 795, floorEpoch: 2}), 0);
  assert.equal(check('reader-successor', paths.archive, 'Aux-760.zip', {bundle: successorPath,
    selectedBuild: 795, floorSequence: 795, floorBuild: 795, floorEpoch: 2}), 0);
  const oldOverlapManifest = encodeReleaseManifest({keyId: 'fixture-root', sequence: 796,
    kind: 'mac', channel: 'stable', version: '1.0.0', build: 796,
    artifacts: [artifact('appcast.xml', feed)]});
  const oldOverlapPath = join(dir, 'old-overlap.pq');
  writeFileSync(oldOverlapPath, encodeReleaseBundle(oldOverlapManifest,
    signReleaseManifest(oldOverlapManifest, privateKey)));
  assert.equal(check('feed', paths.feed, 'appcast.xml', {bundle: oldOverlapPath}), 0);
  assert.equal(check('feed', paths.feed, 'appcast.xml', {bundle: oldOverlapPath,
    floorSequence: 795, floorBuild: 795, floorEpoch: 2}), 1);
  const expiredManifest = encodeReleaseManifest({keyId: 'fixture-root', sequence: 801,
    kind: 'mac', channel: 'stable', version: '1.0.0', build: 801,
    artifacts: [artifact('appcast.xml', feed)]});
  const expiredPath = join(dir, 'expired.pq');
  writeFileSync(expiredPath, encodeReleaseBundle(expiredManifest,
    signReleaseManifest(expiredManifest, privateKey)));
  assert.equal(check('feed', paths.feed, 'appcast.xml', {bundle: expiredPath}), 1);
  const malformed = Buffer.from(manifest.toString().replace('sequence\t760', 'sequence\t0760'));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(malformed.length);
  writeFileSync(paths.bundle, Buffer.concat([Buffer.from('AUX-PQ-RELEASE-BUNDLE-V1\0'), length, malformed,
    sign(null, Buffer.concat([Buffer.from('Aux release manifest v1\0'), malformed]), privateKey)]));
  assert.equal(check('feed', paths.feed, 'appcast.xml'), 1);
  writeFileSync(paths.bundle, bundle);
  const changed = Buffer.from(bundle);
  changed[changed.length - 1] ^= 1;
  writeFileSync(paths.bundle, changed);
  assert.equal(check('feed', paths.feed, 'appcast.xml'), 1);
  writeFileSync(paths.bundle, bundle);
  writeFileSync(paths.feed, Buffer.from('<rss>forged update</rss>'));
  assert.equal(check('feed', paths.feed, 'appcast.xml'), 1);
  writeFileSync(paths.archive, Buffer.from('forged archive'));
  assert.equal(check('archive', paths.archive, 'Aux-760.zip'), 1);
});
