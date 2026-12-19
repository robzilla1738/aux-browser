import assert from 'node:assert/strict';
import {test} from 'node:test';
import {chosenModel, newChatModel, projectModelChoice, type AvailableModel} from './models.ts';

const model = (id: string, availableThinkingLevels: string[]) => ({provider: 'p', id, name: id, availableThinkingLevels}) as AvailableModel;
const available = [model('deep', ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']), model('short', ['off', 'low', 'medium']), model('plain', ['off'])];
const saved = {provider: 'p', modelId: 'deep', thinkingLevel: 'xhigh', fastMode: false};

test('a level a model lacks is fitted: High, else its highest below Max; never Off while it thinks', () => {
  const levelOn = (id: string, current = saved) => chosenModel(available, current, 'p', id).thinkingLevel;
  assert.deepEqual([levelOn('deep'), levelOn('short'), levelOn('plain')], ['xhigh', 'medium', 'off']);
  assert.equal(levelOn('deep', {...saved, thinkingLevel: 'ultra'}), 'high');
  assert.equal(newChatModel(available, {...saved, modelId: 'gone'})?.thinkingLevel, 'xhigh', 'a new chat\'s first model keeps the saved level it has');
  assert.equal(newChatModel(available, undefined)?.thinkingLevel, 'high');
  assert.equal(newChatModel(available, {...saved, modelId: 'short', thinkingLevel: 'low'})?.thinkingLevel, 'low', 'the default effort from Settings is the new chat\'s');
  assert.equal(newChatModel(available, {...saved, modelId: 'short'})?.thinkingLevel, 'medium', 'shown as it will run on the model');
  assert.equal(projectModelChoice(available, saved, {preferred: {provider: 'p', modelId: 'short'}, allowedProviders: []})?.thinkingLevel, 'medium', 'a Project\'s preferred model');
  assert.equal(projectModelChoice(available, saved, {preferred: {provider: 'p', modelId: 'removed'}, allowedProviders: []})?.modelId, 'deep', 'unavailable Project preferred model falls back to saved/available model instead of blank');
  assert.equal(projectModelChoice(undefined, saved, {preferred: {provider: 'p', modelId: 'pending'}, allowedProviders: []})?.modelId, 'pending', 'before models load, Project preferred model is preserved');
});
