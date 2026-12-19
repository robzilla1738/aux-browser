import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon(), api = await server.running.api();
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
const A = {accountId: 0};
after(() => server.close());

test('no image provider: no image models, no tool, nothing to resolve; with xAI\'s key, its image model, chosen automatically and by the person', async () => {
  const manager = (await (await server.bundle.loadModels()).modelManagers(server.running.daemon, await api.bindings()))(0);
  assert.deepEqual([await caller.models.listAvailableImages(A), manager.hasImageProvider(), await manager.resolveImageModel()], [[], false, undefined]);
  // A provider with no image family does not offer the tool.
  manager.credentials.set('anthropic', {type: 'api_key', key: 'sk-ant-fixture'});
  assert.equal(manager.hasImageProvider(), false);
  manager.credentials.set('xai', {type: 'api_key', key: 'xai-fixture'});
  const listed = await caller.models.listAvailableImages(A);
  assert.deepEqual([manager.hasImageProvider(), listed.every(model => model.provider === 'xai' && model.id && model.name), listed.some(model => model.id === 'grok-imagine-image')], [true, true, true]);
  const automatic = await manager.resolveImageModel();
  assert.deepEqual([automatic.model.provider, automatic.model.family, automatic.apiKey], ['xai', 'xai', 'xai-fixture']);
  // The person's choice is stored with the other model defaults and used while the account can use it.
  await caller.settings.set({...A, key: 'imageGenerationModel', value: {provider: 'xai', modelId: listed.at(-1).id}});
  assert.equal((await manager.resolveImageModel()).model.id, listed.at(-1).id);
  await caller.settings.set({...A, key: 'imageGenerationModel', value: {provider: 'openai', modelId: 'gpt-image-2'}});
  assert.equal((await manager.resolveImageModel()).model.provider, 'xai', 'a choice the account cannot use falls back to the default');
  manager.credentials.remove('xai');
  assert.deepEqual([manager.hasImageProvider(), await caller.models.listAvailableImages(A)], [false, []]);
});
