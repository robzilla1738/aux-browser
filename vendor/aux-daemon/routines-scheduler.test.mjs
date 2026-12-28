// The scheduler advances a due routine before deciding whether this occurrence can run:
// an archived parent skips the run without making every later 30-second tick due again.
import assert from 'node:assert/strict';
import test from 'node:test';
import {create as createStore} from './stores/routines.mjs';

const DEVICE = 'local:test-device';
function fixture(parent, {started, ok} = {}) {
  const rows = new Map(), runs = [];
  const query = {
    get: () => [...rows.values()][0],
    all: () => [...rows.values()],
  };
  const sessions = {};
  const db = {
    select: () => ({from: table => ({where: conditions => table === sessions ? {
      get: () => started && conditions[0] === due.id && conditions[1] === 'scheduled:' + due.nextRunAt.toISOString() ? {id: 'run'} : undefined,
    } : query})}),
    update: () => ({set: changes => ({where: id => ({run: () => rows.set(id, {...rows.get(id), ...changes})})})}),
  };
  const store = createStore({stateDb: () => db, stores: {routines: {
    tables: {RoutineTable: {id: 'id'}, SessionTable: sessions}, operators: {eq: (_column, value) => value, and: (...conditions) => conditions},
    settings: () => ({get: key => key === 'routineDeviceId' ? DEVICE : key === 'timezone' ? 'UTC' : undefined}),
    routineSchema: {parse: row => row}, EventBus: {emit() {}}, AccountRegistry: {getAll: () => ({accounts: []})},
    SessionStore: {get: () => parent}, logger: {warn() {}},
    getNextRunAt: () => new Date('2026-11-20T15:00:00.000Z'), runRoutine: async (...args) => { runs.push(args); return ok; },
  }}});
  return {store, rows, runs};
}
const due = {
  id: 'routine', name: 'Water', prompt: 'Water.', rrule: 'rule', type: 'child', status: 'active', environment: 'device', deviceId: DEVICE,
  parentSessionId: 'parent', nextRunAt: new Date('2026-11-19T15:00:00.000Z'), metadata: {},
};

test('a due child routine whose parent is archived advances and does not run', async () => {
  const {store, rows, runs} = fixture({id: 'parent', archivedAt: new Date()});
  rows.set(due.id, {...due});
  await store.runDueRoutine(0, rows.get(due.id), new Date('2026-11-19T15:00:30.000Z'));
  assert.equal(rows.get(due.id).nextRunAt, '2026-11-20T15:00:00.000Z');
  assert.equal(rows.get(due.id).status, 'active');
  assert.deepEqual(runs, []);
  assert.deepEqual(rows.get(due.id).metadata.lastSkip, {at: '2026-11-19T15:00:30.000Z', reason: 'archived'});
});

test('a due child routine whose parent is open advances and runs its occurrence', async () => {
  const {store, rows, runs} = fixture({id: 'parent'});
  rows.set(due.id, {...due});
  await store.runDueRoutine(0, rows.get(due.id), new Date('2026-11-19T15:00:30.000Z'));
  assert.equal(rows.get(due.id).nextRunAt, '2026-11-20T15:00:00.000Z');
  assert.equal(runs.length, 1);
  assert.equal(runs[0][1].id, due.id);
  assert.deepEqual(runs[0].slice(2, 4), ['2026-11-19T15:00:00.000Z', 'scheduled']);
});

test('a routine rescheduled after the due list was read waits for its new occurrence', async () => {
  const {store, rows, runs} = fixture({id: 'parent'});
  const nextRunAt = '2026-11-19T16:00:00.000Z';
  rows.set(due.id, {...due, nextRunAt});
  await store.runDueRoutine(0, due, new Date('2026-11-19T15:00:30.000Z'));
  assert.equal(rows.get(due.id).nextRunAt, nextRunAt);
  assert.deepEqual(runs, []);
});

test('a failed Fast Action has a run, an unavailable target does not', async () => {
  for (const started of [true, false]) {
    const {store, rows} = fixture({id: 'parent'}, {started, ok: false});
    rows.set(due.id, {...due});
    await store.runDueRoutine(0, due, new Date('2026-11-19T15:00:30.000Z'));
    assert.equal(rows.get(due.id).metadata.lastSkip?.reason, started ? undefined : 'unavailable');
  }
});
