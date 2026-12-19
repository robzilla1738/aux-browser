import assert from 'node:assert/strict';
import {test} from 'node:test';
import {instructionsUpdate, sectionsOf, withUpdates} from '../src/engine/instructions.ts';

const {createAgentServer} = await import('../src/engine/server.ts');
const {MODEL, reply, scripted, text} = await import('./engine-fixtures.mjs');

const OLD = 'You are Ada, the user\'s personal agent.\n\n## Replies\nBe brief.\n\n## Folder access\nRead: /a';
const NEW = 'You are Ada, the user\'s personal agent.\n\n## Replies\nBe detailed.\n\n## Skills\n- pdf';

test('an update carries the sections that changed, and applying it gives the new prompt', () => {
  assert.deepEqual(sectionsOf(OLD).order, ['opening', '## Replies', '## Folder access']);
  const update = instructionsUpdate(OLD, NEW);
  assert.deepEqual(Object.keys(update.metadata.texts), ['## Replies', '## Skills']);
  assert.match(update.content, /^Your instructions changed after this conversation began\./);
  assert.match(update.content, /## Replies\nBe detailed\.\n\n## Skills\n- pdf\n\nNo longer part of your instructions: ## Folder access\.$/);
  assert.equal(withUpdates(OLD, [{role: 'user'}, update]), NEW);
  assert.equal(withUpdates(OLD, []), OLD);
  assert.equal(instructionsUpdate(NEW, NEW), undefined);
});

function harness({history = true, build = NEW} = {}) {
  const chat = {id: 'c1', model: {provider: MODEL.provider, modelId: MODEL.id}, status: 'idle', queuedMessages: [], steeringMessages: [], trigger: {type: 'user'},
    systemPrompt: OLD, harnessId: 'v1', projectId: null, parentId: null, incognito: false, runtimeConfig: {}};
  const rows = history ? [{role: 'user', content: [{type: 'text', text: 'Earlier.'}], timestamp: 1}, {role: 'assistant', content: [{type: 'text', text: 'Earlier answer.'}],
    stopReason: 'stop', usage: {input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2}, timestamp: 2, api: MODEL.api, provider: MODEL.provider, model: MODEL.id}] : [];
  const seen = [], stamps = [], answer = scripted({advance() {}}, [reply([text('One.')]), reply([text('Two.')]), reply([text('Three.')])], seen);
  let stale = true;
  const server = createAgentServer({
    store: {get: () => chat, update: (_a, _id, fields) => Object.assign(chat, fields), appendMessage: (_a, _id, row) => void rows.push(row),
      listAllMessageRows: async () => rows.map((msg, index) => ({id: String(index + 1), msg}))},
    buildPrompt: async () => build, resolveModel: async () => ({model: MODEL}), whyUnavailable: () => 'unavailable',
    defaultSelection: () => ({provider: MODEL.provider, modelId: MODEL.id}), stream: () => answer,
    identity: () => ({stale: () => stale, stored: (_chat, prompt) => { stale = false; stamps.push(prompt); }}),
  });
  return {server, chat, rows, seen, stamps};
}
const prompt = (server, words) => server.queue(0, 'c1', {role: 'user', content: [{type: 'text', text: words}], timestamp: Date.now()});

test('a rebuilt prompt reaches a conversation under way as an update, and the cached prefix stays as it was', async () => {
  const {server, chat, rows, seen, stamps} = harness();
  await prompt(server, 'Now this.');
  await server.waitForIdle(0, 'c1');
  assert.equal(chat.systemPrompt, OLD, 'the stored prompt, which the provider has cached, is kept');
  assert.deepEqual(stamps, [NEW], 'the change is recorded, so it is not found stale again');
  const [first] = seen, system = first.messages[0];
  assert.match(system.content, /^You are Ada[\s\S]+Be brief\./);
  const update = rows.find(row => row.kind === 'instructions_update');
  assert.ok(update && rows.indexOf(update) < rows.findIndex(row => row.role === 'user' && row.content[0].text === 'Now this.'), 'the update comes with the next input, before it');
  assert.match(JSON.stringify(first.messages.at(-2)), /Be detailed/);
  // Loaded again: the prompt in effect is the stored one with the update, so nothing is stale and nothing new is sent.
  await server.reloadLoadedAgentSession(0, 'c1');
  await prompt(server, 'And this.');
  await server.waitForIdle(0, 'c1');
  assert.equal(rows.filter(row => row.kind === 'instructions_update').length, 1);
  assert.equal(JSON.stringify(seen[1].messages.slice(0, first.messages.length)), JSON.stringify(first.messages), 'the next request extends the cached one');
});

test('a chat with no conversation yet stores the rebuilt prompt, as before', async () => {
  const {server, chat, rows} = harness({history: false});
  await prompt(server, 'Hello.');
  await server.waitForIdle(0, 'c1');
  assert.equal(chat.systemPrompt, NEW);
  assert.equal(rows.some(row => row.kind === 'instructions_update'), false);
});
