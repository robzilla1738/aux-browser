// Test login selection through the real driver with two simulated local accounts.
import {claudeFrames} from './fixtures/scenarios.mjs';
import assert from 'node:assert/strict';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {API, createAuxProviderCli} from '../../src/provider-cli/aux-daemon.mjs';
import {createClaudeLogins} from '../../src/provider-cli/claude-logins.mjs';
import {runTurn} from '../../src/provider-cli/index.mjs';
import {claudeParser} from '../../src/provider-cli/stream.mjs';

const fixture = fileURLToPath(new URL('./fixtures/fake-cli.mjs', import.meta.url));
const scratch = mkdtempSync(path.join(tmpdir(), 'aux-claude-logins-'));
test.after(() => rmSync(scratch, {recursive: true, force: true}));
const bin = path.join(scratch, 'bin'), runs = path.join(scratch, 'runs');
for (const directory of [bin, runs]) mkdirSync(directory);
writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${fixture}" claude "$@"\n`);
chmodSync(path.join(bin, 'claude'), 0o755);
class TestStream {
  events = [];
  #resolve;
  #result = new Promise(resolve => { this.#resolve = resolve; });
  push(event) { this.events.push(event); if (event.type === 'done') this.#resolve(event.message); if (event.type === 'error') this.#resolve(event.error); }
  end() {}
  result() { return this.#result; }
}
// Detection stands in for its probes: Claude Code ready at the fixture's path, as detection reads the fixture's answers
// (provider-cli.test.mjs runs the probes themselves). Started for real, the probes raced their 15 s against a loaded
// Mac's process starts and read "error", and the turn never reached a login.
const detect = async () => ({directories: [bin], providers: [{id: 'claude', state: 'ready', path: path.join(bin, 'claude'), version: '2.1.311',
  account: {method: 'claude.ai', email: 'p…@example.com', plan: 'max'}, models: [{id: 'default', name: 'Default', efforts: []}]}]});

test('Claude Code\'s stand-in reply for a usage limit or a lapsed sign-in is the turn\'s failure, never its text', () => {
  for (const [name, failure] of [['claude-usage-limit', {class: 'usage_limit', retryable: true, resetAt: '2030-01-01T00:00:00.000Z'}],
    ['claude-signed-out', {class: 'signed_out', retryable: false}]]) {
    const parser = claudeParser(), events = claudeFrames(name).flatMap(record => parser.push(record));
    assert.deepEqual(events.filter(event => event.type === 'text'), [], `${name}: no reply text`);
    assert.deepEqual(events.at(-1).failure, failure, name);
  }
});

test('logins live in folders Aux makes in its own place; nothing in the file can point one elsewhere', () => {
  const root = path.join(scratch, 'agent-cli-home', 'claude-logins'), file = path.join(scratch, 'logins-a.json');
  const logins = createClaudeLogins(file, {root});
  const second = logins.add();
  assert.match(second, /^login-[0-9a-f]{12}$/);
  assert.ok(existsSync(path.join(root, second)), 'a new login gets an empty folder of its own');
  assert.deepEqual(logins.list(), [{id: 'default'}, {id: second, folder: path.join(root, second)}]);
  assert.equal(logins.folderOf('default'), undefined, 'Aux sets nothing for the person\'s own login');
  // A hand-edited file names folders, not ids: none of it is used.
  writeFileSync(file, JSON.stringify({version: 2, logins: [second, '~/.CLAUDE', '../../Library/Application Support/Aux/Control/x', 'login-ABC'], last: null}));
  assert.deepEqual(logins.list().map(login => login.id), ['default', second]);
  writeFileSync(file, JSON.stringify({version: 1, logins: [{id: 'login-0123456789ab', folder: path.join(scratch, 'home', '.claude')}]}));
  assert.deepEqual(logins.list().map(login => login.id), ['default'], 'a list in the old shape, with folders the person typed, is dropped');
  const [a, b] = [logins.add(), logins.add()];
  assert.deepEqual([logins.pick(undefined), logins.next('default', new Set(['default'])), logins.next(b, new Set([a, b, 'default']))], ['default', a, undefined]);
  logins.used(b);
  assert.deepEqual([logins.pick(undefined), logins.pick('default'), logins.pick('login-000000000000')], [b, 'default', b]);
  logins.remove(b);
  assert.equal(logins.pick(b), 'default', 'a removed login\'s chats go on with the person\'s own');
  assert.ok(existsSync(path.join(root, b)), 'removing a login leaves its folder');
});

test('a usage limit, or a lapsed sign-in, before anything showed moves the turn to the next login and says so', async () => {
  const root = path.join(scratch, 'logins-b'), requests = [], emitted = [];
  let failing = 'claude-usage-limit';
  const cli = createAuxProviderCli({log: {warn() {}},
    detect,
    env: () => ({...process.env, FAKE_CLI_MODE: 'ready'}),
    // Use the failing scenario for the default account and a successful one for the alternate account.
    run: request => (requests.push(request), runTurn({...request, env: {...request.env, FAKE_CLI_SCENARIO: request.env.CLAUDE_CONFIG_DIR ? 'claude-command-output' : failing}}))});
  cli.start({runRoot: runs, claudeLoginsFile: path.join(scratch, 'logins-b.json'), claudeLoginsRoot: root});
  const {logins} = await cli.addClaudeLogin();
  assert.deepEqual(logins.map(login => [login.id === 'default', login.inUse]), [[true, true], [false, false]]);
  let clock = 1;
  const user = text => ({role: 'user', content: text, timestamp: clock++});
  const turn = (sessionId, messages) => cli.stream({id: 'default', api: API, provider: 'claude-code'}, {messages},
    {sessionId, auxProviderCli: {tools: () => [], emit: event => emitted.push(event)}}, () => new TestStream()).result();

  for (const [name, said] of [['claude-usage-limit', /^Claude Code reached the plan’s usage limit on .+, so this chat goes on with .+\.$/],
    ['claude-signed-out', /^Claude Code isn’t signed in on .+, so this chat goes on with .+\.$/]]) {
    failing = name;
    requests.length = 0;
    emitted.length = 0;
    const reply = await turn(`chat-${name}`, [user('hello')]);
    assert.equal(reply.stopReason, 'stop', name);
    assert.equal(reply.content.map(part => part.text ?? '').join(''), 'Found four rows.');
    assert.deepEqual(requests.map(request => request.env.CLAUDE_CONFIG_DIR), [undefined, path.join(root, logins[1].id)], name);
    const notice = emitted.find(event => event.type === 'tool_execution_start' && event.toolName === 'notification');
    assert.equal(notice?.args?.title, 'Aux moved this chat to another login');
    assert.match(notice.args.message, said);
    assert.equal((await cli.claudeLogins()).logins[1].inUse, true, 'new chats start where the turn ran well');
    createClaudeLogins(path.join(scratch, 'logins-b.json'), {root}).used('default');
  }
  await cli.stop();
});

test('a chat kept before logins were recorded stays on the person\'s own login', async () => {
  const sessionsFile = path.join(scratch, 'sessions-c.json'), root = path.join(scratch, 'logins-c'), requests = [];
  const options = {log: {warn() {}}, env: () => ({...process.env, FAKE_CLI_MODE: 'ready'}),
    detect,
    run: async function* (request) { requests.push(request); yield {type: 'session', id: 'kept'}; yield {type: 'text', delta: 'ok'}; yield {type: 'done', reason: 'end'}; }};
  const first = createAuxProviderCli(options);
  first.start({runRoot: runs, sessionsFile, claudeLoginsFile: path.join(scratch, 'logins-c.json'), claudeLoginsRoot: root});
  const turn = (cli, messages) => cli.stream({id: 'default', api: API, provider: 'claude-code'}, {messages}, {sessionId: 'old-chat', auxProviderCli: {tools: () => [], emit() {}}}, () => new TestStream()).result();
  const hello = {role: 'user', content: 'hello', timestamp: 1};
  const reply = await turn(first, [hello]);
  await first.stop();
  // The saved row as a build before logins wrote it, and another login new chats now start on.
  const rows = JSON.parse(readFileSync(sessionsFile, 'utf8'));
  for (const row of Object.values(rows)) delete row.login;
  writeFileSync(sessionsFile, JSON.stringify(rows));
  const again = createAuxProviderCli(options);
  again.start({runRoot: runs, sessionsFile, claudeLoginsFile: path.join(scratch, 'logins-c.json'), claudeLoginsRoot: root});
  const {logins} = await again.addClaudeLogin();
  createClaudeLogins(path.join(scratch, 'logins-c.json'), {root}).used(logins[1].id);
  await turn(again, [hello, {...reply, timestamp: 2}, {role: 'user', content: 'again', timestamp: 3}]);
  assert.equal(requests.at(-1).env.CLAUDE_CONFIG_DIR, undefined, 'it is not moved to the login new chats use');
  await again.stop();
});
