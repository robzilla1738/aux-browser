import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {generateKeyPairSync} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {test} from 'node:test';
import {preparePqSparkle, verifyPqSparklePreparation} from './pq-sparkle-prepare.mjs';

test('preparation pins the source and applies the native gate only in a new clone', {skip: !process.env.AUX_SPARKLE_SOURCE}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aux-pq-sparkle-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const source = process.env.AUX_SPARKLE_SOURCE, target = join(dir, 'prepared');
  const {publicKey} = generateKeyPairSync('ml-dsa-65');
  const successor = generateKeyPairSync('ml-dsa-65');
  const roots = join(dir, 'roots.json');
  writeFileSync(roots, JSON.stringify({format: 'aux-pq-release-roots-v1', generation: 2,
    kind: 'mac', channel: 'stable', minimumSequence: 760, minimumBuild: 760, minimumEpoch: 1,
    roots: [{id: 'fixture-root', epoch: 1, fromSequence: 760, throughSequence: 800,
      spki: publicKey.export({format: 'der', type: 'spki'}).toString('base64')},
    {id: 'successor-root', epoch: 2, fromSequence: 790, throughSequence: null,
      spki: successor.publicKey.export({format: 'der', type: 'spki'}).toString('base64')}]}));
  await preparePqSparkle(source, target, roots);
  assert.equal(execFileSync('git', ['-C', target, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).trim(),
    'eef1a539a373c1f1a320624b1130fc5de7b2e100');
  assert.match(readFileSync(join(target, 'Sparkle/SUAppcastDriver.m'), 'utf8'), /AuxPqVerifyFeed/);
  assert.match(readFileSync(join(target, 'Sparkle/SUAppcastDriver.m'), 'utf8'), /AuxPqFeedStaticFloorReader/);
  assert.match(readFileSync(join(target, 'Sparkle/SUAppcastDriver.m'), 'utf8'), /setAuxPqVerifiedFeedBody:auxPqBody bundle:auxPqBundle/);
  assert.match(readFileSync(join(target, 'Autoupdate/AppInstaller.m'), 'utf8'), /AuxPqOpenArchiveReader/);
  assert.match(readFileSync(join(target, 'Autoupdate/AppInstaller.m'), 'utf8'), /_auxPqSelectedURL = installationData\.auxPqSelectedURL/);
  const installer = readFileSync(join(target, 'Autoupdate/AppInstaller.m'), 'utf8');
  assert.match(installer, /AuxPqBrokerAuthorizeArchive\(/);
  assert.match(installer, /\[self releaseAuxPqBroker\]/);
  const project = readFileSync(join(target, 'Sparkle.xcodeproj/project.pbxproj'), 'utf8');
  assert.match(project, /pq-broker-client\.m in Sources/);
  assert.match(project, /pq-broker-identity\.m in Sources/);
  assert.equal((project.match(/pq-native-verifier\.cc in Sources/g) ?? []).length, 4);
  assert.equal((project.match(/AUX_PQ_BORINGSSL_CRYPTO/g) ?? []).length, 6);
  assert.match(readFileSync(join(target, 'pq-native-verifier.cc'), 'utf8'), /AuxPqOpenArchiveReader/);
  execFileSync('plutil', ['-lint', join(target, 'Sparkle.xcodeproj/project.pbxproj')]);
  execFileSync('clang', ['-fobjc-arc', '-mmacosx-version-min=15.0', '-fsyntax-only', '-DAUX_SIGNING_TEAM="ABCDE12345"',
    '-I', target, join(target, 'pq-broker-client.m'), join(target, 'pq-broker-identity.m')]);
  execFileSync('clang', ['-fobjc-arc', '-mmacosx-version-min=15.0', '-fsyntax-only',
    '-DSPU_OBJC_DIRECT_MEMBERS=', '-DSPU_OBJC_DIRECT=',
    '-DSPARKLE_BUILD_LEGACY_DSA_SUPPORT=0', '-DSPARKLE_BUILD_PACKAGE_SUPPORT=0',
    '-DSPARKLE_BUNDLE_IDENTIFIER="org.sparkle-project.Sparkle"',
    '-I', target, '-I', join(target, 'Autoupdate'), '-I', join(target, 'Sparkle'),
    '-I', join(target, 'InstallerConnection'),
    '-I', join(target, 'Sparkle/InstallerProgress'),
    join(target, 'Autoupdate/AppInstaller.m')]);
  assert.match(readFileSync(join(target, 'AuxPqReleaseTrust.h'), 'utf8'), /fixture-root/);
  assert.match(readFileSync(join(target, 'AuxPqReleaseTrust.h'), 'utf8'), /successor-root/);
  const parser = join(dir, 'feed-test');
  execFileSync('clang', ['-fobjc-arc', '-mmacosx-version-min=15.0', '-framework', 'Foundation',
    '-I', join(target, 'Sparkle'), resolve('scripts/release/pq-sparkle-feed-test.m'),
    join(target, 'Sparkle/SPUExtractSignedFeed.m'), '-o', parser]);
  execFileSync(parser);
  const signatures = join(dir, 'signatures-test');
  execFileSync('clang', ['-fobjc-arc', '-mmacosx-version-min=15.0',
    '-DSPU_OBJC_DIRECT_MEMBERS=', '-DSPARKLE_BUILD_LEGACY_DSA_SUPPORT=0',
    '-framework', 'Foundation', '-I', join(target, 'Sparkle'),
    resolve('scripts/release/pq-sparkle-signatures-test.m'),
    join(target, 'Sparkle/SUSignatures.m'), '-o', signatures]);
  execFileSync(signatures);
  const input = join(dir, 'installation-input-test');
  execFileSync('clang', ['-fobjc-arc', '-mmacosx-version-min=15.0',
    '-DSPU_OBJC_DIRECT_MEMBERS=', '-DSPARKLE_BUILD_LEGACY_DSA_SUPPORT=0',
    '-framework', 'Foundation', '-I', join(target, 'Sparkle'),
    '-I', join(target, 'Autoupdate'),
    resolve('scripts/release/pq-sparkle-installation-input-test.m'),
    join(target, 'Sparkle/SUSignatures.m'),
    join(target, 'Autoupdate/SPUInstallationInputData.m'), '-o', input]);
  execFileSync(input);
  await assert.rejects(preparePqSparkle(source, target, roots), /target already exists/);
  const receipt = await verifyPqSparklePreparation(target, roots);
  assert.equal(receipt.format, 'aux-pq-sparkle-preparation-v1');
  assert.ok(receipt.files['Sparkle.xcodeproj/project.pbxproj']);
  const header = join(target, 'pq-native-verifier.h');
  writeFileSync(header, `${readFileSync(header, 'utf8')}\n`);
  await assert.rejects(verifyPqSparklePreparation(target, roots), /prepared file changed/);
});
