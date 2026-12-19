import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { encodeReleaseBundle, encodeReleaseManifest, openVerifiedReleaseArtifact, parseReleaseManifest, signReleaseManifest, verifyReleaseArtifact, verifyReleaseBundle, verifyReleaseManifest } from './pq-manifest.mjs';

const keys = generateKeyPairSync('ml-dsa-65');
const trust = new Map([['fixture-root', keys.publicKey]]);
const policy = { kind: 'mac', channel: 'stable', minimumSequence: 758, minimumBuild: 758 };
const payload = Buffer.from('Aux release fixture');
const fixture = {
  keyId: 'fixture-root', sequence: 759, kind: 'mac', channel: 'stable', version: '1.0.0', build: 759,
  artifacts: [{ name: 'Aux-759.zip', size: payload.length, sha256: createHash('sha256').update(payload).digest('hex') }],
};

test('a pinned ML-DSA root signs the exact release and artifact bytes', async t => {
  const bytes = encodeReleaseManifest(fixture);
  const signature = signReleaseManifest(bytes, keys.privateKey);
  assert.deepEqual(parseReleaseManifest(bytes), fixture);
  const bundle = encodeReleaseBundle(bytes, signature);
  assert.deepEqual(verifyReleaseBundle(bundle, trust, policy), fixture);
  assert.throws(() => verifyReleaseBundle(bundle.subarray(0, -1), trust, policy), /Invalid release bundle length/);
  const accepted = verifyReleaseManifest(bytes, signature, trust, policy);
  const dir = mkdtempSync(join(tmpdir(), 'aux-pq-manifest-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, fixture.artifacts[0].name);
  writeFileSync(path, payload);
  await assert.rejects(verifyReleaseArtifact(fixture, fixture.artifacts[0].name, path), /Release manifest was not verified/);
  await verifyReleaseArtifact(accepted, fixture.artifacts[0].name, path);
  writeFileSync(path, Buffer.from('Aux release fixture!'));
  await assert.rejects(verifyReleaseArtifact(accepted, fixture.artifacts[0].name, path), /Artifact size mismatch/);
  writeFileSync(path, Buffer.from('Aux release fixturE'));
  await assert.rejects(verifyReleaseArtifact(accepted, fixture.artifacts[0].name, path), /Artifact digest mismatch/);
});

test('verification keeps the original descriptor even if the pathname is replaced', async t => {
  const bytes = encodeReleaseManifest(fixture);
  const accepted = verifyReleaseManifest(bytes, signReleaseManifest(bytes, keys.privateKey), trust, policy);
  const dir = mkdtempSync(join(tmpdir(), 'aux-pq-artifact-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, fixture.artifacts[0].name);
  const link = join(dir, 'link.zip');
  writeFileSync(path, payload);
  symlinkSync(path, link);
  await assert.rejects(openVerifiedReleaseArtifact(accepted, fixture.artifacts[0].name, link), /ELOOP|symbolic link/i);
  const handle = await openVerifiedReleaseArtifact(accepted, fixture.artifacts[0].name, path);
  try {
    renameSync(path, join(dir, 'original.zip'));
    writeFileSync(path, Buffer.alloc(payload.length));
    assert.deepEqual(await handle.readFile(), payload);
  } finally {
    await handle.close();
  }
});

test('substitution, untrusted keys and rollback are refused', () => {
  const bytes = encodeReleaseManifest(fixture);
  const signature = signReleaseManifest(bytes, keys.privateKey);
  assert.throws(() => verifyReleaseManifest(bytes, signature, trust, { ...policy, minimumSequence: 760 }), /Release rollback/);
  assert.throws(() => verifyReleaseManifest(bytes, signature, trust, { ...policy, minimumBuild: 760 }), /Release rollback/);
  assert.throws(() => verifyReleaseManifest(bytes, signature, trust, { ...policy, channel: 'beta' }), /Wrong release target/);
  assert.throws(() => verifyReleaseManifest(bytes, signature, new Map(), policy), /Untrusted release key/);
  assert.throws(() => verifyReleaseManifest(bytes, Buffer.alloc(3309), trust, policy), /Invalid release signature/);
  assert.throws(() => verifyReleaseManifest(encodeReleaseManifest({ ...fixture, build: 760 }), signature, trust, policy), /Invalid release signature/);
  assert.throws(() => verifyReleaseManifest(encodeReleaseManifest({ ...fixture, artifacts: [{ ...fixture.artifacts[0], sha256: '0'.repeat(64) }] }), signature, trust, policy), /Invalid release signature/);
});

test('the signed format has one canonical spelling', () => {
  const bytes = encodeReleaseManifest(fixture);
  assert.throws(() => parseReleaseManifest(Buffer.from(bytes.toString().replace('sequence\t759', 'sequence\t0759'))), /Invalid manifest sequence/);
  assert.throws(() => parseReleaseManifest(Buffer.from(bytes.toString().replace('end\n', 'end\r\n'))), /Invalid manifest format/);
  assert.throws(() => encodeReleaseManifest({ ...fixture, artifacts: [...fixture.artifacts, fixture.artifacts[0]] }), /Duplicate artifact/);
  assert.throws(() => encodeReleaseManifest({ ...fixture, artifacts: [{ ...fixture.artifacts[0], name: '../Aux.zip' }] }), /Invalid artifact name/);
});
