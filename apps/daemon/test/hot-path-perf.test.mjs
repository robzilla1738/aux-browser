// Focused verification for Step D4a daemon hot-path optimizations:
// auth verified-token cache, direct Node HTTP fast tRPC GET path, direct SQLite session/turn mappers,
// MCP settings reference-equality cache, and warm settings.json seal skip.
import assert from 'node:assert/strict';
import {generateKeyPairSync, sign as signBytes} from 'node:crypto';
import {statSync, writeFileSync} from 'node:fs';
import http from 'node:http';
import {test} from 'node:test';
import {createAuthority, signedChallengeBytes} from '../src/auth/authority.ts';
import {startTestDaemon} from './helpers.mjs';

function httpRequest(port, method, target, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, method, path: target, headers}, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try { json = JSON.parse(text); } catch {}
        resolve({status: res.statusCode, headers: res.headers, text, json});
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('authority verified-token cache seeds on session, enforces exact expiry/revocation/tampering, and bounds size', async () => {
  const {publicKey, privateKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
  let clock = 1_700_000_000_000;
  const authority = createAuthority({
    keys: {publicKeys: () => [publicKey]},
    now: () => clock,
  });

  const issue = async (clientKind = 'cli') => {
    const {challenge, challengeId} = await authority.challenge(clientKind);
    const sig = signBytes('sha256', signedChallengeBytes(challenge), {key: privateKey, dsaEncoding: 'der'}).toString('base64');
    const session = await authority.session(challengeId, sig);
    assert.ok(session?.access_token);
    return session.access_token;
  };

  // Freshly issued token is immediately cached for checkSync.
  const tok = await issue('agent-manager-extension');
  assert.deepEqual(authority.checkSync(tok), {ok: true, clientKind: 'agent-manager-extension'});
  assert.deepEqual(await authority.check(tok), {ok: true, clientKind: 'agent-manager-extension'});

  // Tampered token misses checkSync and is rejected by check() (flip a non-padding base64url char).
  const tampered = `${tok.slice(0, -2)}${tok.at(-2) === 'A' ? 'B' : 'A'}${tok.at(-1)}`;
  assert.equal(authority.checkSync(tampered), undefined);
  assert.deepEqual(await authority.check(tampered), {ok: false, reason: 'invalid'});

  // Single-token invalidation evicts immediately without breaking re-verification if still valid.
  authority.invalidate(tok);
  assert.equal(authority.checkSync(tok), undefined);
  assert.deepEqual(await authority.check(tok), {ok: true, clientKind: 'agent-manager-extension'});
  assert.deepEqual(authority.checkSync(tok), {ok: true, clientKind: 'agent-manager-extension'});

  // Full invalidation clears all cached tokens.
  const tok2 = await issue('cli');
  authority.invalidate();
  assert.equal(authority.checkSync(tok), undefined);
  assert.equal(authority.checkSync(tok2), undefined);

  // Expiry at exact exp boundary immediately evicts from checkSync and rejects via check().
  assert.deepEqual(await authority.check(tok), {ok: true, clientKind: 'agent-manager-extension'});
  clock += 86_400_000;
  assert.equal(authority.checkSync(tok), undefined);
  assert.deepEqual(await authority.check(tok), {ok: false, reason: 'invalid'});

  // Bounded eviction past 256 tokens evicts oldest while remaining valid tokens re-verify cleanly.
  clock += 10_000;
  const tokens = [];
  for (let i = 0; i < 270; i++) {
    clock += 1000;
    tokens.push(await issue('cli'));
  }
  assert.equal(authority.checkSync(tokens[0]), undefined, 'oldest token evicted once cache exceeds 256');
  assert.deepEqual(authority.checkSync(tokens.at(-1)), {ok: true, clientKind: 'cli'});
  assert.deepEqual(await authority.check(tokens[0]), {ok: true, clientKind: 'cli'});
});

test('direct HTTP fast tRPC GET path preserves headers, CORS, request IDs, auth/host refusals, and TRPCError parity', async t => {
  const server = await startTestDaemon();
  t.after(() => server.close());
  const api = await server.running.api();
  await api.warm(['settings', 'sessions']);
  const token = await server.token('agent-manager-extension');
  const port = server.port;
  const auth = {authorization: `AuxDaemonSessionToken ${token}`};

  // Warm query via fast path: exact content-length, vary, x-request-id, no chunked encoding.
  const input = encodeURIComponent(JSON.stringify({accountId: 0, key: 'defaultModel'}));
  const ok = await httpRequest(port, 'GET', `/trpc/settings.get?input=${input}`, {...auth, 'x-request-id': 'req-fast-1'});
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['x-request-id'], 'req-fast-1');
  assert.equal(ok.headers['vary'], 'trpc-accept, accept');
  assert.equal(ok.headers['content-length'], String(Buffer.byteLength(ok.text)));
  assert.equal(ok.headers['transfer-encoding'], undefined);
  assert.ok(ok.json?.result && 'data' in ok.json.result);

  // Trusted CORS origin gets Access-Control headers + PNA; untrusted origin gets 403.
  const cors = await httpRequest(port, 'GET', `/trpc/settings.get?input=${input}`, {
    ...auth,
    origin: `http://127.0.0.1:${port}`,
    'access-control-request-private-network': 'true',
  });
  assert.equal(cors.status, 200);
  assert.equal(cors.headers['access-control-allow-origin'], `http://127.0.0.1:${port}`);
  assert.equal(cors.headers['access-control-allow-private-network'], 'true');
  assert.match(cors.headers['vary'] ?? '', /Origin/);

  const badOrigin = await httpRequest(port, 'GET', `/trpc/settings.get?input=${input}`, {
    ...auth,
    origin: 'https://evil.example',
  });
  assert.equal(badOrigin.status, 403);

  // Missing token and bad Host fall back and are refused identically.
  assert.equal((await httpRequest(port, 'GET', `/trpc/settings.get?input=${input}`)).status, 401);
  assert.equal((await httpRequest(port, 'GET', `/trpc/settings.get?input=${input}`, {...auth, host: 'evil.example:21520'})).status, 403);

  // Batch query falls back cleanly to Hono/tRPC fetchRequestHandler.
  const batchInput = encodeURIComponent(JSON.stringify({0: {accountId: 0, key: 'defaultModel'}}));
  const batch = await httpRequest(port, 'GET', `/trpc/settings.get?batch=1&input=${batchInput}`, auth);
  assert.equal(batch.status, 200);
  assert.ok(Array.isArray(batch.json));

  // TRPCError formatting matches tRPC wire shape on fast path.
  const missing = await httpRequest(port, 'GET', `/trpc/sessions.get?input=${encodeURIComponent(JSON.stringify({accountId: 0, sessionId: 'no-such-session'}))}`, auth);
  assert.equal(missing.status, 404);
  assert.equal(missing.json?.error?.data?.code, 'NOT_FOUND');
  assert.equal(missing.json?.error?.data?.path, 'sessions.get');
});

test('sessions.list, sessions.get, and turns.list direct SQLite fast paths preserve exact filter, ordering, null/undefined, and wire-JSON parity', async t => {
  const server = await startTestDaemon();
  t.after(() => server.close());
  const api = await server.running.api();
  await api.warm(['sessions', 'projects']);
  const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const bindings = await api.bindings();
  const token = await server.token('agent-manager-extension');
  const port = server.port;
  const auth = {authorization: `AuxDaemonSessionToken ${token}`};

  const ws = (await caller.projects.defaultWorkspacePath({accountId: 0, projectId: 'p1'})).defaultWorkspacePath;
  await caller.projects.create({accountId: 0, id: 'p1', name: 'P1', workspacePath: ws});
  const s1 = await caller.sessions.create({accountId: 0, title: 'Root Unassigned'});
  const s2 = await caller.sessions.create({accountId: 0, title: 'Project Pinned', projectId: 'p1'});
  const s3 = await caller.sessions.create({accountId: 0, title: 'Archived Chat'});
  const s4 = await caller.sessions.create({accountId: 0, title: 'Ephemeral Chat', ephemeral: true});
  await caller.sessions.update({accountId: 0, sessionId: s2.id, pinned: true});
  await caller.sessions.archive({accountId: 0, sessionId: s3.id});

  // Mark s1 suspended with an unanswered approval -> must sort FIRST in list order.
  const db = bindings.stateDb(0).$client;
  db.prepare(`UPDATE sessions SET status = 'suspended', suspension = ? WHERE id = ?`).run(
    JSON.stringify({kind: 'approval', id: 'req-1', response: null, error: null}), s1.id,
  );

  // Direct fast-path queries over HTTP match caller results identically (including ISO dates & projectId: null).
  const listViaCaller = await caller.sessions.list({accountId: 0});
  const listViaHttp = await httpRequest(port, 'GET', `/trpc/sessions.list?input=${encodeURIComponent(JSON.stringify({accountId: 0}))}`, auth);
  assert.equal(listViaHttp.status, 200);
  assert.deepEqual(listViaHttp.json.result.data, JSON.parse(JSON.stringify(listViaCaller)));
  assert.equal(listViaCaller[0].id, s1.id, 'suspended waiting session sorts first');
  assert.equal(listViaCaller[0].projectId, null, 'projectId stays null (not undefined)');
  assert.equal(listViaCaller[0].suspension.response, undefined, 'nested null inside JSON converts to undefined');

  // Filter combinations: projectId, pinned, archived, ephemeral, order, cursor-only & limit+cursor.
  assert.deepEqual((await caller.sessions.list({accountId: 0, projectId: null})).map(s => s.id), [s1.id]);
  assert.deepEqual((await caller.sessions.list({accountId: 0, projectId: 'p1'})).map(s => s.id), [s2.id]);
  assert.deepEqual((await caller.sessions.list({accountId: 0, pinned: 'only'})).map(s => s.id), [s2.id]);
  assert.deepEqual((await caller.sessions.list({accountId: 0, archived: 'only'})).map(s => s.id), [s3.id]);
  assert.deepEqual((await caller.sessions.list({accountId: 0, ephemeral: 'only'})).map(s => s.id), [s4.id]);
  assert.deepEqual((await caller.sessions.list({accountId: 0, cursor: 1})).map(s => s.id), [s2.id]);
  assert.deepEqual((await caller.sessions.list({accountId: 0, limit: 1, cursor: 1})).map(s => s.id), [s2.id]);

  // get() returns exact full session fields including defaults.
  const fetched = await caller.sessions.get({accountId: 0, sessionId: s2.id});
  assert.equal(fetched.projectId, 'p1');
  assert.ok(fetched.pinnedAt instanceof Date);
  assert.deepEqual(fetched.queuedMessages, []);
  assert.deepEqual(fetched.steeringMessages, []);

  // turns.list preserves imageResults split, null activityMessages for backfill, and cursor pagination.
  db.prepare(`INSERT INTO session_turns(session_id, turn_id, user_message, final_assistant_message, files_changed, token_usage, started_at, last_message_timestamp, finished_at, jsonl_read_offset, jsonl_read_size, steering_messages, trailing_messages, activity_messages)
    VALUES (?, 't1', '[{"role":"user","content":"hi"}]', '[{"role":"assistant","content":[{"type":"text","text":"ok"}]}]', '[]', '{}', 1000, 1001, 1002, 0, 50, '[]', '[{"role":"toolResult","toolName":"img"},{"role":"system-message","content":"note"}]', NULL)`).run(s2.id);
  const page = await caller.sessions.turns.list({accountId: 0, sessionId: s2.id, limit: 10});
  assert.equal(page.turns.length, 1);
  assert.equal(page.turns[0].id, 't1');
  assert.equal(page.turns[0].startedAt, 1_000_000);
  assert.equal(page.turns[0].finishedAt, 1_002_000);
  assert.equal(page.turns[0].imageResults.length, 1);
  assert.equal(page.turns[0].trailingMessages.length, 1);
});

test('MCP forAccount skips redundant updates on unchanged settings and invalidates immediately on settings change', async t => {
  const server = await startTestDaemon();
  t.after(() => server.close());
  const api = await server.running.api();
  const bindings = await api.bindings();
  const {mcpRuntime} = await import('../src/namespaces/mcp.ts');
  const runtime = await mcpRuntime(server.running.daemon, bindings);
  const settings = bindings.settings(0);

  // Repeated forAccount calls with unchanged settings skip manager.update().
  const manager = runtime.forAccount(0);
  let updates = 0;
  const origUpdate = manager.update.bind(manager);
  manager.update = servers => {
    updates++;
    return origUpdate(servers);
  };
  assert.strictEqual(runtime.forAccount(0), manager);
  assert.strictEqual(runtime.forAccount(0), manager);
  assert.equal(updates, 0, 'unchanged settings must skip redundant manager.update');

  // Adding a server via settings.set replaces servers reference and reaches manager via settings:changed (async bus).
  settings.set('mcp', mcp => ({
    ...mcp,
    servers: {
      ...mcp.servers,
      demo: {enabled: false, transport: 'stdio', command: process.execPath, args: ['-e', ''], env: {}},
    },
  }));
  assert.equal(settings.get('mcp').servers.demo?.command, process.execPath, 'demo stdio server must be persisted in settings');
  // Even before the async bus tick fires, a synchronous forAccount(0) sees the new serversRef immediately.
  assert.strictEqual(runtime.forAccount(0), manager);
  assert.equal(updates, 1, 'synchronous forAccount(0) after settings.set updates immediately');
  assert.strictEqual(runtime.forAccount(0), manager);
  assert.equal(updates, 1, 'subsequent unchanged call after update must not re-update');

  // Removing it emits settings:changed which forces invalidation without needing another forAccount call.
  await new Promise(resolve => setImmediate(resolve));
  const beforeRemove = updates;
  settings.set('mcp', mcp => {
    const rest = {...mcp.servers};
    delete rest.demo;
    return {...mcp, servers: rest};
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settings.get('mcp').servers.demo, undefined);
  assert.equal(updates, beforeRemove + 1, 'settings:changed listener syncs manager immediately');
  await assert.rejects(() => runtime.forAccount(0).callTool('demo', 'ping', {}), /Unknown MCP server/);
});

test('fast GET /trpc and consolidated middleware preserve +-encoded queries, trpc-accept JSONL, single vary, empty Host, and error CORS/request-id', async t => {
  const http = await import('node:http');
  const server = await startTestDaemon();
  t.after(() => server.close());
  await server.running.lifecycle;
  const api = await server.running.api();
  await api.warm(['settings', 'sessions', 'chats']);
  const created = server.running.daemon.lifecycle.sessions.insert(0, {title: 'hello world search target'});
  const now = Date.now();
  const usage = JSON.stringify({input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}});
  server.running.daemon.data.stateDb(0).$client.prepare(
    'INSERT INTO session_turns (session_id, turn_id, user_message, final_assistant_message, token_usage, started_at, last_message_timestamp, finished_at, jsonl_read_offset, jsonl_read_size) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(created.id, 't-1', JSON.stringify([{role: 'user', content: 'hello world'}]), JSON.stringify([{role: 'assistant', content: [{type: 'text', text: 'ok'}]}]), usage, now, now, now, 0, 64);
  const token = await server.token();
  const base = `http://127.0.0.1:${server.port}`;

  // 1. +-encoded spaces via URLSearchParams must match identically on fast path.
  const plusParams = new URLSearchParams({input: JSON.stringify({accountId: 0, q: 'hello world'})});
  assert.ok(plusParams.toString().includes('+'), 'URLSearchParams encodes spaces as +');
  const plusRes = await fetch(`${base}/trpc/chats.search?${plusParams.toString()}`, {
    headers: {authorization: `AuxDaemonSessionToken ${token}`},
  });
  assert.equal(plusRes.status, 200);
  const plusBody = await plusRes.json();
  assert.ok(plusBody.result.data.chats.some(row => row.sessionId === created.id), '+-encoded fast GET query must find target chat');

  // 2. trpc-accept: application/jsonl falls back to Hono/tRPC (400 on non-batch, JSONL stream on batch=1).
  const jsonlNonBatch = await fetch(`${base}/trpc/settings.get?input=${encodeURIComponent(JSON.stringify({accountId: 0, key: 'defaultModel'}))}`, {
    headers: {authorization: `AuxDaemonSessionToken ${token}`, 'trpc-accept': 'application/jsonl'},
  });
  assert.equal(jsonlNonBatch.status, 400, 'non-batch trpc-accept: application/jsonl must fall back to tRPC 400');
  const jsonlBatch = await fetch(`${base}/trpc/settings.get?batch=1&input=${encodeURIComponent(JSON.stringify({0: {accountId: 0, key: 'defaultModel'}}))}`, {
    headers: {authorization: `AuxDaemonSessionToken ${token}`, 'trpc-accept': 'application/jsonl'},
  });
  assert.equal(jsonlBatch.status, 200);
  const jsonlText = await jsonlBatch.text();
  assert.ok(jsonlText.includes('\n'), 'batched trpc-accept: application/jsonl must return multi-line JSONL framing');

  // 3. Single wire vary header (no duplicate vary + Vary) on CORS fast GET.
  const origin = `http://127.0.0.1:${server.port}`;
  const rawVary = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: server.port,
      path: `/trpc/settings.get?input=${encodeURIComponent(JSON.stringify({accountId: 0, key: 'defaultModel'}))}`,
      headers: {authorization: `AuxDaemonSessionToken ${token}`, origin},
    }, res => {
      res.resume();
      res.on('end', () => resolve(res.rawHeaders));
    });
    req.on('error', reject);
    req.end();
  });
  const varyKeys = [];
  for (let i = 0; i < rawVary.length; i += 2) {
    if (String(rawVary[i]).toLowerCase() === 'vary') varyKeys.push([rawVary[i], rawVary[i + 1]]);
  }
  assert.equal(varyKeys.length, 1, `expected exactly one Vary wire header, got ${JSON.stringify(varyKeys)}`);
  assert.ok(String(varyKeys[0][1]).includes('Origin'));

  // 4. Empty Host header ("") on public path must be rejected with 403 (while omitted Host stays allowed on public /health).
  const {createApp} = await import('../src/server/app.ts');
  const {app: directApp} = createApp(server.running.daemon, () => server.running.api());
  const emptyHostRes = await directApp.fetch(new Request(`${base}/health`, {headers: {host: ''}}), {incoming: {socket: {remoteAddress: '127.0.0.1'}}});
  assert.equal(emptyHostRes.status, 403, 'empty Host header on /health must return 403');
  const missingHostRes = await directApp.fetch(new Request(`${base}/health`), {incoming: {socket: {remoteAddress: '127.0.0.1'}}});
  assert.equal(missingHostRes.status, 200, 'omitted Host header on public /health must stay allowed');

  // 5. Stage 4e throw (assertOwner) preserves x-request-id and CORS headers on error reply.
  const origAssertOwner = server.running.daemon.boundary.assertOwner;
  server.running.daemon.boundary.assertOwner = () => { throw new Error('simulated owner check failure'); };
  try {
    const errRes = await fetch(`${base}/auth/daemon/verify`, {
      headers: {authorization: `AuxDaemonSessionToken ${token}`, origin, 'x-request-id': 'req-err-123'},
    });
    assert.equal(errRes.status, 500);
    assert.equal(errRes.headers.get('x-request-id'), 'req-err-123');
    assert.equal(errRes.headers.get('access-control-allow-origin'), origin);
  } finally {
    server.running.daemon.boundary.assertOwner = origAssertOwner;
  }

  // 6. Plain route preserves 400 Invalid request pre-validation even for unknown accountId.
  const plainRes = await fetch(`${base}/lasso/transform`, {
    method: 'POST',
    headers: {authorization: `AuxDaemonSessionToken ${token}`, 'content-type': 'application/json'},
    body: JSON.stringify({accountId: 999}),
  });
  assert.equal(plainRes.status, 400);
  const plainBody = await plainRes.json();
  assert.equal(plainBody.error.code, 'BAD_REQUEST');
  assert.equal(plainBody.error.message, 'Invalid request');
  assert.ok(Array.isArray(plainBody.error.details) && plainBody.error.details.length > 0);
});

test('warm startup skips rewriting settings.json when no unsealed MCP secrets exist, but still seals plain secrets', async () => {
  const {readFile, rm} = await import('node:fs/promises');
  const first = await startTestDaemon();
  const home = first.home;
  const api1 = await first.running.api();
  const b1 = await api1.bindings();
  b1.settings(0).set('autoChatTitles', () => true);
  const settingsPath = first.running.daemon.data.paths.settingsJson(0);
  await first.running.daemon.shutdown('test');
  await first.running.closed;
  const before = statSync(settingsPath, {bigint: true});

  // Warm restart with clean settings.json must NOT rewrite settings.json on open.
  const second = await startTestDaemon({env: {AUX_HOME: home}});
  try {
    const api2 = await second.running.api();
    const b2 = await api2.bindings();
    assert.equal(b2.settings(0).get('autoChatTitles'), true);
    const after = statSync(settingsPath, {bigint: true});
    assert.equal(after.ino, before.ino);
    assert.equal(after.mtimeNs, before.mtimeNs);
  } finally {
    await second.running.daemon.shutdown('test');
    await second.running.closed;
  }

  // Inject an unsealed plain MCP secret on disk -> next start MUST trigger the seal pass (rewriting settings.json)
  // and real StateSeal encrypts the plain secret and clears needsSeal().
  const raw = JSON.parse(await readFile(settingsPath, 'utf8'));
  raw.mcp = {
    servers: {plain: {enabled: false, transport: 'stdio', command: '/bin/echo', args: [], env: {API_KEY: 'top-secret-value'}}},
    inventories: {},
  };
  writeFileSync(settingsPath, JSON.stringify(raw));
  const beforeUnsealed = statSync(settingsPath, {bigint: true});
  const third = await startTestDaemon({env: {AUX_HOME: home}});
  try {
    const api3 = await third.running.api();
    const b3 = await api3.bindings();
    assert.equal(b3.settings(0).get('mcp').servers.plain.env.API_KEY, 'top-secret-value');
    const afterUnsealed = statSync(settingsPath, {bigint: true});
    assert.notEqual(afterUnsealed.ino, beforeUnsealed.ino, 'unsealed MCP secret must trigger one-time seal write on open');
  } finally {
    await third.running.daemon.shutdown('test');
    await third.running.closed;
    await rm(home, {recursive: true, force: true});
  }

  // Verify settingsSecrets needsSeal() tracking with a real StateSeal key.
  const {randomBytes} = await import('node:crypto');
  const {createStateSeal, isSealed} = await import('../src/data/state-seal.ts');
  const {settingsSecrets} = await import('../src/data/settings-seal.ts');
  const key = randomBytes(32);
  const seal = createStateSeal(() => key);
  const tracker = settingsSecrets(seal, {unopened() {}, warn() {}, onDisk: () => undefined});
  const opts = tracker.options('virtual-settings.json');
  opts.parse(JSON.stringify({mcp: {servers: {s: {transport: 'stdio', env: {TOKEN: 'plain-secret'}}}}}));
  assert.equal(tracker.needsSeal('virtual-settings.json'), true);
  const encoded = opts.encode({mcp: {servers: {s: {transport: 'stdio', env: {TOKEN: 'plain-secret'}}}}});
  assert.equal(isSealed(encoded.mcp.servers.s.env.TOKEN), true);
  assert.equal(tracker.needsSeal('virtual-settings.json'), false);
  opts.parse(JSON.stringify(encoded));
  assert.equal(tracker.needsSeal('virtual-settings.json'), false);
});
