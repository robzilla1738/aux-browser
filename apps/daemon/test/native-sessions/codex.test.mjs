import assert from 'node:assert/strict';
import {appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, truncateSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {zstdCompressSync} from 'node:zlib';
import reader, {parseToml} from '../../src/native-sessions/readers/codex.mjs';
import {rowsOf} from '../../src/native-sessions/rows.mjs';

const at = minute => Date.UTC(2026, 11, 1, 10, minute);
const iso = minute => new Date(at(minute)).toISOString();
const PNG = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
const MAIN = '01a20000-0000-7000-8000-000000000001', CHILD = '01a20000-0000-7000-8000-000000000002', AUX = '01a20000-0000-7000-8000-000000000003';
const GUARD = '01a20000-0000-7000-8000-000000000004', T3 = '01a20000-0000-7000-8000-000000000005', RUN = '01a20000-0000-7000-8000-000000000006';
const SIDE = '01a20000-0000-7000-8000-000000000007', FORK = '01a20000-0000-7000-8000-000000000008', SECOND = '01a20000-0000-7000-8000-000000000009';

const kinds = list => ({internal_chat_message_metadata_passthrough: {content_item_kinds: list}});
const record = (minute, type, payload, ordinal) => ({timestamp: iso(minute), type, payload, ...(ordinal === undefined ? {} : {ordinal})});
const item = (minute, value) => record(minute, 'event_msg', {type: 'item_completed', turn_id: 't', item: value});
const lines = records => records.map(each => JSON.stringify(each)).join('\n') + '\n';

/** The main thread: context and the person's message with a picture, reasoning, a code-mode cell whose command and file
 * change come as items, a sub-agent, a question to the person, usage from both sources, a steer, compaction, an MCP tool
 * with a picture, a stop, an older Desktop message, a legacy shell call, a turn named only after the person's message. */
const mainRollout = cwd => [
  record(0, 'session_meta', {id: MAIN, cwd, originator: 'Codex Desktop'}),
  record(0, 'event_msg', {type: 'task_started', turn_id: 'turn-1'}),
  record(0, 'response_item', {type: 'message', role: 'developer', content: [{type: 'input_text', text: '<permissions>…</permissions>'}]}),
  record(0, 'response_item', {type: 'message', role: 'user', content: [{type: 'input_text', text: '# AGENTS.md instructions for /x'}, {type: 'input_text', text: '<environment_context></environment_context>'}],
    ...kinds(['agents_md.instructions', 'environments.environment_context'])}),
  record(1, 'response_item', {type: 'message', role: 'user', content: [{type: 'input_text', text: 'Fix the bug'}, {type: 'input_text', text: '<image name=[Image #1]>'},
    {type: 'input_image', image_url: `data:image/png;base64,${PNG}`}, {type: 'input_text', text: '</image>'}], ...kinds(['user.text', 'user.text', 'user.image', 'user.text'])}),
  record(1, 'turn_context', {turn_id: 'turn-1', model: 'gpt-5.5', cwd}),
  record(2, 'response_item', {type: 'reasoning', summary: [{type: 'summary_text', text: 'Looking at the code'}], encrypted_content: 'sealed'}),
  record(2, 'response_item', {type: 'reasoning', summary: [], encrypted_content: 'sealed'}),
  record(2, 'response_item', {type: 'message', role: 'assistant', content: [{type: 'output_text', text: 'I will look.'}]}),
  record(3, 'response_item', {type: 'custom_tool_call', name: 'exec', input: 'await tools.exec_command({cmd: "ls"})', call_id: 'cell-1'}),
  item(3, {type: 'CommandExecution', id: 'cmd-1', command: ['/bin/zsh', '-lc', 'ls'], cwd, aggregated_output: 'a\nb', exit_code: 0, status: 'completed'}),
  item(3, {type: 'FileChange', id: 'fc-1', changes: {[path.join(cwd, 'a.txt')]: {type: 'update', unified_diff: '@@ -1 +1 @@\n-a\n+b\n', move_path: null}}, status: 'completed'}),
  record(3, 'response_item', {type: 'custom_tool_call_output', call_id: 'cell-1', output: [{type: 'input_text', text: 'cell done'}]}),
  record(4, 'response_item', {type: 'function_call', namespace: 'collaboration', name: 'spawn_agent', arguments: JSON.stringify({message: 'Review it', task_name: 'reviewer'}), call_id: 'spawn-1'}),
  item(4, {type: 'SubAgentActivity', id: 'spawn-1', kind: 'started', agent_thread_id: CHILD, agent_path: '/root/reviewer', model: 'gpt-5.5-mini'}),
  record(4, 'response_item', {type: 'function_call_output', call_id: 'spawn-1', output: 'spawned'}),
  item(5, {type: 'SubAgentActivity', id: 'done-1', kind: 'completed', agent_thread_id: CHILD, agent_path: '/root/reviewer'}),
  record(5, 'response_item', {type: 'function_call', name: 'request_user_input', arguments: JSON.stringify({questions: [{question: 'Ship?'}]}), call_id: 'ask-1'}),
  record(6, 'response_item', {type: 'function_call_output', call_id: 'ask-1', output: 'Yes'}),
  record(6, 'event_msg', {type: 'token_count', info: {last_token_usage: {input_tokens: 999, output_tokens: 999}}}),
  record(6, 'token_usage_record', {usage: {input_tokens: 100, cached_input_tokens: 40, cache_write_input_tokens: 10, output_tokens: 10}}),
  record(6, 'response_item', {type: 'message', role: 'assistant', content: [{type: 'output_text', text: 'Done.'}]}),
  record(6, 'token_usage_record', {usage: {input_tokens: 50, cached_input_tokens: 0, output_tokens: 5}}),
  record(6, 'event_msg', {type: 'task_complete', turn_id: 'turn-1'}),
  record(7, 'event_msg', {type: 'task_started', turn_id: 'turn-2'}),
  record(7, 'response_item', {type: 'message', role: 'user', content: [{type: 'input_text', text: 'Now the tests'}], ...kinds(['user.text'])}),
  record(7, 'turn_context', {turn_id: 'turn-2', model: 'gpt-5.5', cwd}),
  record(8, 'response_item', {type: 'message', role: 'user', content: [{type: 'input_text', text: 'and the docs'}], ...kinds(['user.text'])}),
  record(8, 'response_item', {type: 'message', role: 'user', content: [{type: 'input_text', text: '<codex_internal_context>goal</codex_internal_context>'}], ...kinds(['goal.internal_context'])}),
  record(8, 'event_msg', {type: 'token_count', info: {last_token_usage: {input_tokens: 20, output_tokens: 2}}}),
  record(9, 'compacted', {message: 'Summary so far', replacement_history: [], latest_token_usage_record: {usage: {total_tokens: 5000}}}),
  item(10, {type: 'McpToolCall', id: 'mcp-1', server: 'browser', tool: 'screenshot', arguments: {url: 'https://example.com'}, status: 'completed',
    result: {content: [{type: 'text', text: 'shot'}, {type: 'image', data: PNG, mimeType: 'image/png'}], isError: false}}),
  record(10, 'event_msg', {type: 'turn_aborted', reason: 'interrupted', turn_id: 'turn-2'}),
  record(11, 'event_msg', {type: 'task_started', turn_id: 'turn-3'}),
  record(11, 'response_item', {type: 'message', role: 'user', content: [{type: 'input_text', text: '<environment_context>old</environment_context>'}]}),
  record(11, 'response_item', {type: 'message', role: 'user', content: [{type: 'input_text', text: '<timestamp>now</timestamp>\n<user_query>\nOld prompt\n</user_query>'}]}),
  record(12, 'response_item', {type: 'function_call', name: 'exec_command', arguments: JSON.stringify({cmd: 'git status', workdir: cwd}), call_id: 'old-1'}),
  record(12, 'response_item', {type: 'function_call_output', call_id: 'old-1', output: 'clean'}),
  record(12, 'event_msg', {type: 'item_completed', turn_id: 'turn-3', item: {type: 'Extension', id: 'sleep-1', kind: 'clock.sleep'}}),
  record(12, 'response_item', {type: 'function_call', name: 'update_plan', arguments: JSON.stringify({plan: [{step: 'a', status: 'pending'}]}), call_id: 'plan-1'}),
  record(13, 'event_msg', {type: 'task_complete', turn_id: 'turn-3'}),
  record(14, 'response_item', {type: 'message', role: 'user', content: [{type: 'input_text', text: 'Named after'}], ...kinds(['user.text'])}),
  record(14, 'turn_context', {turn_id: 'turn-4', model: 'gpt-5.5', cwd}),
  record(15, 'response_item', {type: 'message', role: 'user', content: [{type: 'input_text', text: 'steering it'}], ...kinds(['user.text'])}),
];

/** A sub-agent's rollout: its copy of the parent's history first (left out), then its own work. */
const childRollout = cwd => [
  record(4, 'session_meta', {id: CHILD, parent_thread_id: MAIN, subagent_history_start_ordinal: 2}, 0),
  record(4, 'response_item', {type: 'message', role: 'assistant', content: [{type: 'output_text', text: 'parent history'}]}, 1),
  record(4, 'turn_context', {turn_id: 'c-1', model: 'gpt-5.5-mini', cwd}, 2),
  item(4, {type: 'CommandExecution', id: 'c-cmd', command: ['rg', 'TODO'], cwd, aggregated_output: '', exit_code: 1, status: 'failed'}),
  record(5, 'response_item', {type: 'message', role: 'assistant', content: [{type: 'output_text', text: 'Looks good'}]}, 4),
];

function threadsTable(db, columns) {
  db.exec(`CREATE TABLE threads (${columns.map(column => `${column} ${/_at|_ms$/.test(column) ? 'INTEGER' : 'TEXT'}`).join(', ')})`);
  return (row) => db.prepare(`INSERT INTO threads (${Object.keys(row).filter(key => columns.includes(key)).join(', ')}) VALUES (${Object.keys(row).filter(key => columns.includes(key)).map(() => '?').join(', ')})`)
    .run(...Object.entries(row).filter(([key]) => columns.includes(key)).map(([, value]) => value));
}

/** A home with ~/.codex (state and history databases, index files, rollouts, a lock folder, config) and a named
 * ~/.codex-second written by an older Codex (fewer columns). */
function fixture() {
  const home = mkdtempSync(path.join(tmpdir(), 'aux-ns-codex-')), codex = path.join(home, '.codex'), second = path.join(home, '.codex-second');
  const runRoot = path.join(home, 'Library', 'Caches', 'dev.aux.agent-cli'), project = path.join(home, 'code', 'app');
  const sessions = path.join(codex, 'sessions', '2026', '12', '01');
  for (const folder of [sessions, path.join(codex, 'thread-writer-locks'), path.join(codex, 'app-server-daemon'), path.join(second, 'sessions'), path.join(home, '.codexbar'), project])
    mkdirSync(folder, {recursive: true});
  const rollout = id => path.join(sessions, `rollout-2026-12-01T10-00-00-${id}.jsonl`);
  writeFileSync(rollout(MAIN), lines(mainRollout(project)));
  writeFileSync(rollout(CHILD), lines(childRollout(project)));
  writeFileSync(`${rollout(T3)}.zst`, zstdCompressSync(Buffer.from(lines([record(0, 'session_meta', {id: T3}), record(1, 'event_msg', {type: 'task_started', turn_id: 'x-1'}),
    record(1, 'response_item', {type: 'message', role: 'user', content: [{type: 'input_text', text: 'From T3'}], ...kinds(['user.text'])})]))));
  writeFileSync(rollout(SIDE), lines([record(20, 'session_meta', {id: SIDE, history_base: {thread_id: MAIN, end_ordinal_exclusive: 5}}, 50),
    record(20, 'response_item', {type: 'message', role: 'user', content: [{type: 'input_text', text: 'Side question'}], ...kinds(['user.text'])}, 51)]));
  writeFileSync(rollout(FORK), lines([record(20, 'session_meta', {id: FORK, history_base: {thread_id: MAIN, end_ordinal_exclusive: 5}}, 50),
    record(21, 'event_msg', {type: 'task_started', turn_id: 'f-1'}, 51),
    record(21, 'response_item', {type: 'message', role: 'user', content: [{type: 'input_text', text: 'Forked on'}], ...kinds(['user.text'])}, 52)]));

  const state = new DatabaseSync(path.join(codex, 'state_5.sqlite'));
  const add = threadsTable(state, ['id', 'rollout_path', 'created_at', 'updated_at', 'created_at_ms', 'updated_at_ms', 'source', 'originator', 'cwd', 'title', 'name',
    'first_user_message', 'git_branch', 'model', 'attached_thread_parent_id', 'archived']);
  const base = {created_at: at(0) / 1000, updated_at: at(30) / 1000, created_at_ms: at(0), updated_at_ms: at(30), cwd: project, model: 'gpt-5.5', archived: 0};
  add({...base, id: MAIN, rollout_path: rollout(MAIN), source: 'vscode', originator: 'Codex Desktop', title: 'Fix the bug', first_user_message: 'Fix the bug', git_branch: 'main'});
  add({...base, id: CHILD, rollout_path: rollout(CHILD), source: JSON.stringify({subagent: {thread_spawn: {parent_thread_id: MAIN, depth: 1}}}), originator: 'Codex Desktop', title: '', first_user_message: ''});
  add({...base, id: AUX, rollout_path: rollout(AUX), source: 'exec', originator: 'aux', title: 'Aux turn', first_user_message: 'Aux turn'});
  add({...base, id: GUARD, rollout_path: rollout(GUARD), source: JSON.stringify({subagent: {other: 'guardian'}}), originator: 'Codex Desktop', title: '', first_user_message: ''});
  add({...base, id: T3, rollout_path: rollout(T3), source: 'vscode', originator: 'T3 Code', title: 'From T3', first_user_message: 'From T3', archived: 1});
  add({...base, id: RUN, rollout_path: rollout(RUN), source: 'exec', originator: 'codex_exec', cwd: path.join(runRoot, 'run-1'), title: 'run', first_user_message: 'run'});
  add({...base, id: SIDE, rollout_path: rollout(SIDE), source: 'vscode', originator: 'Codex Desktop', title: 'Side question', first_user_message: 'Side question', attached_thread_parent_id: MAIN});
  add({...base, id: FORK, rollout_path: rollout(FORK), source: 'cli', originator: 'codex-tui', title: 'Forked on', first_user_message: 'Forked on', updated_at_ms: at(40)});
  state.close();
  writeFileSync(path.join(codex, 'session_index.jsonl'), lines([{id: MAIN, thread_name: 'Old name', updated_at: iso(1)}, {id: MAIN, thread_name: 'Bug hunt', updated_at: iso(2)}]));
  writeFileSync(path.join(codex, 'history.jsonl'), lines([{session_id: FORK, text: 'Forked on', ts: 1}, {session_id: MAIN, text: 'not counted: projected', ts: 1}]));

  const history = new DatabaseSync(path.join(codex, 'thread_history_1.sqlite'));
  history.exec(`CREATE TABLE thread_items (thread_id TEXT, turn_id TEXT, item_id TEXT, rollout_ordinal INTEGER, item_type TEXT);
    CREATE INDEX idx_thread_items_user_messages ON thread_items(thread_id, rollout_ordinal) WHERE item_type = 'userMessage';
    CREATE TABLE thread_history_projection_state (thread_id TEXT PRIMARY KEY, next_rollout_byte_offset INTEGER, next_rollout_ordinal INTEGER);
    CREATE TABLE thread_turns (thread_id TEXT, turn_id TEXT, rollout_ordinal INTEGER, status TEXT, PRIMARY KEY (thread_id, turn_id));`);
  for (const [ordinal, type] of [[1, 'userMessage'], [2, 'agentMessage'], [3, 'userMessage'], [4, 'userMessage'], [5, 'userMessage']])
    history.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?)').run(MAIN, 't', `i${ordinal}`, ordinal, type);
  history.prepare('INSERT INTO thread_history_projection_state VALUES (?, 0, 0)').run(MAIN);
  history.prepare('INSERT INTO thread_turns VALUES (?, ?, ?, ?)').run(MAIN, 'turn-3', 3, 'completed');
  history.close();

  const older = new DatabaseSync(path.join(second, 'state_5.sqlite'));
  threadsTable(older, ['id', 'rollout_path', 'created_at', 'updated_at', 'source', 'cwd', 'title', 'first_user_message'])(
    {id: SECOND, rollout_path: path.join(second, 'sessions', 'r.jsonl'), created_at: at(0) / 1000, updated_at: at(1) / 1000, source: 'cli', cwd: project, title: 'Second home', first_user_message: 'Second home'});
  older.close();

  writeFileSync(path.join(codex, 'config.toml'), `model = "gpt-5.5" # the default
[mcp_servers.files]
command = "npx"
args = ["-y", "@acme/files", '--root=/tmp']
env_vars = ["PASS_ME", { name = "ALSO" }]
cwd = "/tmp"
[mcp_servers.files.env]
MODE = """
fast"""

[mcp_servers."remote docs"]
url = "https://docs.example.com/mcp?token=hidden"
bearer_token_env_var = "DOCS_TOKEN"
http_headers = { "X-Team" = "aux" }

[mcp_servers.off]
command = "off"
enabled = false
`);
  writeFileSync(path.join(second, 'config.toml'), '[mcp_servers.files]\ncommand = "other"\n[mcp_servers.extra]\ncommand = "extra"\n');
  return {home, codex, second, runRoot, project, rollout};
}

const ctxOf = ({home, runRoot}, extra = {}) => ({home, env: {PASS_ME: 'p', ALSO: 'a', DOCS_TOKEN: 'secret'}, runRoot, auxLogins: {claude: [], codex: []}, ...extra});

test('stores: the default home, named homes on disk, Aux logins once each', async () => {
  const f = fixture();
  assert.deepEqual(await reader.stores(ctxOf(f)), [
    {id: 'codex:~/.codex', root: f.codex},
    {id: 'codex:~/.codex-second', root: f.second, login: '~/.codex-second', env: {CODEX_HOME: f.second}}]);
  const logins = {claude: [], codex: [{id: 'openai-codex-login-aaaaaaaaaaaa', name: 'Work', home: f.second, mode: 'isolated'},
    {id: 'openai-codex-login-bbbbbbbbbbbb', name: 'Overlay', home: path.join(f.home, 'overlay'), mode: 'authOverlay'}]};
  const stores = await reader.stores(ctxOf(f, {auxLogins: logins}));
  assert.deepEqual(stores.map(store => [store.id, store.loginId, store.login]), [['codex:~/.codex', undefined, undefined], ['codex:~/.codex-second', 'openai-codex-login-aaaaaaaaaaaa', 'Work']]);
});

test('list: every thread from the state database, Aux and sub-agents marked, reviewers left out', async () => {
  const f = fixture(), ctx = ctxOf(f), [own, second] = await reader.stores(ctx);
  const entries = new Map((await reader.list(own, ctx)).map(entry => [entry.nativeId, entry]));
  assert.deepEqual([...entries.keys()].sort(), [MAIN, CHILD, AUX, T3, RUN, SIDE, FORK].sort());
  assert.deepEqual(entries.get(MAIN), {nativeId: MAIN, title: 'Bug hunt', firstPrompt: 'Fix the bug', cwd: f.project, branch: 'main', created: at(0), lastActive: at(30), turns: 4,
    model: 'gpt-5.5', path: f.rollout(MAIN), sig: `${at(30)}:${f.rollout(MAIN)}`, data: {originator: 'Codex Desktop'}});
  assert.equal(entries.get(CHILD).parentId, MAIN);
  assert.equal(entries.get(SIDE).parentId, MAIN);
  assert.equal(entries.get(AUX).aux, true);
  assert.equal(entries.get(RUN).aux, true);
  assert.equal(entries.get(T3).data.originator, 'T3 Code');
  assert.equal(entries.get(FORK).turns, 1, 'a thread Codex has not projected counts its prompt history');
  const [older] = await reader.list(second, ctx);
  assert.equal(older.title, 'Second home');
  assert.equal(older.created, at(0));
  assert.equal(older.lastActive, at(1));
  assert.deepEqual(reader.watch(own), ['state_5.sqlite', 'state_5.sqlite-wal', 'session_index.jsonl'].map(name => path.join(f.codex, name)));
});

test('read: the person, replies, reasoning, items as steps, a sub-agent, usage, marks, compaction, stops', async () => {
  const f = fixture(), ctx = ctxOf(f), [own] = await reader.stores(ctx);
  const entry = (await reader.list(own, ctx)).find(each => each.nativeId === MAIN);
  const {turns} = await reader.read(entry, own, ctx), rows = rowsOf(turns);
  assert.deepEqual(turns.map(turn => [turn.mark, turn.rows[0].role]), [['turn-1', 'user'], ['turn-2', 'user'], [undefined, 'compaction'], ['turn-3', 'user'],
    ['turn-4', 'user']]);
  assert.deepEqual(turns[4].rows.map(row => row.content[0].text), ['Named after', 'steering it'], 'a turn named after the message, then steered');

  const [first, ...replies] = turns[0].rows;
  assert.deepEqual(first.content, [{type: 'text', text: 'Fix the bug'}, {type: 'image', data: PNG, mimeType: 'image/png'}]);
  const opening = replies[0];
  assert.equal(opening.model, 'gpt-5.5');
  assert.deepEqual(opening.content.slice(0, 2), [{type: 'thinking', thinking: 'Looking at the code'}, {type: 'text', text: 'I will look.'}]);
  const calls = turns[0].rows.flatMap(row => row.role === 'assistant' ? row.content.filter(block => block.type === 'toolCall') : []);
  assert.deepEqual(calls.map(call => call.name), ['bash', 'edit_file', 'subagent', 'request_user_input']);
  assert.deepEqual(calls[0].arguments, {command: 'ls', cwd: f.project});
  assert.match(calls[1].arguments.diff, /^--- a\/.*a\.txt\n\+\+\+ b\/.*a\.txt\n@@ -1 \+1 @@\n-a\n\+b/);
  assert.deepEqual(calls[2].arguments, {action: 'spawn', description: 'reviewer', prompt: 'Review it'});
  const results = turns[0].rows.filter(row => row.role === 'toolResult');
  assert.deepEqual(results.map(row => row.content[0].text), ['a\nb', '', 'Looks good', 'Yes']);
  const agent = results[2].details.cliAgent;
  assert.equal(agent.model.modelId, 'gpt-5.5-mini');
  assert.deepEqual(agent.work, [{name: 'bash', arguments: {}}]);
  assert.equal(agent.steps, 1);
  assert.ok(!rows.some(row => row.content?.some?.(block => block.text === 'parent history' || block.text === 'cell done' || block.text === 'spawned')));
  const last = turns[0].rows.findLast(row => row.role === 'assistant');
  assert.deepEqual(last.content, [{type: 'text', text: 'Done.'}]);
  assert.deepEqual([last.usage.input, last.usage.cacheRead, last.usage.cacheWrite, last.usage.output], [100, 40, 10, 15], 'records win over token_count');

  assert.deepEqual(turns[1].rows.filter(row => row.role === 'user').map(row => row.content[0].text), ['Now the tests', 'and the docs']);
  assert.equal(turns[1].rows.findLast(row => row.role === 'assistant')?.usage.input ?? 0, 0, 'a turn without replies has nowhere to put tokens');
  assert.deepEqual(turns[2].rows[0], {role: 'compaction', summary: 'Summary so far', timestamp: turns[2].rows[0].timestamp, tokensBefore: 5000, native: true});
  const screenshot = turns[2].rows.find(row => row.role === 'toolResult');
  assert.deepEqual(screenshot.content, [{type: 'text', text: 'shot'}, {type: 'image', data: PNG, mimeType: 'image/png'}]);
  const stopped = turns[2].rows.at(-1);
  // Stopped as Aux's own stopped turns are: aborted, no error.
  assert.deepEqual([stopped.stopReason, stopped.errorMessage], ['aborted', undefined]);

  assert.deepEqual(turns[3].rows[0].content, [{type: 'text', text: 'Old prompt'}]);
  const legacy = turns[3].rows.flatMap(row => row.role === 'assistant' ? row.content : []);
  assert.deepEqual(legacy.map(block => [block.name, block.arguments?.command]), [['bash', 'git status'], ['update_plan', undefined]]);
  assert.deepEqual(turns[3].rows.filter(row => row.role === 'toolResult').map(row => row.content[0].text), ['clean', 'No result was recorded.']);
});

test('read: a compressed rollout, and a fork read from its base', async () => {
  const f = fixture(), ctx = ctxOf(f), [own] = await reader.stores(ctx), entries = await reader.list(own, ctx);
  const {turns} = await reader.read(entries.find(each => each.nativeId === T3), own, ctx);
  assert.deepEqual(rowsOf(turns).map(row => row.content[0].text), ['From T3']);
  const fork = await reader.read(entries.find(each => each.nativeId === FORK), own, ctx);
  assert.deepEqual(fork.turns.map(turn => [turn.mark, turn.rows[0].content[0].text]), [['turn-1', 'Fix the bug'], ['f-1', 'Forked on']]);
  await assert.rejects(reader.read({...entries[0], path: path.join(f.codex, 'gone.jsonl')}, own, ctx), {code: 'ENOENT'});
});

/** A reader with nothing kept from an earlier read: the module loaded anew. */
let fresh = 0;
const coldReader = async () => (await import(`../../src/native-sessions/readers/codex.mjs?cold=${++fresh}`)).default;

test('read: read on as the thread and its sub-agent grow, replaced or cut short, the same as a read from the start', async () => {
  const f = fixture(), ctx = ctxOf(f), [own] = await reader.stores(ctx), entry = (await reader.list(own, ctx)).find(each => each.nativeId === MAIN);
  const main = f.rollout(MAIN), child = f.rollout(CHILD), bytes = readFileSync(main);
  const same = async label => {
    const [kept, cold] = await Promise.all([reader.read(entry, own, ctx), (await coldReader()).read(entry, own, ctx)]);
    assert.deepEqual(kept, cold, label);
  };
  // Written a piece at a time, cut anywhere (mid-line too), and read after each piece.
  writeFileSync(main, '');
  for (let at = 0; at < bytes.length;) {
    at = Math.min(bytes.length, at + 211);
    appendFileSync(main, bytes.subarray(at - Math.min(211, at), at));
    await same(`at ${at} of ${bytes.length}`);
  }
  // The sub-agent goes on working, and reads that overlap each other come out the same.
  appendFileSync(child, lines([item(6, {type: 'CommandExecution', id: 'c-cmd-2', command: ['ls'], cwd: f.project, aggregated_output: 'x', exit_code: 0, status: 'completed'}),
    record(6, 'response_item', {type: 'message', role: 'assistant', content: [{type: 'output_text', text: 'Looks better'}]}, 6)]));
  const overlapping = await Promise.all([reader.read(entry, own, ctx), reader.read(entry, own, ctx), reader.read(entry, own, ctx)]);
  assert.deepEqual(overlapping[1], overlapping[0]);
  assert.deepEqual(overlapping[2], overlapping[0]);
  assert.match(JSON.stringify(overlapping[0]), /Looks better/);
  await same('the sub-agent grown');
  // Replaced by a shorter rollout (another file), then cut short in place.
  writeFileSync(`${main}.new`, bytes.subarray(0, Math.floor(bytes.length * 0.6)));
  renameSync(`${main}.new`, main);
  await same('replaced');
  truncateSync(main, Math.floor(bytes.length * 0.3));
  await same('cut short');
});

test('owner: the writer lock held, a turn under way, Codex Desktop holding it', async t => {
  const f = fixture(), ctx = ctxOf(f), [own] = await reader.stores(ctx), entries = await reader.list(own, ctx);
  const main = entries.find(each => each.nativeId === MAIN), lock = path.join(f.codex, 'thread-writer-locks', `${MAIN}.lock`);
  writeFileSync(lock, '');
  assert.deepEqual(await reader.owner(main, own, ctx), {state: 'none'}, 'a lock file nobody holds is stale');
  const held = openSync(lock, 'r+');
  try {
    // lsof can take longer under load than the five-second activity window.
    // Keep the real lock check and exercise both sides of the exact time boundary.
    utimesSync(main.path, new Date(at(0)), new Date(at(0)));
    let now = at(0) + 4999;
    t.mock.method(Date, 'now', () => now);
    assert.deepEqual(await reader.owner(main, own, ctx), {state: 'running', holder: 'Codex'}, 'written moments ago');
    now += 1;
    assert.deepEqual(await reader.owner(main, own, ctx), {state: 'openElsewhere', holder: 'Codex'});
    // Aux's own Codex holding it (the chat's kept process) is not Codex holding it elsewhere.
    assert.deepEqual(await reader.owner(main, own, {...ctx, ours: async pid => pid === process.pid}), {state: 'none'});
  } finally { closeSync(held); }
  writeFileSync(path.join(f.codex, 'app-server-daemon', 'loaded-threads.json'), JSON.stringify([{threadId: T3}]));
  assert.deepEqual(await reader.owner(entries.find(each => each.nativeId === T3), own, ctx), {state: 'openElsewhere', holder: 'Codex'});
});

test('resume and fork: the CLI, with the named home', async () => {
  const f = fixture(), ctx = ctxOf(f), [own, second] = await reader.stores(ctx);
  const entry = {nativeId: MAIN, cwd: f.project};
  assert.deepEqual(reader.resume(entry, own), {argv: ['codex', 'resume', MAIN], cwd: f.project});
  assert.deepEqual(reader.fork(entry, second), {argv: ['codex', 'fork', MAIN], env: {CODEX_HOME: f.second}, cwd: f.project});
});

test('setup: MCP servers from each home and the named homes that are not Aux logins', async () => {
  const f = fixture(), items = await reader.setup(ctxOf(f));
  assert.deepEqual(items, [
    {id: 'mcp:codex:files', kind: 'mcpServer', label: 'files', detail: 'npx',
      value: {name: 'files', transport: 'stdio', command: 'npx', args: ['-y', '@acme/files', '--root=/tmp'], env: {PASS_ME: 'p', ALSO: 'a', MODE: 'fast'}, cwd: '/tmp'}},
    {id: 'mcp:codex:remote docs', kind: 'mcpServer', label: 'remote docs', detail: 'https://docs.example.com/mcp',
      value: {name: 'remote docs', transport: 'http', url: 'https://docs.example.com/mcp?token=hidden', headers: {'X-Team': 'aux', Authorization: 'Bearer secret'}}},
    {id: 'mcp:codex:extra', kind: 'mcpServer', label: 'extra', detail: 'extra', value: {name: 'extra', transport: 'stdio', command: 'extra'}},
    {id: `login:codex:${f.second}`, kind: 'login', label: '.codex-second', detail: '~/.codex-second', value: {tool: 'codex', folder: f.second}}]);
  const logins = {claude: [], codex: [{id: 'openai-codex-login-aaaaaaaaaaaa', name: 'Work', home: f.second, mode: 'isolated'}]};
  assert.ok(!(await reader.setup(ctxOf(f, {auxLogins: logins}))).some(each => each.kind === 'login'));
});

test('parseToml: the TOML config.toml is written in', () => {
  const parsed = parseToml(`# top
title = 'lit\\eral' # comment
"quoted key" = "tab\\tand \\u00e9"
a.b.c = 1_000
neg = -3.5
on = true
when = 1979-05-27T07:32:00Z
list = [
  1, # one
  2,
]
inline = {x = [1, {y = "z"}], "k.v" = false}
multi = """
line one \\
   joined"""
raw = '''
keep \\n'''
[t."sub table"]
v = inf
[[arr]]
n = 1
[[arr]]
n = 2
[arr.inner]
m = 3
`);
  assert.deepEqual(JSON.parse(JSON.stringify(parsed)), {title: 'lit\\eral', 'quoted key': 'tab\tand é', a: {b: {c: 1000}}, neg: -3.5, on: true, when: '1979-05-27T07:32:00Z',
    list: [1, 2], inline: {x: [1, {y: 'z'}], 'k.v': false}, multi: 'line one joined', raw: 'keep \\n', t: {'sub table': {v: null}}, arr: [{n: 1}, {n: 2, inner: {m: 3}}]});
  assert.equal(parsed.t['sub table'].v, Infinity);
  assert.throws(() => parseToml('a = "unterminated\n'), SyntaxError);
  assert.throws(() => parseToml('a = 1 b = 2'), SyntaxError);
});
