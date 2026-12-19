// Comprehensive tests for Deliverable 5:
// - Batched 1Password `op inject --cache=false` (1 Touch ID prompt for multiple refs; single ref keeps `op read --no-newline`)
// - In-thread `request_secret` tool & 0600 seven-day temp-file handling (secrets NEVER touch transcript, SQLite, or LLM context)
// - Node 26 native HTTP `zstd`/`br`/`gzip` response compression (>=512 B, streaming-safe, fast tRPC GET + Hono)
// - In-memory `CommandOutputHub` (100ms coalesced appends / 500ms tail-replace, subscribe-on-expand in agent-chat.ts)
// - `sessions.contextUsage` breakdown calculator & contract schema
// - `launcher.ts` preferring native `macosUtilities.mdQuery()` with `/usr/bin/mdfind` fallback
// - Engine registration hooks (`registerExtraTools`, `registerPostTurnReview`)
import assert from 'node:assert/strict';
import {chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';
import {brotliDecompressSync, gunzipSync, zstdDecompressSync} from 'node:zlib';
import {createSecretReferences} from '../src/secret-references.ts';
import {createChatSecretStores, createRequestSecretTool, createSessionSecretStore, sweepExpiredSecretFiles} from '../src/engine/secret-request.ts';
import {keptAnswer} from '../src/agent/approvals.ts';
import {createApp} from '../src/server/app.ts';
import {compressBuffer, HTTP_COMPRESS_MIN_BYTES, maybeCompressFastPayload, maybeCompressResponse, negotiateEncoding} from '../src/server/compress.ts';
import {createCommandOutputHub} from '../src/engine/command-output-hub.ts';
import {createChatStreams} from '../src/routes/agent-chat.ts';
import {computeContextUsage} from '../src/engine/context-usage.ts';
import {spotlightFiles} from '../src/namespaces/launcher.ts';
import {collectExtraTools, notifyForegroundUserMessage, notifyPostTurnEnd, registerExtraTools, registerPostTurnReview} from '../src/engine/hooks.ts';
import {PROCEDURES} from '../src/contract/table.gen.ts';
import {ChatSession, memoryChatStore} from '../src/engine/session.ts';
import {call, MODEL, reply, scripted, text} from './engine-fixtures.mjs';

test('batched 1Password `op inject --cache=false` resolves multiple refs in 1 invocation while single ref uses `op read --no-newline`', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aux-op-batch-'));
  try {
    const fakeOp = path.join(dir, 'op');
    writeFileSync(fakeOp, '#!/bin/sh\nexit 0\n');
    chmodSync(fakeOp, 0o755);

    const invocations = [];
    const secretsByRef = {
      'op://Work/API/token': 'secret-line-1\nsecret-line-2',
      'op://Work/API/key': 'key-xyz-999',
      'op://Work/Solo/pass': 'solo-pass',
    };
    const launcher = (_file, args, opts) => {
      invocations.push(args);
      if (args[0] === 'inject') {
        assert.deepEqual(args, ['inject', '--cache=false']);
        const stdin = new PassThrough();
        const chunks = [];
        const done = new Promise(resolve => {
          stdin.on('data', c => chunks.push(c));
          stdin.on('end', () => {
            const template = Buffer.concat(chunks).toString('utf8');
            const expanded = template.replace(/\{\{\s*(op:\/\/[^}\s]+)\s*\}\}/g, (_m, ref) => secretsByRef[ref] ?? '');
            opts.onStdout(Buffer.from(expanded, 'utf8'));
            resolve({exitCode: 0, signal: null});
          });
        });
        return {done, kill() {}, stdin};
      }
      // Single ref path (`op read --no-newline <ref>`).
      const val = secretsByRef[args[2]] ?? '';
      opts.onStdout(Buffer.from(val, 'utf8'));
      return {done: Promise.resolve({exitCode: 0, signal: null}), kill() {}};
    };

    const refs = createSecretReferences({launcher, loginPath: async () => undefined, folders: [dir]});
    const resolved = await refs.resolveValues({
      AUTH: 'Bearer op://Work/API/token',
      X_KEY: 'op://Work/API/key',
      PLAIN: 'unchanged',
    });
    assert.equal(invocations.length, 1, '2 refs resolved in ONE op inject --cache=false invocation (1 Touch ID prompt)');
    assert.equal(resolved.AUTH, 'Bearer secret-line-1\nsecret-line-2');
    assert.equal(resolved.X_KEY, 'key-xyz-999');
    assert.equal(resolved.PLAIN, 'unchanged');

    // Second read hits in-memory cache (0 new op spawns).
    const cached = await refs.resolveValue('op://Work/API/key');
    assert.equal(cached, 'key-xyz-999');
    assert.equal(invocations.length, 1);

    // Single uncached ref keeps `op read --no-newline`.
    assert.equal(await refs.resolveValue('op://Work/Solo/pass'), 'solo-pass');
    assert.deepEqual(invocations[1], ['read', '--no-newline', 'op://Work/Solo/pass']);
    refs.clear();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('in-thread `request_secret` writes 0600 seven-day temp files, supports cancel & 1Password, and NEVER leaks plaintext to transcript/SQLite/LLM', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aux-secrets-'));
  try {
    const secretsDir = path.join(dir, 'secrets');
    const secretStore = createSessionSecretStore(secretsDir);
    const SECRET_PLAINTEXT = 'sk_live_SUPER_SECRET_NEVER_LEAK_987654';
    const OP_PLAINTEXT = 'op_resolved_TOP_SECRET_12345';

    // Direct session end-to-end test: verify transcript, suspension record, and LLM toolResult NEVER hold plaintext!
    let sessionRef;
    const reqSecretTool = createRequestSecretTool({
      suspend: (kind, toolCallId, request, opts) => sessionRef.suspend(kind, toolCallId, request, opts),
      secretStore,
      resolveOnePassword: async ref => (assert.equal(ref, 'op://Vault/Cert/pem'), OP_PLAINTEXT),
      supportsOnePassword: true,
    });

    const store = memoryChatStore();
    const seen = [];
    sessionRef = new ChatSession({
      model: MODEL, tools: [reqSecretTool], systemPrompt: () => 'Work.',
      streamFn: scripted({advance() {}}, [
        reply([call('s1', 'request_secret', {name: 'STRIPE_KEY', label: 'Stripe key', delivery: 'env', envVar: 'STRIPE_KEY'})], 'toolUse'),
        reply([call('s2', 'request_secret', {name: 'TLS_CERT', label: 'TLS cert', delivery: 'file', filename: 'cert.pem'})], 'toolUse'),
        reply([call('s3', 'request_secret', {name: 'CANCELLED_KEY', label: 'Optional token', delivery: 'env'})], 'toolUse'),
        reply([text('Configured safely.')]),
      ], seen),
      store: store.store, disableCacheWarmer: true,
    });

    const promptPromise = sessionRef.prompt({role: 'user', content: 'Deploy.', timestamp: Date.now()});

    const waitForSuspension = async toolCallId => {
      for (let i = 0; i < 100; i++) {
        if (sessionRef.suspension?.toolCallId === toolCallId && !sessionRef.suspension.resolvedAt) return sessionRef.suspension;
        await new Promise(r => setTimeout(r, 5));
      }
      throw new Error(`Timed out waiting for suspension ${toolCallId}`);
    };

    const susp1 = await waitForSuspension('s1');
    assert.equal(susp1.kind, 'secret-request');
    assert.equal(susp1.request.supportsOnePassword, true);
    sessionRef.resolveSuspension('s1', {mode: 'value', value: SECRET_PLAINTEXT}, susp1.id);
    // Stored suspension record MUST be masked!
    assert.equal(JSON.stringify(store.state.suspension).includes(SECRET_PLAINTEXT), false);
    assert.equal(store.state.suspension.response.masked, '(given privately)');

    const susp2 = await waitForSuspension('s2');
    sessionRef.resolveSuspension('s2', {mode: 'onepassword', reference: 'op://Vault/Cert/pem'}, susp2.id);

    const susp3 = await waitForSuspension('s3');
    sessionRef.resolveSuspension('s3', {mode: 'cancel'}, susp3.id);

    await promptPromise;
    assert.equal(sessionRef.status, 'idle');

    // Verify env delivery is available in process memory for shell tools ONLY.
    assert.equal(secretStore.envOverrides().STRIPE_KEY, SECRET_PLAINTEXT);

    // Verify 0600 file delivery on disk.
    const fileToolResult = store.state.rows.find(r => r.role === 'toolResult' && r.toolCallId === 's2');
    const filePath = fileToolResult.details.filePath;
    assert.ok(existsSync(filePath));
    assert.equal(statSync(filePath).mode & 0o777, 0o600, 'secret temp file has strict 0600 mode');
    assert.equal(readFileSync(filePath, 'utf8'), OP_PLAINTEXT);

    // Verify cancel result is clean non-error decline.
    const cancelResult = store.state.rows.find(r => r.role === 'toolResult' && r.toolCallId === 's3');
    assert.equal(cancelResult.details.cancelled, true);

    // CRITICAL: Neither transcript rows nor LLM requests contain either secret plaintext!
    const allTranscript = JSON.stringify(store.state.rows);
    const allLlm = JSON.stringify(seen);
    assert.equal(allTranscript.includes(SECRET_PLAINTEXT), false, 'plaintext secret never touches transcript');
    assert.equal(allTranscript.includes(OP_PLAINTEXT), false, '1Password secret never touches transcript');
    assert.equal(allLlm.includes(SECRET_PLAINTEXT), false, 'plaintext secret never enters LLM context');
    assert.equal(allLlm.includes(OP_PLAINTEXT), false, '1Password secret never enters LLM context');
    assert.deepEqual(keptAnswer({}, {mode: 'value', value: 'raw'}), {mode: 'value', provided: true, masked: '(given privately)'});
    assert.deepEqual(keptAnswer({}, {mode: 'cancel'}), {mode: 'cancel', cancelled: true});

    assert.equal(susp1.request.lifetimeSeconds, 604800);
    assert.equal(secretStore.envOverrides(Date.now() + 48 * 3600000).STRIPE_KEY, SECRET_PLAINTEXT);
    // Previous builds' files keep their original 24h expiry.
    const legacy = path.join(secretsDir, 'sec_0123456789abcdef-test');
    writeFileSync(legacy, 'temporary', {mode: 0o600});
    const oldTime = new Date(Date.now() - 25 * 60 * 60_000);
    utimesSync(legacy, oldTime, oldTime);
    utimesSync(filePath, oldTime, oldTime);
    assert.equal(sweepExpiredSecretFiles(secretsDir), 1);
    assert.equal(existsSync(legacy), false);
    assert.ok(existsSync(filePath));
    const expired = new Date(Date.now() - 8 * 86400000);
    utimesSync(filePath, expired, expired);
    assert.equal(sweepExpiredSecretFiles(secretsDir), 1);
    assert.equal(existsSync(filePath), false);

    // Dispose cleans up both memory and temp files.
    const f2 = secretStore.storeFile('tmp', 'k.txt', 'v');
    assert.ok(existsSync(f2.filePath));
    secretStore.dispose();
    assert.equal(existsSync(f2.filePath), false);
    assert.deepEqual(secretStore.envOverrides(), {});
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('Node 26 native HTTP zstd/br/gzip compression negotiates correctly and compresses >=512 B without breaking SSE or small payloads', async () => {
  assert.equal(negotiateEncoding('gzip, deflate, br, zstd'), 'zstd');
  assert.equal(negotiateEncoding('zstd;q=0, br;q=0.8, gzip;q=0.9'), 'gzip');
  assert.equal(negotiateEncoding('br, gzip'), 'br');
  assert.equal(negotiateEncoding('identity'), undefined);

  const sample = Buffer.from(JSON.stringify({items: Array.from({length: 60}, (_, i) => ({id: i, text: 'hello aux compression test payload'}))}));
  assert.ok(sample.byteLength >= HTTP_COMPRESS_MIN_BYTES);
  const zstdBuf = await compressBuffer(sample, 'zstd');
  const brBuf = await compressBuffer(sample, 'br');
  const gzBuf = await compressBuffer(sample, 'gzip');
  assert.equal(zstdDecompressSync(zstdBuf).equals(sample), true);
  assert.equal(brotliDecompressSync(brBuf).equals(sample), true);
  assert.equal(gunzipSync(gzBuf).equals(sample), true);
  assert.ok(zstdBuf.byteLength < sample.byteLength / 3);

  // Direct compress.ts response helper still compresses >= 512 B JSON payloads with zstd for non-loopback callers.
  const compressedRes = await maybeCompressResponse(new Response(sample, {headers: {'content-type': 'application/json'}}), 'gzip, br, zstd');
  assert.equal(compressedRes.headers.get('content-encoding'), 'zstd');
  assert.match(compressedRes.headers.get('vary') ?? '', /Accept-Encoding/i);
  assert.equal(zstdDecompressSync(Buffer.from(await compressedRes.arrayBuffer())).equals(sample), true);
  const fastCompressed = await maybeCompressFastPayload(sample, 'gzip, br, zstd');
  assert.equal(fastCompressed.encoding, 'zstd');
  assert.equal(zstdDecompressSync(fastCompressed.body).equals(sample), true);

  // Integration check on Hono createApp(): loopback peers (127.0.0.1 / ::1) bypass HTTP compression while returning identical JSON.
  const fakeDaemon = {
    port: 21520,
    ready: true,
    shuttingDown: false,
    startedAt: new Date(),
    config: {version: '1.0.0', host: '127.0.0.1', extensionIds: [], controlHome: '/tmp', taskHome: '/tmp'},
    logger: {info() {}, warn() {}, error() {}},
    authority: {checkSync: () => ({ok: true, clientKind: 'agent-manager-extension'}), check: async () => ({ok: true, clientKind: 'agent-manager-extension'})},
    boundary: {assertOwner() {}},
    runs: {runningSessionCount: 0, available: 4, capacity: 4},
    bridge: {status: () => ({connected: true, detail: 'x'.repeat(2048)})},
  };
  const {app} = createApp(fakeDaemon);
  for (const remoteAddress of ['127.0.0.1', '::1']) {
    const bigRes = await app.fetch(new Request('http://127.0.0.1:21520/extension-bridge', {
      headers: {host: '127.0.0.1:21520', authorization: 'AuxDaemonSessionToken tok', 'accept-encoding': 'gzip, br, zstd'},
    }), {incoming: {socket: {remoteAddress}}});
    assert.equal(bigRes.status, 200);
    assert.equal(bigRes.headers.get('content-encoding'), null, `loopback ${remoteAddress} skips HTTP compression`);
    const decoded = await bigRes.json();
    assert.equal(decoded.connected, true);
    assert.equal(decoded.detail.length, 2048);
  }

  // Small response (< 512 B) also stays uncompressed.
  const smallRes = await app.fetch(new Request('http://127.0.0.1:21520/health', {
    headers: {host: '127.0.0.1:21520', 'accept-encoding': 'zstd, br, gzip'},
  }), {incoming: {socket: {remoteAddress: '127.0.0.1'}}});
  assert.equal(smallRes.status, 200);
  assert.equal(smallRes.headers.get('content-encoding'), null, '< 512 B payload stays uncompressed');

  // Streaming keep-alive text/plain and JSONL responses are NEVER buffered or compressed.
  const keepAliveRes = new Response('A'.repeat(2048), {headers: {'content-type': 'text/plain; charset=utf-8', connection: 'keep-alive'}});
  const keptAlive = await maybeCompressResponse(keepAliveRes, 'zstd, br, gzip');
  assert.equal(keptAlive, keepAliveRes, 'keep-alive text stream passes through untouched');
  const jsonlRes = new Response('{"ok":true}\n'.repeat(100), {headers: {'content-type': 'application/json'}});
  const keptJsonl = await maybeCompressResponse(jsonlRes, 'zstd, br, gzip', {trpcAccept: 'application/jsonl'});
  assert.equal(keptJsonl, jsonlRes, 'tRPC JSONL stream passes through untouched');
});

test('in-memory CommandOutputHub coalesces appends (100ms) / tail-replace (500ms) and streams only on subscribe_output', async () => {
  const hub = createCommandOutputHub({maxBytes: 256, appendCoalesceMs: 20, replaceCoalesceMs: 60, burstBytes: 120});
  const frames = [];
  const fakeSocket = {readyState: 1};

  // Collapsed command: zero subscribers -> output stays purely in memory, zero frames emitted.
  hub.append(0, 's1', 'tc1', 'line 1\n');
  hub.append(0, 's1', 'tc1', 'line 2\n');
  assert.equal(frames.length, 0);
  assert.equal(hub.snapshot(0, 's1', 'tc1').data, 'line 1\nline 2\n');

  // Expand card (`subscribe`): immediately delivers current tail as `replace`.
  hub.subscribe(fakeSocket, 0, 's1', 'tc1', frame => (frames.push(frame), true));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].mode, 'replace');
  assert.equal(frames[0].data, 'line 1\nline 2\n');

  // Subsequent small chunks coalesce into ONE `append` frame.
  hub.append(0, 's1', 'tc1', 'line 3\n');
  hub.append(0, 's1', 'tc1', 'line 4\n');
  await new Promise(r => setTimeout(r, 40));
  assert.equal(frames.length, 2);
  assert.equal(frames[1].mode, 'append');
  assert.equal(frames[1].data, 'line 3\nline 4\n');

  // Burst / ring-buffer wrap switches to tail `replace` with `truncated: true`.
  hub.append(0, 's1', 'tc1', 'Z'.repeat(300));
  await new Promise(r => setTimeout(r, 85));
  assert.equal(frames.length, 3);
  assert.equal(frames[2].mode, 'replace');
  assert.equal(frames[2].truncated, true);
  assert.ok(Buffer.byteLength(frames[2].data) <= 256);

  // Continuous bursts still flush on replaceCoalesceMs cadence instead of starving forever.
  for (let i = 0; i < 6; i++) {
    hub.append(0, 's1', 'tc1', `B${i}-` + 'Q'.repeat(180));
    await new Promise(r => setTimeout(r, 20));
  }
  assert.ok(frames.length >= 4, `continuous burst flushed on cadence (got ${frames.length} frames)`);

  // Unsubscribe stops further frames cleanly.
  const beforeUnsub = frames.length;
  hub.unsubscribe(fakeSocket, 0, 's1', 'tc1');
  hub.append(0, 's1', 'tc1', 'ignored');
  await new Promise(r => setTimeout(r, 40));
  assert.equal(frames.length, beforeUnsub);

  // Wired through agent-chat.ts `createChatStreams` subscribe_output / unsubscribe_output commands!
  const sent = [];
  const ws = {readyState: 1, bufferedAmount: 0, send: msg => sent.push(JSON.parse(msg)), close() {}};
  const streams = createChatStreams({
    chat: () => ({status: 'running'}), isRunning: () => true,
    begin: async () => {}, steer: async () => {}, interruptSteer: async () => {},
    queue: async () => {}, unqueue: async () => false, continue: async () => {}, interrupt: async () => {},
  }, undefined, createCommandOutputHub({appendCoalesceMs: 10, replaceCoalesceMs: 30}));
  await streams.attach(ws, 0, 'chat1');
  streams.publish(0, 'chat1', {type: 'tool_execution_update', toolName: 'bash', toolCallId: 'b99', partialResult: {content: [{type: 'text', text: 'A'.repeat(5000)}]}});
  // Main chat stream event deferred the 5KB payload!
  const evFrame = sent.find(f => f.op === 'event');
  assert.equal(evFrame.event.partialResult.details.outputDeferred, true);
  // Expanding subscribes and receives full buffered output!
  await streams.command(ws, 0, 'chat1', {op: 'command', commandId: 'sub-1', command: {type: 'subscribe_output', toolCallId: 'b99'}});
  const outFrame = sent.find(f => f.op === 'commandOutput' && f.toolCallId === 'b99');
  assert.ok(outFrame);
  assert.equal(outFrame.data.length, 5000);
  await streams.command(ws, 0, 'chat1', {op: 'command', commandId: 'unsub-1', command: {type: 'unsubscribe_output', toolCallId: 'b99'}});
  streams.dispose(0, 'chat1');
});

test('sessions.contextUsage breakdown classifies the original categories, topItems, windowSource, and is registered in contract table', () => {
  assert.deepEqual(PROCEDURES['sessions.contextUsage'], ['q']);
  const breakdown = computeContextUsage({
    sessionId: 'c-usage',
    provider: 'anthropic',
    modelId: 'claude-sonnet-4-5',
    contextWindow: 200_000,
    windowSource: 'catalog',
    systemPrompt: 'Base intro.\n\n## AGENTS.md\nAlways write tests.\n\n## Skills\n- clean-code',
    tools: [
      {name: 'read_file', description: 'Read file', parameters: {type: 'object'}},
      {name: 'mcp__github__search', mcpServer: 'github', description: 'Search issues', parameters: {type: 'object'}},
    ],
    messages: [
      {role: 'user', content: [{type: 'text', text: 'Check this screenshot'}, {type: 'image', mimeType: 'image/png', data: 'A'.repeat(4000)}]},
      {role: 'assistant', content: [{type: 'toolCall', id: 'c1', name: 'read_file', arguments: {path: 'src/app.ts'}}, {type: 'toolCall', id: 'c2', name: 'bash', arguments: {command: 'pnpm test'}}]},
      {role: 'toolResult', toolCallId: 'c1', toolName: 'read_file', content: [{type: 'text', text: 'code '.repeat(400)}]},
      {role: 'toolResult', toolCallId: 'c2', toolName: 'bash', content: [{type: 'text', text: 'passed '.repeat(300)}]},
    ],
    rateLimits: {provider: 'anthropic', requestsRemaining: 99, requestsLimit: 100, updatedAt: 1234},
  });
  assert.equal(breakdown.sessionId, 'c-usage');
  assert.equal(breakdown.windowSource, 'catalog');
  assert.deepEqual(breakdown.categories.map(c => c.id), ['baseline', 'agents_md', 'skills', 'mcp', 'files', 'shell', 'browser', 'mac', 'reasoning', 'media', 'conversation']);
  for (const cat of ['baseline', 'agents_md', 'skills', 'mcp', 'files', 'shell', 'media', 'conversation']) {
    assert.ok(breakdown.categories.find(c => c.id === cat).tokens > 0, `category ${cat} has positive tokens`);
  }
  assert.ok(breakdown.topItems.length > 0 && breakdown.topItems[0].tokens >= breakdown.topItems.at(-1).tokens);
  assert.equal(breakdown.rateLimits.requestsRemaining, 99);
});

test('launcher spotlightFiles prefers native macosUtilities.mdQuery() and falls back cleanly to /usr/bin/mdfind', async () => {
  const spawned = [];
  const fakeLauncher = (file, args, opts) => {
    spawned.push([file, args]);
    opts.onStdout(Buffer.from('/Users/test/fallback.txt\0/Applications/Foo.app\0', 'utf8'));
    return {done: Promise.resolve({exitCode: 0, signal: null}), kill() {}};
  };

  // Native MDQuery available -> skips /usr/bin/mdfind spawn and filters out .app bundles!
  const nativePaths = await spotlightFiles(fakeLauncher, 'notes', new AbortController().signal, {
    mdQuery: async (query, limit) => {
      assert.equal(query, 'notes');
      assert.equal(limit, 256);
      return [{path: '/Users/test/notes.md'}, {path: '/Applications/Notes.app'}, {path: '/Users/test/notes.md'}];
    },
  });
  assert.deepEqual(nativePaths, ['/Users/test/notes.md']);
  assert.equal(spawned.length, 0, 'no mdfind subprocess spawned when native mdQuery succeeds');

  // Native MDQuery throws -> falls back seamlessly to /usr/bin/mdfind!
  const fallbackPaths = await spotlightFiles(fakeLauncher, 'fallback', new AbortController().signal, {
    mdQuery: async () => { throw new Error('spotlight busy'); },
  });
  assert.deepEqual(fallbackPaths, ['/Users/test/fallback.txt']);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0][0], '/usr/bin/mdfind');
});

test('engine hooks register extra tools and post-turn warm-cache reviews with foreground cancellation', async () => {
  const unregisterTools = registerExtraTools('test-lsp', () => [
    {name: 'lsp_symbols', label: 'Symbols', description: 'List symbols.', parameters: {type: 'object', properties: {}}, execute: async () => ({content: [{type: 'text', text: 'ok'}], details: {}})},
  ]);
  try {
    const collected = collectExtraTools({accountId: 0, sessionId: 's1', chat: {id: 's1', cwd: '/tmp'}, cwd: '/tmp', taskDir: '/tmp', access: 'full-access', isReadOnly: false, isOnboarding: false, isBare: false, suspend: async () => ({})});
    assert.ok(collected.some(t => t.name === 'lsp_symbols'));
  } finally {
    unregisterTools();
  }

  let ended = 0, cancelled = 0;
  const unregisterReview = registerPostTurnReview('test-skill-review', {
    onTurnEnd: () => { ended += 1; },
    onForegroundUserMessage: () => { cancelled += 1; },
  });
  try {
    notifyPostTurnEnd({sessionId: 's1', generation: 1, toolIterations: 3, hadUserCorrection: false, model: MODEL, isLocalModel: false, messages: [], runForkedReview: async () => ({text: 'ok'})});
    notifyForegroundUserMessage('s1');
    assert.equal(ended, 1);
    assert.equal(cancelled, 1);
  } finally {
    unregisterReview();
  }
});

test('the provider measurement, estimate, tool schemas and latest CLI context have independent provenance', () => {
  const base = {provider: 'provider', modelId: 'model', sessionId: 'chat', contextWindow: 2000,
    messages: [{role: 'toolResult', toolName: 'mac_observe', content: 'x'.repeat(800), timestamp: 10}]};
  for (const reportedUsedTokens of [undefined, 0, 20, 900]) {
    const b = computeContextUsage({...base, reportedUsedTokens});
    assert.equal(b.totalUsed, 200);
    assert.equal(b.estimated, true);
    assert.equal(b.measurement?.tokens, reportedUsedTokens);
    assert.equal(b.categories.find(cat => cat.id === 'mac').share, 1);
  }
  const b = computeContextUsage({...base, messages: [...base.messages,
    {role: 'assistant', api: 'aux-provider-cli', model: 'model', provider: 'provider', usage: {totalTokens: 5000}, auxContext: {used: 42}, timestamp: 11,
      content: [{type: 'thinking', thinking: 'test'}]},
    {role: 'toolResult', toolName: 'browser_act', content: [{type: 'text', text: 'done'}, {type: 'image'}]}],
    tools: [{name: 'mcp__calendar__today', mcpServer: 'calendar'}]});
  assert.deepEqual(b.measurement, {tokens: 42, source: 'cli', timestamp: 11});
  assert.equal(b.schemas[0].server, 'calendar');
  for (const name of ['reasoning', 'media', 'mac', 'browser', 'mcp']) assert.ok(b.categories.some(cat => cat.id === name && cat.tokens > 0));
  assert.equal(b.totalUsed, b.categories.reduce((total, cat) => total + cat.tokens, 0));
});

test('credential lifetime belongs to one account, host and chat across idle toolset eviction', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aux-secret-lifetime-'));
  const stores = createChatSecretStores();
  try {
    const open = (id = 1, chat = 'a', host = undefined) => stores.forChat(id, chat, host, path.join(dir, String(id), chat));
    const now = Date.now();
    open().storeEnv('key', 'EXAMPLE', 'example', now);
    const {filePath, expiresAt} = open().storeFile('cert', 'cert.pem', 'example', now);
    assert.equal(expiresAt, now + 604800000);
    assert.equal(open().envOverrides(expiresAt - 1).EXAMPLE, 'example');
    assert.deepEqual(open(2).envOverrides(), {});
    assert.deepEqual(open(1, 'b').envOverrides(), {});
    assert.ok(existsSync(filePath));
    assert.deepEqual(open().envOverrides(expiresAt), {});
    assert.equal(existsSync(filePath), false);
    open().storeEnv('key', 'EXAMPLE', 'again');
    assert.deepEqual(open(1, 'a', 'other-host').envOverrides(), {});
    const other = open(2).storeFile('key', 'file', 'value');
    stores.clear(1);
    assert.ok(existsSync(other.filePath));
    stores.clear();
    assert.equal(existsSync(other.filePath), false);
  } finally {
    stores.clear();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('an idle chat releases file credentials on time with no further tools or messages', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aux-secret-timer-'));
  const stores = createChatSecretStores();
  try {
    t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: Date.now()});
    const chat = stores.forChat(1, 'idle', undefined, dir);
    const first = chat.storeFile('key', 'first', 'v');
    t.mock.timers.tick(600000);
    const second = chat.storeFile('key', 'second', 'v');
    t.mock.timers.tick(604800000 - 600000);
    assert.equal(existsSync(first.filePath), false);
    assert.ok(existsSync(second.filePath));
    t.mock.timers.tick(600000);
    assert.equal(existsSync(second.filePath), false);
    assert.equal(chat.nextExpiry(), undefined);
  } finally {
    stores.clear();
    rmSync(dir, {recursive: true, force: true});
  }
});
