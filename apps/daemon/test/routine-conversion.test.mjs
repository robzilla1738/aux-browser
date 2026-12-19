import assert from 'node:assert/strict';
import {mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon(), daemon = server.running.daemon, api = await server.running.api(), bindings = await api.bindings();
const {convertLegacyRoutines} = await server.bundle.loadServices();
const sessions = daemon.lifecycle.sessions, database = daemon.data.stateSqlite(0), root = daemon.data.paths.accountTaskRoot(0);
after(() => server.close());
const sql = (text, ...args) => database.prepare(text)[/^SELECT/i.test(text) ? 'all' : 'run'](...args);
const future = '2037-01-02T15:00:00Z';
function legacy(id, fields = {}) {
  const values = {id, name: 'Morning report', prompt: 'Read the news.', kind: 'cron', trigger_kind: 'schedule', state: 'active',
    rrule: 'FREQ=DAILY', timezone: 'America/Chicago', next_run_at: future, created_at: 1700000000, updated_at: 1700000060, ...fields};
  sql(`INSERT INTO routines_v1 (${Object.keys(values).join(',')}) VALUES (${Object.keys(values).map(() => '?').join(',')})`, ...Object.values(values));
}

test('a cron converts configuration, reports, attachments and compacted context; rerunning leaves them intact', async () => {
  const creator = sessions.insert(0, {id: 'legacy-creator', model: {provider: 'fixture', modelId: 'test-model', thinkingLevel: 'off', fastMode: false}, permissionMode: 'guard', harnessId: 'orchestrator',
    runtimeConfig: {workingDirs: ['/fixture']}, browserBinding: {profileId: 'Default', browserMode: 'default', windowId: 7}});
  sessions.appendMessage(0, creator.id, {role: 'user', content: 'Keep track of the news.', timestamp: 1699999999000});
  legacy('old-cron', {created_by_session_id: creator.id});
  const run = sessions.insert(0, {id: 'legacy-run', routineId: 'old-cron', model: creator.model, permissionMode: creator.permissionMode,
    runtimeConfig: creator.runtimeConfig, harnessId: creator.harnessId, browserBinding: creator.browserBinding});
  sessions.appendMessage(0, run.id, {role: 'assistant', stopReason: 'stop', content: [{type: 'text', text: 'Report: [notes](./attachments/notes.txt)'}, {type: 'thinking', thinking: 'private reasoning'}], timestamp: 1700000040000});
  const folder = path.join(root, 'sessions', run.id, 'attachments');
  mkdirSync(folder, {recursive: true}); writeFileSync(path.join(folder, 'notes.txt'), 'saved report attachment');
  assert.deepEqual(await convertLegacyRoutines(daemon, bindings, 0), {converted: 1, remaining: 0});
  const [row] = sql('SELECT * FROM routines WHERE id = ?', 'old-cron'), config = JSON.parse(row.session_config), metadata = JSON.parse(row.metadata);
  assert.equal(row.parent_session_id, 'routine-old-cron');
  assert.deepEqual([row.type, row.environment, row.status], ['standalone', 'device', 'active']);
  assert.equal(row.device_id, bindings.settings(0).get('routineDeviceId'));
  assert.match(row.rrule, /^DTSTART;TZID=America\/Chicago:20370102T090000\nRRULE:FREQ=DAILY$/);
  assert.deepEqual([config.model, config.permissionMode, config.harnessId, config.runtimeConfig, config.browserBinding],
    [creator.model, creator.permissionMode, creator.harnessId, creator.runtimeConfig, creator.browserBinding]);
  assert.deepEqual(metadata.origin, {type: 'session-message', sessionId: creator.id, messageId: '0'});
  assert.match(readFileSync(metadata.memoryPath, 'utf8'), /Read the news\./);
  assert.equal(readFileSync(path.join(root, 'sessions', row.parent_session_id, 'attachments', run.id, 'notes.txt'), 'utf8'), 'saved report attachment');
  const rows = await sessions.listAllMessageRows(0, row.parent_session_id), report = rows.find(entry => entry.msg.routineSource)?.msg;
  assert.deepEqual(report.routineSource, {sessionId: run.id, messageId: '0'});
  assert.deepEqual(report.content, [{type: 'text', text: 'Report: [notes](./attachments/legacy-run/notes.txt)'}]);
  const context = await sessions.listMessagesForAgentContext(0, row.parent_session_id);
  assert.equal(context.length, 1); assert.equal(context[0].role, 'compaction');
  assert.equal(sql('SELECT parent_id FROM sessions WHERE id = ?', run.id)[0].parent_id, row.parent_session_id);
  assert.deepEqual(await convertLegacyRoutines(daemon, bindings, 0), {converted: 0, remaining: 0});
  assert.deepEqual(await sessions.listAllMessageRows(0, row.parent_session_id), rows);
});

test('heartbeat preserves its target context, paused state and one-off schedule', async () => {
  const parent = sessions.insert(0, {id: 'heartbeat-target'});
  sessions.appendMessage(0, parent.id, {role: 'user', content: 'Remember the greenhouse.', timestamp: 1700000000000});
  legacy('old-heartbeat', {kind: 'heartbeat', target_session_id: parent.id, state: 'paused', paused_at: 1700000030, schedule_kind: 'once', run_at: future});
  assert.deepEqual(await convertLegacyRoutines(daemon, bindings, 0), {converted: 1, remaining: 0});
  const [row] = sql('SELECT * FROM routines WHERE id = ?', 'old-heartbeat');
  assert.deepEqual([row.type, row.parent_session_id, row.status, row.paused_at], ['child', parent.id, 'paused', 1700000030]);
  assert.match(row.rrule, /FREQ=DAILY;COUNT=1$/);
  assert.match(readFileSync(JSON.parse(row.metadata).memoryPath, 'utf8'), /Remember the greenhouse\./);
  assert.equal((await sessions.listAllMessageRows(0, parent.id)).length, 1, 'heartbeat history stays intact');
});

test('a failed transaction retains the original; retry imports reports once and preserves owner memory', async () => {
  legacy('old-retry');
  const run = sessions.insert(0, {id: 'retry-report', routineId: 'old-retry'});
  sessions.appendMessage(0, run.id, {role: 'assistant', stopReason: 'stop', content: [{type: 'text', text: 'One historical report.'}], timestamp: 1700000040000});
  database.exec("CREATE TRIGGER reject_routine_insert BEFORE INSERT ON routines WHEN NEW.id = 'old-retry' BEGIN SELECT RAISE(ABORT, 'controlled transaction failure'); END");
  assert.deepEqual(await convertLegacyRoutines(daemon, bindings, 0), {converted: 0, remaining: 1});
  assert.equal(sql('SELECT id FROM routines_v1 WHERE id = ?', 'old-retry').length, 1);
  assert.equal(sql('SELECT parent_id FROM sessions WHERE id = ?', run.id)[0].parent_id, null);
  const memory = path.join(root, 'memory/routines/morning-report-old-retry/MEMORY.md');
  writeFileSync(memory, '# Owner notes\nKeep these notes.\n');
  database.exec('DROP TRIGGER reject_routine_insert');
  assert.deepEqual(await convertLegacyRoutines(daemon, bindings, 0), {converted: 1, remaining: 0});
  const rows = await sessions.listAllMessageRows(0, 'routine-old-retry');
  assert.equal(rows.filter(row => row.msg.routineSource).length, 1);
  assert.equal(rows.filter(row => row.msg.role === 'compaction').length, 1);
  assert.equal(readFileSync(memory, 'utf8'), '# Owner notes\nKeep these notes.\n');
});

test('a linked report folder is refused, and its original routine can retry after the link is removed', async () => {
  legacy('linked-report');
  const run = sessions.insert(0, {id: 'linked-run', routineId: 'linked-report'});
  sessions.appendMessage(0, run.id, {role: 'assistant', stopReason: 'stop', content: [{type: 'text', text: '[report](./attachments/notes.txt)'}], timestamp: 1700000040000});
  const outside = path.join(server.home, 'outside-report'), source = path.join(root, 'sessions', run.id);
  mkdirSync(path.join(outside, 'attachments'), {recursive: true});
  writeFileSync(path.join(outside, 'attachments/notes.txt'), 'This must not be copied through a link.');
  symlinkSync(outside, source);
  try {
    assert.deepEqual(await convertLegacyRoutines(daemon, bindings, 0), {converted: 0, remaining: 1});
    assert.equal(sql('SELECT id FROM routines_v1 WHERE id = ?', 'linked-report').length, 1);
  } finally {
    unlinkSync(source);
  }
  mkdirSync(path.join(source, 'attachments'), {recursive: true});
  writeFileSync(path.join(source, 'attachments/notes.txt'), 'An actual report attachment.');
  assert.deepEqual(await convertLegacyRoutines(daemon, bindings, 0), {converted: 1, remaining: 0});
  assert.equal(readFileSync(path.join(root, 'sessions/routine-linked-report/attachments/linked-run/notes.txt'), 'utf8'), 'An actual report attachment.');
});

test('an invalid row does not block later rows; an existing conversion retires only the old row', async () => {
  legacy('bad-model', {model: '{broken json'});
  legacy('event-routine', {trigger_kind: 'event', event_filter: 'A project is updated', state: 'completed'});
  assert.deepEqual(await convertLegacyRoutines(daemon, bindings, 0), {converted: 1, remaining: 1});
  const [event] = sql('SELECT * FROM routines WHERE id = ?', 'event-routine');
  assert.match(event.rrule, /FREQ=HOURLY$/); assert.match(event.prompt, /Check for matching events.*A project is updated/);
  assert.equal(event.status, 'completed');
  legacy('event-routine');
  assert.deepEqual(await convertLegacyRoutines(daemon, bindings, 0), {converted: 1, remaining: 1});
  assert.deepEqual(sql('SELECT * FROM routines WHERE id = ?', 'event-routine')[0], event);
  assert.equal(sql('SELECT model FROM routines_v1 WHERE id = ?', 'bad-model')[0].model, '{broken json');
});
