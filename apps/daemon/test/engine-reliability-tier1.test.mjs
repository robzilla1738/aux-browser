// Comprehensive tests for Deliverables 1 & 4:
// - Tiered/deferred 2-tier tool disclosure (all context windows, BM25 tool_search/tool_describe/batch tool_call,
//   local JSON-Schema validation + coercion, append-only declarations, deterministic MCP sorting)
// - SQLite MCP schema cache (30d TTL, config hash), exponential cold-start backoff (2s->2048s), ref-counted pooling
// - TRUSTED_WITH_RAW_TOOL_OUTPUT frontier expansion & system-prompt-once untrusted framing
// - Recursive tool input auto-repair + <tool-repair> note, adaptive media-limit trimming (25% headroom),
//   durable SHA-256 thinking-signature healing across compactions, unified-diff instruction deltas + fork/revert
//   boundary state, passive rate-limit headers, BYOK multi-key pool, fallback router, and 400 param-rejection ladder.
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {smallToolCatalog, sortToolsDeterministically} from '../src/engine/model-tools.ts';
import {convertToLlm, isTrustedWithRawToolOutput} from '../src/engine/convert.ts';
import {conversionTextFor} from '../src/engine/conversion-text.ts';
import {createMcpBackoff, createMcpConnectionPool, createMcpSchemaCache, mcpConfigHash} from '../src/mcp/resilience.ts';
import {formatToolRepairNote, repairToolInput} from '../src/engine/tool-repair.ts';
import {countMediaInRows, createMediaLimitTracker, isMediaLimitError, routeMediaLimits, trimOlderMedia} from '../src/engine/media-limit.ts';
import {isThinkingSignatureError, stripSuppressedThinking, thinkingFingerprint} from '../src/engine/thinking-signature.ts';
import {discoveredInstructionsUpdate, instructionsUpdate, instructionStateAtBoundary, withUpdates} from '../src/engine/instructions.ts';
import {captureRateLimitHeaders, clearRateLimits, clearRejectedParams, createCredentialPool, createFallbackRouter, detectRejectedParams, getRateLimits, parseResetTime} from '../src/models/rate-limits.ts';
import {ChatSession, memoryChatStore} from '../src/engine/session.ts';
import {call, MODEL, reply, scripted, text} from './engine-fixtures.mjs';

const user = content => ({role: 'user', content, timestamp: Date.now()});

test('2-tier deferred tool catalog works on large context windows with BM25 search, describe, validated batch call, and append-only order', async () => {
  const executed = [];
  const gated = [];
  const coreTools = [
    {name: 'read_file', label: 'Read', description: 'Read a file.', parameters: {type: 'object', properties: {path: {type: 'string'}}, required: ['path']}, execute: async () => ({content: [{type: 'text', text: 'ok'}], details: {}})},
    {name: 'bash', label: 'Bash', description: 'Run shell command.', parameters: {type: 'object', properties: {command: {type: 'string'}}}, execute: async () => ({content: [{type: 'text', text: 'ok'}], details: {}})},
  ];
  const mcpTools = [
    {
      name: 'mcp__zeta__create_issue', mcpServer: 'zeta', label: 'Create issue',
      description: 'Create a GitHub issue in a repository with labels and priority.',
      parameters: {
        type: 'object',
        required: ['repo', 'title', 'priority'],
        properties: {
          repo: {type: 'string'},
          title: {type: 'string'},
          priority: {type: 'integer'},
          labels: {type: 'array', items: {type: 'string'}},
        },
      },
      execute: async (_id, args) => {
        executed.push(['zeta', args]);
        return {content: [{type: 'text', text: `created:${args.repo}#${args.priority}`}], details: {ok: true}};
      },
    },
    {
      name: 'mcp__alpha__list_calendar', mcpServer: 'alpha', label: 'List calendar',
      description: 'List upcoming calendar meetings and attendees.',
      parameters: {type: 'object', properties: {days: {type: 'integer'}}},
      execute: async (_id, args) => {
        executed.push(['alpha', args]);
        return {content: [{type: 'text', text: `events:${args.days}`}], details: {}};
      },
    },
    ...Array.from({length: 6}, (_, i) => ({
      name: `mcp__linear__op_${i}`, mcpServer: 'linear', label: `Linear op ${i}`,
      description: `Manage Linear tickets operation ${i}.`,
      parameters: {type: 'object', properties: {id: {type: 'string'}}},
      execute: async () => ({content: [{type: 'text', text: `ok:${i}`}], details: {}}),
    })),
  ];

  // Tiny 2-tool MCP stays direct (no unnecessary extra search round-trip), while 8+ MCP tools activate 2-tier catalog on 200k windows!
  assert.equal(smallToolCatalog([...coreTools, ...mcpTools.slice(0, 2)], 200_000), undefined, 'tiny 2-tool MCP stays direct');
  const catalog = smallToolCatalog([...coreTools, ...mcpTools], 200_000, {
    executeTool: async (tool, id, args, signal) => {
      gated.push(tool.name);
      return tool.execute(id, args, signal);
    },
  });
  assert.ok(catalog, '2-tier catalog activates on 200k models when MCP tools exist');
  assert.equal(catalog.mode, 'tiered');
  const initialDeclNames = catalog.declarations().map(d => d.name);
  assert.deepEqual(initialDeclNames, ['tool_search', 'tool_describe', 'tool_call', 'read_file', 'bash']);
  assert.equal(catalog.deferredCount(), 8);

  // BM25 tool_search ranks the GitHub issue tool first for "github issue labels".
  const searchTool = catalog.tools().find(t => t.name === 'tool_search');
  const searchRes = await searchTool.execute('s1', {query: 'github issue labels'});
  assert.equal(searchRes.details.matches[0].name, 'mcp__zeta__create_issue');

  // tool_describe returns exact full JSON Schema for the deferred tool.
  const describeTool = catalog.tools().find(t => t.name === 'tool_describe');
  const descRes = await describeTool.execute('d1', {names: ['mcp__zeta__create_issue']});
  assert.match(descRes.content[0].text, /"priority"/);

  // Batch tool_call coerces stringified priority/scalar labels locally and routes through executeTool gate.
  const callTool = catalog.tools().find(t => t.name === 'tool_call');
  const batchRes = await callTool.execute('b1', {
    calls: [
      {name: 'mcp__zeta__create_issue', arguments: {repo: 'aux/core', title: 'Fix bug', priority: '2', labels: 'urgent'}},
      {name: 'mcp__alpha__list_calendar', arguments: '{"days": "7"}'},
    ],
  });
  assert.deepEqual(gated, ['mcp__zeta__create_issue', 'mcp__alpha__list_calendar']);
  assert.deepEqual(executed[0], ['zeta', {repo: 'aux/core', title: 'Fix bug', priority: 2, labels: ['urgent']}]);
  assert.deepEqual(executed[1], ['alpha', {days: 7}]);
  assert.match(batchRes.content[0].text, /<tool-repair/);

  // Local validation rejects missing required fields BEFORE invoking executeTool.
  const badRes = await callTool.execute('b2', {calls: [{name: 'mcp__zeta__create_issue', arguments: {repo: 'aux/core'}}]});
  assert.equal(badRes.isError, true);
  assert.match(badRes.content[0].text, /Validation failed/);
  assert.equal(gated.length, 2, 'invalid call never reached executeTool');

  // Append-only declarations: adding a new MCP tool never mutates or reorders existing declarations.
  catalog.appendTools([{name: 'mcp__beta__query', mcpServer: 'beta', label: 'Beta', description: 'Run beta query.', parameters: {type: 'object', properties: {}}, execute: async () => ({content: [{type: 'text', text: 'b'}], details: {}})}]);
  assert.deepEqual(catalog.declarations().map(d => d.name), initialDeclNames, 'appending deferred tools preserves prefix byte-for-byte');
  assert.equal(catalog.deferredCount(), 9);

  // Deterministic MCP sorting by (serverName, toolName) with priorOrder tail-append.
  const sorted = sortToolsDeterministically([
    {name: 'mcp__z__b', mcpServer: 'z'}, {name: 'read_file'}, {name: 'mcp__a__z', mcpServer: 'a'}, {name: 'mcp__a__a', mcpServer: 'a'},
  ]);
  assert.deepEqual(sorted.map(t => t.name), ['read_file', 'mcp__a__a', 'mcp__a__z', 'mcp__z__b']);
  const appended = sortToolsDeterministically([
    {name: 'mcp__0__new', mcpServer: '0'}, {name: 'mcp__z__b', mcpServer: 'z'}, {name: 'read_file'},
  ], ['read_file', 'mcp__z__b']);
  assert.deepEqual(appended.map(t => t.name), ['read_file', 'mcp__z__b', 'mcp__0__new']);
});

test('SQLite MCP schema cache (30d TTL), exponential cold-start backoff (2s->2048s), and ref-counted connection pooling', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aux-mcp-cache-'));
  try {
    let clock = 1_700_000_000_000;
    const dbPath = path.join(dir, 'mcp-schemas.db');
    const cache = createMcpSchemaCache(dbPath, {now: () => clock});
    const hashA = mcpConfigHash('github', {command: 'npx', args: ['-y', 'server'], env: {B: '2', A: '1'}});
    const hashB = mcpConfigHash('github', {env: {A: '1', B: '2'}, args: ['-y', 'server'], command: 'npx'});
    assert.equal(hashA, hashB, 'canonical config hash is key-order independent');

    const entry = {
      serverName: 'github',
      configHash: hashA,
      tools: [{name: 'create_issue', description: 'Create', inputSchema: {type: 'object'}}],
      instructions: 'Use labels.',
    };
    cache.set(entry);
    assert.deepEqual(cache.get(hashA)?.tools, entry.tools);
    assert.equal(cache.get('different-hash'), undefined);
    // Survives reopening SQLite db from disk.
    cache.close();
    const reopened = createMcpSchemaCache(dbPath, {now: () => clock});
    assert.equal(reopened.get(hashA)?.instructions, 'Use labels.');
    // Expires after 30 days.
    clock += 30 * 24 * 60 * 60_000 + 1;
    assert.equal(reopened.get(hashA), undefined);
    reopened.close();

    // Exponential cold-start backoff: 2s, 4s, 8s, ..., capped at 2048s.
    let bClock = 1_000_000;
    const backoff = createMcpBackoff({now: () => bClock});
    const delays = [];
    for (let i = 0; i < 13; i++) delays.push(backoff.recordFailure('srv', 'conn refused').nextAttemptAt - bClock);
    assert.deepEqual(delays.slice(0, 4), [2000, 4000, 8000, 16_000]);
    assert.equal(delays.at(-1), 2_048_000);
    assert.equal(backoff.check('srv').allowed, false);
    bClock += 2_048_000;
    assert.equal(backoff.check('srv').allowed, true);
    backoff.recordSuccess('srv');
    assert.equal(backoff.recordFailure('srv', 'err').nextAttemptAt - bClock, 2000, 'success resets backoff');

    // Ref-counted connection pool shares 1 client across workspaces and closes only when last ref releases.
    let created = 0, closed = 0;
    const pool = createMcpConnectionPool();
    const factory = async () => {
      const id = ++created;
      return {id, close: async () => { closed += 1; }};
    };
    const leaseA = pool.acquire('k1', factory);
    const leaseB = pool.acquire('k1', factory);
    const [clientA, clientB] = await Promise.all([leaseA.promise, leaseB.promise]);
    assert.equal(created, 1);
    assert.equal(clientA.id, clientB.id);
    assert.equal(pool.refCount('k1'), 2);
    await leaseA.release();
    assert.equal(closed, 0);
    assert.equal(pool.refCount('k1'), 1);
    await leaseB.release();
    assert.equal(closed, 1);
    assert.equal(pool.refCount('k1'), 0);
    // Lease eviction immediately drops a broken pooled client even when another lease held a ref.
    let closeCalls = 0;
    const leaseC = pool.acquire('k2', factory, () => { closeCalls += 1; });
    const leaseD = pool.acquire('k2', factory, () => { closeCalls += 1; });
    await Promise.all([leaseC.promise, leaseD.promise]);
    await leaseC.evict();
    assert.equal(pool.refCount('k2'), 0);
    assert.equal(closed, 2);
    assert.equal(closeCalls, 1, 'evicting lease notifies sibling close listener without leaking its own');
    await leaseD.release();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('TRUSTED_WITH_RAW_TOOL_OUTPUT covers frontier models and untrusted models emit warning at most once', () => {
  for (const id of [
    'muse-ember', 'muse-ember-1.1', 'muse-spark',
    'gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-3-pro', 'google/gemini-3.1-pro-preview',
    'claude-sonnet-4-5', 'anthropic/claude-sonnet-4-5-20250929', 'claude-opus-4-6',
    'gpt-5.2', 'gpt-5.3-codex', 'deepseek-reasoner', 'qwen3-coder', 'grok-4',
  ]) {
    assert.equal(isTrustedWithRawToolOutput(id), true, `expected ${id} to be trusted`);
  }
  assert.equal(isTrustedWithRawToolOutput('claude-3-5-sonnet'), false);
  assert.equal(isTrustedWithRawToolOutput('gpt-4o-mini'), false);

  const warning = conversionTextFor('supplied').TOOL_OUTPUT_WARNING;
  const rows = [
    {role: 'system', content: `You are Aux.\n\n${warning}`, timestamp: 0},
    {role: 'assistant', content: [{type: 'toolCall', id: 'c1', name: 'webfetch', arguments: {}}, {type: 'toolCall', id: 'c2', name: 'webfetch', arguments: {}}], stopReason: 'toolUse', timestamp: 1},
    {role: 'toolResult', toolCallId: 'c1', toolName: 'webfetch', content: [{type: 'text', text: 'first'}], timestamp: 2},
    {role: 'toolResult', toolCallId: 'c2', toolName: 'webfetch', content: [{type: 'text', text: 'second'}], timestamp: 3},
  ];
  const untrusted = convertToLlm(rows, {model: {api: 'openai-completions', provider: 'openai', id: 'gpt-4o-mini'}});
  const resultParts = untrusted.filter(r => r.role === 'toolResult').flatMap(r => r.content.map(p => p.text));
  assert.equal(resultParts.filter(t => t === warning).length, 0, 'warning already in system prompt is never repeated in tool results');
});

test('recursive tool input auto-repair fixes stringified JSON, scalars, BigInt-safe integers, nulls, and aliases + emits <tool-repair>', async () => {
  const schema = {
    type: 'object',
    required: ['path', 'lines', 'tags', 'bigId'],
    properties: {
      path: {type: 'string'},
      lines: {type: 'integer'},
      tags: {type: 'array', items: {type: 'string'}},
      bigId: {type: 'string'},
      nested: {type: 'object', properties: {enabled: {type: 'boolean'}, count: {type: 'number'}}},
      optionalNote: {type: 'string'},
    },
  };
  const repaired = repairToolInput(schema, {
    file_path: 'src/app.ts',
    lines: '42',
    tags: 'refactor',
    bigId: 9007199254740993n,
    nested: '{"enabled":"true","count":"3.5"}',
    optionalNote: null,
  });
  assert.equal(repaired.repaired, true);
  assert.deepEqual(repaired.args, {
    path: 'src/app.ts',
    lines: 42,
    tags: ['refactor'],
    bigId: '9007199254740993',
    nested: {enabled: true, count: 3.5},
  });
  assert.match(formatToolRepairNote('edit_file', repaired.repairs), /<tool-repair tool="edit_file">/);

  // End-to-end inside ChatSession: model passes stringified number + alias, session repairs and attaches <tool-repair> note.
  const gotArgs = [];
  const tool = {
    name: 'read_item', label: 'Read item', description: 'Read item.',
    parameters: {type: 'object', required: ['path', 'limit'], properties: {path: {type: 'string'}, limit: {type: 'integer'}}},
    execute: async (_id, args) => {
      gotArgs.push(args);
      return {content: [{type: 'text', text: 'item-body'}], details: {}};
    },
  };
  const store = memoryChatStore();
  const seen = [];
  const session = new ChatSession({
    model: MODEL, tools: [tool], systemPrompt: () => 'Work.',
    streamFn: scripted({advance() {}}, [
      reply([call('t1', 'read_item', {file_path: 'README.md', limit: '25'})], 'toolUse'),
      reply([text('Done.')]),
    ], seen),
    store: store.store, disableCacheWarmer: true,
  });
  await session.prompt(user('Read readme.'));
  assert.deepEqual(gotArgs, [{path: 'README.md', limit: 25}]);
  const toolRes = store.state.rows.find(r => r.role === 'toolResult');
  assert.ok(toolRes.content.some(p => p.text?.includes('<tool-repair tool="read_item">')));
});

test('adaptive media-limit learning trims older screenshots with 25% cache headroom without compacting text', async () => {
  assert.equal(isMediaLimitError('HTTP 413 Payload Too Large: too many images (max 5 images)'), true);
  const tracker = createMediaLimitTracker();
  const cap = tracker.recordLimitHit('anthropic::claude', {images: 8, imageBytes: 8_000_000});
  assert.equal(cap.maxImages, 6, '25% headroom on 8 images = 6');
  assert.equal(cap.maxBytes, 6_000_000);

  const img = tag => ({type: 'image', mimeType: 'image/png', data: Buffer.from(tag.repeat(100)).toString('base64')});
  const rows = [
    {role: 'user', content: [{type: 'text', text: 'First text'}, img('1')]},
    {role: 'user', content: [{type: 'text', text: 'Second text'}, img('2')]},
    {role: 'user', content: [{type: 'text', text: 'Third text'}, img('3')]},
    {role: 'user', content: [{type: 'text', text: 'Fourth text'}, img('4')]},
  ];
  const trimmed = trimOlderMedia(rows, {maxImages: 2});
  assert.equal(trimmed.trimmed, 2);
  assert.equal(countMediaInRows(trimmed.rows).images, 2);
  assert.equal(trimmed.rows[0].content[0].text, 'First text', 'all text history preserved');
  assert.equal(trimmed.rows[0].content[1].type, 'text', 'oldest images become placeholders');
  assert.equal(trimmed.rows[3].content[1].type, 'image', 'newest images kept');

  // End-to-end inside ChatSession: 413 media limit trims older images and succeeds WITHOUT invoking summarize().
  const routeKey = `${MODEL.provider}:${MODEL.baseUrl}:${MODEL.id}`;
  routeMediaLimits.clear(routeKey);
  let summarized = 0;
  const seen = [];
  const store = memoryChatStore();
  const history = [
    {role: 'user', content: [{type: 'text', text: 'Screen 1'}, img('a')], timestamp: 1},
    {role: 'assistant', content: [{type: 'text', text: 'Saw 1'}], stopReason: 'stop', provider: MODEL.provider, model: MODEL.id, api: MODEL.api, timestamp: 2},
    {role: 'user', content: [{type: 'text', text: 'Screen 2'}, img('b')], timestamp: 3},
    {role: 'assistant', content: [{type: 'text', text: 'Saw 2'}], stopReason: 'stop', provider: MODEL.provider, model: MODEL.id, api: MODEL.api, timestamp: 4},
  ];
  const session = new ChatSession({
    model: {...MODEL, input: ['text', 'image']}, tools: [], context: history, systemPrompt: () => 'Work.',
    summarize: async () => { summarized += 1; return 'summary'; },
    streamFn: scripted({advance() {}}, [
      reply([], 'error', '413 Request Entity Too Large: too many images'),
      reply([text('Recovered after media trim.')]),
    ], seen),
    store: store.store, disableCacheWarmer: true,
  });
  await session.prompt({role: 'user', content: [{type: 'text', text: 'Screen 3'}, img('c')], timestamp: 5});
  assert.equal(session.status, 'idle');
  assert.equal(summarized, 0, 'text compaction was NOT triggered');
  assert.equal(seen.length, 2);
  assert.equal(countMediaInRows(seen[0].messages).images, 3);
  assert.equal(countMediaInRows(seen[1].messages).images, 2, 'trimmed oldest image with 25% headroom');
  routeMediaLimits.clear(routeKey);
});

test('durable SHA-256 thinking-signature healing strips only rejected signatures and persists across compactions', async () => {
  assert.equal(isThinkingSignatureError('400 invalid_request_error: Invalid signature in thinking block'), true);
  const badSig = 'corrupted-sig-abc', goodSig = 'valid-sig-xyz';
  const badHash = thinkingFingerprint('thinking', badSig);
  const rows = [
    {role: 'assistant', content: [{type: 'thinking', thinking: 'old', thinkingSignature: badSig}, {type: 'text', text: 'Answer 1'}]},
    {role: 'assistant', content: [{type: 'thinking', thinking: 'fresh', thinkingSignature: goodSig}, {type: 'text', text: 'Answer 2'}]},
  ];
  const stripped = stripSuppressedThinking(rows, new Set([badHash]));
  assert.equal(stripped.stripped, 1);
  assert.equal(stripped.rows[0].content.length, 1);
  assert.equal(stripped.rows[1].content.length, 2, 'valid future thinking block kept intact');

  // End-to-end inside ChatSession with persistence callback.
  let persistedHashes = [];
  const seen = [];
  const store = memoryChatStore();
  const context = [
    {role: 'user', content: 'Hi', timestamp: 1},
    {role: 'assistant', content: [{type: 'thinking', thinking: 'hmm', thinkingSignature: badSig}, {type: 'text', text: 'Hello'}], stopReason: 'stop', provider: MODEL.provider, model: MODEL.id, api: MODEL.api, timestamp: 2},
  ];
  const session = new ChatSession({
    model: MODEL, tools: [], context, systemPrompt: () => 'Work.',
    onSuppressedThinkingChanged: hashes => { persistedHashes = hashes; },
    streamFn: scripted({advance() {}}, [
      reply([], 'error', '400 invalid_request_error: Invalid signature in thinking block'),
      reply([text('Healed cleanly.')]),
    ], seen),
    store: store.store, disableCacheWarmer: true,
  });
  await session.prompt(user('Follow up'));
  assert.equal(session.status, 'idle');
  assert.deepEqual(persistedHashes, [badHash]);
  assert.equal(seen[0].messages[2].content.some(p => p.type === 'thinking'), true);
  assert.equal(seen[1].messages[2].content.some(p => p.type === 'thinking'), false, 'corrupted thinking block stripped on retry');
});

test('unified-diff instruction deltas emit diffs when shorter and reconstruct fork/revert boundary state', () => {
  const bigSection = ['## Project Rules', ...Array.from({length: 30}, (_, i) => `- Rule ${i + 1}: keep architecture clean, modular, and deterministic across builds.`)].join('\n');
  const modifiedSection = bigSection.replace('Rule 15: keep architecture clean', 'Rule 15: keep architecture ultra-clean');
  const before = `You are Aux.\n\n${bigSection}`;
  const after = `You are Aux.\n\n${modifiedSection}`;

  const delta = instructionsUpdate(before, after);
  assert.ok(delta);
  assert.ok(delta.metadata.diffs?.['## Project Rules'], 'large section emits unified diff');
  assert.match(delta.content, /```diff/);
  assert.ok(delta.content.length < modifiedSection.length, 'unified diff is strictly shorter than full section');
  assert.equal(withUpdates(before, [delta]), after, 'replaying unified diff reproduces exact target prompt');

  // Fork/revert boundary reconstruction excludes deltas & discovered paths after the boundary.
  const nested1 = discoveredInstructionsUpdate(after, [{path: 'packages/a/AGENTS.md', content: 'Use pnpm.'}]);
  const afterNested1 = withUpdates(after, [nested1]);
  const nested2 = discoveredInstructionsUpdate(afterNested1, [{path: 'packages/b/CLAUDE.md', content: 'Run vitest.'}]);
  const transcript = [{role: 'user', content: 'm1'}, delta, {role: 'user', content: 'm2'}, nested1, {role: 'user', content: 'm3'}, nested2];

  const atFork = instructionStateAtBoundary(before, transcript, 4);
  assert.equal(atFork.prompt, afterNested1);
  assert.deepEqual([...atFork.discoveredPaths], ['packages/a/AGENTS.md']);
});

test('passive rate-limit capture, BYOK multi-key pool, fallback router, and 400 param-rejection recovery ladder', async () => {
  clearRateLimits();
  clearRejectedParams();

  // Passive header parsing (OpenAI + Anthropic).
  const now = 1_700_000_000_000;
  captureRateLimitHeaders('openai', new Headers({
    'x-ratelimit-limit-requests': '100',
    'x-ratelimit-remaining-requests': '42',
    'x-ratelimit-reset-requests': '1m30s',
    'x-ratelimit-limit-tokens': '200000',
    'x-ratelimit-remaining-tokens': '150000',
  }), {routeKey: 'openai::gpt-5', now});
  const rl = getRateLimits('openai', 'openai::gpt-5');
  assert.equal(rl.requestsRemaining, 42);
  assert.equal(rl.requestsResetAt, now + 90_000);
  assert.equal(parseResetTime('250ms', now), now + 250);

  // BYOK multi-key pool: sticky affinity, rotation on 429, dead on 401/403.
  const pool = createCredentialPool();
  pool.register('anthropic', 'sk-ant-1111, sk-ant-2222, sk-ant-3333');
  assert.equal(pool.acquire('anthropic', undefined, now).key, 'sk-ant-1111');
  pool.recordFailure('anthropic', 'sk-ant-1111', 'revoked', {now});
  assert.equal(pool.acquire('anthropic', undefined, now).key, 'sk-ant-2222', 'rotates off dead key');
  pool.recordFailure('anthropic', 'sk-ant-2222', 'rate_limit', {retryAfterMs: 30_000, now});
  assert.equal(pool.acquire('anthropic', undefined, now).key, 'sk-ant-3333');
  assert.equal(pool.status('anthropic', now)[0].state, 'dead');

  // Cache-aware fallback router: waits when reset <= 30s, switches when reset > 30s.
  const router = createFallbackRouter({minSwitchResetMs: 30_000});
  assert.equal(router.decide('primary', ['backup'], {retryAfterMs: 12_000, now}).action, 'wait');
  const switched = router.decide('primary', ['backup'], {retryAfterMs: 120_000, now});
  assert.equal(switched.action, 'switch');
  assert.equal(switched.route, 'backup');

  // Parameter-rejection recovery ladder inside ChatSession.
  assert.deepEqual(detectRejectedParams("400 Unsupported parameter: 'reasoning_effort' is not supported"), ['reasoning']);
  const seenOpts = [];
  const store = memoryChatStore();
  const baseStream = scripted({advance() {}}, [
    reply([], 'error', "400 Unsupported parameter: 'reasoning_effort' is not supported by this endpoint"),
    reply([text('Recovered without reasoning param.')]),
  ]);
  const session = new ChatSession({
    model: MODEL, reasoning: 'high', tools: [], systemPrompt: () => 'Work.',
    streamFn: (model, ctx, opts) => {
      seenOpts.push({...opts});
      return baseStream(model, ctx, opts);
    },
    store: store.store, disableCacheWarmer: true,
  });
  await session.prompt(user('Test param ladder.'));
  assert.equal(session.status, 'idle');
  assert.equal(seenOpts[0].reasoning, 'high');
  assert.equal(seenOpts[1].reasoning, undefined, 'unsupported reasoning param stripped on retry');
  clearRejectedParams();
});
