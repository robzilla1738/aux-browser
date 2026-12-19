import assert from 'node:assert/strict';
import {readFileSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {startTestDaemon, tempHome} from './helpers.mjs';

const server = await startTestDaemon(), api = await server.running.api();
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
const A = {accountId: 0};
const made = tempHome('aux-daemon-mcp-namespace-');
after(async () => (await server.close(), made.remove()));

// A server that answers only with its token in the environment, and lists two tools. It speaks the stdio protocol by hand
// (newline-delimited JSON-RPC) and imports nothing, so it starts in milliseconds even on a loaded machine: the daemon's
// check gives a local server 10 s to connect, which loading the whole SDK in the child could exceed under load.
const script = path.join(made.home, 'server.mjs');
writeFileSync(script, `
if (process.env.TOKEN !== 'abc') { console.error('missing API key'); process.exit(3); }
const tools = [{name: 'echo', inputSchema: {type: 'object'}}, {name: 'search', inputSchema: {type: 'object'}, annotations: {readOnlyHint: true}}];
const answer = (id, result) => process.stdout.write(JSON.stringify({jsonrpc: '2.0', id, result}) + '\\n');
let buffered = '';
process.stdin.on('data', chunk => {
  buffered += chunk;
  for (let end = buffered.indexOf('\\n'); end >= 0; end = buffered.indexOf('\\n')) {
    const line = buffered.slice(0, end).trim();
    buffered = buffered.slice(end + 1);
    if (!line) continue;
    const {id, method, params} = JSON.parse(line);
    if (id === undefined) continue;
    if (method === 'initialize') answer(id, {protocolVersion: params.protocolVersion, capabilities: {tools: {}}, serverInfo: {name: 'test', version: '1'}});
    else if (method === 'tools/list') answer(id, {tools});
    else if (method === 'ping') answer(id, {});
    else process.stdout.write(JSON.stringify({jsonrpc: '2.0', id, error: {code: -32601, message: 'Method not found'}}) + '\\n');
  }
});
`);
const local = (env = {TOKEN: 'abc'}) => ({enabled: true, transport: 'stdio', command: process.execPath, args: [script], env});

test('a local server: saved disabled until its check connects, its tools kept, its secrets never sent back, tested and deleted', async () => {
  const saved = await caller.mcp.saveServer({...A, name: 'docs', server: local()});
  assert.deepEqual([saved.connection, saved.settings.mcp.servers.docs.enabled, saved.settings.mcp.servers.docs.env, saved.settings.mcp.inventories.docs.tools.map(tool => tool.name)], [{status: 'connected', authStatus: 'not_required'}, true, {TOKEN: ''}, ['echo', 'search']]);
  assert.deepEqual(await caller.mcp.connectionStatus({...A, name: 'docs'}), {status: 'connected', authStatus: 'not_required'});
  // A test of the saved server sends its token blank: it comes from the stored server.
  assert.deepEqual(await caller.mcp.testConnection({...A, name: 'docs', server: local({TOKEN: ''})}), {status: 'connected'});
  // Saved again with the token blank: kept, and the server still answers.
  const again = await caller.mcp.saveServer({...A, name: 'docs', server: local({TOKEN: ''})});
  assert.deepEqual([again.connection, again.settings.mcp.servers.docs.enabled], [{status: 'connected', authStatus: 'not_required'}, true], 'an enabled local server is checked on every save');
  const off = await caller.mcp.setEnabled({...A, name: 'docs', enabled: false});
  assert.equal(off.mcp.servers.docs.enabled, false);
  const refreshed = await caller.mcp.refreshTools({...A, name: 'docs'});
  assert.equal(refreshed.connection.status, 'connected', refreshed.connection.message);
  const removed = await caller.mcp.deleteServer({...A, name: 'docs'});
  assert.deepEqual([removed.settings.mcp.servers.docs, removed.settings.mcp.inventories.docs, removed.credentialError], [undefined, undefined, undefined]);
});

test("a server that fails its check is saved disabled with why; an unknown one is refused", async () => {
  const saved = await caller.mcp.saveServer({...A, name: 'broken', server: local({})});
  assert.deepEqual([saved.connection.status, saved.connection.message, saved.settings.mcp.servers.broken.enabled], ['invalid_server', 'missing API key', false]);
  await assert.rejects(caller.mcp.setEnabled({...A, name: 'nobody', enabled: true}), {code: 'NOT_FOUND', message: "Unknown MCP server 'nobody'."});
  await caller.mcp.deleteServer({...A, name: 'broken'});
});

test('turning on a local server that fails to start is refused as a precondition, with its error line and not its stack', async () => {
  const crash = path.join(made.home, 'crash.mjs');
  writeFileSync(crash, `import '${path.join(made.home, 'missing.mjs')}';\n`);
  const saved = await caller.mcp.saveServer({...A, name: 'crash', server: {...local({}), args: [crash]}});
  assert.equal(saved.settings.mcp.servers.crash.enabled, false);
  // The row gets the reason line, and the whole of what node wrote (its stack) beside it.
  assert.deepEqual([saved.connection.status, saved.connection.message.match(/^Error \[ERR_MODULE_NOT_FOUND\]: Cannot find module '[^']*missing\.mjs'/) !== null], ['invalid_server', true]);
  assert.match(saved.connection.details, /\n\s+at /, 'node wrote a stack');
  assert.deepEqual(await caller.mcp.connectionStatus({...A, name: 'crash'}), saved.connection, 'the row reads the same');
  const refused = await caller.mcp.setEnabled({...A, name: 'crash', enabled: true}).catch(error => error);
  assert.equal(refused.code, 'PRECONDITION_FAILED');
  assert.match(refused.message, /^'crash' didn’t connect: Error \[ERR_MODULE_NOT_FOUND\]: Cannot find module '[^']*missing\.mjs'/);
  assert.doesNotMatch(refused.message, /\n/);
  assert.equal(refused.cause.message, saved.connection.details, 'the whole stderr stays the cause, for the log');
  await caller.mcp.deleteServer({...A, name: 'crash'});
});

test('excluded servers stay cold, shared discovery backs off, retries after expiry and supports explicit refresh', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  const {mcpRuntime} = await import('../src/namespaces/mcp.ts');
  const bindings = await api.bindings();
  const runtime = await mcpRuntime(server.running.daemon, bindings);
  const settings = bindings.settings(A.accountId);
  const wrapper = path.join(made.home, 'transient-server.mjs');
  const attempts = path.join(made.home, 'transient-server-attempts.txt');
  writeFileSync(wrapper, `
    import {appendFileSync, existsSync} from 'node:fs';
    const attempts = ${JSON.stringify(attempts)};
    const first = !existsSync(attempts);
    appendFileSync(attempts, 'started\\n');
    if (first) process.exit(3);
    await import('./server.mjs');
  `);
  const name = 'transient';
  settings.set('mcp', mcp => {
    mcp.servers[name] = {...local(), args: [wrapper]};
    mcp.inventories[name] = {tools: [{name: 'echo', inputSchema: {type: 'object'}}], refreshedAt: new Date().toISOString()};
    return mcp;
  });
  try {
    settings.set('projectMcpOff', () => ({atlas: [name]}));
    const prepare = () => runtime.prepare(A.accountId, {projectId: 'atlas', runtimeConfig: {mcpOff: []}});
    const inventory = () => settings.get('mcp').inventories[name];
    await runtime.prepare(A.accountId, {projectId: 'atlas'});
    await runtime.prepare(A.accountId, {runtimeConfig: {mcpOff: [name]}});
    assert.throws(() => statSync(attempts), {code: 'ENOENT'});
    await Promise.all([prepare(), prepare()]);
    assert.equal(readFileSync(attempts, 'utf8'), 'started\n');
    assert.equal(inventory().appProtocol, undefined);
    const failed = runtime.configurationKey(A.accountId);
    await prepare();
    assert.equal(readFileSync(attempts, 'utf8'), 'started\n');
    t.mock.timers.tick(2_000);
    assert.notEqual(runtime.configurationKey(A.accountId), failed, 'a loaded chat refreshes when backoff expires');
    await prepare();
    assert.equal(inventory().appProtocol, 1);
    assert.equal(inventory().catalogVersion, 1);
    assert.deepEqual(inventory().tools.map(tool => tool.name), ['echo', 'search']);
    assert.deepEqual(runtime.tools(A.accountId, {session: {permissionMode: 'guard'}}).map(tool => tool.name),
      ['mcp__transient__echo', 'mcp__transient__search']);
    assert.deepEqual(runtime.tools(A.accountId, {session: {permissionMode: 'read-only'}}).map(tool => [tool.name, tool.executionMode]),
      [['mcp__transient__search', 'parallel']]);
    await prepare();
    assert.equal(readFileSync(attempts, 'utf8'), 'started\nstarted\n');
    const hash = runtime.mcp.mcpConfigHash(name, settings.get('mcp').servers[name], A.accountId);
    runtime.backoff.recordFailure(hash, new Error('unavailable'));
    assert.equal((await runtime.made.inspectMcpConnection(A.accountId, name)).status, 'connected');
    assert.equal(runtime.backoff.check(hash).allowed, true);
    assert.equal((await caller.mcp.refreshTools({...A, name})).connection.status, 'connected');
  } finally {
    settings.set('projectMcpOff', () => ({}));
    await caller.mcp.deleteServer({...A, name});
  }
});

test('OAuth tools and discovery failures are private to their account, local schemas stay shared', async () => {
  const {mcpConfigHash} = await import('../src/mcp/resilience.ts');
  const remote = {enabled: true, transport: 'streamable-http', url: 'https://mcp.example', auth: {type: 'auto'}};
  assert.notEqual(mcpConfigHash('docs', remote, 0), mcpConfigHash('docs', remote, 1));
  assert.equal(mcpConfigHash('docs', local(), 0), mcpConfigHash('docs', local(), 1));
});

test('configured names round-trip without truncation or inherited object entries', async () => {
  for (const name of ['x'.repeat(48), `${'x'.repeat(48)}-other`, 'Research · documents.example', 'bad name!', 'constructor', 'toString']) {
    await assert.rejects(caller.mcp.connectionStatus({...A, name}), /Unknown MCP server/);
    const saved = await caller.mcp.saveServer({...A, name, server: local()});
    assert.equal(saved.connection.status, 'connected', `${name}: ${JSON.stringify(saved.connection)}`);
    assert.equal(Object.hasOwn(saved.settings.mcp.servers, name), true);
    assert.deepEqual(await caller.mcp.testConnection({...A, name, server: local({TOKEN: ''})}), {status: 'connected'});
    assert.equal((await caller.mcp.refreshTools({...A, name})).connection.status, 'connected');
    const renamed = `${name} renamed`;
    const changed = await caller.mcp.saveServer({...A, previousName: name, name: renamed, server: local({TOKEN: ''})});
    assert.equal(Object.hasOwn(changed.settings.mcp.servers, name), false);
    assert.equal(Object.hasOwn(changed.settings.mcp.servers, renamed), true);
    const removed = await caller.mcp.deleteServer({...A, name: renamed});
    assert.equal(removed.credentialError, undefined);
    assert.equal(Object.hasOwn(removed.settings.mcp.servers, renamed), false);
  }
  for (const name of ['', '__proto__']) await assert.rejects(caller.mcp.saveServer({...A, name, server: local()}));
});

test('ordinary MCP streams use the caller signal and OAuth requests keep their own deadline', async t => {
  const {secureMcpFetch, secureOAuthFetch, OAUTH_REQUEST_TIMEOUT_MS} = await import('../src/mcp/oauth.ts');
  const timer = AbortSignal.abort(new Error('OAuth deadline'));
  const deadline = t.mock.method(AbortSignal, 'timeout', () => timer);
  const signals = [];
  t.mock.method(globalThis, 'fetch', async (_input, {signal}) => {
    signals.push(signal);
    signal?.throwIfAborted();
    return new Response('stream');
  });
  const connection = new AbortController();
  assert.equal(await (await secureMcpFetch('https://mcp.example/tool', {signal: connection.signal})).text(), 'stream');
  assert.equal(signals[0], connection.signal);
  assert.equal(deadline.mock.callCount(), 0);
  await assert.rejects(secureOAuthFetch('https://mcp.example/token', {signal: connection.signal}), /OAuth deadline/);
  assert.deepEqual(deadline.mock.calls[0].arguments, [OAUTH_REQUEST_TIMEOUT_MS]);
});

test('OAuth state in the secure store as today: one value per server and an index, validated, tied to the server\'s identity, and a clear stops an update under way', async () => {
  const oauth = await import('../src/mcp/oauth.ts'), store = await import('../src/secure-store.ts'), {allowedSecureKey, SECURE_STORE_FAILED} = await import('../src/secure-families.ts');
  const saved = new Map(), commands = [];
  // The host's secure store, as its synchronous commands answer: a key outside the families refused with its one error, a
  // missing item {data: null}.
  const run = (command, json) => {
    const {key, data} = JSON.parse(json);
    commands.push(`${command} ${key}`);
    if (!allowedSecureKey(key)) return JSON.stringify({error: SECURE_STORE_FAILED});
    if (command === 'secure-save') saved.set(key, data);
    if (command === 'secure-clear') saved.delete(key);
    return JSON.stringify(command === 'secure-read' ? {data: saved.get(key) ?? null} : {ok: true});
  };
  const secrets = oauth.createMcpSecrets(store.nativeSecureStore(run));
  const Provider = oauth.mcpOAuthProviderClass(secrets, () => 'http://127.0.0.1:21520/mcp/oauth/callback');
  const remote = {enabled: true, transport: 'streamable-http', url: 'https://MCP.example/mcp', auth: {type: 'auto'}};
  const provider = new Provider({accountId: 3, serverName: 'docs', settings: remote});
  provider.saveTokens({access_token: 't', token_type: 'bearer'});
  provider.saveCodeVerifier('v');
  assert.deepEqual([JSON.parse(saved.get('mcp:3:docs')), JSON.parse(saved.get('mcp:index:3'))], [{tokens: {access_token: 't', token_type: 'bearer'}, identity: 'https://mcp.example/mcp|', codeVerifier: 'v'}, ['docs']]);
  assert.deepEqual([provider.clientMetadata.client_name, provider.clientMetadata.grant_types], ['Aux Browser', ['authorization_code', 'refresh_token']]);
  secrets.clearCodeVerifier(3, 'docs');
  assert.throws(() => provider.codeVerifier(), /No code verifier/);
  // A client id in settings changes the identity: the stored value reads as empty, and the secret goes with the id.
  const given = {...remote, auth: {type: 'auto', clientId: 'mine'}};
  secrets.setClientSecret(3, 'docs', given, '  s3cret  ');
  const withId = new Provider({accountId: 3, serverName: 'docs', settings: given});
  assert.deepEqual([await withId.clientInformation(), withId.tokens(), provider.tokens()], [{client_id: 'mine', client_secret: 's3cret'}, undefined, undefined]);
  assert.throws(() => withId.redirectToAuthorization(new URL('http://auth.example/authorize')), /OAuth authorization endpoints must use HTTPS, or HTTP on your own network\./);
  assert.doesNotThrow(() => withId.redirectToAuthorization(new URL('http://localhost:8787/authorize')), 'a local identity server');
  // A client secret holding a 1Password reference is stored as typed and read only when the SDK asks for it.
  const REF = 'op://Private/Docs MCP/client secret', read = [];
  secrets.setClientSecret(3, 'docs', given, REF);
  assert.equal(JSON.parse(saved.get('mcp:3:docs')).clientSecret, REF);
  const Reading = oauth.mcpOAuthProviderClass(secrets, () => '', async value => (read.push(value), 'from-1password'));
  assert.deepEqual([await new Reading({accountId: 3, serverName: 'docs', settings: given}).clientInformation(), read], [{client_id: 'mine', client_secret: 'from-1password'}, [REF]]);
  secrets.setClientSecret(3, 'docs', given, 's3cret');
  // A clear while a flow is under way: its later write fails rather than writing the credential back.
  const flow = new Provider({accountId: 3, serverName: 'docs', settings: given});
  secrets.clear(3, 'docs');
  assert.throws(() => flow.saveTokens({access_token: 'late', token_type: 'bearer'}), /The OAuth credential changed while it was being updated\./);
  assert.deepEqual([saved.has('mcp:3:docs'), saved.has('mcp:index:3')], [false, false], 'the index is cleared when empty');
  saved.set('mcp:3:bad', '{"tokens": 5}');
  assert.throws(() => secrets.read(3, 'bad', ''), /Stored OAuth credential for 'bad' is invalid\./);
  await assert.rejects(oauth.secureOAuthFetch('http://example.com/token'), /must use HTTPS/);
  // A redirect to another host is followed, as an identity provider's hand-off needs, without the first host's credentials.
  const {createServer} = await import('node:http');
  const listen = handler => new Promise(resolve => { const made = createServer(handler).listen(0, '127.0.0.1', () => resolve(made)); });
  const far = await listen((request, response) => response.end(JSON.stringify({method: request.method, authorization: request.headers.authorization ?? null})));
  const near = await listen((_request, response) => { response.writeHead(303, {location: `http://localhost:${far.address().port}/token`}); response.end(); });
  try {
    const followed = await oauth.secureOAuthFetch(`http://127.0.0.1:${near.address().port}/start`, {method: 'POST', body: 'x=1', headers: {authorization: 'Bearer secret'}});
    assert.deepEqual(await followed.json(), {method: 'GET', authorization: null});
    // On the same host the token stays, as in 709.
    const same = await listen((request, response) => {
      if (request.url === '/start') return (response.writeHead(302, {location: '/token'}), response.end());
      if (request.url === '/post-start') return (response.writeHead(307, {location: '/post-target'}), response.end('redirecting'));
      const chunks = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => response.end(JSON.stringify({
        method: request.method,
        authorization: request.headers.authorization ?? null,
        contentType: request.headers['content-type'] ?? null,
        body: Buffer.concat(chunks).toString('utf8'),
      })));
    });
    try {
      const kept = await oauth.secureOAuthFetch(`http://127.0.0.1:${same.address().port}/start`, {headers: {authorization: 'Bearer secret'}});
      assert.equal((await kept.json()).authorization, 'Bearer secret');
      // Request objects preserve method, headers, and body across same-host 307 redirects.
      const req = new Request(`http://127.0.0.1:${same.address().port}/post-start`, {
        method: 'POST',
        headers: {authorization: 'Bearer req-token', 'content-type': 'application/json'},
        body: JSON.stringify({hello: 'world'}),
      });
      const preserved = await oauth.secureOAuthFetch(req);
      assert.deepEqual(await preserved.json(), {
        method: 'POST',
        authorization: 'Bearer req-token',
        contentType: 'application/json',
        body: '{"hello":"world"}',
      });
    } finally { same.close(); }
  } finally { near.close(); far.close(); }
  // Outside Aux the same keys go to a file only the user can read.
  const file = path.join(made.home, 'secure-store.json');
  store.fileSecureStore(file).save('mcp:0:x', '{}');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  // Wide names use the new family; they never widen the legacy raw-key grammar.
  for (const name of ['x'.repeat(33), 'docs.example']) {
    const wide = new Provider({accountId: 3, serverName: name, settings: remote});
    wide.saveTokens({access_token: 't', token_type: 'bearer'});
    assert.equal(wide.tokens().access_token, 't');
    assert.equal(saved.has(`mcp:3:${name}`), false);
    assert.throws(() => store.fileSecureStore(file).save(`mcp:0:${name}`, '{}'), {message: SECURE_STORE_FAILED});
  }
});

test('one address rule for a remote server: saving it and connecting to it take HTTPS, or HTTP on the person\'s own Mac, LAN or tailnet (CLI-205, un-nerf R3)', async () => {
  const [{isAllowedMcpUrl}, {createTransport}, bindings] = await Promise.all([import('../src/mcp/url.ts'), import('../src/mcp/mcp.ts'), api.bindings()]);
  const urls = ['http://example.com/mcp', 'http://127.0.0.1:9/mcp', 'https://example.com/mcp', 'http://app.localhost:3000/mcp', 'http://192.168.1.20:8080/mcp', 'http://100.70.1.2/mcp', 'http://gpu.local/mcp', 'http://169.254.169.254/mcp'];
  const remote = url => ({enabled: true, transport: 'streamable-http', url, auth: {type: 'none'}});
  assert.deepEqual(urls.map(url => isAllowedMcpUrl(new URL(url))), [false, true, true, true, true, true, true, true]);
  assert.deepEqual(urls.map(url => bindings.schema('mcpServerSettingsSchema').safeParse(remote(url)).success), [false, true, true, true, true, true, true, true], 'saved by the same rule');
  assert.ok(await createTransport('dev', remote(urls[3]), 0), 'and connected by it');
  await assert.rejects(createTransport('far', remote(urls[0]), 0), /must use HTTPS, or HTTP on this Mac or your own network/);
});

test('an open chat\'s MCP tools reach the servers as Settings has them now; a change ends only the servers it touches, the last one too (CLI-203)', async () => {
  const {mcpRuntime} = await import('../src/namespaces/mcp.ts');
  const runtime = await mcpRuntime(server.running.daemon, await api.bindings());
  const pidFile = path.join(made.home, 'live-server.pid'), wrapper = path.join(made.home, 'live-server.mjs');
  writeFileSync(wrapper, `import {writeFileSync} from 'node:fs';\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nawait import('./server.mjs');\n`);
  // A local server gets 10 s to start (DEFAULT_STARTUP_TIMEOUT_MS), and under the machine's heaviest load (a Chromium build) a
  // start can take longer. That is the load, not what this test checks, so a start that timed out is asked again, twice at most.
  const started = async (start, timedOut) => { for (let tries = 1; ; tries++) { const result = await start(); if (tries === 3 || !timedOut(result)) return result; } };
  const saved = await started(() => caller.mcp.saveServer({...A, name: 'one', server: {...local(), args: [wrapper]}}), result => result.connection.status === 'unreachable' && result.connection.message === 'The connection timed out.');
  assert.equal(saved.connection.status, 'connected', saved.connection.message);
  const echo = runtime.tools(A.accountId, {session: {permissionMode: 'guard'}}).find(tool => tool.name === 'mcp__one__echo');
  const said = () => started(async () => (await echo.execute('call', {})).content.map(part => part.text).join(''), text => /timed out|timeout/i.test(text));
  assert.match(await said(), /Method not found/, 'the server answers (it has no tools/call)');
  const pid = Number(readFileSync(pidFile, 'utf8'));
  // Another server saved and removed: the chat's tool still reaches its server, the same process all along.
  await caller.mcp.saveServer({...A, name: 'two', server: local()});
  assert.match(await said(), /Method not found/);
  await caller.mcp.deleteServer({...A, name: 'two'});
  assert.match(await said(), /Method not found/);
  assert.equal(Number(readFileSync(pidFile, 'utf8')), pid, 'a change to another server leaves this one running');
  await caller.mcp.deleteServer({...A, name: 'one'});
  assert.match(await said(), /Unknown MCP server 'one'/, 'a deleted server is no longer called');
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  // Its end is waited for as long as a loaded machine may take; it is usually within milliseconds.
  for (let tries = 0; alive() && tries < 600; tries++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(alive(), false, 'its process ended with the last server');
});
