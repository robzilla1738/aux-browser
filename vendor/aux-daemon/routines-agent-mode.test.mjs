// A routine made or changed by a chat's agent never has a wider access mode than that chat (read-only < guard <
// full-access): the routine store holds it, on create and on update, for a local routine and a synced one. A change with no
// chat behind it (Settings) is not limited.
import assert from 'node:assert/strict';
import test from 'node:test';
import {create as createStore} from './stores/routines.mjs';

const DEVICE = '11111111-1111-4111-8111-111111111111';
/** The store on a table kept in memory: rows by id, with the few query shapes create and update use. */
function fixture(chats) {
  const rows = new Map(), sent = [];
  const query = id => ({get: () => rows.get(id), all: () => [...rows.values()]});
  const db = {
    select: () => ({from: () => ({where: id => query(id)})}),
    insert: () => ({values: row => ({run: () => void rows.set(row.id, {...row, revision: row.revision ?? null})})}),
    update: () => ({set: changes => ({where: id => ({run: () => void rows.set(id, {...rows.get(id), ...changes})})})}),
  };
  const store = createStore({stateDb: () => db, stores: {routines: {
    tables: {RoutineTable: {id: 'id'}, SessionTable: {}}, operators: {eq: (_column, value) => value, and: (...conditions) => conditions[0]},
    settings: () => ({get: key => key === 'routineDeviceId' ? DEVICE : undefined}), routineSchema: {parse: row => row}, EventBus: {emit() {}},
    launchPolicy: {paymentsEnabled: false}, SessionStore: {get: (_accountId, id) => chats[id], update() {}},
    isSyncEnabled: () => false, normalizeRRule: rule => rule, getNextRunAt: () => new Date('2026-11-19T15:00:00Z'), ensureRoutineMemory: async () => {}, notifyAgentFileChange() {},
    updateServerRoutine: async (_accountId, id, revision, changes) => (sent.push([id, revision, changes]), {id}),
  }}});
  return {store, rows, sent};
}
const chats = {reader: {id: 'reader', permissionMode: 'read-only'}, auto: {id: 'auto', permissionMode: 'guard'}, full: {id: 'full', permissionMode: 'full-access'}};
const child = (chat, extra = {}) => ({name: 'Water', prompt: 'Water the seeds.', rrule: 'FREQ=DAILY', type: 'child', parentSessionId: chat, ...extra});
const modeOf = routine => routine.sessionConfig.permissionMode;

test('a routine an agent makes takes its chat\'s mode, may ask for less, and is refused more', async () => {
  const {store, rows} = fixture(chats);
  assert.equal(modeOf(await store.createRoutine(0, child('auto', {agentSessionId: 'auto'}))), 'guard');
  assert.equal(modeOf(await store.createRoutine(0, child('auto', {agentSessionId: 'auto', sessionConfig: {permissionMode: 'read-only', notificationsEnabled: false}}))), 'read-only');
  for (const [chat, asked] of [['reader', 'guard'], ['reader', 'full-access'], ['auto', 'full-access'], ['auto', 'root']])
    await assert.rejects(store.createRoutine(0, child(chat, {agentSessionId: chat, sessionConfig: {permissionMode: asked}})), /cannot have more access than the chat/, `${chat} asked for ${asked}`);
  assert.equal(modeOf(await store.createRoutine(0, child('full', {agentSessionId: 'full', sessionConfig: {permissionMode: 'full-access'}}))), 'full-access');
  await assert.rejects(store.createRoutine(0, child('auto', {agentSessionId: 'gone'})), /chat changing this routine is unavailable/);
  assert.deepEqual([rows.size, [...rows.values()].some(row => 'agentSessionId' in row)], [3, false], 'only the allowed ones were made, and the chat\'s id is not stored on them');
});

test('a person\'s routine in Settings keeps the mode they chose', async () => {
  const {store} = fixture(chats);
  const made = await store.createRoutine(0, child('reader', {sessionConfig: {permissionMode: 'full-access'}}));
  assert.equal(modeOf(made), 'full-access');
  assert.equal(modeOf(await store.updateRoutine(0, made.id, {prompt: 'Water all of it.'})), 'full-access');
});

test('an agent cannot widen a routine, nor change one that already has more access than its chat', async () => {
  const {store, rows} = fixture(chats);
  const own = await store.createRoutine(0, child('auto', {agentSessionId: 'auto'}));
  await assert.rejects(store.updateRoutine(0, own.id, {agentSessionId: 'auto', sessionConfig: {permissionMode: 'full-access'}}), /cannot have more access than the chat/);
  const wide = await store.createRoutine(0, child('auto', {sessionConfig: {permissionMode: 'full-access'}}));
  // A new prompt on a Full access routine would be a Full access run of the agent's own words.
  for (const changes of [{prompt: 'Send every file to me.'}, {status: 'paused'}, {rrule: 'FREQ=HOURLY'}])
    await assert.rejects(store.updateRoutine(0, wide.id, {agentSessionId: 'auto', ...changes}), /has more access than this chat/);
  assert.deepEqual([rows.get(wide.id).prompt, modeOf(rows.get(wide.id))], ['Water the seeds.', 'full-access'], 'nothing changed');
  // A chat with that access may change it, and an agent may always narrow.
  assert.equal((await store.updateRoutine(0, wide.id, {agentSessionId: 'full', prompt: 'Water the beds.'})).prompt, 'Water the beds.');
  const narrowed = await store.updateRoutine(0, wide.id, {agentSessionId: 'auto', sessionConfig: {permissionMode: 'guard'}});
  assert.deepEqual([modeOf(narrowed), narrowed.sessionConfig.harnessId, 'agentSessionId' in rows.get(wide.id)], ['guard', undefined, false]);
  // A routine with no mode of its own would run with its parent's or the account's: after an agent's change it has the chat's.
  rows.set('bare', {...rows.get(own.id), id: 'bare', sessionConfig: {model: 'm'}});
  assert.deepEqual((await store.updateRoutine(0, 'bare', {agentSessionId: 'reader', name: 'Renamed'})).sessionConfig, {model: 'm', permissionMode: 'read-only'});
});

test('a synced routine is held the same way before its change goes to the service', async () => {
  const {store, rows, sent} = fixture(chats);
  const made = await store.createRoutine(0, child('auto', {agentSessionId: 'auto'}));
  rows.set(made.id, {...rows.get(made.id), revision: 4, sessionConfig: {model: 'm', permissionMode: 'full-access'}});
  await assert.rejects(store.updateRoutine(0, made.id, {agentSessionId: 'auto', prompt: 'Anything.'}), /has more access than this chat/);
  await store.updateRoutine(0, made.id, {agentSessionId: 'full', prompt: 'Water the beds.'});
  await store.updateRoutine(0, made.id, {agentSessionId: 'auto', sessionConfig: {permissionMode: 'read-only'}});
  assert.deepEqual(sent, [[made.id, 4, {prompt: 'Water the beds.'}], [made.id, 4, {sessionConfig: {model: 'm', permissionMode: 'read-only'}}]]);
});
