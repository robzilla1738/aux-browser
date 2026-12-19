import assert from 'node:assert/strict';

import {spawn} from 'node:child_process';

import {readFileSync, writeFileSync} from 'node:fs';

import path from 'node:path';

import {after, test} from 'node:test';

import {REPO, loadBundle, tempHome} from './helpers.mjs';

const mcp = await (await loadBundle()).loadMcp();

const SDK = path.join(REPO, 'apps/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm');

const {Client} = await import(path.join(SDK, 'client/index.js'));

const {UnauthorizedError} = await import(path.join(SDK, 'client/auth.js'));

const {McpError, ErrorCode} = await import(path.join(SDK, 'types.js'));

const bindings = {classifyMcpConnectionFailure: {kind: 'function', async: false, parameters: 1}, createMcpAgentTools: {kind: 'function', async: false, parameters: 0},
  createTransport$1: {kind: 'function', async: true, parameters: 3}, getAgentToolName: {kind: 'function', async: false, parameters: 2}, listAllMcpTools: {kind: 'function', async: true, parameters: 2},
  mcpResultToAgentContent: {kind: 'function', async: true, parameters: 1}, McpConnectionError: {kind: 'class'}, McpStdioConnectionError: {kind: 'class'},
  DEFAULT_STARTUP_TIMEOUT_MS: {value: 10000}, DEFAULT_TOOL_TIMEOUT_MS: {value: 60000}, MCP_TOOL_LIST_TOTAL_TIMEOUT_MS: {value: 180000}};

const made = tempHome('aux-daemon-mcp-');

const UNHURRIED = 3_600_000;

after(made.remove);

const serverScript = path.join(made.home, 'server.mjs');

writeFileSync(serverScript, `
if (process.argv[2] === 'fail') { console.error('missing API key'); process.exit(3); }
const tools = Array.from({length: 150}, (_, index) => ({name: index ? 'tool' + index : 'echo', description: 'Tool ' + index, inputSchema: {type: 'object', properties: {text: {type: 'string', pattern: '^a\\\\_b$'}}},
  ...index === 1 ? {annotations: {readOnlyHint: true}} : {}}));
const send = message => process.stdout.write(JSON.stringify({jsonrpc: '2.0', ...message}) + '\\n');
const handlers = {
  initialize: params => ({protocolVersion: params.protocolVersion, capabilities: {tools: {}}, serverInfo: {name: 'test', version: '1'}}),
  ping: () => ({}),
  'tools/list': params => {
    const start = Number(params?.cursor ?? 0);
    return {tools: tools.slice(start, start + 60), ...start + 60 < tools.length ? {nextCursor: String(start + 60)} : {}};
  },
  'tools/call': params => params.name === 'echo' ? {content: [{type: 'text', text: 'echo: ' + params.arguments.text}]} : {content: [{type: 'text', text: 'no'}], isError: true},
};
let buffered = '';
process.stdin.on('data', chunk => {
  buffered += chunk;
  for (let end = buffered.indexOf('\\n'); end >= 0; end = buffered.indexOf('\\n')) {
    const line = buffered.slice(0, end).trim();
    buffered = buffered.slice(end + 1);
    if (!line) continue;
    const {id, method, params} = JSON.parse(line);
    if (id === undefined) continue;
    const handler = handlers[method];
    send(handler ? {id, result: handler(params)} : {id, error: {code: -32601, message: 'Method not found'}});
  }
});
`);

const stdio = (...args) => ({enabled: true, transport: 'stdio', command: process.execPath, args: [serverScript, ...args]});

test('a local server: its transport, every page of its tools, agent tools that call it, and through the host\'s launcher', async () => {
  // The SDK's own start, a host spawn, and the daemon's launcher (Aux's supervised launcher in the product) behind launcherHost.
  const {directLauncher} = await (await loadBundle()).loadTools();
  for (const way of ['sdk', 'spawn', 'launcher']) {
    let spawned = 0;
    const launched = way !== 'sdk', counted = (...args) => (spawned++, directLauncher(...args));
    mcp.configureMcpHost(way === 'launcher' ? mcp.launcherHost(counted) : {spawn: launched ? (command, args, options) => (spawned++, spawn(command, args, {...options, stdio: ['pipe', 'pipe', 'pipe']})) : undefined, loginShellPath: undefined});
    const transport = await mcp.createTransport('local', stdio(), 0), client = new Client({name: 'aux-test', version: '1'});
    // The start-up limit is not what this checks; under load a Node server takes longer than 10 s to answer.
    await client.connect(transport, {timeout: UNHURRIED});
    assert.equal(spawned, launched ? 1 : 0);
    const tools = await mcp.listAllMcpTools(client, UNHURRIED);
    assert.equal(tools.length, 150);
    const manager = {callTool: (server, name, input, signal) => client.callTool({name, arguments: input}, undefined, {signal, timeout: UNHURRIED})};
    const listed = tools.slice(0, 3).map(tool => ({serverName: 'local', tool}));
    const agentTools = mcp.createMcpAgentTools(manager, [...listed, {serverName: 'local', tool: tools[0]}]);
    assert.deepEqual(agentTools.map(tool => tool.name), ['mcp__local__echo', 'mcp__local__tool1', 'mcp__local__tool2', 'mcp__local__echo_2']);
    assert.equal(agentTools[0].parameters.properties.text.pattern, '^a_b$');
    assert.deepEqual(await agentTools[0].execute('call-1', {text: 'hi'}), {content: [{type: 'text', text: 'echo: hi'}], details: {}, isError: false});
    assert.equal((await agentTools[1].execute('call-2', {})).isError, true);
    // A read-only chat keeps the tools the server marks read-only (tool1) and those a rule of the person's own allows
    // (mcp-gates.test.mjs); Ask first asks, and a refusal is the result.
    assert.deepEqual(mcp.createMcpAgentTools(manager, listed, {session: {permissionMode: 'read-only'}}).map(tool => tool.name), ['mcp__local__tool1']);
    assert.deepEqual(mcp.createMcpAgentTools(manager, listed, {session: {permissionMode: 'read-only'}, allowed: name => name === 'mcp__local__tool2'}).map(tool => tool.name), ['mcp__local__tool1', 'mcp__local__tool2']);
    const asked = [], refused = mcp.createMcpAgentTools(manager, listed, {session: {runtimeConfig: {finalConfirm: true}}, suspend: async (kind, id, request) => (asked.push(request.scope), {verdict: 'deny'})});
    assert.deepEqual((await refused[0].execute('call-3', {text: 'x'})).content, [{type: 'text', text: 'The user did not allow this tool call.'}]);
    assert.deepEqual(asked, [{type: 'tool', tool: 'mcp__local__echo', args: {text: 'x'}}]);
    await client.close();
    // A call after the connection is gone is a connection failure, which offers Settings.
    const gone = mcp.createMcpAgentTools({callTool: async () => { throw new mcp.McpConnectionError('Server went away'); }}, listed);
    assert.deepEqual(await gone[0].execute('call-4', {}), {content: [{type: 'text', text: 'Server went away'}], details: {openSettings: true}, isError: true});
    // The server's own JSON-RPC error and a server that dropped the call are the tool's errors, not its settings'.
    for (const [call, error] of [['call-5', new McpError(-32000, 'QA_RPC_FAILED')], ['call-6', new McpError(ErrorCode.ConnectionClosed, 'Connection closed')]]) {
      const failing = mcp.createMcpAgentTools({callTool: async () => { throw error; }}, listed);
      assert.deepEqual(await failing[0].execute(call, {}), {content: [{type: 'text', text: error.message}], details: {openSettings: false}, isError: true});
    }
  }
  mcp.configureMcpHost({spawn: undefined, loginShellPath: undefined});
});

test('the launcher\'s login PATH keeps its absolute entries and drops the relative ones, as the CLI detector\'s', async () => {
  // The shell's answer, rc noise before the markers and inside them: one relative entry must not cost nvm's folder.
  const answers = printed => (file, args, {onStdout}) => (onStdout(Buffer.from(printed)), {done: Promise.resolve({exitCode: 0, signal: null}), kill() {}});
  const read = printed => mcp.launcherHost(answers(printed)).loginShellPath();
  assert.equal(await read('rc noise\n__AUX_PATH_START__\nmotd\n/x/.nvm/versions/node/v24/bin:.:node_modules/.bin::/opt/homebrew/bin\n__AUX_PATH_END__\n'), '/x/.nvm/versions/node/v24/bin:/opt/homebrew/bin');
  assert.equal(await read('__AUX_PATH_START__\n.:bin\n__AUX_PATH_END__\n'), undefined, 'nothing absolute is no PATH');
  assert.equal(await read('no markers'), undefined);
});

test('MCP discovery follows every advancing cursor and rejects a repeated one', async () => {
  const client = {async listTools(params, options) {
    assert.equal(options.timeout, 100);
    const page = Number(params?.cursor ?? 0);
    const tools = Array.from({length: 10}, (_, index) => ({name: 'tool' + (page * 10 + index)}));
    return {tools, ...(page < 110 ? {nextCursor: String(page + 1)} : {})};
  }};
  const tools = await mcp.listAllMcpTools(client, 100);
  assert.deepEqual([tools.length, tools.at(-1).name], [1110, 'tool1109']);
  await assert.rejects(mcp.listAllMcpTools({listTools: async () => ({tools: [], nextCursor: 'same'})}, 100), /repeated a cursor/);
});

test('supervised MCP transports share login PATH reads and refresh them after expiry', async t => {
  t.mock.timers.enable({apis: ['Date'], now: 0});
  let reads = 0, path = '/fixture/bin';
  const host = mcp.processHost({
    async userLoginPath() {
      reads++;
      return path;
    },
    launchMcp: () => { throw new Error('Creating a transport should not spawn a server'); },
  });
  mcp.configureMcpHost(host);
  try {
    const local = {...stdio(), command: 'fixture-server'};
    await Promise.all(Array.from({length: 16}, (_, index) => mcp.createTransport(`fixture-${index}`, local, 0)));
    assert.equal(reads, 1);
    assert.equal(await host.loginShellPath(), '/fixture/bin');
    t.mock.timers.tick(60_000);
    path = '/replacement/bin';
    assert.equal(await host.loginShellPath(), '/fixture/bin', 'an expired PATH is served at once while it is rechecked');
    assert.equal(reads, 2);
    await new Promise(setImmediate);
    assert.equal(await host.loginShellPath(), '/replacement/bin');
    assert.equal(reads, 2);
  } finally {
    mcp.configureMcpHost({spawn: undefined, loginShellPath: undefined});
  }
});

test('a login shell that hangs or fails is waited on once at most; later calls get the last good PATH at once', async t => {
  t.mock.timers.enable({apis: ['Date'], now: 0});
  let reads = 0, answer = () => Promise.resolve(null);
  const host = mcp.processHost({userLoginPath: () => (reads++, answer()), launchMcp: () => { throw new Error('unused'); }});
  assert.equal(await host.loginShellPath(), undefined, 'the first read is waited on; with no PATH the caller\'s own stands');
  answer = () => new Promise(() => {});
  t.mock.timers.tick(5_000);
  assert.equal(await host.loginShellPath(), undefined, 'a hung recheck holds no one');
  assert.equal(await host.loginShellPath(), undefined);
  assert.equal(reads, 2, 'callers share the one recheck in flight');

  const good = mcp.processHost({userLoginPath: () => (reads++, answer()), launchMcp: () => { throw new Error('unused'); }});
  answer = () => Promise.resolve('/login/bin');
  assert.equal(await good.loginShellPath(), '/login/bin');
  t.mock.timers.tick(60_000);
  answer = () => Promise.reject(new Error('the shell broke'));
  assert.equal(await good.loginShellPath(), '/login/bin');
  await new Promise(setImmediate);
  t.mock.timers.tick(5_000);
  answer = () => new Promise(() => {});
  assert.equal(await good.loginShellPath(), '/login/bin', 'a failed and then a hung recheck keep the last good PATH');
});

test('failures are classified for Settings', async () => {
  const refused = Object.assign(new TypeError('fetch failed'), {cause: Object.assign(new Error('connect ECONNREFUSED'), {code: 'ECONNREFUSED'})});
  const cases = [[new UnauthorizedError('no token'), 'authentication_required'], [refused, 'unreachable'], [new McpError(ErrorCode.RequestTimeout, 'Request timed out'), 'timeout'],
    [new mcp.McpConnectionError('wrapped', {cause: new Error('socket hang up')}), 'unreachable'], [new mcp.McpStdioConnectionError('missing API key'), 'invalid_server'],
    [new Error('Server returned 403 Forbidden'), 'invalid_server'], [new Error('Unexpected content type'), 'invalid_server']];
  for (const [error, type] of cases) assert.equal(mcp.classifyMcpConnectionFailure(error).type, type, error.message);
  // A local server that exits at once fails to connect; the manager wraps what it printed as an McpStdioConnectionError.
  const transport = await mcp.createTransport('broken', stdio('fail'), 0);
  let printed = '';
  transport.stderr.on('data', chunk => { printed += chunk; });
  await assert.rejects(new Client({name: 'aux-test', version: '1'}).connect(transport, {timeout: UNHURRIED}));
  assert.match(printed, /missing API key/);
});

test('a remote server: HTTPS only, loopback excepted; OAuth needs the host\'s provider; results become content', async () => {
  const remote = (url, auth = {type: 'none'}) => ({enabled: true, transport: 'streamable-http', url, auth});
  await assert.rejects(mcp.createTransport('plain', remote('http://example.com/mcp'), 0), {name: 'McpConnectionError'});
  assert.ok(await mcp.createTransport('local', remote('http://127.0.0.1:9/mcp'), 0));
  assert.ok(await mcp.createTransport('keyed', remote('https://example.com/mcp', {type: 'headers', headers: {Authorization: 'Bearer x'}}), 0));
  await assert.rejects(mcp.createTransport('oauth', remote('https://example.com/mcp', {type: 'auto'}), 0), /OAuth/);
  const provided = [];
  mcp.configureMcpHost({authProvider: (accountId, name) => (provided.push([accountId, name]), {redirectUrl: 'http://127.0.0.1/cb', clientMetadata: {redirect_uris: []}, clientInformation: () => undefined, tokens: () => undefined, saveTokens() {}, redirectToAuthorization() {}, saveCodeVerifier() {}, codeVerifier: () => ''})});
  assert.ok(await mcp.createTransport('oauth', remote('https://example.com/mcp', {type: 'auto'}), 4));
  assert.deepEqual(provided, [[4, 'oauth']]);
  mcp.configureMcpHost({authProvider: undefined});
  assert.deepEqual(await mcp.mcpResultToAgentContent({content: [{type: 'text', text: 'a'}, {type: 'image', data: 'AAAA', mimeType: 'image/png'}, {type: 'audio', data: 'AAAA', mimeType: 'audio/wav'},
    {type: 'resource', resource: {uri: 'file:///x.txt', text: 'inside'}}, {type: 'resource', resource: {uri: 'file:///x.bin', mimeType: 'application/octet-stream', blob: 'AAAAAA=='}},
    {type: 'resource_link', name: 'doc', uri: 'https://example.com/doc'}]}), [{type: 'text', text: 'a'}, {type: 'image', data: 'AAAA', mimeType: 'image/png'}, {type: 'text', text: '[Audio: audio/wav, 3 bytes]'},
    {type: 'text', text: '[Resource: file:///x.txt]\ninside'}, {type: 'text', text: '[Resource: file:///x.bin (application/octet-stream, 4 bytes)]'},
    {type: 'text', text: '[Resource link: doc (https://example.com/doc)]'}]);
  assert.deepEqual(await mcp.mcpResultToAgentContent({content: [], structuredContent: {n: 1}}), [{type: 'text', text: '{"n":1}'}]);
  assert.deepEqual(await mcp.mcpResultToAgentContent({content: [{type: 'text', text: 'Read.'}], structuredContent: {n: 1}}),
    [{type: 'text', text: 'Read.'}, {type: 'text', text: '{"n":1}'}]);
  assert.deepEqual(await mcp.mcpResultToAgentContent({content: [{type: 'text', text: '{"n":1}'}], structuredContent: {n: 1}}),
    [{type: 'text', text: '{"n":1}'}]);
  assert.deepEqual(await mcp.mcpResultToAgentContent({content: []}), []);
});

test('a local server\'s PATH: the login shell\'s, awaited, only for a command named without a folder (as today\'s)', async () => {
  mcp.configureMcpHost({loginShellPath: async () => '/login/bin:/usr/bin'});
  const named = await mcp.createTransport('n', {enabled: true, transport: 'stdio', command: 'node', args: [], env: {EXTRA: '1'}}, 0);
  const pathed = await mcp.createTransport('p', {enabled: true, transport: 'stdio', command: '/usr/local/bin/node', args: [], env: {EXTRA: '1'}}, 0);
  const envOf = transport => Object.values(transport).find(value => value && typeof value === 'object' && 'env' in value && 'command' in value).env;
  assert.deepEqual([envOf(named).PATH, envOf(named).EXTRA], ['/login/bin:/usr/bin', '1']);
  assert.notEqual(envOf(pathed).PATH, '/login/bin:/usr/bin');
  assert.equal(envOf(pathed).EXTRA, '1');
  mcp.configureMcpHost({loginShellPath: undefined});
});

test('a server whose settings change mid-call: the failing call drops only its own client, so the new one is kept and closed at shutdown (CLI-203)', async () => {
  const {createMcpManager} = await import('../src/aux-modules.ts');
  class McpError extends Error { constructor(code, text) { super(text); this.code = code; } }
  const ErrorCode = {ConnectionClosed: -32000}, open = new Set();
  let made = 0;
  class Client {
    constructor() { this.id = ++made; this.pending = []; }
    async connect() { open.add(this.id); }
    request() { return new Promise((resolve, reject) => this.pending.push({resolve, reject})); }
    // As the SDK's: a close rejects what is in flight with ConnectionClosed a moment later, once the process has gone.
    async close() {
      open.delete(this.id);
      await new Promise(resolve => setTimeout(resolve, 20));
      for (const call of this.pending) call.reject(new McpError(ErrorCode.ConnectionClosed, 'Connection closed'));
    }
  }
  const McpManager = createMcpManager({mcpManager: {DEFAULT_STARTUP_TIMEOUT_MS: 1e4, DEFAULT_TOOL_TIMEOUT_MS: 6e4, Client, McpError, ErrorCode, CallToolResultSchema: {},
    StdioClientTransport: class {}, createTransport: async () => ({close: async () => {}}), McpConnectionError: class extends Error {}, classifyMcpConnectionFailure: () => ({})}});
  const server = value => ({enabled: true, transport: 'stdio', command: 'x', env: {V: value}});
  const manager = new McpManager({servers: {a: server('1')}}), tick = ms => new Promise(resolve => setTimeout(resolve, ms));
  const first = manager.callTool('a', 'slow', {}).catch(error => error.message);
  await tick(5);
  manager.update({a: server('2')});
  void manager.callTool('a', 'next', {}).catch(() => {});
  assert.equal(await first, 'Connection closed', 'the call on the old settings ends');
  void manager.callTool('a', 'again', {}).catch(() => {});
  await tick(5);
  assert.deepEqual([made, [...open]], [2, [2]], 'the next calls share the one new client');
  await manager.shutdown();
  assert.deepEqual([...open], [], 'and shutdown closes it');
});

test('a server whose connect is still failing when its settings change: the failed connect drops only its own client (CLI-203)', async () => {
  const {createMcpManager} = await import('../src/aux-modules.ts');
  const open = new Set();
  let made = 0;
  class Client {
    constructor() { this.id = ++made; }
    // The first (the broken settings) fails to connect after a while; later ones connect at once.
    async connect() {
      if (this.id === 1) { await new Promise(resolve => setTimeout(resolve, 30)); throw new Error('startup timeout'); }
      open.add(this.id);
    }
    request() { return Promise.resolve({content: [], answeredBy: this.id}); }
    async close() { open.delete(this.id); }
  }
  const McpManager = createMcpManager({mcpManager: {DEFAULT_STARTUP_TIMEOUT_MS: 1e4, DEFAULT_TOOL_TIMEOUT_MS: 6e4, Client, McpError: class extends Error {}, ErrorCode: {ConnectionClosed: -32000},
    CallToolResultSchema: {}, StdioClientTransport: class {}, createTransport: async () => ({close: async () => {}}), McpConnectionError: class extends Error {},
    McpStdioConnectionError: class extends Error {}, classifyMcpConnectionFailure: () => ({})}});
  const server = value => ({enabled: true, transport: 'stdio', command: 'x', env: {V: value}});
  const manager = new McpManager({servers: {a: server('broken')}});
  const first = manager.callTool('a', 't', {}).catch(error => error.message);
  await new Promise(resolve => setTimeout(resolve, 5));
  manager.update({a: server('fixed')});
  assert.equal((await manager.callTool('a', 't', {})).answeredBy, 2);
  assert.equal(await first, 'startup timeout');
  assert.equal((await manager.callTool('a', 't', {})).answeredBy, 2, 'the fixed server keeps its client');
  assert.deepEqual([made, [...open]], [2, [2]]);
  await manager.shutdown();
  assert.deepEqual([...open], [], 'and shutdown closes it');
});

test('quit closes the managers\' servers and the pool\'s other ones side by side, each once', async () => {
  const [{createMcpManager}, {createMcpConnectionPool}, {closeMcpServers}] = await Promise.all([
    import('../src/aux-modules.ts'), import('../src/mcp/resilience.ts'), import('../src/namespaces/mcp.ts')]);
  const closing = [];
  let made = 0, finish;
  const finished = new Promise(resolve => { finish = resolve; });
  class Client {
    constructor() { this.id = ++made; }
    async connect() {}
    request() { return Promise.resolve({content: []}); }
    // A server slow to exit: its close ends only when the test lets it.
    async close() { closing.push(this.id); await finished; }
  }
  const pool = createMcpConnectionPool();
  const McpManager = createMcpManager({mcpManager: {DEFAULT_STARTUP_TIMEOUT_MS: 1e4, DEFAULT_TOOL_TIMEOUT_MS: 6e4, Client, McpError: class extends Error {},
    ErrorCode: {ConnectionClosed: -32000}, CallToolResultSchema: {}, StdioClientTransport: class {}, createTransport: async () => ({close: async () => {}}),
    McpConnectionError: class extends Error {}, McpStdioConnectionError: class extends Error {}, classifyMcpConnectionFailure: () => ({}), pool}});
  const server = value => ({enabled: true, transport: 'stdio', command: 'x', env: {V: value}});
  // Two accounts share one pooled server; a connection check outside the accounts' managers holds another.
  const accounts = [0, 1].map(accountId => new McpManager({servers: {a: server('shared')}}, {accountId})), check = new McpManager({servers: {a: server('checked')}});
  for (const manager of [...accounts, check]) await manager.callTool('a', 't', {});
  assert.deepEqual([made, pool.size()], [2, 2]);
  const closed = closeMcpServers(accounts, pool);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(closing.toSorted(), [1, 2], 'both servers are closing before either has finished');
  finish();
  await closed;
  assert.deepEqual([closing.length, pool.size()], [2, 0], 'each closed once');
});

