import assert from 'node:assert/strict';
import {chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import muse from '../../src/native-sessions/readers/muse.mjs';
import {rowsOf} from '../../src/native-sessions/rows.mjs';

const home = mkdtempSync(path.join(tmpdir(), 'aux-ns-muse-')), runRoot = path.join(home, 'Library', 'Caches', 'dev.aux.agent-cli');
const project = path.join(home, 'code', 'app'), data = path.join(home, '.local', 'share', 'muse'), day = path.join(data, 'sessions', '2026', '12', '01');
const ID = '01a1cc62-9029-7f23-88b4-44a4722bc7cc', AUX_ID = '01a1cc62-0000-7000-8000-000000000001', EMPTY_ID = '01a1cc62-0000-7000-8000-000000000002', NEW_ID = '01a1cc62-0000-7000-8000-000000000003';
const folder = path.join(day, ID), log = path.join(folder, 'session.jsonl'), kept = path.join(folder, 'tool-outputs', 't1.out');
const jsonl = (file, records) => { mkdirSync(path.dirname(file), {recursive: true}); writeFileSync(file, records.map(record => JSON.stringify(record)).join('\n') + '\n'); };

let clock = Date.parse('2026-12-01T10:00:00Z') * 1000, sequence = 0;
const record = (payload_type, payload) => ({schema_version: 1, id: `rec-${++sequence}`, sequence, recorded_at: clock += 1_000_000, record_type: 'event', durability: 'durable', payload_type, payload});
const runEvent = (run_id, event) => record('runtime.session', {kind: 'run', run_id, event});
const control = (type, held) => record(`subagent.control.${type}`, {kind: 'subagent_control', record: held});
const metadata = (workspace_root, model_id) => record('runtime.session.metadata', {kind: 'metadata', record: {workspace_root, provider_id: 'meta', model_id}});
const opened = client => record('session.opened.observed', {kind: 'session_opened', record: client ? {client_info_name: client} : {}});
const framed = (...records) => ({transaction_id: 'tx1', content_sha256: 'x', children: records.map((each, index) => ({child_index: index, record_json: JSON.stringify(each)}))});
const call = (call_id, name, args) => ({call_id, id: `item-${call_id}`, name, args: JSON.stringify(args)});

jsonl(log, [
  framed(metadata(project, 'muse-ember-1.0'), opened('muse_desktop')),
  runEvent('run1', {kind: 'started', prompt: 'Fix the build'}),
  runEvent('run1', {kind: 'reasoning_summary_committed', provider_item_id: 'r1', message_id: 'm1', text: 'Planning'}),
  runEvent('run1', {kind: 'reasoning_committed', provider_item_id: 'r1', message_id: 'm1', text: '', encrypted_content: 'enc'}),
  runEvent('run1', {kind: 'reasoning_committed', provider_item_id: 'r2', message_id: 'm1', text: '', encrypted_content: 'enc'}),
  runEvent('run1', {kind: 'assistant_message_committed', message_id: 'm1', text: 'Running tests.'}),
  runEvent('run1', {kind: 'assistant_tool_calls_committed', message_id: 'm1', tool_calls: [call('c1', 'bash', {command: 'npm test'}), call('c2', 'tool_search', {query: 'x'}),
    call('c3', 'subagent_spawn', {command_id: 'cmd1', role: 'Finder', objective: 'Find tests'}), call('c4', 'read_file', {path: 'shot.png'}), call('c5', 'subagent_wait', {})]}),
  record('tool_batch.effect.started', {kind: 'tool_batch_effect', record: {call_id: 'c1', task_id: 't1', tool_name: 'bash'}}),
  record('runtime.session', {kind: 'task', run_id: 'run1', task_id: 't1', event: {kind: 'tool_output_ref', task_id: 't1', output_ref: {kind: 'bash', path: kept}}}),
  record('tool_batch.effect.terminal', {kind: 'tool_batch_effect', record: {call_id: 'c1', task_id: 't1', outcome: {kind: 'failed', reason: 'exit 1'}}}),
  control('spawn_accepted', {command_id: 'cmd1', subagent_id: 'sa1'}),
  control('child_session_bound', {subagent_id: 'sa1', child_session_id: 'child1'}),
  control('result_ready', {subagent_id: 'sa1', text: 'Found 3 tests', summary: 'Found'}),
  runEvent('run1', {kind: 'tool_result_model_visible_content', call_id: 'c4', content: [{kind: 'image', base64_data: 'iVBORw0K', media_type: 'image/png'}]}),
  runEvent('run1', {kind: 'tool_result_batch_committed', results: [{tool_call_id: 'c1', text: 'exit 1 (start of the output)'}, {tool_call_id: 'c2', text: 'tools'},
    {tool_call_id: 'c3', text: 'spawned'}, {tool_call_id: 'c4', text: 'an image'}, {tool_call_id: 'c5', text: 'done'}]}),
  runEvent('run1', {kind: 'assistant_message_committed', message_id: 'm2', text: 'Fixed.'}),
  runEvent('run1', {kind: 'model_completed', model: 'muse-ember-1.0', usage: {input_tokens: 100, cached_tokens: 60, cache_read_tokens: 60, cache_write_tokens: 5, output_tokens: 20}}),
  runEvent('run1', {kind: 'terminal', terminal: 'completed', reason: null}),
  runEvent('run2', {kind: 'started', prompt: 'Ship it'}),
  runEvent('run2', {kind: 'terminal', terminal: 'failed', reason: 'API error 429'}),
]);
mkdirSync(path.dirname(kept), {recursive: true});
writeFileSync(kept, 'the whole output\n'.repeat(100));
jsonl(path.join(folder, 'subagent', 'child1', 'session.jsonl'), [
  metadata(project, 'muse-ember-mini'),
  runEvent('crun', {kind: 'started', prompt: 'Find tests'}),
  runEvent('crun', {kind: 'assistant_tool_calls_committed', tool_calls: [call('k1', 'search', {pattern: 'test'}), call('k2', 'read_file', {path: 'a.test.js'})]}),
  runEvent('crun', {kind: 'terminal', terminal: 'completed'}),
]);
jsonl(path.join(day, AUX_ID, 'session.jsonl'), [metadata(project, 'muse-ember-1.0'), opened('aux'), runEvent('a', {kind: 'started', prompt: 'Aux turn'})]);
jsonl(path.join(day, EMPTY_ID, 'session.jsonl'), [metadata(project, 'muse-ember-1.0'), opened()]);
jsonl(path.join(day, NEW_ID, 'session.jsonl'), [framed(metadata(project, 'muse-ember-1.0'), opened('t3_code')), runEvent('n', {kind: 'started', prompt: 'Not indexed yet'})]);

const index = new DatabaseSync(path.join(data, 'session-index.db'));
index.exec(`CREATE TABLE sessions (session_id TEXT PRIMARY KEY, workspace_root TEXT, model_id TEXT, git_branch TEXT, title TEXT NOT NULL, first_user_prompt TEXT,
  created_at_us INTEGER, updated_at_us INTEGER, prompt_count INTEGER NOT NULL DEFAULT 0, msp_created_by_client_name TEXT)`);
const insert = index.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
insert.run(ID, project, 'muse-ember-1.0', 'main', 'Fixing the build', 'Fix the build', 1796000000000000, 1796000100000000, 2, 'muse_desktop');
insert.run(AUX_ID, project, 'muse-ember-1.0', null, 'Aux', 'Aux turn', 1796000000000000, 1796000000000000, 1, 'aux');
insert.run(EMPTY_ID, project, 'muse-ember-1.0', null, 'New session', null, 1796000000000000, 1796000000000000, 0, null);
index.close();
const namesFile = path.join(home, 'Library', 'Application Support', 'Muse', 'session-name-authority', 'session-names.db');
mkdirSync(path.dirname(namesFile), {recursive: true});
const names = new DatabaseSync(namesFile);
names.exec(`CREATE TABLE session_name_claims_v2 (normalized_name TEXT, session_id TEXT, kind TEXT, operation_id TEXT);
  CREATE TABLE session_name_operations_v2 (operation_id TEXT PRIMARY KEY, session_id TEXT, source TEXT);
  INSERT INTO session_name_claims_v2 VALUES ('brisk-otter', '${ID}', 'tombstone', 'op1'), ('build fix', '${ID}', 'canonical', 'op2'), ('calm-heron', '${NEW_ID}', 'canonical', 'op3');
  INSERT INTO session_name_operations_v2 VALUES ('op1', '${ID}', 'automatic'), ('op2', '${ID}', 'user'), ('op3', '${NEW_ID}', 'automatic');`);
names.close();

/** A stand-in `muse` whose `export` writes the log's lines as Muse's export document, and records how it was run. */
const bin = path.join(home, 'bin'), calls = path.join(home, 'muse-calls.jsonl');
mkdirSync(bin);
writeFileSync(path.join(bin, 'muse'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2), at = name => args[args.indexOf(name) + 1];
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({args, noUpdate: process.env.MUSE_NO_AUTO_UPDATE}) + '\\n');
if (process.env.FAKE_MUSE_FAIL) process.exit(1);
const lines = fs.readFileSync(at('--session'), 'utf8').trim().split('\\n').map(line => JSON.parse(line));
const events = lines.map(envelope => envelope.children ? {kind: 'retained_frame', envelope} : {kind: 'record', envelope, derived: {decoded: true}});
fs.writeFileSync(at('--out'), JSON.stringify({export_schema_version: 1, events, sessions: [], diagnostics: {}}));
`);
chmodSync(path.join(bin, 'muse'), 0o755);

const ctx = {home, env: {PATH: `${bin}:${process.env.PATH}`}, runRoot, auxLogins: {claude: [], codex: []}};

test('stores: Muse\'s data folder', async () => {
  assert.deepEqual(await muse.stores(ctx), [{id: 'muse:~/.local/share/muse', root: data}]);
});

test('list: Muse\'s index and names, a log\'s head where the index lacks it; Aux\'s sessions hidden, never-asked ones left out', async () => {
  const [store] = await muse.stores(ctx);
  const entries = await muse.list(store, ctx), byId = new Map(entries.map(each => [each.nativeId, each]));
  assert.deepEqual([...byId.keys()].sort(), [ID, AUX_ID, NEW_ID].sort());
  assert.equal(byId.get(AUX_ID).aux, true);
  const found = byId.get(ID);
  assert.equal(found.title, 'build fix');
  assert.equal(found.firstPrompt, 'Fix the build');
  assert.equal(found.cwd, project);
  assert.equal(found.branch, 'main');
  assert.equal(found.turns, 2);
  assert.equal(found.model, 'muse-ember-1.0');
  assert.equal(found.created, 1796000000000);
  assert.deepEqual(found.data, {client: 'muse_desktop'});
  const fresh = byId.get(NEW_ID);
  assert.equal(fresh.title, 'calm-heron');
  assert.equal(fresh.firstPrompt, 'Not indexed yet');
  assert.equal(fresh.cwd, project);
  assert.deepEqual(fresh.data, {client: 't3_code'});
  const known = {...found, title: 'from the last scan'};
  assert.equal((await muse.list(store, {...ctx, known: new Map([[ID, known]])})).find(each => each.nativeId === ID), known);
});

/** The transcript as both readers draw it: through `muse export`, and from the log where Muse can't run. */
async function transcript(env) {
  const [store] = await muse.stores(ctx), context = {...ctx, env: {...ctx.env, ...env}};
  const found = (await muse.list(store, context)).find(each => each.nativeId === ID);
  return muse.read(found, store, context);
}

for (const [name, env] of [['muse export', {}], ['the log, where Muse can\'t export', {FAKE_MUSE_FAIL: '1'}]]) {
  test(`read through ${name}: thinking, calls with whole outputs and pictures, a sub-agent, usage, failures and marks`, async () => {
    writeFileSync(calls, '');
    const {turns, cwd} = await transcript(env), rows = rowsOf(turns);
    assert.equal(cwd, project);
    const exports = readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(exports.map(each => [each.args[0], each.args[2], each.noUpdate]), [['export', log, '1'], ['export', path.join(folder, 'subagent', 'child1', 'session.jsonl'), '1']]);
    assert.deepEqual(rows.map(row => row.role), ['user', 'assistant', 'toolResult', 'toolResult', 'toolResult', 'assistant', 'user', 'assistant']);
    assert.equal(rows[0].content[0].text, 'Fix the build');
    const reply = rows[1];
    assert.deepEqual(reply.content.slice(0, 3), [{type: 'thinking', thinking: 'Planning'}, {type: 'thinking', thinking: '', redacted: true}, {type: 'text', text: 'Running tests.'}]);
    assert.deepEqual(reply.content.slice(3).map(block => [block.id, block.name]), [['cli_c1', 'bash'], ['cli_c3', 'subagent'], ['cli_c4', 'read_file']]);
    assert.equal(reply.content[4].arguments.description, 'Finder');
    assert.equal(rows[2].content[0].text, 'the whole output\n'.repeat(100));
    assert.equal(rows[2].isError, true);
    assert.equal(rows[3].content[0].text, 'Found 3 tests');
    assert.equal(rows[3].details.cliAgent.model.modelId, 'muse-ember-mini');
    assert.equal(rows[3].details.cliAgent.steps, 2);
    assert.deepEqual(rows[4].content, [{type: 'text', text: 'an image'}, {type: 'image', data: 'iVBORw0K', mimeType: 'image/png'}]);
    assert.equal(rows[5].content[0].text, 'Fixed.');
    assert.equal(rows[5].model, 'muse-ember-1.0');
    assert.deepEqual([rows[5].usage.input, rows[5].usage.cacheRead, rows[5].usage.cacheWrite, rows[5].usage.output], [40, 60, 5, 20]);
    assert.equal(rows[7].errorMessage, 'API error 429');
    assert.deepEqual(turns.map(turn => turn.mark), ['run1', 'run2']);
  });
}

test('owner: a process holding the session\'s lock, working or idle', async () => {
  const [store] = await muse.stores(ctx);
  const found = (await muse.list(store, ctx)).find(each => each.nativeId === ID), lock = path.join(folder, '.session.lock');
  writeFileSync(lock, '');
  assert.deepEqual(await muse.owner(found, store, ctx), {state: 'none'});
  const handle = openSync(lock, 'r');
  try {
    utimesSync(log, new Date(), new Date());
    assert.deepEqual(await muse.owner(found, store, ctx), {state: 'running', holder: 'Muse'});
    const old = new Date(Date.now() - 60_000);
    utimesSync(log, old, old);
    assert.deepEqual(await muse.owner(found, store, ctx), {state: 'openElsewhere', holder: 'Muse'});
    assert.deepEqual(await muse.owner(found, store, {...ctx, ours: async pid => pid === process.pid}), {state: 'none'}, 'Aux\'s own Muse on it');
  } finally { closeSync(handle); }
});

test('resume continues it in Muse', () => {
  assert.deepEqual(muse.resume({nativeId: ID, cwd: project}), {argv: ['muse', 'resume', ID], cwd: project});
});
