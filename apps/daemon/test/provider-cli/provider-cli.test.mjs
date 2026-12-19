import {museFrames} from './fixtures/scenarios.mjs';
import assert from 'node:assert/strict';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {PROVIDERS, providerById, parseAuthStatus, settingsRow, installOf, detectAll, childEnvironment, runTurn,
  prepareRunDirectory, removeRunDirectory, liveChildren, terminateAll, PARSERS, userLoginPath} from '../../src/provider-cli/index.mjs';
import {admitChildren, capture, killGrace, launch, lines, UNCONFINED, WATCHDOG} from '../../src/provider-cli/process.mjs';
import {cliToolNames} from '../../src/prompts/cli.ts';
import {ARGV_TEXT_LIMIT} from '../../src/provider-cli/drivers.mjs';
import {codexModels, codexRequest} from '../../src/provider-cli/codex.mjs';
import {dropWarm, noticeWords as words, unconfined} from '../../src/provider-cli/rpc.mjs';
import {acpNativeSessions} from '../../src/provider-cli/acp.mjs';
import acpReader from '../../src/native-sessions/readers/acp.mjs';
import {acpRunFolder} from '../../src/provider-cli/stream.mjs';
import {rowsOf} from '../../src/native-sessions/rows.mjs';
import {adoptRunFolderWork, chatFolder, claudeTrusted, gitRoots, personTrusts, projectFolders, projectInstructions} from '../../src/provider-cli/workspace.mjs';
import {PassThrough} from 'node:stream';

const fixture = fileURLToPath(new URL('./fixtures/fake-cli.mjs', import.meta.url));
const scratch = mkdtempSync(path.join(tmpdir(), 'aux-provider-cli-'));
test.after(() => rmSync(scratch, {recursive: true, force: true}));
// Whatever a test leaves running goes with it, so one failure can't fail the tests after it.
test.afterEach(async () => { admitChildren(true); await terminateAll(500); });
const bin = path.join(scratch, 'bin'), empty = path.join(scratch, 'empty');
for (const directory of [bin, empty]) prepareRunDirectory(scratch, path.basename(directory));
for (const name of ['codex', 'claude', 'cursor-agent', 'grok', 'opencode', 'gemini', 'kiro-cli', 'agy', 'pi', 'droid']) {
  const shim = path.join(bin, name);
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" ${name} "$@"\n`);
  chmodSync(shim, 0o755);
}
// A foreign `agent` on PATH must not be mistaken for Cursor.
writeFileSync(path.join(empty, 'agent'), '#!/bin/sh\necho "some other agent 1.0"\n');
chmodSync(path.join(empty, 'agent'), 0o755);

let counter = 0;
function context(mode, extra = {}) {
  const id = `t${++counter}`;
  const logFile = path.join(scratch, `${id}.log`);
  const env = childEnvironment({...process.env, FAKE_CLI_MODE: mode, FAKE_CLI_LOG: logFile, FAKE_CLI_PIDFILE: path.join(scratch, `${id}.pid`), AUX_SECRET_SAMPLE: 'x'}, [bin, '/usr/bin', '/bin']);
  return {id, env, logFile, pidFile: path.join(scratch, `${id}.pid`), cwd: prepareRunDirectory(scratch, `run-${id}`), ...extra};
}
function readLog(file) {
  const contents = existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
  return contents ? contents.split('\n').map(line => JSON.parse(line)) : [];
}
async function collect(provider, mode, options = () => ({})) {
  const ctx = context(mode);
  const file = path.join(bin, providerById(provider).commands[0]);
  const events = [];
  for await (const event of runTurn({provider, file, prompt: 'open example.com', cwd: ctx.cwd, env: ctx.env,
    mcp: {url: 'http://127.0.0.1:21520/mcp/v1/profile-1', token: 'turn-token-123'}, idleTimeoutMs: 30000, ...options(ctx)})) events.push(event);
  return {events, ctx, log: readLog(ctx.logFile)};
}
const run = (provider, mode, options = () => ({})) => collect(provider, mode, options);
const texts = events => events.filter(event => event.type === 'text').map(event => event.delta).join('');
const terminal = events => events.at(-1);

test('a tool-less quick call drops each CLI\'s tools by its own switch, and Aux\'s server with them', async () => {
  const quick = (provider, mode = 'ready') => run(provider, mode, () => ({noTools: true, mcp: undefined}));
  const argsOf = ({log}) => log.find(entry => entry.args)?.args ?? [];
  const after = (args, flag) => args[args.indexOf(flag) + 1];
  const claude = argsOf(await quick('claude'));
  assert.deepEqual([after(claude, '--tools'), claude.includes('--strict-mcp-config'), claude.includes('--mcp-config')], ['', true, false]);
  // Grok goes headless, where its tools can be cut; its ACP mode takes no tool list.
  const grok = argsOf(await quick('grok'));
  assert.deepEqual([after(grok, '--tools'), after(grok, '--disallowed-tools'), after(grok, '--permission-mode'), grok.includes('--disable-web-search'), grok.includes('--no-subagents'), grok.includes('agent')],
    ['todo_write', 'search_tool,use_tool', 'default', true, true, false]);
  const pi = argsOf(await quick('pi'));
  assert.ok(pi.includes('--no-tools') && pi.includes('--no-mcp'), pi.join(' '));
  assert.deepEqual(argsOf(await quick('droid', 'acp-v2')).slice(0, 5), ['exec', '--output-format', 'acp', '--only-tools', 'TodoWrite']);
  const opencode = await quick('opencode', 'acp-v2');
  assert.deepEqual(JSON.parse(opencode.log[0].opencodeEnv.content).permissions, [{action: '*', resource: '*', effect: 'deny'}]);
  // A chat turn keeps them all.
  const chat = argsOf(await run('claude', 'ready'));
  assert.ok(!chat.includes('--tools') && !chat.includes('--strict-mcp-config'));
  assert.equal(argsOf(await run('droid', 'acp-v2')).includes('--only-tools'), false);
});

test('Codex emits an async question and completes independent work with nobody answering', async () => {
  const asked = [];
  const completed = await run('codex', 'async-question', () => ({
    ask: () => { throw Error('An async question must not enter the blocking RPC.'); },
    question: card => asked.push(card),
  }));
  // A question is shown whatever its words: the person decides what to type.
  assert.deepEqual(asked, [{threadId: 'thr_1', itemId: 'question-1', questions: [{title: 'Which layout?', options: ['Grid', 'List']}, {title: 'What is your access token?', options: []}]}]);
  assert.equal(texts(completed.events), 'Independent work finished.');
  assert.equal(terminal(completed.events).type, 'done');
});

test('Codex injects history before the new prompt and only falls back for an unsupported method', async () => {
  const {handoff} = await import('../../src/provider-cli/handoff.mjs');
  const {prompt, nativeHandoff} = handoff([{role: 'user', content: 'Old request'},
    {role: 'assistant', content: [{type: 'text', text: 'Previous reply'}]}, {role: 'user', content: 'Current request'}], {codex: true});
  const supported = await run('codex', 'inject-history', () => ({prompt, nativeHandoff}));
  const inject = supported.log.find(entry => entry.rpc === 'thread/inject_items');
  const start = supported.log.find(entry => entry.rpc === 'turn/start');
  assert.ok(supported.log.indexOf(inject) < supported.log.indexOf(start));
  assert.deepEqual(inject.params.items.slice(1), [
    {type: 'message', role: 'user', content: [{type: 'input_text', text: '[1] User: Old request'}]},
    {type: 'message', role: 'assistant', content: [{type: 'output_text', text: '[2] Assistant: Previous reply'}]},
  ]);
  assert.equal(start.params.input[0].text, 'Current request');
  assert.equal(terminal(supported.events).type, 'done');

  const old = await run('codex', 'ready', () => ({prompt, nativeHandoff}));
  assert.equal(old.log.find(entry => entry.rpc === 'turn/start').params.input[0].text, prompt);
  const failed = await run('codex', 'inject-error', () => ({prompt, nativeHandoff}));
  assert.equal(failed.log.some(entry => entry.rpc === 'turn/start'), false);
  assert.match(terminal(failed.events).message, /History injection failed/);
});
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
// The fixture creates the pid file before it writes the pid; 0 until then.
const pidIn = file => existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0;
const waitFor = async predicate => { while (!predicate()) await new Promise(r => setTimeout(r, 20)); return true; };

test('native ACP sessions list without opening one, then replay v1 and v2 history on explicit import', async () => {
  for (const mode of ['native-import', 'native-import-v2']) {
    const ctx = context(mode), file = path.join(bin, 'gemini'), args = ['--experimental-acp'];
    const first = await acpNativeSessions(file, args, {env: ctx.env, cwd: ctx.cwd});
    const second = await acpNativeSessions(file, args, {env: ctx.env, cwd: ctx.cwd, cursor: first.nextCursor});
    assert.deepEqual([first.supported, first.canReplay, first.sessions[0].title, second.sessions[0].sessionId, second.nextCursor],
      [true, true, 'First task', 'native-2', null]);
    assert.equal(readLog(ctx.logFile).some(row => row.rpc === 'session/new'), false);
    const {turns} = await acpReader.read('gemini', {nativeId: 'native-1', cwd: ctx.cwd}, {file, args, env: ctx.env});
    assert.deepEqual(rowsOf(turns).map(row => [row.role, row.content.map(block => block.text).join('')]), [['user', 'Hello'], ['assistant', 'Hello back']]);
    assert.equal(readLog(ctx.logFile).some(row => row.rpc === 'session/prompt'), false);
  }
});

test('status parsing recognizes each supported CLI format', () => {
  assert.equal(parseAuthStatus('codex', {exitCode: 0, stdout: '', stderr: 'Logged in using ChatGPT\n'}).state, 'ready');
  assert.equal(parseAuthStatus('codex', {exitCode: 1, stdout: '', stderr: 'Not logged in\n'}).state, 'signed-out');
  const claude = parseAuthStatus('claude', {exitCode: 0, stdout: JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'alex@example.com', subscriptionType: 'enterprise'})});
  assert.deepEqual(claude, {state: 'ready', account: {method: 'claude.ai', email: 'a…@example.com', plan: 'enterprise'}});
  assert.equal(parseAuthStatus('cursor', {exitCode: 0, stdout: JSON.stringify({isAuthenticated: false})}).state, 'signed-out');
  const grok = parseAuthStatus('grok', {exitCode: 0, stdout: 'You are logged in with grok.com.\n\nDefault model: grok-4.7\n\nAvailable models:\n  * grok-4.7 (default)\n  - grok-4.7-build-fast\n'});
  assert.deepEqual([grok.state, grok.account.method, grok.models, grok.defaultModel], ['ready', 'grok.com', ['grok-4.7', 'grok-4.7-build-fast'], 'grok-4.7']);
  assert.deepEqual(parseAuthStatus('opencode', {exitCode: 1, stdout: '', stderr: 'Location plugins did not finish activating'}), {state: 'error', detail: 'OpenCode is still starting. Try again.', retry: true});
  assert.equal(parseAuthStatus('opencode', {exitCode: 0, stdout: '\n'}).state, 'signed-out');
  assert.equal(parseAuthStatus('claude', {exitCode: 0, stdout: 'not json'}).state, 'error');
  assert.equal(parseAuthStatus('codex', {timedOut: true}).state, 'error');
});

test('settings rows: not installed, signed out, ready, hidden Copilot', () => {
  const codex = providerById('codex');
  const missing = settingsRow(codex, {state: 'not-installed'});
  assert.deepEqual(missing.actions.map(action => action.kind), ['link', 'copy']);
  assert.equal(missing.actions[1].command, 'brew install --cask codex');
  const out = settingsRow(codex, {state: 'signed-out', version: '0.164.0'});
  assert.deepEqual(out.actions.map(action => action.command).filter(Boolean), ['codex login', 'codex login']);
  const ready = settingsRow(providerById('claude'), {state: 'ready', account: {email: 'a…@example.com'}});
  assert.deepEqual(ready.models, ['default'], 'only the CLI default is known before discovery');
  assert.match(ready.actions[0].text, /claude auth logout/);
  assert.equal(settingsRow(providerById('copilot'), {state: 'not-installed'}).hidden, true);
  assert.match(settingsRow(providerById('copilot'), {state: 'ready'}).message, /run copilot login/, 'no status command: the row names the login');
  for (const entry of PROVIDERS.filter(({id}) => id !== 'local')) assert.ok(entry.driver && entry.login && entry.install.url.startsWith('https://'), entry.id);
  assert.equal(out.login, 'codex login', 'setup signs in with the row\'s own command');
});

test('the install a Mac can run: its package manager\'s where it has one, the vendor\'s script else, or what it needs first', () => {
  const without = (...tools) => tool => !tools.includes(tool);
  assert.deepEqual(installOf(providerById('claude')), {command: 'brew install --cask claude-code', url: 'https://docs.claude.com/en/docs/claude-code/setup'});
  assert.equal(installOf(providerById('claude'), without('brew')).command, 'curl -fsSL https://claude.ai/install.sh | bash');
  assert.equal(installOf(providerById('gemini'), without('npm')).command, 'brew install gemini-cli');
  const cursor = installOf(providerById('cursor'), without('brew'));
  assert.equal(cursor.command, 'brew install --cask cursor-cli');
  assert.equal(cursor.needs.name, 'Homebrew');
  assert.match(cursor.needs.command, /Homebrew\/install\/HEAD\/install\.sh/);
  const gemini = installOf(providerById('gemini'), without('npm', 'brew'));
  assert.deepEqual([gemini.command, gemini.needs.name, gemini.needs.command], ['npm install -g @google/gemini-cli', 'Node.js', undefined]);
  assert.deepEqual(installOf(providerById('muse')), {command: null, url: 'https://muse.meta.com'});
  const row = settingsRow(providerById('copilot'), {state: 'not-installed'}, without('npm'));
  assert.equal(row.install.command, 'curl -fsSL https://gh.io/copilot-install | bash');
  assert.deepEqual(row.actions.map(action => action.command).filter(Boolean), [row.install.command]);
  assert.deepEqual(settingsRow(providerById('fx'), {state: 'not-installed'}).actions.map(action => action.kind), ['link'], 'no command, no copy');
});

test('detection: ready, signed out, missing, crash, slow, warming, foreign binary', async () => {
  const detect = async (mode, searchDirectories = [bin], extra = {}) => {
    const ctx = context(mode);
    const result = await detectAll({env: ctx.env, searchDirectories, statusTimeoutMs: 15000, versionTimeoutMs: 15000, ...extra});
    return Object.fromEntries(result.providers.map(entry => [entry.id, entry]));
  };
  const ready = await detect('ready');
  assert.deepEqual(['codex', 'claude', 'cursor', 'grok', 'opencode'].map(id => ready[id].state), ['ready', 'ready', 'ready', 'ready', 'ready']);
  assert.equal(ready.codex.version, '0.164.0');
  assert.equal(ready.cursor.path, path.join(bin, 'cursor-agent'));
  assert.equal(ready.claude.account.email, 'p…@example.com');
  assert.deepEqual(ready.codex.models, [{id: 'gpt-5.5', name: 'GPT-5.5', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'], vision: true},
    {id: 'gpt-5.4-mini', name: 'GPT-5.4 mini', efforts: ['low'], vision: false}], 'every model/list page, hidden models left out');
  assert.equal(ready.gemini.state, 'ready');
  assert.equal(ready.copilot.state, 'not-installed');
  const again = await detect('ready', [bin], {previous: Object.values(ready), providers: [providerById('codex')]});
  assert.equal(again.codex.models, ready.codex.models, 'a re-check with the same version reuses the model list');
  const signedOut = await detect('signed-out');
  assert.deepEqual(['codex', 'claude', 'cursor', 'grok', 'opencode'].map(id => signedOut[id].state), Array(5).fill('signed-out'));
  const missing = await detect('ready', [empty]);
  assert.ok(Object.values(missing).every(entry => entry.state === 'not-installed'));
  assert.match(missing.cursor.detail, /is not Cursor CLI/);
  const crash = await detect('crash');
  assert.ok(['codex', 'claude', 'cursor', 'grok', 'opencode'].every(id => crash[id].state === 'error'));
  // A slow CLI's status never comes (the stand-in sleeps a minute), so the check ends at its timeout, however short.
  const started = Date.now();
  const slow = await detect('slow', [bin], {statusTimeoutMs: 300});
  assert.ok(Date.now() - started < 30000);
  assert.ok(['codex', 'claude', 'cursor', 'grok', 'opencode'].every(id => slow[id].state === 'error' && /timed out/.test(slow[id].detail)));
  // The same binaries, ready a check ago: a check that runs out of time leaves them ready, and a requested
  // refresh says the list could not be read.
  const held = await detect('slow', [bin], {statusTimeoutMs: 300, previous: Object.values(ready)});
  assert.ok(['codex', 'claude', 'cursor', 'grok', 'opencode'].every(id => held[id].state === 'ready' && held[id].version === ready[id].version && !held[id].modelCatalogUnavailable));
  const asked = await detect('slow', [bin], {statusTimeoutMs: 300, previous: Object.values(ready), freshModels: true});
  assert.deepEqual(['codex', 'claude', 'cursor', 'grok', 'opencode'].map(id => [asked[id].state, asked[id].modelCatalogUnavailable]), Array(5).fill(['ready', true]), 'Grok\'s list is read from its ACP session, so it is one that could not be read');
  const warming = await detect('warming');
  assert.equal(warming.opencode.state, 'ready');
  assert.equal(liveChildren().length, 0);
});

test('a re-check from the same binary keeps the version and runs only the status command', async () => {
  const options = {searchDirectories: [bin], providers: [providerById('claude')], statusTimeoutMs: 15000, versionTimeoutMs: 15000};
  const first = context('ready');
  const one = await detectAll({env: first.env, ...options});
  assert.ok(readLog(first.logFile).some(record => record.args.includes('--version')));
  const second = context('ready');
  const two = await detectAll({env: second.env, previous: one.providers, ...options});
  assert.deepEqual([two.providers[0].state, two.providers[0].version], ['ready', one.providers[0].version]);
  const calls = readLog(second.logFile);
  assert.ok(calls.length > 0 && calls.every(record => !record.args.includes('--version')), 'only the status command runs');
  const changed = one.providers.map(found => ({...found, binary: {...found.binary, mtimeMs: found.binary.mtimeMs - 1000}}));
  const third = context('ready');
  await detectAll({env: third.env, previous: changed, ...options});
  assert.ok(readLog(third.logFile).some(record => record.args.includes('--version')), 'a changed binary answers --version again');
});

test('passive ACP detection never opens a session or authenticates', async () => {
  const entry = providerById('antigravity'), passive = context('ready');
  const options = {searchDirectories: [bin], providers: [entry], statusTimeoutMs: 15000, versionTimeoutMs: 15000};
  const first = await detectAll({env: passive.env, ...options});
  assert.equal(first.providers[0].state, 'ready');
  assert.ok(readLog(passive.logFile).every(record => record.args?.includes('--version')), 'passive discovery only reads the binary version');

  const explicit = context('ready');
  await detectAll({env: explicit.env, previous: first.providers, freshModels: true, ...options});
  const calls = readLog(explicit.logFile);
  assert.ok(calls.some(record => record.rpc === 'session/new'), 'Check again can discover models in a session');
  assert.ok(calls.some(record => record.rpc === 'authenticate'), 'authentication belongs to the explicit check');
});

test('the session a model read opens is closed, then deleted with the agent\'s own command where ACP cannot delete it; one it keeps is logged and the read stands', async () => {
  const entry = providerById('antigravity'), options = {searchDirectories: [bin], providers: [entry], statusTimeoutMs: 15000, versionTimeoutMs: 15000, freshModels: true};
  const read = context('ready');
  const [found] = (await detectAll({env: read.env, ...options})).providers;
  assert.equal(found.modelCatalogUnavailable, undefined);
  const calls = readLog(read.logFile), opened = calls.find(record => record.rpc === 'session/new');
  assert.deepEqual(calls.filter(record => record.rpc === 'session/close').map(record => record.params.sessionId), ['acp-1']);
  // In the probe's own folder, the one the session was opened in, so the right agent home and history are asked.
  assert.deepEqual(calls.filter(record => record.forgot).map(record => [record.forgot, record.cwd.replace(/^\/private/, '')]), [[['clean', '--yes', 'acp-1'], opened.params.cwd.replace(/^\/private/, '')]]);
  const warned = [], failing = context('forget-fails');
  const [kept] = (await detectAll({env: failing.env, previous: [found], log: {warn: (...line) => warned.push(line)}, ...options})).providers;
  assert.deepEqual([kept.state, kept.modelCatalogUnavailable, kept.models], [found.state, found.modelCatalogUnavailable, found.models], 'the row is what the read said');
  const folder = readLog(failing.logFile).find(record => record.rpc === 'session/new').params.cwd;
  assert.deepEqual(warned.map(([text, {sessionId, folder: where, exitCode}]) => [text, sessionId, where, exitCode]),
    [['[provider-cli] Antigravity CLI kept the session Aux read its models in', 'acp-1', folder, 1]]);
});

test('a model list that could not be read keeps the last one and says so; one read in time clears it', async () => {
  const entry = providerById('antigravity');
  const options = {searchDirectories: [bin], providers: [entry], statusTimeoutMs: 15000, versionTimeoutMs: 15000, freshModels: true};
  const [found] = (await detectAll({env: context('ready').env, ...options})).providers;
  assert.deepEqual([found.state, found.models, found.modelCatalogUnavailable], ['ready', undefined, undefined], 'an agent that offers no choice is not a failed read');
  const listed = {...found, models: [{id: 'one', name: 'One'}], modelsAt: 1};
  // The agent answers initialize after 1.5 s: too late for this read, in time for the next.
  const [late] = (await detectAll({env: context('slow-init').env, previous: [listed], modelsTimeoutMs: 300, ...options})).providers;
  assert.deepEqual([late.state, late.modelCatalogUnavailable, late.models], ['ready', true, listed.models]);
  const [again] = (await detectAll({env: context('slow-init').env, previous: [late], ...options})).providers;
  assert.deepEqual([again.modelCatalogUnavailable, again.models], [undefined, listed.models]);
  assert.equal(liveChildren().length, 0);
});

test('the provider launcher uses the native host contract for both launch modes', () => {
  const header = readFileSync(new URL('../../native/include/AuxProviderCliPolicy.h', import.meta.url), 'utf8');
  const strings = name => [...header.slice(header.indexOf(`${name}[]`), header.indexOf('";\n', header.indexOf(`${name}[]`)) + 1).matchAll(/"(?:[^"\\]|\\.)*"/g)].map(([text]) => JSON.parse(text)).join('');
  assert.equal(strings('kAuxProviderWatchdog'), WATCHDOG);
  assert.deepEqual([strings('kAuxProviderName'), strings('kAuxProviderUnconfinedName')], ['aux-cli', UNCONFINED]);
  // A Full access chat's CLI turn starts unconfined (no launcher profile, so its own sandbox can); any other stays inside it.
  const named = options => { const child = launch('/usr/bin/true', [], options); child.stdout.resume(); child.stderr.resume(); return child.spawnargs[3]; };
  assert.deepEqual([named({unconfined: unconfined({access: 'full-access', plan: true})}), named({unconfined: unconfined({access: 'guard'})}), named({})], [UNCONFINED, 'aux-cli', 'aux-cli']);
});

test('login PATH comes from the first shell that answers', async () => {
  const silent = path.join(scratch, 'silent-shell'), real = path.join(scratch, 'real-shell');
  writeFileSync(silent, '#!/bin/sh\nexit 0\n');
  writeFileSync(real, '#!/bin/sh\necho "rc noise"\necho __AUX_PATH_START__\necho /x/bin:/opt/homebrew/bin\necho __AUX_PATH_END__\n');
  chmodSync(silent, 0o755); chmodSync(real, 0o755);
  assert.equal(await userLoginPath({shells: [silent, real], env: {PATH: '/usr/bin:/bin'}}), '/x/bin:/opt/homebrew/bin');
  assert.equal(await userLoginPath({shells: [silent, 'relative-shell'], env: {PATH: '/usr/bin:/bin'}}), null);
  // A relative entry (`.`, an empty one, node_modules/.bin) goes; the rest of the login PATH stays.
  const mixed = path.join(scratch, 'mixed-shell');
  writeFileSync(mixed, '#!/bin/sh\necho __AUX_PATH_START__\necho /x/.nvm/versions/node/v24/bin:.:node_modules/.bin::/opt/homebrew/bin\necho __AUX_PATH_END__\n');
  chmodSync(mixed, 0o755);
  assert.equal(await userLoginPath({shells: [mixed], env: {PATH: '/usr/bin:/bin'}}), '/x/.nvm/versions/node/v24/bin:/opt/homebrew/bin');
  writeFileSync(mixed, '#!/bin/sh\necho __AUX_PATH_START__\necho .:bin\necho __AUX_PATH_END__\n');
  assert.equal(await userLoginPath({shells: [mixed], env: {PATH: '/usr/bin:/bin'}}), null, 'nothing absolute is no PATH');
});

test('child environment drops Aux secrets and nested-agent markers', () => {
  const env = childEnvironment({HOME: '/h', AUX_SESSION: 's', CLAUDECODE: '1', CODEX_SANDBOX_NETWORK_DISABLED: '1', LANG: 'C'}, ['/a', '/b'], {AUX_MCP_TOKEN: 't'});
  assert.deepEqual(env, {HOME: '/h', USER: env.USER, LOGNAME: env.LOGNAME, SHELL: env.SHELL, LANG: 'C', PATH: '/a:/b', TERM: 'dumb', NO_COLOR: '1', AUX_MCP_TOKEN: 't'});
});

test('ready turns stream text, tools and one terminal event for every driver', async () => {
  const claude = await run('claude', 'ready');
  assert.equal(texts(claude.events), 'Hello world');
  assert.deepEqual(claude.events.filter(e => e.type === 'tool').map(e => [e.phase, e.id]), [['start', 't1'], ['end', 't1']]);
  assert.deepEqual(terminal(claude.events).type, 'done');
  const args = claude.log[0].args;
  for (const flag of ['-p', '--input-format', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--no-session-persistence']) assert.ok(args.includes(flag), flag);
  assert.ok(!args.includes('--strict-mcp-config'), 'the person\'s own MCP servers load beside Aux\'s');
  assert.equal(args[args.indexOf('--allowedTools') + 1], 'mcp__aux');
  assert.equal(args[args.indexOf('--permission-prompt-tool') + 1], 'mcp__aux__permission', 'Claude Code asks Aux before its own tools');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'manual');
  assert.ok(!args.includes('--tools'));
  assert.equal(claude.log.find(entry => entry.prompt).prompt, 'open example.com', 'prompt arrives on stdin, not argv');
  assert.ok(!args.includes('open example.com'));
  const {config, inline} = claude.log.find(entry => entry.config);
  assert.ok(config.includes('${AUX_MCP_TOKEN}') && !config.includes('turn-token-123'), 'token stays in the environment');
  assert.equal(JSON.parse(config).mcpServers.aux.timeout, 86400000, 'an open approval card does not time the tool call out');
  assert.equal(inline, true, 'the MCP config is passed as text: nothing is written for it');
  assert.equal(args[args.indexOf('--setting-sources') + 1], 'user', "a folder the person never trusted keeps its own Claude settings off");
  assert.equal(claude.log[0].hasToken, true);
  assert.deepEqual(claude.log[0].auxLeak, []);

  const cursor = await run('cursor', 'ready');
  assert.equal(texts(cursor.events), 'Hello');
  assert.equal(cursor.events.find(e => e.type === 'tool' && e.phase === 'end').output.content, 'opened');
  assert.ok(!existsSync(path.join(cursor.ctx.cwd, '.cursor/mcp.json')));
  assert.ok(cursor.log[0].args.includes('--approve-mcps'));
  assert.equal(cursor.log[0].args[cursor.log[0].args.indexOf('--mode') + 1], 'ask', 'a chat whose access isn\'t known runs Cursor read-only');
  assert.ok(!cursor.log[0].args.includes('open example.com') && !existsSync(path.join(cursor.ctx.cwd, '.cursor/cli.json')), 'the request is on stdin, and the turn\'s rules go with it');

  const grok = await run('grok', 'ready');
  assert.equal(texts(grok.events), 'Grok here');
  assert.equal(grok.log.filter(entry => entry.args).length, 1, 'one process, the turn: no command sets its tools up');
  assert.ok(!grok.log.some(entry => entry.args?.join(' ').includes('turn-token-123')), 'the token is on no command line');
  assert.equal(grok.log.find(entry => entry.prompt).prompt, 'open example.com');
  assert.equal(terminal(grok.events).type, 'done');
  assert.ok(!existsSync(path.join(grok.ctx.cwd, '.grok-home/config.toml')), 'the bearer token goes with the turn');

  // OpenCode codes over ACP: its edits and commands ask Aux, and its text streams.
  const opencode = await run('opencode', 'ready', ctx => ({folders: ['/repo', ctx.cwd]}));
  assert.equal(texts(opencode.events), 'Open chose "decline"', 'a form question with no one to ask is declined');
  assert.deepEqual(opencode.log[0].args, ['acp']);
  assert.deepEqual(opencode.log.filter(entry => entry.rpc).slice(0, 3).map(entry => entry.rpc), ['initialize', 'session/new', 'session/prompt']);
  assert.deepEqual(opencode.log.find(entry => entry.rpc === 'session/new').params.additionalDirectories, ['/repo'], 'the chat folders, not its own');
  assert.equal(opencode.log[0].opencodeEnv.disableProject, '1');
  assert.deepEqual(JSON.parse(opencode.log[0].opencodeEnv.content).permissions.filter(rule => rule.effect === 'ask').map(rule => rule.action), ['edit', 'shell', 'external_directory']);

  const codex = await run('codex', 'ready', () => ({model: 'gpt-5.5', auxTools: () => ['open_tab'],
    systemPrompt: cliToolNames(['open_tab']) + '\nKeep mcp__aux__ as written.'}));
  assert.equal(texts(codex.events), 'Codex');
  assert.deepEqual(codex.events.filter(event => event.type === 'session' || event.type === 'prompted').map(event => event.type).sort(), ['prompted', 'session'], 'its thread, and the mark that the request went out');
  assert.deepEqual(terminal(codex.events), {type: 'done', reason: 'end'});
  const rpc = codex.log.filter(entry => entry.rpc);
  assert.deepEqual(rpc.slice(0, 4).map(entry => entry.rpc), ['initialize', 'initialized', 'thread/start', 'turn/start']);
  assert.deepEqual([rpc[2].params.approvalPolicy, rpc[2].params.sandbox, rpc[2].params.ephemeral], ['untrusted', 'danger-full-access', true]);
  assert.deepEqual(rpc.find(entry => entry.result?.decision).result, {decision: 'decline'}, 'with no one to ask, approval requests are declined');
  const server = codex.log[0].args.find(arg => arg.startsWith('mcp_servers.') && arg.includes('.url=')).split('.')[1];
  assert.match(server, /^aux[0-9a-f]{12}$/);
  const instructions = cliToolNames(['open_tab']).replaceAll('aux', server) + '\nKeep mcp__aux__ as written.';
  assert.equal(rpc[2].params.developerInstructions, instructions);
  assert.equal(rpc[3].params.collaborationMode.settings.developer_instructions, instructions);
  assert.ok(!codex.log[0].args.some(arg => arg.startsWith('mcp_servers.aux.')), 'a stdio server named aux keeps its own transport');
  assert.equal(codex.events.find(event => event.type === 'tool').name, 'aux.open_tab');
  assert.ok(codex.log[0].args.includes(`mcp_servers.${server}.bearer_token_env_var="AUX_MCP_TOKEN"`));
  assert.ok(codex.log[0].args.includes(`mcp_servers.${server}.tool_timeout_sec=86400`));
  assert.ok(codex.log[0].args.includes(`mcp_servers.${server}.default_tools_approval_mode="approve"`));
  assert.ok(!codex.log[0].args.join(' ').includes('turn-token-123'));
  assert.ok(!codex.log[0].args.some(arg => arg.startsWith('projects=')), 'Codex keeps the person\'s own project trust');
  assert.equal(rpc[3].params.approvalPolicy, 'untrusted', 'each turn carries its approvals');

  const acp = await run('gemini', 'ready', () => ({systemPrompt: 'You are Aux.'}));
  assert.equal(texts(acp.events), 'Gemini');
  assert.deepEqual(acp.events.filter(e => e.type === 'tool').map(e => [e.phase, e.id, e.isError ?? null]), [['start', 'a1', null], ['end', 'a1', true]], 'refused when no one can approve');
  assert.deepEqual(terminal(acp.events), {type: 'done', reason: 'end'});
  const calls = acp.log.filter(entry => entry.rpc);
  assert.deepEqual(calls.slice(0, 3).map(entry => entry.rpc), ['initialize', 'session/new', 'session/prompt']);
  assert.deepEqual(calls[1].params.mcpServers, [{type: 'http', name: 'aux', url: 'http://127.0.0.1:21520/mcp/v1/profile-1', headers: [{name: 'Authorization', value: 'Bearer turn-token-123'}]}]);
  assert.match(calls[2].params.prompt[0].text, /^<aux-instructions>\nYou are Aux\.\n<\/aux-instructions>$/);
  assert.deepEqual(calls.find(entry => entry.result?.outcome).result, {outcome: {outcome: 'selected', optionId: 'no'}});
  for (const result of [claude, cursor, grok, opencode, codex, acp]) assert.equal(result.events.filter(e => e.type === 'done' || e.type === 'error').length, 1);
  assert.equal(liveChildren().length, 0);
});

test('signed-out, crash and malformed streams end in one error', async () => {
  const codex = await run('codex', 'signed-out');
  assert.equal(terminal(codex.events).type, 'error');
  assert.match(terminal(codex.events).message, /codex login/);
  const claude = await run('claude', 'signed-out');
  assert.match(terminal(claude.events).message, /login/);
  const acp = await run('gemini', 'signed-out');
  assert.match(terminal(acp.events).message, /^Gemini CLI is not signed in \(Authentication required\)\. Run gemini in Terminal\.$/);
  for (const provider of ['claude', 'cursor', 'grok', 'opencode', 'codex', 'gemini']) {
    const crash = await run(provider, 'crash');
    assert.equal(terminal(crash.events).type, 'error', provider);
    assert.match(terminal(crash.events).message, /provider crashed|ended/, provider);
    const malformed = await run(provider, 'malformed');
    const last = terminal(malformed.events);
    assert.equal(last.type, 'error', provider);
    assert.match(last.message, /unreadable|could not be read|ended/, provider);
    assert.equal(malformed.events.filter(e => e.type === 'done' || e.type === 'error').length, 1, provider);
  }
  assert.equal(liveChildren().length, 0);
});

test('model discovery ends when the Codex app-server exits or never answers', {timeout: 30000}, async () => {
  let started = Date.now();
  assert.deepEqual(await codexModels(path.join(bin, 'codex'), {env: context('crash').env, timeoutMs: 15000}), []);
  assert.ok(Date.now() - started < 10000, 'an app-server that exits ends discovery at once');
  const silent = path.join(scratch, 'silent-codex');
  writeFileSync(silent, '#!/bin/sh\nexec /bin/sleep 300\n');
  chmodSync(silent, 0o755);
  started = Date.now();
  assert.deepEqual(await codexModels(silent, {env: context('ready').env, timeoutMs: 100}), []);
  assert.ok(Date.now() - started < 10000, 'one that never answers ends at its timeout');
  const turn = await run('codex', 'crash');
  assert.deepEqual(terminal(turn.events), {type: 'error', code: 'exit', message: 'Codex CLI exited with code 3: fatal: provider crashed'}, 'a turn still reports the CLI’s own exit');
  assert.equal(liveChildren().length, 0);
});

test('Stop cancels a slow turn and kills the whole process group, a grandchild that ignores TERM too', async t => {
  // The grandchild that ignores TERM goes at the KILL its grace ends in: a short one, not a real CLI's 2 s.
  const grace = killGrace(200);
  t.after(() => killGrace(grace));
  for (const [provider, mode] of [['claude', 'stubborn'], ['cursor', 'slow'], ['grok', 'slow'], ['opencode', 'slow'], ['codex', 'stubborn'], ['gemini', 'slow']]) {
    const controller = new AbortController();
    let pidFile;
    const result = collect(provider, mode, ctx => { pidFile = ctx.pidFile; return {signal: controller.signal}; });
    assert.ok(await waitFor(() => pidFile && pidIn(pidFile)), `${provider} started its grandchild`);
    const grandchild = pidIn(pidFile);
    assert.ok(alive(grandchild));
    controller.abort();
    const {events, log} = await result;
    assert.deepEqual(terminal(events), {type: 'done', reason: 'cancelled'}, provider);
    assert.ok(await waitFor(() => !alive(grandchild)), `${provider} grandchild was killed`);
    if (provider === 'codex') assert.ok(log.some(entry => entry.rpc === 'turn/interrupt'), 'Codex is asked to interrupt first');
    if (provider === 'gemini') assert.ok(log.some(entry => entry.rpc === 'session/cancel'), 'an ACP agent is asked to cancel first');
  }
  assert.equal(liveChildren().length, 0);
});

test('a turn tells the chat its CLI’s process group as it starts, and lets it look before that group goes', async () => {
  const controller = new AbortController(), started = [];
  let pidFile, runningAtEnd;
  // Its grandchild ends at the first SIGTERM, so the look must come before the Stop signals the group.
  const result = collect('claude', 'slow', ctx => {
    pidFile = ctx.pidFile;
    return {signal: controller.signal, processes: {started: pid => started.push(pid), ending: async () => { runningAtEnd = alive(pidIn(pidFile)); }}};
  });
  assert.ok(await waitFor(() => pidFile && pidIn(pidFile)));
  const grandchild = pidIn(pidFile);
  assert.deepEqual(started, [Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(grandchild)]).toString().trim())], 'the group the CLI’s descendants are in');
  controller.abort();
  await result;
  assert.equal(runningAtEnd, true, 'what the CLI started still ran when the chat looked');
  assert.ok(await waitFor(() => !alive(grandchild)));
});

test('a CLI that exits and leaves nothing in its group reports its end without a look at the machine', async () => {
  let looks = 0;
  const {events} = await run('claude', 'ready', () => ({processes: {started() {}, ending: async () => { looks++; }}}));
  assert.deepEqual([terminal(events).type, looks], ['done', 0]);
});

test('Pi\'s agent_end only settles: a compaction or another loop after it is the turn\'s, agent_settled ends it', () => {
  const parser = PARSERS['pi-rpc']();
  assert.deepEqual(parser.push({type: 'agent_end', willRetry: false}), [{type: 'settle', event: {type: 'done', reason: 'end'}}], 'a Pi that sends no settled event ends after the quiet wait');
  assert.deepEqual(parser.push({type: 'compaction_start', reason: 'threshold'}), [{type: 'busy'}]);
  assert.deepEqual(parser.push({type: 'compaction_end', willRetry: false}), [{type: 'settle', event: {type: 'done', reason: 'end'}}]);
  assert.deepEqual(parser.push({type: 'agent_start'}), [{type: 'busy'}]);
  assert.deepEqual(parser.push({type: 'compaction_end', willRetry: false}), [], 'a run under way is not settling');
  assert.deepEqual(parser.push({type: 'agent_settled'}), [{type: 'done', reason: 'end'}]);
  // A model error Pi retries waits for the retry; one it gives up on is the turn's failure at its end.
  const failing = PARSERS['pi-rpc']();
  assert.deepEqual(failing.push({type: 'message_end', message: {role: 'assistant', stopReason: 'error', errorMessage: '529 overloaded'}}), []);
  assert.deepEqual(failing.push({type: 'agent_end', willRetry: true}), [{type: 'busy'}]);
  assert.equal(failing.push({type: 'auto_retry_start', attempt: 1, errorMessage: '529 overloaded'})[0].type, 'retry');
  failing.push({type: 'agent_start'});
  failing.push({type: 'message_end', message: {role: 'assistant', stopReason: 'error', errorMessage: '529 overloaded'}});
  const gaveUp = {type: 'error', code: 'provider', message: 'Still overloaded'};
  assert.deepEqual(failing.push({type: 'auto_retry_end', success: false, finalError: 'Still overloaded'}), [{type: 'retry', cleared: true}]);
  assert.deepEqual(failing.push({type: 'agent_end', willRetry: false}), [{type: 'settle', event: gaveUp}]);
  assert.deepEqual(failing.push({type: 'agent_settled'}), [gaveUp]);
});

test('idle timeout, early consumer exit and Quit leave no child behind', async () => {
  const stalled = await run('claude', 'slow', () => ({idleTimeoutMs: 300}));
  assert.deepEqual([terminal(stalled.events).type, terminal(stalled.events).code], ['error', 'stalled']);

  const ctx = context('slow');
  const turn = runTurn({provider: 'cursor', file: path.join(bin, 'cursor-agent'), prompt: 'x', cwd: ctx.cwd, env: ctx.env, idleTimeoutMs: 30000});
  assert.deepEqual([(await turn.next()).value.type, (await turn.next()).value.type], ['prompted', 'session'], 'its request goes in on stdin as it starts');
  assert.ok(await waitFor(() => pidIn(ctx.pidFile)));
  await turn.return();
  assert.ok(await waitFor(() => !alive(pidIn(ctx.pidFile))));

  const quit = context('slow');
  const pending = runTurn({provider: 'opencode', file: path.join(bin, 'opencode'), prompt: 'x', cwd: quit.cwd, env: quit.env, idleTimeoutMs: 30000});
  const first = pending.next();
  assert.ok(await waitFor(() => pidIn(quit.pidFile)));
  assert.equal(liveChildren().length, 1);
  await terminateAll(500);
  assert.ok(await waitFor(() => !alive(pidIn(quit.pidFile))));
  await first;
  for await (const event of pending) if (event.type === 'error' || event.type === 'done') break;
  assert.equal(liveChildren().length, 0);
  await removeRunDirectory(quit.cwd);
  assert.ok(!existsSync(quit.cwd));
});

test('parsers keep exactly one terminal event and tolerate unknown records', () => {
  for (const make of Object.values(PARSERS)) {
    const parser = make();
    assert.deepEqual(parser.push({type: 'unknown-record'}), []);
    const finished = parser.finish({exitCode: 2, stderr: 'boom'});
    assert.equal(finished.length, 1);
    assert.equal(finished[0].type, 'error');
    assert.deepEqual(parser.push({type: 'result', subtype: 'success'}), []);
    assert.deepEqual(parser.finish({exitCode: 0}), []);
  }
});

/** A clock for the turn's silence timer that moves only when told. Process teardown keeps the
 * real timers: mocking the global ones once hung a stalled turn's teardown under load, waiting on
 * a group whose last member hadn't been reaped yet. */
function manualClock() {
  let now = 0, next = 0;
  const timers = new Map();
  return {
    setTimeout: (fn, ms) => { timers.set(++next, {at: now + ms, fn}); return next; },
    clearTimeout: handle => { timers.delete(handle); },
    tick(ms) {
      now += ms;
      for (const [handle, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) if (timer.at <= now && timers.delete(handle)) timer.fn();
    },
  };
}

test('CLI actions ask Aux; a turn waiting on the answer is not idle', async () => {
  // The silence timer runs on a clock that moves only while a card is open, so a slow fake CLI
  // can't trip it and the card can stay open for many idle periods in no real time.
  const clock = manualClock();
  const asked = [];
  let waiting = 0;
  const approve = async request => { asked.push(request); waiting++; clock.tick(7000); waiting--; return {allow: true}; };
  // The fake's own MCP tool is open while it asks, so its longer silence cap applies too.
  const options = () => ({approve, clock, paused: () => waiting > 0, idleTimeoutMs: 700, toolIdleTimeoutMs: 1400});
  const codex = await run('codex', 'ready', options);
  assert.deepEqual(terminal(codex.events), {type: 'done', reason: 'end'}, 'no stall while the card is open');
  assert.deepEqual(codex.log.find(entry => entry.result?.decision).result, {decision: 'accept'});
  const acp = await run('gemini', 'ready', options);
  assert.equal(acp.events.find(e => e.type === 'tool' && e.phase === 'end').isError, false);
  assert.deepEqual(acp.log.find(entry => entry.result?.outcome).result, {outcome: {outcome: 'selected', optionId: 'yes'}});
  assert.deepEqual(asked.map(request => [request.kind, request.command]), [['command', 'touch notes.txt'], ['command', 'touch notes.txt']]);
  const unpaused = await run('codex', 'ready', () => ({...options(), paused: () => false}));
  assert.equal(terminal(unpaused.events).code, 'stalled', 'the same wait with nothing paused is a stall');
});

test('resume continues the CLI session; one that cannot be found starts once more, fresh', async () => {
  const codex = await run('codex', 'ready', () => ({resume: 'thr_1', keep: true, effort: 'high', images: [{data: 'AAAA', mimeType: 'image/png'}]}));
  assert.equal(texts(codex.events), 'Codex');
  const rpc = codex.log.filter(entry => entry.rpc);
  assert.deepEqual(rpc.slice(2, 4).map(entry => entry.rpc), ['thread/resume', 'turn/start']);
  assert.deepEqual(rpc[3].params.input, [{type: 'text', text: 'open example.com'}, {type: 'image', url: 'data:image/png;base64,AAAA'}]);
  assert.equal(rpc[3].params.effort, 'high');
  assert.deepEqual(codex.events[0], {type: 'session', id: 'thr_1'});
  const lost = await run('codex', 'ready', () => ({resume: 'thr_gone', fresh: () => ({prompt: 'the whole thread'})}));
  assert.deepEqual(terminal(lost.events), {type: 'done', reason: 'end'});
  assert.deepEqual(lost.log.filter(entry => entry.rpc).map(entry => entry.rpc).filter(name => name.startsWith('thread/')), ['thread/resume', 'thread/start']);
  assert.equal(lost.log.find(entry => entry.rpc === 'turn/start').params.input[0].text, 'the whole thread');
  const claudeLost = await run('claude', 'ready', () => ({resume: 'session-gone', keep: true, fresh: () => ({prompt: 'again, all of it'})}));
  assert.equal(texts(claudeLost.events), 'Hello world');
  assert.deepEqual(claudeLost.log.filter(entry => entry.prompt).map(entry => entry.prompt), ['open example.com', 'again, all of it']);
  // A Stop during a resumed turn ends it: nothing runs again.
  const controller = new AbortController();
  let pidFile;
  const stopping = collect('codex', 'slow', ctx => { pidFile = ctx.pidFile; return {resume: 'thr_1', signal: controller.signal, fresh: () => ({prompt: 'x'})}; });
  assert.ok(await waitFor(() => pidFile && pidIn(pidFile)));
  controller.abort();
  const stopped = await stopping;
  assert.deepEqual(terminal(stopped.events), {type: 'done', reason: 'cancelled'});
  assert.equal(stopped.log.filter(entry => entry.rpc === 'initialize').length, 1, 'one app-server, no fresh retry');

  const acp = await run('gemini', 'ready', () => ({resume: 'acp-1', systemPrompt: 'You are Aux.'}));
  assert.equal(texts(acp.events), 'Gemini', 'the replayed history is not shown again');
  assert.deepEqual(acp.log.filter(entry => entry.rpc).map(entry => entry.rpc).slice(1, 3), ['session/load', 'session/prompt']);
  assert.equal(acp.log.find(entry => entry.rpc === 'session/prompt').params.prompt.length, 1, 'a resumed session already has the instructions');

  const claude = await run('claude', 'ready', () => ({resume: 'session-1', keep: true, effort: 'max', images: [{data: 'AAAA', mimeType: 'image/png'}]}));
  const args = claude.log[0].args;
  assert.deepEqual([args[args.indexOf('--resume') + 1], args[args.indexOf('--effort') + 1], args.includes('--no-session-persistence')], ['session-1', 'max', false]);
  assert.equal(claude.log.find(entry => entry.prompt).images, 1);
  const opencode = await run('opencode', 'ready', () => ({resume: 'ses_1', images: [{data: 'AAAA', mimeType: 'image/png'}], systemPrompt: 'You are Aux.'}));
  assert.equal(opencode.log.find(entry => entry.rpc === 'session/resume').params.sessionId, 'ses_1', 'session/resume, which replays nothing, where advertised');
  assert.ok(!opencode.log.some(entry => entry.rpc === 'session/load'));
  assert.deepEqual(opencode.log.find(entry => entry.rpc === 'session/prompt').params.prompt.map(part => part.type), ['text', 'image'], 'the image travels in the prompt');
  assert.deepEqual(readdirSync(opencode.ctx.cwd), [], 'nothing is written for OpenCode');
  // An agent whose prompts take no images gets the text alone, and the chat is told.
  const textOnly = await run('gemini', 'no-image', () => ({images: [{data: 'AAAA', mimeType: 'image/png'}]}));
  assert.deepEqual(textOnly.log.find(entry => entry.rpc === 'session/prompt').params.prompt.map(part => part.type), ['text']);
  assert.deepEqual(textOnly.events.filter(event => event.notice).map(event => [event.phase, event.notice.kind]), [['start', 'images-left-out'], ['end', 'images-left-out']]);
});

test('a CLI dies with the daemon: closing fd 3 kills its whole process group', async () => {
  const child = launch('/bin/sh', ['-c', 'sleep 300 & echo $!; wait']);
  const [line] = await new Promise(resolve => child.stdout.once('data', chunk => resolve(String(chunk).trim().split('\n'))));
  const grandchild = Number(line);
  assert.ok(alive(grandchild));
  child.stdio[3].destroy();
  assert.ok(await waitFor(() => !alive(grandchild)), 'the grandchild went too');
  assert.ok(await waitFor(() => child.exitCode !== null || child.signalCode !== null));
});

test('a CLI keeps SIGINT: an interrupt to its group reaches it', async () => {
  const child = launch('/bin/sh', ['-c', 'trap "echo interrupted; exit 130" INT; echo ready; while :; do sleep 0.05; done']);
  await new Promise(resolve => child.stdout.once('data', resolve));
  const output = [];
  child.stdout.on('data', chunk => output.push(String(chunk)));
  process.kill(-child.pid, 'SIGINT');
  assert.ok(await waitFor(() => child.exitCode !== null), 'the CLI ended on the interrupt');
  assert.equal(child.exitCode, 130, 'the watchdog exits with the CLI\'s status');
  assert.match(output.join(''), /interrupted/);
});

import {buildArgs, mcpSetup} from '../../src/provider-cli/drivers.mjs';

test('Cursor takes the chat\'s folders as its other roots; Grok refuses added folders and reads them by path', () => {
  const dirs = driver => {
    const {args} = buildArgs(driver, {prompt: 'p', cwd: mkdtempSync(path.join(tmpdir(), 'aux-folders-')), folders: ['/a', '/b']}, {args: []});
    return args.flatMap((arg, index) => arg === '--add-dir' ? [args[index + 1]] : []);
  };
  assert.deepEqual(dirs('cursor-stream-json'), ['/a', '/b']);
  assert.deepEqual(dirs('grok-streaming-json'), []);
});

test('long text stays out of argv: Claude instructions and Grok rules go in files, a Cursor request on stdin', () => {
  const runDir = mkdtempSync(path.join(tmpdir(), 'aux-argv-')), long = 'x'.repeat(ARGV_TEXT_LIMIT + 1);
  const claude = buildArgs('claude-stream-json', {prompt: 'p', cwd: '/repo', runDir, systemPrompt: long}, {args: []});
  assert.equal(readFileSync(claude.args[claude.args.indexOf('--append-system-prompt-file') + 1], 'utf8'), long);
  assert.ok(claude.args.every(arg => arg.length < 1000));
  const cursor = buildArgs('cursor-stream-json', {prompt: long, cwd: runDir}, {args: []});
  assert.equal(cursor.stdin, long);
  assert.ok(cursor.args.every(arg => arg.length < 1000) && !existsSync(path.join(runDir, 'aux-request.md')), 'no file Cursor would have to read');
  const grok = buildArgs('grok-streaming-json', {prompt: 'p', cwd: runDir, systemPrompt: long}, {args: []});
  assert.ok(!grok.args.includes('--rules'));
  assert.match(readFileSync(path.join(runDir, 'prompt.txt'), 'utf8'), /^<aux-instructions>\nx+\n<\/aux-instructions>\n\np$/);
});

test('Claude reports turn usage and cost separately from measured context', () => {
  const parser = PARSERS['claude-stream-json']();
  const active = {id: 'latest', model: 'claude', usage: {input_tokens: 5, cache_read_input_tokens: 9000, cache_creation_input_tokens: 10, output_tokens: 1}};
  parser.push({type: 'stream_event', event: {type: 'message_start', message: active}});
  parser.push({type: 'stream_event', event: {type: 'message_delta', usage: {output_tokens: 42}}});
  parser.push({type: 'assistant', message: {...active, content: []}});
  const usage = {input_tokens: 20, cache_read_input_tokens: 514355, cache_creation_input_tokens: 40879, output_tokens: 700};
  const [context, done] = parser.push({type: 'result', subtype: 'success', usage, modelUsage: {claude: {contextWindow: 100000}}, total_cost_usd: 0.17});
  assert.deepEqual(context, {type: 'context', used: 9057, size: 100000});
  assert.deepEqual(done.usage, usage);
  assert.equal(done.costUsd, 0.17);
});

test('Codex reports the turn\'s usage as what the thread\'s total grew by, and its last request as the context', () => {
  const parser = PARSERS['codex-app-server']();
  assert.deepEqual(parser.push({method: 'item/started', params: {item: {type: 'agentMessage', id: 'm2'}}}), [{type: 'break'}]);
  const tokens = (inputTokens, cachedInputTokens, outputTokens) => ({inputTokens, cachedInputTokens, cacheWriteInputTokens: 0, outputTokens, totalTokens: inputTokens + outputTokens});
  // A resumed thread: 1,000 input and 50 output before this turn, then two requests (100 in, 60 cached, 5 out; 120 in, 90 cached, 7 out).
  const first = parser.push({method: 'thread/tokenUsage/updated', params: {tokenUsage: {modelContextWindow: 270000, last: tokens(100, 60, 5), total: tokens(1100, 660, 55)}}});
  assert.deepEqual(first, [{type: 'context', used: 105, size: 270000}]);
  const second = parser.push({method: 'thread/tokenUsage/updated', params: {tokenUsage: {modelContextWindow: 270000, last: tokens(120, 90, 7), total: tokens(1220, 750, 62)}}});
  assert.deepEqual(second, [{type: 'context', used: 127, size: 270000}], 'the context meter is the last request');
  const [done] = parser.push({method: 'turn/completed', params: {turn: {status: 'completed'}}});
  assert.deepEqual(done.usage, {input_tokens: 70, cache_read_input_tokens: 150, cache_creation_input_tokens: 0, output_tokens: 12}, 'both requests, none of the turns before');
  // A resumed thread reports its last turn's totals for that turn: they neither start this turn's count nor add to it.
  const resumed = PARSERS['codex-app-server']();
  resumed.push({method: 'thread/tokenUsage/updated', params: {turnId: 'old', tokenUsage: {modelContextWindow: 270000, last: tokens(900, 0, 40), total: tokens(1000, 600, 50)}}});
  resumed.push({method: 'turn/started', params: {turn: {id: 'now'}}});
  resumed.push({method: 'thread/tokenUsage/updated', params: {turnId: 'now', tokenUsage: {modelContextWindow: 270000, last: tokens(100, 60, 5), total: tokens(1100, 660, 55)}}});
  const [ended] = resumed.push({method: 'turn/completed', params: {turn: {status: 'completed'}}});
  assert.deepEqual(ended.usage, {input_tokens: 40, cache_read_input_tokens: 60, cache_creation_input_tokens: 0, output_tokens: 5});
});

test('Codex replies and plans keep completed items exactly once, with or without text deltas', () => {
  for (const type of ['agentMessage', 'plan']) {
    const parser = PARSERS['codex-app-server']();
    for (const pieces of [[], [''], ['One', ' answer']]) {
      const item = {type, id: `item-${pieces.length}`, text: 'One answer'};
      assert.deepEqual(parser.push({method: 'item/started', params: {item: {...item, text: ''}}}), [{type: 'break'}]);
      const events = pieces.flatMap(delta => parser.push({method: `item/${type}/delta`, params: {itemId: item.id, delta}}));
      events.push(...parser.push({method: 'item/completed', params: {item}}));
      assert.equal(texts(events), item.text);
    }
  }
});

test('every CLI keeps its own setup and web tools: the person\'s MCP servers, plugins, apps and web search stay on', () => {
  const runDir = mkdtempSync(path.join(tmpdir(), 'aux-web-')), home = mkdtempSync(path.join(tmpdir(), 'aux-web-home-'));
  const setup = driver => mcpSetup(driver, {url: 'http://x/mcp', token: 't', runDir, home});
  const codex = setup('codex-app-server').args;
  assert.ok(!codex.some(arg => /web_search|features\.(plugins|apps)=/.test(arg)), 'Codex\'s web search, plugins and apps');
  assert.deepEqual(codex.filter(arg => /^features\./.test(arg)), ['features.browser_use=false', 'features.browser_use_external=false', 'features.in_app_browser=false', 'features.computer_use=false'],
    'only its second browser and screen-taking computer use are off');
  const claude = setup('claude-stream-json').args;
  assert.ok(!claude.includes('--strict-mcp-config') && !claude.includes('--disallowedTools'), 'Claude Code\'s own MCP servers and web tools');
  assert.ok(!setup('grok-streaming-json').args.includes('--disable-web-search'));
  for (const access of ['guard', 'full-access']) {
    buildArgs('cursor-stream-json', {prompt: 'p', cwd: runDir, access}, {args: []});
    assert.ok(!JSON.parse(readFileSync(path.join(runDir, '.cursor', 'cli.json'), 'utf8')).permissions.deny.some(rule => /^Web|^Read/.test(rule)), access);
  }
  const rules = JSON.parse(providerById('opencode').acpEnv.OPENCODE_CONFIG_CONTENT).permissions;
  assert.ok(!rules.some(rule => /^web/.test(rule.action)), 'OpenCode\'s web tools are the person\'s to set');
});

test('the chat\'s access picks each CLI\'s own mode: Full access runs it on its own, the rest asks Aux', () => {
  const runDir = mkdtempSync(path.join(tmpdir(), 'aux-own-tools-'));
  const mode = (driver, request) => { const {args} = buildArgs(driver, {prompt: 'p', cwd: runDir, ...request}, {args: []}); return args[args.indexOf('--permission-mode') + 1]; };
  // Claude Code: bypassPermissions in Full access, its own prompts to Aux otherwise, plan in plan mode whatever the access.
  assert.deepEqual(['full-access', 'guard', 'read-only', undefined].map(access => mode('claude-stream-json', {access})), ['bypassPermissions', 'manual', 'manual', 'manual']);
  assert.equal(mode('claude-stream-json', {access: 'full-access', plan: true}), 'plan');
  // Its project settings follow the person's trust in the folder.
  const sources = projectTrusted => { const {args} = buildArgs('claude-stream-json', {prompt: 'p', cwd: runDir, projectTrusted}, {args: []}); return args[args.indexOf('--setting-sources') + 1]; };
  assert.deepEqual([sources(true), sources(false)], ['user,project,local', 'user']);
  // Cursor: print mode has no approval channel, so outside Full access its own writes and commands are off and go
  // through Aux's tools; Read only is its read-only `ask` mode. The chat's folders are its other roots.
  const cursor = access => {
    const built = buildArgs('cursor-stream-json', {prompt: 'the request', cwd: runDir, runDir, access, folders: ['/work', runDir], systemPrompt: 'Be brief'}, {args: []});
    return {args: built.args, stdin: built.stdin, files: built.files, permissions: JSON.parse(readFileSync(path.join(runDir, '.cursor', 'cli.json'), 'utf8')).permissions};
  };
  const full = cursor('full-access'), guard = cursor('guard'), readOnly = cursor('read-only');
  assert.deepEqual([full.permissions.deny, full.args.includes('--force'), full.args.includes('--mode')], [[], true, false]);
  assert.deepEqual([guard.permissions.deny, guard.args.includes('--force'), guard.args.includes('--mode')], [['Write(**)', 'Shell(*)'], false, false]);
  assert.equal(readOnly.args[readOnly.args.indexOf('--mode') + 1], 'ask');
  assert.equal(cursor('guard').args.filter((arg, index, all) => all[index - 1] === '--add-dir').join(), '/work', 'its other roots, not its own folder twice');
  assert.equal(buildArgs('cursor-stream-json', {prompt: 'p', cwd: runDir, access: 'full-access', plan: true}, {args: []}).args.join(' ').includes('--mode plan'), true);
  assert.deepEqual([guard.stdin, guard.args.includes('the request'), guard.args[guard.args.indexOf('--workspace') + 1], guard.args[guard.args.indexOf('--sandbox') + 1]], ['the request', false, runDir, 'disabled']);
  assert.ok(guard.files.includes(path.join(runDir, '.cursor', 'cli.json')), 'removed with the turn');
  // Headless Grok runs Full access (bypassPermissions, all its tools) and plan mode (`monitor` off, which ran commands
  // unchecked outside bypassPermissions); every other Grok turn goes over ACP, which asks (its own test).
  const grok = request => buildArgs('grok-streaming-json', {prompt: 'p', cwd: runDir, ...request}, {args: []}).args;
  const own = grok({access: 'full-access'}), planned = grok({access: 'full-access', plan: true});
  assert.deepEqual([own.includes('--tools'), own.includes('--no-subagents'), own.includes('--disallowed-tools')], [false, false, false]);
  assert.deepEqual([mode('grok-streaming-json', {access: 'full-access'}), mode('grok-streaming-json', {access: 'full-access', plan: true})], ['bypassPermissions', 'plan']);
  assert.equal(planned[planned.indexOf('--disallowed-tools') + 1], 'monitor');
  // ACP agents with a full-autonomy mode of their own.
  assert.deepEqual([providerById('fx').acpArgs, providerById('fx').fullAccess.acpArgs], [['acp', '--ask'], ['acp', '--full-access']]);
  assert.ok(providerById('droid').fullAccess.acpArgs.includes('--skip-permissions-unsafe'));
  assert.equal(providerById('opencode').fullAccess.acpEnv.OPENCODE_CONFIG_CONTENT, undefined, 'Full access leaves OpenCode to its own rules');
});

test('Grok sends images over its ACP mode, whose actions ask Aux, and resumes an existing headless session', async () => {
  const {modelSpecs} = await import('../../src/provider-cli/catalog.mjs');
  assert.equal(modelSpecs(providerById('grok'), {version: '1.0.67', models: ['grok-4.6']})[0].vision, false);
  assert.equal(modelSpecs(providerById('grok'), {version: '1.0.70', models: ['grok-4.6']})[0].vision, true);
  let asked = 0;
  const image = {data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB', mimeType: 'image/png'};
  const grokUser = mkdtempSync(path.join(tmpdir(), 'aux-grok-person-'));
  const options = ctx => ({env: {...ctx.env, HOME: grokUser, CLAUDE_CONFIG_DIR: '/foreign-claude'}, model: 'grok-4.6', resume: 'kept-grok-session', images: [image], systemPrompt: 'Use Aux for file reads.',
    approve: async () => { asked++; return {allow: true}; }});
  const {ctx, log, events} = await collect('grok', 'ready', options);
  const args = log[0].args;
  assert.ok(args.includes('--no-auto-update') && args.includes('--no-leader'));
  assert.ok(!args.join(' ').includes(image.data) && !args.join(' ').includes('turn-token-123'));
  assert.equal(log[1].permissions, 0o600);
  assert.doesNotMatch(log[1].profile, /tools:/, 'all of Grok\'s own tools');
  assert.match(log[1].profile, /Use Aux for file reads/);
  assert.match(log[1].config, /\[mcp_servers\.aux\]/);
  assert.deepEqual([log[1].discoveryHome, log[1].imported, log[1].noTokenInEnvironment, log[1].alwaysApprove],
    [grokUser, '/foreign-claude', true, false], 'the person\'s own home and environment');
  assert.deepEqual(log.find(entry => entry.rpc === 'authenticate').params, {methodId: 'cached_token'});
  assert.deepEqual(log.find(entry => entry.rpc === 'session/resume').params,
    {sessionId: 'kept-grok-session', cwd: ctx.cwd, mcpServers: []});
  assert.deepEqual(log.find(entry => entry.rpc === 'session/prompt').params.prompt,
    [{type: 'text', text: 'open example.com'}, {type: 'image', ...image}]);
  assert.deepEqual(log.find(entry => entry.rpc === 'response').result.outcome, {outcome: 'selected', optionId: 'approved'}, 'its own action asked Aux');
  assert.equal(asked, 1);
  assert.equal(texts(events), 'Grok received the screenshot.');
  assert.ok(!existsSync(path.join(ctx.cwd, 'aux-grok-agent.md')));
  assert.ok(!existsSync(path.join(ctx.cwd, '.grok-home/config.toml')));

  const refused = await collect('grok', 'grok-no-image', options);
  assert.equal(terminal(refused.events).type, 'error');
  assert.match(terminal(refused.events).message, /did not enable image prompts/);
  assert.ok(!refused.log.some(entry => entry.rpc === 'session/prompt'));
});

test('Grok\'s turn home is the person\'s own Grok home with Aux\'s server added', () => {
  const runDir = mkdtempSync(path.join(tmpdir(), 'aux-grok-')), home = mkdtempSync(path.join(tmpdir(), 'aux-grok-user-')), own = path.join(home, '.grok');
  mkdirSync(path.join(own, 'skills'), {recursive: true});
  writeFileSync(path.join(own, 'config.toml'), '[models]\ndefault = "grok-4.7"\n\n[mcp_servers.aux]\ncommand = "theirs"\n\n[mcp_servers.aux.env]\nA = "1"\n');
  // An earlier Aux's allow list for its own server alone goes; a session folder an earlier turn kept stays as it is.
  mkdirSync(path.join(runDir, '.grok-home', 'sessions'), {recursive: true});
  writeFileSync(path.join(own, 'sessions'), '');
  writeFileSync(path.join(runDir, '.grok-home', 'requirements.toml'), '[[allowed_mcp_servers]]\nserver_name = "aux"\n');
  const {env, files, setup} = mcpSetup('grok-streaming-json', {url: 'http://x/mcp', token: 't', runDir, home});
  assert.deepEqual([env.GROK_HOME, env.GROK_AUTH_PATH], [path.join(runDir, '.grok-home'), path.join(own, 'auth.json')]);
  assert.deepEqual(files, [path.join(runDir, '.grok-home', 'config.toml')]);
  assert.equal(existsSync(path.join(runDir, '.grok-home', 'requirements.toml')), false);
  assert.equal(readlinkSync(path.join(runDir, '.grok-home', 'skills')), path.join(own, 'skills'), 'their skills, agents and plugins are linked in');
  assert.equal(statSync(path.join(runDir, '.grok-home', 'sessions')).isDirectory(), true);
  // What `grok mcp add --header` writes (grok 1.0.70), written by Aux so the token is in no command's arguments; a server
  // of theirs named like Aux's is renamed for the turn.
  assert.deepEqual(setup, []);
  assert.equal(readFileSync(files[0], 'utf8'), '[models]\ndefault = "grok-4.7"\n\n[mcp_servers.aux-own]\ncommand = "theirs"\n\n[mcp_servers.aux-own.env]\nA = "1"\n\n'
    + '[mcp_servers.aux]\nurl = "http://x/mcp"\nenabled = true\n\n[mcp_servers.aux.headers]\nAuthorization = "Bearer t"\n');
  assert.equal(statSync(files[0]).mode & 0o777, 0o600);
});

test('folders granted in Settings › Agent reach Claude Code, beside the folder it works in', () => {
  const {args} = buildArgs('claude-stream-json', {prompt: 'p', cwd: '/a', runDir: '/run', folders: ['/a', '/b']}, {args: []});
  assert.deepEqual(args.filter((arg, index) => arg === '--add-dir' || args[index - 1] === '--add-dir'), ['--add-dir', '/b']);
});

test('a linked worktree finds its main checkout, and a chat folder must be an absolute folder Aux may use', () => {
  const main = mkdtempSync(path.join(tmpdir(), 'aux-main-')), linked = mkdtempSync(path.join(tmpdir(), 'aux-linked-')), src = path.join(linked, 'src');
  mkdirSync(path.join(main, '.git', 'worktrees', 'chat'), {recursive: true});
  writeFileSync(path.join(linked, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'chat')}\n`);
  mkdirSync(src);
  assert.deepEqual(gitRoots(src), {root: linked, main});
  assert.deepEqual(projectFolders(src), [linked, src]);
  assert.deepEqual([chatFolder('relative/x'), chatFolder(path.join(main, 'missing')), chatFolder(main, () => false), chatFolder(main)], [null, null, null, main]);
});

test('Claude Code\'s project settings follow the trust the person gave a folder, or one above it, below their home', () => {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-claude-home-'))), code = path.join(home, 'code'), repo = path.join(code, 'repo'), other = path.join(home, 'other');
  for (const folder of [repo, other]) mkdirSync(folder, {recursive: true});
  const write = projects => writeFileSync(path.join(home, '.claude.json'), JSON.stringify({projects}));
  write({[code]: {hasTrustDialogAccepted: true}, [other]: {hasTrustDialogAccepted: false}, [home]: {hasTrustDialogAccepted: true}});
  assert.deepEqual([claudeTrusted(repo, {home}), claudeTrusted(code, {home}), claudeTrusted(other, {home})], [true, true, false], 'the home folder\'s own answer covers nothing under it');
  write({});
  assert.equal(claudeTrusted(repo, {home}), false);
  const configDir = path.join(home, 'config');
  mkdirSync(configDir);
  writeFileSync(path.join(configDir, '.claude.json'), JSON.stringify({projects: {[repo]: {hasTrustDialogAccepted: true}}}));
  assert.equal(claudeTrusted(repo, {home, configDir}), true, '$CLAUDE_CONFIG_DIR holds it when set');
  assert.equal(claudeTrusted(repo, {home: path.join(home, 'missing')}), false);
});

test('a repository\'s instruction file reads only inside the repository; the person\'s own file above it reads from their home folder', () => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-imports-'))), home = path.join(base, 'home'), work = path.join(home, 'work'), repo = path.join(work, 'repo'), app = path.join(repo, 'app');
  for (const directory of [path.join(repo, '.git'), path.join(repo, 'docs'), app, path.join(home, '.ssh'), path.join(home, '.agents'), path.join(base, 'shared', 'loose')]) mkdirSync(directory, {recursive: true});
  writeFileSync(path.join(home, '.ssh', 'id_rsa'), 'PRIVATE KEY');
  writeFileSync(path.join(base, 'elsewhere.md'), 'OUTSIDE HOME');
  writeFileSync(path.join(work, 'notes.md'), 'Outside notes.');
  writeFileSync(path.join(repo, 'docs', 'style.md'), 'Style rules.\n@../../notes.md\n@~/.agents/profile.md');
  symlinkSync(path.join(home, '.ssh', 'id_rsa'), path.join(repo, 'docs', 'key.md'));
  const imports = ['@../docs/style.md', '@~/.ssh/id_rsa', `@${home}/.ssh/id_rsa`, '@../../../.ssh/id_rsa', '@../docs/key.md'];
  writeFileSync(path.join(app, 'AGENTS.md'), `App rules.\n${imports.join('\n')}`);
  // The repository's own file as a link out of it; the person's file above it, which imports from their home folder, into
  // the repository (whose file then stays inside it) and, refused, through a link and a path that leave the home folder.
  symlinkSync(path.join(home, '.ssh', 'id_rsa'), path.join(repo, 'CLAUDE.md'));
  writeFileSync(path.join(home, '.agents', 'profile.md'), 'Profile.\n@./more.md');
  writeFileSync(path.join(home, '.agents', 'more.md'), 'More.');
  symlinkSync(path.join(base, 'elsewhere.md'), path.join(home, '.agents', 'out.md'));
  writeFileSync(path.join(work, 'CLAUDE.md'), `Work rules.\n@~/.agents/profile.md\n@./notes.md\n@./repo/docs/style.md\n@~/.agents/out.md\n@${base}/elsewhere.md`);
  // A chat folder that is no repository and not under the home folder: the folder is the project, the one above it its own.
  writeFileSync(path.join(base, 'shared', 'loose', 'CLAUDE.md'), 'Loose rules.\n@~/.ssh/id_rsa\n@../beside.md');
  writeFileSync(path.join(base, 'shared', 'beside.md'), 'Beside.');
  writeFileSync(path.join(base, 'shared', 'CLAUDE.md'), 'Shared rules.\n@./beside.md\n@~/.ssh/id_rsa');
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    const codex = projectInstructions(app, {names: ['AGENTS.md'], first: true});
    assert.equal(codex, `Instructions from: ${path.join(app, 'AGENTS.md')}\nApp rules.\nStyle rules.\n@../../notes.md\n@~/.agents/profile.md\n${imports.slice(1).join('\n')}`, 'inside the repository is read; the rest stays as written');
    const claude = projectInstructions(app, {names: ['CLAUDE.md', 'AGENTS.md'], scope: 'ancestors'});
    assert.ok(claude.startsWith(`Instructions from: ${path.join(work, 'CLAUDE.md')}\nWork rules.\nProfile.\nMore.\nOutside notes.\nStyle rules.\n@../../notes.md\n@~/.agents/profile.md\n@~/.agents/out.md\n@${base}/elsewhere.md\n\nInstructions from: ${path.join(app, 'AGENTS.md')}\nApp rules.\n\n${imports.slice(1).join('\n')}`), claude);
    const loose = projectInstructions(path.join(base, 'shared', 'loose'), {names: ['CLAUDE.md'], scope: 'ancestors'});
    assert.ok(loose.endsWith(`Instructions from: ${path.join(base, 'shared', 'CLAUDE.md')}\nShared rules.\nBeside.\n@~/.ssh/id_rsa\n\nInstructions from: ${path.join(base, 'shared', 'loose', 'CLAUDE.md')}\nLoose rules.\n@~/.ssh/id_rsa\n@../beside.md`), loose);
    assert.ok(!`${codex}${claude}${loose}`.includes('PRIVATE KEY') && !`${claude}${loose}`.includes('OUTSIDE HOME'));
  } finally {
    process.env.HOME = saved;
    rmSync(base, {recursive: true, force: true});
  }
});

test('a line past the cap is dropped and counted, not buffered', async () => {
  const stream = new PassThrough(), seen = [];
  let oversize = 0;
  const reading = (async () => { for await (const line of lines(stream, {maxLine: 10, onOversize: () => oversize++})) seen.push(line); })();
  stream.write('ok\n');
  for (let index = 0; index < 5; index++) stream.write('y'.repeat(8));
  stream.end('tail\nlast\n');
  await reading;
  assert.deepEqual([seen, oversize], [['ok', 'last'], 1]);
});

test('a probe ends when it exits, though a descendant still holds its output', async () => {
  // Told apart by how it ended, not how long it took (8 s was too few for a loaded Mac to start sh): at the probe's exit,
  // not at its timeout. The timeout and the descendant's sleep are past the suite's per-test timeout, so a capture that
  // waited for the descendant's output to close fails there.
  const result = await capture('/bin/sh', ['-c', 'sleep 900 & echo $!; echo done'], {timeoutMs: 600_000});
  const [held, said] = result.stdout.trim().split('\n');
  assert.deepEqual([result.exitCode, result.timedOut, said], [0, false, 'done']);
  assert.ok(await waitFor(() => !alive(Number(held))), 'what the probe left running goes with it');
  assert.equal(liveChildren().length, 0);
});

test('a Stop while the CLI starts sends no prompt', async () => {
  for (const [provider, sent] of [['codex', ['thread/start', 'turn/start']], ['gemini', ['session/new', 'session/prompt']]]) {
    const controller = new AbortController();
    let logFile;
    const pending = collect(provider, 'slow-init', ctx => { logFile = ctx.logFile; return {signal: controller.signal}; });
    // The CLI has its initialize, which it answers 1.5 s later: the Stop comes while it starts.
    assert.ok(await waitFor(() => logFile && readLog(logFile).some(entry => entry.rpc === 'initialize')));
    controller.abort();
    const {events, log} = await pending;
    assert.deepEqual(terminal(events), {type: 'done', reason: 'cancelled'}, provider);
    assert.deepEqual(log.filter(entry => sent.includes(entry.rpc)), [], provider);
  }
  assert.equal(liveChildren().length, 0);
});

test('synthetic command output streams through both drivers', async () => {
  const claude = await run('claude', 'ready', ctx => ({env: {...ctx.env, FAKE_CLI_SCENARIO: 'claude-command-output'}}));
  assert.equal(texts(claude.events), 'Checking rows. Found four rows.');
  assert.deepEqual(claude.events.filter(e => e.type === 'tool').map(e => [e.phase, e.name ?? null]), [['start', 'Bash'], ['end', null]]);
  assert.match(claude.events.find(e => e.type === 'tool' && e.phase === 'end').output, /row 4/);
  assert.equal(terminal(claude.events).type, 'done');
  const codex = await run('codex', 'ready', ctx => ({env: {...ctx.env, FAKE_CLI_SCENARIO: 'codex-command-output'}}));
  assert.match(texts(codex.events), /Found four rows\.$/);
  const codexTools = codex.events.filter(e => e.type === 'tool');
  assert.deepEqual(codexTools.filter(e => e.phase !== 'progress').map(e => [e.phase, e.name]), [['start', 'commandExecution'], ['end', 'commandExecution']]);
  assert.equal(codexTools.filter(e => e.phase === 'progress').length, 4, 'Codex commandExecution outputDelta frames stream live as progress');
  assert.match(codexTools.filter(e => e.phase === 'progress').map(e => e.outputDelta).join(''), /row 4/);
  assert.equal(terminal(codex.events).type, 'done');
  assert.ok(terminal(codex.events).usage.input_tokens > 0);
  assert.equal(liveChildren().length, 0);
});

test('a goal Codex keeps on its thread: set paused, made active once its turn exists, one Aux turn across its rounds, ended when it completes', {timeout: 60000}, async () => {
  const {events} = await run('codex', 'ready', ctx => ({env: {...ctx.env, FAKE_CLI_SCENARIO: 'codex-goal'}, keep: true, settleMs: 2000,
    goal: {objective: 'Every test in packages/api passes', maxRounds: 20, start: 'set'}}));
  assert.equal(texts(events), 'Round one.Round two.', 'the second round is the same Aux turn');
  assert.deepEqual(events.filter(event => event.type === 'goal').map(({type: _type, ...goal}) => goal),
    [{goal: {status: 'active', objective: 'Every test in packages/api passes'}}, {round: 2}, {goal: {status: 'complete', objective: 'Every test in packages/api passes'}}],
    'the paused state the set passes through is not news; the round and the end are');
  assert.deepEqual(terminal(events), {type: 'done', reason: 'end'});
  // A completed turn only settles while the goal is active: without a next round or an end, the settle's wait ends it.
  const parser = PARSERS['codex-app-server']({goalActive: () => true});
  parser.thread('thr');
  assert.deepEqual(parser.push({method: 'turn/completed', params: {threadId: 'thr', turn: {id: 't', status: 'completed'}}}), [{type: 'settle', event: {type: 'done', reason: 'end'}}]);
  assert.equal(liveChildren().length, 0);
});

test('OpenCode ACP updates the matching handoff and keeps unrelated child frames out of the parent', () => {
  const parser = PARSERS.acp({now: () => 41});
  const send = update => parser.push({method: 'session/update', params: {sessionId: 'root', update}});
  for (const id of ['a', 'b']) {
    const [start] = send({sessionUpdate: 'tool_call', toolCallId: id, name: 'subagent', rawInput: {}, status: 'pending'});
    assert.deepEqual(start.subagent, {startedAt: 41, steps: 0});
    const [progress] = send({sessionUpdate: 'tool_call_update', toolCallId: id, rawInput: {description: id}, status: 'in_progress'});
    assert.deepEqual([progress.phase, progress.id, progress.input.description], ['progress', id, id]);
  }
  assert.deepEqual(send({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'private child text'}, _meta: {'opencode/child-session': {id: 'child', parentID: 'root', depth: 1}}}), []);
  const [end] = send({sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'completed', rawOutput: {metadata: {}}, content: [{type: 'content', content: {type: 'text', text: 'Actual report.'}}]});
  assert.deepEqual([end.id, end.output, end.subagent.steps, parser.pending()], ['b', 'Actual report.', 0, true]);
});

test('an ACP tool\'s output is the fuller of its rawOutput and its text; OpenCode\'s metadata-only rawOutput is none', () => {
  const parser = PARSERS.acp({now: () => 1});
  const end = (id, rest) => {
    parser.push({method: 'session/update', params: {sessionId: 's', update: {sessionUpdate: 'tool_call', toolCallId: id, title: 'Run ls', kind: 'execute', status: 'in_progress', rawInput: {command: 'ls'}}}});
    return parser.push({method: 'session/update', params: {sessionId: 's', update: {sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', ...rest}}}).find(event => event.phase === 'end');
  };
  const text = words => [{type: 'content', content: {type: 'text', text: words}}];
  assert.deepEqual([end('a', {rawOutput: {metadata: {exit: 0}}, content: text('a.txt\nb.txt')}).output, end('a', {rawOutput: {metadata: {exit: 0}}, content: text('a.txt\nb.txt')}).exitCode], ['a.txt\nb.txt', 0]);
  // Another agent's rawOutput that holds the whole output, beside a short summary, is the output, as its text.
  assert.deepEqual(end('b', {rawOutput: {stdout: 'a.txt\nb.txt\nc.txt', exitCode: 0}, content: text('3 files')}).output, 'a.txt\nb.txt\nc.txt');
  // Grok Build's search and list results: its grep's stdout as bytes, its ListDir's text under Content.
  assert.equal(end('g', {rawOutput: {type: 'GrepSearch', stdout: [...Buffer.from('a.txt:1:cwd\nb.txt:2:cwd')]}, content: text('found 2 matches')}).output, 'a.txt:1:cwd\nb.txt:2:cwd');
  assert.equal(end('l', {rawOutput: {type: 'ListDir', Content: {content: '- /w/\n  - sub/', absolute_root_path: '/w'}}}).output, '- /w/\n  - sub/');
  // Antigravity's exit code.
  assert.equal(end('x', {rawOutput: {output: 'boom', exit_code: 2}, content: text('boom')}).exitCode, 2);
  assert.equal(end('c', {rawOutput: 'ok', content: text('a.txt\nb.txt')}).output, 'a.txt\nb.txt');
  assert.equal(end('d', {rawOutput: 'only raw'}).output, 'only raw');
});

test('an ACP command\'s folder by each agent\'s name for it, relative ones under the session\'s; a search folder is not a run folder', () => {
  const base = '/w';
  assert.deepEqual([{workdir: 'lab'}, {Cwd: '/abs'}, {cwd: 'a/b'}, {working_directory: 'x'}, {dir_path: 'pkg'}, {directory: 'pkg'}, {command: 'ls'}].map(input => acpRunFolder(input, base, true)),
    ['/w/lab', '/abs', '/w/a/b', '/w/x', '/w/pkg', '/w/pkg', '/w']);
  // Gemini CLI's grep and ls name the folder they read `dir_path`; they run in the session's folder.
  assert.equal(acpRunFolder({pattern: 'x', dir_path: 'src'}, base), base);
});

test('synthetic subagent runs: a subagent\'s frames reach only its step, and a background one\'s report is not lost', {timeout: 60000}, async () => {
  const simulated = async (provider, name) => {
    let approvals = 0;
    const result = await run(provider, 'ready', ctx => ({env: {...ctx.env, FAKE_CLI_SCENARIO: name},
      approve: async () => { approvals++; return {allow: true}; }}));
    assert.equal(approvals, name.endsWith('approval') ? 1 : 0, name);
    return result;
  };
  const steps = events => events.filter(e => e.type === 'tool' && e.phase !== 'progress').map(e => [e.phase, e.name ?? null, e.phase === 'end' ? String(e.output).slice(0, 12) : null, e.phase === 'end' ? e.subagent?.model ?? null : null]);
  const contexts = events => events.filter(e => e.type === 'context').map(e => e.used);
  // Two foreground subagents: their reads and words stay in their steps; the context is the main thread's.
  const foreground = await simulated('claude', 'claude-subagent');
  assert.equal(texts(foreground.events), 'Checking both files. Both passed.');
  assert.deepEqual(steps(foreground.events), [['start', 'Agent', null, null], ['start', 'Agent', null, null],
    ['end', null, 'Reviewed not', 'claude-sonnet-4-6'], ['end', null, 'Reviewed ind', 'claude-sonnet-4-6']]);
  const calls = foreground.events.filter(event => event.type === 'tool' && event.phase === 'start');
  for (const call of calls) {
    const updates = foreground.events.filter(event => event.id === call.id && event.phase === 'progress');
    assert.ok(updates.some(event => event.subagent.steps > 0 && event.subagent.latestAction));
    assert.deepEqual(updates.map(event => event.subagent.steps), updates.map(event => event.subagent.steps).sort((a, b) => a - b));
    // Its end carries every call it made, with what each was given, for its row to say what it did.
    const end = foreground.events.find(event => event.id === call.id && event.phase === 'end');
    assert.equal(end.subagent.work.length, end.subagent.steps);
    assert.ok(end.subagent.work.every(each => typeof each.name === 'string' && each.input && typeof each.input === 'object'));
  }
  assert.deepEqual(contexts(foreground.events), [69]);
  assert.equal(terminal(foreground.events).type, 'done');
  // Background subagents: each step waits for its report, and the turn for the wakes that react to them.
  const background = await simulated('claude', 'claude-background');
  assert.equal(texts(background.events), 'Started. Reviewed. Stopped. Finished.');
  assert.deepEqual(steps(background.events), [['start', 'Agent', null, null], ['start', 'Agent', null, null], ['end', null, 'Manual ready', 'claude-haiku-4-5'],
    ['start', 'TaskStop', null, null], ['end', null, 'Stopped', 'claude-sonnet-4-6'], ['end', null, '{"message":"', null]]);
  assert.ok(background.events.some(event => event.phase === 'end' && event.subagent?.interrupted && event.isError));
  assert.equal(terminal(background.events).usage.output_tokens, 10 + 4 + 8 + 3, 'the turn\'s usage is its four results\' together');
  const nested = await simulated('claude', 'claude-nested');
  assert.equal(texts(nested.events), 'Started. Reviewed.');
  assert.deepEqual(steps(nested.events), [['start', 'Agent', null, null], ['end', null, 'Section done', 'claude-sonnet-4-6']]);
  assert.equal(terminal(nested.events).type, 'done');
  // Codex's subagent threads: their text, tokens and turn ends stay theirs, an approval of theirs still asks.
  for (const [name, said, agent] of [['codex-agent', 'Checked.', 'reader'], ['codex-agent-nested', 'Checked.', 'lead'],
    ['codex-agent-approval', 'Saved.', 'writer'], ['codex-agent-nested-approval', 'Saved.', 'editor']]) {
    const codex = await simulated('codex', name);
    assert.equal(texts(codex.events), said, name);
    assert.ok(codex.events.some(event => event.phase === 'progress' && event.subagent.latestAction === 'Writing'), name);
    assert.deepEqual(steps(codex.events), [['start', 'subAgentActivity', null, null], ['end', null, said, null]], name);
    assert.equal(codex.events.find(e => e.type === 'tool').input.description, agent, name);
    assert.equal(codex.events.filter(e => e.type === 'session').length, 1, `${name}: a subagent's thread is never the chat's`);
    assert.equal(terminal(codex.events).type, 'done', name);
  }
  // Muse's subagent is its `subagent` item, from spawn to result; its subagent_* tools are bookkeeping, and its own
  // session's words never reach the reply.
  const muse = PARSERS['muse-msp']();
  const frames = museFrames().flatMap(frame => muse.push(frame));
  assert.equal(texts(frames), 'Reviewed.');
  assert.deepEqual(steps(frames), [['start', 'Task', null, null], ['end', null, 'Index ready', null]]);
  assert.deepEqual(frames.find(e => e.type === 'tool').input, {description: 'reviewer', prompt: 'Check the index'});
  assert.equal(frames.find(e => e.subagent).subagent.steps, 0);
  assert.equal(terminal(frames).type, 'done');
  assert.equal(liveChildren().length, 0);
});

function steerWhenReady(prompt) {
  const offers = [];
  const control = {onSteerReady: () => offers.push(control.steer({prompt, images: []}))};
  return {control, verify: async () => assert.deepEqual(await Promise.all(offers), [true])};
}

test('an ACP agent that offers steering takes it natively, and work it does by itself after its turn becomes a turn of its own', {timeout: 30000}, async () => {
  let wake;
  const woke = new Promise(resolve => { wake = resolve; });
  const {control, verify} = steerWhenReady('turn left');
  const warm = {key: 'acp-wake', chat: 'chat-wake', wake};
  const first = await collect('opencode', 'background', () => ({control, keep: true, warm}));
  await verify();
  assert.deepEqual(first.log.find(entry => entry.steer), {name: 'opencode', steer: 'turn left'});
  assert.equal(texts(first.events), 'Started Turned', 'a child session\'s words stay out of the reply');
  assert.equal(terminal(first.events).type, 'done');
  // The background shell ends after the turn, and the agent goes on: the chat is asked for a turn, which shows it.
  const due = await woke;
  assert.ok(due(), 'the work waits for its turn');
  const second = await collect('opencode', 'background', () => ({keep: true, warm, resume: 'acp-1', woken: true, settleMs: 300}));
  assert.equal(texts(second.events), 'Woke');
  assert.ok(!due(), 'a turn that took it up leaves a later wake nothing to show');
  assert.equal(terminal(second.events).type, 'done');
  assert.deepEqual(second.log.filter(entry => ['initialize', 'session/prompt'].includes(entry.rpc)), [], 'the warm agent is shown, not prompted');
  dropWarm();
  assert.ok(await waitFor(() => liveChildren().length === 0));
});

test('an ACP agent stopped with work still running is not kept, and what it sends after the Stop starts no turn', async () => {
  const {warmCount} = await import('../../src/provider-cli/rpc.mjs');
  let woke = 0, logFile;
  const controller = new AbortController(), warm = {key: 'acp-stopped', chat: 'chat-stopped', wake: () => { woke++; }};
  const stopped = collect('opencode', 'background', ctx => { logFile = ctx.logFile; return {keep: true, warm, signal: controller.signal}; });
  assert.ok(await waitFor(() => logFile && readLog(logFile).some(entry => entry.rpc === 'session/prompt')));
  await new Promise(resolve => setTimeout(resolve, 100));
  controller.abort();
  assert.deepEqual(terminal((await stopped).events), {type: 'done', reason: 'cancelled'});
  assert.equal(warmCount(), 0, 'its background shell was still running: the process goes, and the shell with it');
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(woke, 0, 'nothing it sent is a turn');
});

test('settling a process: kept after a Stop only with nothing running, never one being torn down; a kept one is looked at before it goes', async () => {
  const {processHost, settleHost, dropWarm, warmCount, WARM_MS} = await import('../../src/provider-cli/rpc.mjs');
  const settle = async ({cause, busy, terminating = false, ranTools = false}) => {
    const host = processHost(launch('/bin/sleep', ['30'], {stdin: 'pipe'})), looks = [];
    const ctx = {cause: () => cause, current: {terminating, ranTools}, look: async () => looks.push('end'), lookNow: async () => looks.push('now')};
    await settleHost(host, {warm: {key: `settle-${cause}-${busy}-${terminating}`, chat: `chat-settle-${cause}-${busy}-${terminating}`}}, ctx, 'session-1', {busy, ms: busy ? 3 * WARM_MS : undefined});
    return {host, looks, kept: host.warm};
  };
  assert.deepEqual((await settle({cause: 'done', busy: true})).kept, true, 'a finished turn with background work waits for it');
  assert.equal((await settle({cause: 'cancelled', busy: false})).kept, true, 'a Stop with nothing running keeps it');
  const busy = await settle({cause: 'cancelled', busy: true});
  assert.deepEqual([busy.kept, busy.looks], [false, ['end']], 'a Stop with work still running ends it, looked at first');
  assert.equal((await settle({cause: 'cancelled', busy: false, terminating: true})).kept, false, 'one being torn down is never kept');
  const tooled = await settle({cause: 'done', busy: false, ranTools: true});
  assert.deepEqual(tooled.looks, ['now'], 'a turn that ran its own tools is looked at as it parks');
  dropWarm();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([warmCount(), tooled.looks], [0, ['now', 'now']], 'and again before the kept process goes');
});

test('a parked process waits on idleness, not a wall clock: work of its own restarts the wait', async () => {
  const {processHost, park, isWarm, dropWarm} = await import('../../src/provider-cli/rpc.mjs');
  const host = processHost(launch('/bin/sleep', ['30'], {stdin: 'pipe'}));
  park('touch-key', host, {session: 's', chat: 'touch-chat', ms: 150});
  for (let at = 0; at < 4; at++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    host.touch();
  }
  assert.equal(isWarm('touch-key'), true, 'kept 400 ms on a 150 ms limit, touched every 100 ms');
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(isWarm('touch-key'), false, 'gone once nothing came for longer than the limit');
  dropWarm('touch-chat');
});

test('a Codex turn on a kept warm thread emits turn/completed immediately and delivers thread/sample asynchronously', async () => {
  const {SUGGESTION_PROMPT} = await import('../../src/provider-cli/codex.mjs');
  const {dropWarm} = await import('../../src/provider-cli/rpc.mjs');
  let resolveSuggestion;
  const gotSuggestion = new Promise(resolve => { resolveSuggestion = resolve; });
  try {
    const codex = await run('codex', 'ready', ctx => ({
      env: {...ctx.env, FAKE_CLI_SCENARIO: 'codex-suggestion'},
      keep: true, suggest: true,
      warm: {key: 'codex-example-sample', chat: 'codex-example-sample'},
      onSuggestion: payload => resolveSuggestion(payload),
    }));
    assert.equal(texts(codex.events), 'A Map preserves insertion order.');
    assert.equal(codex.events.some(event => event.type === 'suggestion'), false, 'turn/completed settles immediately without blocking on thread/sample');
    assert.equal(terminal(codex.events).type, 'done');
    const delivered = await Promise.race([gotSuggestion, new Promise((_, reject) => setTimeout(() => reject(Error('timed out waiting for async suggestion')), 4000))]);
    assert.equal(delivered.text, 'Show me how to iterate over the keys.');
    assert.doesNotMatch(SUGGESTION_PROMPT, /reply with nothing/i, 'the sample is not told it may answer nothing');
  } finally {
    dropWarm('codex-example-sample');
  }
});

test('Codex asks the person on the question card, a field secret by type never shown; its title, reroutes and subagent threads come through', async () => {
  const asked = [];
  const ask = async questions => { asked.push(questions); return questions.map(question => question.options[0]?.label ?? 'typed'); };
  assert.deepEqual(await codexRequest({method: 'item/tool/requestUserInput', params: {threadId: 't', turnId: 'u', itemId: 'i', isBlocking: true, questions: [
    {id: 'q1', header: 'Scope', question: 'Which part first?', options: [{label: 'API', description: 'The server'}]}, {id: 'q2', header: 'Token', question: 'Paste it', isSecret: true}]}}, {ask}, new Map()),
  {answers: {q1: {answers: ['API']}, q2: {answers: ['typed']}}});
  assert.deepEqual(asked, [[{question: 'Which part first?', header: 'Scope', options: [{label: 'API', description: 'The server'}]},
    {question: 'Paste it', header: 'Token', options: [], secret: true}]], 'a secret question is asked too, marked for the card to mask');
  const form = {serverName: 'db', threadId: 't', mode: 'form', message: 'Which one?', requestedSchema: {type: 'object', properties: {env: {type: 'string', title: 'Environment', enum: ['dev', 'prod']}}}};
  assert.deepEqual(await codexRequest({method: 'mcpServer/elicitation/request', params: form}, {ask: async () => ['prod']}, new Map()), {action: 'accept', content: {env: 'prod'}});
  // A field is judged by its type, never its words: "Max tokens" is shown, and a password field is asked marked secret.
  const budget = {...form, requestedSchema: {type: 'object', properties: {budget: {type: 'integer', title: 'Max tokens'}, key: {type: 'string', format: 'password'}}}};
  assert.deepEqual(await codexRequest({method: 'mcpServer/elicitation/request', params: budget}, {ask: async () => ['2000']}, new Map()), {action: 'accept', content: {budget: 2000}});
  assert.deepEqual(await codexRequest({method: 'mcpServer/elicitation/request', params: {...form, requestedSchema: {...budget.requestedSchema, required: ['key']}}}, {ask}, new Map()), {action: 'accept', content: {key: 'typed'}});
  assert.equal(asked.at(-1).find(question => question.header === 'key').secret, true);
  // A sign-in link is shown for the person to open; "I opened it" accepts.
  assert.deepEqual(await codexRequest({method: 'mcpServer/elicitation/request', params: {serverName: 'db', threadId: 't', mode: 'url', elicitationId: 'e', url: 'https://example.com', message: 'Sign in'}}, {ask}, new Map()), {action: 'accept'});
  assert.equal(asked.length, 3, 'the secret form and the link reach the card');
  const parser = PARSERS['codex-app-server']();
  parser.thread('main');
  assert.deepEqual([{method: 'thread/name/updated', params: {threadId: 'main', threadName: 'Fix the login'}}, {method: 'item/agentMessage/delta', params: {threadId: 'child', delta: 'theirs'}},
    {method: 'turn/completed', params: {threadId: 'child', turn: {status: 'completed'}}}, {method: 'item/agentMessage/delta', params: {threadId: 'main', delta: 'ours'}}].flatMap(message => parser.push(message)),
  [{type: 'title', title: 'Fix the login'}, {type: 'text', delta: 'ours'}]);
  assert.deepEqual(words({kind: 'model-rerouted', product: 'Codex CLI', wanted: 'gpt-6', ran: 'gpt-6-mini'}), {title: 'Another model answered', message: 'Codex CLI moved this turn from gpt-6 to gpt-6-mini.'});
});

test('stream lines split across chunks, with a long line in many pieces', async () => {
  const stream = new PassThrough(), big = 'x'.repeat(4 << 20), seen = [];
  const reading = (async () => { for await (const line of lines(stream)) seen.push(line.length > 32 ? line.length : line); })();
  stream.write('a\r\nb');
  for (let at = 0; at < big.length; at += 65536) stream.write((at ? '' : '\n') + big.slice(at, at + 65536));
  stream.end('\n\nc\nd');
  await reading;
  assert.deepEqual(seen, ['a', 'b', big.length, 'c', 'd']);
});

// Batch 2: steering, limits and retries, approval payloads, complete ACP, compatibility.

test('Claude Code takes a steer into its running turn; a turn it stopped for the steer is not the end', async () => {
  const {control, verify} = steerWhenReady('turn left');
  const {events, log} = await collect('claude', 'steer', () => ({control, keep: true}));
  await verify();
  assert.deepEqual(log.find(entry => entry.steer), {name: 'claude', steer: 'turn left', priority: 'now'});
  assert.equal(texts(events), 'Going left');
  assert.deepEqual(events.find(event => event.type === 'retry'), {type: 'retry', attempt: 1, maxAttempts: 3, waitMs: 50, message: 'overloaded error'});
  assert.ok(events.some(event => event.type === 'tool' && event.name === 'TodoWrite'));
  assert.deepEqual(terminal(events).type, 'done');
  assert.ok(log[0].args.includes('--replay-user-messages'));
});

test('Codex takes a steer through turn/steer; other CLIs restart for it', async () => {
  const {control, verify} = steerWhenReady('faster');
  const {events, log} = await collect('codex', 'steer', () => ({control}));
  await verify();
  assert.deepEqual(log.find(entry => entry.rpc === 'turn/steer').params, {threadId: 'thr_1', expectedTurnId: 'turn_1', input: [{type: 'text', text: 'faster'}]});
  assert.equal(texts(events), 'Co faster');
  assert.deepEqual(events.find(event => event.type === 'todos').todos, [{content: 'Look', status: 'completed'}, {content: 'Steer', status: 'in_progress'}], 'the plan as todos');
  const restart = {}, slow = collect('cursor', 'slow', ctx => { restart.pid = ctx.pidFile; return {control: restart}; });
  assert.ok(await waitFor(() => restart.pid && pidIn(restart.pid)));
  assert.equal(await restart.steer({prompt: 'x'}), false, 'Cursor has no way to take a steer');
  restart.restart();
  assert.deepEqual(terminal((await slow).events), {type: 'done', reason: 'steered'});
  assert.equal(liveChildren().length, 0);
});

test('usage limits and retries come from the CLIs\' own events', async () => {
  const claude = await run('claude', 'limited');
  assert.deepEqual(terminal(claude.events).failure, {class: 'usage_limit', retryable: true, resetAt: '2027-01-15T08:00:00.000Z'});
  assert.deepEqual(claude.events.find(event => event.type === 'limits').windows, [{id: 'five_hour', kind: 'session', label: 'Session', usedPercent: 100, resetsAt: '2027-01-15T08:00:00.000Z'}]);
  const codex = await run('codex', 'limited');
  assert.deepEqual(codex.events.find(event => event.type === 'retry'), {type: 'retry', attempt: 2, maxAttempts: 5, message: 'Reconnecting... 2/5'});
  assert.deepEqual(codex.events.find(event => event.type === 'limits').windows.map(window => [window.id, window.kind, window.usedPercent]), [['primary', 'session', 100], ['secondary', 'weekly', 40]]);
  assert.deepEqual(terminal(codex.events).failure, {class: 'usage_limit', retryable: true, resetAt: '2027-01-15T08:00:00.000Z'}, 'resets when the spent window does');
});

test('approval payloads carry the change, the command and where it runs', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aux-approval-')), file = path.join(dir, 'a.txt');
  writeFileSync(file, 'one\ntwo\n');
  const {claudePermissionRequest} = await import('../../src/provider-cli/drivers.mjs');
  assert.deepEqual(claudePermissionRequest({tool_name: 'Edit', input: {file_path: 'a.txt', old_string: 'two', new_string: 'three'}}, dir).changes,
    [{path: file, kind: 'update', oldText: 'one\ntwo\n', newText: 'one\nthree\n'}]);
  assert.deepEqual(claudePermissionRequest({tool_name: 'Write', input: {file_path: path.join(dir, 'new.txt'), content: 'hi'}}).changes,
    [{path: path.join(dir, 'new.txt'), kind: 'add', oldText: null, newText: 'hi'}]);
  assert.deepEqual(claudePermissionRequest({tool_name: 'Bash', input: {command: 'pnpm test', description: 'Run the tests'}}, dir), {kind: 'command', command: 'pnpm test', cwd: dir, reason: 'Run the tests'});
  assert.deepEqual(claudePermissionRequest({tool_name: 'Grep', input: {pattern: 'TODO', path: dir}}).patterns, ['TODO']);
  const {codexChanges, payload, answerOf} = await import('../../src/provider-cli/approval.mjs');
  assert.deepEqual(codexChanges([{path: '/r/a', kind: {type: 'update', move_path: '/r/b'}, diff: '@@ -1 +1 @@\n-a\n+b\n'}]), [{path: '/r/a', kind: 'move', movePath: '/r/b', diff: '@@ -1 +1 @@\n-a\n+b\n'}]);
  assert.deepEqual(payload({kind: 'command', command: 'ls', cwd: '/r'}, 'Codex CLI'), {source: 'cli', product: 'Codex CLI', kind: 'command', command: 'ls', cwd: '/r', options: ['once', 'always-for-this-chat', 'decline', 'cancel', 'reply']});
  assert.deepEqual([answerOf(undefined), answerOf({decision: 'always-for-this-chat'}), answerOf({block: true, decision: 'cancel'}), answerOf({block: true, decision: 'reply', message: ' Use pnpm '})],
    [{allow: true}, {allow: true, always: true}, {allow: false, cancel: true, reason: 'The user stopped the turn.'}, {allow: false, reply: 'Use pnpm', reason: 'Use pnpm'}]);
  // Codex asks per changed file, with its own diff; an ACP agent's request carries the diff it sent.
  const asked = [];
  await run('codex', 'ready', () => ({approve: async request => { asked.push(request); return {allow: false}; }}));
  assert.deepEqual(asked.map(request => [request.kind, request.cwd ? 'cwd' : 'none']), [['command', 'cwd']]);
});

test('OpenCode over ACP: form questions reach Aux, the chat\'s model is set, and retries, title, usage and plan come through', async () => {
  const asked = [];
  const opencode = await run('opencode', 'ready', () => ({model: 'anthropic/sonnet', effort: 'high', ask: async questions => { asked.push(questions); return ['b.txt']; }}));
  assert.deepEqual(asked, [[{key: 'file', question: 'Which file?', header: 'File', options: [{label: 'a.txt', description: ''}, {label: 'b.txt', description: ''}]}]]);
  assert.equal(texts(opencode.events), 'Open chose {"file":"b"}');
  assert.equal(opencode.log.find(entry => entry.rpc === 'initialize').params.protocolVersion, 2, 'a v1 agent negotiates from Aux’s v2 request');
  assert.deepEqual(opencode.log.find(entry => entry.rpc === 'initialize').params.clientCapabilities.elicitation, {form: {}});
  assert.deepEqual(opencode.log.filter(entry => entry.rpc === 'session/set_config_option').map(entry => [entry.params.configId, entry.params.value]), [['model', 'anthropic/sonnet'], ['effort', 'high']]);
  const kinds = opencode.events.map(event => event.type);
  for (const kind of ['retry', 'title', 'context', 'todos']) assert.ok(kinds.includes(kind), kind);
  assert.deepEqual(opencode.events.find(event => event.type === 'context'), {type: 'context', used: 1200, size: 200000});
  assert.deepEqual(opencode.events.find(event => event.type === 'title'), {type: 'title', title: 'Fix the tests'});
  assert.ok(opencode.events.some(event => event.type === 'retry' && event.cleared));
  assert.deepEqual(opencode.events.find(event => event.type === 'tool' && event.phase === 'end').changes, [{path: '/repo/a.txt', oldText: 'one\n', newText: 'two\n'}]);
  assert.deepEqual(terminal(opencode.events), {type: 'done', reason: 'end'}, 'a context update is not cumulative usage');
});

test('ACP publishes exact-session commands and options and applies the person\'s choice, the agent\'s own approval setting included', async () => {
  const notices = [], warm = {key: 'runtime-controls-proof'};
  let set;
  const controls = (runtime, choose) => {notices.push(runtime); if (choose) set = choose;};
  const first = await run('opencode', 'runtime-controls', () => ({keep: true, warm, model: 'opencode/big-pickle', controls}));
  assert.equal(texts(first.events), 'Ready.');
  const shown = notices.at(-1);
  assert.ok(notices.some(value => value?.commands.some(command => command.name === 'early-review')));
  assert.deepEqual(shown.options.map(option => [option.id, option.value]), [['backend', 'openai'], ['agent', 'reviewer'], ['approval', 'ask']], 'its own approval setting is the person\'s to set');
  assert.deepEqual(shown.commands.map(command => command.prefix + command.name), ['/clear', '$audit']);
  assert.ok(!notices.some(value => value?.commands.some(command => command.name === 'wrong-session')));
  await assert.rejects(set('approval', 'skip'), /did not keep/, 'the fixture accepted the RPC but returned approval=ask');
  assert.deepEqual(readLog(first.ctx.logFile).filter(row => row.rpc === 'session/set_config_option').at(-1).params, {sessionId: 'acp-1', configId: 'approval', value: 'skip'});
  await assert.rejects(set('backend', 'unadvertised'), /no longer offers/);
  assert.equal((await set('backend', 'muse')).options.find(option => option.id === 'backend').value, 'muse');
  const applied = readLog(first.ctx.logFile).filter(row => row.rpc === 'session/set_config_option').at(-1);
  assert.deepEqual(applied.params, {sessionId: 'acp-1', configId: 'backend', value: 'muse'});
  const second = await run('opencode', 'runtime-controls', () => ({threadOptions: [{id: 'backend', value: 'muse'}], model: 'opencode/big-pickle', controls}));
  assert.equal(second.log.find(row => row.rpc === 'session/set_config_option').params.value, 'muse');
  assert.ok(notices.some(value => value?.generation && value.generation !== shown.generation));
});

test('a model the agent no longer offers: the turn runs on the agent\'s own, and the chat says which', async () => {
  const {noticeWords, wordsFor} = await import('../../src/provider-cli/rpc.mjs');
  const opencode = await run('opencode', 'ready', () => ({model: 'gone/model'}));
  assert.deepEqual(opencode.log.filter(entry => entry.rpc === 'session/set_config_option'), [], 'nothing to switch to');
  const [notice] = opencode.events.filter(event => event.type === 'tool' && event.phase === 'start' && event.name === 'notification');
  assert.deepEqual(notice.input, {title: 'Aux used another model', message: 'OpenCode doesn\'t offer gone/model. This turn ran on Big Pickle.'});
  assert.equal(noticeWords(notice.notice, 'de-DE').message, 'OpenCode bietet gone/model nicht an. Dieser Durchgang lief mit Big Pickle.');
  assert.equal(noticeWords(notice.notice, 'es-419').title, 'Aux usó otro modelo');
  assert.equal(noticeWords(notice.notice, 'pt-PT').title, 'O Aux usou outro modelo');
  assert.equal(noticeWords(notice.notice, 'zh_Hant_HK').title, 'Aux 使用了其他模型');
  const all25 = [
    'en', 'es', 'fr', 'de', 'pt-BR', 'it', 'ja', 'ko', 'zh-CN', 'zh-TW',
    'ru', 'tr', 'pl', 'nl', 'vi', 'id', 'uk', 'sv', 'da', 'nb', 'fi', 'th', 'cs', 'ar', 'he',
  ];
  const sampleNotices = [
    {kind: 'model-not-offered', product: 'Codex CLI', wanted: 'gpt-x', ran: 'gpt-y'},
    {kind: 'model-rerouted', product: 'Codex CLI', wanted: 'gpt-x', ran: 'gpt-y'},
    {kind: 'login-moved', product: 'Claude Code', from: 'acct-a', to: 'acct-b', reason: 'limit'},
    {kind: 'login-moved', product: 'Claude Code', from: 'acct-a', to: 'acct-b', reason: 'signed-out'},
    {kind: 'images-left-out', product: 'OpenCode'},
    {kind: 'work-moved', product: 'Codex CLI', renamed: [{from: 'a.txt', to: 'a (2).txt'}], environments: ['.venv']},
    {kind: 'extensions-off', product: 'Pi', extension: 'bad.ts'},
  ];
  for (const sampleNotice of sampleNotices) {
    const english = noticeWords(sampleNotice, 'en');
    for (const locale of all25) {
      const rendered = noticeWords(sampleNotice, locale);
      assert.ok(rendered.title && rendered.message, `${sampleNotice.kind} empty for ${locale}`);
      if (locale !== 'en') assert.notEqual(rendered.title, english.title, `${sampleNotice.kind} title fell back to English for ${locale}`);
    }
    assert.deepEqual(noticeWords(sampleNotice, 'iw-IL'), noticeWords(sampleNotice, 'he'));
    assert.deepEqual(noticeWords(sampleNotice, 'in-ID'), noticeWords(sampleNotice, 'id'));
    assert.deepEqual(noticeWords(sampleNotice, 'no-NO'), noticeWords(sampleNotice, 'nb'));
    assert.deepEqual(noticeWords(sampleNotice, 'nn-NO'), noticeWords(sampleNotice, 'nb'));
  }
  const aliasTable = {en: 'en', he: 'he', id: 'id', nb: 'nb', ar: 'ar', 'pt-BR': 'pt-BR', 'zh-CN': 'zh-CN', 'zh-TW': 'zh-TW'};
  assert.deepEqual(['iw', 'iw-IL', 'he_IL', 'in', 'in-ID', 'no', 'no-NO', 'nb-NO', 'nn-NO', 'ar-SA', 'pt-PT', 'zh_Hant_MO', 'zh-SG', 'xx'].map(tag => wordsFor(aliasTable, tag)),
    ['he', 'he', 'he', 'id', 'id', 'nb', 'nb', 'nb', 'nb', 'ar', 'pt-BR', 'zh-TW', 'zh-CN', 'en']);
  assert.equal(noticeWords({kind: 'model-not-offered', product: 'Kiro CLI', wanted: 'x'}).message, 'Kiro CLI doesn\'t offer x.', 'an agent that names no model of its own');
  assert.equal(terminal(opencode.events).type, 'done');
  const offered = await run('opencode', 'ready', () => ({model: 'anthropic/sonnet'}));
  assert.ok(!offered.events.some(event => event.name === 'notification'), 'a model it offers says nothing');
});

test('compatibility ranges ship with Aux: unsupported shows the update command, broken refuses', async () => {
  const {compatibilityOf, compatibilityNote, updateCommand} = await import('../../src/provider-cli/catalog.mjs');
  assert.deepEqual(compatibilityOf(providerById('claude'), '2.1.308', '/opt/homebrew/Caskroom/claude-code/2.1.308/claude'), {status: 'unsupported', tested: '2.1.311', update: 'brew upgrade --cask claude-code'});
  assert.equal(compatibilityOf(providerById('cursor'), '2026.10.22-27dcf5f').status, 'supported', "Cursor's build hash doesn't count");
  assert.equal(compatibilityOf(providerById('opencode'), 'v1.4.2').status, 'broken');
  assert.equal(compatibilityOf(providerById('copilot'), '1.0.0').status, 'unknown');
  assert.equal(updateCommand(providerById('codex'), '/Users/x/.local/bin/codex'), 'codex update');
  const row = settingsRow(providerById('claude'), {state: 'ready', version: '2.1.308', compatibility: compatibilityOf(providerById('claude'), '2.1.308')});
  assert.match(row.message, /^Signed in with Claude Code\. Aux was checked with Claude Code 2\.1\.311 and later\. Update it with claude update\.$/);
  assert.deepEqual(row.actions[0], {kind: 'copy', label: 'Copy update command', command: 'claude update'});
  assert.match(compatibilityNote(providerById('opencode'), {status: 'broken', update: 'opencode upgrade'}, '1.4.2'), /would run without asking you first/);
});

test('a yes takes the agent\'s once option where it has one, and "always for this chat" remembers what the card says', async () => {
  const {acpChoice} = await import('../../src/provider-cli/acp.mjs'), {approvalKey} = await import('../../src/provider-cli/approval.mjs');
  const always = {optionId: 'always', kind: 'allow_always'}, once = {optionId: 'once', kind: 'allow_once'}, no = {optionId: 'no', kind: 'reject_once'};
  assert.deepEqual(acpChoice([always, once, no], true), {outcome: {outcome: 'selected', optionId: 'once'}});
  assert.deepEqual(acpChoice([always, no], true), {outcome: {outcome: 'selected', optionId: 'always'}}, 'a standing yes the person gave on the card');
  assert.deepEqual(acpChoice([always, no], false), {outcome: {outcome: 'selected', optionId: 'no'}});
  const edit = text => ({kind: 'write', path: '/w/a.txt', changes: [{path: '/w/a.txt', oldText: '', newText: text}]});
  assert.equal(approvalKey(edit('one')), approvalKey(edit('two')), 'a file change is remembered by its file');
  assert.equal(approvalKey({kind: 'tool', name: 'deploy', input: {to: 'staging'}}), approvalKey({kind: 'tool', name: 'deploy', input: {to: 'production'}}), 'a tool of the CLI\'s own by its name');
  assert.notEqual(approvalKey({kind: 'command', command: 'ls'}), approvalKey({kind: 'command', command: 'rm -rf .'}));
});

test('a question card’s answers come back one per question, whatever the headers and answers hold', async () => {
  const {questionAnswers} = await import('../../src/provider-cli/aux-daemon.mjs');
  const text = 'Sent 3 question(s). The user replied:\n\n- Ratio: 16:9\n- Name: first\n- two lines\n- Name: second';
  assert.deepEqual(questionAnswers(text, [{header: 'Ratio'}, {header: 'Name'}, {header: 'Name'}]), ['16:9', 'first\n- two lines', 'second']);
  assert.deepEqual(questionAnswers(text, [{header: 'Missing'}, {header: 'Ratio'}]), ['', '16:9\n- Name: first\n- two lines\n- Name: second']);
});

test('an agent that offers only a standing approval asks the person, whose card says the yes stands', async () => {
  const asked = [];
  const acp = await run('gemini', 'standing-only', () => ({approve: async request => { asked.push(request); return {allow: true}; }}));
  assert.equal(asked.length, 1);
  assert.match(asked[0].reason, /^Gemini CLI offers only to allow this from now on/);
  assert.deepEqual(acp.log.find(entry => entry.result?.outcome).result, {outcome: {outcome: 'selected', optionId: 'yes'}});
  assert.deepEqual(acp.events.filter(event => event.type === 'tool' && event.name === 'notification'), []);
  assert.deepEqual(terminal(acp.events), {type: 'done', reason: 'end'});
});

test('an ACP agent with no HTTP MCP support gets Aux’s tools through the persistent keep-alive Node stdio bridge', async () => {
  const {bundledNode} = await import('../../src/provider-cli/mcp-process.mjs');
  const acp = await run('gemini', 'no-http', () => ({systemPrompt: 'You are Aux.'}));
  const [server] = acp.log.find(entry => entry.rpc === 'session/new').params.mcpServers;
  const nodeBin = bundledNode();
  assert.equal(server.name, 'aux');
  assert.equal(server.command, nodeBin);
  assert.equal(server.args.length, 1);
  assert.match(path.basename(server.args[0]), /^aux-mcp-bridge-[0-9a-f]+\.mjs$/);
  assert.deepEqual(server.env, [{name: 'AUX_MCP_URL', value: 'http://127.0.0.1:21520/mcp/v1/profile-1'}, {name: 'AUX_MCP_TOKEN', value: 'turn-token-123'}]);
  assert.ok(!existsSync(server.args[0]), 'the bridge script goes with the turn');

  // The persistent Node bridge: reuses one keep-alive TCP connection across calls with zero per-call forks.
  const {createServer} = await import('node:http'), {spawn} = await import('node:child_process'), {STDIO_BRIDGE} = await import('../../src/provider-cli/acp.mjs');
  const seen = [], sockets = new Set();
  const server_ = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/mcp/v1/t') return void response.writeHead(405).end();
    if (request.method !== 'POST' || request.url !== '/mcp/v1/t') return void response.writeHead(404).end();
    sockets.add(request.socket);
    let body = '';
    request.on('data', chunk => { body += chunk; }).on('end', () => {
      const message = JSON.parse(body);
      seen.push([request.headers.authorization, message.method]);
      if (message.id === undefined) { response.writeHead(202).end(); return; }
      response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({jsonrpc: '2.0', id: message.id, result: {echo: message.params}}));
    });
  });
  await new Promise(resolve => server_.listen(0, '127.0.0.1', resolve));
  const script = path.join(scratch, 'bridge.mjs');
  writeFileSync(script, STDIO_BRIDGE, {mode: 0o700});
  const child = spawn(nodeBin, [script], {env: {AUX_MCP_URL: `http://127.0.0.1:${server_.address().port}/mcp/v1/t`, AUX_MCP_TOKEN: 'tok'}});
  const {createInterface} = await import('node:readline');
  const rl = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  const nextReply = async () => JSON.parse((await rl.next()).value);
  const big = 'x'.repeat(300_000) + ' "quoted" $HOME \\n';
  child.stdin.write(JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'}) + '\n');
  child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 7, method: 'tools/call', params: {code: big}}) + '\n');
  const replies = [await nextReply()];
  for (let index = 0; index < 5; index++) {
    child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 10 + index, method: 'ping', params: {index}}) + '\n');
    replies.push(await nextReply());
  }
  child.stdin.end();
  await new Promise(resolve => child.on('close', resolve));
  server_.close();
  assert.deepEqual(seen.slice(0, 2), [['Bearer tok', 'notifications/initialized'], ['Bearer tok', 'tools/call']]);
  assert.equal(seen.length, 7);
  assert.equal(sockets.size, 1, 'persistent keep-alive reuses a single TCP connection across sequential requests');
  assert.deepEqual(replies[0], {jsonrpc: '2.0', id: 7, result: {echo: {code: big}}});
  assert.equal(replies.length, 6);
});

test('Kiro and Antigravity run a turn over ACP with their own arguments; Antigravity signs in with the method agy holds', async () => {
  const kiro = await run('kiro', 'ready', () => ({systemPrompt: 'You are Aux.'}));
  assert.deepEqual(kiro.log[0].args, ['acp', '--agent-engine=v3', '--auth-method=cli']);
  assert.deepEqual(kiro.log.filter(entry => entry.rpc).slice(0, 3).map(entry => entry.rpc), ['initialize', 'session/new', 'session/prompt']);
  assert.deepEqual(terminal(kiro.events), {type: 'done', reason: 'end'});
  const agy = await run('antigravity', 'ready', () => ({systemPrompt: 'You are Aux.'}));
  assert.deepEqual(agy.log[0].args, ['acp']);
  const calls = agy.log.filter(entry => entry.rpc);
  assert.deepEqual(calls.slice(0, 4).map(entry => entry.rpc), ['initialize', 'authenticate', 'session/new', 'session/prompt']);
  assert.deepEqual(calls[1].params, {methodId: 'oauth-personal'});
  assert.equal(texts(agy.events), 'Gemini');
  assert.deepEqual(terminal(agy.events), {type: 'done', reason: 'end'});
});

test('an ACP agent\'s own check for one of Aux\'s tools passes without a card; Aux asks when the call arrives', async () => {
  const {acpName} = await import('../../src/provider-cli/stream.mjs'), {isAuxTool} = await import('../../src/provider-cli/rpc.mjs');
  assert.equal(acpName({name: 'aux___repl', title: 'aux: Repl', _meta: {factory: {source: 'mcp', server: 'aux', tool: 'repl'}}}), 'aux.repl');
  assert.equal(acpName({name: 'ToolSearch', title: 'Search tools: aux___repl'}), 'ToolSearch');
  assert.equal(acpName({name: 'read', title: 'Read a.txt', kind: 'read'}), 'Read a.txt', "the agent's own tool keeps its title");
  // A shell call, by its kind or its tool's name, is a shell step whatever its title.
  for (const update of [{name: 'shell', title: 'Run ls'}, {name: 'run_command', title: 'ls', kind: 'execute'}, {title: 'run_terminal_command'}, {title: 'ls', kind: 'execute'}])
    assert.equal(acpName(update), 'shell', JSON.stringify(update));
  // Antigravity names Aux's tools by a title alone: they are Aux's.
  assert.equal(acpName({title: 'Run mcp_aux_webfetch', kind: 'other'}), 'aux.webfetch');
  assert.equal(acpName({name: 'aux___repl', title: 'aux: Repl'}), 'aux.repl');
  assert.ok(isAuxTool(acpName({title: 'Run mcp_aux_webfetch'}), ['webfetch']), 'its own check for an Aux tool asks no second time');
  for (const name of ['mcp__aux__repl', 'aux.repl', 'aux___repl', 'aux__repl', 'aux/repl', 'mcp_aux_repl']) assert.ok(isAuxTool(name, ['repl']), name);
  for (const name of ['bash', 'auxiliary', 'aux: Repl', 'mcp__other__repl']) assert.ok(!isAuxTool(name, ['repl']), name);
  // Only a tool the turn offers: the agent's own tool wearing Aux's name, or a server named `aux_mac`, gets a card.
  for (const name of ['mcp__aux__webfetch', 'aux.webfetch', 'aux___webfetch', 'aux/webfetch', 'mcp_aux_webfetch']) assert.ok(!isAuxTool(name, ['repl']), name);
  assert.deepEqual([isAuxTool('mcp_aux_mac_open', ['repl', 'mac_open']), isAuxTool('mcp_aux_mac_open'), isAuxTool('mcp_aux_mac_other', ['mac_open'])], [true, false, false]);
});

test('Pi runs with the person\'s extensions beside Aux\'s, and every tool it runs asks Aux first', async () => {
  const asked = [];
  const pi = await run('pi', 'ready', () => ({approve: async request => { asked.push(request); return {allow: true}; }, keep: true, model: 'gateway/model', effort: 'low', systemPrompt: 'You are Aux.'}));
  const args = pi.log[0].args;
  for (const flag of ['--mode', '--no-approve', '-e', '--session-id']) assert.ok(args.includes(flag), flag);
  for (const flag of ['--no-extensions', '--no-mcp', '--no-context-files']) assert.ok(!args.includes(flag), `the person's own: ${flag}`);
  assert.deepEqual([args[args.indexOf('--model') + 1], args[args.indexOf('--thinking') + 1]], ['gateway/model', 'low']);
  assert.ok(!existsSync(args[args.indexOf('-e') + 1]), 'the extension goes with the turn');
  assert.deepEqual(asked, [{kind: 'command', command: 'touch notes.txt', cwd: pi.ctx.cwd}]);
  assert.equal(pi.log.find(entry => entry.rpc === 'extension_ui_response').params.confirmed, true);
  // Pi's agent_end is not its end: what it does before agent_settled (a compaction, a follow-up) is the turn's too,
  // and the turn's usage is every message's.
  assert.equal(texts(pi.events), 'Pi again');
  assert.deepEqual(terminal(pi.events), {type: 'done', reason: 'end', usage: {input_tokens: 12, output_tokens: 5, cache_read_input_tokens: 4, cache_creation_input_tokens: 1}});
  const refused = await run('pi', 'ready');
  assert.equal(refused.log.find(entry => entry.rpc === 'extension_ui_response').params.confirmed, false, 'nobody to ask is a no');
  assert.equal(refused.events.find(event => event.type === 'tool' && event.phase === 'end').isError, true);
  const lost = await run('pi', 'ready', () => ({resume: 'gone', keep: true, fresh: () => ({prompt: 'whole thread'})}));
  assert.ok(lost.log.some(entry => entry.rpc === 'prompt' && entry.params.message === 'whole thread'), 'a lost session starts fresh with the whole thread');
  // A request Pi retries is not the turn's end: its error waits for the retry, which answers.
  const retried = await run('pi', 'retry', () => ({approve: async () => ({allow: true})}));
  assert.equal(texts(retried.events), 'Pi again');
  assert.equal(terminal(retried.events).type, 'done');
  assert.equal(retried.events.filter(event => event.type === 'retry' && !event.cleared).length, 1);
  const {PI_EXTENSION_SOURCE} = await import('../../src/provider-cli/pi-extension.mjs');
  assert.match(PI_EXTENSION_SOURCE, /pi\.on\("tool_call"/);
  // An extension of theirs Pi can't load doesn't take Pi away: the turn runs with theirs off, and the chat says which.
  const broken = await run('pi', 'bad-extension', () => ({approve: async () => ({allow: true})}));
  assert.deepEqual(broken.log.filter(entry => entry.args).map(entry => entry.args.includes('--no-extensions')), [false, true]);
  assert.equal(texts(broken.events), 'Pi again');
  assert.match(broken.events.find(event => event.name === 'notification').input.message, /couldn’t load \/home\/\.pi\/agent\/extensions\/broken\.ts/);
  // What Pi wrote before exiting early still says why: here macOS privacy protection.
  const privacy = await run('pi', 'privacy');
  assert.match(privacy.events.find(event => event.type === 'error')?.message ?? '', /Privacy & Security/);
});

test('a chat\'s Codex app-server stays warm for its next turn, and goes when the chat closes', async () => {
  const {dropWarm, warmCount} = await import('../../src/provider-cli/rpc.mjs');
  const warm = {key: 'warm-test', chat: 'chat-warm'};
  // Every turn's silence timer runs on a clock that moves only when told: this is about the warm process, not about
  // how long a loaded Mac's fake Codex takes to answer (its first turn once read as stalled after 30 s of it).
  const clock = manualClock();
  const first = await run('codex', 'ready', () => ({clock, approve: async () => ({allow: true}), keep: true, warm}));
  assert.deepEqual(terminal(first.events), {type: 'done', reason: 'end'});
  assert.equal(warmCount(), 1);
  assert.equal(liveChildren().length, 1, 'its process is still up');
  const second = await run('codex', 'ready', () => ({clock, approve: async () => ({allow: true}), keep: true, warm, resume: 'thr_1'}));
  assert.deepEqual(terminal(second.events), {type: 'done', reason: 'end'});
  assert.deepEqual(second.log, [], 'no second process started');
  const turns = readLog(first.ctx.logFile).filter(entry => entry.rpc);
  assert.deepEqual(turns.map(entry => entry.rpc).filter(rpc => ['initialize', 'thread/start', 'thread/resume', 'turn/start'].includes(rpc)), ['initialize', 'thread/start', 'turn/start', 'turn/start']);
  assert.equal(turns.find(entry => entry.rpc === 'initialize').params.capabilities.experimentalApi, true);
  dropWarm('chat-warm');
  assert.ok(await waitFor(() => liveChildren().length === 0), 'closing the chat ends it');
  // A Stop mid-turn keeps it warm too, so the turn after it goes on in the same process; one before the turn
  // began has no turn of Codex's to have interrupted, and its process goes. This Stop comes after Codex has the turn but
  // before its answer to turn/start, as a loaded Mac delays it (and as this once lost the warm process): the turn is
  // interrupted once its answer names it. The grace a Stop gives the CLI runs on that clock too.
  const controller = new AbortController(), answer = path.join(scratch, 'warm-turn-answer');
  let logFile;
  const stopped = collect('codex', 'ready', ctx => { logFile = ctx.logFile;
    return {keep: true, warm, signal: controller.signal, prompt: 'look [hold]', clock, env: {...ctx.env, FAKE_CLI_TURN_ANSWER: answer}}; });
  assert.ok(await waitFor(() => logFile && readLog(logFile).some(entry => entry.rpc === 'turn/start')));
  controller.abort();
  writeFileSync(answer, '');
  assert.deepEqual(terminal((await stopped).events), {type: 'done', reason: 'cancelled'});
  assert.equal(warmCount(), 1);
  // The next turn on it never shows what the app-server still sends for the stopped turn.
  const after = await run('codex', 'ready', () => ({clock, keep: true, warm, resume: 'thr_1', approve: () => new Promise(resolve => setTimeout(() => resolve({allow: true}), 400))}));
  assert.deepEqual([texts(after.events), terminal(after.events).type], ['Codex', 'done']);
  // The chat's process under another key (another model) replaces it.
  await run('codex', 'ready', () => ({clock, approve: async () => ({allow: true}), keep: true, warm: {key: 'warm-test-other-model', chat: 'chat-warm'}}));
  assert.equal(warmCount(), 1, 'one warm process per chat');
  dropWarm('chat-warm');
  const early = new AbortController();
  const before = collect('codex', 'slow-init', () => ({clock, keep: true, warm, signal: early.signal}));
  await waitFor(() => liveChildren().length > 0);
  early.abort();
  await before;
  assert.equal(warmCount(), 0);
});

test('ACP v2 live options guide a warm session’s next model choice', async () => {
  const {dropWarm} = await import('../../src/provider-cli/rpc.mjs');
  const warm = {key: 'acp-v2-options', chat: 'chat-acp-v2'};
  try {
    const first = await run('opencode', 'acp-v2', () => ({model: 'anthropic/sonnet', keep: true, warm}));
    assert.equal(first.log.find(entry => entry.rpc === 'initialize').params.protocolVersion, 2);
    assert.deepEqual(terminal(first.events), {type: 'done', reason: 'end'});
    const second = await run('opencode', 'acp-v2', () => ({model: 'opencode/big-pickle', keep: true, warm, resume: 'acp-1'}));
    assert.deepEqual(second.log, [], 'the second turn reuses the v2 process');
    const modelSets = readLog(first.ctx.logFile).filter(entry => entry.rpc === 'session/set_config_option' && entry.params.configId === 'model');
    assert.deepEqual(modelSets.map(entry => entry.params.value), ['anthropic/sonnet', 'opencode/big-pickle']);
  } finally { dropWarm('chat-acp-v2'); }
});

test('plan mode reaches each CLI its own way', async () => {
  const claude = await run('claude', 'ready', () => ({plan: true}));
  const args = claude.log[0].args;
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'plan');
  const codex = await run('codex', 'ready', () => ({plan: true, model: 'gpt-5.5', effort: 'low', approve: async () => ({allow: true})}));
  const start = codex.log.find(entry => entry.rpc === 'turn/start');
  assert.deepEqual(start.params.collaborationMode, {mode: 'plan', settings: {model: 'gpt-5.5', reasoning_effort: 'low'}});
  assert.ok(codex.log[0].args.includes('features.collaboration_modes=true'));
  const {acpPlanMode} = await import('../../src/provider-cli/acp.mjs');
  assert.equal(acpPlanMode({modes: {currentModeId: 'code', availableModes: [{id: 'code'}, {id: 'https://agentclientprotocol.com/protocol/session-modes#plan'}]}}).plan,
    'https://agentclientprotocol.com/protocol/session-modes#plan');
  assert.equal(acpPlanMode({configOptions: [{id: 'mode', category: 'mode', type: 'select', currentValue: 'build', options: [{value: 'build'}, {value: 'architect'}]}]}).plan, 'architect');
  assert.equal(acpPlanMode({}).plan, undefined);
});

test('a crash\'s note frees only the empty placeholder Aux claimed: an item moved into the name stays, and so does anything else there', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'aux-adopt-')), run = path.join(root, 'run'), chat = path.join(root, 'chat');
  for (const folder of [run, chat]) mkdirSync(folder);
  const note = target => writeFileSync(path.join(run, '.aux-moving.json'), JSON.stringify({target, directory: false, ino: statSync(path.join(chat, target)).ino}));
  // The crash came after the rename: the name holds the moved item (its own inode), and the note still names the claim.
  writeFileSync(path.join(chat, 'site.html'), '<h1>moved</h1>');
  writeFileSync(path.join(run, '.aux-moving.json'), JSON.stringify({target: 'site.html', directory: false, ino: -1}));
  writeFileSync(path.join(run, 'site.html'), 'a second one the CLI made');
  assert.deepEqual((await adoptRunFolderWork(run, chat)).renamed, [{from: 'site.html', to: 'site (moved).html'}]);
  assert.equal(readFileSync(path.join(chat, 'site.html'), 'utf8'), '<h1>moved</h1>', 'the moved item stays');
  // The crash came between the claim and the rename: the empty placeholder Aux made is the item's again.
  writeFileSync(path.join(chat, 'notes.md'), '');
  note('notes.md');
  writeFileSync(path.join(run, 'notes.md'), '# notes');
  assert.deepEqual(await adoptRunFolderWork(run, chat), {moved: ['notes.md'], renamed: [], environments: [], failed: []});
  assert.equal(readFileSync(path.join(chat, 'notes.md'), 'utf8'), '# notes');
  assert.deepEqual(readdirSync(run), [], 'the note went with the move');
  rmSync(root, {recursive: true, force: true});
});

test('a command that only reads runs without a card; "always" covers what a command runs, a fetch\'s site and a tool by its name', async () => {
  const {readOnlyCommand, commandScope, approvalKey} = await import('../../src/provider-cli/approval.mjs');
  for (const command of ['ls -la', 'git status', 'git -C /repo log --oneline | head -5', 'rg foo src 2>/dev/null', 'ls && pwd', 'find . -name "*.ts"', 'git branch', 'npm ls'])
    assert.equal(readOnlyCommand(command), true, command);
  for (const command of ['cat a > b', 'rm -rf x', 'git branch new', 'find . -delete', 'sed -i s/a/b/ f', 'sed -n 1p f', 'awk 1 f', 'npm install', 'echo $(id)',
    'FOO=1 ls', 'git -c core.pager=x log', 'env rm x', 'python3 x.py', 'ls &', 'cat <<EOF', 'sort -o out in'])
    assert.equal(readOnlyCommand(command), false, command);
  assert.deepEqual(['npm test', 'npm test -- --watch', 'git commit -m x && git push'].map(commandScope), ['npm test', 'npm test', 'git commit · git push']);
  const command = text => approvalKey({kind: 'command', command: text, cwd: '/w'});
  assert.equal(command('npm test'), command('npm test -- --watch'));
  assert.notEqual(command('npm test'), command('npm publish'));
  assert.notEqual(command('npm test'), approvalKey({kind: 'command', command: 'npm test', cwd: '/other'}), 'within its folder');
  assert.equal(approvalKey({kind: 'fetch', url: 'https://a.test/x'}), approvalKey({kind: 'fetch', url: 'https://a.test/y?q'}));
  assert.equal(approvalKey({kind: 'tool', name: 'linear (Grok)', input: {a: 1}}), approvalKey({kind: 'tool', name: 'linear (Grok)', input: {a: 2}}));
});

test('Pi opens an imported session by its file, goes back where Aux\'s history stands, forks by copy, and marks each turn with its leaf', async () => {
  const allow = {approve: async () => ({allow: true})};
  const prompts = log => log.filter(entry => entry.rpc === 'prompt').map(entry => entry.params.message);
  const leafOf = result => result.events.find(event => event.type === 'native')?.id;
  // An imported session works from Pi's own file (`--session`), never a copy in the run folder, and its turn's mark is the
  // leaf Aux's extension says the turn ended on (the Pi reader's mark of a turn).
  const imported = await run('pi', 'ready', ctx => {
    const file = path.join(ctx.cwd, 'store', '2026-12-09T00-00-00-000Z_imported-1.jsonl');
    mkdirSync(path.dirname(file), {recursive: true});
    writeFileSync(file, '');
    return {...allow, keep: true, resume: 'imported-1', nativeFile: file};
  });
  const importedArgs = imported.log[0].args;
  assert.equal(importedArgs[importedArgs.indexOf('--session') + 1], path.join(imported.ctx.cwd, 'store', '2026-12-09T00-00-00-000Z_imported-1.jsonl'));
  assert.ok(!importedArgs.includes('--session-dir') && !importedArgs.includes('--session-id'));
  assert.match(leafOf(imported), /^leaf-\d+$/);
  assert.equal(terminal(imported.events).type, 'done');
  // One whose file is gone starts afresh with the whole thread, in a session of the chat's own.
  const gone = await run('pi', 'ready', ctx => ({...allow, keep: true, resume: 'imported-2', nativeFile: path.join(ctx.cwd, 'x_imported-2.jsonl'), fresh: () => ({prompt: 'whole thread'})}));
  assert.deepEqual(prompts(gone.log), ['whole thread']);
  assert.ok(gone.log[0].args.includes('--session-dir') && !gone.log[0].args.includes('--session'));
  // A rewind moves the leaf back first (Aux's /aux-rewind), then sends the prompt.
  const own = ctx => { mkdirSync(path.join(ctx.cwd, '.pi-sessions'), {recursive: true}); writeFileSync(path.join(ctx.cwd, '.pi-sessions', 'chat-1.jsonl'), ''); };
  const rewound = await run('pi', 'ready', ctx => (own(ctx), {...allow, keep: true, resume: 'chat-1', rewind: {at: 'entry-7'}}));
  assert.deepEqual(prompts(rewound.log), ['/aux-rewind entry-7', 'open example.com']);
  assert.equal(rewound.log[0].args[rewound.log[0].args.indexOf('--session-id') + 1], 'chat-1');
  assert.equal(terminal(rewound.events).type, 'done');
  // Where Pi can't go back, the chat never goes on from where the session was: it starts afresh.
  const stuck = await run('pi', 'ready', ctx => (own(ctx), {...allow, keep: true, resume: 'chat-1', rewind: {at: 'missing'}, fresh: () => ({prompt: 'whole thread'})}));
  assert.deepEqual(prompts(stuck.log), ['/aux-rewind missing', 'whole thread']);
  assert.ok(!stuck.log.filter(entry => entry.args).at(-1).args.includes('chat-1'));
  // A fork copies the source chat's session (entry ids and all) into a new one of its own, then goes back there.
  let source;
  const forked = await run('pi', 'ready', ctx => {
    const from = path.join(ctx.cwd, 'source-run');
    source = path.join(from, '.pi-sessions', 'chat-src.jsonl');
    mkdirSync(path.dirname(source), {recursive: true});
    writeFileSync(source, '');
    return {...allow, keep: true, resume: 'chat-src', fork: true, forkFrom: {runDir: from}, rewind: {at: 'entry-3'}};
  });
  const forkArgs = forked.log[0].args, id = forkArgs[forkArgs.indexOf('--session-id') + 1];
  assert.equal(forkArgs[forkArgs.indexOf('--fork') + 1], source);
  assert.equal(forkArgs[forkArgs.indexOf('--session-dir') + 1], path.join(forked.ctx.cwd, '.pi-sessions'));
  assert.notEqual(id, 'chat-src');
  assert.equal(forked.events.find(event => event.type === 'session').id, id);
  assert.deepEqual(prompts(forked.log), ['/aux-rewind entry-3', 'open example.com']);
});

test('OpenCode and Pi take a repository\'s own config only where the person trusts it in Claude Code, Codex or Cursor', () => {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-trust-'))), mine = path.join(home, 'code', 'mine'), cloned = path.join(home, 'code', 'cloned'), cursor = path.join(home, 'cursor');
  for (const folder of [mine, cloned, cursor]) mkdirSync(folder, {recursive: true});
  mkdirSync(path.join(home, '.codex'));
  writeFileSync(path.join(home, '.codex', 'config.toml'), `[projects."${mine}"]\ntrust_level = "trusted"\n\n[projects."${cloned}"]\ntrust_level = "untrusted"\n`);
  const record = path.join(home, '.cursor', 'projects', cursor.slice(1).replace(/[^A-Za-z0-9]/g, '-'));
  mkdirSync(record, {recursive: true});
  writeFileSync(path.join(record, '.workspace-trusted'), JSON.stringify({workspacePath: cursor}));
  assert.deepEqual([mine, path.join(mine), cloned, cursor].map(folder => personTrusts(folder, {home})), [true, true, false, true]);
  assert.deepEqual(providerById('opencode').untrustedEnv, {OPENCODE_DISABLE_PROJECT_CONFIG: '1'});
});

test('what the person\'s Pi extensions ask and an MCP server\'s sign-in link reach the question card', async () => {
  const {extensionQuestion} = await import('../../src/provider-cli/pi.mjs'), {formAnswer} = await import('../../src/provider-cli/acp.mjs');
  assert.deepEqual(extensionQuestion({method: 'select', title: 'Deploy where?', options: ['staging', 'production']}),
    {question: 'Deploy where?', header: 'Deploy where?', options: [{label: 'staging', description: ''}, {label: 'production', description: ''}]});
  assert.deepEqual(extensionQuestion({method: 'confirm', title: 'Clear?', message: 'All lost.'}).options.map(option => option.label), ['Yes', 'No']);
  assert.equal(extensionQuestion({method: 'notify', message: 'hi'}), undefined);
  const asked = [];
  const ask = answer => async questions => { asked.push(questions); return [answer]; };
  assert.deepEqual(await formAnswer({mode: 'url', url: 'https://mcp.test/oauth', message: 'Sign in to Linear'}, ask('I opened it')), {action: 'accept'});
  assert.match(asked[0][0].question, /Sign in to Linear\n\nhttps:\/\/mcp\.test\/oauth/);
  assert.deepEqual(await formAnswer({mode: 'url', url: 'https://mcp.test/oauth'}, ask('Not now')), {action: 'decline'});
  assert.deepEqual(await formAnswer({mode: 'url', url: 'javascript:alert(1)'}, ask('I opened it')), {action: 'decline'}, 'only a web link');
  const secret = await formAnswer({mode: 'form', requestedSchema: {type: 'object', required: ['key'], properties: {key: {type: 'string', title: 'API key', format: 'password'}}}}, ask('sk-1'));
  assert.deepEqual([secret, asked.at(-1)[0].secret], [{action: 'accept', content: {key: 'sk-1'}}, true], 'a secret field is asked, marked for the card to mask');
});

test('OpenCode, Droid and Grok Build move their own session before a rewound or forked turn, and mark each turn as their readers do', async () => {
  const rpc = (result, method) => result.log.filter(entry => entry.rpc === method);
  const sessionOf = result => result.events.findLast(event => event.type === 'session')?.id;
  const markOf = result => result.events.find(event => event.type === 'native')?.id;

  // OpenCode: a rewind stages a revert at the first message after the kept turn (its end, `idle`, stays), files untouched,
  // through a private server; the prompt commits it. The turn's mark is its last assistant message, reasoning or not.
  const rewound = await run('opencode', 'native-marks', () => ({resume: 'ses_1', rewind: {at: 'msg_last'}}));
  assert.deepEqual(rewound.log.filter(entry => entry.api).map(entry => [entry.api, entry.route, entry.body, entry.standalone]), [
    ['GET', '/api/session/ses_1/message?order=desc&limit=100', undefined, true], ['GET', '/api/session/ses_1/message?cursor=older', undefined, true],
    ['POST', '/api/session/ses_1/revert/stage', {messageID: 'msg_4', files: false}, true]]);
  assert.deepEqual([rpc(rewound, 'session/resume')[0]?.params.sessionId, markOf(rewound), terminal(rewound.events).type], ['ses_1', 'msg_last', 'done']);
  // A fork is a new session with the history before that message, which the chat goes on in; one with nothing cut copies it all.
  const forked = await run('opencode', 'native-marks', () => ({resume: 'ses_1', fork: true, rewind: {at: 'msg_last'}}));
  assert.deepEqual(forked.log.filter(entry => entry.api).at(-1), {name: 'opencode', api: 'POST', route: '/api/session/ses_1/fork', body: {before: 'msg_4'}, standalone: true});
  assert.deepEqual([rpc(forked, 'session/resume')[0]?.params.sessionId, sessionOf(forked)], ['ses_forked', 'ses_forked']);
  const whole = await run('opencode', 'native-marks', () => ({resume: 'ses_1', fork: true}));
  assert.deepEqual(whole.log.filter(entry => entry.api).map(entry => entry.body), [{}]);
  // A session it can't move is never gone on with: the turn starts afresh (with Aux's handoff).
  const down = await run('opencode', 'opencode-api-down', () => ({resume: 'ses_1', rewind: {at: 'msg_last'}}));
  assert.deepEqual([rpc(down, 'session/resume').length, rpc(down, 'session/new').length], [0, 1]);

  // Droid: a rewind and a fork alike fork through the kept turn's last message, which Droid's ACP opens; its long
  // reply's parts (`:segment:<n>`) mark the message they belong to.
  const droid = await run('droid', 'native-marks', () => ({resume: 'd-1', rewind: {at: 'droid-mark'}}));
  const fork = rpc(droid, 'session/fork')[0]?.params;
  assert.deepEqual([fork?.sessionId, fork?._meta, fork?.cwd], ['d-1', {jetbrains: {air: {fork: {version: 1, messageId: 'droid-mark'}}}}, droid.ctx.cwd]);
  assert.deepEqual([rpc(droid, 'session/resume').length, sessionOf(droid), markOf(droid)], [0, 'droid-forked', 'droid-last']);
  const unforked = await run('droid', 'droid-no-fork', () => ({resume: 'd-1', rewind: {at: 'droid-mark'}}));
  assert.deepEqual([rpc(unforked, 'session/fork').length, rpc(unforked, 'session/new').length], [0, 1], 'a Droid that cannot fork starts afresh');

  // Grok Build over ACP: a rewind cuts its session at the first dropped prompt, in place; the turn's mark is the prompt
  // index its session gained.
  const grok = await run('grok', 'ready', () => ({resume: 'kept-grok-session', rewind: {at: '0', before: '1'}}));
  assert.deepEqual(rpc(grok, '_x.ai/rewind/execute')[0]?.params, {sessionId: 'kept-grok-session', targetPromptIndex: 1, mode: 'conversation_only', force: true});
  assert.deepEqual([grok.events.some(event => event.type === 'reverted'), markOf(grok), terminal(grok.events).type], [true, '2', 'done']);
  const refused = await run('grok', 'grok-rewind-refused', () => ({resume: 'kept-grok-session', rewind: {before: '1'}}));
  assert.deepEqual([refused.events.some(event => event.type === 'reverted'), rpc(refused, 'session/new').length], [false, 1], 'a rewind Grok refuses starts afresh');
  // A fork copies the session, found in its folder under Grok's home, through the prompt before the first dropped one.
  const home = prepareRunDirectory(scratch, 'grok-person'), made = path.join(home, '.grok', 'sessions', encodeURIComponent('/work/site'), 'src-session');
  mkdirSync(made, {recursive: true});
  const grokFork = await run('grok', 'ready', ctx => ({resume: 'src-session', fork: true, rewind: {before: '2'}, env: {...ctx.env, HOME: home}}));
  const copied = rpc(grokFork, '_x.ai/session/fork')[0]?.params;
  assert.deepEqual([copied?.sourceSessionId, copied?.sourceCwd, copied?.newCwd, copied?.targetPromptIndex], ['src-session', '/work/site', grokFork.ctx.cwd, 1]);
  assert.deepEqual([rpc(grokFork, 'session/resume')[0]?.params.sessionId, sessionOf(grokFork)], [copied.newSessionId, copied.newSessionId]);
  // Headless Grok (Full access) can't: the fork is made over ACP first, and the turn resumes it.
  const headless = await run('grok', 'ready', ctx => ({resume: 'src-session', fork: true, rewind: {before: '2'}, access: 'full-access', env: {...ctx.env, HOME: home}}));
  const first = rpc(headless, '_x.ai/session/fork')[0]?.params, args = headless.log.find(entry => entry.args?.includes('--prompt-file'))?.args;
  assert.equal(args?.[args.indexOf('--resume') + 1], first?.newSessionId);
  assert.deepEqual([sessionOf(headless), terminal(headless.events).type], [first?.newSessionId, 'done']);
});

test('Cursor goes on with an imported chat in its own workspace, writing nothing there or for Aux\'s server', async () => {
  const folder = prepareRunDirectory(scratch, 'cursor-native');
  const native = await run('cursor', 'stdin', () => ({resume: 'chat-1', nativeCwd: folder, cwd: folder, access: 'guard', systemPrompt: 'You are Aux.', instructionsChanged: true}));
  const args = native.log[0].args;
  assert.deepEqual([args[args.indexOf('--workspace') + 1], args[args.indexOf('--resume') + 1], args[args.indexOf('--mode') + 1]], [folder, 'chat-1', 'ask'],
    'outside Full access its own writes stay off: Aux\'s asking tools can\'t reach it there');
  assert.ok(!args.includes('--approve-mcps'), 'the folder\'s own servers are not approved for it');
  assert.deepEqual([readdirSync(folder), readdirSync(native.ctx.cwd)], [[], []]);
  assert.equal(native.log.find(entry => entry.stdin !== undefined)?.stdin, '<aux-instructions>\nYou are Aux.\n</aux-instructions>\n\nopen example.com');
  const full = await run('cursor', 'ready', () => ({resume: 'chat-1', nativeCwd: folder, cwd: folder, access: 'full-access'}));
  assert.ok(full.log[0].args.includes('--force') && !full.log[0].args.includes('--mode'));
});

test('ordered choices keep duplicate labels, punctuation, typed replies and non-string schema constants', async () => {
  const {formAnswer} = await import('../../src/provider-cli/acp.mjs');
  const requestedSchema = {properties: {fruit: {type:'array',items:{oneOf:[
    {title:'Apples, pears',const:'pair'}, {title:'Orange',const:'other'},
    {title:'Other',const:0}, {title:'Other',const:false},
  ]}}}};
  const reply = async answer => (await formAnswer({mode:'form',requestedSchema}, async () => [answer])).content.fruit;
  assert.deepEqual(await reply({answer:'Apples, pears, Orange',selectedIndices:[0,1]}), ['pair','other']);
  assert.deepEqual(await reply({answer:'Other, Other',selectedIndices:[3,2]}), [false,0]);
  assert.deepEqual(await reply({answer:'Apples, pears, Orange',selectedIndices:[]}), ['Apples, pears, Orange']);
  assert.deepEqual(await reply('Apples, pears, Orange'), ['pair','other']);
  assert.deepEqual(await reply('Other, Orange'), ['Other, Orange']);
  assert.deepEqual(await reply('Kiwi, Orange'), ['Kiwi, Orange']);
  assert.deepEqual(await reply({answer:'  Orange  ',selectedIndices:[]}), ['  Orange  ']);
  requestedSchema.properties.fruit.items.oneOf.push({title: 'Apples, pears, Orange', const: 'combined'});
  assert.deepEqual(await reply('Apples, pears, Orange'), ['Apples, pears, Orange']);
  assert.deepEqual(await reply({answer: 'Apples, pears, Orange', selectedIndices: [4]}), ['combined']);
  const password = await formAnswer({mode: 'form', requestedSchema: {properties: {key: {type: 'string', format: 'password'}}}},
    async () => ['  case sensitive  ']);
  assert.equal(password.content.key, '  case sensitive  ');
});

test('ACP reports unavailable effort and a declined stored override without losing the turn', async () => {
  let actual;
  const result = await run('opencode', 'runtime-controls', () => ({model: 'opencode/big-pickle', effort: 'missing',
    threadOptions: [{id: 'approval', value: 'skip'}], onSettings(settings) { actual = settings; }}));
  assert.equal(texts(result.events), 'Ready.');
  assert.deepEqual(actual.map(row => [row.id, row.status, row.sent, row.confirmed]),
    [['approval', 'rejected', true, 'ask'], ['model', 'confirmed', false, 'opencode/big-pickle'], ['thought_level', 'unavailable', false, 'default']]);
});

test('private ACP choices use original indices, legacy labels must be unique, and only boolean conversion trims', async () => {
  const {formAnswer} = await import('../../src/provider-cli/acp.mjs');
  const schema = {properties: {
    tenant: {type: 'string', writeOnly: true, oneOf: [{title: 'Private cloud', const: 'tenant_private'}, {title: 'Shared', const: 'a'}, {title: 'Shared', const: 'b'}]},
    enabled: {type: 'boolean'}, password: {type: 'string', format: 'password'},
  }};
  const respond = async tenant => (await formAnswer({mode: 'form', requestedSchema: schema}, async () => [
    tenant, {answer: ' yes ', selectedIndices: []}, '  1 a  ',
  ])).content;
  assert.deepEqual(await respond({answer: 'Shared', selectedIndices: [2]}), {tenant: 'b', enabled: true, password: '  1 a  '});
  assert.equal((await respond('Private cloud')).tenant, 'tenant_private');
  assert.equal((await respond('Shared')).tenant, 'Shared');
  assert.equal((await respond({answer: 'Private cloud', selectedIndices: []})).tenant, 'Private cloud');
  const result = await codexRequest({method: 'item/tool/requestUserInput', params: {questions: [{id: 'pw', isSecret: true}]}},
    {ask: async () => ['  1 a  ']});
  assert.deepEqual(result.answers.pw.answers, ['  1 a  ']);
});

test('ACP marks a sent setting without a fresh value as unconfirmed', async () => {
  let actual;
  const result = await run('opencode', 'empty-controls', () => ({model: 'opencode/big-pickle',
    threadOptions: [{id: 'backend', value: 'muse'}], onSettings(settings) { actual = settings; }}));
  assert.equal(texts(result.events), 'Ready.');
  assert.deepEqual(actual[0], {id: 'backend', advertised: true, requested: 'muse', sent: true, confirmed: null, status: 'unconfirmed'});
});
