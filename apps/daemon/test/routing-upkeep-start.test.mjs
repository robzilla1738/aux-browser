import assert from 'node:assert/strict';
import {mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon();
test.after(() => server.close());

test('a default naming a removed custom agent moves off it when the models layer starts; an added agent’s override stays', async () => {
  const {daemon} = server.running, api = await daemon.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const shared = path.join(daemon.config.controlHome, 'agent-shared');
  mkdirSync(shared, {recursive: true});
  writeFileSync(path.join(shared, 'local-agents.json'), JSON.stringify({agents: [{id: 'agent-kept', name: 'kept', file: '/usr/bin/true', args: ['--acp']}]}));
  const removed = {provider: 'local-agent-cli', modelId: 'agent-6570ad41e623', thinkingLevel: 'off', fastMode: false};
  const kept = {provider: 'local-agent-cli', modelId: 'agent-kept', thinkingLevel: 'off', fastMode: false};
  await caller.settings.set({accountId: 0, key: 'defaultModel', value: removed});
  await caller.settings.set({accountId: 0, key: 'modelCategories', value: {fast: kept}});
  // The models layer's first call starts it, and upkeep with it.
  await caller.models.providerCliAgents({accountId: 0});
  const {defaultModel, modelCategories} = await caller.settings.getAll({accountId: 0});
  assert.notEqual(defaultModel.modelId, removed.modelId, 'the default left the removed agent');
  assert.deepEqual(modelCategories, {fast: kept});
});
