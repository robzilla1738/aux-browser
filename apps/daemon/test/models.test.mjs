import assert from 'node:assert/strict';

import {readFileSync} from 'node:fs';

import path from 'node:path';

import {test} from 'node:test';

import {REPO, loadBundle, record as readRecord} from './helpers.mjs';

const bundle = await loadBundle(), record = readRecord();

const SDKS = ['@anthropic-ai/sdk', 'openai', '@google/genai', '@mistralai/mistralai', '@aws-sdk/client-bedrock-runtime'];

const filesWith = name => Object.entries(record.files).filter(([, file]) => file.packages.some(found => found.startsWith(`${name}@`))).map(([file]) => file);

test('the catalog is the publisher\'s, loaded on first use', async () => {
  assert.ok(!bundle.lazyLoads().some(load => load.name === 'model-catalog'), 'the catalog loaded with the bundle');
  const models = await bundle.loadModels(), catalog = await models.loadCatalog();
  assert.ok(bundle.lazyLoads().some(load => load.name === 'model-catalog'));
  for (const provider of ['anthropic', 'openai', 'google', 'openrouter', 'xai', 'groq', 'mistral', 'deepseek', 'openai-codex', 'github-copilot']) assert.ok(catalog.providerIdSet.has(provider), provider);
  const anthropic = catalog.getBuiltinModels('anthropic');
  assert.ok(anthropic.length > 5);
  for (const model of anthropic) {
    assert.deepEqual([model.provider, model.api, typeof model.id, typeof model.contextWindow, typeof model.cost.input], ['anthropic', 'anthropic-messages', 'string', 'number', 'number']);
  }
  assert.deepEqual(catalog.getBuiltinModels('no-such-provider'), []);
  assert.equal(catalog.getBuiltinModel('anthropic', anthropic[0].id), anthropic[0]);
  assert.equal(await models.loadCatalog(), catalog, 'the catalog was built twice');
});

test('Aux\'s catalog module gets every name it binds, and runs on them', async () => {
  const models = await bundle.loadModels(), bindings = await models.catalogBindings(await models.loadCatalog());
  const source = readFileSync(path.join(REPO, 'vendor/aux-daemon/models/catalog.mjs'), 'utf8');
  const used = [...new Set([...source.matchAll(/\bm\.([A-Za-z_]+)/g)].map(match => match[1]))].sort();
  assert.deepEqual(Object.keys(bindings).sort(), used);
  const {create} = await import(path.join(REPO, 'vendor/aux-daemon/models/catalog.mjs'));
  const {methods} = create({modelCatalog: bindings});
  const manager = {...methods, modelsJson: {getProviderModels: () => [], configureProviderModels: (_, models) => models, listProviderModelIds: () => [], getProviderModelIds: () => [], getProviderModelConfigs: () => []},
    settings: {get: () => []}, remoteCatalog: undefined, openAICodexModelCatalog: {getCachedModelIds: () => undefined}};
  const anthropic = manager.getBuiltInModels.call(manager, 'anthropic');
  assert.ok(anthropic.length > 5 && anthropic.every(model => model.provider === 'anthropic'));
  assert.ok(manager.getBuiltInModels.call(manager, 'claude-code').every(model => model.provider === 'claude-code'));
  assert.deepEqual(manager.getBuiltInModels.call(manager, 'vercel-ai-gateway'), []);
  assert.ok(manager.listSupported.call(manager).length > 100);
});

test('a provider\'s client is its own chunk, reached only through a dynamic import', async () => {
  const catalogFiles = filesWith('@earendil-works/pi-ai');
  for (const sdk of SDKS.slice(0, 3)) {
    const files = filesWith(sdk);
    assert.ok(files.length, `${sdk} is not in the bundle`);
    assert.deepEqual(files.filter(file => record.beforeReady.files.includes(file)), [], `${sdk} loads before ready`);
  }
  // Loading the catalog and making the request collection pulls in no provider client.
  const models = await bundle.loadModels(), runtime = await models.createModelRuntime();
  assert.ok(runtime.getProviders().length >= 30);
  assert.ok(runtime.getModel('openai', (await models.loadCatalog()).getBuiltinModels('openai')[0].id));
  const all = Object.keys(record.files).find(file => /^chunks\/all-/.test(file));
  assert.ok(all && catalogFiles.includes(all));
  // Everything the catalog's chunk imports statically, followed through (bundle.json records each file's imports).
  const closure = new Set(), follow = file => {
    if (closure.has(file)) return;
    closure.add(file);
    record.files[file].imports.forEach(follow);
  };
  follow(all);
  // The provider APIs' on-demand imports sit in chunks the catalog shares with the model manager's per-API dispatch.
  assert.ok([...closure].reduce((count, file) => count + record.files[file].loadsOnDemand.length, 0) >= 5, 'the catalog chunk reaches no client on demand');
  for (const sdk of SDKS.slice(0, 3)) assert.deepEqual(filesWith(sdk).filter(file => closure.has(file)), [], `${sdk} loads with the catalog`);
});

