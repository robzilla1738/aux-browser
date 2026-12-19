import assert from 'node:assert/strict';
import {appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, truncateSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import claude from '../../src/native-sessions/readers/claude.mjs';
import {rowsOf} from '../../src/native-sessions/rows.mjs';

const home = mkdtempSync(path.join(tmpdir(), 'aux-ns-claude-')), runRoot = path.join(home, 'Library', 'Caches', 'dev.aux.agent-cli');
const project = path.join(home, 'code', 'app'), slug = project.replace(/[^A-Za-z0-9-]/g, '-');
const config = path.join(home, '.claude'), projects = path.join(config, 'projects', slug);
const ID = '11111111-1111-4111-8111-111111111111', AUX_ID = '22222222-2222-4222-8222-222222222222', SECOND_ID = '33333333-3333-4333-8333-333333333333';
const jsonl = (file, records) => { mkdirSync(path.dirname(file), {recursive: true}); writeFileSync(file, records.map(record => JSON.stringify(record)).join('\n') + '\n'); };
const json = (file, value) => { mkdirSync(path.dirname(file), {recursive: true}); writeFileSync(file, JSON.stringify(value)); };

let clock = Date.parse('2026-12-01T10:00:00Z');
const base = (uuid, parentUuid) => ({uuid, parentUuid, sessionId: ID, cwd: project, gitBranch: 'main', entrypoint: 'cli', timestamp: new Date(clock += 1000).toISOString()});
const user = (uuid, parentUuid, content, extra = {}) => ({...base(uuid, parentUuid), type: 'user', message: {role: 'user', content}, ...extra});
const reply = (uuid, parentUuid, id, block, usage = {input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 7}) =>
  ({...base(uuid, parentUuid), type: 'assistant', message: {id, model: 'claude-opus-5-5', role: 'assistant', content: [block], usage}});
const result = (uuid, parentUuid, id, content, extra = {}) => user(uuid, parentUuid, [{type: 'tool_result', tool_use_id: id, content, ...extra.block}], {sourceToolAssistantUUID: parentUuid, ...extra.record});
const PNG = 'iVBORw0KGgo=';

const transcript = path.join(projects, `${ID}.jsonl`), sessionDir = path.join(projects, ID);
const persisted = path.join(sessionDir, 'tool-results', 'big.txt');
jsonl(transcript, [
  {type: 'queue-operation', operation: 'enqueue', sessionId: ID},
  user('u1', null, [{type: 'text', text: '<system-reminder>context</system-reminder>Fix the build'}, {type: 'image', source: {type: 'base64', media_type: 'image/png', data: PNG}}]),
  {type: 'attachment', uuid: 'att1', parentUuid: 'u1', sessionId: ID, cwd: project, timestamp: new Date(clock).toISOString()},
  reply('a1', 'att1', 'msg1', {type: 'thinking', thinking: 'Reading the error', signature: 'sig'}),
  reply('a2', 'a1', 'msg1', {type: 'text', text: 'Looking.'}),
  reply('a3', 'a2', 'msg1', {type: 'tool_use', id: 'call-read', name: 'Read', input: {file_path: 'a.js'}}),
  // A second call in the same reply: each result hangs off its own call's line.
  reply('a4', 'a3', 'msg1', {type: 'tool_use', id: 'call-bash', name: 'Bash', input: {command: 'npm test'}}),
  result('r1', 'a3', 'call-read', [{type: 'text', text: 'a = 1'}, {type: 'image', source: {type: 'base64', media_type: 'image/jpeg', data: '/9j/'}}]),
  result('r2', 'a4', 'call-bash', '<persisted-output>\nOutput too large (2KB). Full output saved to: x\n</persisted-output>',
    {block: {is_error: true}, record: {toolUseResult: {persistedOutputPath: persisted, stdout: ''}}}),
  reply('a5', 'r2', 'msg2', {type: 'thinking', thinking: '', signature: 'opaque'}),
  reply('a6', 'a5', 'msg2', {type: 'tool_use', id: 'call-agent', name: 'Agent', input: {description: 'Find tests', prompt: 'Look for tests', subagent_type: 'Explore'}}),
  result('r3', 'a6', 'call-agent', [{type: 'text', text: 'Found 3 tests'}], {record: {toolUseResult: {agentId: 'abc', status: 'completed'}}}),
  reply('a7', 'r3', 'msg3', {type: 'tool_use', id: 'call-bg', name: 'Agent', input: {description: 'Background', prompt: 'Watch'}}),
  result('r4', 'a7', 'call-bg', 'Async agent launched successfully.', {record: {toolUseResult: {agentId: 'bg1', isAsync: true, status: 'async_launched'}}}),
  reply('a8', 'r4', 'msg4', {type: 'tool_use', id: 'call-search', name: 'ToolSearch', input: {query: 'x'}}),
  result('r5', 'a8', 'call-search', [{type: 'tool_reference', tool_name: 'Grep'}]),
  reply('a9', 'r5', 'msg5', {type: 'text', text: 'Done.'}, {input_tokens: 20, output_tokens: 8, cache_read_input_tokens: 0, cache_creation_input_tokens: 0}),
  {type: 'system', subtype: 'stop_hook_summary', uuid: 's1', parentUuid: 'a9', sessionId: ID, timestamp: new Date(clock += 1000).toISOString()},
  // Claude Code's own turn: a task's report wakes it.
  user('n1', 's1', '<task-notification>\n<task-id>bg1</task-id>\n<tool-use-id>call-bg</tool-use-id>\n<status>completed</status>\n<summary>Watched</summary>\n<result>All quiet</result>\n</task-notification>',
    {origin: {kind: 'task-notification'}, promptSource: 'system', turnOrigin: 'task_notification'}),
  reply('a10', 'n1', 'msg6', {type: 'text', text: 'Noted.'}),
  user('m1', 'a10', 'Caveat: local command', {isMeta: true}),
  user('c1', 'm1', '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>'),
  user('o1', 'c1', '<local-command-stdout>Set model</local-command-stdout>'),
  user('h1', 'o1', '<side-sessions-event>opened</side-sessions-event>', {promptSource: 'sdk', turnOrigin: 'sdk'}),
  {type: 'system', subtype: 'compact_boundary', uuid: 'cb1', parentUuid: null, logicalParentUuid: 'h1', sessionId: ID, timestamp: new Date(clock += 1000).toISOString(),
    compactMetadata: {trigger: 'auto', preTokens: 150000}},
  user('cs1', 'cb1', 'Summary of the work so far', {isCompactSummary: true, isVisibleInTranscriptOnly: true}),
  user('u2', 'cs1', 'Now ship it', {promptSource: 'typed', turnOrigin: 'human', origin: {kind: 'human'}}),
  reply('b1', 'u2', 'msg7', {type: 'text', text: 'Shipping.'}),
  // An abandoned branch from a rewind: written before the branch that stands.
  user('x1', 'b1', 'An edit that was undone'),
  reply('x2', 'x1', 'msg8', {type: 'text', text: 'Undone reply'}),
  user('u3', 'b1', 'Then tag it'),
  reply('b2', 'u3', 'msg9', {type: 'text', text: 'Tagged.'}),
  // Claude Code's stand-in reply for an API error.
  {...reply('b3', 'b2', 'msg10', {type: 'text', text: 'Rate limited'}), error: 'rate_limit', isApiErrorMessage: true},
  {type: 'custom-title', customTitle: 'Old title', sessionId: ID},
  {type: 'ai-title', aiTitle: 'Fixing the build', sessionId: ID},
  {type: 'custom-title', customTitle: 'Build fix', sessionId: ID},
  {type: 'last-prompt', leafUuid: 'b3', sessionId: ID},
]);
mkdirSync(path.dirname(persisted), {recursive: true});
writeFileSync(persisted, 'the whole output\n'.repeat(200));
jsonl(path.join(sessionDir, 'subagents', 'agent-abc.jsonl'), [
  {type: 'user', uuid: 's-u', parentUuid: null, isSidechain: true, agentId: 'abc', timestamp: '2026-12-01T10:00:05Z', message: {role: 'user', content: 'Look for tests'}},
  {type: 'assistant', uuid: 's-a1', parentUuid: 's-u', agentId: 'abc', timestamp: '2026-12-01T10:00:06Z', message: {id: 'sm1', model: 'claude-haiku-5-5', content: [{type: 'tool_use', id: 'g1', name: 'Grep', input: {pattern: 'test'}}]}},
  {type: 'assistant', uuid: 's-a2', parentUuid: 's-a1', agentId: 'abc', timestamp: '2026-12-01T10:00:09Z', message: {id: 'sm2', model: 'claude-haiku-5-5', content: [{type: 'tool_use', id: 'g2', name: 'Read', input: {file_path: 'a.test.js'}}]}},
]);
json(path.join(sessionDir, 'subagents', 'agent-abc.meta.json'), {agentType: 'Explore', toolUseId: 'call-agent'});
jsonl(path.join(sessionDir, 'subagents', 'agent-bg1.jsonl'), [
  {type: 'assistant', uuid: 'bg-a', agentId: 'bg1', timestamp: '2026-12-01T10:00:20Z', message: {id: 'bm', model: 'claude-haiku-5-5', content: [{type: 'tool_use', id: 'w1', name: 'Bash', input: {command: 'sleep 1'}}]}},
]);

// Aux's own run, in one of its run folders.
const auxFolder = path.join(runRoot, 'run1');
jsonl(path.join(config, 'projects', auxFolder.replace(/[^A-Za-z0-9-]/g, '-'), `${AUX_ID}.jsonl`), [
  {type: 'user', uuid: 'q1', parentUuid: null, cwd: auxFolder, entrypoint: 'sdk-cli', promptSource: 'sdk', turnOrigin: 'sdk', timestamp: '2026-12-02T10:00:00Z', message: {role: 'user', content: 'Aux turn'}},
]);
writeFileSync(path.join(config, 'history.jsonl'), [
  {display: 'Fix the build', project, sessionId: ID, timestamp: 1},
  {display: '/model opus', project, sessionId: ID, timestamp: 2},
  {display: 'Now ship it', project, sessionId: ID, timestamp: 3},
].map(each => JSON.stringify(each)).join('\n') + '\n');

// A second Claude config folder on disk (a named login), and one Aux added.
const second = path.join(home, '.claude-work'), auxLogin = path.join(home, 'aux-logins', 'login-0123456789ab');
jsonl(path.join(second, 'projects', slug, `${SECOND_ID}.jsonl`), [user('w1', null, 'Work prompt')]);
mkdirSync(auxLogin, {recursive: true});
json(path.join(home, '.claude.json'), {mcpServers: {github: {type: 'stdio', command: 'gh-mcp', args: ['--stdio'], env: {TOKEN: 'x'}}},
  projects: {[project]: {mcpServers: {docs: {type: 'http', url: 'https://docs.example.com/mcp?key=secret', headers: {Authorization: 'Bearer y'}}}}}});
json(path.join(second, '.claude.json'), {mcpServers: {events: {type: 'sse', url: 'https://events.example.com/sse'}, github: {command: 'other'}}});

const ctx = {home, env: {}, runRoot, auxLogins: {claude: [{id: 'login-0123456789ab', folder: auxLogin}], codex: []}};

test('stores: the default folder, Aux logins and other config folders on disk', async () => {
  const stores = await claude.stores(ctx);
  assert.deepEqual(stores.map(store => store.id), ['claude:~/.claude', 'claude:~/aux-logins/login-0123456789ab', 'claude:~/.claude-work']);
  assert.equal(stores[0].env, undefined);
  assert.deepEqual(stores[1], {id: 'claude:~/aux-logins/login-0123456789ab', root: auxLogin, login: '~/aux-logins/login-0123456789ab', loginId: 'login-0123456789ab', env: {CLAUDE_CONFIG_DIR: auxLogin}});
  assert.deepEqual(stores[2].env, {CLAUDE_CONFIG_DIR: second});
});

test('list: heads, tails and the prompt history; Aux runs hidden; unchanged files kept', async () => {
  const [store] = await claude.stores(ctx);
  const entries = await claude.list(store, ctx), entry = entries.find(each => each.nativeId === ID);
  assert.equal(entries.length, 2);
  assert.equal(entries.find(each => each.nativeId === AUX_ID).aux, true);
  assert.equal(entry.aux, undefined);
  assert.equal(entry.title, 'Build fix');
  assert.equal(entry.firstPrompt, 'Fix the build');
  assert.equal(entry.cwd, project);
  assert.equal(entry.branch, 'main');
  assert.equal(entry.turns, 3);
  assert.equal(entry.model, 'claude-opus-5-5');
  assert.deepEqual(entry.data, {entrypoint: 'cli'});
  assert.equal(entry.created, Date.parse('2026-12-01T10:00:01Z'));
  const kept = {...entry, title: 'from the last scan'};
  const again = await claude.list(store, {...ctx, known: new Map([[ID, kept]])});
  assert.equal(again.find(each => each.nativeId === ID), kept);
});

test('read: the active branch with thinking, calls, whole outputs, sub-agents, compaction, usage and marks', async () => {
  const [store] = await claude.stores(ctx);
  const entry = (await claude.list(store, ctx)).find(each => each.nativeId === ID);
  const {turns} = await claude.read(entry, store, ctx), rows = rowsOf(turns);
  const users = rows.filter(row => row.role === 'user');
  assert.deepEqual(users.map(row => row.content.map(block => block.text ?? block.mimeType)), [['Fix the build', 'image/png'], ['/model opus'], ['Now ship it'], ['Then tag it']]);
  assert.ok(!rows.some(row => JSON.stringify(row).includes('Undone reply')));
  assert.ok(!rows.some(row => JSON.stringify(row).includes('side-sessions-event')));

  const first = rows.find(row => row.role === 'assistant');
  assert.deepEqual(first.content.map(block => block.type), ['thinking', 'text', 'toolCall', 'toolCall']);
  assert.equal(first.content[0].thinking, 'Reading the error');
  assert.deepEqual(first.usage, {input: 10, output: 5, cacheRead: 100, cacheWrite: 7, totalTokens: 122, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}});
  const results = rows.filter(row => row.role === 'toolResult');
  const read = results.find(row => row.toolCallId === 'cli_call-read'), bash = results.find(row => row.toolCallId === 'cli_call-bash');
  assert.equal(read.content[0].text, 'a = 1');
  assert.deepEqual(read.content[1], {type: 'image', data: '/9j/', mimeType: 'image/jpeg'});
  assert.equal(bash.content[0].text, 'the whole output\n'.repeat(200));
  assert.equal(bash.isError, true);

  const closed = rows.filter(row => row.role === 'assistant').flatMap(row => row.content).find(block => block.redacted);
  assert.deepEqual(closed, {type: 'thinking', thinking: '', redacted: true});
  const agent = results.find(row => row.toolCallId === 'cli_call-agent');
  assert.equal(agent.content[0].text, 'Found 3 tests');
  assert.equal(agent.details.cliAgent.model.modelId, 'claude-haiku-5-5');
  assert.equal(agent.details.cliAgent.steps, 2);
  assert.equal(agent.details.cliAgent.startedAt, Date.parse('2026-12-01T10:00:05Z'));
  assert.equal(agent.details.cliAgent.endedAt, Date.parse('2026-12-01T10:00:09Z'));
  const background = results.find(row => row.toolCallId === 'cli_call-bg');
  assert.equal(background.content[0].text, 'All quiet');
  assert.equal(background.details.cliAgent.steps, 1);
  assert.ok(!rows.some(row => row.toolCallId === 'cli_call-search' || row.content?.some?.(block => block.id === 'cli_call-search')));

  const compaction = rows.find(row => row.role === 'compaction');
  assert.equal(compaction.summary, 'Summary of the work so far');
  assert.equal(compaction.tokensBefore, 150000);
  assert.ok(!users.some(row => row.content[0].text?.includes('Summary of the work')));

  const failed = rows.at(-1);
  assert.equal(failed.stopReason, 'error');
  assert.equal(failed.errorMessage, 'Rate limited');
  assert.deepEqual(turns.map(turn => turn.mark), ['a10', undefined, undefined, 'b1', 'b3']);
  for (let index = 1; index < rows.length; index++) assert.ok(rows[index].timestamp > rows[index - 1].timestamp);
});

test('owner: a live process holding the session, busy or idle', async () => {
  const [store] = await claude.stores(ctx);
  const entry = (await claude.list(store, ctx)).find(each => each.nativeId === ID), registry = path.join(config, 'sessions');
  assert.deepEqual(await claude.owner(entry, store, ctx), {state: 'none'});
  const old = new Date(Date.now() - 60_000);
  utimesSync(entry.path, old, old);
  json(path.join(registry, `${process.pid}.json`), {pid: process.pid, sessionId: ID, status: 'idle'});
  assert.deepEqual(await claude.owner(entry, store, ctx), {state: 'openElsewhere', holder: 'Claude Code'});
  json(path.join(registry, `${process.pid}.json`), {pid: process.pid, sessionId: ID, status: 'busy'});
  assert.deepEqual(await claude.owner(entry, store, ctx), {state: 'running', holder: 'Claude Code'});
  // The Claude Code Aux keeps running on a chat between its turns isn't the tool holding the session.
  assert.deepEqual(await claude.owner(entry, store, {...ctx, ours: async pid => pid === process.pid}), {state: 'none'});
  json(path.join(registry, `${process.pid}.json`), {pid: 2 ** 22 + 12345, sessionId: ID, status: 'busy'});
  assert.deepEqual(await claude.owner(entry, store, ctx), {state: 'none'});
});

test('resume and fork run Claude Code on the session, with a named login\'s folder', async () => {
  const stores = await claude.stores(ctx), entry = {nativeId: ID, cwd: project};
  assert.deepEqual(claude.resume(entry, stores[0]), {argv: ['claude', '--resume', ID], cwd: project});
  assert.deepEqual(claude.fork(entry, stores[2]), {argv: ['claude', '--resume', ID, '--fork-session'], env: {CLAUDE_CONFIG_DIR: second}, cwd: project});
});

test('setup: the MCP servers Claude Code is configured with, and named logins Aux lacks', async () => {
  const items = await claude.setup(ctx);
  assert.deepEqual(items.map(item => item.id), ['mcp:claude:github', 'mcp:claude:docs', 'mcp:claude:events', `login:claude:${second}`]);
  assert.deepEqual(items[0].value, {name: 'github', transport: 'stdio', command: 'gh-mcp', args: ['--stdio'], env: {TOKEN: 'x'}});
  assert.equal(items[1].detail, 'https://docs.example.com/mcp');
  assert.deepEqual(items[1].value, {name: 'docs', transport: 'http', url: 'https://docs.example.com/mcp?key=secret', headers: {Authorization: 'Bearer y'}});
  assert.equal(items[2].value.transport, 'sse');
  assert.deepEqual(items[3].value, {tool: 'claude', folder: second});
});

/** A reader with nothing kept from an earlier read: the module loaded anew. */
let fresh = 0;
const coldReader = async () => (await import(`../../src/native-sessions/readers/claude.mjs?cold=${++fresh}`)).default;

test('read: read on as the session and its sub-agent grow, replaced or cut short, the same as a read from the start', async () => {
  const folder = path.join(projects, 'grown'), file = path.join(folder, `${ID}.jsonl`), agent = path.join(folder, ID, 'subagents', 'agent-abc.jsonl');
  cpSync(sessionDir, path.join(folder, ID), {recursive: true});
  const bytes = Buffer.concat([readFileSync(transcript), Buffer.from(`${JSON.stringify(user('g1', 'b3', 'Grown on: ünïcödé, a line\u2028separator, 日本語'))}\n${
    JSON.stringify(reply('g2', 'g1', 'msg11', {type: 'text', text: 'Grown.'}))}\n`)]);
  const [store] = await claude.stores(ctx), entry = {nativeId: ID, cwd: project, path: file};
  const same = async label => {
    const [kept, cold] = await Promise.all([claude.read(entry, store, ctx), (await coldReader()).read(entry, store, ctx)]);
    assert.deepEqual(kept, cold, label);
  };
  // Written a piece at a time, cut anywhere (mid-line and mid-character too), and read after each piece.
  writeFileSync(file, '');
  for (let at = 0; at < bytes.length;) {
    const next = Math.min(bytes.length, at + 173);
    appendFileSync(file, bytes.subarray(at, next));
    at = next;
    await same(`at ${at} of ${bytes.length}`);
  }
  assert.match(JSON.stringify(await claude.read(entry, store, ctx)), /a line\u2028separator/);
  // The sub-agent goes on working, and reads that overlap each other come out the same.
  appendFileSync(agent, `${JSON.stringify({type: 'assistant', uuid: 's-a3', parentUuid: 's-a2', agentId: 'abc', timestamp: '2026-12-01T10:00:12Z',
    message: {id: 'sm3', model: 'claude-haiku-5-5', content: [{type: 'tool_use', id: 'g3', name: 'Glob', input: {pattern: '*.test.js'}}]}})}\n`);
  const overlapping = await Promise.all([claude.read(entry, store, ctx), claude.read(entry, store, ctx), claude.read(entry, store, ctx)]);
  assert.deepEqual(overlapping[1], overlapping[0]);
  assert.deepEqual(overlapping[2], overlapping[0]);
  await same('the sub-agent grown');
  // Replaced by a shorter transcript (another file), then cut short in place.
  writeFileSync(`${file}.new`, bytes.subarray(0, Math.floor(bytes.length * 0.6)));
  renameSync(`${file}.new`, file);
  await same('replaced');
  truncateSync(file, Math.floor(bytes.length * 0.3));
  await same('cut short');
});

test('read: a sub-agent id that names a file outside the session\'s sub-agents isn\'t followed', async () => {
  const id = '44444444-4444-4444-8444-444444444444', file = path.join(projects, `${id}.jsonl`), outside = path.join(home, 'secret');
  jsonl(path.join(outside, 'agent-victim.jsonl'), [{type: 'assistant', uuid: 'v', timestamp: '2026-12-01T10:00:00Z', message: {id: 'vm', content: [{type: 'tool_use', id: 'v1', name: 'SECRET', input: {}}]}}]);
  const own = (uuid, parentUuid, extra) => ({uuid, parentUuid, sessionId: id, cwd: project, timestamp: new Date(clock += 1000).toISOString(), ...extra});
  jsonl(file, [own('x1', null, {type: 'user', message: {role: 'user', content: 'Go'}}),
    own('x2', 'x1', {type: 'assistant', message: {id: 'xm', model: 'claude-opus-5-5', content: [{type: 'tool_use', id: 'xt', name: 'Task', input: {prompt: 'look'}}]}}),
    own('x3', 'x2', {type: 'user', message: {role: 'user', content: [{type: 'tool_result', tool_use_id: 'xt', content: 'done'}]},
      toolUseResult: {agentId: `x/${'../'.repeat(40)}${outside.slice(1)}/agent-victim`}})]);
  const {turns} = await claude.read({nativeId: id, cwd: project, path: file}, (await claude.stores(ctx))[0], ctx);
  assert.doesNotMatch(JSON.stringify(rowsOf(turns)), /SECRET/);
});
