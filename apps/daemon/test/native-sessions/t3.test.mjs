import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import reader from '../../src/native-sessions/readers/t3.mjs';
import {rowsOf} from '../../src/native-sessions/rows.mjs';

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

/* See THIRD_PARTY.md for applicable source credits. */
function fixture() {
  const home = mkdtempSync(path.join(tmpdir(), 'aux-ns-t3-')), state = path.join(home, '.t3', 'userdata');
  const runRoot = path.join(home, 'Library', 'Caches', 'dev.aux.agent-cli'), project = path.join(home, 'code', 'app');
  mkdirSync(path.join(state, 'attachments'), {recursive: true});
  mkdirSync(project, {recursive: true});
  writeFileSync(path.join(state, 'attachments', 'img-1.png'), PNG);
  writeFileSync(path.join(project, 't3.json'), JSON.stringify({scripts: [{name: 'Dev', command: 'npm run dev', icon: 'play'}]}));
  writeFileSync(path.join(state, 'settings.json'), JSON.stringify({
    providerInstances: {codex_work: {driver: 'codex', config: {homePath: '~/.codex-work'}}, acpRegistry_devin: {driver: 'acpRegistry', config: {agentId: 'devin'}}},
    mcpServers: {
      files: {enabled: true, transport: {type: 'stdio', command: 'npx', args: ['files-mcp'], env: [{name: 'ROOT', value: '/tmp', sensitive: false}, {name: 'TOKEN', value: '', sensitive: true}]}},
      docs: {enabled: true, transport: {type: 'http', url: 'https://docs.example/mcp', headers: []}},
      off: {enabled: false, transport: {type: 'stdio', command: 'off', args: [], env: []}},
    },
  }));
  const db = new DatabaseSync(path.join(state, 'statev2.sqlite'));
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, created_at TEXT, updated_at TEXT,
      deleted_at TEXT, active_provider_thread_id TEXT, payload_json TEXT, provider_instance_id TEXT);
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, scripts_json TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, provider_instance_id TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, type TEXT, parent_item_id TEXT, ordinal INTEGER, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT, status TEXT);
    CREATE TABLE provider_session_runtime (thread_id TEXT PRIMARY KEY, status TEXT);`);
  const project_ = db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, ?, ?)');
  project_.run('p1', 'App', project, '[]', null);
  project_.run('p2', 'Old', path.join(home, 'old'), JSON.stringify([{name: 'Test', command: 'npm test'}]), null);
  const thread = db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const payload = extra => JSON.stringify({branch: 'main', worktreePath: null, modelSelection: {instanceId: 'codex_work', model: 'gpt-6'}, lineage: {}, ...extra});
  thread.run('th-1', 'p1', 'Main', '2026-12-01T10:00:00.000Z', '2026-12-01T11:00:00.000Z', null, 'pt-1', payload({worktreePath: path.join(home, 'wt')}), 'codex_work');
  thread.run('thread:subagent:1', 'p1', 'Helper', '2026-12-01T10:10:00.000Z', '2026-12-01T10:20:00.000Z', null, null,
    payload({lineage: {parentThreadId: 'th-1', relationshipToParent: 'subagent', rootThreadId: 'th-1'}}), 'codex_work');
  thread.run('import:claudeAgent:claude-1', 'p1', 'Imported', '2026-11-01T10:00:00.000Z', '2026-11-01T10:00:00.000Z', null, null, payload({}), 'claudeAgent');
  thread.run('th-aux', 'p1', 'Aux run', '2026-12-02T10:00:00.000Z', '2026-12-02T10:00:00.000Z', null, 'pt-2', payload({worktreePath: path.join(runRoot, 'run-1')}), 'codex');
  thread.run('th-devin', 'p1', 'Devin', '2026-12-03T10:00:00.000Z', '2026-12-03T10:00:00.000Z', null, 'pt-3', payload({}), 'acpRegistry_devin');
  thread.run('th-gone', 'p1', 'Deleted', '2026-12-03T10:00:00.000Z', '2026-12-03T10:00:00.000Z', '2026-12-04T10:00:00.000Z', null, payload({}), 'codex');
  const providerThread = db.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?)');
  const ref = (driver, nativeId) => JSON.stringify({nativeThreadRef: {driver, nativeId, strength: 'strong'}});
  providerThread.run('pt-1', 'th-1', 'codex', 'codex_work', ref('codex', 'codex-native-1'));
  providerThread.run('pt-2', 'th-aux', 'codex', 'codex', ref('codex', 'codex-native-2'));
  providerThread.run('pt-3', 'th-devin', 'acpRegistry', 'acpRegistry_devin', ref('acpRegistry', 'devin-1'));
  const item = db.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?)');
  let ordinal = 0;
  const add = (thread, run, type, fields, parent = null) => {
    const id = `${thread}-item-${++ordinal}`, at = new Date(Date.UTC(2026, 11, 1, 10, 0, ordinal)).toISOString();
    item.run(id, thread, run, type, parent, ordinal, JSON.stringify({type, status: 'completed', startedAt: at, completedAt: at, updatedAt: at, ...fields}));
    return id;
  };
  add('th-1', 'run-1', 'user_message', {messageId: 'm1', inputIntent: 'turn_start', text: 'Fix the build', attachments: [{type: 'image', id: 'img-1', name: 'a.png', mimeType: 'image/png', sizeBytes: 8}]});
  add('th-1', 'run-1', 'reasoning', {text: 'Looking at the failure.'});
  add('th-1', 'run-1', 'command_execution', {input: 'npm test', output: '1 failing', exitCode: 1});
  add('th-1', 'run-1', 'file_change', {fileName: 'src/a.ts', diffStr: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new'});
  const task = add('th-1', 'run-1', 'dynamic_tool', {toolName: 'Task', input: {description: 'Check docs', prompt: 'Read the docs'}, output: [{type: 'content', content: {type: 'text', text: 'Docs are fine'}}]});
  add('th-1', 'run-1', 'subagent', {subagentId: 'n1', childThreadId: 'thread:subagent:1', prompt: 'Read the docs', result: 'Docs are fine', title: 'Check docs'}, task);
  add('th-1', 'run-1', 'assistant_message', {messageId: 'm2', text: 'Fixed it.'});
  add('th-1', 'run-2', 'compaction', {driver: 'codex', summary: 'Fixed the build.', beforeTokenCount: 9000});
  add('th-1', 'run-2', 'user_message', {messageId: 'm3', inputIntent: 'turn_start', text: 'Now ship it'});
  add('th-1', 'run-2', 'error', {failure: {class: 'usage_limit', message: 'Usage limit reached', code: null, retryable: false}});
  add('thread:subagent:1', null, 'user_message', {messageId: 'm4', inputIntent: 'turn_start', text: 'Read the docs'});
  add('thread:subagent:1', null, 'dynamic_tool', {toolName: 'Read docs/a.md', input: {path: 'docs/a.md'}, output: 'x'});
  add('import:claudeAgent:claude-1', null, 'user_message', {messageId: 'm5', inputIntent: 'turn_start', text: 'Hi'});
  db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?)').run('run-2', 'th-1', 'running');
  db.close();
  return {home, project, ctx: {home, env: {}, runRoot, auxLogins: {claude: [], codex: []}}};
}

test('lists T3 threads with the native session each runs on', async () => {
  const {home, ctx} = fixture();
  const [store, ...rest] = await reader.stores(ctx);
  assert.equal(rest.length, 0);
  assert.equal(store.id, 't3:~/.t3');
  const entries = new Map((await reader.list(store, ctx)).map(entry => [entry.nativeId, entry]));
  assert.equal(entries.has('th-gone'), false);
  const main = entries.get('th-1');
  assert.equal(main.cwd, path.join(home, 'wt'));
  assert.equal(main.branch, 'main');
  assert.equal(main.model, 'gpt-6');
  assert.equal(main.turns, 2);
  assert.deepEqual([main.via, main.points], ['t3', {tool: 'codex', nativeId: 'codex-native-1'}]);
  assert.deepEqual(main.data.env, {CODEX_HOME: path.join(home, '.codex-work')});
  assert.equal(main.created, Date.parse('2026-12-01T10:00:00.000Z'));
  assert.equal(entries.get('thread:subagent:1').parentId, 'th-1');
  assert.deepEqual(entries.get('import:claudeAgent:claude-1').points, {tool: 'claude', nativeId: 'claude-1'});
  assert.equal(entries.get('th-aux').aux, true);
  assert.equal(entries.get('th-devin').points, undefined);
  assert.equal(entries.get('th-1').aux, undefined);
});

test('reads a thread from T3 turn items: words, thinking, steps, a sub-agent, an image, compaction and an error', async () => {
  const {ctx} = fixture();
  const [store] = await reader.stores(ctx);
  const main = (await reader.list(store, ctx)).find(entry => entry.nativeId === 'th-1');
  const {turns} = await reader.read(main, store, ctx);
  assert.deepEqual(turns.map(turn => turn.mark), ['run-1', 'run-2', 'run-2']);
  const rows = rowsOf(turns);
  assert.deepEqual(rows.map(row => row.role), ['user', 'assistant', 'toolResult', 'assistant', 'toolResult', 'assistant', 'toolResult', 'assistant', 'compaction', 'user', 'assistant']);
  assert.equal(rows[0].content[0].text, 'Fix the build');
  assert.equal(rows[0].content[1].type, 'image');
  assert.equal(rows[0].content[1].data, PNG.toString('base64'));
  assert.equal(rows[1].provider, 'openai-codex');
  assert.equal(rows[1].content[0].type, 'thinking');
  assert.equal(rows[1].content[1].name, 'bash');
  assert.equal(rows[2].isError, true);
  assert.equal(rows[2].content[0].text, '1 failing');
  assert.equal(rows[3].content[0].name, 'edit_file');
  assert.match(rows[3].content[0].arguments.diff, /\+new/);
  assert.equal(rows[5].content[0].name, 'subagent');
  assert.equal(rows[6].content[0].text, 'Docs are fine');
  assert.deepEqual(rows[6].details.cliAgent.work.map(call => call.name), ['read_file']);
  assert.equal(rows[7].content[0].text, 'Fixed it.');
  assert.equal(rows[8].summary, 'Fixed the build.');
  assert.equal(rows[8].tokensBefore, 9000);
  assert.equal(rows[10].stopReason, 'error');
  assert.equal(rows[10].errorMessage, 'Usage limit reached');
});

test('sees a running T3 run as the thread held', async () => {
  const {ctx} = fixture();
  const [store] = await reader.stores(ctx);
  const entries = await reader.list(store, ctx);
  assert.deepEqual(await reader.owner(entries.find(entry => entry.nativeId === 'th-1'), store, ctx), {state: 'running', holder: 'T3 Code'});
  assert.deepEqual(await reader.owner(entries.find(entry => entry.nativeId === 'th-aux'), store, ctx), {state: 'none'});
});

test('resumes a thread in its native tool, else opens T3 Code', async () => {
  const {home, ctx} = fixture();
  const [store] = await reader.stores(ctx);
  const entries = new Map((await reader.list(store, ctx)).map(entry => [entry.nativeId, entry]));
  assert.deepEqual(reader.resume(entries.get('th-1'), store),
    {argv: ['codex', 'resume', 'codex-native-1'], env: {CODEX_HOME: path.join(home, '.codex-work')}, cwd: path.join(home, 'wt')});
  assert.deepEqual(reader.resume(entries.get('import:claudeAgent:claude-1'), store).argv, ['claude', '--resume', 'claude-1']);
  assert.deepEqual(reader.resume(entries.get('th-devin'), store).argv, ['open', '-a', 'T3 Code']);
});

test('offers T3 projects with their scripts and T3 MCP servers', async () => {
  const {home, project, ctx} = fixture();
  const items = new Map((await reader.setup(ctx)).map(item => [item.id, item]));
  assert.deepEqual(items.get(`t3project:${project}`).value, {name: 'App', folder: project, scripts: [{name: 'Dev', command: 'npm run dev', icon: 'play'}]});
  assert.deepEqual(items.get(`t3project:${path.join(home, 'old')}`).value.scripts, [{name: 'Test', command: 'npm test'}]);
  assert.deepEqual(items.get('mcp:t3:files').value, {name: 'files', transport: 'stdio', command: 'npx', args: ['files-mcp'], env: {ROOT: '/tmp'}});
  assert.deepEqual(items.get('mcp:t3:docs').value, {name: 'docs', transport: 'http', url: 'https://docs.example/mcp', headers: {}});
  assert.equal(items.has('mcp:t3:off'), false);
});
