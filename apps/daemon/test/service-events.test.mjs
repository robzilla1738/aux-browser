import assert from 'node:assert/strict';
import {test} from 'node:test';

const {serviceEventRefreshes} = await import(new URL('../src/lifecycle/service-events.ts', import.meta.url).href);

function setup(remote, stored = {}) {
  const emitted = [], passes = [], routines = [], values = {timezone: 'America/Chicago', experimental: {sync: true}, ...stored};
  const refresh = serviceEventRefreshes({bus: {emit: async (name, data) => void emitted.push([name, data])}}, {
    authenticated: async (_accountId, method, target) => remote[`${method} ${target}`],
    settings: () => ({get: key => values[key], setAsync: async (key, update) => void (values[key] = update(values[key]))}),
    sync: {enabled: () => values.experimental.sync === true, pass: async (accountId, options) => void passes.push([accountId, options])},
    registration: () => ({ikSigKeyFingerprint: 'sha256:aa'}),
    routines: {refreshRoutineTimezone: accountId => void routines.push(['timezone', accountId]), syncRoutines: async (accountId, _current, pushLocal) => void routines.push(['sync', accountId, pushLocal])},
  });
  return {refresh, emitted, passes, values, routines};
}

test('devices: the account\'s devices are fetched and told', async () => {
  const {refresh, emitted} = setup({'GET /auth/devices': {devices: [{id: 'mac-1', ikSigKeyFingerprint: 'sha256:aa'}, {id: 'mac-2', ikSigKeyFingerprint: 'sha256:bb'}]}});
  await refresh.devices(3);
  assert.deepEqual(emitted, [['devices:updated', {accountId: 3, devices: [{id: 'mac-1', isCurrent: true}, {id: 'mac-2', isCurrent: false}]}]]);
});

test('user settings: a new time zone is taken while settings sync is on (the routines\' times follow), then agent files and routines are pulled', async () => {
  const on = setup({'GET /users/settings': {sync: true, timezone: 'Europe/Lisbon'}});
  await on.refresh.userSettings(0);
  assert.deepEqual([on.values.timezone, on.passes, on.routines], ['Europe/Lisbon', [[0, {push: false}]], [['timezone', 0], ['sync', 0, false]]]);
  const off = setup({'GET /users/settings': {sync: true, timezone: 'Europe/Lisbon'}}, {experimental: {sync: true, syncSettings: false}});
  await off.refresh.userSettings(0);
  assert.equal(off.values.timezone, 'America/Chicago', 'settings sync off keeps this Mac\'s time zone');
});

test('user settings: the service\'s sync turned off turns this Mac\'s sync off and pulls nothing', async () => {
  const {refresh, values, passes} = setup({'GET /users/settings': {sync: false}});
  await refresh.userSettings(0);
  assert.deepEqual([values.experimental, passes], [{sync: false}, []]);
});
