import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createProviderQuestions, providerQuestionsOf, providerQuestionIsPending} from '../src/engine/provider-questions.ts';

const scope = {accountId: 0, sessionId: 'codex-scope'};
const question = {threadId: 'codex-thread', itemId: 'ai-1', questions: [{title: 'Which layout?', options: ['Grid', 'List']}]};
const blockingCard = {id: 'approval', kind: 'approval'};

function fixture() {
  let record = {model: {provider: 'codex'}, toolState: {plan: true}, suspension: blockingCard, queuedMessages: []};
  const store = {
    get: (accountId, sessionId) => accountId === scope.accountId && sessionId === scope.sessionId ? record : undefined,
    update: (_accountId, _sessionId, fields) => {record = JSON.parse(JSON.stringify({...record, ...fields}));},
    listAllMessageRows: async () => [],
  };
  const cards = () => providerQuestionsOf(record.toolState);
  return {store, cards, record: () => record};
}

test('async questions stay pending when an approval exists, coalesce one answer, and discard without delivering', async () => {
  const f = fixture();
  let sent = 0;
  let release;
  const gate = new Promise(resolve => {release = resolve;});
  const questions = createProviderQuestions(f.store, async (_scope, message) => {
    sent++;
    await gate;
    f.store.update(0, '', {queuedMessages: [message]});
  });
  questions.raised(scope, question);
  questions.raised(scope, question);
  const [card] = f.cards();
  assert.equal(f.cards().length, 1);
  assert.equal(card.status, 'pending');
  assert.equal(providerQuestionIsPending(f.record().toolState, {toolCallId: card.id, suspensionId: card.id}), true);
  assert.deepEqual(f.record().suspension, blockingCard);
  const action = {...scope, id: card.id, action: 'answer', prepare: async () => 'Grid'};
  const first = questions.respond(action), retry = questions.respond(action);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.cards()[0].status, 'sending');
  assert.equal(first, retry);
  assert.throws(() => questions.respond({...action, action: 'dismiss'}), /already being sent/);
  release();
  assert.equal((await first).status, 'answered');
  assert.equal(f.record().suspension.kind, 'approval');
  assert.equal(f.record().toolState.plan, true);
  assert.equal(sent, 1);
  assert.equal((await questions.respond(action)).status, 'answered');
  questions.raised(scope, {...question, itemId: 'ai-2'});
  assert.equal((await questions.respond({...scope, id: f.cards()[1].id, action: 'dismiss'})).status, 'dismissed');
  assert.equal(sent, 1);
});

test('a saved sending card resumes after restart without sending an accepted answer again', async () => {
  const f = fixture();
  let sent = 0;
  const original = createProviderQuestions(f.store, async (_scope, message) => {
    sent++;
    f.store.update(0, '', {queuedMessages: [message]});
    throw Error('Connection lost after acceptance.');
  });
  original.raised(scope, question);
  const id = f.cards()[0].id;
  await assert.rejects(original.respond({...scope, id, action: 'answer', prepare: async () => 'Grid'}), /Connection lost/);
  assert.equal(f.cards()[0].status, 'sending');
  const restarted = createProviderQuestions(f.store, async () => {sent++;});
  assert.equal((await restarted.respond({...scope, id, action: 'answer'})).status, 'answered');
  assert.equal(sent, 1);
});

test('a question for the last Codex provider is available after reconnect but cannot be sent to another provider', async () => {
  const f = fixture();
  const questions = createProviderQuestions(f.store, async () => assert.fail('This answer would go to a different provider.'));
  questions.raised(scope, question);
  const id = f.cards()[0].id;
  f.store.update(0, '', {model: {provider: 'muse'}});
  await assert.rejects(questions.respond({...scope, id, action: 'answer', prepare: async () => 'Grid'}), /Codex provider/);
  assert.equal(f.cards()[0].status, 'pending');
});
