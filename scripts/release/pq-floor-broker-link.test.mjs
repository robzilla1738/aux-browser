import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {generateKeyPairSync} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {buildPqFloorBroker} from './pq-floor-broker-build.mjs';

const include = process.env.AUX_PQ_BORINGSSL_INCLUDE;
const library = process.env.AUX_PQ_BORINGSSL_CRYPTO;

test('a complete macOS 15 broker bundle is built from explicit public inputs',
  {skip: process.platform !== 'darwin' || !include || !library}, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'aux-pq-broker-link-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    const roots = join(directory, 'roots.json');
    const {publicKey} = generateKeyPairSync('ml-dsa-65');
    writeFileSync(roots, JSON.stringify({format: 'aux-pq-release-roots-v1',
      generation: 1, kind: 'mac', channel: 'stable',
      minimumSequence: 760, minimumBuild: 760, minimumEpoch: 1,
      roots: [{id: 'fixture-root', epoch: 1, fromSequence: 760,
        throughSequence: null,
        spki: publicKey.export({format: 'der', type: 'spki'}).toString('base64')}]}));
    const work = join(directory, 'work');
    const output = join(directory, 'AuxPqFloorBroker.xpc');
    const args = {roots, include, crypto: library, origin: 'https://withaux.com',
      build: 760, version: '1.0.0', team: 'ABCDE12345', work, output};
    const result = await buildPqFloorBroker(args);
    assert.equal(result.output, output);
    const executable = join(output, 'Contents/MacOS/AuxPqFloorBroker');
    assert.ok(statSync(executable).size > 0);
    const build = execFileSync('vtool', ['-show-build', executable], {encoding: 'utf8'});
    assert.match(build, /minos 15\.0/);
    const plist = execFileSync('plutil', ['-extract', 'CFBundleIdentifier', 'raw',
      join(output, 'Contents/Info.plist')], {encoding: 'utf8'}).trim();
    assert.equal(plist, 'dev.aux.browser.pq-floor-broker');
    assert.equal(execFileSync('plutil', ['-extract', 'CFBundlePackageType', 'raw',
      join(output, 'Contents/Info.plist')], {encoding: 'utf8'}).trim(), 'XPC!');
    assert.equal(execFileSync('plutil', ['-extract', 'XPCService.ServiceType', 'raw',
      join(output, 'Contents/Info.plist')], {encoding: 'utf8'}).trim(), 'Application');
    assert.equal(JSON.parse(readFileSync(join(work, 'receipt.json'), 'utf8')).executableSha256,
      result.receipt.executableSha256);
    assert.equal(result.receipt.boringsslSourceRevision,
      'ea9f3a34c3977144c45d272be81842fd891a0bdb');
    assert.equal(result.receipt.team, 'ABCDE12345');
    await assert.rejects(buildPqFloorBroker(args), /separate new directories/);
    await assert.rejects(buildPqFloorBroker({...args, team: 'not-a-team',
      work: join(directory, 'team-work'), output: join(directory, 'team.xpc')}), /signing team/);
    await assert.rejects(buildPqFloorBroker({...args, origin: 'http://withaux.com',
      work: join(directory, 'bad-work'), output: join(directory, 'bad.xpc')}),
    /frozen release origin/);
    const thin = join(directory, 'thin.a');
    writeFileSync(thin, '!<thin>\n');
    await assert.rejects(buildPqFloorBroker({...args, crypto: thin,
      work: join(directory, 'thin-work'), output: join(directory, 'thin.xpc')}),
    /regular BoringSSL archive/);
  });
