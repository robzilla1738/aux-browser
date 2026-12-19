import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import reader from '../../src/native-sessions/readers/grok.mjs';
import {rowsOf} from '../../src/native-sessions/rows.mjs';

const at = minute => Date.UTC(2026, 11, 1, 10, minute);
const MAIN = '01a00000-0000-7000-8000-000000000001', CHILD = '01a00000-0000-7000-8000-000000000002';
const AUX = '01a00000-0000-7000-8000-000000000003', EMPTY = '01a00000-0000-7000-8000-000000000004';
const tool = (name, kind) => ({'x.ai/tool': {name, kind, namespace: 'grok_build'}});
const line = (method, update, minute, meta = {}) => JSON.stringify({method, params: {sessionId: MAIN, update, _meta: {agentTimestampMs: at(minute), ...meta}}, timestamp: new Date(at(minute)).toISOString()});

/** A Grok home: a session with a sub-agent, an Aux run and a session nothing was said in. */
function fixture() {
  const home = mkdtempSync(path.join(tmpdir(), 'aux-ns-grok-')), runRoot = path.join(home, 'Library', 'Caches', 'dev.aux.agent-cli');
  const project = path.join(home, 'code', 'app (1)'), sessions = path.join(home, '.grok', 'sessions');
  const session = (cwd, id, summary, files = {}) => {
    const dir = path.join(sessions, encodeURIComponent(cwd).replace(/[()]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`), id);
    mkdirSync(dir, {recursive: true});
    writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({info: {id, cwd}, created_at: new Date(at(0)).toISOString(), updated_at: new Date(at(30)).toISOString(),
      num_messages: 4, num_chat_messages: 4, current_model_id: 'grok-4.7', grok_home: path.join(home, '.grok'), ...summary}));
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, name)), {recursive: true});
      writeFileSync(path.join(dir, name), text);
    }
    return dir;
  };
  const updates = [
    line('session/update', {sessionUpdate: 'user_message_chunk', content: {type: 'text', text: 'Fix the build'}, _meta: {promptIndex: 0, modelId: 'grok-4.7'}}, 1),
    line('session/update', {sessionUpdate: 'agent_thought_chunk', content: {type: 'text', text: 'Looking'}}, 2),
    line('session/update', {sessionUpdate: 'agent_thought_chunk', content: {type: 'text', text: ' closer'}}, 2),
    line('session/update', {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Reading it.'}}, 3),
    line('session/update', {sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'read_file', rawInput: {target_file: 'a.js'}, _meta: tool('read_file', 'read')}, 4),
    line('session/update', {sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed', content: [{type: 'content', content: {type: 'text', text: 'const a = 1;'}}],
      rawOutput: {type: 'FileContent'}}, 5),
    line('session/update', {sessionUpdate: 'tool_call', toolCallId: 'call-2', title: 'search_replace', rawInput: {file_path: 'a.js', old_string: '1', new_string: '2'}, _meta: tool('search_replace', 'edit')}, 6),
    line('session/update', {sessionUpdate: 'tool_call_update', toolCallId: 'call-2', status: 'completed', content: [{type: 'diff', path: 'a.js', oldText: 'const a = 1;', newText: 'const a = 2;'}],
      locations: [{path: 'a.js'}], rawOutput: {type: 'EditsApplied'}}, 7),
    line('session/update', {sessionUpdate: 'tool_call', toolCallId: 'call-3', title: 'spawn_subagent', rawInput: {description: 'Check docs', prompt: 'Read the docs', subagent_type: 'explore'},
      _meta: tool('spawn_subagent', 'task')}, 8),
    line('_x.ai/session/update', {sessionUpdate: 'subagent_spawned', child_session_id: CHILD}, 8),
    line('session/update', {sessionUpdate: 'tool_call_update', toolCallId: 'call-3', status: 'completed', content: [{type: 'content', content: {type: 'text', text: `Subagent ${CHILD} finished: docs are fine`}}]}, 9),
    line('session/update', {sessionUpdate: 'tool_call', toolCallId: 'call-4', title: 'run_terminal_command', rawInput: {command: 'npm test'}, _meta: tool('run_terminal_command', 'execute')}, 10),
    line('session/update', {sessionUpdate: 'tool_call_update', toolCallId: 'call-4', status: 'failed', content: [{type: 'content', content: {type: 'text', text: 'exit 1'}}]}, 11),
    line('session/update', {sessionUpdate: 'plan', entries: [{content: 'Fix test', status: 'in_progress'}]}, 12),
    line('session/update', {sessionUpdate: 'tool_call', toolCallId: 'call-5', title: 'search_tool', rawInput: {query: 'x'}, _meta: tool('search_tool', 'search_tool')}, 12),
    line('session/update', {sessionUpdate: 'tool_call_update', toolCallId: 'call-5', status: 'completed', content: []}, 12),
    line('_x.ai/session/update', {sessionUpdate: 'turn_completed', stop_reason: 'end_turn', usage: {inputTokens: 100, outputTokens: 20, cachedReadTokens: 50, cacheCreationTokens: 5}}, 13),
    line('session/update', {sessionUpdate: 'user_message_chunk', content: {type: 'text', text: 'Background task done'}, _meta: {promptIndex: 1, syntheticPrompt: true, hideFromScrollback: true}}, 14),
    line('session/update', {sessionUpdate: 'user_message_chunk', content: {type: 'text', text: 'And this screenshot'}, _meta: {promptIndex: 2}}, 15),
    line('session/update', {sessionUpdate: 'user_message_chunk', content: {type: 'image', data: 'iVBORw0K', mimeType: 'image/png'}, _meta: {promptIndex: 2}}, 15),
    line('session/update', {sessionUpdate: 'user_message_chunk', content: {type: 'text', text: 'also check lint'}, _meta: {promptIndex: 3, interjection: true}}, 16),
    line('session/update', {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Looks right.'}}, 17),
    line('_x.ai/session/update', {sessionUpdate: 'auto_compact_started', tokens_used: 180000}, 18),
    line('_x.ai/session/update', {sessionUpdate: 'compaction_checkpoint', checkpoint_file: 'compaction_checkpoints/c1.json'}, 18),
    'not json',
  ].join('\n');
  const checkpoint = JSON.stringify({compacted_history: [{type: 'system', content: 'sys'}, {type: 'user', synthetic_reason: 'compaction_meta', content: [{type: 'text', text: 'original ask'}]},
    {type: 'user', synthetic_reason: 'compaction_meta', content: [{type: 'text', text: 'Summary of the work'}]}]});
  const main = session(project, MAIN, {generated_title: 'Fix the build', head_branch: 'main', last_active_at: new Date(at(20)).toISOString()}, {
    'updates.jsonl': updates, 'signals.json': JSON.stringify({userMessageCount: 3}), 'compaction_checkpoints/c1.json': checkpoint,
    [`subagents/${CHILD}/meta.json`]: JSON.stringify({child_session_id: CHILD, child_cwd: project, started_at: new Date(at(8)).toISOString(),
      completed_at: new Date(at(9)).toISOString(), status: 'completed', effective_model_id: 'grok-4.7-fast'})});
  session(project, CHILD, {session_kind: 'subagent'}, {'updates.jsonl': [
    JSON.stringify({method: 'session/update', params: {update: {sessionUpdate: 'tool_call', toolCallId: 'c', title: 'read_file', rawInput: {target_file: 'docs.md'}}}}),
    JSON.stringify({method: 'session/update', params: {update: {sessionUpdate: 'tool_call', toolCallId: 'd', title: 'grep', rawInput: {pattern: 'x'}}}})].join('\n')});
  session(path.join(runRoot, 'run-1'), AUX, {session_kind: 'headless'});
  session(project, EMPTY, {num_messages: 0});
  return {home, runRoot, project, main, ctx: {home, env: {}, runRoot, auxLogins: {claude: [], codex: []}}};
}

test('Grok lists its sessions from summary.json, hiding Aux runs, empty sessions and sub-agents', async () => {
  const {home, ctx, project, main} = fixture();
  const [store] = await reader.stores(ctx);
  assert.deepEqual(store, {id: 'grok:~/.grok', root: path.join(home, '.grok')});
  const entries = await reader.list(store, ctx), byId = Object.fromEntries(entries.map(entry => [entry.nativeId, entry]));
  assert.deepEqual(Object.keys(byId).sort(), [MAIN, CHILD, AUX].sort());
  assert.deepEqual({title: byId[MAIN].title, cwd: byId[MAIN].cwd, branch: byId[MAIN].branch, turns: byId[MAIN].turns, model: byId[MAIN].model, created: byId[MAIN].created,
    lastActive: byId[MAIN].lastActive, path: byId[MAIN].path}, {title: 'Fix the build', cwd: project, branch: 'main', turns: 3, model: 'grok-4.7', created: at(0), lastActive: at(20), path: main});
  assert.equal(byId[CHILD].parentId, MAIN);
  assert.equal(byId[AUX].aux, true);
  assert.equal(byId[MAIN].parentId, undefined);
  // An unchanged session comes back as the last scan gave it.
  const known = new Map([[MAIN, {...byId[MAIN], title: 'kept'}]]);
  assert.equal((await reader.list(store, {...ctx, known})).find(entry => entry.nativeId === MAIN).title, 'kept');
  assert.deepEqual(reader.watch(store), [path.join(home, '.grok', 'sessions'), path.join(home, '.grok', 'active_sessions.json')]);
});

test('Grok reads updates.jsonl: replies, thinking, steps with diffs, sub-agents, usage, compaction and marks', async () => {
  const {ctx} = fixture();
  const [store] = await reader.stores(ctx), entry = (await reader.list(store, ctx)).find(each => each.nativeId === MAIN);
  const {turns, cwd} = await reader.read(entry, store, ctx), rows = rowsOf(turns);
  assert.equal(cwd, entry.cwd);
  assert.deepEqual(turns.map(turn => turn.mark), ['0', '2', undefined]);
  assert.deepEqual(rows.map(row => row.role), ['user', 'assistant', 'toolResult', 'assistant', 'toolResult', 'assistant', 'toolResult', 'assistant', 'toolResult', 'assistant', 'toolResult',
    'user', 'user', 'assistant', 'compaction']);
  const [ask, reply] = rows;
  assert.deepEqual(ask.content, [{type: 'text', text: 'Fix the build'}]);
  assert.deepEqual(reply.content.slice(0, 2), [{type: 'thinking', thinking: 'Looking closer'}, {type: 'text', text: 'Reading it.'}]);
  assert.equal(reply.content[2].name, 'read_file');
  assert.equal(rows[2].content[0].text, 'const a = 1;');
  assert.deepEqual(rows[3].content[0], {type: 'toolCall', id: 'cli_call-2', name: 'edit_file', arguments: {path: 'a.js', edits: [{oldText: 'const a = 1;', newText: 'const a = 2;'}]}});
  assert.deepEqual(rows[5].content[0].arguments, {action: 'spawn', description: 'Check docs', prompt: 'Read the docs', agent: 'explore'});
  const agent = rows[6].details.cliAgent;
  assert.deepEqual({startedAt: agent.startedAt, endedAt: agent.endedAt, model: agent.model.modelId, work: agent.work.map(work => work.name)},
    {startedAt: at(8), endedAt: at(9), model: 'grok-4.7-fast', work: ['read_file', 'rg']});
  assert.equal(rows[7].content[0].name, 'bash');
  assert.equal(rows[8].isError, true);
  assert.deepEqual(rows[9].content[0].arguments, {todos: [{id: 'todo-1', content: 'Fix test', status: 'in_progress'}], merge: false});
  // search_tool is bookkeeping, and the usage goes with the turn's last reply.
  assert.equal(rows.some(row => row.content?.some?.(part => part.name === 'search_tool')), false);
  assert.deepEqual([rows[9].usage.input, rows[9].usage.output, rows[9].usage.cacheRead, rows[9].usage.cacheWrite], [100, 20, 50, 5]);
  // The hidden synthetic prompt is not the person's; the steer stays in its turn; the image comes along.
  assert.deepEqual(rows[11].content, [{type: 'text', text: 'And this screenshot'}, {type: 'image', data: 'iVBORw0K', mimeType: 'image/png'}]);
  assert.deepEqual(rows[12].content, [{type: 'text', text: 'also check lint'}]);
  assert.equal(turns[1].rows.length, 3);
  assert.deepEqual({summary: rows[14].summary, tokensBefore: rows[14].tokensBefore}, {summary: 'Summary of the work', tokensBefore: 180000});
});

test('Grok sessions are owned while a live Grok has them open, and resume or fork with Grok itself', async () => {
  const {home, ctx, main, project} = fixture();
  const [store] = await reader.stores(ctx), entry = (await reader.list(store, ctx)).find(each => each.nativeId === MAIN);
  assert.deepEqual(await reader.owner(entry, store, ctx), {state: 'none'});
  writeFileSync(path.join(home, '.grok', 'active_sessions.json'), JSON.stringify([{session_id: MAIN, pid: process.pid, pid_start: 0, cwd: project, opened_at: ''}]));
  assert.deepEqual(await reader.owner(entry, store, ctx), {state: 'running', holder: 'Grok'});
  utimesSync(path.join(main, 'updates.jsonl'), new Date(at(0)), new Date(at(0)));
  assert.deepEqual(await reader.owner(entry, store, ctx), {state: 'openElsewhere', holder: 'Grok'});
  assert.deepEqual(reader.resume(entry, store), {argv: ['grok', '--resume', MAIN], cwd: project});
  assert.deepEqual(reader.fork(entry, store), {argv: ['grok', '--resume', MAIN, '--fork-session'], cwd: project});
  const [own] = await reader.stores({...ctx, env: {GROK_HOME: path.join(home, '.grok')}});
  assert.deepEqual(reader.resume(entry, own).env, {GROK_HOME: path.join(home, '.grok')});
});
