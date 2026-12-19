import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, test} from 'node:test';
import {quickCompletionWithModel} from '../src/code/quick-completion.ts';
import {oneShot} from '../src/models/one-shot.ts';
import {createModelManagers, PLAIN_KEYS} from '../src/models/manager.ts';
import {classifyCredentialFailure, credentialPoolKey, getSharedCredentialPool, resetSharedCredentialPool, runWithMultiKeyRotation, streamWithCredentials} from '../src/models/rate-limits.ts';

afterEach(() => {
  resetSharedCredentialPool();
});

test('Cursor SDK uses BYOK on the CLI transport, while signed-in CLIs keep their own auth', async () => {
  const seen = [];
  const model = {api: 'aux-provider-cli', provider: 'cursor-sdk'};
  const stream = await streamWithCredentials(2, model, 'a,b', undefined, async key => {
    seen.push(key);
    return {result: async () => key === 'a' ? {stopReason: 'error', status: 401} : {stopReason: 'stop'}};
  });
  const res = await stream.result();
  assert.equal(res.stopReason, 'stop', 'immediate failover recovers on healthy key b');
  const complete = async key => {
    seen.push(key);
    return {stopReason: 'stop'};
  };
  const options = {...model, accountId: 2, rawApiKey: 'a,b'};
  await runWithMultiKeyRotation(options, complete);
  await runWithMultiKeyRotation({...options, provider: 'claude-code'}, complete);
  await streamWithCredentials(2, {...model, provider: 'claude-code'}, 'a,b', undefined, complete);
  assert.deepEqual(seen, ['a', 'b', 'b', 'a,b', 'a,b']);
});

test('zero retry delays visit each eligible key once without resetting the pool', async () => {
  const seen = [];
  const options = {accountId: 2, provider: 'demo', rawApiKey: 'a,b,c'};
  await runWithMultiKeyRotation(options, async key => {
    seen.push(key);
    return {stopReason: 'error', status: 429, retryAfterMs: 0};
  });
  assert.deepEqual(seen, ['a', 'b', 'c']);
  assert.deepEqual(getSharedCredentialPool().status('2:demo').map(entry => entry.failures), [1, 1, 1]);
});

test('permission errors and unrelated text cannot permanently retire a provider credential', () => {
  assert.equal(classifyCredentialFailure('Tool input contains forbidden characters'), undefined);
  assert.equal(classifyCredentialFailure('Request contains 401 tokens'), undefined);
  assert.equal(classifyCredentialFailure({status: 400, message: 'invalid api key format in tool schema'}), undefined);
  assert.equal(classifyCredentialFailure('HTTP 403 Forbidden').kind, 'denied');
  assert.equal(classifyCredentialFailure({status: 403, message: 'model access denied'}).kind, 'denied');
  assert.equal(classifyCredentialFailure({code: 'invalid_api_key'}).kind, 'revoked');
});

test('D1: oneShot sends one key per attempt and rotates on first-key 429, 401 revoked, and 503 server error without changing model', async () => {
  const seen = [];
  const model = {id: 'gpt-4o', provider: 'openai', api: 'openai-responses', contextWindow: 128_000, maxTokens: 4096, reasoning: false};
  const models = {
    accountId: 0,
    resolve: async () => ({model, apiKey: 'sk-first-key, sk-second-key'}),
    streamSimple: async (m, _ctx, opts) => {
      seen.push({modelId: m.id, provider: m.provider, apiKey: opts.apiKey});
      if (opts.apiKey === 'sk-first-key') {
        return {result: async () => ({stopReason: 'error', errorMessage: '429 rate limit exceeded', content: []})};
      }
      return {result: async () => ({stopReason: 'stop', content: [{type: 'text', text: 'ok'}]})};
    },
  };

  const reply = await oneShot(models, {provider: 'openai', modelId: 'gpt-4o'}, {system: 'sys', text: 'hi'});
  assert.equal(reply.text, 'ok');
  assert.deepEqual(seen, [
    {modelId: 'gpt-4o', provider: 'openai', apiKey: 'sk-first-key'},
    {modelId: 'gpt-4o', provider: 'openai', apiKey: 'sk-second-key'},
  ]);
  const status = getSharedCredentialPool().status(credentialPoolKey(0, 'openai'));
  assert.equal(status[0].state, 'cooldown');
  assert.equal(status[0].failures, 1);
  assert.equal(status[1].state, 'ready');
  assert.equal(status[1].active, true);

  // Subsequent call sticks to sk-second-key without hitting cooled-down sk-first-key
  seen.length = 0;
  await oneShot(models, {provider: 'openai', modelId: 'gpt-4o'}, {system: 'sys', text: 'second'});
  assert.deepEqual(seen, [{modelId: 'gpt-4o', provider: 'openai', apiKey: 'sk-second-key'}]);
});

test('D1: revoked key (401) is marked dead and server error (503) cools down while structured status overrides text', async () => {
  assert.deepEqual(classifyCredentialFailure({status: 401, message: 'something benign'}), {kind: 'revoked'});
  assert.deepEqual(classifyCredentialFailure({statusCode: 429, retryAfterMs: 5000, message: 'busy'}), {kind: 'rate_limit', retryAfterMs: 5000});
  assert.deepEqual(classifyCredentialFailure({failure: {class: 'quota'}, message: 'plain'}), {kind: 'quota'});
  assert.deepEqual(classifyCredentialFailure({status: 503, message: 'gateway'}), {kind: 'server'});

  const seen = [];
  const model = {id: 'claude-sonnet-5', provider: 'anthropic', api: 'anthropic-messages', contextWindow: 200_000, maxTokens: 4096, reasoning: false};
  const models = {
    accountId: 0,
    resolve: async () => ({model, apiKey: 'ak-revoked\nak-server\nak-healthy'}),
    streamSimple: async (_m, _ctx, opts) => {
      seen.push(opts.apiKey);
      if (opts.apiKey === 'ak-revoked') {
        return {result: async () => ({stopReason: 'error', status: 401, errorMessage: 'invalid api key', content: []})};
      }
      if (opts.apiKey === 'ak-server') {
        return {result: async () => ({stopReason: 'error', status: 503, errorMessage: 'overloaded', content: []})};
      }
      return {result: async () => ({stopReason: 'stop', content: [{type: 'text', text: 'survived'}]})};
    },
  };

  const reply = await oneShot(models, {provider: 'anthropic', modelId: 'claude-sonnet-5'}, {system: 'sys', text: 'hi'});
  assert.equal(reply.text, 'survived');
  assert.deepEqual(seen, ['ak-revoked', 'ak-server', 'ak-healthy']);
  const status = getSharedCredentialPool().status(credentialPoolKey(0, 'anthropic'));
  assert.equal(status[0].state, 'dead');
  assert.equal(status[1].state, 'cooldown');
  assert.equal(status[2].state, 'ready');
  assert.equal(status[2].active, true);
});

test('D1: abort never records a failure or rotates keys', async () => {
  const controller = new AbortController();
  const seen = [];
  const model = {id: 'gpt-4o', provider: 'openai', api: 'openai-responses', contextWindow: 128_000, maxTokens: 4096, reasoning: false};
  const models = {
    accountId: 0,
    resolve: async () => ({model, apiKey: 'sk-1, sk-2'}),
    streamSimple: async (_m, _ctx, opts) => {
      seen.push(opts.apiKey);
      controller.abort(new Error('cancelled'));
      return {result: async () => ({stopReason: 'aborted', content: []})};
    },
  };

  const reply = await oneShot(models, {provider: 'openai', modelId: 'gpt-4o'}, {system: 'sys', text: 'hi', signal: controller.signal});
  assert.equal(reply.stopReason, 'aborted');
  assert.deepEqual(seen, ['sk-1']);
  const status = getSharedCredentialPool().status(credentialPoolKey(0, 'openai'));
  assert.equal(status[0].state, 'ready');
  assert.equal(status[0].failures, 0);
});

test('D1: two accounts are isolated in the shared credential pool', async () => {
  const model = {id: 'gpt-4o', provider: 'openai', api: 'openai-responses', contextWindow: 128_000, maxTokens: 4096, reasoning: false};
  const makeModels = (accountId, failFirst) => {
    const seen = [];
    return {
      seen,
      models: {
        accountId,
        resolve: async () => ({model, apiKey: 'sk-a, sk-b'}),
        streamSimple: async (_m, _ctx, opts) => {
          seen.push(opts.apiKey);
          if (failFirst && opts.apiKey === 'sk-a') {
            return {result: async () => ({stopReason: 'error', status: 429, errorMessage: 'rate limit', content: []})};
          }
          return {result: async () => ({stopReason: 'stop', content: [{type: 'text', text: `acc-${accountId}`}]})};
        },
      },
    };
  };

  const acc0 = makeModels(0, true);
  const acc1 = makeModels(1, false);
  await oneShot(acc0.models, {provider: 'openai', modelId: 'gpt-4o'}, {system: 's', text: 't'});
  await oneShot(acc1.models, {provider: 'openai', modelId: 'gpt-4o'}, {system: 's', text: 't'});

  assert.deepEqual(acc0.seen, ['sk-a', 'sk-b']);
  assert.deepEqual(acc1.seen, ['sk-a']);
  assert.equal(getSharedCredentialPool().status(credentialPoolKey(0, 'openai'))[0].state, 'cooldown');
  assert.equal(getSharedCredentialPool().status(credentialPoolKey(1, 'openai'))[0].state, 'ready');
});

test('D1: quickCompletionWithModel rotates multi-key credentials on explicit writer without changing model or touching keyless/single-key/CLI', async () => {
  const seen = [];
  const res = await quickCompletionWithModel({
    system: 'SYSTEM',
    model: () => ({provider: 'openai', modelId: 'gpt-4o'}),
    writer: () => ({provider: 'openai', modelId: 'writer-exact', thinkingLevel: 'low'}),
    quickModel: async () => ({provider: 'openai', modelId: 'should-not-use'}),
    resolve: async (_a, modelId, provider) => ({model: {id: modelId, provider, api: 'openai-responses'}, apiKey: 'wk-1, wk-2'}),
    complete: async (_a, model, _sys, _prompt, options) => {
      seen.push({id: model.id, apiKey: options.apiKey});
      if (options.apiKey === 'wk-1') {
        return {stopReason: 'error', errorMessage: '429 rate limit', content: []};
      }
      return {stopReason: 'stop', content: [{type: 'text', text: '{"subject":"ok","body":""}'}]};
    },
  }, {accountId: 7, sessionId: 's1', prompt: 'write'});

  assert.equal(res.text, '{"subject":"ok","body":""}');
  assert.deepEqual(seen, [
    {id: 'writer-exact', apiKey: 'wk-1'},
    {id: 'writer-exact', apiKey: 'wk-2'},
  ]);

  // Keyless local provider omits apiKey
  const keylessSeen = [];
  await quickCompletionWithModel({
    system: 'SYSTEM',
    model: () => ({provider: 'ollama', modelId: 'llama3'}),
    quickModel: async () => undefined,
    resolve: async (_a, modelId, provider) => ({model: {id: modelId, provider, api: 'openai-completions'}}),
    complete: async (_a, _m, _s, _p, options) => {
      keylessSeen.push(options.apiKey);
      return {stopReason: 'stop', content: [{type: 'text', text: 'local'}]};
    },
  }, {accountId: 7, sessionId: 's2', prompt: 'write'});
  assert.deepEqual(keylessSeen, [undefined]);

  // Single key passes through once without pool registration
  const singleSeen = [];
  await quickCompletionWithModel({
    system: 'SYSTEM',
    model: () => ({provider: 'single-p', modelId: 'm1'}),
    quickModel: async () => undefined,
    resolve: async (_a, modelId, provider) => ({model: {id: modelId, provider, api: 'openai-responses'}, apiKey: 'only-key'}),
    complete: async (_a, _m, _s, _p, options) => {
      singleSeen.push(options.apiKey);
      return {stopReason: 'stop', content: [{type: 'text', text: 'single'}]};
    },
  }, {accountId: 7, sessionId: 's3', prompt: 'write'});
  assert.deepEqual(singleSeen, ['only-key']);
  assert.deepEqual(getSharedCredentialPool().status(credentialPoolKey(7, 'single-p')), []);
});

test('D1: ModelsManager.streamSimple acquires a single key from a multi-key string, fails over immediately on 429, and keeps healthy sticky affinity without touching CLI', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aux-d1-'));
  try {
    const seen = [];
    const managers = await createModelManagers({
      modelsJsonPath: id => path.join(dir, `models-${id}.json`),
      credentialsJsonPath: id => path.join(dir, `creds-${id}.json`),
      settings: () => ({get: () => undefined, set: () => undefined, setAsync: async () => undefined}),
      providerCli: async () => ({
        owns: id => id === 'claude-code',
        decorateModels: list => list,
        decorateInventory: v => v,
        resolveModel: async () => undefined,
        wrapRuntime: () => ({
          stream: () => { throw new Error('unexpected'); },
          streamSimple: (model, _ctx, opts) => {
            seen.push({provider: model.provider, api: model.api, apiKey: opts?.apiKey});
            return {
              result: async () => opts?.apiKey === 'k-first'
                ? {stopReason: 'error', errorMessage: '429 rate limit', content: []}
                : {stopReason: 'stop', content: [{type: 'text', text: 'ok'}]},
            };
          },
        }),
      }),
      credentialsChanged: () => {},
      inventoryChanged: () => {},
      runCommand: async () => ({exitCode: 1, stdout: ''}),
      keychain: PLAIN_KEYS,
    });

    const mgr = managers(3);
    const model = {id: 'gpt-4o', name: 'GPT-4o', provider: 'openai', api: 'openai-responses', baseUrl: 'https://example.test', reasoning: false, input: ['text'], cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}, contextWindow: 128_000, maxTokens: 4096};
    const stream1 = await mgr.streamSimple(model, {messages: []}, {apiKey: 'k-first, k-second'});
    const res1 = await stream1.result();
    assert.equal(res1.stopReason, 'stop', 'immediately fails over from rate-limited k-first to healthy k-second');
    const stream2 = await mgr.streamSimple(model, {messages: []}, {apiKey: 'k-first, k-second'});
    const res2 = await stream2.result();
    assert.equal(res2.stopReason, 'stop');
    assert.deepEqual(seen, [
      {provider: 'openai', api: 'openai-responses', apiKey: 'k-first'},
      {provider: 'openai', api: 'openai-responses', apiKey: 'k-second'},
      {provider: 'openai', api: 'openai-responses', apiKey: 'k-second'},
    ]);
    const status = getSharedCredentialPool().status(credentialPoolKey(3, 'openai'));
    assert.equal(status[0].failures, 1);
    assert.equal(status[1].active, true);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
