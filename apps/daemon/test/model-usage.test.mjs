import assert from 'node:assert/strict';
import test from 'node:test';
import {modelUsageReport} from '../src/data/model-usage.ts';
import {startTestDaemon} from './helpers.mjs';

test('local model usage scopes turns by Project and prices without charging copied branch history', async () => {
  const server = await startTestDaemon();
  try {
    const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
    const {state, turns} = await server.bundle.loadOrm(), db = server.running.daemon.data.stateDb(0);
    const now = Date.now(), hour = 60 * 60 * 1000, day = hour * 24, at = new Date(now - day);
    db.insert(state.ProjectTable).values([
      {id: 'api', name: 'API', workspacePath: server.home},
      {id: 'docs', name: 'Docs', workspacePath: server.home},
    ]).run();
    const makeChat = (id, projectId, options = {}) => db.insert(state.SessionTable).values({
      id, cwd: server.home, projectId, createdAt: new Date(now - 2 * day), ...options,
    }).run();
    makeChat('usage_api', 'api');
    makeChat('usage_docs', 'docs');
    makeChat('usage_clone', 'api', {branchedFrom: 'usage_api', createdAt: new Date(now - hour)});
    makeChat('usage_private', 'api', {incognito: true});
    makeChat('usage_legacy', null);

    const usage = (input, output, cacheRead, cost) => ({input, output, cacheRead, cacheWrite: 1, totalTokens: input + output + cacheRead + 1,
      cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost}});
    const turn = (sessionId, id, time, replies, copied = false) => {
      const rows = [{role: 'turn-lifecycle', event: 'started', turnId: id, timestamp: time.getTime()}, ...replies.map(reply => ({role: 'assistant', timestamp: time.getTime(), ...reply}))];
      if (copied) rows.push({role: 'session-branch', timestamp: time.getTime()});
      const startingOffset = Math.floor(time.getTime() / 1000);
      db.insert(state.SessionTurnTable).values(turns.buildSessionTurnInserts(sessionId, rows.map((msg, index) => ({id: String(startingOffset + index * 100), jsonlReadSize: 90, msg})))).run();
    };
    const reportedZero = {provider: 'openrouter', model: 'work/model', api: 'openai-completions', auxCostKind: 'api-reported', usage: usage(10, 4, 2, 0)};
    const equivalent = {provider: 'openai-codex', model: 'gpt-5.5', api: 'aux-provider-cli', auxCostKind: 'cli-estimate', usage: usage(15, 6, 3, 0.125)};
    const unknown = {provider: 'other', model: 'small', api: 'openai-completions', usage: usage(1, 2, 0, 0)};
    const estimated = {...reportedZero, auxCostKind: undefined, model: 'alt-model', usage: usage(8, 3, 4, 0.08)};
    turn('usage_api', 'mixed-model', at, [reportedZero, equivalent, unknown, estimated]);
    turn('usage_docs', 'docs', at, [equivalent]);
    turn('usage_clone', 'copied', new Date(now - hour), [reportedZero], true);
    turn('usage_clone', 'new', new Date(now - hour / 2), [reportedZero]);
    turn('usage_private', 'private', at, [equivalent]);
    turn('usage_docs', 'old', new Date(now - day * 40), [estimated]);
    db.insert(state.SessionTurnTable).values({sessionId: 'usage_legacy', userMessage: [], tokenUsage: usage(5, 3, 0, 0), startedAt: at,
      lastMessageTimestamp: at, jsonlReadOffset: 0, jsonlReadSize: 200}).run();
    const groups = (await caller.models.usageReport({accountId: 0, days: 30, projectId: 'api'})).groups;
    assert.equal(groups.length, 4);
    const named = provider => groups.find(row => row.provider === provider);
    assert.deepEqual(groups.filter(row => row.provider === 'openrouter').map(row => [row.modelId, row.reportedUsd, row.estimatedUsd, row.totalTokens]),
      [['work/model', 0, null, 34], ['alt-model', null, 0.08, 16]]);
    assert.deepEqual([named('openai-codex').equivalentUsd, named('openai-codex').estimatedUsd, named('openai-codex').totalTokens], [0.125, null, 25]);
    assert.deepEqual([named('other').reportedUsd, named('other').unknownPrices], [null, 1]);
    const legacy = await caller.models.usageReport({accountId: 0, days: 7, projectId: null});
    assert.deepEqual(legacy.groups.map(row => [row.provider, row.totalTokens, row.unknownPrices]), [[null, 9, 1]]);
    const docs = await caller.models.usageReport({accountId: 0, days: 90, projectId: 'docs'});
    assert.deepEqual(docs.groups.map(row => row.modelId), ['gpt-5.5', 'alt-model']);

    const window = (at, limits) => ({provider: 'openai-codex', updatedAt: new Date(at).toISOString(), limits});
    const reset = (id, at) => ({id, label: id, kind: 'weekly', usedPercent: 31, resetsAt: new Date(at).toISOString()});
    const report = modelUsageReport(db, {days: 30, projectId: 'api', now, statuses: [
      ['usage_api', window(now - hour, [reset('next', now + day), reset('expired', now - hour / 2)])],
      ['usage_private', window(now, [reset('private', now + day)])],
      ['usage_docs', window(now, [reset('another project', now + day)])],
      ['unknown_chat', window(now, [reset('another account', now + day)])],
    ]});
    assert.deepEqual(report.windows.flatMap(row => row.limits).map(row => row.id), ['next']);
  } finally { await server.close(); }
});

test('usage recorded without a model is the chat’s model, and each model carries its list price and how it is paid', async () => {
  const server = await startTestDaemon();
  try {
    const {state} = await server.bundle.loadOrm(), db = server.running.daemon.data.stateDb(0);
    const now = Date.now(), at = new Date(now - 60 * 60 * 1000);
    const usage = {input: 1000, output: 200, cacheRead: 3000, cacheWrite: 100, totalTokens: 4300, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}};
    for (const [id, model] of [['usage_older', {provider: 'claude', modelId: 'claude-sonnet-4-5'}], ['usage_unknown', {}]]) {
      db.insert(state.SessionTable).values({id, cwd: server.home, projectId: null, createdAt: new Date(now - 2 * 60 * 60 * 1000), model}).run();
      db.insert(state.SessionTurnTable).values({sessionId: id, userMessage: [], tokenUsage: usage, startedAt: at, lastMessageTimestamp: at, jsonlReadOffset: 0, jsonlReadSize: 200}).run();
    }
    const price = {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75};
    const report = modelUsageReport(db, {days: 7, now, statuses: [], pricing: {
      price: ({provider, modelId}) => provider === 'claude' && modelId === 'claude-sonnet-4-5' ? price : undefined,
      paidBy: provider => provider === 'claude' ? 'subscription' : 'api'}});
    assert.deepEqual(report.groups.map(row => [row.provider, row.modelId, row.price, row.paidBy]),
      [['claude', 'claude-sonnet-4-5', price, 'subscription'], [null, null, null, 'api']]);
  } finally { await server.close(); }
});

test('CLI usage is priced under its maker, from the ids the CLIs record: the daemon id or the one it replaces, exact model ids, a documented suffix, the exact display name', async () => {
  const {usagePricingFrom} = await import('../src/data/model-usage.ts');
  const {cliIdOf: cliOf} = await import('../src/provider-cli/aux-daemon.mjs');
  const cost = (input, output) => ({cost: {input, output, cacheRead: input / 10}});
  // models.dev as cached, in the shape the catalog reads it.
  const described = {anthropic: {'claude-sonnet-5': {name: 'Claude Sonnet 5', ...cost(2, 10)}}, openai: {'gpt-6.1-terra': {name: 'GPT-6.1 Terra', ...cost(1, 5)}, 'gpt-6-luna': {name: 'GPT-6 Luna', ...cost(0.1, 0.5)}},
    meta: {'muse-ember-1.0': {name: 'Muse Ember', ...cost(0.1, 0.5)}}, xai: {'grok-4.7': {name: 'Grok 4.7', ...cost(2, 6)}}, 'opencode-go': {'minimax-m3.1-flash': {name: 'MiniMax M3.1 Flash', ...cost(0.15, 0.6)}},
    'github-copilot': {'claude-sonnet-5': {name: 'Claude Sonnet 5', ...cost(2, 10)}}};
  const pricing = usagePricingFrom({described, modelsDevId: id => id, cliOf, cliModels: [{provider: 'grok-cli', id: 'grok-4.7-build', name: 'Grok 4.7'}, {provider: 'grok-cli', id: 'grok-4.7-build-fast', name: 'Grok 4.7 Build Fast'}]});
  const priced = (provider, modelId) => pricing.price({provider, modelId})?.input;
  assert.equal(priced('claude-code', 'claude-sonnet-5'), 2);
  assert.equal(priced('claude-code', 'claude-sonnet-5[1m]'), 2, 'Claude Code\'s documented 1M-context suffix');
  assert.equal(priced('openai-codex', 'gpt-6.1-terra'), 1);
  assert.equal(priced('openai-codex', 'gpt-6-luna'), 0.1);
  assert.equal(priced('openai-codex-login-0123456789ab', 'gpt-6-luna'), 0.1, 'a named Codex connection');
  assert.equal(priced('muse-cli', 'muse-ember-1.0'), 0.1);
  assert.equal(priced('opencode-cli', 'opencode-go/minimax-m3.1-flash'), 0.15, 'the maker in the model id');
  assert.equal(priced('xai-grok-oauth', 'grok-4.7'), 2, 'the id Grok Build replaces');
  assert.equal(priced('github-copilot', 'claude-sonnet-5'), 2, 'Copilot under its own models.dev listing');
  assert.equal(priced('grok-cli', 'grok-4.7-build'), 2, 'the CLI\'s display name equal to models.dev\'s');
  assert.equal(priced('grok-cli', 'grok-4.7-build-fast'), undefined, 'no likeness: an unlisted model stays unpriced');
  assert.equal(priced('cursor-cli', 'auto'), undefined);
  assert.deepEqual(['claude-code', 'openai-codex', 'muse-cli', 'xai-grok-oauth', 'meta', 'vercel-ai-gateway'].map(pricing.paidBy), ['subscription', 'subscription', 'subscription', 'subscription', 'api', 'api']);
});
