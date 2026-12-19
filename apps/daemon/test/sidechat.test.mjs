import assert from 'node:assert/strict';
import {test} from 'node:test';
import {MODEL, TOOLS, reply, scripted, text} from './engine-fixtures.mjs';
import {loadBundle} from './helpers.mjs';

const user = words => ({role: 'user', content: [{type: 'text', text: words}], timestamp: Date.now()});
const directive = {role: 'system-message', kind: 'sidechat', metadata: {}, timestamp: 1, content: '<sidechat_directive>\nAttention: this is a side chat.\n</sidechat_directive>'};
const snapshot = [user('Main task: tidy the garden notes.'), {role: 'assistant', content: [{type: 'text', text: 'Reading.'}, {type: 'toolCall', id: 'r1', name: 'read_file', arguments: {path: '/notes/beds.md'}}],
  stopReason: 'toolUse', usage: {totalTokens: 5}, timestamp: 2}];

test('each request: the system message, the parent snapshot, the directive, then the side chat\'s own; a compaction folds the snapshot in', async () => {
  const engine = await (await loadBundle()).loadEngine(), memory = engine.memoryChatStore(), seen = [], summarised = [];
  const summarize = async preparation => (summarised.push(preparation.toSummarise.map(message => message.role)), 'The side chat so far.');
  const session = new engine.ChatSession({model: MODEL, systemPrompt: () => 'You are Aux.', tools: TOOLS, streamFn: scripted({advance() {}}, [reply([text('It has two beds.')]), reply([text('Still two.')])], seen),
    store: memory.store, sleep: async () => {}, inherited: {snapshot, directive}, summarize, compaction: {enabled: true, reserveTokens: 1, keepRecentTokens: 0}});
  await session.prompt(user('How many beds so far?'));
  const first = seen[0].messages;
  // The system message, the snapshot (its unanswered call repaired by the conversion, as for any context), the directive
  // as a converted system message, the question.
  assert.deepEqual(first.map(message => message.role), ['system', 'user', 'assistant', 'toolResult', 'user', 'user']);
  assert.match(JSON.stringify(first[1].content), /Main task: tidy/);
  assert.match(JSON.stringify(first[4].content), /sidechat_directive/);
  assert.match(JSON.stringify(first.at(-1).content), /How many beds so far\?/);
  assert.ok(!memory.state.rows.some(row => row.kind === 'sidechat' || JSON.stringify(row).includes('Main task: tidy')), 'neither the snapshot nor the directive is stored');

  assert.equal(await session.compact(), true);
  assert.deepEqual(summarised[0].slice(0, 2), ['user', 'assistant'], 'the snapshot is summarised first, as a prefix');
  const row = memory.state.rows.find(entry => entry.role === 'compaction');
  assert.deepEqual(row.details, {readFiles: ['/notes/beds.md'], modifiedFiles: [], sidechatSummarizedParentPrefix: true});
  await session.prompt(user('And now?'));
  const after = seen[1].messages;
  assert.ok(!JSON.stringify(after).includes('Main task: tidy'), 'no snapshot after the compaction');
  assert.match(JSON.stringify(after), /sidechat_directive/, 'the directive stays');
});
