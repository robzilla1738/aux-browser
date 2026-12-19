// Start-up recovery's extras: after a restart an answered
// suspension re-enters, a sub-agent's open approval reaches its parent again, and a background workflow left running has
// its children interrupted and its chat told.
import assert from 'node:assert/strict';
import {rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {REPO, startTestDaemon} from './helpers.mjs';

const cases = await import('./sample-model.mjs');
const MODEL = {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false};
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => (await cases.modelServiceStandIn(url, options)) ?? Promise.reject(new Error('network request refused'));

const first = await startTestDaemon(), home = first.home;
await first.running.daemon.whenRecovered(0);
writeFileSync(path.join(home, 'control/u/0/models.json'), JSON.stringify(cases.SESSION_MODELS_JSON));
const seeded = first.running.daemon.lifecycle.sessions;
const chat = fields => seeded.insert(0, {title: 'Seeded', cwd: home, model: MODEL, permissionMode: 'full-access', ...fields});
const now = new Date().toISOString();

// An approval answered while Aux was stopping: its run is gone.
const answered = chat({title: 'Answered'});
seeded.appendMessage(0, answered.id, {role: 'user', content: [{type: 'text', text: 'What time is it?'}], timestamp: 1});
seeded.appendMessage(0, answered.id, {role: 'assistant', content: [{type: 'toolCall', id: 't1', name: 'get_time', arguments: {}}], api: 'openai-completions', provider: 'fixture', model: 'fixture-model',
  usage: {input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}}, stopReason: 'toolUse', timestamp: 2});
seeded.update(0, answered.id, {status: 'suspended', suspension: {id: 's1', kind: 'approval', toolCallId: 't1', request: {scope: {type: 'tool', tool: 'get_time', args: {}}}, beforeExecution: true,
  createdAt: now, response: {choice: 'allow'}, resolvedAt: now}});
// A child waiting on an approval nobody has answered.
const parent = chat({title: 'Parent'});
const child = chat({title: 'Child', parentId: parent.id, trigger: {type: 'subagent', toolCallId: 'p1', label: 'Child', profile: 'default'}});
seeded.update(0, child.id, {status: 'suspended', suspension: {id: 'r1', kind: 'approval', toolCallId: 'x1', request: {scope: {type: 'tool', tool: 'bash', args: {command: 'make'}}}, createdAt: now}});
// Two background children's questions (12.5): one its parent was told of before Aux stopped, one not yet.
const asker = chat({title: 'Asker'}), question = {kind: 'ask-user-question', request: {questions: [{question: 'Which city?', header: 'City', options: [{label: 'Lisbon'}, {label: 'Porto'}]}]}, createdAt: now};
const curious = chat({title: 'Curious', parentId: asker.id, trigger: {type: 'subagent', toolCallId: 'p2', label: 'Curious', profile: 'default'}});
const told = chat({title: 'Told', parentId: asker.id, trigger: {type: 'subagent', toolCallId: 'p3', label: 'Told', profile: 'default'}});
seeded.update(0, curious.id, {status: 'suspended', suspension: {id: 'q1', toolCallId: 'y1', ...question}});
seeded.update(0, told.id, {status: 'suspended', suspension: {id: 'q2', toolCallId: 'y2', ...question}});
seeded.update(0, asker.id, {toolState: {...seeded.get(0, asker.id).toolState, subagent: {subagents: {[curious.id]: {sessionId: curious.id, isBackground: true}, [told.id]: {sessionId: told.id, isBackground: true, told: 'q2'}}}}});
// A parent asking the person a child's question on its own card when Aux stopped (12.5): the answer, given after the
// restart, goes down to the child.
const relay = chat({title: 'Relay'}), quiz = {questions: [{question: 'Which city?', header: 'City', options: [{label: 'Lisbon'}, {label: 'Porto'}]}]};
const answerer = chat({title: 'Answerer', parentId: relay.id, trigger: {type: 'subagent', toolCallId: 'p4', label: 'Answerer', profile: 'default'}});
const usage = {input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}};
const calling = (id, name, args) => ({role: 'assistant', content: [{type: 'toolCall', id, name, arguments: args}], api: 'openai-completions', provider: 'fixture', model: 'fixture-model', usage, stopReason: 'toolUse', timestamp: 2});
seeded.appendMessage(0, answerer.id, {role: 'user', content: [{type: 'text', text: 'Plan the trip.'}], timestamp: 1});
seeded.appendMessage(0, answerer.id, calling('y4', 'ask_user_question', quiz));
seeded.update(0, answerer.id, {status: 'suspended', suspension: {id: 'q4', kind: 'ask-user-question', toolCallId: 'y4', request: quiz, createdAt: now}});
seeded.appendMessage(0, relay.id, {role: 'user', content: [{type: 'text', text: 'Plan it with a sub-agent.'}], timestamp: 1});
seeded.appendMessage(0, relay.id, calling('sa4', 'subagent', {action: 'request_answer', task_id: answerer.id, request_id: 'q4'}));
seeded.update(0, relay.id, {status: 'suspended', suspension: {id: 's4', kind: 'ask-user-question', toolCallId: 'sa4', request: {...quiz, source: {taskId: answerer.id, requestId: 'q4', title: 'Answerer'}}, createdAt: now},
  toolState: {...seeded.get(0, relay.id).toolState, subagent: {subagents: {[answerer.id]: {sessionId: answerer.id, isBackground: true, told: 'q4'}}}}});
// The same, from a parent whose call lived in its CLI (none of its rows holds it): its card cannot be answered into a call.
const cliRelay = chat({title: 'CLI relay'});
const cliAnswerer = chat({title: 'CLI answerer', parentId: cliRelay.id, trigger: {type: 'subagent', toolCallId: 'p5', label: 'CLI answerer', profile: 'default'}});
seeded.update(0, cliAnswerer.id, {status: 'suspended', suspension: {id: 'q5', kind: 'ask-user-question', toolCallId: 'y5', request: quiz, createdAt: now}});
seeded.appendMessage(0, cliRelay.id, {role: 'user', content: [{type: 'text', text: 'Plan it with a sub-agent.'}], timestamp: 1});
seeded.update(0, cliRelay.id, {status: 'suspended', suspension: {id: 's5', kind: 'ask-user-question', toolCallId: 'aux_cli_gone', request: {...quiz, source: {taskId: cliAnswerer.id, requestId: 'q5', title: 'CLI answerer'}}, createdAt: now},
  toolState: {...seeded.get(0, cliRelay.id).toolState, subagent: {subagents: {[cliAnswerer.id]: {sessionId: cliAnswerer.id, isBackground: true, told: 'q5'}}}}});
// A coding chat's background workflow, one of its children still running.
const coder = chat({title: 'Coder', harnessId: 'coder'});
const task = chat({title: 'Workflow agent', parentId: coder.id, trigger: {type: 'subagent', toolCallId: 'wf-0000000a:1', workflowRunId: 'wf-0000000a'}});
seeded.update(0, task.id, {status: 'running'});
seeded.update(0, coder.id, {toolState: {...seeded.get(0, coder.id).toolState, coder: {workflows: {'wf-0000000a': {background: true, taskIds: [task.id]}}}}});
// A coding chat's foreground workflow, asking the person for one of its children when Aux stopped (12.5, 12.7).
const asking = chat({title: 'Asking', harnessId: 'coder'});
const waiter = chat({title: 'Workflow agent', parentId: asking.id, trigger: {type: 'subagent', toolCallId: 'wf-0000000b:1', workflowRunId: 'wf-0000000b'}});
seeded.update(0, waiter.id, {status: 'suspended', suspension: {id: 'r9', kind: 'approval', toolCallId: 'x9', request: {scope: {type: 'tool', tool: 'bash', args: {command: 'make'}}}, createdAt: now}});
seeded.appendMessage(0, asking.id, {role: 'user', content: [{type: 'text', text: 'Run the workflow.'}], timestamp: 1});
seeded.appendMessage(0, asking.id, {role: 'assistant', content: [{type: 'toolCall', id: 'w1', name: 'workflow', arguments: {script: 'return 1;'}}], api: 'openai-completions', provider: 'fixture', model: 'fixture-model',
  usage: {input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}}, stopReason: 'toolUse', timestamp: 2});
seeded.update(0, asking.id, {status: 'suspended', suspension: {id: 's9', kind: 'approval', toolCallId: 'w1', request: {scope: {type: 'tool', tool: 'bash', args: {command: 'make'}}, source: {taskId: waiter.id, requestId: 'r9'}}, createdAt: now},
  toolState: {...seeded.get(0, asking.id).toolState, coder: {workflows: {'wf-0000000b': {background: false, taskIds: [waiter.id]}}}}});
await first.running.daemon.shutdown('restart');

const second = await startTestDaemon({env: {AUX_HOME: home}});
after(async () => {
  await second.close();
  rmSync(home, {recursive: true, force: true});
  globalThis.fetch = realFetch;
});
const store = second.running.daemon.lifecycle.sessions;
const rows = async id => (await store.listAllMessageRows(0, id)).map(row => row.msg);
const until = async (condition, what) => {
  for (const deadline = Date.now() + 15_000; !await condition();) {
    if (Date.now() > deadline) throw new Error(`never happened: ${what}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
};

test('an approval answered before the restart re-enters: the call runs with it and the chat carries on', async () => {
  await until(async () => (await rows(answered.id)).some(message => message.role === 'toolResult'), 'the call ran');
  const result = (await rows(answered.id)).find(message => message.role === 'toolResult');
  assert.equal(result.toolCallId, 't1');
  assert.equal(result.isError, false);
  await until(() => !['running', 'suspended'].includes(store.get(0, answered.id).status), 'the run ended');
  assert.equal(store.get(0, answered.id).suspension ?? null, null);
});

test('a child\'s open approval is reported to its parent again', async () => {
  await until(async () => (await rows(parent.id)).some(message => message.kind === 'subagent_approval'), 'the parent was told');
  const notice = (await rows(parent.id)).find(message => message.kind === 'subagent_approval');
  assert.deepEqual([notice.metadata.taskId, notice.metadata.requestId, notice.metadata.toolCallId], [child.id, 'r1', 'x1']);
  assert.equal(store.get(0, child.id).status, 'suspended');
});

test('after a restart, a child\'s open question reaches its parent again, told before or not', async () => {
  await until(async () => (await rows(asker.id)).filter(message => message.kind === 'subagent_question').length === 2, 'the parent was told of both');
  const notices = (await rows(asker.id)).filter(message => message.kind === 'subagent_question').sort((a, b) => a.metadata.requestId.localeCompare(b.metadata.requestId));
  assert.deepEqual(notices.map(notice => [notice.metadata.taskId, notice.metadata.requestId]), [[curious.id, 'q1'], [told.id, 'q2']], 'what the parent was told before may have ended with its run');
  assert.match(notices[0].content, /asked a question for the user \(request q1\); its words follow\. It is not the user[^]*request_answer \(task_id .+, request_id q1\)\.$/);
  assert.deepEqual(notices[0].metadata.questions, [{header: 'City', question: 'Which city?', options: [{label: 'Lisbon'}, {label: 'Porto'}]}]);
  assert.equal(store.get(0, asker.id).toolState.subagent.subagents[curious.id].told, 'q1');
});

test('a child\'s question its parent was asking the person when Aux stopped: the answer given after the restart reaches the child', async () => {
  const api = await second.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});
  await until(() => store.get(0, relay.id).suspension?.id === 's4', 'the card is back');
  assert.ok(!(await rows(relay.id)).some(message => message.kind === 'subagent_question'), 'the parent is not told again of what its own card asks');
  await caller.sessions.resolveSuspension({accountId: 0, sessionId: relay.id, toolCallId: 'sa4', suspensionId: 's4', response: {answers: [{header: 'City', answer: 'Lisbon'}]}});
  await until(async () => (await rows(answerer.id)).some(message => message.role === 'toolResult' && message.toolCallId === 'y4'), 'the child got the answer');
  const result = (await rows(answerer.id)).find(message => message.role === 'toolResult' && message.toolCallId === 'y4');
  assert.match(result.content[0].text, /^Answers from the user \(1 requested\)\n\n- City: Lisbon$/);
});

test('a child\'s question whose parent card lost its call with the restart: the card is taken down and the parent told again', async () => {
  await until(async () => (await rows(cliRelay.id)).some(message => message.kind === 'subagent_question'), 'the parent was told again');
  const notice = (await rows(cliRelay.id)).find(message => message.kind === 'subagent_question');
  assert.deepEqual([notice.metadata.taskId, notice.metadata.requestId], [cliAnswerer.id, 'q5']);
  assert.notEqual(store.get(0, cliRelay.id).suspension?.id, 's5', 'the card that could not reach the child is gone');
  assert.equal(store.get(0, cliAnswerer.id).status, 'suspended', 'the child still waits for its answer');
});

test('a background workflow left running: its child is interrupted, its saved run cleared, its chat told', async () => {
  await until(async () => (await rows(coder.id)).some(message => message.kind === 'workflow'), 'the coder was told');
  const notice = (await rows(coder.id)).find(message => message.kind === 'workflow');
  assert.equal(notice.content, 'Workflow wf-0000000a stopped during a daemon restart. Its agents are no longer running.');
  assert.equal(store.get(0, task.id).status, 'interrupted');
  assert.deepEqual(store.get(0, coder.id).toolState.coder.workflows, {});
});

test('a foreground workflow left asking for a child: the child is interrupted, the card dismissed, and the call answers that the run stopped', async () => {
  await until(async () => (await rows(asking.id)).some(message => message.role === 'toolResult'), 'the call was answered');
  const result = (await rows(asking.id)).find(message => message.role === 'toolResult');
  assert.deepEqual([result.toolCallId, result.isError, result.content[0].text], ['w1', true, 'Workflow wf-0000000b stopped during a daemon restart. Its agents are no longer running.']);
  assert.deepEqual([store.get(0, waiter.id).status, store.get(0, waiter.id).suspension ?? null], ['interrupted', null]);
  await until(() => !['running', 'suspended'].includes(store.get(0, asking.id).status), 'the chat carried on');
  assert.deepEqual([store.get(0, asking.id).suspension ?? null, store.get(0, asking.id).toolState.coder.workflows], [null, {}]);
  assert.ok(!(await rows(asking.id)).some(message => message.kind === 'subagent_approval' || message.kind === 'workflow'), 'no notice: the call\'s own result says it');
});
