import assert from 'node:assert/strict';
import {test} from 'node:test';
import {catalogModels, createCatalogReader} from '../src/models/catalog-fetch.ts';

const base = 'https://ai-gateway.vercel.sh/v1', provider = 'vercel-ai-gateway';
const entry = {id: 'meta/muse-spark-1.3-contributor', name: 'Muse Spark', type: 'language', context_window: 1048576,
  max_tokens: 32768, modalities: {input: ['text', 'image', 'pdf'], output: ['text']}, tags: ['reasoning'],
  pricing: {input: '0.0000001', output: '0.0000002', input_cache_read: '0.000000002'}};

test('provider catalogs describe chat models; endpoints, headers and non-chat models cannot enter the result', () => {
  const models = catalogModels({data: [{...entry, baseUrl: 'https://hostile.invalid', headers: {authorization: 'hostile'}},
    {...entry, id: 'image/model', type: 'image'}, {...entry, id: 'embed/model', type: 'embedding'},
    {id: 'no-text', architecture: {output_modalities: ['image']}}, {id: ''}]}, provider, base, []);
  assert.equal(models.length, 1);
  assert.deepEqual(models[0], {id: entry.id, name: entry.name, provider, api: 'openai-completions', baseUrl: base,
    reasoning: true, input: ['text', 'image'], contextWindow: 1048576, maxTokens: 32768,
    cost: {input: 0.0000001 * 1e6, output: 0.0000002 * 1e6, cacheRead: 0.002, cacheWrite: 0}});
  const [capable, textOnly, unknown] = catalogModels({data: [
    {id: 'with-tools', supported_parameters: ['tools']}, {id: 'text', supported_parameters: []}, {id: 'unknown'},
  ]}, 'openrouter', base, []);
  assert.deepEqual([capable.supportsTools, textOnly.supportsTools, unknown.supportsTools], [true, false, undefined]);
  assert.deepEqual([unknown.contextWindow, unknown.maxTokens], [128_000, 32_768], 'a model listing no output size writes a quarter of its window, at least 32,768');
  const [router] = catalogModels({data: [{id: 'new/chat', architecture: {input_modalities: ['text'], output_modalities: ['text']},
    supported_parameters: ['reasoning'], context_length: 200000, top_provider: {max_completion_tokens: 10000}, pricing: {prompt: '0', completion: '0.000001'}}]}, 'openrouter', 'https://openrouter.ai/api/v1', []);
  assert.deepEqual([router.contextWindow, router.maxTokens, router.reasoning, router.cost.input, router.cost.output], [200000, 10000, true, 0, 1]);
});

test('catalog requests share a refresh, cache it, isolate a changed key, and back off after failure', async () => {
  const realFetch = globalThis.fetch, read = createCatalogReader(), requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({url, options});
    if (options.headers.authorization === 'Bearer second-key') return new Response('unavailable', {status: 503});
    return Response.json({data: [entry]});
  };
  try {
    const [one, two] = await Promise.all([read(provider, base, [], 'first-key'), read(provider, base, [], 'first-key')]);
    assert.equal(one, two);
    assert.equal((await read(provider, base, [], 'first-key'))[0].id, entry.id);
    assert.equal(requests.length, 1);
    assert.deepEqual([requests[0].url, requests[0].options.redirect, requests[0].options.headers.authorization], [`${base}/models`, 'error', 'Bearer first-key']);
    assert.equal(await read(provider, base, [], 'second-key'), undefined, 'a new credential does not borrow another key’s catalog');
    assert.equal(await read(provider, base, [], 'second-key'), undefined);
    assert.equal(requests.length, 2, 'a failure is not retried on every search keystroke');
    await read(provider, base, [], 'first-key', {refresh: true});
    assert.equal(requests.length, 3, 'an explicit Refresh bypasses the successful cache');
  } finally { globalThis.fetch = realFetch; }
});

test('an oversized or malformed provider response is refused', async () => {
  const realFetch = globalThis.fetch;
  try {
    for (const body of [JSON.stringify({data: [entry], padding: 'x'.repeat(8 * 1024 * 1024)}), '{broken', '{"data": []}']) {
      globalThis.fetch = async () => new Response(body);
      assert.equal(await createCatalogReader()(provider, base, [], 'key'), undefined);
    }
  } finally { globalThis.fetch = realFetch; }
});
