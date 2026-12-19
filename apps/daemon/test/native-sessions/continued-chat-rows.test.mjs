// A Claude Code session continued in Aux opens as a chat the page can draw: the rows the daemon writes are the rows the
// extension's chat reads (790 candidate: the chat's page threw on its `session-origin` row, whose start the page read
// from a field the daemon never writes). The session has the shape of the release guest's seeded one: two plain turns,
// an AI title and a last-prompt mark, in a temporary home. A copy of it under another id, dropped on Aux as a file,
// comes in the same way, titled as the session is.
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {startTestDaemon} from '../helpers.mjs';

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-ns-continued-')));
const home = path.join(scratch, 'home'), bin = path.join(scratch, 'bin'), project = path.join(home, 'Code', 'demo');
const fixture = path.resolve(import.meta.dirname, '../provider-cli/fixtures/fake-cli.mjs');
for (const folder of [bin, project]) mkdirSync(folder, {recursive: true});
writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${fixture}" claude "$@"\n`, {mode: 0o700});

const ID = '0b6f1c52-5d7e-4f0a-9a43-2c1e8f7d6b90', START = Date.parse('2026-12-10T09:00:00Z');
const at = seconds => new Date(START + seconds * 1000).toISOString();
const base = (uuid, parentUuid, seconds) => ({uuid, parentUuid, sessionId: ID, cwd: project, gitBranch: 'main', entrypoint: 'cli', version: '2.1.0', timestamp: at(seconds)});
const reply = (uuid, parentUuid, seconds, id, text, usage) => ({...base(uuid, parentUuid, seconds), type: 'assistant',
  message: {id, role: 'assistant', model: 'claude-sonnet-4-5', content: [{type: 'text', text}], stop_reason: 'end_turn', usage}});
const records = [
  {...base('u1', null, 0), type: 'user', message: {role: 'user', content: 'Add a subtract function to app.py with a test'}},
  reply('a1', 'u1', 5, 'msg_1', 'I added subtract(a, b) to app.py and a test in test_app.py.', {input_tokens: 10, output_tokens: 20}),
  {...base('u2', 'a1', 30), type: 'user', message: {role: 'user', content: 'Now explain what you changed in one line'}},
  reply('a2', 'u2', 34, 'msg_2', 'app.py gained subtract(a, b), covered by test_app.py.', {input_tokens: 12, output_tokens: 14}),
  {type: 'ai-title', aiTitle: 'Subtract function for the demo app', sessionId: ID},
  {type: 'last-prompt', leafUuid: 'a2', sessionId: ID},
];
const transcript = path.join(home, '.claude', 'projects', project.replace(/[/.]/g, '-'), `${ID}.jsonl`);
mkdirSync(path.dirname(transcript), {recursive: true});
writeFileSync(transcript, records.map(each => JSON.stringify(each)).join('\n') + '\n');
writeFileSync(path.join(home, '.claude', 'history.jsonl'), JSON.stringify({display: records[0].message.content, project, sessionId: ID, timestamp: 1}) + '\n');
// Written a while ago: a session written in the last seconds reads as taking a turn.
utimesSync(transcript, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));

const realHome = process.env.HOME;
process.env.HOME = home;
const server = await startTestDaemon({start: {detectAgentClis: async () => ({directories: [bin], providers: [{id: 'claude', state: 'ready', path: path.join(bin, 'claude')}]})}});
test.after(async () => { await server.close(); process.env.HOME = realHome; rmSync(scratch, {recursive: true, force: true}); });
const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined, remoteAddress: undefined});

test('a continued Claude Code session reads as the chat page\'s rows: where it came from and when, then every turn', async () => {
  let scan = await caller.nativeSessions.scan({accountId: 0, refresh: true});
  while (scan.state !== 'ready') { await new Promise(resolve => setTimeout(resolve, 50)); scan = await caller.nativeSessions.scan({accountId: 0}); }
  const {chats, failed} = await caller.nativeSessions.continue({accountId: 0, keys: [`claude:${ID}`], mode: 'same'});
  assert.deepEqual(failed, []);
  const messages = await caller.sessions.messages({accountId: 0, sessionId: chats[0].chatId});
  const {sessionId, date, mode, follow} = messages[0];
  assert.deepEqual([messages[0].role, sessionId, date, mode, follow], ['session-origin', ID, START, 'same', true]);

  const {buildRows} = await import('../../../agent-extension/src/chat/rows.ts');
  const rows = buildRows(messages, {isStreaming: false, isLatest: true});
  assert.deepEqual(rows[0], {type: 'session-origin', key: `session-origin:${START - 1}`, tool: 'claude', created: START, mode: 'same'});
  assert.deepEqual(rows.slice(1).map(row => [row.type, row.type === 'user-message' ? row.text : undefined]), [
    ['user-message', 'Add a subtract function to app.py with a test'], ['assistant-activity', undefined],
    ['user-message', 'Now explain what you changed in one line'], ['assistant-activity', undefined]]);
});

test('a session file dropped on Aux reads the same, titled with the session\'s own title, not the file\'s name', async () => {
  const other = '7d2e9a10-3c4b-4e5f-8a6b-1c2d3e4f5a6b', dropped = path.join(home, 'Desktop', 'claude-session-drop.jsonl');
  mkdirSync(path.dirname(dropped), {recursive: true});
  writeFileSync(dropped, records.map(each => JSON.stringify({...each, sessionId: other})).join('\n') + '\n');
  const {chats, failed} = await caller.nativeSessions.importFile({accountId: 0, path: dropped});
  assert.deepEqual([failed, chats[0].title], [[], 'Subtract function for the demo app']);
  assert.equal((await caller.sessions.get({accountId: 0, sessionId: chats[0].chatId})).title, 'Subtract function for the demo app');
  const messages = await caller.sessions.messages({accountId: 0, sessionId: chats[0].chatId});
  const {buildRows} = await import('../../../agent-extension/src/chat/rows.ts');
  assert.deepEqual(buildRows(messages, {isStreaming: false, isLatest: true})[0], {type: 'session-origin', key: `session-origin:${START - 1}`, tool: 'claude', created: START, mode: 'copy'});
});
