import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import reader from '../../src/native-sessions/readers/opencode.mjs';
import {rowsOf} from '../../src/native-sessions/rows.mjs';

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const at = minute => Date.UTC(2026, 11, 1, 10, minute);

/** An OpenCode home: a database with v2 and v1 sessions, a legacy JSON-tree session, a config and an auth file. */
function fixture() {
  const home = mkdtempSync(path.join(tmpdir(), 'aux-ns-opencode-')), data = path.join(home, '.local', 'share', 'opencode');
  const runRoot = path.join(home, 'Library', 'Caches', 'dev.aux.agent-cli'), project = path.join(home, 'code', 'app');
  mkdirSync(data, {recursive: true});
  const db = new DatabaseSync(path.join(data, 'opencode.db'));
  db.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, fork_session_id TEXT, directory TEXT, title TEXT, model TEXT,
      time_created INTEGER, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER, time_suspended INTEGER, time_archived INTEGER);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
    CREATE INDEX session_message_type ON session_message (session_id, type, seq);
    CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT, data TEXT, PRIMARY KEY (message_id, ordinal));
    CREATE TABLE blob (hash TEXT PRIMARY KEY, mime TEXT, data BLOB);
    CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, model TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);
    CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, value TEXT, active INTEGER, time_updated INTEGER);`);
  const model = JSON.stringify({id: 'claude-sonnet-5', providerID: 'anthropic'});
  const session = db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  session.run('ses_main', 'p', null, 'ses_origin', project, 'Fix the build', model, at(0), at(30), Date.now(), at(1), null, null);
  session.run('ses_child', 'p', 'ses_main', null, project, 'Check docs', model, at(5), at(6), at(5), at(6), null, null);
  session.run('ses_aux', 'p', null, null, path.join(runRoot, 'run-1'), 'Aux run', model, at(7), at(8), null, null, null, null);
  session.run('ses_busy', 'p', null, null, project, 'Busy', model, at(7), Date.now(), Date.now(), at(7), null, null);
  session.run('ses_paused', 'p', null, null, project, 'Paused', model, at(7), Date.now(), Date.now(), null, Date.now(), null);
  const message = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)'), part = db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?)');
  let seq = 0;
  const add = (sessionId, id, type, fields, parts = []) => {
    message.run(id, sessionId, type, ++seq, at(seq), JSON.stringify({...fields, time: {created: at(seq)}}));
    parts.forEach((each, ordinal) => part.run(id, sessionId, ordinal, each.type, each.id ?? null, JSON.stringify(each)));
  };
  const tool = (id, name, state) => ({type: 'tool', id, name, state, time: {created: at(2), ran: at(2), completed: at(3)}});
  db.prepare('INSERT INTO blob VALUES (?, ?, ?)').run('abc', 'image/png', PNG);
  add('ses_main', 'msg_1', 'user', {text: 'Fix the build', files: [{uri: 'media:abc', mime: 'image/png', name: 'a.png'}]});
  add('ses_main', 'msg_2', 'assistant', {agent: 'build', model: {id: 'claude-sonnet-5', providerID: 'anthropic'}, content: [],
    tokens: {input: 100, output: 20, reasoning: 5, cache: {read: 50, write: 10}}}, [
    {type: 'reasoning', text: 'Looking at the failure.'},
    tool('call_1', 'shell', {status: 'completed', input: {command: 'npm test'}, content: [{type: 'text', text: '1 failing'}]}),
    tool('call_2', 'edit', {status: 'completed', input: {filePath: 'src/a.ts'}, content: [{type: 'text', text: 'Edited'}],
      metadata: {files: [{file: 'src/a.ts', status: 'modified', patch: 'Index: src/a.ts\n===\n--- src/a.ts\n+++ src/a.ts\n@@ -1 +1 @@\n-old\n+new'}]}}),
    tool('call_3', 'subagent', {status: 'completed', input: {description: 'Check docs', prompt: 'Read the docs', agent: 'explore'},
      content: [{type: 'text', text: 'Docs are fine'}], metadata: {sessionID: 'ses_child'}}),
    tool('call_4', 'read', {status: 'completed', input: {filePath: 'shot.png'}, content: [{type: 'file', uri: `data:image/png;base64,${PNG.toString('base64')}`, mime: 'image/png'}]}),
    {type: 'text', text: 'Fixed it.'},
  ]);
  add('ses_main', 'msg_3', 'compaction', {status: 'completed', reason: 'auto', summary: 'Fixed the build.'});
  add('ses_main', 'msg_4', 'user', {text: 'Now ship it'});
  add('ses_main', 'msg_5', 'idle', {outcome: 'failed', error: {type: 'provider.quota', message: 'Quota reached'}});
  add('ses_child', 'msg_6', 'user', {text: 'Read the docs'});
  add('ses_child', 'msg_7', 'assistant', {model: {id: 'claude-haiku-5', providerID: 'anthropic'}, content: []},
    [tool('call_5', 'read', {status: 'completed', input: {filePath: 'docs/a.md'}, content: [{type: 'text', text: 'x'}]})]);
  add('ses_aux', 'msg_8', 'user', {text: 'Hi'});
  db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?)').run('ses_old', null, project, 'Old session', null, at(0), at(9));
  const v1 = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)'), v1Part = db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)');
  v1.run('msg_a', 'ses_old', at(1), JSON.stringify({role: 'user', time: {created: at(1)}}));
  v1Part.run('prt_a1', 'msg_a', 'ses_old', JSON.stringify({type: 'text', text: 'Old question'}));
  v1Part.run('prt_a2', 'msg_a', 'ses_old', JSON.stringify({type: 'file', url: `data:image/png;base64,${PNG.toString('base64')}`, mime: 'image/png'}));
  v1.run('msg_b', 'ses_old', at(2), JSON.stringify({role: 'assistant', parentID: 'msg_a', modelID: 'gpt-6', providerID: 'openai', time: {created: at(2)},
    tokens: {input: 10, output: 2, reasoning: 0, cache: {read: 0, write: 0}}}));
  v1Part.run('prt_b1', 'msg_b', 'ses_old', JSON.stringify({type: 'tool', tool: 'bash', callID: 'call_v1', state: {status: 'completed', input: {command: 'ls'}, output: 'a.ts', time: {start: at(2), end: at(2)}}}));
  v1Part.run('prt_b2', 'msg_b', 'ses_old', JSON.stringify({type: 'text', text: 'Old answer'}));
  const credential = db.prepare('INSERT INTO credential VALUES (?, ?, ?, ?, ?)');
  credential.run('c1', 'openrouter', JSON.stringify({type: 'key', key: 'test-key-openrouter'}), 1, at(0));
  credential.run('c2', 'github', JSON.stringify({type: 'oauth', access: 'test-oauth'}), 1, at(0));
  db.close();

  const storage = path.join(data, 'storage');
  for (const folder of ['session/proj', 'message/ses_json', 'part/msg_j1', 'part/msg_j2']) mkdirSync(path.join(storage, folder), {recursive: true});
  writeFileSync(path.join(storage, 'session/proj/ses_json.json'), JSON.stringify({id: 'ses_json', directory: project, title: 'From JSON', time: {created: at(0), updated: at(4)}}));
  writeFileSync(path.join(storage, 'message/ses_json/msg_j1.json'), JSON.stringify({id: 'msg_j1', role: 'user', time: {created: at(1)}}));
  writeFileSync(path.join(storage, 'message/ses_json/msg_j2.json'), JSON.stringify({id: 'msg_j2', role: 'assistant', parentID: 'msg_j1', time: {created: at(2)}}));
  writeFileSync(path.join(storage, 'part/msg_j1/prt_1.json'), JSON.stringify({type: 'text', text: 'JSON question'}));
  writeFileSync(path.join(storage, 'part/msg_j2/prt_2.json'), JSON.stringify({type: 'text', text: 'JSON answer'}));
  writeFileSync(path.join(data, 'auth.json'), JSON.stringify({anthropic: {type: 'api', key: 'test-key-anthropic'}, openai: {type: 'oauth', access: 'x'}}));
  mkdirSync(path.join(home, '.config', 'opencode'), {recursive: true});
  writeFileSync(path.join(home, '.config', 'opencode', 'opencode.jsonc'), `{
    // servers
    "mcp": {"servers": {
      "files": {"type": "local", "command": ["npx", "files-mcp"], "environment": {"ROOT": "/tmp"}},
      "docs": {"type": "remote", "url": "https://docs.example/mcp", "headers": {"X-Team": "aux"}},
      "off": {"type": "local", "command": ["off"], "disabled": true}
    }}
  }`);
  return {home, project, ctx: {home, env: {}, runRoot, auxLogins: {claude: [], codex: []}}};
}

const listed = async ctx => {
  const [store] = await reader.stores(ctx);
  return {store, entries: new Map((await reader.list(store, ctx)).map(entry => [entry.nativeId, entry]))};
};

test('lists v2, v1 and JSON-tree sessions with sub-agents and Aux runs marked', async () => {
  const {project, ctx} = fixture();
  const {store, entries} = await listed(ctx);
  assert.equal(store.id, 'opencode:~/.local/share/opencode/opencode.db');
  assert.deepEqual([...entries.keys()].sort(), ['ses_aux', 'ses_busy', 'ses_child', 'ses_json', 'ses_main', 'ses_old', 'ses_paused']);
  const main = entries.get('ses_main');
  assert.equal(main.cwd, project);
  assert.equal(main.turns, 2);
  assert.equal(main.model, 'anthropic/claude-sonnet-5');
  assert.equal(main.created, at(0));
  assert.equal(main.sig, String(at(30)));
  assert.equal(main.data.forkOf, 'ses_origin');
  assert.equal(entries.get('ses_child').parentId, 'ses_main');
  assert.equal(entries.get('ses_aux').aux, true);
  assert.equal(main.aux, undefined);
  assert.equal(entries.get('ses_old').data.source, 'v1');
  assert.equal(entries.get('ses_old').turns, 1);
  assert.equal(entries.get('ses_json').data.source, 'json');
  assert.equal(entries.get('ses_json').turns, 1);
});

test('reads a v2 session: words, thinking, steps with diffs and images, a sub-agent, usage, compaction and a failed turn', async () => {
  const {ctx} = fixture();
  const {store, entries} = await listed(ctx);
  const {turns} = await reader.read(entries.get('ses_main'), store, ctx);
  assert.deepEqual(turns.map(turn => turn.mark), ['msg_2', undefined, undefined]);
  const rows = rowsOf(turns);
  // Each step's result comes before the next step, as OpenCode ran them.
  assert.deepEqual(rows.map(row => row.role), ['user', 'assistant', 'toolResult', 'assistant', 'toolResult', 'assistant', 'toolResult', 'assistant', 'toolResult',
    'assistant', 'compaction', 'user', 'assistant']);
  assert.equal(rows[0].content[0].text, 'Fix the build');
  assert.deepEqual(rows[0].content[1], {type: 'image', data: PNG.toString('base64'), mimeType: 'image/png'});
  const replies = rows.filter(row => row.role === 'assistant');
  assert.equal(replies[0].provider, 'opencode-cli');
  assert.equal(replies[0].model, 'anthropic/claude-sonnet-5');
  assert.deepEqual(replies.slice(0, 5).flatMap(row => row.content).map(block => block.type === 'toolCall' ? block.name : block.type),
    ['thinking', 'bash', 'edit_file', 'subagent', 'read_file', 'text']);
  assert.match(rows[3].content[0].arguments.diff, /^--- src\/a.ts/);
  assert.equal(rows[2].content[0].text, '1 failing');
  assert.deepEqual(rows[6].details.cliAgent.work.map(call => call.name), ['read_file']);
  assert.equal(rows[6].details.cliAgent.model.modelId, 'anthropic/claude-haiku-5');
  assert.equal(rows[8].content[0].type, 'image');
  assert.equal(rows[9].content[0].text, 'Fixed it.');
  assert.deepEqual([rows[9].usage.input, rows[9].usage.output, rows[9].usage.cacheRead, rows[9].usage.cacheWrite], [100, 25, 50, 10]);
  assert.equal(rows[10].summary, 'Fixed the build.');
  assert.equal(rows[12].stopReason, 'error');
  assert.equal(rows[12].errorMessage, 'Quota reached');
});

test('reads v1 and JSON-tree sessions in the same shape', async () => {
  const {ctx} = fixture();
  const {store, entries} = await listed(ctx);
  const old = rowsOf((await reader.read(entries.get('ses_old'), store, ctx)).turns);
  assert.deepEqual(old.map(row => row.role), ['user', 'assistant', 'toolResult', 'assistant']);
  assert.equal(old[0].content[1].type, 'image');
  assert.equal(old[1].content[0].name, 'bash');
  assert.equal(old[2].content[0].text, 'a.ts');
  assert.equal(old[3].content[0].text, 'Old answer');
  const json = rowsOf((await reader.read(entries.get('ses_json'), store, ctx)).turns);
  assert.deepEqual(json.map(row => [row.role, row.content[0].text]), [['user', 'JSON question'], ['assistant', 'JSON answer']]);
});

test('sees a busy session as running; a suspended, stale or idle one as free', async () => {
  const {ctx} = fixture();
  const {store, entries} = await listed(ctx);
  assert.deepEqual(await reader.owner(entries.get('ses_busy'), store, ctx), {state: 'running', holder: 'OpenCode'});
  assert.deepEqual(await reader.owner(entries.get('ses_main'), store, ctx), {state: 'none'});
  assert.deepEqual(await reader.owner(entries.get('ses_paused'), store, ctx), {state: 'none'});
  assert.deepEqual(await reader.owner(entries.get('ses_child'), store, ctx), {state: 'none'});
});

test('resumes and forks with OpenCode itself', async () => {
  const {project, ctx} = fixture();
  const {store, entries} = await listed(ctx);
  assert.deepEqual(reader.resume(entries.get('ses_main'), store), {argv: ['opencode', '-s', 'ses_main'], cwd: project});
  assert.deepEqual(reader.fork(entries.get('ses_main'), store).argv, ['opencode', 'mini', '-s', 'ses_main', '--fork']);
  assert.deepEqual(reader.resume(entries.get('ses_old'), store).argv, ['opencode']);
  assert.equal(reader.fork(entries.get('ses_old'), store), undefined);
});

test('offers MCP servers from the config and API keys from auth.json and the credential table', async () => {
  const {ctx} = fixture();
  const items = new Map((await reader.setup(ctx)).map(item => [item.id, item]));
  assert.deepEqual(items.get('mcp:opencode:files').value, {name: 'files', transport: 'stdio', command: 'npx', args: ['files-mcp'], env: {ROOT: '/tmp'}});
  assert.deepEqual(items.get('mcp:opencode:docs').value, {name: 'docs', transport: 'http', url: 'https://docs.example/mcp', headers: {'X-Team': 'aux'}});
  assert.equal(items.has('mcp:opencode:off'), false);
  assert.deepEqual(items.get('key:opencode:anthropic').value, {provider: 'anthropic', key: 'test-key-anthropic'});
  assert.deepEqual(items.get('key:opencode:openrouter').value, {provider: 'openrouter', key: 'test-key-openrouter'});
  assert.equal(items.has('key:opencode:openai'), false);
  assert.equal(items.has('key:opencode:github'), false);
});

test('a session Aux ran reads back with the person\'s words alone: what Aux told the CLI ahead of them is left out', async () => {
  const {createTranscript} = await import('../../src/native-sessions/rows.mjs');
  const t = createTranscript({provider: 'opencode-cli'});
  // ACP's separate blocks (acp.mjs), and one text as OpenCode keeps a message's parts.
  t.user([{type: 'text', text: '<aux-instructions>\nYou are Aux.\n</aux-instructions>'}, {type: 'text', text: 'Fix the tests'}], at(1));
  t.text('Fixed.', at(2));
  t.user('<aux-instructions>\nYou are Aux.\n</aux-instructions>\n\nAdd a clamp', at(3));
  t.text('Added.', at(4));
  // A turn that only went on after a decline (acp.mjs declineNote) adds no message of the person's.
  t.user('<aux-instructions>\nThe person declined the command `rm -rf build`. It did not run.\n</aux-instructions>', at(5));
  t.text(' And went on.', at(6));
  const users = t.done().flatMap(turn => turn.rows).filter(row => row.role === 'user').map(row => row.content.map(block => block.text).join(''));
  assert.deepEqual(users, ['Fix the tests', 'Add a clamp']);
});
