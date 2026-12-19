import assert from 'node:assert/strict';
import {test} from 'node:test';

const {quickCompletion, quickCompletionWithModel, QUICK_TOKENS} = await import('../src/code/quick-completion.ts');
const input = {accountId: 0, sessionId: 'c1', prompt: 'Write the commit message as JSON {subject, body}.'};
function deps(overrides = {}) {
  const calls = [];
  return {calls, system: 'SYSTEM', model: () => ({provider: 'claude-code', modelId: 'claude-sonnet-5'}),
    quickModel: async selection => (selection.provider === 'claude-code' ? {provider: 'claude-code', modelId: 'claude-haiku'} : undefined),
    resolve: async (_a, modelId, provider) => ({model: {id: modelId, provider}, apiKey: 'k'}),
    complete: async (_a, model, system, prompt, options) => (calls.push({model, system, prompt, options}), {stopReason: 'stop', content: [{type: 'text', text: '{"subject":"Fix"'}, {type: 'thinking'}, {type: 'text', text: ',"body":""}'}]}),
    ...overrides};
}

test('a CLI chat writes with its CLI\'s quick model, Aux\'s prompt, 2,000 tokens and no tools; the text parts are joined by a newline', async () => {
  const d = deps();
  assert.equal(await quickCompletion(d, input), '{"subject":"Fix"\n,"body":""}');
  const [{options: {signal, ...options}, ...call}] = d.calls;
  assert.ok(signal instanceof AbortSignal);
  assert.deepEqual({...call, options}, {model: {id: 'claude-haiku', provider: 'claude-code'}, system: 'SYSTEM', prompt: input.prompt, options: {maxTokens: QUICK_TOKENS, noTools: true, apiKey: 'k'}});
  assert.equal(QUICK_TOKENS, 2000);
});

test('another provider keeps the chat\'s model; an unresolved quick model falls back to it', async () => {
  const other = deps({model: () => ({provider: 'vercel-ai-gateway', modelId: 'openai/gpt-6-luna'})});
  await quickCompletion(other, input);
  assert.equal(other.calls[0].model.id, 'openai/gpt-6-luna');
  const fallback = deps({resolve: async (_a, modelId, provider) => (modelId === 'claude-haiku' ? undefined : {model: {id: modelId, provider}})});
  await quickCompletion(fallback, input);
  assert.equal(fallback.calls[0].model.id, 'claude-sonnet-5');
});

test('the selected writer uses that exact route and fails without sending the diff elsewhere', async () => {
  const writer = () => ({provider: 'local', modelId: 'writer'});
  const configured = deps({writer});
  await quickCompletion(configured, input);
  assert.deepEqual(configured.calls[0].model, {provider: 'local', id: 'writer'});
  const attempts = [];
  const unavailable = deps({writer, resolve: async (_account, modelId) => { attempts.push(modelId); }});
  await assert.rejects(quickCompletion(unavailable, input), /writing model isn’t available/);
  assert.deepEqual(attempts, ['writer']);
  assert.deepEqual(unavailable.calls, []);
});

test('a writer check sends only its canned prompt through the chosen provider and reports the resolved route', async () => {
  const writer = () => ({provider: 'local', modelId: 'writer'});
  const given = {...input, prompt: 'Check that the writing model responds.', verifyWriter: true};
  const configured = deps({writer, resolve: async () => ({model: {id: 'writer-2', provider: 'local', name: 'Writing Model'}})});
  assert.deepEqual((await quickCompletionWithModel(configured, given)).model, {provider: 'local', modelId: 'writer-2', name: 'Writing Model'});
  assert.equal(configured.calls[0].prompt, given.prompt);
  assert.equal(configured.calls[0].options.maxTokens, 20);
  assert.equal(configured.calls[0].options.reasoning, undefined);
  await assert.rejects(quickCompletionWithModel(deps(), given), /Choose a Git writing model first/);

  // A reasoning model (like Meta Muse Spark 1.3 Contributor) gets minimal thinking effort and ONE_SHOT_CALL headroom (512)
  // so it does not spend all 20 output tokens reasoning and return empty text.
  const muse = deps({
    writer: () => ({provider: 'meta', modelId: 'muse-spark-1.3-contributor'}),
    resolve: async () => ({model: {id: 'muse-spark-1.3-contributor', provider: 'meta', name: 'Muse Spark 1.3 Contributor', api: 'openai-responses', reasoning: true, availableThinkingLevels: ['minimal', 'low', 'medium', 'high', 'xhigh']}, apiKey: 'test'}),
  });
  await quickCompletionWithModel(muse, given);
  assert.equal(muse.calls[0].options.maxTokens, 512);
  assert.equal(muse.calls[0].options.reasoning, 'minimal');

  // An explicit writer thinkingLevel overrides the default minimal effort, clamped to the model's supported levels.
  const museHigh = deps({
    writer: () => ({provider: 'meta', modelId: 'muse-spark-1.3-contributor', thinkingLevel: 'high'}),
    resolve: async () => ({model: {id: 'muse-spark-1.3-contributor', provider: 'meta', name: 'Muse Spark 1.3 Contributor', api: 'openai-responses', reasoning: true, availableThinkingLevels: ['minimal', 'low', 'medium', 'high', 'xhigh']}, apiKey: 'test'}),
  });
  await quickCompletionWithModel(museHigh, given);
  assert.equal(museHigh.calls[0].options.reasoning, 'high');
  assert.equal(museHigh.calls[0].options.maxTokens, QUICK_TOKENS);

  const museOff = deps({
    writer: () => ({provider: 'meta', modelId: 'muse-spark-1.3-contributor', thinkingLevel: 'off'}),
    resolve: async () => ({model: {id: 'muse-spark-1.3-contributor', provider: 'meta', name: 'Muse Spark 1.3 Contributor', api: 'openai-responses', reasoning: true, availableThinkingLevels: ['off', 'low', 'medium', 'high']}, apiKey: 'test'}),
  });
  await quickCompletionWithModel(museOff, given);
  assert.equal(museOff.calls[0].options.reasoning, undefined);
  assert.equal(museOff.calls[0].options.maxTokens, 20);
});

test('completion errors cover no model, a model that is not available, and an error answer', async () => {
  await assert.rejects(quickCompletion(deps({model: () => null}), input), {message: 'This chat has no model to write with.'});
  await assert.rejects(quickCompletion(deps({resolve: async () => undefined}), input), {message: 'The chat’s model isn’t available: claude-sonnet-5'});
  await assert.rejects(quickCompletion(deps({complete: async () => ({stopReason: 'error', errorMessage: 'rate limited', content: []})}), input), {message: 'rate limited'});
  await assert.rejects(quickCompletion(deps({complete: async () => ({stopReason: 'error', content: []})}), input), {message: 'The model couldn’t write it.'});
});
