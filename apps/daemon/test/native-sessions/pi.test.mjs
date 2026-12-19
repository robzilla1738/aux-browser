import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import pi from '../../src/native-sessions/readers/pi.mjs';
import {rowsOf} from '../../src/native-sessions/rows.mjs';

const home = mkdtempSync(path.join(tmpdir(), 'aux-ns-pi-')), runRoot = path.join(home, 'Library', 'Caches', 'dev.aux.agent-cli');
const project = path.join(home, 'code', 'app'), sessions = path.join(home, '.pi', 'agent', 'sessions');
const folder = path.join(sessions, `--${project.slice(1).replaceAll('/', '-')}--`);
const ID = '01a138b5-a6fc-765a-b9ba-d11cc594f92a';
const jsonl = (file, records) => { mkdirSync(path.dirname(file), {recursive: true}); writeFileSync(file, records.map(record => JSON.stringify(record)).join('\n') + '\n'); };

let clock = Date.parse('2026-12-01T10:00:00Z');
const at = () => new Date(clock += 1000).toISOString();
const entry = (type, id, parentId, fields) => ({type, id, parentId, timestamp: at(), ...fields});
const message = (id, parentId, value) => entry('message', id, parentId, {message: {timestamp: clock, ...value}});
const usage = {input: 12, output: 4, cacheRead: 30, cacheWrite: 2, totalTokens: 48, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}};
const assistant = (content, extra = {}) => ({role: 'assistant', content, api: 'anthropic-messages', provider: 'anthropic', model: 'claude-opus-5-5', usage, stopReason: 'stop', ...extra});

const file = path.join(folder, `2026-12-01T10-00-00-000Z_${ID}.jsonl`);
jsonl(file, [
  {type: 'session', version: 3, id: ID, timestamp: '2026-12-01T10:00:00.000Z', cwd: project},
  entry('model_change', 'e1', null, {provider: 'anthropic', modelId: 'claude-opus-5-5'}),
  message('e2', 'e1', {role: 'user', content: [{type: 'text', text: 'Fix the build'}, {type: 'image', data: 'iVBORw0K', mimeType: 'image/png'}]}),
  message('e3', 'e2', assistant([{type: 'thinking', thinking: 'Reading', thinkingSignature: 'sig'}, {type: 'text', text: 'Running tests.'},
    {type: 'toolCall', id: 'call1', name: 'bash', arguments: {command: 'npm test'}}], {stopReason: 'toolUse'})),
  message('e4', 'e3', {role: 'toolResult', toolCallId: 'call1', toolName: 'bash', content: [{type: 'text', text: 'exit 1'}, {type: 'image', data: 'R0lG', mimeType: 'image/gif'}], isError: true}),
  message('e5', 'e4', assistant([{type: 'thinking', thinking: '', thinkingSignature: 'opaque', redacted: true}, {type: 'text', text: 'Fixed.'}])),
  // A branch the person left: Pi keeps it, but the leaf is elsewhere.
  message('x1', 'e5', {role: 'user', content: 'Abandoned prompt'}),
  message('x2', 'x1', assistant([{type: 'text', text: 'Abandoned reply'}])),
  entry('compaction', 'e6', 'e5', {summary: 'Summary so far', firstKeptEntryId: 'e5', tokensBefore: 90000}),
  message('e7', 'e6', {role: 'bashExecution', command: 'git status', output: 'clean', exitCode: 0, cancelled: false, truncated: false}),
  message('e8', 'e7', {role: 'user', content: 'Ship it'}),
  message('e9', 'e8', assistant([], {stopReason: 'error', errorMessage: 'Overloaded'})),
  entry('session_info', 'e10', 'e9', {name: 'Build fix'}),
]);
jsonl(path.join(sessions, '--aux--', `2026-12-02T10-00-00-000Z_aux.jsonl`), [
  {type: 'session', version: 3, id: 'aux-run', timestamp: '2026-12-02T10:00:00.000Z', cwd: path.join(runRoot, 'run1')},
  message('a1', null, {role: 'user', content: 'Aux turn'}),
]);

const ctx = {home, env: {}, runRoot, auxLogins: {claude: [], codex: []}};

test('stores: Pi\'s session folder, and the person\'s own', async () => {
  assert.deepEqual(await pi.stores(ctx), [{id: 'pi:~/.pi/agent/sessions', root: sessions}]);
  const custom = path.join(home, 'pi-sessions');
  mkdirSync(custom);
  assert.deepEqual((await pi.stores({...ctx, env: {PI_CODING_AGENT_SESSION_DIR: custom}})).map(store => store.id), ['pi:~/.pi/agent/sessions', 'pi:~/pi-sessions']);
});

test('list: the header, the first prompt, the name and model; Aux runs hidden; unchanged files kept', async () => {
  const [store] = await pi.stores(ctx);
  const entries = await pi.list(store, ctx), found = entries.find(each => each.nativeId === ID);
  assert.equal(entries.length, 2);
  assert.equal(entries.find(each => each.nativeId === 'aux-run').aux, true);
  assert.equal(found.cwd, project);
  assert.equal(found.title, 'Build fix');
  assert.equal(found.firstPrompt, 'Fix the build');
  assert.equal(found.model, 'claude-opus-5-5');
  assert.equal(found.turns, 3);
  assert.equal(found.created, Date.parse('2026-12-01T10:00:00Z'));
  assert.equal(found.path, file);
  const kept = {...found, title: 'from the last scan'};
  assert.equal((await pi.list(store, {...ctx, known: new Map([[ID, kept]])})).find(each => each.nativeId === ID), kept);
});

test('read: the active branch with thinking, calls, images, compaction, usage, failures and marks', async () => {
  const [store] = await pi.stores(ctx);
  const found = (await pi.list(store, ctx)).find(each => each.nativeId === ID);
  const {turns, cwd} = await pi.read(found, store, ctx), rows = rowsOf(turns);
  assert.equal(cwd, project);
  assert.ok(!rows.some(row => JSON.stringify(row).includes('Abandoned')));
  assert.deepEqual(rows.map(row => row.role), ['user', 'assistant', 'toolResult', 'assistant', 'compaction', 'user', 'user', 'assistant']);
  assert.deepEqual(rows[0].content, [{type: 'text', text: 'Fix the build'}, {type: 'image', data: 'iVBORw0K', mimeType: 'image/png'}]);
  assert.deepEqual(rows[1].content.map(block => block.type), ['thinking', 'text', 'toolCall']);
  assert.equal(rows[1].content[2].name, 'bash');
  assert.equal(rows[1].model, 'claude-opus-5-5');
  assert.equal(rows[1].usage.totalTokens, 48);
  assert.equal(rows[2].isError, true);
  assert.deepEqual(rows[2].content, [{type: 'text', text: 'exit 1'}, {type: 'image', data: 'R0lG', mimeType: 'image/gif'}]);
  assert.deepEqual(rows[3].content[0], {type: 'thinking', thinking: '', redacted: true});
  assert.equal(rows[4].summary, 'Summary so far');
  assert.equal(rows[4].tokensBefore, 90000);
  assert.equal(rows[5].content[0].text, '!git status');
  assert.equal(rows[7].errorMessage, 'Overloaded');
  // A turn's mark is the leaf it ended on: a message or a summary, never the name written after it.
  assert.deepEqual(turns.map(turn => turn.mark), ['e5', 'e6', 'e7', 'e9']);
});

test('owner: Pi leaves no lock, so only a session being written is taken', async t => {
  const [store] = await pi.stores(ctx);
  const found = (await pi.list(store, ctx)).find(each => each.nativeId === ID);
  // The file was created at module load. Its real age includes all preceding tests.
  const written = new Date('2026-12-01T10:02:00Z');
  utimesSync(file, written, written);
  t.mock.timers.enable({apis: ['Date'], now: written.getTime()});
  const active = {state: 'running', holder: 'Pi'};
  assert.deepEqual(await pi.owner(found, store, ctx), active);
  t.mock.timers.tick(4999);
  assert.deepEqual(await pi.owner(found, store, ctx), active);
  t.mock.timers.tick(1);
  assert.deepEqual(await pi.owner(found, store, ctx), {state: 'none'});
});

test('resume and fork open the session file in Pi', () => {
  const found = {nativeId: ID, cwd: project, path: file};
  assert.deepEqual(pi.resume(found), {argv: ['pi', '--session', file], cwd: project});
  assert.deepEqual(pi.fork(found), {argv: ['pi', '--fork', file], cwd: project});
});
