/* See THIRD_PARTY.md for applicable source credits. */
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {loadBundle, startTestDaemon} from './helpers.mjs';
import {TOOLS, reply, scripted, text, usage} from './engine-fixtures.mjs';
import {CATALOG_URL, live as liveProviderModels} from '../../../vendor/aux-daemon/models/provider-models.mjs';
import {createModelsDevCatalog} from '../../../vendor/aux-daemon/models/models-dev.mjs';
import {handoff, historyItems} from '../src/provider-cli/handoff.mjs';

const bundle = await loadBundle();
const engine = await bundle.loadEngine();
const modelsMod = await bundle.loadModels();

const apiModel = (provider, id, api = 'openai-responses', extra = {}) => ({
  id, name: id, api, provider, baseUrl: `https://${provider}.invalid/v1`, reasoning: true,
  input: ['text', 'image'], cost: {input: 1, output: 2, cacheRead: 0, cacheWrite: 0},
  contextWindow: 128_000, maxTokens: 16_384, ...extra,
});

test('Meta Muse Ember 1.2, which models.dev does not know yet, inherits its Muse Ember siblings’ capabilities from models.dev while keeping Meta transport', async () => {
  const metadataCatalog = createModelsDevCatalog({fetch: async () => { throw Error('offline'); }});
  const spark = apiModel('meta', 'muse-spark-1.3', 'openai-responses', {
    baseUrl: 'https://api.meta.ai/v1',
    thinkingLevelMap: {low: 'low', medium: 'medium', high: 'high'},
  });
  const result = await liveProviderModels('meta', [spark], 'test-key', {
    now: () => 9e12,
    metadataCatalog,
    fetch: async url => url === CATALOG_URL ? {ok: false} : Response.json({data: [{id: 'muse-spark-1.3'}, {id: 'muse-ember-1.2'}]}),
  });
  const ember = result?.models.find(model => model.id === 'muse-ember-1.2');
  assert.ok(ember, 'muse-ember-1.2 is discovered');
  assert.equal(ember.name, 'Muse Ember 1.2');
  assert.equal(ember.reasoning, true, 'inherits reasoning capability from its siblings');
  assert.deepEqual(ember.input, ['text', 'image']);
  assert.equal(ember.contextWindow, 1048576);
  assert.equal(ember.maxTokens, 524288);
  assert.deepEqual(ember.thinkingLevelMap, {low: 'low', medium: 'medium', high: 'high'});
  assert.equal(ember.api, 'openai-responses');
  assert.equal(ember.baseUrl, 'https://api.meta.ai/v1');
  assert.equal(ember.auxModelSource, 'related-model', 'visible in Meta menu rather than hidden under provider-list');
  assert.deepEqual(ember.auxEstimated, {contextWindow: true, cost: true});
});

test('ModelsManager persists provider catalogs across restarts, isolates credential changes, and resolves unread models', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aux-model-stability-'));
  const realFetch = globalThis.fetch;
  let metaCalls = 0, metaOk = true;
  const makeManager = async () => (await modelsMod.createModelManagers({
    modelsJsonPath: () => path.join(dir, 'models.json'),
    credentialsJsonPath: () => path.join(dir, 'credentials.json'),
    settings: () => ({get: () => undefined, set: () => undefined, setAsync: async () => undefined}),
    providerCli: async () => ({owns: () => false, decorateModels: list => list, decorateInventory: v => v, resolveModel: async () => undefined}),
    credentialsChanged() {},
    inventoryChanged() {},
    runCommand: async () => ({exitCode: 1, stdout: ''}),
    keychain: 'plain',
  }))(0);

  globalThis.fetch = async url => {
    const href = String(url);
    if (href === CATALOG_URL) return new Response('', {status: 404});
    if (href.startsWith('https://api.meta.ai/')) {
      metaCalls++;
      if (!metaOk) return new Response('', {status: 503});
      return Response.json({data: [{id: 'muse-spark-1.3'}, {id: 'muse-ember-1.1'}]});
    }
    if (href.startsWith('https://api.openai.com/')) {
      return Response.json({data: [{id: 'gpt-5.4'}]});
    }
    return new Response('', {status: 404});
  };
  try {
    const first = await makeManager();
    await first.credentials.setAsync('meta', {type: 'api_key', key: 'meta-key-1'});
    // resolve() awaits/triggers live discovery for an unread provider list instead of returning undefined!
    const resolved = await first.resolve('muse-ember-1.1', 'meta');
    assert.equal(resolved?.model.id, 'muse-ember-1.1');
    assert.equal(resolved?.model.reasoning, true);
    assert.equal(metaCalls, 1);

    // Unrelated credential changes (adding/removing OpenAI) MUST NOT wipe Meta's live catalog.
    await first.credentials.setAsync('openai', {type: 'api_key', key: 'openai-key-1'});
    assert.equal((await first.resolve('muse-ember-1.1', 'meta'))?.model.id, 'muse-ember-1.1');
    assert.equal(metaCalls, 1, 'Meta catalog survived unrelated OpenAI credential save without refetch');

    // Wait briefly for atomic provider-catalogs.json write, then verify disk persistence across restart offline.
    const cacheFile = path.join(dir, 'provider-catalogs.json');
    for (let i = 0; i < 40 && !existsSync(cacheFile); i++) await new Promise(r => setTimeout(r, 15));
    assert.ok(existsSync(cacheFile), 'provider-catalogs.json written to disk');
    assert.ok(!readFileSync(cacheFile, 'utf8').includes('meta-key-1'), 'catalog cache never stores API keys');

    metaOk = false;
    const restarted = await makeManager();
    const afterRestart = await restarted.resolve('muse-ember-1.1', 'meta');
    assert.equal(afterRestart?.model.id, 'muse-ember-1.1', 'discovered model survives restart even when provider list is down');
    await assert.rejects(restarted.refreshProvider('meta'), /existing models are unchanged/);
    assert.equal((await restarted.resolve('muse-ember-1.1', 'meta'))?.model.id, 'muse-ember-1.1', 'transient 503 preserves cached model');
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, {recursive: true, force: true});
  }
});

test('classifyModelTransition covers API<->API, API<->CLI, CLI<->CLI, and named Codex', () => {
  const {classifyModelTransition} = engine;
  assert.equal(classifyModelTransition({provider: 'meta', modelId: 'muse-ember-1.1'}, {provider: 'meta', modelId: 'muse-ember-1.1'}), 'none');
  assert.equal(classifyModelTransition({provider: 'meta', modelId: 'muse-ember-1.1'}, {provider: 'meta', modelId: 'muse-spark-1.3'}), 'same-provider-model');
  assert.equal(classifyModelTransition({provider: 'meta', modelId: 'muse-ember-1.1'}, {provider: 'anthropic', modelId: 'claude-sonnet-4-6'}), 'api-to-api');
  assert.equal(classifyModelTransition({provider: 'meta', modelId: 'muse-ember-1.1'}, {provider: 'claude-code', modelId: 'sonnet'}), 'api-to-cli');
  assert.equal(classifyModelTransition({provider: 'claude-code', modelId: 'sonnet'}, {provider: 'openai', modelId: 'gpt-5.4'}), 'cli-to-api');
  assert.equal(classifyModelTransition({provider: 'claude-code', modelId: 'sonnet'}, {provider: 'openai-codex-login-aabbccddeeff', modelId: 'gpt-5.5'}), 'cli-to-cli');
});

test('API -> API & CLI -> API sanitization strips opaque foreign blocks, normalizes toolCall IDs, and keeps same-model history byte-identical', () => {
  const foreignCallId = 'call_abc|fc_' + 'x'.repeat(80);
  const cliCallId = 'mcp:browser.click/step:1';
  const rows = [
    {role: 'user', content: [{type: 'text', text: 'Check this'}], timestamp: 1},
    // Thinking-only foreign assistant row should be omitted cleanly on cross-model replay.
    {role: 'assistant', provider: 'anthropic', api: 'anthropic-messages', model: 'claude-opus-4-6', stopReason: 'stop', timestamp: 2,
      content: [{type: 'thinking', thinking: 'secret chain of thought', thinkingSignature: 'sig_opaque', redacted: true}]},
    // Foreign OpenAI Responses assistant row with thinking + textSignature + pipe toolCall ID.
    {role: 'assistant', provider: 'openai', api: 'openai-responses', model: 'gpt-5.4', stopReason: 'toolUse', timestamp: 3,
      content: [
        {type: 'thinking', thinking: 'private reasoning', thinkingSignature: 'rs_123'},
        {type: 'text', text: 'Checking file.', textSignature: 'msg_999'},
        {type: 'toolCall', id: foreignCallId, name: 'read_file', arguments: {path: 'a.ts'}, thoughtSignature: 'gem_sig'},
      ]},
    {role: 'toolResult', toolCallId: foreignCallId, toolName: 'read_file', content: [{type: 'text', text: 'ok'}], isError: false, timestamp: 4},
    // Durable model-handoff row must be ignored by LLM conversion.
    {role: 'model-handoff', from: {provider: 'openai', modelId: 'gpt-5.4'}, to: {provider: 'claude-code', modelId: 'sonnet'}, kind: 'api-to-cli', mode: 'context-handoff', timestamp: 5},
    // CLI assistant turn with non-Anthropic toolCall ID.
    {role: 'assistant', provider: 'claude-code', api: 'aux-provider-cli', model: 'sonnet', stopReason: 'toolUse', timestamp: 6,
      content: [{type: 'toolCall', id: cliCallId, name: 'browser_observe', arguments: {}}]},
    {role: 'toolResult', toolCallId: cliCallId, toolName: 'browser_observe', content: [{type: 'text', text: 'observed'}], isError: false, timestamp: 7},
  ];

  // Cross-provider conversion to Anthropic Messages:
  const toAnthropic = engine.convertToLlm(rows, {model: apiModel('anthropic', 'claude-sonnet-4-6', 'anthropic-messages')});
  assert.ok(!toAnthropic.some(row => row.role === 'model-handoff'), 'model-handoff rows never sent to LLM');
  const assistants = toAnthropic.filter(row => row.role === 'assistant');
  assert.equal(assistants.length, 2, 'thinking-only foreign assistant row dropped cleanly');
  const firstReply = assistants[0];
  assert.ok(!firstReply.content.some(p => p.type === 'thinking'), 'foreign thinking blocks dropped, never leaked into text');
  const textPart = firstReply.content.find(p => p.type === 'text');
  assert.equal(textPart.text, 'Checking file.');
  assert.equal('textSignature' in textPart, false, 'textSignature stripped');
  const call1 = firstReply.content.find(p => p.type === 'toolCall');
  assert.equal('thoughtSignature' in call1, false, 'thoughtSignature stripped');
  assert.match(call1.id, /^[a-zA-Z0-9_-]{1,64}$/, 'OpenAI Responses pipe/long ID normalized');
  const res1 = toAnthropic.find(row => row.role === 'toolResult' && row.toolName === 'read_file');
  assert.equal(res1.toolCallId, call1.id, 'matching toolResult remapped to exact normalized ID');
  const call2 = assistants[1].content.find(p => p.type === 'toolCall');
  assert.match(call2.id, /^[a-zA-Z0-9_-]{1,64}$/, 'CLI toolCall ID normalized for API target');
  const res2 = toAnthropic.find(row => row.role === 'toolResult' && row.toolName === 'browser_observe');
  assert.equal(res2.toolCallId, call2.id);

  // Same-model history stays byte-identical (preserving prompt cache + thinkingSignature):
  const sameRows = [
    {role: 'user', content: [{type: 'text', text: 'Hi'}], timestamp: 1},
    {role: 'assistant', provider: 'anthropic', api: 'anthropic-messages', model: 'claude-sonnet-4-6', stopReason: 'stop', timestamp: 2,
      content: [{type: 'thinking', thinking: 'keep me', thinkingSignature: 'sig_keep'}, {type: 'text', text: 'Hello'}]},
  ];
  const sameOut = engine.convertToLlm(sameRows, {model: apiModel('anthropic', 'claude-sonnet-4-6', 'anthropic-messages')});
  assert.equal(sameOut[1].content[0].thinkingSignature, 'sig_keep');
  assert.equal(sameOut[1].content[0].thinking, 'keep me');
});

test('API -> CLI & CLI -> CLI portable handoff includes structured brief, quotes historical slash commands, and ignores model-handoff rows', () => {
  const messages = [
    {role: 'user', content: [{type: 'text', text: '/plan fix the login flow'}], timestamp: 1},
    {role: 'assistant', content: [{type: 'text', text: 'Investigated auth.ts.\n/compact not needed yet'}], timestamp: 2},
    {role: 'model-handoff', from: {provider: 'meta', modelId: 'muse-ember-1.1'}, to: {provider: 'claude-code', modelId: 'sonnet'}, timestamp: 3},
    {role: 'user', content: [{type: 'text', text: '/review now implement step 2'}], timestamp: 4},
  ];
  const brief = engine.buildPortableContextBrief({
    from: {provider: 'meta', modelId: 'muse-ember-1.1'},
    to: {provider: 'claude-code', modelId: 'sonnet'},
    recoveredFromError: true,
    cwd: '/repo/app',
    planMode: true,
    todos: [{content: 'Update login tests', status: 'in_progress'}, {content: 'Done item', status: 'completed'}],
    tabs: [{title: 'Auth PR', url: 'https://github.com/org/repo/pull/42'}],
  });
  assert.match(brief, /continuing from meta\/muse-ember-1\.1 to claude-code\/sonnet/);
  assert.match(brief, /previous model was unavailable or errored/);
  assert.match(brief, /Workspace: \/repo\/app/);
  assert.match(brief, /Plan mode is active/);
  assert.match(brief, /Update login tests/);
  assert.doesNotMatch(brief, /Done item/);
  assert.match(brief, /Auth PR \(https:\/\/github\.com\/org\/repo\/pull\/42\)/);

  // model-handoff does not shift history item numbering.
  assert.equal(historyItems(messages.slice(0, 3)).length, 2);

  const built = handoff(messages, {window: 128_000, brief, quoteSlash: true});
  assert.ok(built.prompt.includes('/\u2060plan fix the login flow'), 'historical user slash command quoted');
  assert.ok(built.prompt.includes('/\u2060compact not needed yet'), 'historical assistant slash command quoted');
  assert.ok(built.prompt.endsWith('Reply to the latest message:\n\n/review now implement step 2'), 'latest user prompt stays unquoted');
  assert.ok(built.prompt.includes('Workspace: /\u2060repo/app') || built.prompt.includes('Workspace: /repo/app'));
});

test('switching to a smaller-window API model compacts proactively via deterministic fallback without calling the dead old model', async () => {
  const memory = engine.memoryChatStore();
  const seen = [];
  const bigHistory = [
    {role: 'user', content: [{type: 'text', text: 'Original goal: ship context handoff cleanly.'}], timestamp: 1},
    {role: 'assistant', provider: 'meta', api: 'openai-responses', model: 'muse-ember-1.1', stopReason: 'stop',
      content: [{type: 'text', text: 'Detailed analysis: ' + 'context '.repeat(4000)}], usage: usage(12000, 4000), timestamp: 2},
    {role: 'user', content: [{type: 'text', text: 'Follow up with details.'}], timestamp: 3},
    {role: 'assistant', provider: 'meta', api: 'openai-responses', model: 'muse-ember-1.1', stopReason: 'stop',
      content: [{type: 'text', text: 'More analysis: ' + 'details '.repeat(4000)}], usage: usage(20000, 4000), timestamp: 4},
  ];
  const smallTarget = apiModel('openai', 'small-16k', 'openai-responses', {contextWindow: 16_000, maxTokens: 2048});
  const session = new engine.ChatSession({
    model: smallTarget,
    systemPrompt: () => 'You are Aux.',
    tools: TOOLS,
    context: bigHistory,
    streamFn: scripted({advance() {}}, [reply([text('Picked up seamlessly on small-16k.')])], seen),
    store: memory.store,
    sleep: async () => {},
    // Simulate summarizer unavailable/failing on oversized history (dead old model is NEVER called):
    summarize: async () => { throw new Error('summarizer unavailable'); },
    compaction: {enabled: true, reserveTokens: 2048, keepRecentTokens: 1000},
  });

  await session.prompt({role: 'user', content: [{type: 'text', text: 'Continue from here'}], timestamp: 5});
  assert.equal(seen.length, 1, 'target model received compact handoff on first call without overflowing');
  const compactionRow = memory.state.rows.find(row => row.role === 'compaction');
  assert.ok(compactionRow, 'deterministic portable handoff compaction row was persisted');
  assert.match(compactionRow.summary, /Portable context handoff/);
  assert.match(compactionRow.summary, /Original goal: ship context handoff cleanly\./);
  const handoffRows = memory.state.rows.filter(row => row.role === 'model-handoff');
  assert.equal(handoffRows.length, 1);
  assert.deepEqual([handoffRows[0].from, handoffRows[0].to], [{provider: 'meta', modelId: 'muse-ember-1.1'}, {provider: 'openai', modelId: 'small-16k'}]);
});

test('sessions.update recovers errored chat on model switch, clears stale contextWindow, and records one coalesced handoff row on retry', async () => {
  const server = await startTestDaemon();
  after(() => server.close());
  const api = await server.running.api();
  const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const bindings = await api.bindings();
  const chats = (await server.bundle.loadSync()).chats(server.running.daemon, bindings);

  const metaSel = {provider: 'meta', modelId: 'muse-ember-1.1', thinkingLevel: 'off', fastMode: false};
  const nextSel = {provider: 'openai', modelId: 'gpt-5.4', thinkingLevel: 'medium', fastMode: false};
  const created = chats.insert(0, {title: 'Errored chat', model: metaSel});
  // Simulate prior failed turn on unavailable meta/muse-ember-1.1 leaving status=errored and stale contextWindow.
  await chats.appendMessage(0, created.id, {role: 'user', content: [{type: 'text', text: 'How much throughput?'}], timestamp: 100});
  await chats.appendMessage(0, created.id, {role: 'assistant', provider: 'meta', api: 'openai-responses', model: 'muse-ember-1.1',
    content: [], stopReason: 'error', errorMessage: 'Requested model meta/muse-ember-1.1 is unavailable.', timestamp: 101});
  chats.update(0, created.id, {status: 'errored', contextWindow: {usedTokens: 45_000, totalTokens: 128_000, provider: 'meta', modelId: 'muse-ember-1.1'}});

  // Switch models twice indecisively before sending: status immediately recovers to idle and stale contextWindow clears.
  const firstSwitch = await caller.sessions.update({accountId: 0, sessionId: created.id, model: {provider: 'anthropic', modelId: 'claude-sonnet-4-6', thinkingLevel: 'high', fastMode: false}});
  assert.equal(firstSwitch.status, 'idle');
  assert.deepEqual(firstSwitch.contextWindow, {usedTokens: 0, totalTokens: 0});
  const secondSwitch = await caller.sessions.update({accountId: 0, sessionId: created.id, model: nextSel});
  assert.equal(secondSwitch.model.provider, 'openai');
  assert.equal(secondSwitch.model.modelId, 'gpt-5.4');
  assert.equal(secondSwitch.status, 'idle');
  // Indecisive switching before running writes zero handoff spam to transcript.
  const beforeRun = await chats.listAllMessages(0, created.id);
  assert.equal(beforeRun.filter(row => row.role === 'model-handoff').length, 0);

  // Now run ChatSession.continue() (Retry) on the newly selected model: records exactly ONE recoveredFromError handoff row!
  const memory = engine.memoryChatStore();
  const seen = [];
  const session = new engine.ChatSession({
    model: apiModel('openai', 'gpt-5.4', 'openai-responses'),
    systemPrompt: () => 'You are Aux.',
    tools: TOOLS,
    context: beforeRun,
    streamFn: scripted({advance() {}}, [reply([text('150 RPM and 3M TPM gives substantial throughput.')])], seen),
    store: memory.store,
    sleep: async () => {},
  });
  await session.continue();
  const handoffs = memory.state.rows.filter(row => row.role === 'model-handoff');
  assert.equal(handoffs.length, 1, 'exactly one coalesced handoff row written');
  assert.deepEqual(handoffs[0].from, {provider: 'meta', modelId: 'muse-ember-1.1'});
  assert.deepEqual(handoffs[0].to, {provider: 'openai', modelId: 'gpt-5.4'});
  assert.equal(handoffs[0].recoveredFromError, true);
  assert.equal(seen[0].messages.at(-1).role, 'user', 'retried user prompt delivered cleanly to new model');
});

test('ChatSession reports isRetrying during rate-limit backoff and aborts cleanly so model switch recovers immediately', async () => {
  const memory = engine.memoryChatStore();
  let enteredRetry;
  const retryEntered = new Promise(resolve => { enteredRetry = resolve; });
  const session = new engine.ChatSession({
    model: apiModel('meta', 'muse-ember-1.1', 'openai-responses'),
    systemPrompt: () => 'You are Aux.',
    tools: TOOLS,
    streamFn: scripted({advance() {}}, [reply([], 'error', 'HTTP 429 rate limit exceeded')]),
    store: memory.store,
    retry: () => ({enabled: true, maxRetries: 3, baseDelayMs: 60_000, maxDelayMs: 60_000}),
    sleep: (_ms, signal) => new Promise((_resolve, reject) => {
      enteredRetry();
      signal?.addEventListener('abort', () => reject(new Error('aborted')), {once: true});
    }),
  });
  const run = session.prompt({role: 'user', content: [{type: 'text', text: 'Ping'}], timestamp: 1});
  await retryEntered;
  assert.equal(session.isRetrying, true, 'isRetrying is true during backoff wait');
  await session.abort();
  await run;
  assert.equal(session.isRetrying, false, 'isRetrying clears once aborted for model switch');
});
