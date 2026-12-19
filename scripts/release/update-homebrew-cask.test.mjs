import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {updateCask} from './update-homebrew-cask.mjs';

const cask = readFileSync(new URL('../../packaging/homebrew/Casks/aux.rb', import.meta.url), 'utf8');
const sha256 = 'ab'.repeat(32);
const release = {version: '1.0.0', build: '900', url: 'https://withaux.com/downloads/Aux-1.0.0-900.dmg', sha256};

test('a release sets the version,build pair and the DMG digest and stays idempotent', () => {
  const next = updateCask(cask, release);
  assert.ok(next.includes('version "1.0.0,900"'));
  assert.ok(next.includes(`sha256 "${sha256}"`));
  assert.equal(updateCask(next, release), next);
  assert.equal(updateCask(cask, {...release, build: 900, sha256: sha256.toUpperCase()}), next);
});

test('refuses another download, a bad digest, or a malformed build', () => {
  assert.throws(() => updateCask(cask, {...release, url: 'https://withaux.com/downloads/Aux-1.0.0-899.dmg'}), /download URL/);
  assert.throws(() => updateCask(cask, {...release, sha256: 'bad'}), /SHA-256/);
  assert.throws(() => updateCask(cask, {...release, build: '#{1}'}), /build number/);
});

test('no partial refresh of a malformed cask', () => {
  assert.throws(() => updateCask(cask.replace('sha256', '# sha256'), release), /one sha256/);
  assert.throws(() => updateCask(cask + cask, release), /one version/);
});
