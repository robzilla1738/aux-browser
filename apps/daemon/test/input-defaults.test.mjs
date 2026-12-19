// Input defaults the recorded (output-form) schemas cannot show. The first switch trial: `aux exec` sent a model selection
// without `fastMode`, and `sessions.create` refused it.
import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon(), api = await server.running.api();
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'cli'});
after(() => server.close());

test('a model selection without fastMode is taken, as fastMode false', async () => {
  const chat = await caller.sessions.create({accountId: 0, title: 'From the CLI', model: {provider: 'openai', modelId: 'gpt-5', thinkingLevel: 'off'}});
  assert.equal(chat.model.fastMode, false);
  await assert.rejects(caller.sessions.create({accountId: 0, model: {provider: 'openai', modelId: 'gpt-5', thinkingLevel: 'off', fastMode: 'yes'}}), {code: 'BAD_REQUEST'});
});
