// OpenRouter's picked models while its public list can't be read (models/catalog.mjs): a key is saved offline too.
import assert from 'node:assert/strict';
import test from 'node:test';
import {create} from './models/catalog.mjs';

const SOURCE = 'auxSource', FROM_CATALOG = 'openrouter_catalog';
const auto = {id: 'openrouter/auto', name: 'Auto Router', api: 'openai-completions', baseUrl: 'https://openrouter.ai/api/v1'};
function registry({listed, stored = []}) {
  const saved = {configs: stored};
  const {methods} = create({modelCatalog: {
    getOpenRouterCatalogModels: async () => listed, getBuiltinModels: () => [auto], getGeneratedOpenRouterModelIds: () => new Set([auto.id]),
    isOpenRouterCustomModelConfig: (entry, extra) => !!entry?.id && entry[SOURCE] !== FROM_CATALOG && !new Set([auto.id, ...extra ?? []]).has(entry.id),
    toModelsJsonModelConfig: (model, existing = {}) => ({...existing, id: model.id, name: model.name}),
    OPENROUTER_MODEL_CONFIG_SOURCE_KEY: SOURCE, OPENROUTER_CATALOG_MODEL_SOURCE: FROM_CATALOG, OPENROUTER_MODELS_JSON_DEFAULTS: {api: 'openai-completions'},
  }});
  const manager = {...methods, modelsJson: {getProviderModelConfigs: () => saved.configs, setProviderModelConfigs: (_id, configs) => { saved.configs = configs; }, setProviderModelConfigsAsync: async (_id, configs) => { saved.configs = configs; }}};
  return {write: ids => manager.writeOpenRouterModelIds(ids), saved};
}

test('a new OpenRouter key starts on the Auto route though the public list is unreachable; earlier picks stay as saved', async () => {
  const fresh = registry({listed: undefined});
  await fresh.write(['openrouter/auto']);
  assert.deepEqual(fresh.saved.configs, [{id: 'openrouter/auto', name: 'Auto Router', [SOURCE]: FROM_CATALOG}]);
  const picked = {id: 'vendor/model-9', name: 'Model 9', contextWindow: 64000, [SOURCE]: FROM_CATALOG}, own = {id: 'my/custom', name: 'Mine'};
  const kept = registry({listed: undefined, stored: [picked, own]});
  await kept.write(['vendor/model-9', 'my/custom', 'openrouter/auto']);
  assert.deepEqual(kept.saved.configs, [picked, own, {id: 'openrouter/auto', name: 'Auto Router', [SOURCE]: FROM_CATALOG}]);
  await assert.rejects(kept.write(['never/heard-of']), /OpenRouter model definitions not found: never\/heard-of/);
  // With the list read, a pick it no longer has is dropped and an unknown one refused, as before.
  const online = registry({listed: [auto], stored: [picked]});
  await online.write(['vendor/model-9', 'openrouter/auto']);
  assert.deepEqual(online.saved.configs.map(config => config.id), ['openrouter/auto']);
  await assert.rejects(online.write(['never/heard-of']), /not found/);
});
