import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {startTestDaemon, tempHome} from './helpers.mjs';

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

test('old-id memory is reused byte for byte and explicit legacy configuration wins over earlier chats', async () => {
  const model = {provider: 'fixture', modelId: 'legacy-choice', thinkingLevel: 'off', fastMode: false};
  const binding = {profileId: 'legacy-profile', browserMode: 'default', windowId: 71};
  const creator = sessions.insert(0, {id: 'edge-creator', harnessId: 'worker', runtimeConfig: {workingDirs: ['/creator']}});
  const run = sessions.insert(0, {id: 'edge-first-run', routineId: 'edge-old-id', harnessId: 'orchestrator', runtimeConfig: {workingDirs: ['/first-run']}});
  legacy('edge-old-id', {created_by_session_id: creator.id, model: JSON.stringify(model), permission_mode: 'act',
    runtime_config: JSON.stringify({workingDirs: ['/legacy']}), browser_binding: JSON.stringify(binding)});
  const memory = path.join(root, 'memory/routines/edge-old-id/MEMORY.md'), bytes = '# Existing notes\nRetain the old location.\n';
  mkdirSync(path.dirname(memory), {recursive: true}); writeFileSync(memory, bytes);
  await convertLegacyRoutines(daemon, bindings, 0);
  const [row] = sql('SELECT * FROM routines WHERE id = ?', 'edge-old-id'), config = JSON.parse(row.session_config), parent = sessions.get(0, row.parent_session_id);
  assert.equal(JSON.parse(row.metadata).memoryPath, memory);
  assert.equal(readFileSync(memory, 'utf8'), bytes);
  assert.deepEqual([config.model, config.permissionMode, config.runtimeConfig, config.browserBinding, config.harnessId], [model, 'act', {workingDirs: ['/legacy']}, binding, run.harnessId]);
  assert.deepEqual([parent.model, parent.permissionMode, parent.runtimeConfig.workingDirs, parent.browserBinding, parent.harnessId], [model, 'act', ['/legacy'], binding, run.harnessId]);
});

test('legacy status precedence is retained for cron and heartbeat routines', async () => {
  const cases = [
    ['active', {}, 'active'], ['paused', {paused_at: 1700000030}, 'paused'],
    ['completed', {}, 'completed'], ['deleted', {deleted_at: 1700000040}, 'deleted'],
    ['active', {next_run_at: null}, 'completed'],
    ['paused', {schedule_kind: 'once', run_at: '2001-01-02T15:00:00Z'}, 'completed'],
  ];
  for (const kind of ['cron', 'heartbeat']) for (const [i, [state, fields, status]] of cases.entries()) {
    const id = `edge-${kind}-${i}`, parent = kind === 'heartbeat' ? sessions.insert(0, {id: `target-${i}`}) : undefined;
    legacy(id, {kind, state, ...fields, ...(parent ? {target_session_id: parent.id} : {})});
    await convertLegacyRoutines(daemon, bindings, 0);
    const [row] = sql('SELECT * FROM routines WHERE id = ?', id);
    assert.equal(row.status, status, id);
    assert.equal(row.paused_at, fields.paused_at ?? null, id);
    assert.equal(row.deleted_at, fields.deleted_at ?? null, id);
    assert.equal(row.parent_session_id, parent?.id ?? `routine-${id}`);
    assert.equal(row.next_run_at === null, status !== 'active', id);
  }
});

test('a retained draft, dismissed or unknown state is never activated during conversion', async () => {
  for (const state of ['draft', 'dismissed', 'unexpected']) {
    const id = `edge-state-${state}`; legacy(id, {state});
    await convertLegacyRoutines(daemon, bindings, 0);
    assert.equal(sql('SELECT id FROM routines WHERE id = ?', id).length, 0, state);
    assert.equal(sql('SELECT state FROM routines_v1 WHERE id = ?', id)[0]?.state, state);
  }
});

test('a colliding ordinary chat is never rewritten or claimed as a routine parent', async () => {
  const parent = sessions.insert(0, {id: 'routine-edge-collision', title: 'Unrelated chat'});
  sessions.appendMessage(0, parent.id, {role: 'user', content: 'Keep this unrelated work.', timestamp: 1700000000000});
  const rows = await sessions.listAllMessageRows(0, parent.id);
  legacy('edge-collision');
  await convertLegacyRoutines(daemon, bindings, 0);
  assert.deepEqual(await sessions.listAllMessageRows(0, parent.id), rows);
  assert.equal(sessions.get(0, parent.id).trigger, undefined);
  assert.equal(sql('SELECT id FROM routines WHERE id = ?', 'edge-collision').length, 0);
  assert.equal(sql('SELECT id FROM routines_v1 WHERE id = ?', 'edge-collision').length, 1);
});

test('a memory file replaced during an awaited transcript read cannot supply the conversion summary', async () => {
  const creator = sessions.insert(0, {id: 'edge-memory-creator'}), id = 'edge-memory-race';
  sessions.appendMessage(0, creator.id, {role: 'user', content: 'Start a routine.', timestamp: 1699999999000});
  legacy(id, {created_by_session_id: creator.id});
  const memory = path.join(root, `memory/routines/morning-report-${id}/MEMORY.md`), saved = `${memory}.saved`, outside = path.join(server.home, 'synthetic-outside-memory.txt');
  mkdirSync(path.dirname(memory), {recursive: true}); writeFileSync(memory, '# Original routine notes\n');
  writeFileSync(outside, 'SYNTHETIC_OUTSIDE_CONTENT_MUST_NOT_BE_READ');
  const list = sessions.listAllMessageRows;
  let replaced = false;
  sessions.listAllMessageRows = async (accountId, sessionId) => {
    const rows = await list(accountId, sessionId);
    if (!replaced && sessionId === creator.id) {
      renameSync(memory, saved); symlinkSync(outside, memory); replaced = true;
    }
    return rows;
  };
  try {
    await convertLegacyRoutines(daemon, bindings, 0);
    assert.equal(replaced, true);
    const rows = await list(0, `routine-${id}`);
    assert.doesNotMatch(JSON.stringify(rows), /SYNTHETIC_OUTSIDE_CONTENT_MUST_NOT_BE_READ/);
    assert.equal(sql('SELECT id FROM routines WHERE id = ?', id).length, 0);
    assert.equal(sql('SELECT id FROM routines_v1 WHERE id = ?', id).length, 1);
  } finally {
    sessions.listAllMessageRows = list;
    if (replaced) {unlinkSync(memory); renameSync(saved, memory);}
  }
  await convertLegacyRoutines(daemon, bindings, 0);
  assert.equal(sql('SELECT id FROM routines WHERE id = ?', id).length, 1, 'the retained row can retry with the original file');
});

test('a FIFO memory file is rejected without blocking conversion', {timeout: 25_000, skip: process.platform === 'win32'}, async () => {
  const scratch = tempHome('aux-routine-fifo-');
  const code = `
    import {execFileSync} from 'node:child_process';
    import {mkdirSync} from 'node:fs';
    import path from 'node:path';
    import {startTestDaemon} from ${JSON.stringify(new URL('./helpers.mjs', import.meta.url).href)};
    const server = await startTestDaemon();
    try {
      const daemon = server.running.daemon, api = await server.running.api(), bindings = await api.bindings();
      const database = daemon.data.stateSqlite(0), memory = path.join(daemon.data.paths.accountTaskRoot(0), 'memory/routines/fifo-memory/MEMORY.md');
      mkdirSync(path.dirname(memory), {recursive: true});
      execFileSync('/usr/bin/mkfifo', [memory]);
      database.prepare("INSERT INTO routines_v1 (id,name,prompt,kind,rrule,timezone,next_run_at) VALUES (?,?,?,?,?,?,?)")
        .run('fifo-memory', 'FIFO fixture', 'Do nothing.', 'cron', 'FREQ=DAILY', 'UTC', '2037-01-02T15:00:00Z');
      const {convertLegacyRoutines} = await server.bundle.loadServices();
      console.log('fifo-admission-started');
      const result = await convertLegacyRoutines(daemon, bindings, 0);
      const retained = database.prepare('SELECT COUNT(*) AS n FROM routines_v1 WHERE id = ?').get('fifo-memory').n;
      console.log('fifo-admission-finished');
      console.log(JSON.stringify({...result, retained}));
    } finally {await server.close();}
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', code], {env: {...process.env, TMPDIR: scratch.home}, stdio: ['ignore', 'pipe', 'pipe']});
  let stdout = '', stderr = '', admissionStarted = false, admissionFinished = false, timedOut = false;
  const stop = () => {timedOut = true; child.kill('SIGKILL');};
  let watchdog = setTimeout(stop, 15_000);
  child.stdout.on('data', bytes => {
    stdout += bytes;
    if (!admissionStarted && stdout.includes('fifo-admission-started\n')) {
      admissionStarted = true;
      clearTimeout(watchdog);
      watchdog = setTimeout(stop, 3000);
    }
    if (!admissionFinished && stdout.includes('fifo-admission-finished\n')) {
      admissionFinished = true;
      clearTimeout(watchdog);
      watchdog = setTimeout(stop, 5000);
    }
  });
  child.stderr.on('data', bytes => {stderr += bytes;});
  try {
    const exit = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({code, signal}));
    });
    assert.equal(admissionStarted, true, 'the subprocess reached the FIFO conversion');
    assert.equal(admissionFinished, true, 'FIFO admission blocked instead of rejecting the non-regular memory file');
    assert.equal(timedOut, false, 'the completed FIFO fixture did not shut down');
    assert.deepEqual(exit, {code: 0, signal: null}, stderr);
    assert.deepEqual(JSON.parse(stdout.trim().split('\n').at(-1)), {converted: 0, remaining: 1, retained: 1});
  } finally {
    clearTimeout(watchdog);
    scratch.remove();
  }
});
