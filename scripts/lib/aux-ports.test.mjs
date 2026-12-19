import test from 'node:test';
import assert from 'node:assert/strict';
import {auxPorts, daemonOrigin, isDevelopmentBuild} from './aux-ports.mjs';

test('a build is a release build unless it was made as a development one, and each has its own ports', () => {
  assert.deepEqual([isDevelopmentBuild({}), isDevelopmentBuild({AUX_DEVELOPMENT_BUILD: '1'})], [false, true]);
  for (const value of ['', '0', 'true']) assert.throws(() => isDevelopmentBuild({AUX_DEVELOPMENT_BUILD: value}), /1 or unset/);
  assert.deepEqual(auxPorts(false), {daemon: 21520, browserCdp: 45203});
  assert.deepEqual(auxPorts(true), {daemon: 21620, browserCdp: 45303});
  assert.deepEqual([daemonOrigin(false), daemonOrigin(true)], ['http://127.0.0.1:21520', 'http://127.0.0.1:21620']);
});
