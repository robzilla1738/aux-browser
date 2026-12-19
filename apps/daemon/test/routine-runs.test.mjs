// Running a routine: routines.runNow makes a run chat for the routine on this Mac, gives it the routine's
// memory page, runs its prompt, and a standalone routine's final answer reaches its parent; a paused routine does not run,
// and one owned by another Mac is refused.
import assert from 'node:assert/strict';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {widgetRoutinePrompt} from '../../shared/widget-routine.ts';
import {REPO, startTestDaemon} from './helpers.mjs';

const cases = await import('./sample-model.mjs');
const server = await startTestDaemon(), api = await server.running.api();
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});
writeFileSync(path.join(server.home, 'control/u/0/models.json'), JSON.stringify(cases.SESSION_MODELS_JSON));
const sql = (text, ...args) => server.running.daemon.data.stateSqlite(0).prepare(text)[/^\s*select/i.test(text) ? 'all' : 'run'](...args);
after(() => server.close());
const model = {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false};

test('runNow: a run chat with the routine\'s name, its memory page, its prompt run, and the final answer told to the parent', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => (await cases.modelServiceStandIn(url, options)) ?? Promise.reject(new Error('network request refused'));
  try {
    const routine = await caller.routines.create({accountId: 0, environment: 'device', name: 'Garden check', prompt: 'Check the garden.', rrule: 'FREQ=DAILY', sessionConfig: {model}});
    assert.equal(await caller.routines.runNow({accountId: 0, routineId: routine.id}), true);
    const [run] = sql('select id, title, parent_id as parentId from sessions where routine_id = ? and parent_id is not null', routine.id);
    assert.equal(run.title, 'Garden check');
    await server.running.daemon.lifecycle.waitForIdle(0, run.id);
    const chat = await caller.sessions.get({accountId: 0, sessionId: run.id});
    const page = path.join(server.home, 'task/u/0/memory/routines', `garden-check-${routine.id}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''), 'MEMORY.md');
    assert.deepEqual([chat.trigger.type, existsSync(page) && readFileSync(page, 'utf8'), chat.permission.files.writableRoots.includes(path.dirname(page))], ['routine', '# Garden check\n', true]);
    assert.equal(JSON.parse(sql('select metadata from routines where id = ?', routine.id)[0].metadata).memoryPath, page);
    // The parent is told once its own turn allows (a queued system message).
    let told;
    for (const deadline = Date.now() + 5000; !told && Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 20)))
      told = (await server.running.daemon.lifecycle.sessions.listAllMessageRows(0, run.parentId)).map(row => row.msg).find(row => row.role === 'system-message' && row.kind === 'routine_notification');
    assert.deepEqual([told?.content, told?.metadata], ['Noted: Check the garden.', {routineId: routine.id, fromSessionId: run.id}]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a background run keeps its creating Space even when a different Space is open', async () => {
  const {chatSpace} = await import('../src/chat-space.ts');
  const address = spaceId => chatSpace(server.running.daemon, 0, JSON.stringify({profileId: 'shared', spaceId, firstSpaceId: 'home', homeSpaceId: 'home'}));
  const work = address('office');
  const routine = await api.call('routines.create', {accountId: 0, environment: 'device', name: 'Brief', prompt: 'Check the forecast.', rrule: 'FREQ=DAILY', sessionConfig: {model}}, work);
  const home = address('home');
  const input = {accountId: 0, routineId: routine.id};
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => (await cases.modelServiceStandIn(url, options)) ?? Promise.reject(new Error('network request refused'));
  try {
    assert.equal(await caller.routines.runNow(input), true);
    const [run] = sql('select id from sessions where routine_id = ?', routine.id);
    await server.running.daemon.lifecycle.waitForIdle(0, run.id);
    const chat = await api.call('sessions.get', {accountId: 0, sessionId: run.id}, work);
    assert.equal(chat.browserBinding.spaceId, 'office');
    assert.equal(chat.parentId, routine.parentSessionId);
    assert.deepEqual((await api.call('routines.get', input, work)).runs.map(row => row.id), [run.id]);
    assert.equal(home.includes(run.id), false);
    await assert.rejects(api.call('routines.get', input, home), /Routine not found/);
  } finally { globalThis.fetch = realFetch; }
});

test('a paused routine does not run; one owned by another Mac is refused', async () => {
  const paused = await caller.routines.create({accountId: 0, environment: 'device', name: 'Paused', prompt: 'Nothing.', rrule: 'FREQ=DAILY', status: 'paused', sessionConfig: {model}});
  assert.equal(await caller.routines.runNow({accountId: 0, routineId: paused.id}), false);
  const elsewhere = await caller.routines.create({accountId: 0, environment: 'device', name: 'Elsewhere', prompt: 'Nothing.', rrule: 'FREQ=DAILY', sessionConfig: {model}});
  sql('update routines set device_id = ? where id = ?', 'local:another-mac', elsewhere.id);
  await assert.rejects(caller.routines.runNow({accountId: 0, routineId: elsewhere.id}), /Only routines on this computer are available\. Cloud routines are preserved and unavailable\./);
});

test('the scheduler started with the lifecycle: deleting a routine\'s parent chat deletes the routine', async () => {
  const routine = await caller.routines.create({accountId: 0, environment: 'device', name: 'Weekly tidy', prompt: 'Tidy up.', rrule: 'FREQ=WEEKLY', sessionConfig: {model}});
  const [{parentId}] = sql('select parent_session_id as parentId from routines where id = ?', routine.id);
  await caller.sessions.delete({accountId: 0, sessionId: parentId});
  let row;
  for (const deadline = Date.now() + 5000; Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 20))) {
    [row] = sql('select status, deleted_at as deletedAt from routines where id = ?', routine.id);
    if (!row || row.status === 'deleted') break;
  }
  assert.ok(!row || row.status === 'deleted', 'the scheduler\'s parent-deletion listener ran');
});

test('pausing a routine stops its runs: a run no agent holds ends aborted in its record', async () => {
  const routine = await caller.routines.create({accountId: 0, environment: 'device', name: 'Watering', prompt: 'Water.', rrule: 'FREQ=DAILY', sessionConfig: {model}});
  const run = server.running.daemon.lifecycle.sessions.insert(0, {title: 'Watering', routineId: routine.id, model});
  sql('update sessions set status = ? where id = ?', 'running', run.id);
  await caller.routines.update({accountId: 0, routineId: routine.id, status: 'paused'});
  assert.equal(sql('select status from sessions where id = ?', run.id)[0].status, 'aborted');
});

test('widget removal stops dedicated runs, protects shared actions and survives late writes and another creation', async () => {
  const spec = {title: 'Waves', size: 'medium', pins: {home: true, mini: true}, intervalMinutes: 0, kind: 'metric', source: {kind: 'agent'}};
  const {id} = await caller.widgets.save({accountId: 0, spec});
  const prompt = widgetRoutinePrompt(id, 'Update the report.\nRead the latest data.');
  const create = (name, prompt, status = 'active') => caller.routines.create({
    name, prompt, status, accountId: 0, environment: 'device', rrule: 'FREQ=MINUTELY;INTERVAL=2', sessionConfig: {model},
  });
  const updater = await create('Renamed updater', prompt);
  const legacy = await create('Legacy', prompt.replace(' Send arrays and objects directly as JSON values, never as serialized text or a caption.', ''), 'paused');
  const unrelated = await create(spec.title, 'Review ' + id);
  const shared = await create('Shared', prompt);
  const foreign = await create('On another Mac', prompt);
  sql('update routines set device_id = ? where id = ?', 'local:another-mac', foreign.id);
  const launch = ({id}) => ({kind: 'routine', label: 'Run', target: id});
  await caller.widgets.save({accountId: 0, id, spec: {...spec, actions: [launch(unrelated)]}});
  const other = await caller.widgets.save({accountId: 0, spec: {...spec, actions: [launch(shared)]}});
  const run = server.running.daemon.lifecycle.sessions.insert(0, {title: spec.title, routineId: updater.id, model});
  sql('update sessions set status = ? where id = ?', 'running', run.id);
  const preview = await caller.widgets.list({accountId: 0, removing: id});
  assert.deepEqual(preview.removingRoutines.sort(), ['Legacy', 'Renamed updater']);
  await caller.widgets.remove({accountId: 0, id});
  assert.equal(sql('select status from sessions where id = ?', run.id)[0].status, 'aborted');
  for (const {id} of [updater, legacy]) {
    const [row] = sql('select status, next_run_at from routines where id = ?', id);
    assert.equal(row.status, 'deleted');
    assert.equal(row.next_run_at, null);
  }
  for (const {id} of [unrelated, shared, foreign]) assert.equal(sql('select status from routines where id = ?', id)[0].status, 'active');
  await assert.rejects(caller.widgets.publish({accountId: 0, id, data: 9}), /removed/);
  await assert.rejects(caller.widgets.save({accountId: 0, id, spec}), /removed/);
  const replacement = await caller.widgets.save({accountId: 0, spec});
  assert.notEqual(replacement.id, id);
  const orphan = await create('Old routine', prompt);
  assert.equal(await caller.routines.runNow({accountId: 0, routineId: orphan.id}), false);
  assert.equal(sql('select id from sessions where routine_id = ?', orphan.id).length, 0);
  assert.deepEqual((await caller.widgets.list({accountId: 0})).widgets.map(row => row.id), [other.id, replacement.id]);
  const otherUpdate = await create('Keep', widgetRoutinePrompt(other.id, 'Refresh the other widget.'));
  await caller.widgets.save({accountId: 0, id: replacement.id, spec: {...spec, actions: [launch(orphan), launch(otherUpdate)]}});
  await caller.widgets.remove({accountId: 0, id: replacement.id});
  assert.equal(sql('select status from routines where id = ?', orphan.id)[0].status, 'deleted');
  assert.equal(sql('select status from routines where id = ?', otherUpdate.id)[0].status, 'active');
});
