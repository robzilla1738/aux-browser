// Focused verification for Step D4b startup and boot-path optimizations:
// lean boot/chat chunk closures, fast localTimeZone parity, atomic SettingsStore.setManyAsync,
// unloaded-namespace fast GET handoff, lazy computer-use shutdown stop, and cooperative deferBackground.
import assert from 'node:assert/strict';
import {readFileSync, statSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {localTimeZone} from '../src/startup/routine-device.ts';
import {settingsSchema} from '../src/schemas/bound.ts';
import {memorySeedSettled} from '../src/memory/prepare.ts';
import {MemorySearchUnavailableError} from '../src/memory/manager.ts';
import {DIST, record as readRecord, startTestDaemon} from './helpers.mjs';

function staticClosure(bundle, startFile) {
  const seen = new Set();
  const queue = [startFile];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file) || !bundle.files[file]) continue;
    seen.add(file);
    for (const dep of bundle.files[file].imports ?? []) {
      if (!seen.has(dep)) queue.push(dep);
    }
  }
  return [...seen];
}

test('boot and chat chunks exclude heavy non-boot packages and models-dev snapshot', () => {
  const bundle = readRecord();
  const bootChunk = Object.keys(bundle.files).find(name => /^chunks\/boot-/.test(name));
  const chatChunk = Object.keys(bundle.files).find(name => /^chunks\/chat-/.test(name));
  assert.ok(bootChunk, 'expected a lean chunks/boot-* chunk');
  assert.ok(chatChunk, 'expected a lean chunks/chat-* chunk');

  const forbiddenPackages = ['tldts@', 'linkedom@', 'typebox@', 'ws@', '@earendil-works/pi-ai@', '@modelcontextprotocol/sdk@', '@cursor/sdk@', 'defuddle@', 'quickjs-emscripten-core@'];
  for (const [label, chunk] of [['boot', bootChunk], ['chat', chatChunk]]) {
    const closure = staticClosure(bundle, chunk);
    const packages = closure.flatMap(file => bundle.files[file].packages);
    for (const prefix of forbiddenPackages) {
      assert.equal(packages.some(pkg => pkg.startsWith(prefix)), false, `${label} chunk must not statically pull ${prefix}`);
    }
    for (const file of closure) {
      const text = readFileSync(path.join(DIST, file), 'utf8');
      assert.equal(text.includes('glm-4.5v'), false, `${label} chunk (${file}) must not statically pull models-dev-snapshot.json`);
    }
  }
});

test('localTimeZone matches Intl.DateTimeFormat across system default, canonical TZ, legacy aliases, and invalid TZ', () => {
  const original = process.env.TZ;
  try {
    delete process.env.TZ;
    assert.equal(localTimeZone(), Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');

    for (const tz of ['America/Chicago', ':America/New_York', 'UTC', ':UTC', 'Europe/London']) {
      process.env.TZ = tz;
      assert.equal(localTimeZone(), tz.replace(/^:/, ''), `canonical TZ=${tz}`);
    }

    // Legacy aliases, zoneinfo directories, and invalid strings fall back to Intl parity.
    for (const tz of ['US/Central', 'America/Indiana', 'America/Not_A_Real_Zone_XYZ']) {
      process.env.TZ = tz;
      assert.equal(localTimeZone(), Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', `fallback TZ=${tz}`);
    }
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
});

test('SettingsStore isolates fresh defaults per account and applies setManyAsync in a single atomic replace', async t => {
  const server = await startTestDaemon();
  t.after(() => server.close());
  const api = await server.running.api();
  const bindings = await api.bindings();
  await server.running.daemon.whenRecovered(0);

  // Per-account isolation: mutating a retrieved nested object on account 0 does not pollute shared defaults.
  const store0 = bindings.settings(0);
  const exp = store0.get('experimental');
  exp._stepD4bProbe = true;
  assert.equal(settingsSchema().defaults.experimental._stepD4bProbe, undefined);
  delete exp._stepD4bProbe;
  const changed = [];
  const off = server.running.daemon.bus.on('settings:changed', ({data}) => changed.push(data));
  t.after(off);

  const file = server.running.daemon.data.paths.settingsJson(0);
  const beforeIno = statSync(file, {bigint: true}).ino;
  await store0.setManyAsync([
    ['autoChatTitles', () => false],
    ['followUpBehavior', () => 'steer'],
  ]);
  const afterIno = statSync(file, {bigint: true}).ino;
  assert.notEqual(afterIno, beforeIno, 'setManyAsync must atomically replace settings.json');
  assert.equal(store0.get('autoChatTitles'), false);
  assert.equal(store0.get('followUpBehavior'), 'steer');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(changed.filter(entry => entry.accountId === 0).map(entry => entry.key), ['autoChatTitles', 'followUpBehavior']);
});

test('handleFastTrpcGet warms unloaded query namespaces cleanly and falls back to Hono for unloaded mutations or unknown procedures', async t => {
  const server = await startTestDaemon();
  t.after(() => server.close());
  const token = await server.token();
  const base = `http://127.0.0.1:${server.port}`;
  const headers = {authorization: `AuxDaemonSessionToken ${token}`, 'x-request-id': 'req-unloaded-1'};

  // First GET to unloaded `sessions.list` warms and serves directly with exact headers.
  const listRes = await fetch(`${base}/trpc/sessions.list?input=${encodeURIComponent(JSON.stringify({accountId: 0}))}`, {headers});
  assert.equal(listRes.status, 200);
  assert.equal(listRes.headers.get('x-request-id'), 'req-unloaded-1');
  const listBody = await listRes.json();
  assert.ok(Array.isArray(listBody.result.data));

  // Unloaded mutation (`projects.create` via GET) warms and hands off cleanly to Hono (405 METHOD_NOT_SUPPORTED).
  const mutRes = await fetch(`${base}/trpc/projects.create?input=${encodeURIComponent(JSON.stringify({accountId: 0, name: 'x'}))}`, {headers});
  assert.equal(mutRes.status, 405);

  // Unloaded unknown procedure (`inbox.noSuchProcedure` via GET) warms and hands off cleanly to Hono (404 NOT_FOUND).
  const missRes = await fetch(`${base}/trpc/inbox.noSuchProcedure?input=${encodeURIComponent(JSON.stringify({accountId: 0}))}`, {headers});
  assert.equal(missRes.status, 404);

  // Object.prototype keys must never bypass NAMESPACES lookup or poison records (404 NOT_FOUND, never 500).
  for (const key of ['toString', 'constructor', '__proto__']) {
    const protoRes = await fetch(`${base}/trpc/${key}.foo`, {headers});
    assert.equal(protoRes.status, 404, `GET /trpc/${key}.foo must return 404`);
  }
  const afterProtoRes = await fetch(`${base}/trpc/sessions.list?input=${encodeURIComponent(JSON.stringify({accountId: 0}))}`, {headers});
  assert.equal(afterProtoRes.status, 200);

  // Subsequent shutdown succeeds cleanly (proves active request counter stayed balanced across handoffs).
  await server.running.daemon.shutdown('test-handoff-balance');
  await server.running.closed;
});

test('startLifecycle deferBackground lets recovery finish immediately and cancels cleanly on early shutdown', async t => {
  const server = await startTestDaemon();
  t.after(() => server.close());
  await server.running.lifecycle;
  await server.running.daemon.whenRecovered(0);
  assert.equal(server.running.daemon.isRecovered(0), true);
  const bundle = readRecord();
  const bootChunk = Object.keys(bundle.files).find(name => /^chunks\/boot-/.test(name));
  const bootMod = await import(path.join(DIST, bootChunk));
  let startLifecycle;
  for (let id = 0; id < 32; id++) {
    try {
      const mod = await bootMod.load(id);
      if (typeof mod?.startLifecycle === 'function') {
        startLifecycle = mod.startLifecycle;
        break;
      }
    } catch {
      break;
    }
  }
  assert.equal(typeof startLifecycle, 'function', 'startLifecycle must be exported from chunks/boot-*');
  const api = await server.running.api();
  let deferredWork;
  let builtCalled = false;
  await startLifecycle(server.running.daemon, () => api.bindings(), () => { builtCalled = true; }, {
    tabReconciliation: false,
    contextAwarenessPasses: false,
    deferBackground: work => { deferredWork = work; },
  });
  assert.equal(builtCalled, true);
  assert.equal(typeof deferredWork, 'function', 'deferBackground must receive the post-recovery background callback');

  // Shutting down before deferredWork fires makes calling deferredWork a safe no-op.
  await server.running.daemon.shutdown('early-stop');
  await server.running.closed;
  assert.doesNotThrow(() => deferredWork());
});

test('settingsSchema inline JSON Schema constants match runtime validation for projectModelPolicies, githubInbox, codeWritingModel, and mcpServerName', () => {
  const {schema} = settingsSchema();
  const valid = schema.parse({
    projectModelPolicies: {
      proj1: {preferred: {provider: 'openai', modelId: 'gpt-5'}, allowedProviders: ['openai']},
      proj2: {preferred: null, allowedProviders: []},
    },
    githubInbox: {view: 'reviews', projectIds: ['p1']},
    codeWritingModel: {provider: 'anthropic', modelId: 'claude-sonnet'},
  });
  assert.deepEqual(valid.projectModelPolicies.proj1, {preferred: {provider: 'openai', modelId: 'gpt-5'}, allowedProviders: ['openai']});
  assert.deepEqual(valid.projectModelPolicies.proj2, {preferred: null, allowedProviders: []});
  assert.deepEqual(valid.githubInbox, {view: 'reviews', projectIds: ['p1']});
  assert.deepEqual(valid.codeWritingModel, {provider: 'anthropic', modelId: 'claude-sonnet'});

  assert.equal(schema.safeParse({projectModelPolicies: {proj1: {preferred: null}}}).success, false, 'allowedProviders is required');
  assert.equal(schema.safeParse({githubInbox: {view: 'bogus'}}).success, false, 'invalid githubInbox view rejected');
  assert.equal(schema.safeParse({codeWritingModel: {provider: '', modelId: 'x'}}).success, false, 'empty provider rejected');
  assert.equal(schema.safeParse({codeWritingModel: {provider: 'anthropic', modelId: 'claude-sonnet', thinkingLevel: 'high'}}).success, true, 'valid writer thinkingLevel accepted');
  assert.equal(schema.safeParse({codeWritingModel: {provider: 'anthropic', modelId: 'claude-sonnet', thinkingLevel: 'extreme'}}).success, false, 'invalid writer thinkingLevel rejected');
  assert.equal(schema.parse({codeWritingModel: null}).codeWritingModel, null);
  const protoResult = schema.parse({mcp: {servers: {'__proto__': {transport: 'stdio', command: 'echo'}}}});
  assert.equal(Object.hasOwn(protoResult.mcp.servers, '__proto__'), false, 'reserved __proto__ MCP server name rejected');
});

test('memorySeedSettled wakes deferred startMemorySeed immediately and cancels cleanly on early shutdown without hanging', async t => {
  const server = await startTestDaemon();
  t.after(() => server.close());
  const {daemon} = server.running;

  // 1. Early memory demand triggers daemon.startMemorySeed immediately instead of stalling on idle timers.
  let woke = 0;
  daemon.startMemorySeed = () => { woke++; };
  const waitingCheck = assert.rejects(
    memorySeedSettled(daemon, true),
    error => error instanceof MemorySearchUnavailableError && /stopped/i.test(error.message),
  );
  assert.equal(woke, 1, 'memorySeedSettled must invoke startMemorySeed immediately when no seed has started');

  // 2. Shutting down before any seed starts cancels the waiter cleanly before whenIdle() so shutdown never hangs.
  await daemon.shutdown('early-memory-seed-stop');
  await server.running.closed;
  await waitingCheck;

  // 3. Calling memorySeedSettled after shuttingDown rejects immediately instead of hanging.
  await assert.rejects(memorySeedSettled(daemon, true), error => error instanceof MemorySearchUnavailableError && /stopped/i.test(error.message));
});

test('startup/run-log.ts is bundled in chunks/boot-* so early native shutdown logs without loading core', async () => {
  const bundle = readRecord();
  const bootChunk = Object.keys(bundle.files).find(name => /^chunks\/boot-/.test(name));
  const bootMod = await import(path.join(DIST, bootChunk));
  let foundOpenRunLog = false;
  for (let id = 0; id < 32; id++) {
    try {
      const mod = await bootMod.load(id);
      if (typeof mod?.openRunLog === 'function') {
        foundOpenRunLog = true;
        break;
      }
    } catch {
      break;
    }
  }
  assert.equal(foundOpenRunLog, true, 'openRunLog must be exported from chunks/boot-*');
});
