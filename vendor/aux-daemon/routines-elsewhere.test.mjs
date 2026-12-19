// D4: a routine synced from another Mac is listed read-only, naming the Mac it runs on, and is never
// registered, scheduled or run here. The routine store's elsewhere cache and the routines namespace's list.
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {create as createStore, nextRoutineState} from './stores/routines.mjs';
import {create as createNamespace} from './namespaces/routines.mjs';

const HERE = '11111111-1111-4111-8111-111111111111', THERE = '22222222-2222-4222-8222-222222222222';
const wire = (id, extra = {}) => ({id, type: 'standalone', environment: 'device', deviceId: THERE, revision: 1, appliedRevision: 1, name: `Routine ${id}`,
  prompt: 'Say hello.', rrule: 'DTSTART:20261107T034522\nRRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0', parentSessionId: 'parent', projectId: null, channelId: null,
  status: 'active', nextRunAt: '2026-11-07T15:00:00.000Z', createdAt: '2026-11-07T03:45:22.000Z', updatedAt: '2026-11-07T03:45:22.000Z', ...extra});

function fixture(t, {mode = 'cloud', devices = [{id: THERE, deviceName: 'Studio Mac'}], fail = false} = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'aux-routines-elsewhere-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  let deviceReads = 0;
  const account = {mode, authStatus: 'active'};
  const store = createStore({stateDb: () => { throw Error('the routines table is never touched'); }, stores: {routines: {
    tables: {}, operators: {}, settings: () => ({get: key => key === 'routineDeviceId' ? HERE : undefined}),
    AccountRegistry: {getAccount: () => account}, getAccountRoot: () => root, logger: {warn() {}},
    fetchAuxAPIAuthenticatedRequest: async () => { deviceReads++; if (fail) throw Object.assign(Error('offline'), {status: 503}); return {json: async () => ({devices})}; },
  }}});
  return {store, root, account, reads: () => deviceReads};
}

test('another Mac\'s routine is kept outside the routines table and listed read-only with its Mac', async t => {
  const {store, root, reads} = fixture(t);
  await store.rememberRoutineElsewhere(0, wire('a'));
  await store.rememberRoutineElsewhere(0, wire('b', {name: 'Another'}));
  const listed = store.listRoutinesElsewhere(0);
  assert.deepEqual(listed.map(routine => [routine.id, routine.readOnly, routine.runsOn]), [
    ['b', true, {deviceId: THERE, deviceName: 'Studio Mac'}], ['a', true, {deviceId: THERE, deviceName: 'Studio Mac'}]]);
  assert.equal(reads(), 1, 'device names are read once and reused');
  assert.equal(JSON.parse(readFileSync(path.join(root, 'routines-elsewhere.json'), 'utf8')).version, 1);
});

test('a remote routine without a local parent follows the sealed Space, legacy entries stay home', async t => {
  const {store} = fixture(t);
  await store.rememberRoutineElsewhere(0, wire('a', {parentSessionId: null, metadata: {spaceId: 'office'}}));
  await store.rememberRoutineElsewhere(0, wire('b', {parentSessionId: null}));
  const visible = spaceId => store.listRoutinesElsewhere(0, {spaceId, homeSpaceId: 'home'}).map(row => row.id);
  assert.deepEqual(visible('home'), ['b']);
  assert.deepEqual(visible('office'), ['a']);
  assert.deepEqual(visible('elsewhere'), []);
});

test('this Mac\'s, cloud, deleted and moved routines never list as elsewhere', async t => {
  const {store} = fixture(t);
  await store.rememberRoutineElsewhere(0, wire('cloud', {environment: 'cloud', deviceId: null}));
  await store.rememberRoutineElsewhere(0, wire('local', {deviceId: HERE}));
  await store.rememberRoutineElsewhere(0, wire('gone'));
  await store.rememberRoutineElsewhere(0, wire('gone', {status: 'deleted'}));
  await store.rememberRoutineElsewhere(0, wire('moved'));
  store.forgetRoutineElsewhere(0, 'moved');
  assert.deepEqual(store.listRoutinesElsewhere(0), []);
});

test('an unreachable device list keeps the routine, labelled without a name', async t => {
  const {store} = fixture(t, {fail: true});
  await store.rememberRoutineElsewhere(0, wire('a'));
  assert.deepEqual(store.listRoutinesElsewhere(0)[0].runsOn, {deviceId: THERE, deviceName: null});
});

test('a signed-out account lists nothing from other Macs', async t => {
  const {store, account} = fixture(t);
  await store.rememberRoutineElsewhere(0, wire('a'));
  account.mode = 'local';
  assert.deepEqual(store.listRoutinesElsewhere(0), []);
});

test('the unfiltered list adds them after this Mac\'s routines; a filtered list and run or delete stay this Mac\'s', async () => {
  const here = [{id: 'mine', environment: 'device', deviceId: HERE}], there = [{id: 'theirs', environment: 'device', deviceId: THERE, readOnly: true}];
  const procedure = {input: () => procedure, query: handler => handler, mutation: handler => handler};
  const z = new Proxy(() => z, {get: () => () => z});
  const routes = createNamespace({accountProcedure: procedure, z, routines: {typeSchema: z, createSchema: z, updateSchema: z,
    settings: () => ({get: () => HERE}), list: () => here, elsewhere: () => there, get: () => undefined, detail: () => undefined}});
  assert.deepEqual(await routes.list({ctx: {accountId: 0}, input: {accountId: 0}}), [...here, ...there]);
  for (const filter of [{projectId: null}, {parentSessionId: 'parent'}, {type: 'child'}])
    assert.deepEqual(await routes.list({ctx: {accountId: 0}, input: {accountId: 0, ...filter}}), here, JSON.stringify(filter));
  await assert.rejects(routes.runNow({ctx: {accountId: 0}, input: {accountId: 0, routineId: 'theirs'}}), /Routine not found/);
  await assert.rejects(routes.delete({ctx: {accountId: 0}, input: {accountId: 0, routineId: 'theirs'}}), /Routine not found/);
});

test('D-15: an unchanged routine from another Mac is not written again', async t => {
  const {store, root} = fixture(t);
  await store.rememberRoutineElsewhere(0, wire('a'));
  const file = path.join(root, 'routines-elsewhere.json'), spaced = JSON.stringify(JSON.parse(readFileSync(file, 'utf8')), null, 2);
  writeFileSync(file, spaced);
  await store.rememberRoutineElsewhere(0, wire('a'));
  assert.equal(readFileSync(file, 'utf8'), spaced);
  await store.rememberRoutineElsewhere(0, wire('a', {name: 'Renamed'}));
  assert.notEqual(readFileSync(file, 'utf8'), spaced);
});

test('SM-08: an active routine always has a next run; any other has none', () => {
  const next = new Date(Date.UTC(2026, 10, 9, 15));
  assert.deepEqual(nextRoutineState('active', next), {status: 'active', next});
  assert.deepEqual(nextRoutineState('active', null), {status: 'completed', next: null});
  for (const status of ['paused', 'completed', 'deleted']) assert.deepEqual(nextRoutineState(status, next), {status, next: null});
});
