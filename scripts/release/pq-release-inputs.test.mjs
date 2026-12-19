import assert from 'node:assert/strict';
import {test} from 'node:test';
import {cliReleaseNumber, readReleaseInputs, releaseRegistry, syntheticFixtureInputs} from './pq-release-inputs.mjs';
import {parseInstalledReleaseRoots} from './pq-release-trust.mjs';

test('one input file yields the Mac and CLI registries with the same root key', () => {
  const {inputs} = syntheticFixtureInputs();
  const mac = releaseRegistry(inputs, 'mac'), cli = releaseRegistry(inputs, 'cli');
  assert.equal(parseInstalledReleaseRoots(mac).kind, 'mac');
  assert.equal(parseInstalledReleaseRoots(cli).kind, 'cli');
  assert.equal(mac.roots[0].spki, cli.roots[0].spki);
  assert.match(mac.roots[0].id, /^synthetic-fixture-/);
  assert.throws(() => releaseRegistry({...inputs, purpose: 'test'}, 'mac'), /Invalid release root inputs/);
  assert.throws(() => releaseRegistry(inputs, 'ios'), /No ios release roots/);
});

test('the checked-in production inputs pin the release root; inputs without it refuse every build', () => {
  const production = readReleaseInputs();
  assert.equal(production.purpose, 'production');
  assert.equal(releaseRegistry(production, 'mac').minimumBuild, 768);
  assert.equal(releaseRegistry(production, 'cli').minimumSequence, cliReleaseNumber('1.4.0'));
  const unset = {...production, keys: {'aux-release-root-1': 'UNSET: base64 DER SPKI of the offline ML-DSA-65 release root (see pq-release-trust.md)'}};
  for (const kind of ['mac', 'cli']) {
    assert.throws(() => releaseRegistry(unset, kind), /has no public key: set it in .*pq-release-roots\.json/);
  }
  const {inputs} = syntheticFixtureInputs();
  const ready = {...production, keys: {'aux-release-root-1': inputs.keys['synthetic-fixture-root']}};
  assert.equal(releaseRegistry(ready, 'mac').minimumBuild, 768);
  assert.equal(releaseRegistry(ready, 'cli').minimumSequence, cliReleaseNumber('1.4.0'));
});

test('portable CLI versions order as release numbers', () => {
  assert.equal(cliReleaseNumber('1.4.0'), 1004000);
  assert.ok(cliReleaseNumber('1.10.0') > cliReleaseNumber('1.9.99'));
  for (const bad of ['1.4', '01.4.0', '1.4.0-beta', '1.1000.0']) assert.throws(() => cliReleaseNumber(bad));
});
