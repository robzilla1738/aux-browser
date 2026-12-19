// Continue in Aux end to end: a Claude Code session on disk is found, listed, read newest first,
// continued once into its folder's Project with its own times, resumed natively by the chat's next turn, caught up when
// the tool goes on with it, handed back, and dropped on Aux as a file; the tool's MCP server comes over with setup.
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync, appendFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {startTestDaemon} from '../helpers.mjs';

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-ns-namespace-')));
const home = path.join(scratch, 'home'), bin = path.join(scratch, 'bin'), project = path.join(scratch, 'code', 'app'), cliLog = path.join(scratch, 'cli.jsonl');
const fixture = path.resolve(import.meta.dirname, '../provider-cli/fixtures/fake-cli.mjs');
const ID = 'session-1', slug = project.replace(/[^A-Za-z0-9-]/g, '-'), transcript = path.join(home, '.claude', 'projects', slug, `${ID}.jsonl`);
for (const folder of [bin, project, path.dirname(transcript)]) mkdirSync(folder, {recursive: true});
writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexport FAKE_CLI_LOG="${cliLog}" FAKE_CLI_CLAUDE_SESSIONS="${path.join(home, '.claude', 'sessions')}"\nexec "${process.execPath}" "${fixture}" claude "$@"\n`, {mode: 0o700});
writeFileSync(path.join(home, '.claude.json'), JSON.stringify({mcpServers: {docs: {type: 'http', url: 'https://mcp.example.com/mcp'}}}));

let clock = Date.parse('2026-11-30T09:00:00Z');
const record = (sessionId, uuid, parentUuid, type, message) => ({uuid, parentUuid, sessionId, cwd: project, gitBranch: 'main', entrypoint: 'cli', type,
  timestamp: new Date(clock += 60_000).toISOString(), message});
const user = (sessionId, uuid, parent, text) => record(sessionId, uuid, parent, 'user', {role: 'user', content: text});
const reply = (sessionId, uuid, parent, id, text) => record(sessionId, uuid, parent, 'assistant',
  {id, model: 'claude-sonnet-5', role: 'assistant', content: [{type: 'text', text}], usage: {input_tokens: 10, output_tokens: 5}});
const lines = records => records.map(each => JSON.stringify(each)).join('\n') + '\n';
const started = clock + 60_000; // the first record's time
writeFileSync(transcript, lines([user(ID, 'u1', null, 'Fix the build'), reply(ID, 'a1', 'u1', 'm1', 'Fixed.'), user(ID, 'u2', 'a1', 'Now ship it'), reply(ID, 'a2', 'u2', 'm2', 'Shipped.')]));
// Claude Code's prompt history, where the list counts the person's prompts.
writeFileSync(path.join(home, '.claude', 'history.jsonl'), lines(['Fix the build', 'Now ship it'].map(display => ({display, project, sessionId: ID, timestamp: clock}))));
// Written a while ago: a session written in the last seconds reads as taking a turn.
const settle = file => utimesSync(file, new Date(clock / 1000 - 3600), new Date(clock / 1000 - 3600));
settle(transcript);

const realHome = process.env.HOME;
process.env.HOME = home;
const server = await startTestDaemon({start: {detectAgentClis: async () => ({directories: [bin], providers: [{id: 'claude', state: 'ready', path: path.join(bin, 'claude')}]})}});
test.after(async () => { await server.close(); process.env.HOME = realHome; rmSync(scratch, {recursive: true, force: true}); });
const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined, remoteAddress: undefined});
const ns = caller.nativeSessions, account = {accountId: 0};
const scanned = async (refresh = false) => {
  let result = await ns.scan({...account, refresh});
  while (result.state !== 'ready') { await new Promise(resolve => setTimeout(resolve, 50)); result = await ns.scan(account); }
  return result;
};
const messagesOf = sessionId => caller.sessions.messages({...account, sessionId});

test('Continue in Aux: scan, list, read, continue once, resume natively, catch up, hand back, drop a file, bring setup', async () => {
  const {tools, folders} = await scanned(true);
  assert.deepEqual(tools.map(({tool, sessions, folders: count}) => [tool, sessions, count]), [['claude', 1, 1]]);
  assert.deepEqual(folders.map(folder => [folder.key, folder.name, folder.counts, folder.total]), [[project, 'app', {claude: 1}, 1]]);

  const key = `claude:${ID}`;
  const inventory = await ns.inventory(account);
  assert.equal(inventory.state, 'ready');
  assert.deepEqual(inventory.sessions.map(row => [row.source, row.key, row.title, row.turns]),
    [['claude', key, 'Fix the build', 2]]);
  const {sessions} = await ns.list({...account, query: 'build'});
  assert.deepEqual(sessions.map(row => [row.key, row.title, row.firstPrompt, row.folderKey, row.branch, row.turns, row.state]),
    [[key, 'Fix the build', 'Fix the build', project, 'main', 2, 'none']]);
  assert.equal((await ns.list({...account, query: 'nothing like it'})).sessions.length, 0);
  assert.deepEqual((await ns.list({...account, query: ID})).sessions.map(row => row.key), [key], 'a session is found by its id');
  assert.deepEqual((await ns.list({...account, query: ID.slice(0, 8)})).sessions.map(row => row.key), [key], 'and by the start of it');
  assert.ok(sessions.every(row => Number.isInteger(row.lastActive) && Number.isInteger(row.created)), 'times are whole milliseconds');

  const read = await ns.read({...account, key});
  assert.deepEqual([read.total, read.cursor, read.messages.map(row => row.role)], [4, undefined, ['user', 'assistant', 'user', 'assistant']]);

  // Continued once: a second continue is the same chat.
  const first = await ns.continue({...account, keys: [key], mode: 'same'});
  const again = await ns.continue({...account, keys: [key], mode: 'same'});
  assert.deepEqual([first.failed, again.chats[0].chatId], [[], first.chats[0].chatId]);
  const chatId = first.chats[0].chatId, chat = await caller.sessions.get({...account, sessionId: chatId});
  assert.equal(chat.title, 'Fix the build');
  assert.deepEqual((await ns.inventory(account)).sessions.map(row => [row.source, row.key]),
    [['aux', chatId]], 'Settings represents a continued session only once');
  assert.equal(chat.cwd, project);
  assert.ok(chat.projectId, 'the chat lands in its folder\'s Project');
  assert.equal(new Date(chat.createdAt).getTime(), started, 'the chat keeps the session\'s own start');
  let messages = await messagesOf(chatId);
  assert.deepEqual(messages.map(row => row.role), ['session-origin', 'user', 'assistant', 'user', 'assistant']);
  assert.deepEqual([messages[0].tool, messages[0].sessionId, messages[0].mode], ['claude', ID, 'same']);
  assert.equal((await ns.list(account)).sessions[0].state, 'inAux');

  const resume = await ns.resumeCommand({...account, chatId});
  assert.deepEqual(resume, {tool: 'claude', nativeId: ID, cwd: project, command: `claude --resume ${ID}`});

  // The chat's next turn resumes the tool's own session and sends only what it hasn't seen.
  await caller.sessions.queue({...account, sessionId: chatId, prompt: 'Add a changelog entry'});
  await server.running.daemon.lifecycle.waitForIdle(0, chatId);
  const calls = readFileSync(cliLog, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const run = calls.find(each => each.args?.includes('--resume'));
  assert.equal(run.args[run.args.indexOf('--resume') + 1], ID);
  assert.equal(run.cwd, project);
  const prompt = calls.find(each => typeof each.prompt === 'string').prompt;
  assert.match(prompt, /Add a changelog entry/);
  assert.doesNotMatch(prompt, /Fix the build/);

  // Aux keeps that Claude Code running for the chat's next turn, and it names the session as held, as Claude Code does.
  // It is Aux's own, not the tool holding the session: the second turn goes on in the same session, never a fork.
  assert.ok(readdirSync(path.join(home, '.claude', 'sessions')).length, 'the kept Claude Code names the session it holds');
  writeFileSync(cliLog, '');
  await caller.sessions.queue({...account, sessionId: chatId, prompt: 'And a release note'});
  await server.running.daemon.lifecycle.waitForIdle(0, chatId);
  const second = readFileSync(cliLog, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.match(second.find(each => typeof each.prompt === 'string')?.prompt ?? '', /And a release note/);
  assert.deepEqual(second.filter(each => each.args?.includes('--fork-session')), [], 'the second turn forked the session');
  assert.equal((await ns.resumeCommand({...account, chatId})).nativeId, ID);

  // The person goes on in Claude Code itself; continuing again takes up the turns made since.
  clock = Date.now();
  appendFileSync(transcript, lines([user(ID, 'u3', 'a2', 'Tag the release'), reply(ID, 'a3', 'u3', 'm3', 'Tagged.')]));
  settle(transcript);
  await scanned(true);
  await ns.continue({...account, keys: [key]});
  messages = await messagesOf(chatId);
  assert.deepEqual(messages.slice(-2).map(row => [row.role, row.content[0].text]), [['user', 'Tag the release'], ['assistant', 'Tagged.']]);

  const handed = await ns.handBack({...account, chatId, open: 'none'});
  assert.deepEqual(handed, resume);

  // A dropped file: this session's continues it; one this Mac doesn't have comes in as a chat of its own.
  const dropped = await ns.importFile({...account, path: transcript});
  assert.equal(dropped.chats[0].chatId, chatId);
  const other = lines([user('elsewhere', 'x1', null, 'Port the parser'), reply('elsewhere', 'x2', 'x1', 'm9', 'Ported.')]);
  const file = await ns.importFile({...account, file: {name: 'elsewhere.jsonl', base64: Buffer.from(other).toString('base64')}});
  const copy = await messagesOf(file.chats[0].chatId);
  assert.deepEqual(copy.map(row => row.role), ['session-origin', 'user', 'assistant']);
  assert.deepEqual([copy[0].tool, copy[0].sessionId, copy[0].mode], ['claude', 'elsewhere', 'copy']);
  assert.equal((await ns.importFile({...account, file: {name: 'elsewhere.jsonl', base64: Buffer.from(other).toString('base64')}})).chats[0].chatId, file.chats[0].chatId);

  // Setup: the tool's MCP server, then marked as already in Aux.
  const setup = await ns.setup(account);
  assert.deepEqual(setup.mcpServers.map(item => [item.id, item.tool, item.already]), [['mcp:claude:docs', 'claude', false]]);
  assert.deepEqual(await ns.importSetup({...account, ids: ['mcp:claude:docs', 'mcp:claude:gone']}),
    {imported: ['mcp:claude:docs'], failed: [{id: 'mcp:claude:gone', reason: 'That item is no longer on this Mac.'}]});
  assert.equal((await ns.setup(account)).mcpServers[0].already, true);
});

test('Copy forks the tool\'s session on its first turn; Follow takes up the tool\'s new turns as it writes them', async () => {
  const key = `claude:${ID}`;
  const copy = (await ns.continue({...account, keys: [key], mode: 'copy'})).chats[0];
  const same = (await ns.list({...account, query: 'build'})).sessions[0];
  assert.notEqual(copy.chatId, same.chatId);
  assert.equal((await messagesOf(copy.chatId))[0].mode, 'copy');
  writeFileSync(cliLog, '');
  await caller.sessions.queue({...account, sessionId: copy.chatId, prompt: 'Try another way'});
  await server.running.daemon.lifecycle.waitForIdle(0, copy.chatId);
  const run = readFileSync(cliLog, 'utf8').trim().split('\n').map(line => JSON.parse(line)).find(each => each.args?.includes('--resume'));
  assert.deepEqual([run.args[run.args.indexOf('--resume') + 1], run.args.includes('--fork-session')], [ID, true]);

  const SECOND = 'session-2', second = path.join(path.dirname(transcript), `${SECOND}.jsonl`);
  clock = Date.now() - 3_600_000;
  writeFileSync(second, lines([user(SECOND, 'v1', null, 'Write the docs'), reply(SECOND, 'w1', 'v1', 'n1', 'Written.')]));
  settle(second);
  await scanned(true);
  const followed = (await ns.continue({...account, keys: [`claude:${SECOND}`], mode: 'follow'})).chats[0];
  const origin = await messagesOf(followed.chatId);
  assert.deepEqual([origin[0].follow, origin.length], [true, 3]);
  const scope = {...account, sessionId: followed.chatId}, before = await caller.sessions.get(scope);
  const runsBefore = await caller.sessions.listRuns(scope);
  const sessionsRoot = path.join(server.running.daemon.data.paths.accountRoot(0), 'sessions');
  const told = [], stopListening = server.running.daemon.bus.on('session:transcript-changed', ({data}) => data?.sessionId === followed.chatId && told.push(data));
  const stored = path.join(sessionsRoot, readdirSync(sessionsRoot).find(name => name.endsWith(`_${followed.chatId}`)), 'messages.jsonl'), written = readFileSync(stored);
  clock = Date.now();
  appendFileSync(second, lines([user(SECOND, 'v2', 'w1', 'Add examples'), reply(SECOND, 'w2', 'v2', 'n2', 'Added.')]));
  let rows = origin;
  for (const deadline = Date.now() + 20_000; rows.length < 5 && Date.now() < deadline;) {
    await new Promise(resolve => setTimeout(resolve, 100));
    rows = await messagesOf(followed.chatId);
  }
  assert.deepEqual(rows.slice(3).map(row => [row.role, row.content[0].text]), [['user', 'Add examples'], ['assistant', 'Added.']]);
  // The new turn is appended, not the transcript written again: what was there stays byte for byte, the revision moves once
  // (the turns were rebuilt), and the turns are those of the whole transcript.
  const after = await caller.sessions.get(scope), grown = readFileSync(stored);
  assert.ok(grown.subarray(0, written.length).equals(written));
  assert.equal(grown.subarray(written.length).toString('utf8').trim().split('\n').length, 2);
  assert.equal(after.transcriptRevision, before.transcriptRevision + 1);
  // An open page is told to read the chat again (its stream sends `resync`).
  stopListening();
  assert.equal(told.length, 1);
  assert.ok(new Date(after.updatedAt) > new Date(before.updatedAt));
  const runs = await caller.sessions.listRuns(scope);
  assert.equal(runs.length, runsBefore.length + 1);
  assert.equal(runs.at(-1).jsonlReadOffset, written.length);
});

test('a session that fails to continue is logged with its cause, and its reason still comes back', async () => {
  const logger = server.running.daemon.logger, warn = logger.warn, warned = [];
  logger.warn = (message, data) => { warned.push([message, data]); };
  try {
    const result = await ns.continue({...account, keys: ['claude:no-such-session'], mode: 'same'});
    assert.deepEqual([result.chats, result.failed.map(each => each.key)], [[], ['claude:no-such-session']]);
    const [message, data] = warned.find(([text]) => text.includes('could not continue')) ?? [];
    assert.ok(message, 'the failure was logged');
    assert.deepEqual([data.key, data.mode, data.error.message], ['claude:no-such-session', 'same', result.failed[0].reason]);
    assert.ok(data.error.stack, 'with its stack');
  } finally { logger.warn = warn; }
});

test('Settings filters continued chats, and a dropped session lands in its importing Space', async () => {
  const work = {profileId: 'shared', spaceId: 'work', firstSpaceId: 'personal', homeSpaceId: 'personal'};
  const call = async (space, method, fields = {}, write = false) => {
    const body = {...account, ...fields};
    const params = new URLSearchParams({chatSpace: JSON.stringify(space), ...write ? {} : {input: JSON.stringify(body)}});
    const reply = await server.authorized(write ? 'POST' : 'GET', '/trpc/nativeSessions.' + method + '?' + params, write ? {body} : {});
    assert.equal(reply.status, 200, reply.text.slice(0, 200));
    return reply.body.result.data;
  };
  const initial = await call(work, 'inventory');
  assert.equal(initial.sessions.some(row => row.source === 'aux' || row.key === 'claude:' + ID), false);
  assert.deepEqual((await call(work, 'list', {query: ID})).sessions, []);
  const data = lines([user('private', 's1', null, 'Scope the app'), reply('private', 's2', 's1', 'm3', 'Done.')]);
  const imported = await call(work, 'importFile', {file: {name: 'private.jsonl', base64: Buffer.from(data).toString('base64')}}, true);
  const {chatId} = imported.chats[0];
  assert.equal((await caller.sessions.get({...account, sessionId: chatId})).browserBinding.spaceId, 'work');
  assert.ok((await call(work, 'inventory')).sessions.some(row => row.chatId === chatId));
  assert.ok(!(await call({...work, spaceId: 'personal'}, 'inventory')).sessions.some(row => row.chatId === chatId));
});
