import assert from 'node:assert/strict';
import test from 'node:test';
import {chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {museApprovalRequest, museChoice, museModels, uuidv7} from '../../src/provider-cli/muse.mjs';
import {PARSERS} from '../../src/provider-cli/stream.mjs';
import {runTurn} from '../../src/provider-cli/drivers.mjs';

test('a Muse turn: text, a tool that waited on an approval, usage and the end', () => {
  const parser = PARSERS['muse-msp']();
  const events = [
    {method: 'item/started', params: {item: {itemId: 'a', kind: 'agentMessage'}}},
    {method: 'item/delta', params: {itemId: 'a', field: 'text', delta: 'ok'}},
    {method: 'item/completed', params: {item: {itemId: 't', kind: 'toolCall', tool: 'bash', args: '{"command":"ls"}', status: 'failed', fallbackText: 'denied'}}},
    {method: 'session/contextUsage', params: {usedTokens: 10, windowTokens: 100}},
    {method: 'usage/changed', params: {window: {usedPercent: 12, resetsAtMs: 1794267453000}, weekly: {usedPercent: 3}}},
    {method: 'turn/completed', params: {terminal: 'completed', usage: {inputTokens: 10, cachedTokens: 4, outputTokens: 3, reasoningTokens: 0}}},
  ].flatMap(message => parser.push(message));
  assert.deepEqual(events.map(event => event.type), ['break', 'text', 'tool', 'tool', 'context', 'limits', 'done']);
  assert.deepEqual(events[2], {type: 'tool', phase: 'start', id: 't', name: 'bash', input: {command: 'ls'}});
  assert.equal(events[3].isError, true);
  assert.deepEqual(events[6].usage, {input_tokens: 6, cache_read_input_tokens: 4, output_tokens: 3});
});

test('a failed Muse tool shows its reason once: Muse\'s own text for the failure only restates it', () => {
  const end = item => PARSERS['muse-msp']().push({method: 'item/completed', params: {item: {itemId: 't', kind: 'toolCall', tool: 'write_file', status: 'failed', ...item}}}).at(-1);
  // As muse 1.4.25 sends a write its :read-only profile refuses.
  const denied = end({failureReason: 'tool policy denied filesystem write', visibleOutput: 'tool failed: tool policy denied filesystem write'});
  assert.deepEqual([denied.output, denied.isError], ['tool policy denied filesystem write', true]);
  assert.equal(end({failureReason: 'exit 1', visibleOutput: 'npm ERR! missing script'}).output, 'exit 1\nnpm ERR! missing script', 'output that says more follows the reason');
  assert.equal(end({failureReason: 'exit 1', visibleOutput: 'built 3 pages\nexit 1'}).output, 'built 3 pages\nexit 1', 'output that holds the reason is shown as it is');
  assert.equal(end({fallbackText: 'denied'}).output, 'denied');
});

test('a failed or cancelled Muse turn, and a spent allowance', () => {
  assert.equal(PARSERS['muse-msp']().push({method: 'turn/completed', params: {terminal: 'cancelled'}})[0].reason, 'cancelled');
  const failed = PARSERS['muse-msp']().push({method: 'turn/completed', params: {terminal: 'failed', error: {kind: 'quota', message: 'Limit reached', retryable: true, quota: {}}}})[0];
  assert.deepEqual([failed.type, failed.message, failed.failure.class], ['error', 'Limit reached', 'usage_limit']);
});

test('Muse approvals: what Aux is asked, and the choice its answer picks', () => {
  assert.deepEqual(museApprovalRequest({subject: {kind: 'shell', command: 'ls', workspaceRoot: '/w'}}, '/c'), {kind: 'command', command: 'ls', cwd: '/w'});
  assert.equal(museApprovalRequest({subject: {kind: 'fileAccess', access: 'write', path: '/p'}, toolName: 'write_file'}).kind, 'write');
  const choices = [{choiceId: 's', decision: 'approvedForSession', scope: 'session'}, {choiceId: 'o', decision: 'approved', scope: 'once'}, {choiceId: 'd', decision: 'denied', scope: 'once'}];
  assert.equal(museChoice(choices, true).choiceId, 'o');
  assert.equal(museChoice(choices, false).choiceId, 'd');
  assert.equal(museChoice(choices.filter(choice => choice.choiceId !== 'o'), true), undefined, 'never approved for the session');
  assert.match(uuidv7(), /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

/** A stand-in `muse`: `serve` lists models only once a catalog file is saved, and an `acp` session saves it. */
const FAKE_MUSE = `#!${process.execPath}
const {existsSync, writeFileSync} = require('node:fs');
const [mode] = process.argv.slice(2), catalog = process.env.FAKE_MUSE_CATALOG;
const out = message => process.stdout.write(JSON.stringify({jsonrpc: '2.0', ...message}) + '\\n');
let buffer = '';
process.stdin.on('data', chunk => {
  buffer += chunk;
  for (let at; (at = buffer.indexOf('\\n')) >= 0; buffer = buffer.slice(at + 1)) {
    const message = JSON.parse(buffer.slice(0, at));
    if (message.method === 'initialize') out({id: message.id, result: mode === 'acp' ? {protocolVersion: 1, agentCapabilities: {}} : {grantedCapabilities: message.params?.capabilities?.requestedCapabilities ?? []}});
    else if (message.method === 'session/start') out({id: message.id, result: {session: {sessionId: 'm1'}}});
    else if (message.method === 'session/resume') out({id: message.id, result: {session: {sessionId: message.params.sessionId}}});
    else if (message.method === 'session/setApprovalMode') out({id: message.id, result: {}});
    else if (message.method === 'turn/start') {
      writeFileSync(process.env.FAKE_MUSE_TURN, JSON.stringify({args: process.argv.slice(2), prompt: message.params.input[0].text}));
      out({id: message.id, result: {turnId: 'u1'}});
      out({method: 'turn/started', params: {turnId: 'u1'}});
      out({method: 'turn/completed', params: {turnId: 'u1', terminal: 'completed'}});
    }
    else if (message.method === 'model/list') out({id: message.id, result: {providerId: 'meta', source: existsSync(catalog) ? 'providerCatalog' : 'bundledCatalog',
      models: existsSync(catalog) ? [{modelId: 'muse-ember-1.0', displayLabel: 'muse-ember-1.0', providerId: 'meta', variants: ['low', 'high'], contextLimit: 1000}] : []}});
    else if (message.method === 'session/new') {
      if (process.env.FAKE_MUSE_FETCHES) writeFileSync(catalog, '{}');
      out({id: message.id, result: {sessionId: 's', models: {availableModels: [{modelId: 'muse-ember-1.0', name: 'muse-ember-1.0'}]}}});
    }
  }
});
`;

test('an empty Muse catalog is fetched through an ACP session, then listed again', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aux-muse-')), file = path.join(dir, 'muse'), catalog = path.join(dir, 'catalog.json');
  writeFileSync(file, FAKE_MUSE);
  chmodSync(file, 0o755);
  try {
    const env = {...process.env, FAKE_MUSE_CATALOG: catalog};
    assert.deepEqual(await museModels(file, {env, cwd: dir, refresh: false}), [], 'no ACP session without a refresh');
    assert.equal(existsSync(catalog), false);
    // Muse fetched nothing: the ACP session's own list stands in.
    assert.deepEqual(await museModels(file, {env, cwd: dir}), [{id: 'muse-ember-1.0', name: 'Muse Ember 1.0'}]);
    assert.deepEqual(await museModels(file, {env: {...env, FAKE_MUSE_FETCHES: '1'}, cwd: dir}),
      [{id: 'muse-ember-1.0', name: 'Muse Ember 1.0', efforts: ['low', 'high'], contextWindow: 1000}]);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('a Muse host inside the launcher\'s sandbox starts without its own; elsewhere it keeps it', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aux-muse-')), file = path.join(dir, 'muse'), seen = path.join(dir, 'turn.json');
  writeFileSync(file, FAKE_MUSE);
  chmodSync(file, 0o755);
  const turn = async (launcherSandbox, resume, extra = {}) => {
    const events = [];
    for await (const event of runTurn({provider: 'muse', file, prompt: 'Make a site.', systemPrompt: 'Be brief.', cwd: dir, launcherSandbox, ...(resume ? {resume} : {}), ...extra,
      env: {...process.env, FAKE_MUSE_TURN: seen}, idleTimeoutMs: 10000})) events.push(event);
    assert.equal(events.at(-1).type, 'done');
    return JSON.parse(readFileSync(seen, 'utf8'));
  };
  try {
    // A packaged Aux: macOS refuses Muse a second sandbox profile, so the host runs without one and nothing is said of it.
    const packaged = await turn(true);
    assert.deepEqual(packaged.args, ['serve', '--trust-workspace', '--disable-sandbox']);
    assert.match(packaged.prompt, /^<aux-instructions>\nBe brief\.\n\nIn Aux, make every file change with your shell tool[^\n]*\n<\/aux-instructions>\n\nMake a site\.$/);
    assert.doesNotMatch(packaged.prompt, /sandbox/);
    // Unpackaged, Muse's sandbox stays on and the turn is as before.
    const plain = await turn(false);
    assert.deepEqual(plain.args, ['serve', '--trust-workspace']);
    assert.equal(plain.prompt, packaged.prompt);
    assert.deepEqual(await turn(true, 'm0'), {args: ['serve', '--trust-workspace', '--disable-sandbox'], prompt: 'Make a site.'});
    assert.deepEqual(await turn(false, 'm0'), {args: ['serve', '--trust-workspace'], prompt: 'Make a site.'});
    // A tool-less quick call: no shell, no writes, no question, and an untrusted workspace, so no MCP server; no note on
    // making changes with the shell.
    assert.deepEqual(await turn(false, undefined, {noTools: true}), {args: ['serve', '--disable-shell', '--disable-write', '--disable-request-user-input'], prompt: '<aux-instructions>\nBe brief.\n</aux-instructions>\n\nMake a site.'});
    // With Aux MCP tools attached in Auto mode, Muse is told to use write_file/edit_file instead of shell hacks.
    const mcpEvents = [];
    for await (const event of runTurn({provider: 'muse', file, prompt: 'Edit it.', systemPrompt: 'Be brief.', cwd: dir,
      mcp: {url: 'http://127.0.0.1:1/mcp', token: 'tok'}, env: {...process.env, FAKE_MUSE_TURN: seen}, idleTimeoutMs: 10000})) mcpEvents.push(event);
    assert.equal(mcpEvents.at(-1).type, 'done');
    const mcpTurn = JSON.parse(readFileSync(seen, 'utf8'));
    assert.match(mcpTurn.prompt, /write_file.*edit_file/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('Muse keeps a private MCP identity across warm turns and never treats the host’s aux tools as the chat’s own', async t => {
  const {dropWarm} = await import('../../src/provider-cli/rpc.mjs');
  const {cliToolNames} = await import('../../src/prompts/cli.ts');
  const dir = mkdtempSync(path.join(tmpdir(), 'aux-muse-mcp-')), file = path.join(dir, 'muse'), log = path.join(dir, 'turns');
  const warm = {key: dir, chat: dir};
  t.after(() => { dropWarm(warm.chat); rmSync(dir, {recursive: true, force: true}); });
  writeFileSync(file, `#!${process.execPath}
const {appendFileSync} = require('node:fs');
const out = message => console.log(JSON.stringify({jsonrpc: '2.0', ...message}));
let server, turn = 0, decisions;
require('node:readline').createInterface({input: process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line);
  const answer = result => out({id, result});
  if (method === 'initialize') answer({grantedCapabilities: ['sessionMcp']});
  if (method === 'session/start' || method === 'session/resume') {
    server = Object.keys(params.config.mcpServers)[0];
    if (server === 'aux') return out({id, error: {code: -32602, message: 'session MCP server name conflicts with a host or plugin server'}});
    answer({session: {sessionId: 's'}});
  }
  if (method === 'session/setApprovalMode') answer({});
  if (method === 'turn/start') {
    turn++;
    const turnId = String(turn);
    decisions = {};
    appendFileSync(process.env.MUSE_TEST_LOG, JSON.stringify({server, turn, prompt: params.input[0].text}) + '\\n');
    answer({turnId});
    out({method: 'turn/started', params: {turnId}});
    const own = 'mcp__' + server + '__repl';
    for (const [key, toolName] of Object.entries({own, host: 'mcp__aux__repl', other: own + '_other', plugin: own, foreign: own})) {
      const subject = {kind: 'tool', toolName, ...(key === 'plugin' ? {serverName: 'plugin'} : {})};
      out({id: key, method: 'approval/request', params: {sessionId: key === 'foreign' ? 'another' : 's', turnId, approvalId: key,
        subject, availableChoices: [{choiceId: 'yes', scope: 'once', decision: 'approved'}, {choiceId: 'no', scope: 'once', decision: 'denied'}]}});
    }
    for (const tool of [own, 'mcp__aux__repl']) out({method: 'item/completed', params: {item: {kind: 'toolCall', itemId: tool, tool, args: '{}', status: 'completed'}}});
  }
  if (method === 'turn/steer') {
    if (params.sessionId === 's' && params.expectedTurnId === String(turn)) answer({});
    else out({id, error: {code: -32602, message: 'wrong active turn'}});
  }
  if (method === 'approval/decide') {
    decisions[params.approvalId] = params.choiceId;
    answer({});
    if (Object.keys(decisions).length === 5) {
      appendFileSync(process.env.MUSE_TEST_LOG, JSON.stringify(decisions) + '\\n');
      out({method: 'turn/completed', params: {turnId: String(turn), terminal: 'completed'}});
    }
  }
});`, {mode: 0o755});
  const run = async resume => {
    const events = [], asked = [], offers = [];
    const control = {onSteerReady: () => offers.push(control.steer({prompt: 'steer', images: []}))};
    for await (const event of runTurn({provider: 'muse', control, file, cwd: dir, prompt: 'Describe mcp__aux__repl', systemPrompt: cliToolNames(['repl']),
      mcp: {url: 'http://127.0.0.1:1/mcp', token: 'fixture'}, auxTools: () => ['repl'], keep: true, warm, resume,
      approve: async request => { asked.push(request.name); return {allow: false}; },
      env: {...process.env, MUSE_TEST_LOG: log}, idleTimeoutMs: 10000})) events.push(event);
    assert.equal(events.at(-1).type, 'done', events.at(-1).message);
    assert.deepEqual(await Promise.all(offers), [true]);
    assert.equal(asked.length, 4);
    assert.deepEqual(events.filter(event => event.type === 'tool' && event.phase === 'start').map(event => event.name), ['mcp__aux__repl', 'muse:mcp__aux__repl']);
  };
  await run();
  await run('s');
  dropWarm(warm.chat);
  await run('s');
  const [first, a, second, b, resumed, c] = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual([first.turn, second.turn, resumed.turn], [1, 2, 1]);
  assert.equal(first.server, second.server);
  assert.notEqual(first.server, resumed.server);
  assert.ok(first.prompt.includes('mcp__' + first.server + '__'));
  assert.ok(first.prompt.endsWith('Describe mcp__aux__repl'));
  assert.ok(resumed.prompt.includes(resumed.server));
  for (const decisions of [a, b, c]) assert.deepEqual(decisions, {own: 'yes', host: 'no', other: 'no', plugin: 'no', foreign: 'no'});
});

test('Muse keeps separate request durations and preserves a cache-only report', () => {
  const parser = PARSERS['muse-msp']();
  parser.push({method: 'turn/started', params: {turnId: 'main'}});
  for (const turnId of ['main', 'child', 'main']) parser.push({method: 'session/tokenUsage', params: {turnId, durationMs: 50}});
  const [done] = parser.push({method: 'turn/completed', params: {turnId: 'main', usage: {cacheReadTokens: 4, cacheWriteTokens: 0}}});
  assert.deepEqual(done.usage, {cache_read_input_tokens: 4, cache_creation_input_tokens: 0});
  assert.deepEqual(done.modelCalls, [50, 50]);
});

test('a first Live prompt joins one pending Muse startup without creating a chat turn for it', async () => {
  const {ChatSession, memoryChatStore} = await import('../../src/engine/session.ts');
  const {createAssistantMessageEventStream} = await import('@earendil-works/pi-ai');
  const opening = Promise.withResolvers(), seen = [];
  const model = {api: 'aux-provider-cli', provider: 'muse-cli', id: 'muse-ember-1.1', reasoning: true, input: ['text'],
    contextWindow: 1000000, maxTokens: 8192, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}};
  const agent = new ChatSession({model, reasoning: 'medium', tools: [], store: memoryChatStore().store, systemPrompt: () => 'Aux',
    cli: {sessionId: 'fresh', cwd: () => '', folders: () => [], access: () => 'guard'},
    async streamFn(_, context, options) {
      seen.push({context, options});
      if (options.auxProviderCli.prepareLive) await opening.promise;
      const stream = createAssistantMessageEventStream();
      const message = {role: 'assistant', api: model.api, provider: model.provider, model: model.id, content: [{type: 'text', text: 'Done'}],
        stopReason: 'stop', timestamp: Date.now(), usage: {input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {...model.cost, total: 0}}};
      stream.push({type: 'start', partial: {...message, content: []}});
      stream.push({type: 'done', reason: 'stop', message});
      stream.end();
      return stream;
    }});
  const panel = new AbortController();
  const start = agent.prepareLive(panel.signal);
  assert.equal(agent.status, 'idle');
  assert.deepEqual(agent.messages, []);
  const first = agent.prompt({role: 'user', content: 'First request', timestamp: Date.now()});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].context.messages, []);
  opening.resolve();
  await Promise.all([start, first]);
  assert.equal(seen.length, 2);
  assert.deepEqual(seen.map(call => call.options.sessionId), ['fresh', 'fresh']);
  assert.deepEqual(agent.messages.filter(message => message.role === 'user').map(message => message.content), ['First request']);
  await agent.dispose();
});
