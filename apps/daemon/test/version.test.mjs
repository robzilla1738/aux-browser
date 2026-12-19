import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {loadBundle} from './helpers.mjs';

const bundle = await loadBundle();
const COMPONENT_VERSION = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version;

test('the built daemon reports the app\'s component version, and takes over by it', () => {
  assert.equal(bundle.BUILD_VERSION, COMPONENT_VERSION);
  assert.equal(bundle.readConfig({AUX_HOME: '/tmp/aux-version-test'}, () => undefined).version, COMPONENT_VERSION);
  assert.equal(bundle.compareVersions(COMPONENT_VERSION, COMPONENT_VERSION), 0, 'a daemon of the same version keeps the port');
});
