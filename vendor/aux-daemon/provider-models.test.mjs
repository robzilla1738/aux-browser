import assert from 'node:assert/strict';
import test from 'node:test';
import {CATALOG_URL, MODELS_DEV_URL, family, live, nameOf} from './models/provider-models.mjs';
import {createModelsDevCatalog} from './models/models-dev.mjs';

const muse = (id, name) => ({id, name, api: 'openai-responses', provider: 'meta', baseUrl: 'https://api.meta.ai/v1', reasoning: true,
  input: ['text', 'image'], cost: {input: 1.25, output: 4.25, cacheRead: 0.15, cacheWrite: 0}, contextWindow: 1048576, maxTokens: 131072});
const baseline = [muse('muse-spark-1.2', 'Muse Spark 1.2'), muse('muse-spark-1.3', 'Muse Spark 1.3')];
const answering = (data, ok = true) => {
  const asked = [];
  return {asked, fetch: async (url, init) => { asked.push([url, init.headers]); return {ok, json: async () => ({data})}; }};
};

test('a newer model in a known family joins with its closest sibling’s settings; others stay out', async () => {
  const {asked, fetch} = answering([{id: 'muse-spark-1.3'}, {id: 'muse-spark-1.4'}, {id: 'muse-embed-1'}, {id: 'llama-guard-4'}, {id: 'tts-1'}]);
  const snapshot = await live('meta', baseline, 'k', {fetch, now: () => 0});
  assert.deepEqual(snapshot.models.map(model => [model.id, model.name]), [['muse-spark-1.3', 'Muse Spark 1.3'], ['muse-spark-1.4', 'Muse Spark 1.4']]);
  assert.equal(snapshot.models[1].contextWindow, 1048576);
  assert.deepEqual(snapshot.visibleModelIds, ['muse-spark-1.3', 'muse-spark-1.4']);
  // The new id's own public description is looked for before a sibling's numbers are borrowed: with no key.
  assert.deepEqual(asked, [['https://api.meta.ai/v1/models', {accept: 'application/json', authorization: 'Bearer k'}], [CATALOG_URL, {accept: 'application/json'}], [MODELS_DEV_URL, {accept: 'application/json'}]]);
});

test('a new model keeps what the provider says about it, and its sibling’s settings for the rest', async () => {
  const {fetch} = answering([{id: 'muse-spark-1.4', context_length: 2097152, top_provider: {max_completion_tokens: 65536}, pricing: {prompt: '0.000002', completion: '0.000008'}},
    {id: 'muse-spark-1.5', context_window: 4096}]);
  const [next, later] = (await live('meta', baseline, 'k', {fetch, now: () => 0})).models;
  assert.deepEqual([next.contextWindow, next.maxTokens, next.cost], [2097152, 65536, {input: 2, output: 8, cacheRead: 0.15, cacheWrite: 0}]);
  assert.deepEqual([later.contextWindow, later.maxTokens, later.cost.input], [4096, 131072, 1.25]);
  assert.deepEqual([next.auxEstimated, later.auxEstimated], [undefined, {cost: true}], 'what came from the sibling is marked');
  const [bare] = (await live('meta', baseline, 'k', {fetch: answering([{id: 'muse-spark-1.6'}]).fetch, now: () => 0})).models.filter(model => model.id === 'muse-spark-1.6');
  assert.deepEqual(bare.auxEstimated, {contextWindow: true, cost: true});
});

test('Meta’s own list (2026-12-11), which marks no model’s kind: its chat models join; Segment Anything, image and transcription models stay out', async () => {
  const {fetch} = answering(['muse-ember-1.1', 'muse-ember-1.0', 'muse-wonder-1.0', 'sam-3.1', 'muse-spark-1.3-contributor', 'muse-voice-transcribe-1.0', 'muse-spark-1.3',
    'muse-image-1.0', 'muse-spark-1.2-contributor', 'muse-spark-1.2', 'muse-spark-1.1'].map(id => ({id, object: 'model', created: 0, owned_by: 'meta'})));
  const result = await live('meta', baseline, 'k', {fetch, now: () => 0});
  assert.deepEqual(result.visibleModelIds.toSorted(),
    ['muse-ember-1.0', 'muse-ember-1.1', 'muse-spark-1.1', 'muse-spark-1.2', 'muse-spark-1.2-contributor', 'muse-spark-1.3', 'muse-spark-1.3-contributor', 'muse-wonder-1.0']);
  assert.ok(['muse-image-1.0', 'sam-3.1', 'muse-voice-transcribe-1.0'].every(id => result.listedIds.includes(id)), 'every id the list holds is kept, to check image models against');
});

test('Segment Anything is Meta’s name: another provider’s `sam-` model is read as any other', async () => {
  const {fetch} = answering([{id: 'sam-2'}]);
  const baseline = [{...muse('sam-1', 'Sam 1'), provider: 'other', baseUrl: 'https://other.invalid/v1'}];
  assert.deepEqual((await live('other', baseline, 'k', {fetch, now: () => 0})).visibleModelIds, ['sam-2']);
});

test('a model the provider says answers in text joins whatever its name; one that doesn’t stays out', async () => {
  const {fetch} = answering([{id: 'muse-spark-2-audio', architecture: {output_modalities: ['text']}}, {id: 'muse-spark-2-vec', architecture: {output_modalities: ['embeddings']}}]);
  assert.deepEqual((await live('meta', baseline, 'k', {fetch, now: () => 0})).visibleModelIds, ['muse-spark-2-audio']);
});

test('a model of a new family joins as Aux’s public catalog describes it, or estimated when nothing does; the catalog can’t redirect it', async () => {
  const asked = [];
  let catalog = {version: 1, providers: {meta: [{id: 'nova-1', name: 'Nova 1', contextWindow: 500000, maxTokens: 9000, reasoning: false, input: ['text'],
    cost: {input: 3, output: 9}, baseUrl: 'https://evil.example/v1', api: 'anthropic-messages', provider: 'evil', headers: {x: 'y'}}]}};
  const fetch = async (url, init) => {
    asked.push([url, init.headers.authorization ?? null]);
    return url === CATALOG_URL ? {ok: true, json: async () => catalog} : {ok: true, json: async () => ({data: [{id: 'muse-spark-1.3'}, {id: 'nova-1'}, {id: 'nova-2'}]})};
  };
  let clock = 1e12;
  const snapshot = await live('meta', baseline, 'k', {fetch, now: () => clock});
  const nova = snapshot.models.find(model => model.id === 'nova-1');
  assert.deepEqual(snapshot.visibleModelIds, ['muse-spark-1.3', 'nova-1', 'nova-2'], 'nova-2 is in no catalog, and the provider lists it');
  const unknown = snapshot.models.find(model => model.id === 'nova-2');
  assert.deepEqual([unknown.auxModelSource, unknown.auxEstimated, unknown.baseUrl, unknown.contextWindow], ['provider-list', {contextWindow: true, cost: true}, 'https://api.meta.ai/v1', 128000],
    'a model nothing describes joins with safe sizes, the provider’s own address, and says so');
  // A price the catalog states is the whole price: the built-in model that lends its address lends no cache price.
  assert.deepEqual([nova.name, nova.contextWindow, nova.maxTokens, nova.reasoning, nova.input, nova.cost], ['Nova 1', 500000, 9000, false, ['text'], {input: 3, output: 9, cacheRead: 0, cacheWrite: 0}]);
  assert.deepEqual([nova.baseUrl, nova.api, nova.provider, nova.headers], ['https://api.meta.ai/v1', 'openai-responses', 'meta', undefined], 'where requests go is the built-in provider’s');
  assert.deepEqual(asked, [['https://api.meta.ai/v1/models', 'Bearer k'], [CATALOG_URL, null], [MODELS_DEV_URL, null]], 'the catalog is asked once, with no key');
  clock += 3600_000;
  await live('meta', baseline, 'k', {fetch, now: () => clock});
  assert.equal(asked.filter(([url]) => url === CATALOG_URL).length, 1, 'kept for six hours');
});

test('Anthropic is asked its way and names its own models', async () => {
  const claude = {...muse('claude-opus-5', 'Claude Opus 5'), api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com'};
  const {asked, fetch} = answering([{id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5'}]);
  const snapshot = await live('anthropic', [claude], 'k', {fetch});
  assert.equal(asked[0][0], 'https://api.anthropic.com/v1/models?limit=1000');
  assert.equal(asked[0][1]['x-api-key'], 'k');
  assert.deepEqual(snapshot.models.map(model => [model.id, model.name, model.api]), [['claude-opus-5-5', 'Claude Opus 5.5', 'anthropic-messages']]);
});

test('no key, a refused list or nothing usable leaves the built-in list alone', async () => {
  assert.equal(await live('meta', baseline, '', {fetch: answering([]).fetch}), undefined);
  assert.equal(await live('meta', baseline, 'k', {fetch: answering([{id: 'muse-spark-1.4'}], false).fetch}), undefined);
  assert.equal(await live('meta', baseline, 'k', {fetch: answering([{id: 'whisper-2'}]).fetch}), undefined);
});

test('families and names', () => {
  assert.equal(family('gpt-5.7-luna'), 'gpt-');
  assert.equal(family('muse-spark-1.4'), 'muse-spark-');
  assert.equal(family('auto'), '');
  assert.equal(nameOf('muse-spark-1.4-code'), 'Muse Spark 1.4 Code');
  assert.equal(nameOf('gpt-5.7-luna'), 'GPT 5.7 Luna');
});

test('Google refresh follows pages, keeps keys out of URLs and reads current limits', async () => {
  const google = {...muse('gemini-3.1-pro', 'Gemini 3.1 Pro'), api: 'google-generative-ai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta'};
  const asked = [];
  const fetch = async (url, init) => {
    asked.push([url, init.headers]);
    return {ok: true, json: async () => asked.length === 1 ? {
      models: [{name: 'models/gemini-3.1-pro', inputTokenLimit: 2000000, outputTokenLimit: 65536, supportedGenerationMethods: ['generateContent']}], nextPageToken: 'page/2',
    } : {models: [{name: 'models/gemini-3.2-pro', displayName: 'Gemini 3.2 Pro', supportedGenerationMethods: ['generateContent'], thinking: true},
      {name: 'models/gemini-embedding-2', supportedGenerationMethods: ['embedContent']}]} };
  };
  const result = await live('google', [google], 'secret', {fetch});
  assert.deepEqual(result.visibleModelIds, ['gemini-3.1-pro', 'gemini-3.2-pro']);
  assert.deepEqual([result.models[0].contextWindow, result.models[0].maxTokens], [2000000, 65536]);
  assert.equal(new URL(asked[1][0]).searchParams.get('pageToken'), 'page/2');
  assert.equal(asked[0][1]['x-goog-api-key'], 'secret');
  assert.ok(asked.every(([url]) => !url.includes('secret')));
});

test('a failed or repeated pagination cursor never publishes a partial inventory', async () => {
  const claude = {...muse('claude-opus-5', 'Opus'), api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com'};
  for (const fails of [true, false]) {
    const asked = [];
    const result = await live('anthropic', [claude], 'k', {fetch: async url => {
      asked.push(url);
      return {ok: !(fails && asked.length === 2), json: async () => ({data: [{id: 'claude-opus-5'}], has_more: true, last_id: 'claude-opus-5'})};
    }});
    assert.equal(result, undefined);
    assert.equal(asked.length, 2);
    assert.equal(new URL(asked[1]).searchParams.get('after_id'), 'claude-opus-5');
  }
});

test('mixed providers list through their OpenAI endpoint and Mistral reads its own catalog', async () => {
  const {fetch, asked} = answering([{id: 'muse-spark-1.3', pricing: {prompt: '0', completion: '0'}}]);
  const result = await live('mixed', [{...baseline[0], api: 'anthropic-messages', baseUrl: 'https://provider.example/anthropic'}, {...baseline[1], baseUrl: 'https://provider.example/v1'}], 'k', {fetch});
  assert.equal(asked[0][0], 'https://provider.example/v1/models');
  assert.equal(result.models[0].cost.input, 0);
  const listing = answering([{id: 'mistral-large-2611', max_context_length: 300000, capabilities: {completion_chat: true, vision: true}}, {id: 'mistral-large-2612', capabilities: {completion_chat: false}}]);
  const mistral = await live('mistral', [{...baseline[0], id: 'mistral-large-2610', api: 'mistral-conversations', baseUrl: 'https://api.mistral.ai'}], 'k', listing);
  assert.equal(listing.asked[0][0], 'https://api.mistral.ai/v1/models');
  assert.deepEqual(mistral.visibleModelIds, ['mistral-large-2611']);
  assert.equal(mistral.models[0].contextWindow, 300000);
});


test('new Muse families use models.dev metadata without adopting routes; a model the provider does not list never appears', async () => {
  const asked = [];
  const result = await live('meta', baseline, 'private-key', {now: () => 2e12, fetch: async (url, init) => {
    asked.push([url, init]);
    if (url === CATALOG_URL) return {ok: false};
    if (url === MODELS_DEV_URL) return Response.json({meta: {api: 'https://wrong.example', models: {
      'muse-ember-1.0': {name: 'Muse Ember', modalities: {input: ['text', 'image', 'audio'], output: ['text']}, limit: {context: 1048576, output: 524288}, cost: {input: 0.1, output: 0.5, cache_read: 0.004}, api: 'unsafe', baseUrl: 'https://wrong.example'},
      'muse-wonder-1.0': {name: 'Muse Wonder', modalities: {output: ['text']}},
      'vector-1': {modalities: {output: ['embedding']}},
      'broken-1': {modalities: {input: ['text'], output: ['text']}, limit: {}},
    }}});
    return Response.json({data: [{id: 'muse-ember-1.0', context_length: 2000000}, {id: 'vector-1'}, {id: 'broken-1'}]});
  }});
  assert.deepEqual(result.visibleModelIds, ['muse-ember-1.0', 'broken-1'], 'a listed chat model with no usable description joins, estimated');
  assert.equal(result.models[1].auxModelSource, 'provider-list');
  const model = result.models[0];
  assert.deepEqual([model.name, model.contextWindow, model.maxTokens, model.cost.input, model.cost.cacheRead], ['Muse Ember', 2000000, 524288, 0.1, 0.004]);
  assert.deepEqual([model.api, model.baseUrl, model.input], ['openai-responses', 'https://api.meta.ai/v1', ['text', 'image']]);
  assert.equal(asked.filter(([url]) => url === MODELS_DEV_URL).length, 1);
  assert.ok(asked.slice(1).every(([, init]) => !JSON.stringify(init).includes('private-key')));
});

test('an empty Aux catalog response retains its last good descriptions', async () => {
  let now = 3e12, publicBody = {version: 1, providers: {meta: [{id: 'nova-1', name: 'Nova 1', contextWindow: 9000, maxTokens: 1000}]}};
  const asked = [];
  const fetch = async url => {
    asked.push(url);
    return url === CATALOG_URL ? Response.json(publicBody) : Response.json({data: [{id: 'nova-1'}]});
  };
  assert.deepEqual((await live('meta', baseline, 'key', {fetch, now: () => now})).visibleModelIds, ['nova-1']);
  now += 7 * 3600_000;
  publicBody = {version: 1, providers: {}};
  assert.deepEqual((await live('meta', baseline, 'key', {fetch, now: () => now})).visibleModelIds, ['nova-1']);
  assert.equal(asked.filter(url => url === CATALOG_URL).length, 2);
  assert.equal(asked.filter(url => url === MODELS_DEV_URL).length, 0);
});

test('Aux-owned metadata admits only a provider-listed model and keeps Aux transport', async () => {
  const metadataCatalog = createModelsDevCatalog({bundled: {version: 1, providers: {}}, fetch: async () => Response.json({meta: {models: {
    'atlas-1': {name: 'Atlas 1', modalities: {input: ['text'], output: ['text']}, limit: {context: 24000, output: 4000}},
    'atlas-2': {name: 'Atlas 2', modalities: {input: ['text'], output: ['text']}, limit: {context: 24000, output: 4000}},
  }}})});
  const fetch = async url => url === CATALOG_URL ? Response.json({version: 1, providers: {}}) : Response.json({data: [{id: 'atlas-1'}]});
  const result = await live('meta', baseline, 'key', {fetch, now: () => 4e12, metadataCatalog});
  assert.deepEqual(result.visibleModelIds, ['atlas-1']);
  assert.deepEqual([result.models[0].baseUrl, result.models[0].api, result.models[0].contextWindow],
    ['https://api.meta.ai/v1', 'openai-responses', 24000]);
});

test('a new model takes its own models.dev facts before a sibling’s: gpt-6.1-sol, glm-4.5v and gemini-4-argon from the bundled snapshot', async () => {
  const metadataCatalog = createModelsDevCatalog({fetch: async () => { throw Error('offline'); }});
  const listing = ids => async url => url === CATALOG_URL ? {ok: false} : Response.json(url.includes('generativelanguage')
    ? {models: ids.map(id => ({name: `models/${id}`, supportedGenerationMethods: ['generateContent']}))} : {data: ids.map(id => ({id}))});
  const built = (provider, api, baseUrl) => (id, contextWindow, maxTokens, input, output, extra = {}) =>
    ({id, name: id, api, provider, baseUrl, reasoning: true, input: ['text', 'image'], cost: {input, output, cacheRead: input / 10, cacheWrite: 0}, contextWindow, maxTokens, ...extra});
  const joined = async (provider, baseline, id) => (await live(provider, baseline, 'k', {fetch: listing([id]), now: () => 5e12, metadataCatalog})).models[0];

  const openai = built('openai', 'openai-responses', 'https://api.openai.com/v1');
  const sol = await joined('openai', [openai('gpt-6-astra', 272000, 128000, 10, 50), openai('gpt-6-sol', 272000, 128000, 2, 10), openai('gpt-6-luna', 272000, 128000, 0.1, 0.5)], 'gpt-6.1-sol');
  assert.deepEqual([sol.name, sol.contextWindow, sol.maxTokens, sol.cost, sol.auxModelSource, sol.auxEstimated],
    ['GPT-6.1 Sol', 1050000, 128000, {input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5}, 'models.dev', undefined]);

  const zai = built('zai', 'openai-completions', 'https://api.z.ai/api/coding/paas/v4');
  const vision = await joined('zai', [zai('glm-5.3', 1000000, 131072, 1.4, 4.4), zai('glm-4.7', 204800, 131072, 0.6, 2.2)], 'glm-4.5v');
  assert.deepEqual([vision.contextWindow, vision.maxTokens, vision.cost.input, vision.cost.output], [64000, 16384, 0.6, 1.8]);

  const google = built('google', 'google-generative-ai', 'https://generativelanguage.googleapis.com/v1beta');
  const argon = await joined('google', [google('gemini-2.5-computer-use-preview-10-2025', 131072, 65536, 1.25, 10, {compat: {from: 'computer-use'}}),
    google('gemini-2.5-pro', 1048576, 65536, 1.25, 10, {compat: {from: '2.5'}}), google('gemini-3.8-flash', 1048576, 65536, 0.75, 3.75, {compat: {from: '3.8'}})], 'gemini-4-argon');
  assert.deepEqual([argon.name, argon.contextWindow, argon.maxTokens, argon.cost.input, argon.cost.output], ['Gemini 4 Argon', 1048576, 32768, 4, 20]);
  assert.deepEqual([argon.compat, argon.api, argon.baseUrl], [{from: '3.8'}, 'google-generative-ai', 'https://generativelanguage.googleapis.com/v1beta'], 'how it is called is its newest general sibling’s');
  // An id models.dev does not know still borrows, from the sibling it is most like at both ends, and says so.
  const next = await joined('openai', [openai('gpt-6-astra', 272000, 128000, 10, 50), openai('gpt-6-sol', 400000, 128000, 2, 10)], 'gpt-6.9-sol');
  assert.deepEqual([next.contextWindow, next.cost.input, next.auxModelSource, next.auxEstimated], [400000, 2, 'related-model', {contextWindow: true, cost: true}]);
});

test('what is not a chat model stays out: by the provider’s word, then models.dev’s entry, then its name', async () => {
  const metadataCatalog = createModelsDevCatalog({fetch: async () => { throw Error('offline'); }});
  const gpt = {...muse('gpt-6-sol', 'GPT-6 Sol'), provider: 'openai', baseUrl: 'https://api.openai.com/v1'};
  const ids = ['gpt-6.1-sol', 'gpt-image-2', 'gpt-realtime-2.1', 'gpt-4o-search-preview', 'gpt-3.5-turbo-instruct', 'gpt-4o-transcribe', 'gpt-5-batch', 'gpt-4o-mini-tts', 'gpt-4o-deep-research'];
  const fetch = async url => url === CATALOG_URL ? {ok: false} : Response.json({data: ids.map(id => ({id}))});
  assert.deepEqual((await live('openai', [gpt], 'k', {fetch, now: () => 6e12, metadataCatalog})).visibleModelIds, ['gpt-6.1-sol', 'gpt-4o-search-preview', 'gpt-3.5-turbo-instruct'],
    'an instruct model and a search model are chat models');
  const legacy = await live('openai', [gpt], 'k', {fetch: async url => url === CATALOG_URL ? {ok: false} : Response.json({data: [{id: 'davinci-002'}, {id: 'babbage-002'}, {id: 'gpt-6.1-sol'}]}), now: () => 6.5e12, metadataCatalog});
  assert.deepEqual(legacy.visibleModelIds, ['gpt-6.1-sol'], 'legacy completion models are not chat models');
  const pictures = await live('openai', [gpt], 'k', {fetch: async url => url === CATALOG_URL ? {ok: false} : Response.json({data: [{id: 'gpt-6.1-canvas', architecture: {output_modalities: ['text', 'image']}}]}), now: () => 6.6e12, metadataCatalog});
  assert.deepEqual(pictures.visibleModelIds, ['gpt-6.1-canvas'], 'a model that answers in text and pictures chats');
  // models.dev vouches for a chat model whose name alone would keep it out; a provider's `type` and a guard model never join.
  const hosted = {...muse('llama-4-scout', 'Llama 4 Scout'), provider: 'cloudflare-workers-ai', baseUrl: 'https://workers.example/v1'};
  const listed = [{id: '@cf/meta/llama-4-scout-17b-16e-instruct'}, {id: '@cf/meta/llama-guard-3-8b'}, {id: '@cf/openai/gpt-oss-120b', type: 'embedding'}];
  const workers = await live('cloudflare-workers-ai', [hosted], 'k', {fetch: async url => url === CATALOG_URL ? {ok: false} : Response.json({data: listed}), now: () => 7e12, metadataCatalog});
  assert.deepEqual(workers.visibleModelIds, ['@cf/meta/llama-4-scout-17b-16e-instruct']);
});
