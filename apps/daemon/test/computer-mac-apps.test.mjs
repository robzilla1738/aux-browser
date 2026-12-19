import assert from 'node:assert/strict';
import {test} from 'node:test';

const {macApps} = await import('../src/computer/tools.ts');
const {createMacApps} = await import('../src/aux-modules.ts');

test('opening and bringing an app forward go through daemon.launcher', async () => {
  const ran = [];
  const launcher = (file, args) => {
    ran.push([file, ...args]);
    return {done: Promise.resolve({exitCode: 0, signal: null}), kill() {}};
  };
  const apps = macApps({launcher}, createMacApps);
  await apps.activate('com.apple.TextEdit');
  await apps.open({path: '/System/Applications/TextEdit.app'});
  assert.deepEqual(ran, [['/usr/bin/open', '-b', 'com.apple.TextEdit'], ['/usr/bin/open', '-g', '/System/Applications/TextEdit.app']]);
});

test('a command the launcher reports failed is an error, with what it printed', async () => {
  const launcher = (file, args, {onStderr}) => {
    onStderr(Buffer.from('LSOpenURLsWithRole() failed\n'));
    return {done: Promise.resolve({exitCode: 1, signal: null}), kill() {}};
  };
  await assert.rejects(macApps({launcher}, createMacApps).activate('com.example.none'), /LSOpenURLsWithRole/);
});
