import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync, mkdtempSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import reader from '../../src/native-sessions/readers/cursor.mjs';
import {rowsOf} from '../../src/native-sessions/rows.mjs';

const at = minute => Date.UTC(2026, 11, 1, 16, minute);
const sha = data => createHash('sha256').update(data).digest();
/** A protobuf field: `field` with a varint `value`, or with length-delimited `bytes`. */
const field = (number, bytes) => typeof bytes === 'number' ? Buffer.from([number << 3, bytes]) : Buffer.concat([Buffer.from([(number << 3) | 2, bytes.length]), bytes]);

/** A chat's store: `earlier` messages written before the root's (summarized away), then the root's, a file blob and a
 * turn blob the reader must step over. */
function chat(dir, {earlier = [], listed = [], meta = {}}) {
  mkdirSync(dir, {recursive: true});
  const db = new DatabaseSync(path.join(dir, 'store.db'));
  db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB);');
  const put = data => { const id = sha(data); db.prepare('INSERT OR IGNORE INTO blobs VALUES (?, ?)').run(id.toString('hex'), data); return id; };
  for (const message of earlier) put(Buffer.from(JSON.stringify(message)));
  put(Buffer.from('{\n  "name": "a file the agent read"\n}'));
  const ids = listed.map(message => put(Buffer.from(JSON.stringify(message))));
  const turn = put(Buffer.concat([field(1, Buffer.alloc(40, 1))]));
  const root = put(Buffer.concat([...ids.map(id => field(1, id)), field(8, turn), field(10, 1)]));
  db.prepare("INSERT INTO meta VALUES ('0', ?)").run(Buffer.from(JSON.stringify({agentId: path.basename(dir), latestRootBlobId: root.toString('hex'), name: 'New Agent', ...meta})).toString('hex'));
  db.close();
  return dir;
}

function fixture() {
  const home = mkdtempSync(path.join(tmpdir(), 'aux-ns-cursor-')), runRoot = path.join(home, 'Library', 'Caches', 'dev.aux.agent-cli');
  const project = path.join(home, 'code', 'app'), root = path.join(home, '.cursor', 'chats'), workspace = path.join(root, 'b1946ac92492d2347c6235b4d2611184');
  const main = chat(path.join(workspace, 'main'), {
    earlier: [
      {role: 'system', content: 'You are Cursor.'},
      {role: 'user', content: [{type: 'text', text: '<user_info>\nOS Version: darwin\n</user_info>'}]},
      {role: 'user', id: 'u0', content: [{type: 'text', text: '<timestamp>Tuesday, Dec 1, 2026, 10:01 AM (UTC-6)</timestamp>\n<user_query>\nStart the app\n</user_query>'}]},
      {role: 'assistant', id: 'a0', content: [{type: 'text', text: 'Started.'}]},
    ],
    listed: [
      {role: 'system', content: 'You are Cursor.'},
      {role: 'user', content: '<conversation_summary>Summary of the work</conversation_summary>', providerOptions: {cursor: {isSummary: true}}},
      {role: 'user', id: 'u1', content: [{type: 'text', text: '<timestamp>Tuesday, Dec 1, 2026, 10:05 AM (UTC-6)</timestamp>\n<user_query>\nFix the build\n</user_query>'},
        {type: 'image', image: {__type: 'Uint8Array', hex: '89504e47'}, mimeType: 'image/png'}]},
      {role: 'assistant', id: 'a1', content: [{type: 'reasoning', text: 'Looking', providerOptions: {cursor: {modelName: 'gpt-6'}}}, {type: 'redacted-reasoning', data: 'x'},
        {type: 'text', text: 'Reading it.'}, {type: 'tool-call', toolCallId: 't1', toolName: 'Read', args: {path: 'a.js'}}]},
      {role: 'tool', id: 'r1', content: [{type: 'tool-result', toolCallId: 't1', toolName: 'Read', result: 'const a = 1;',
        experimental_content: [{type: 'text', text: 'const a = 1;'}, {type: 'image', data: 'R0lG', mimeType: 'image/gif'}]}]},
      {role: 'assistant', id: 'a2', content: [{type: 'tool-call', toolCallId: 't2', toolName: 'Task', args: {description: 'Check docs', prompt: 'Read the docs', subagent_type: 'explore'}}]},
      {role: 'tool', id: 'r2', content: [{type: 'tool-result', toolCallId: 't2', toolName: 'Task', experimental_content: [{type: 'text', text: 'Docs are fine'}]}]},
      {role: 'user', content: [{type: 'text', text: '<timestamp>Tuesday, Dec 1, 2026, 10:09 AM (UTC-6)</timestamp>\n<system_notification>A task finished</system_notification>'}]},
      {role: 'assistant', id: 'a3', content: [{type: 'text', text: 'Done.'}]},
    ]});
  writeFileSync(path.join(main, 'meta.json'), JSON.stringify({schemaVersion: 1, createdAtMs: at(0), updatedAtMs: at(10), hasConversation: true, cwd: project, title: 'Fix the build'}));
  chat(path.join(root, 'other-workspace', 'child'), {listed: [
    {role: 'user', content: [{type: 'text', text: 'Read the docs'}]},
    {role: 'assistant', content: [{type: 'tool-call', toolCallId: 'k1', toolName: 'Grep', args: {pattern: 'x'}}, {type: 'tool-call', toolCallId: 'k2', toolName: 'Read', args: {path: 'd.md'}}]},
  ], meta: {lastUsedModel: 'composer-2', createdAt: at(6), subagentInfo: {parentAgentId: 'main', rootParentAgentId: 'main', toolCallId: 't2', typeName: 'explore'}}});
  const aux = chat(path.join(workspace, 'aux'), {listed: [{role: 'user', content: 'hi'}]});
  writeFileSync(path.join(aux, 'meta.json'), JSON.stringify({createdAtMs: at(0), updatedAtMs: at(1), hasConversation: true, cwd: path.join(runRoot, 'run-1')}));
  mkdirSync(path.join(workspace, 'empty'));
  writeFileSync(path.join(workspace, 'empty', 'meta.json'), JSON.stringify({createdAtMs: at(0), updatedAtMs: at(0), hasConversation: false, cwd: project}));
  return {home, project, main, ctx: {home, env: {}, runRoot, auxLogins: {claude: [], codex: []}}};
}

test('Cursor lists chats from meta.json, hiding Aux runs, empty chats and sub-agents (named in their store)', async () => {
  const {home, ctx, project, main} = fixture();
  const [store] = await reader.stores(ctx);
  assert.deepEqual(store, {id: 'cursor:~/.cursor', root: path.join(home, '.cursor', 'chats')});
  const entries = await reader.list(store, ctx), byId = Object.fromEntries(entries.map(entry => [entry.nativeId, entry]));
  assert.deepEqual(Object.keys(byId).sort(), ['aux', 'child', 'main']);
  assert.deepEqual({title: byId.main.title, cwd: byId.main.cwd, created: byId.main.created, path: byId.main.path, children: byId.main.data.children},
    {title: 'Fix the build', cwd: project, created: at(0), path: main, children: {t2: byId.child.path}});
  assert.deepEqual({parentId: byId.child.parentId, cwd: byId.child.cwd}, {parentId: 'main', cwd: project});
  assert.equal(byId.aux.aux, true);
  const known = new Map([['main', {...byId.main, title: 'kept'}]]);
  assert.equal((await reader.list(store, {...ctx, known})).find(entry => entry.nativeId === 'main').title, 'kept');
});

test('Cursor reads the root\'s messages after the ones summarized away: queries, reasoning, steps, sub-agents, times and marks', async () => {
  const {ctx} = fixture();
  const [store] = await reader.stores(ctx), entry = (await reader.list(store, ctx)).find(each => each.nativeId === 'main');
  const {turns} = await reader.read(entry, store, ctx), rows = rowsOf(turns);
  assert.deepEqual(rows.map(row => row.role), ['user', 'assistant', 'compaction', 'user', 'assistant', 'toolResult', 'assistant', 'toolResult', 'assistant']);
  assert.deepEqual(turns.map(turn => turn.mark), ['a0', undefined, 'a3']);
  assert.deepEqual(rows[0].content, [{type: 'text', text: 'Start the app'}]);
  assert.equal(rows[0].timestamp, Date.parse('2026-12-01T16:01:00Z'));
  assert.equal(rows[2].summary, '<conversation_summary>Summary of the work</conversation_summary>');
  assert.deepEqual(rows[3].content, [{type: 'text', text: 'Fix the build'}, {type: 'image', data: Buffer.from('89504e47', 'hex').toString('base64'), mimeType: 'image/png'}]);
  assert.deepEqual(rows[4].content.slice(0, 3), [{type: 'thinking', thinking: 'Looking'}, {type: 'thinking', thinking: '', redacted: true}, {type: 'text', text: 'Reading it.'}]);
  assert.deepEqual({name: rows[4].content[3].name, model: rows[4].model}, {name: 'read_file', model: 'gpt-6'});
  assert.deepEqual(rows[5].content, [{type: 'text', text: 'const a = 1;'}, {type: 'image', data: 'R0lG', mimeType: 'image/gif'}]);
  assert.equal(rows[6].content[0].name, 'subagent');
  const agent = rows[7].details.cliAgent;
  assert.deepEqual({text: rows[7].content[0].text, model: agent.model.modelId, startedAt: agent.startedAt, work: agent.work.map(work => work.name)},
    {text: 'Docs are fine', model: 'composer-2', startedAt: at(6), work: ['rg', 'read_file']});
  // Cursor's notification is not the person's: the reply after it stays in the turn.
  assert.deepEqual(rows[8].content, [{type: 'text', text: 'Done.'}]);
});

test('Cursor chats are running while their write-ahead log is written, and resume in their workspace', async () => {
  const {ctx, main, project} = fixture();
  const [store] = await reader.stores(ctx), entry = (await reader.list(store, ctx)).find(each => each.nativeId === 'main');
  assert.deepEqual(await reader.owner(entry, store, ctx), {state: 'none'});
  writeFileSync(path.join(main, 'store.db-wal'), '');
  assert.deepEqual(await reader.owner(entry, store, ctx), {state: 'running', holder: 'Cursor'});
  utimesSync(path.join(main, 'store.db-wal'), new Date(at(0)), new Date(at(0)));
  assert.deepEqual(await reader.owner(entry, store, ctx), {state: 'none'});
  assert.deepEqual(reader.resume(entry, store), {argv: ['cursor-agent', '--workspace', project, '--resume', 'main'], cwd: project});
});

test('a turn\'s time is the one its <timestamp> names, in the offset it gives, whatever zone this Mac is in', async () => {
  const {ctx} = fixture(), zone = process.env.TZ;
  const [store] = await reader.stores(ctx), entry = (await reader.list(store, ctx)).find(each => each.nativeId === 'main');
  try {
    for (const TZ of ['UTC', 'America/Chicago', 'Asia/Kolkata']) {
      process.env.TZ = TZ;
      const users = rowsOf((await reader.read(entry, store, ctx)).turns).filter(row => row.role === 'user');
      assert.deepEqual(users.map(row => row.timestamp), [Date.parse('2026-12-01T16:01:00Z'), Date.parse('2026-12-01T16:05:00Z')], TZ);
    }
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});
