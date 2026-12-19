import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import acp, {acpTranscript} from '../../src/native-sessions/readers/acp.mjs';
import {rowsOf} from '../../src/native-sessions/rows.mjs';

const home = mkdtempSync(path.join(tmpdir(), 'aux-ns-acp-')), runRoot = path.join(home, 'Library', 'Caches', 'dev.aux.agent-cli');
const project = path.join(home, 'code', 'app');
mkdirSync(project, {recursive: true});

const UPDATES = [
  {sessionUpdate: 'user_message_chunk', messageId: 'u1', content: {type: 'text', text: 'Fix '}},
  {sessionUpdate: 'user_message_chunk', messageId: 'u1', content: {type: 'text', text: 'the build'}},
  {sessionUpdate: 'user_message_chunk', messageId: 'u1', content: {type: 'image', data: 'iVBORw0K', mimeType: 'image/png'}},
  {sessionUpdate: 'agent_thought_chunk', content: {type: 'text', text: 'Looking'}},
  {sessionUpdate: 'agent_message_chunk', messageId: 'a1', content: {type: 'text', text: 'Editing '}},
  {sessionUpdate: 'agent_message_chunk', messageId: 'a1', content: {type: 'text', text: 'it.'}},
  {sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'Edit a.js', kind: 'edit', status: 'pending', rawInput: {path: 'a.js'}},
  {sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'completed', content: [{type: 'diff', path: 'a.js', oldText: 'a = 1', newText: 'a = 2'}]},
  {sessionUpdate: 'tool_call', toolCallId: 'x1', title: 'Run tests', kind: 'execute', rawInput: {command: 'npm test'}},
  {sessionUpdate: 'tool_call_update', toolCallId: 'x1', status: 'failed', content: [{type: 'content', content: {type: 'text', text: 'exit 1'}}], rawOutput: {exitCode: 1}},
  {sessionUpdate: 'tool_call', toolCallId: 's1', title: 'Shot', kind: 'other', status: 'completed', rawOutput: {saved: true},
    content: [{type: 'content', content: {type: 'image', data: 'R0lG', mimeType: 'image/gif'}}]},
  {sessionUpdate: 'plan', entries: [{content: 'Fix test', status: 'pending'}]},
  {sessionUpdate: 'plan', entries: [{content: 'Fix test', status: 'pending'}]},
  {sessionUpdate: 'user_message', messageId: 'u2', content: [{type: 'text', text: 'Second'}]},
  {sessionUpdate: 'agent_message', messageId: 'a2', content: [{type: 'text', text: 'Draft'}]},
  {sessionUpdate: 'agent_message', messageId: 'a2', content: [{type: 'text', text: 'Final answer'}]},
  {sessionUpdate: 'tool_call', toolCallId: 'h1', title: 'Hung', kind: 'other', rawInput: {}},
];

/** A fake ACP agent: lists three sessions over two pages and replays UPDATES for any it is asked to load. FAKE_ACP_MODE
 * `resume-only` offers only `session/resume`; `quiet` never answers `session/load`; `loop` hands the same cursor back. */
const agentScript = path.join(home, 'fake-acp.mjs');
writeFileSync(agentScript, `
import {appendFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
const mode = process.env.FAKE_ACP_MODE ?? '', updates = ${JSON.stringify(UPDATES)};
const send = message => process.stdout.write(JSON.stringify({jsonrpc: '2.0', ...message}) + '\\n');
for await (const line of createInterface({input: process.stdin})) {
  const {id, method, params} = JSON.parse(line);
  appendFileSync(process.env.FAKE_ACP_LOG, JSON.stringify({method, params}) + '\\n');
  const reply = result => send({id, result});
  if (method === 'initialize') reply({protocolVersion: 2, authMethods: [{id: 'login'}],
    agentCapabilities: {loadSession: mode !== 'resume-only', sessionCapabilities: {list: {}, ...(mode === 'resume-only' ? {resume: {}} : {})}}});
  else if (method === 'authenticate') reply({});
  else if (method === 'session/list') reply(mode === 'loop' ? {sessions: [{sessionId: 'loop', cwd: '${project}'}], nextCursor: 'same'}
    : params.cursor === 'p2' ? {sessions: [{sessionId: 'native-3', cwd: '${project}', title: 'Third', updatedAt: '2026-12-01T10:03:00Z'}], nextCursor: null}
    : {sessions: [{sessionId: 'native-1', cwd: '${project}', title: 'Fix the build', updatedAt: '2026-12-01T10:01:00Z'},
      {sessionId: 'native-2', cwd: '${path.join(runRoot, 'run-1')}', title: 'Aux run', updatedAt: '2026-12-01T10:02:00Z'}], nextCursor: 'p2'});
  else if (method === 'session/load') {
    send({method: 'session/update', params: {sessionId: 'other', update: {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'not this one'}}}});
    for (const update of updates) send({method: 'session/update', params: {sessionId: params.sessionId, update}});
    if (mode !== 'quiet') reply(null);
  } else if (method === 'session/resume') reply({});
  else send({id, error: {code: -32601, message: 'unsupported'}});
}
`);
const agent = (mode, log = path.join(home, `${mode || 'plain'}-${Math.random()}.log`)) =>
  ({log, file: process.execPath, args: [agentScript], env: {...process.env, FAKE_ACP_MODE: mode, FAKE_ACP_LOG: log}, auth: 'login'});
const methods = log => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line).method);

test('ACP agents list every session over every page, hiding Aux runs, without opening a session', async () => {
  const fake = agent('');
  const entries = await acp.list('gemini', fake, {runRoot});
  assert.deepEqual(entries.map(entry => [entry.nativeId, entry.title, entry.cwd, entry.aux === true, entry.lastActive]), [
    ['native-1', 'Fix the build', project, false, Date.parse('2026-12-01T10:01:00Z')],
    ['native-2', 'Aux run', path.join(runRoot, 'run-1'), true, Date.parse('2026-12-01T10:02:00Z')],
    ['native-3', 'Third', project, false, Date.parse('2026-12-01T10:03:00Z')]]);
  assert.deepEqual(methods(fake.log), ['initialize', 'authenticate', 'session/list', 'session/list']);
  // A cursor handed back again ends the list rather than paging forever.
  assert.deepEqual((await acp.list('gemini', agent('loop'))).map(entry => entry.nativeId), ['loop']);
});

test('An ACP session is read from its whole replay: messages, thinking, steps with diffs and errors, plans', async () => {
  const fake = agent('');
  const {turns, cwd} = await acp.read('copilot', {nativeId: 'native-1', cwd: project}, fake);
  assert.equal(cwd, project);
  assert.equal(methods(fake.log).includes('session/prompt'), false);
  const rows = rowsOf(turns);
  assert.deepEqual(rows.map(row => row.role), ['user', 'assistant', 'toolResult', 'assistant', 'toolResult', 'assistant', 'toolResult', 'assistant', 'toolResult',
    'user', 'assistant', 'toolResult']);
  assert.equal(turns.length, 2);
  assert.deepEqual(rows[0].content, [{type: 'text', text: 'Fix the build'}, {type: 'image', data: 'iVBORw0K', mimeType: 'image/png'}]);
  assert.equal(rows[1].provider, 'copilot-cli');
  assert.deepEqual(rows[1].content.slice(0, 3), [{type: 'thinking', thinking: 'Looking'}, {type: 'text', text: 'Editing it.'},
    {type: 'toolCall', id: 'cli_e1', name: 'edit_file', arguments: {path: 'a.js', edits: [{oldText: 'a = 1', newText: 'a = 2'}]}}]);
  assert.deepEqual([rows[4].isError, rows[4].content[0].text], [true, 'exit 1']);
  assert.deepEqual(rows[6].content, [{type: 'text', text: '{"saved":true}'}, {type: 'image', data: 'R0lG', mimeType: 'image/gif'}]);
  // The same plan twice is one step.
  assert.equal(rows.filter(row => row.toolName === 'write_todos').length, 1);
  assert.deepEqual(rows[9].content, [{type: 'text', text: 'Second'}]);
  assert.deepEqual(rows[10].content.slice(0, 1), [{type: 'text', text: 'Final answer'}]);
  assert.deepEqual([rows[11].isError, rows[11].content[0].text], [true, 'No result was recorded.']);
  assert.equal(JSON.stringify(rows).includes('not this one'), false);
  assert.deepEqual(acpTranscript(UPDATES, {provider: 'copilot-cli', cwd: project}).length, 2);
});

test('An ACP replay that never answers session/load ends once it goes quiet; an agent with only session/resume is resumed', async () => {
  const {turns} = await acp.read('kiro', {nativeId: 'native-1', cwd: project}, agent('quiet'));
  assert.equal(turns.length, 2);
  const fake = agent('resume-only');
  assert.deepEqual((await acp.read('kiro', {nativeId: 'native-1', cwd: path.join(home, 'gone')}, fake)).turns, []);
  assert.equal(methods(fake.log).at(-1), 'session/resume');
});

test('ACP sessions resume with each tool\'s own command', () => {
  const entry = {nativeId: 'abc', cwd: project};
  assert.deepEqual(['gemini', 'copilot', 'kiro', 'antigravity'].map(tool => acp.resume(tool, entry).argv),
    [['gemini', '--resume', 'abc'], ['copilot', '--resume=abc'], ['kiro-cli', 'chat', '--resume-id', 'abc'], ['agy', '-r', 'abc']]);
  assert.equal(acp.resume('gemini', entry).cwd, project);
  assert.deepEqual([acp.labels.copilot, acp.providers.antigravity, acp.tools], ['GitHub Copilot', 'antigravity-cli', ['gemini', 'copilot', 'kiro', 'antigravity']]);
});
