import assert from 'node:assert/strict';
import {test} from 'node:test';
import {chatContext, cliWindows, compactNumber, compactsAt, dotOf, fullPercent, recordedCost, subscriptionWindows} from './context-meter.ts';
import type {AssistantMessage} from '../messages.ts';

const model = {provider: 'fixture', modelId: 'model'};
const reply: AssistantMessage = {role: 'assistant', provider: model.provider, model: model.modelId, content: [], timestamp: 100, stopReason: 'stop', usage: {totalTokens: 49_432, cost: {total: 0.01}}};

test('measured context belongs to the selected model and follows compaction', () => {
  const window = {totalTokens: 200_000};
  assert.deepEqual(chatContext([reply], model, window, null), {context: {used: 49_432, size: 200_000}, isCli: false});
  const summary = {role: 'compaction' as const, summary: 'Summary', timestamp: 101};
  assert.deepEqual(chatContext([reply, summary], model, window, null), {context: undefined, isCli: false});
  const afterCompaction = {...window, usedTokens: 16_000, provider: model.provider, modelId: model.modelId};
  assert.deepEqual(chatContext([reply, summary], model, afterCompaction, null), {context: {used: 16_000, size: 200_000}, isCli: false});
  assert.equal(chatContext([reply, summary], {...model, modelId: 'changed'}, afterCompaction, null), undefined);
  assert.equal(chatContext([reply], {...model, modelId: 'different'}, window, null), undefined);
  const local = {...reply, api: 'aux-provider-cli'};
  assert.deepEqual(chatContext([local], model, window, null), {context: undefined, isCli: true}, 'CLI cumulative usage is not context');
  const estimate = {...afterCompaction, estimated: true as const};
  assert.deepEqual(chatContext([local], model, estimate, null), {context: {used: 16_000, size: 200_000}, isCli: true, isEstimated: true});
  assert.deepEqual(chatContext([reply, summary], model, estimate, null), {context: {used: 16_000, size: 200_000}, isCli: false, isEstimated: true});
  assert.deepEqual(chatContext([reply], model, estimate, null), {context: {used: 49_432, size: 200_000}, isCli: false});
  assert.deepEqual(chatContext([{...local, auxContext: {used: 12_876, size: 100_000}}], model, window, null), {context: {used: 12_876, size: 100_000}, isCli: true});
  assert.deepEqual(chatContext([local], model, window, {provider: model.provider, context: {used: 9_000, size: 100_000, modelId: model.modelId}}), {context: {used: 9_000, size: 100_000}, isCli: true});
  assert.deepEqual([fullPercent(50_000, 200_000), fullPercent(5, 0), fullPercent(300, 200)], [25, 0, 100]);
});

test('accumulates amounts at their recorded basis', () => {
  assert.deepEqual(recordedCost([reply, {...reply, auxCostKind: 'api-reported'}, {...reply, api: 'aux-provider-cli'}, {...reply, api: 'aux-provider-cli', auxCostKind: 'cli-estimate'}]), {apiEstimated: 0.01, apiReported: 0.01, cliEstimated: 0.01});
  assert.deepEqual(recordedCost([{...reply, usage: {totalTokens: 10}}]), {apiEstimated: 0, apiReported: undefined, cliEstimated: undefined});
});

test('Auto-compacts at: the saved percentage (85% by default) or the per-model limit, within its clamp; nothing when off', () => {
  const model = {provider: 'openai', modelId: 'gpt-6'};
  assert.equal(compactsAt({enabled: false}, model, 200_000), undefined);
  assert.equal(compactsAt({enabled: true}, model, 200_000), 170_000);
  assert.equal(compactsAt({enabled: true, modelThresholdTokens: {'openai/gpt-6': 120_000}}, model, 200_000), 120_000);
  assert.equal(compactsAt({enabled: true, thresholdPercent: 10}, model, 200_000), 40_960, 'at least the lower bound');
  assert.equal(compactsAt({enabled: true, thresholdPercent: 99}, model, 200_000), 190_000, 'at most 95%');
});

test('numbers read as K, M and G, one decimal below 10', () => {
  assert.deepEqual([compactNumber(950), compactNumber(1_500), compactNumber(64_000), compactNumber(1_200_000)], ['950', '1.5K', '64K', '1.2M']);
});

test("plan windows from either reply, in order, and a CLI's limits; the dot under 30% and 10% left", () => {
  assert.deepEqual(subscriptionWindows({rateLimits: {primary: {usedPercent: 80, windowDurationMins: 300}, secondary: {usedPercent: 40, windowDurationMins: 10_080}}}), [{label: 'five-hours', left: 20}, {label: 'weekly', left: 60}]);
  assert.deepEqual(subscriptionWindows({windows: [{id: 'seven_day', usedPercent: 95}]}), [{label: 'weekly', left: 5}]);
  assert.deepEqual(cliWindows({limits: [{kind: 'weekly', usedPercent: 10}, {kind: 'tokens', label: 'Tokens', usedPercent: 50}]}), [{label: 'weekly', left: 90}, {label: 'Tokens', left: 50}]);
  assert.deepEqual([dotOf({label: 'weekly', left: 5}), dotOf({label: 'weekly', left: 20}), dotOf({label: 'weekly', left: 60})], ['red', 'amber', undefined]);
});
