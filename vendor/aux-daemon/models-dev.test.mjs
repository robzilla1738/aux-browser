import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createModelsDevCatalog, descriptions, MODELS_DEV_URL} from './models/models-dev.mjs';

const raw = id => ({meta: {models: {[id]: {name: 'Test model', modalities: {input: ['text', 'image'], output: ['text']},
  limit: {context: 100000, output: 8000}, cost: {input: 1, output: 2}}}}});

test('the public catalog starts offline, refreshes conditionally and retains its durable last good value', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aux-model-catalog-'));
  try {
    const file = join(dir, 'cache.json'), bundled = join(dir, 'snapshot.json');
    await writeFile(bundled, JSON.stringify({version: 1, providers: descriptions(raw('offline-1'))}));
    let clock = 1000, response = () => Response.json(raw('online-1'), {headers: {etag: 'v1'}}), changes = 0;
    const asked = [], fetch = async (url, options) => { asked.push([url, options.headers]); return response(); };
    const first = createModelsDevCatalog({file, bundled, fetch, now: () => clock, onChange: () => changes++});
    assert.ok((await first.get()).meta['offline-1'], 'bundled models are available before network completes');
    await first.refresh();
    assert.ok((await first.get()).meta['online-1']);
    assert.equal(changes, 1);
    assert.equal(asked[0][0], MODELS_DEV_URL);
    assert.equal((JSON.parse(await readFile(file, 'utf8'))).version, 1);

    clock += 6 * 60_000;
    response = () => new Response(null, {status: 304});
    assert.equal(await first.refresh(), false);
    assert.equal(asked.at(-1)[1]['if-none-match'], 'v1');
    assert.equal(changes, 1, '304 does not publish an unchanged catalog');

    clock += 6 * 60_000;
    response = () => Response.json({meta: {models: {}}});
    assert.equal(await first.refresh(), false, 'an empty response is not an update');
    const second = createModelsDevCatalog({file, bundled, fetch: async () => { throw Error('offline'); }, now: () => clock});
    assert.ok((await second.get()).meta['online-1'], 'a restart reads the durable last good value');
  } finally { await rm(dir, {recursive: true, force: true}); }
});

test('metadata discards executable routes and unsafe object keys, and keeps a non-chat model only as that', () => {
  const result = descriptions({meta: {models: {
    'chat-1': {...raw('chat-1').meta.models['chat-1'], api: 'unsafe', baseUrl: 'https://wrong.example', headers: {secret: 'x'}},
    'embed-1': {modalities: {input: ['text'], output: ['embedding']}, limit: {context: 1, output: 1}},
    ['__proto__']: {modalities: {input: ['text'], output: ['text']}, limit: {context: 1, output: 1}},
  }}});
  assert.deepEqual(Object.keys(result.meta), ['chat-1', 'embed-1']);
  assert.deepEqual(result.meta['embed-1'], {notChat: true}, 'a model that is not a chat model is known as that and nothing more');
  assert.equal(result.meta['chat-1'].api, undefined);
  assert.equal(result.meta['chat-1'].baseUrl, undefined);
});
