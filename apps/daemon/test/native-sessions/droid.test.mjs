import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import reader from '../../src/native-sessions/readers/droid.mjs';
import {rowsOf} from '../../src/native-sessions/rows.mjs';

const at = minute => new Date(Date.UTC(2026, 11, 1, 10, minute)).toISOString();

/** A Factory home: a session with a sub-agent, an abandoned branch and a compaction; an Aux run; an empty session. */
function fixture() {
  const home = mkdtempSync(path.join(tmpdir(), 'aux-ns-droid-')), runRoot = path.join(home, 'Library', 'Caches', 'dev.aux.agent-cli');
  const project = path.join(home, 'code', 'my app'), root = path.join(home, '.factory', 'sessions');
  const session = (cwd, id, start, records = [], settings) => {
    const dir = path.join(root, cwd.replaceAll('/', '-'));
    mkdirSync(dir, {recursive: true});
    writeFileSync(path.join(dir, `${id}.jsonl`), [{type: 'session_start', id, title: start.title ?? '', cwd, version: 2, ...start}, ...records].map(record => JSON.stringify(record)).join('\n') + '\n');
    if (settings) writeFileSync(path.join(dir, `${id}.settings.json`), JSON.stringify(settings));
    return path.join(dir, `${id}.jsonl`);
  };
  let seq = 0;
  const message = (id, parentId, minute, role, content, extra = {}) => ({type: 'message', id, parentId, seq: ++seq, timestamp: at(minute), message: {role, content, ...extra}});
  const file = session(project, 'main', {title: 'Fix the build'}, [
    message('m1', undefined, 1, 'user', [{type: 'text', text: 'Fix the build'}, {type: 'image', source: {type: 'base64', data: 'iVBORw0K', media_type: 'image/png'}}], {userMessageSource: 'cli_tui'}),
    message('m2', 'm1', 2, 'assistant', [{type: 'thinking', thinking: 'Looking', signature: 'sig'}, {type: 'text', text: 'Reading it.'},
      {type: 'tool_use', id: 'tu1', name: 'Read', input: {file_path: 'a.js'}}], {modelId: 'claude-opus-5'}),
    message('m3', 'm2', 3, 'user', [{type: 'tool_result', tool_use_id: 'tu1', content: [{type: 'text', text: 'const a = 1;'}, {type: 'image', source: {data: 'R0lG', media_type: 'image/gif'}}]}]),
    message('m4', 'm3', 4, 'user', [{type: 'text', text: '<system-reminder>only the model sees this</system-reminder>'}], {visibility: 'llm_only'}),
    message('m5', 'm4', 5, 'assistant', [{type: 'tool_use', id: 'tu2', name: 'Task', input: {description: 'Check docs', prompt: 'Read the docs', subagent_type: 'explorer'}}], {modelId: 'claude-opus-5'}),
    message('m6', 'm5', 6, 'user', [{type: 'tool_result', tool_use_id: 'tu2', content: 'Docs are fine'}]),
    message('m7', 'm6', 7, 'assistant', [{type: 'tool_use', id: 'tu3', name: 'Execute', input: {command: 'npm test'}}]),
    message('m8', 'm7', 8, 'user', [{type: 'tool_result', tool_use_id: 'tu3', content: 'exit 1', is_error: true}]),
    message('m9', 'm8', 9, 'assistant', [{type: 'text', text: 'Tests fail.'}]),
    // An answer the person rewound away from: off the active branch.
    message('x1', 'm9', 10, 'user', [{type: 'text', text: 'Try again'}]),
    {type: 'compaction_state', id: 'c1', timestamp: at(11), summaryText: 'Summary of the work', anchorMessage: {id: 'm9', index: 8}, removedCount: 9},
    message('m10', 'm9', 12, 'user', [{type: 'text', text: 'Now fix it'}]),
    message('m11', 'm10', 13, 'assistant', [{type: 'text', text: 'Fixed.'}], {modelId: 'claude-opus-5'}),
    {type: 'todo_state', id: 't', timestamp: at(13), todos: {todos: []}, messageIndex: 3},
  ], {model: 'claude-opus-5', tokenUsage: {inputTokens: 100, outputTokens: 20, cacheReadTokens: 50, cacheCreationTokens: 5, thinkingTokens: 7}});
  session(project, 'child', {title: 'Check docs', callingSessionId: 'main', callingToolUseId: 'tu2'}, [
    message('c1', undefined, 5, 'user', [{type: 'text', text: 'Read the docs'}]),
    message('c2', 'c1', 6, 'assistant', [{type: 'tool_use', id: 'k1', name: 'Grep', input: {pattern: 'x'}}, {type: 'tool_use', id: 'k2', name: 'Read', input: {file_path: 'docs.md'}}]),
  ], {model: 'claude-haiku-5'});
  session(path.join(runRoot, 'run-1'), 'aux', {}, [message('a1', undefined, 1, 'user', [{type: 'text', text: 'hi'}])]);
  session(project, 'empty', {});
  return {home, project, file, ctx: {home, env: {}, runRoot, auxLogins: {claude: [], codex: []}}};
}

test('Droid lists sessions from their first line and settings, hiding Aux runs, empty sessions and sub-agents', async () => {
  const {home, ctx, project, file} = fixture();
  const [store] = await reader.stores(ctx);
  assert.deepEqual(store, {id: 'droid:~/.factory', root: path.join(home, '.factory', 'sessions')});
  const entries = await reader.list(store, ctx), byId = Object.fromEntries(entries.map(entry => [entry.nativeId, entry]));
  assert.deepEqual(Object.keys(byId).sort(), ['aux', 'child', 'main']);
  assert.deepEqual({title: byId.main.title, cwd: byId.main.cwd, model: byId.main.model, path: byId.main.path, children: byId.main.data.children},
    {title: 'Fix the build', cwd: project, model: 'claude-opus-5', path: file, children: {tu2: byId.child.path}});
  assert.equal(byId.child.parentId, 'main');
  assert.equal(byId.aux.aux, true);
  const known = new Map([['main', {...byId.main, title: 'kept'}]]);
  assert.equal((await reader.list(store, {...ctx, known})).find(entry => entry.nativeId === 'main').title, 'kept');
});

test('Droid reads the active branch: replies, thinking, steps, sub-agents, compaction, usage and marks', async () => {
  const {ctx} = fixture();
  const [store] = await reader.stores(ctx), entry = (await reader.list(store, ctx)).find(each => each.nativeId === 'main');
  const {turns} = await reader.read(entry, store, ctx), rows = rowsOf(turns);
  assert.deepEqual(rows.map(row => row.role), ['user', 'assistant', 'toolResult', 'assistant', 'toolResult', 'assistant', 'toolResult', 'assistant', 'compaction', 'user', 'assistant']);
  assert.deepEqual(turns.map(turn => turn.mark), ['m9', undefined, 'm11']);
  assert.deepEqual(rows[0].content, [{type: 'text', text: 'Fix the build'}, {type: 'image', data: 'iVBORw0K', mimeType: 'image/png'}]);
  assert.deepEqual(rows[1].content.slice(0, 2), [{type: 'thinking', thinking: 'Looking'}, {type: 'text', text: 'Reading it.'}]);
  assert.deepEqual({name: rows[1].content[2].name, model: rows[1].model}, {name: 'read_file', model: 'claude-opus-5'});
  assert.deepEqual(rows[2].content, [{type: 'text', text: 'const a = 1;'}, {type: 'image', data: 'R0lG', mimeType: 'image/gif'}]);
  assert.equal(rows[3].content[0].name, 'subagent');
  const agent = rows[4].details.cliAgent;
  assert.deepEqual({model: agent.model.modelId, work: agent.work.map(work => work.name), text: rows[4].content[0].text}, {model: 'claude-haiku-5', work: ['rg', 'read_file'], text: 'Docs are fine'});
  assert.equal(rows[6].isError, true);
  assert.equal(rows.some(row => JSON.stringify(row).includes('only the model sees this') || JSON.stringify(row).includes('Try again')), false);
  assert.equal(rows[8].summary, 'Summary of the work');
  assert.deepEqual([rows[10].usage.input, rows[10].usage.output, rows[10].usage.cacheRead, rows[10].usage.cacheWrite], [100, 27, 50, 5]);
});

test('Droid sessions are running while written to, and resume or fork with droid', async () => {
  const {ctx, file, project} = fixture();
  const [store] = await reader.stores(ctx), entry = (await reader.list(store, ctx)).find(each => each.nativeId === 'main');
  assert.deepEqual(await reader.owner(entry, store, ctx), {state: 'running', holder: 'Droid'});
  utimesSync(file, new Date(at(0)), new Date(at(0)));
  assert.deepEqual(await reader.owner(entry, store, ctx), {state: 'none'});
  assert.deepEqual(reader.resume(entry, store), {argv: ['droid', '--resume', 'main'], cwd: project});
  assert.deepEqual(reader.fork(entry, store), {argv: ['droid', '--fork', 'main'], cwd: project});
});
