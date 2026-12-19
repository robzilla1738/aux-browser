import {execFileSync} from 'node:child_process';
import {generateKeyPairSync} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {test} from 'node:test';
import {writePqTrustHeader} from './pq-trust-header.mjs';

test('the broker service compiles for the macOS 15 floor with a generated release root',
  {skip: process.platform !== 'darwin'}, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'aux-pq-broker-service-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    const {publicKey} = generateKeyPairSync('ml-dsa-65');
    const roots = join(directory, 'roots.json');
    writeFileSync(roots, JSON.stringify({format: 'aux-pq-release-roots-v1', generation: 1,
      kind: 'mac', channel: 'stable', minimumSequence: 760, minimumBuild: 760, minimumEpoch: 1,
      roots: [{id: 'fixture-root', epoch: 1, fromSequence: 760, throughSequence: null,
        spki: publicKey.export({format: 'der', type: 'spki'}).toString('base64')}]}));
    await writePqTrustHeader(roots, join(directory, 'AuxPqReleaseTrust.h'));
    execFileSync('clang++', ['-std=c++17', '-fobjc-arc', '-Wall', '-Wextra', '-Werror',
      '-mmacosx-version-min=15.0', '-fsyntax-only', '-I', directory,
      '-I', resolve('scripts/release'), '-DAUX_PQ_RELEASE_ORIGIN="https://withaux.com"',
      resolve('scripts/release/pq-floor-broker-service.mm')]);
  });
