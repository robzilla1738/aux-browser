import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {generateKeyPairSync} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {test} from 'node:test';
import {writePqTrustHeader} from './pq-trust-header.mjs';

test('installed root header contains overlapping public roots and a dormant floor reader', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aux-pq-root-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const {publicKey} = generateKeyPairSync('ml-dsa-65');
  const successor = generateKeyPairSync('ml-dsa-65');
  const rootsPath = join(dir, 'roots.json'), headerPath = join(dir, 'AuxPqReleaseTrust.h');
  const registry = {format: 'aux-pq-release-roots-v1', generation: 2, kind: 'mac', channel: 'stable',
    minimumSequence: 760, minimumBuild: 760, minimumEpoch: 1,
    roots: [{id: 'fixture-root', epoch: 1, fromSequence: 760, throughSequence: 800,
      spki: publicKey.export({format: 'der', type: 'spki'}).toString('base64')},
    {id: 'successor-root', epoch: 2, fromSequence: 790, throughSequence: null,
      spki: successor.publicKey.export({format: 'der', type: 'spki'}).toString('base64')}]};
  writeFileSync(rootsPath, JSON.stringify(registry));
  await writePqTrustHeader(rootsPath, headerPath);
  const header = readFileSync(headerPath, 'utf8');
  assert.match(header, /"fixture-root", 1ULL, 760ULL, 800ULL/);
  assert.match(header, /"successor-root", 2ULL, 790ULL, 0ULL/);
  assert.match(header, /"stable", 760ULL, 760ULL, 1ULL/);
  assert.match(header, /AuxPqUnimplementedFloorReader/);
  assert.match(header, /\(void\)out_floor; return 0;/);
  assert.match(header, /AuxPqFeedStaticFloorReader/);
  assert.equal((header.match(/0x[0-9a-f]{2}/g) ?? []).length, 3904);
  assert.equal(header.includes('PRIVATE KEY'), false);
  const probe = join(dir, 'probe.c');
  writeFileSync(probe, '#include "AuxPqReleaseTrust.h"\nint main(void) { AuxPqReleaseFloor floor = {1, 1, 1}; if (!AuxPqFeedStaticFloorReader(0, &floor) || floor.sequence || floor.build || floor.epoch || AuxPqFeedStaticFloorReader(0, 0)) return 1; AuxPqReleaseTrust trust = AuxPqInstalledReleaseTrust(AuxPqFeedStaticFloorReader, 0, 0, 0); return trust.root_count == 2 && trust.format_version == 1 ? 0 : 1; }\n');
  execFileSync('clang', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-mmacosx-version-min=15.0',
    '-I', dir, '-I', resolve('scripts/release'), '-fsyntax-only', probe]);
  await assert.rejects(writePqTrustHeader(rootsPath, headerPath), /EEXIST/);
  writeFileSync(rootsPath, JSON.stringify({...registry, kind: 'cli'}));
  await assert.rejects(writePqTrustHeader(rootsPath, join(dir, 'cli.h')), /Sparkle requires Mac/);
});
