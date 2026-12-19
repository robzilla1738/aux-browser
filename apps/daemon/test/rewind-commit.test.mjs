import assert from 'node:assert/strict';
import {test} from 'node:test';

const {createAgentServer} = await import('../src/engine/server.ts');
const {MODEL, reply, scripted, text} = await import('./engine-fixtures.mjs');

function harness({staged}) {
  const chat = {id: 'c1', model: {provider: MODEL.provider, modelId: MODEL.id}, status: 'idle', queuedMessages: [], steeringMessages: [], trigger: {type: 'user'},
    systemPrompt: 'You are Ada.', harnessId: 'v1', projectId: null, parentId: null, incognito: false, runtimeConfig: {}, toolState: {}};
  let rows = [{role: 'user', content: [{type: 'text', text: 'Hidden'}], timestamp: 1}];
  const order = [], seen = [], state = {staged};
  const server = createAgentServer({
    store: {get: () => chat, update: (_a, _id, fields) => Object.assign(chat, structuredClone(fields)),
      appendMessage: (_a, _id, row) => void (order.push(`append:${row.role}`), rows.push(row)),
      listAllMessageRows: async () => rows.map((msg, index) => ({id: String(index + 1), msg})),
      rewindState: () => ({rewind: state.staged ? {messageId: '1'} : null}),
      commitRewind: async () => {
        order.push('commit');
        rows = [];
        state.staged = false;
        return true;
      }},
    buildPrompt: async () => 'You are Ada.',
    toolset: () => ({tools: [], permit: () => ({verdict: 'allow'}), remember() {}, dispose: async () => {}, bind() {}, fitResult: (_m, _t, _i, result) => result, policy() {}}),
    resolveModel: async () => ({model: MODEL}), whyUnavailable: () => 'unavailable', defaultSelection: () => ({provider: MODEL.provider, modelId: MODEL.id}),
    stream: () => scripted({advance() {}}, [reply([text('Done.')])], seen),
  });
  const send = async words => {
    await server.queue(0, 'c1', {role: 'user', content: [{type: 'text', text: words}], timestamp: Date.now()});
    await server.waitForIdle(0, 'c1');
  };
  return {order, seen, send, server};
}

test('the next message commits a staged rewind before its turn, and the model never sees the turns it hid', async () => {
  const {order, seen, send} = harness({staged: true});
  await send('Again');
  assert.equal(order[0], 'commit');
  const sent = JSON.stringify(seen[0].messages);
  assert.ok(sent.includes('Again') && !sent.includes('Hidden'), 'the hidden turn is gone from what the model reads');
});

test('with nothing staged nothing is cut', async () => {
  const {order, send} = harness({staged: false});
  await send('Hello');
  assert.ok(!order.includes('commit'));
});
