import assert from 'node:assert/strict';
import {test} from 'node:test';
import {loadBundle} from './helpers.mjs';
import {MODEL, TOOLS, reply, scripted, text} from './engine-fixtures.mjs';

const engine = await (await loadBundle()).loadEngine();
const user = words => ({role: 'user', content: [{type: 'text', text: words}], timestamp: Date.now()});
const asked = (...calls) => ({role: 'assistant', content: calls.map(([id, name]) => ({type: 'toolCall', id, name, arguments: {name: 'note'}})), stopReason: 'toolUse', usage: {totalTokens: 1}, timestamp: 1});

/** A chat loaded after a restart: suspended on `suspension`, its last reply asking for `calls`. */
function restarted(suspension, calls, {tools = TOOLS, ...extra} = {}) {
  const memory = engine.memoryChatStore(), seen = [];
  const made = new engine.ChatSession({model: MODEL, systemPrompt: () => 'You are Aux.', tools, streamFn: scripted({advance() {}}, [reply([text('Carried on.')])], seen),
    store: memory.store, sleep: async () => {}, context: [user('Look.'), asked(...calls)], suspension: {id: 's1', createdAt: '2026-11-13T00:00:00.000Z', ...suspension}, status: 'suspended', ...extra});
  return {made, seen, ...memory};
}
const results = state => state.rows.filter(row => row.role === 'toolResult').map(row => [row.toolCallId, row.isError, row.content[0].text]);

test('an approval asked before the call ran, answered after a restart: the call runs, the others are skipped, the run goes on', async () => {
  const chat = restarted({kind: 'approval', toolCallId: 'c1', request: {scope: {type: 'tool', tool: 'fixture_lookup'}}, beforeExecution: true}, [['c1', 'fixture_lookup'], ['c2', 'fixture_lookup']]);
  assert.equal(chat.made.status, 'suspended');
  assert.equal(chat.made.reentryDue, false);
  chat.made.resolveSuspension('c1', {choice: 'allow'});
  assert.equal(chat.made.reentryDue, true);
  await chat.made.reenter();
  assert.deepEqual(results(chat.state), [['c1', false, 'hello'], ['c2', true, engine.SKIPPED_SUSPENDED]]);
  assert.deepEqual([chat.state.suspension, chat.made.status, chat.seen.length], [null, 'idle', 1]);
});

test('a denied approval becomes the call\'s refusal; a rejected one its error', async () => {
  const denied = restarted({kind: 'approval', toolCallId: 'c1', request: {}, beforeExecution: true}, [['c1', 'fixture_lookup']]);
  denied.made.resolveSuspension('c1', {choice: 'deny'});
  await denied.made.reenter();
  assert.match(results(denied.state)[0][2], /did not allow fixture_lookup/);
  const rejected = restarted({kind: 'approval', toolCallId: 'c1', request: {}, beforeExecution: true}, [['c1', 'fixture_lookup']]);
  rejected.made.rejectSuspension('c1', 'Nobody answered.');
  await rejected.made.reenter();
  assert.deepEqual(results(rejected.state), [['c1', true, 'Nobody answered.']]);
});

test('a question the tool asked is answered by its own suspend when it runs again; a mid-call approval is not run again', async () => {
  const question = {...TOOLS[0], name: 'ask_user_question', execute: async function (id) { return {content: [{type: 'text', text: `answer: ${JSON.stringify(await made.suspend('ask-user-question', id, {}))}`}], details: {}}; }};
  const chat = restarted({kind: 'ask-user-question', toolCallId: 'q1', request: {}}, [['q1', 'ask_user_question']], {tools: [question]});
  let made = chat.made;
  made.resolveSuspension('q1', {answers: ['Blue']});
  await made.reenter();
  assert.deepEqual(results(chat.state), [['q1', false, 'answer: {"answers":["Blue"]}']]);
  // A secret answer: the asker gets the value, the chat's record only the mask.
  const secret = {questions: [{header: 'Token', question: 'API token?', options: [], secret: true}]};
  const hidden = restarted({kind: 'ask-user-question', toolCallId: 'q1', request: secret}, [['q1', 'ask_user_question']], {tools: [question]});
  made = hidden.made;
  made.resolveSuspension('q1', {answers: [{header: 'Token', answer: 'tok-123'}]});
  assert.doesNotMatch(JSON.stringify(hidden.state.suspension), /tok-123/);
  await made.reenter();
  assert.deepEqual(results(hidden.state), [['q1', false, 'answer: {"answers":[{"header":"Token","answer":"tok-123"}]}']]);

  let ran = false;
  const effects = {...TOOLS[0], execute: async () => { ran = true; return {content: [{type: 'text', text: 'again'}], details: {}}; }};
  const midCall = restarted({kind: 'approval', toolCallId: 'c1', request: {}}, [['c1', 'fixture_lookup']], {tools: [effects]});
  midCall.made.resolveSuspension('c1', {choice: 'allow'});
  await midCall.made.reenter();
  assert.deepEqual([ran, results(midCall.state)], [false, [['c1', true, engine.STOPPED_WAITING]]]);
  // A card dismissed with what ended its call (a workflow left by a restart) answers that instead; the call is still not run again.
  const dismissed = restarted({kind: 'approval', toolCallId: 'c1', request: {}}, [['c1', 'fixture_lookup']], {tools: [effects]});
  dismissed.made.rejectSuspension('c1', 'Workflow wf-1 stopped during a daemon restart.');
  await dismissed.made.reenter();
  assert.deepEqual([ran, results(dismissed.state)], [false, [['c1', true, 'Workflow wf-1 stopped during a daemon restart.']]]);
});
