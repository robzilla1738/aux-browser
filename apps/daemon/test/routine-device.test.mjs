import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon();
after(() => server.close());

test('the routine device and time zone are made at bootstrap, before anything asks for routines', async () => {
  const settings = (await (await server.running.api()).bindings()).settings(0);
  for (let tries = 0; settings.get('routineDeviceId') === undefined && tries < 100; tries++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.match(String(settings.get('routineDeviceId')), /^local:[0-9a-f-]{36}$/);
  assert.equal(typeof settings.get('timezone'), 'string');
});
