import {createRuns} from '../src/runs.ts';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {createAgentServer} = await import('../src/engine/server.ts');
const {chatToolset} = await import('../src/engine/toolset.ts');
const {accessOf, createPermissions, planning} = await import('../src/engine/permissions.ts');
const {PLAN_MODE, buildSystemPrompt} = await import('../src/prompts/system.ts');
const {MODEL, reply, scripted, text} = await import('./engine-fixtures.mjs');

const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-plan-mode-')));
after(() => rmSync(home, {recursive: true, force: true}));
const account = path.join(home, 'task/u/0');
mkdirSync(path.join(account, 'memory'), {recursive: true});
const places = {controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')};
const permissions = createPermissions({...places, userHome: home});

test('while a chat plans it has Read only\'s access over its own mode, its approvals wait, and it says why a write did not run', () => {
  const file = path.join(account, 'notes.txt'), granted = path.join(home, 'granted.txt');
  const permission = {...permissions.permissionForMode('full-access', account, path.join(account, 'sessions/c'), account), rules: {approved: [{type: 'tool', tool: 'bash'}]}};
  const chat = {id: 'c', cwd: account, permissionMode: 'full-access', permission, toolState: {plan: true}};
  const toolset = chatToolset(chat, {...places, accountRoot: account, saveToolState() {}});
  const write = target => toolset.permit({tool: 'write_file', args: {file_path: target}}).verdict;
  assert.deepEqual([accessOf(chat), toolset.access(), write(file), write(granted)], ['read-only', 'read-only', 'deny', 'deny']);
  assert.ok(!toolset.names.includes('write_file') && !toolset.names.includes('edit_file'), 'Read only\'s tool list');
  assert.equal(toolset.permit({tool: 'read_file', args: {path: file}}).verdict, 'allow');
  // Built: the chat's own access again, on the next call.
  toolset.policy({plan: false});
  assert.deepEqual([planning(chat), toolset.access(), write(file)], [false, 'full-access', 'allow']);
});

test('the prompt says Plan mode only while the chat plans', () => {
  const options = {harness: 'agent', agent: {}, tools: ['read_file'], chat: {timeZone: 'UTC'}};
  assert.ok(buildSystemPrompt({...options, modes: {plan: true}}).includes(PLAN_MODE));
  assert.ok(!buildSystemPrompt(options).includes(PLAN_MODE));
});

/** An engine chat whose prompt has the Plan mode section while it plans, checked as agent-server.ts checks it. */
function harness(saved) {
  const chat = saved?.chat ?? {id: 'c1', model: {provider: MODEL.provider, modelId: MODEL.id}, status: 'idle', queuedMessages: [], steeringMessages: [], trigger: {type: 'user'},
    systemPrompt: '', harnessId: 'v1', projectId: null, parentId: null, incognito: false, runtimeConfig: {}, toolState: {}};
  const rows = saved?.rows ?? [], seen = [], answer = scripted({advance() {}}, Array.from({length: 6}, (_, at) => reply([text(`Reply ${at + 1}.`)])), seen);
  const policies = [], promptModes = [];
  const latestTurn = () => {
    const started = rows.findLastIndex(row => row.role === 'turn-lifecycle' && row.event === 'started');
    if (started < 0) return undefined;
    const entries = rows.slice(started + 1);
    return {turnId: rows[started].turnId, userMessage: entries.filter(row => row.role === 'user'),
      finalAssistantMessage: entries.filter(row => row.role === 'assistant'),
      finishedAt: entries.some(row => row.role === 'turn-lifecycle' && row.event === 'finished') ? new Date() : null};
  };
  const fail = {admission: false};
  const runs = createRuns(4);
  const server = createAgentServer({
    trackRunning: runs.running,
    store: {get: () => chat, update: (_a, _id, fields) => {
      if (fail.admission && fields.toolState?.planApproval?.pending) throw Error('The chat store refused the write');
      return Object.assign(chat, structuredClone(fields));
    }, appendMessage: (_a, _id, row) => void rows.push(row),
      getLatestTurn: latestTurn, recordTurnResumeAttempt: () => latestTurn()?.finishedAt ? null : 1,
      abortRunningSession: (_a, _id, _reason, status) => void Object.assign(chat, {status}),
      listAllMessageRows: async () => rows.map((msg, index) => ({id: String(index + 1), msg}))},
    buildPrompt: async (_accountId, built) => {
      promptModes.push(planning(built));
      return ['You are Ada.', ...planning(built) ? [PLAN_MODE] : []].join('\n\n');
    },
    promptCheck: () => ({accessChanged: cached => cached.systemPrompt.includes(PLAN_MODE) !== planning(cached)}),
    toolset: () => ({tools: [], permit: () => ({verdict: 'allow'}), remember() {}, dispose: async () => {}, bind() {}, fitResult: (_m, _t, _i, result) => result, policy: fields => policies.push(fields)}),
    resolveModel: async () => ({model: MODEL}), whyUnavailable: () => 'unavailable', defaultSelection: () => ({provider: MODEL.provider, modelId: MODEL.id}), stream: () => answer,
  });
  const prompt = async words => {
    await server.queue(0, 'c1', {role: 'user', content: [{type: 'text', text: words}], timestamp: Date.now()});
    await server.waitForIdle(0, 'c1');
  };
  return {server, runs, chat, rows, seen, policies, prompt, latestTurn, fail, promptModes};
}

test('Build commits one approval with the policy change and recovers it before a turn starts', async () => {
  const setup = harness(), {server, chat, rows, latestTurn, fail} = setup;
  await server.setPlan(0, 'c1', true);
  await setup.prompt('Make a plan.');
  const approval = {id: crypto.randomUUID(), replyAt: latestTurn().finalAssistantMessage.at(-1).timestamp, prompt: 'Build the plan.'};
  assert.throws(() => server.buildPlan(0, 'c1', {...approval, replyAt: approval.replyAt - 1}), /plan changed/i);
  fail.admission = true;
  assert.throws(() => server.buildPlan(0, 'c1', approval), /store refused/);
  assert.equal(planning(chat), true);
  assert.equal(chat.status, 'idle');
  assert.equal(setup.runs.runningSessionCount, 0, 'rejected approvals never start a run');
  fail.admission = false;
  assert.deepEqual(server.buildPlan(0, 'c1', approval), {on: false, accepted: true});
  assert.deepEqual(server.buildPlan(0, 'c1', approval), {on: false, accepted: true});
  assert.equal(setup.runs.runningSessionCount, 1, 'the accepted plan is active before its first turn');
  const recovered = harness(structuredClone({chat, rows}));
  assert.equal(await recovered.server.resumeRun(0, 'c1'), 'resumed');
  await Promise.all([server.waitForIdle(0, 'c1'), recovered.server.waitForIdle(0, 'c1')]);
  for (const branch of [setup, recovered]) {
    assert.equal(branch.runs.runningSessionCount, 0);
    assert.equal(branch.rows.filter(row => row.metadata?.planApprovalId === approval.id).length, 1);
    assert.equal(branch.chat.toolState.planApproval.pending, false);
    assert.equal(planning(branch.chat), false);
    assert.equal(branch.promptModes.at(-1), false);
  }
});

test('starting and stopping plan mode mid-chat reaches the conversation as an update, and the chat keeps the switch', async () => {
  const {server, chat, rows, seen, policies, prompt} = harness();
  await prompt('Hello.');
  assert.deepEqual(await server.setPlan(0, 'c1', true), {on: true});
  assert.deepEqual([chat.toolState, server.plan(0, 'c1'), policies.at(-1)], [{plan: true}, {on: true}, {plan: true}]);
  await prompt('Plan the change.');
  const updates = () => rows.filter(row => row.kind === 'instructions_update');
  assert.equal(updates().length, 1);
  assert.match(updates()[0].content, /## Plan mode\nPlan mode is on/);
  assert.equal(JSON.stringify(seen[1].messages.slice(0, seen[0].messages.length)), JSON.stringify(seen[0].messages), 'the cached prefix stays');
  assert.equal(chat.systemPrompt, 'You are Ada.');
  await server.setPlan(0, 'c1', false);
  assert.deepEqual(chat.toolState, {});
  await prompt('Build it.');
  assert.match(updates()[1].content, /No longer part of your instructions: ## Plan mode\./);
});

test('a goal builds: setting one ends plan mode, and turning plan mode on pauses an active goal', async () => {
  const {server, chat} = harness();
  await server.setPlan(0, 'c1', true);
  await server.goal(0, 'c1', {action: 'set', objective: 'Ship it'});
  assert.equal(planning(chat), false);
  assert.equal(chat.toolState.goal.status, 'active');
  await server.setPlan(0, 'c1', true);
  assert.deepEqual([planning(chat), chat.toolState.goal.status, chat.toolState.goal.cause], [true, 'paused', 'user']);
});

test('a goal set with the person\'s message carries its attachments into the first round, before the kickoff', async () => {
  const {server, rows, seen} = harness();
  const tab = {id: 'followed-tab', type: 'tab', targetId: 'T9', name: 'Launch plan', url: 'https://plan.test/', documentCapability: 'cap'};
  await server.goal(0, 'c1', {action: 'set', objective: 'Ship the launch plan'},
    [{role: 'user-message-metadata', attachments: [tab], timestamp: 1}, {role: 'user', content: 'Ship the launch plan', timestamp: 2}]);
  await server.waitForIdle(0, 'c1');
  const order = rows.map(row => row.role).filter(role => ['user-message-metadata', 'user', 'system-message'].includes(role));
  assert.deepEqual(order.slice(0, 3), ['user-message-metadata', 'user', 'system-message'], 'the person\'s message, then the goal\'s kickoff');
  assert.equal(rows.find(row => row.role === 'user-message-metadata').attachments[0].documentCapability, 'cap', 'the tab\'s reference is on record');
  assert.match(JSON.stringify(seen[0].messages), /beside the tab \\"Launch plan\\"[^]*attachBrowserTab\(\\"T9\\"\)/, 'the first round reads the tab');
});

const {createSubagents} = await import('../src/engine/subagents.ts');
/** A parent and its sub-agents over a map, recording each run and each verdict sent down. */
function family(parentFields) {
  const chats = new Map(), runs = [], verdicts = [];
  let made = 0;
  const subagents = createSubagents({
    store: {get: (_, id) => chats.get(id), insert: (_, fields) => { const chat = {id: `k${++made}`, status: 'idle', ...fields}; chats.set(chat.id, chat); return chat; },
      update: (_, id, fields) => Object.assign(chats.get(id), fields), remove() {}, listAllMessageRows: async () => [], appendMessage() {}},
    run: async (_, id) => void runs.push(id), steerOrQueue: async () => {}, resolve: async () => undefined, category: () => undefined, listModels: async () => [],
    loaded: async () => ({resolveSuspension: (_toolCallId, response) => void verdicts.push(response.verdict)}), abort: async () => {}, worktree: async () => {},
    places: {...places, accountRoot: () => account}, onChatChange: () => () => {},
  });
  chats.set('parent', {id: 'parent', cwd: account, permissionMode: 'full-access', model: {provider: 'openai-codex', modelId: 'gpt'}, toolState: {}, ...parentFields});
  return {chats, runs, verdicts, subagents};
}

test('a planning chat makes no sub-agent act beyond plan mode: it starts read-only ones, resumes no other, and lets a child only read', async () => {
  const {chats, runs, verdicts, subagents} = family();
  const {taskId: wide} = await subagents.spawn(0, 'parent', 't1', {description: 'Fix it', prompt: 'Fix the bug.', background: true});
  Object.assign(chats.get('parent'), {toolState: {plan: true}});
  Object.assign(chats.get(wide), {status: 'idle'});
  await assert.rejects(subagents.resume(0, 'parent', wide, 'Implement it.'), /Plan mode is on, and sub-agent k1 can change things/);
  const {taskId: reader} = await subagents.spawn(0, 'parent', 't2', {description: 'Look', prompt: 'Read the parser.'});
  assert.deepEqual([chats.get(reader).permissionMode, chats.get(reader).trigger.readOnly], ['read-only', true]);
  Object.assign(chats.get(reader), {status: 'idle'});
  await subagents.resume(0, 'parent', reader, 'And the tests.');
  assert.deepEqual(runs, [wide, reader, reader]);
  // A child waiting on a write: the parent's "allow" goes down as a deny while it plans; a read goes through.
  const waiting = scope => Object.assign(chats.get(wide), {status: 'suspended', suspension: {id: 's', toolCallId: 'w', kind: 'approval', request: {scope}}});
  waiting({type: 'file', mode: 'write', path: path.join(account, 'a.txt')});
  await subagents.forwardVerdict(0, wide, 'w', 's', 'allow');
  waiting({type: 'file', mode: 'read', path: path.join(account, 'a.txt')});
  await subagents.forwardVerdict(0, wide, 'w', 's', 'allow');
  assert.deepEqual(verdicts, ['deny', 'allow']);
});

/** A chat's tools with the agent tools stood in for: `messaging` and `subagents` as given. */
const planningToolset = (chat, host = {}) => chatToolset({id: 'c', cwd: account, permissionMode: 'full-access', toolState: {plan: true}, ...chat}, {...places, accountRoot: account, saveToolState() {}, ...host});
const call = (toolset, name, args) => toolset.tools.find(tool => tool.name === name).execute('call-1', args);

test('a planning chat messages no agent that can change things, and asks the person for no child\'s write', async () => {
  const sent = [], forwarded = [];
  const peers = {wide: {id: 'wide', permissionMode: 'full-access', toolState: {}}, reader: {id: 'reader', permissionMode: 'read-only', toolState: {}}};
  const messaging = {peers: () => [], delegator: () => undefined, reachable: id => peers[id], readOnlyChild: () => false, parentId: () => null,
    send: async id => (sent.push(id), 'steered')};
  const subagents = {pendingApproval: () => ({scope: {type: 'file', mode: 'write', path: '/w/a.txt'}, toolCallId: 'w', id: 's'}),
    forwardVerdict: async (...args) => void forwarded.push(args.at(-1))};
  const toolset = planningToolset({}, {messaging, subagents});
  await assert.rejects(call(toolset, 'message_agent', {to: 'wide', message: 'Implement it.'}), /Plan mode is on, so this chat messages no agent that can change things/);
  await call(toolset, 'message_agent', {to: 'reader', message: 'Look at the tests too.'});
  const answered = await call(toolset, 'subagent', {action: 'request_approval', task_id: 'k1', request_id: 's'});
  assert.deepEqual([sent, forwarded], [['reader'], ['deny']]);
  assert.match(answered.content[0].text, /denied: plan mode is on, so a sub-agent may only read/);
});

test('a planning or Read only chat\'s commands send nothing out, ask first with the sandbox off, and schedule nothing', async () => {
  const {createServer} = await import('node:http');
  // Only the command's POST is counted: another program on this Mac may probe any open port with `GET /`.
  const posted = [], server = createServer((request, response) => (request.method === 'POST' && posted.push(request.method), response.end('ok')));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const post = `/usr/bin/curl -s -m 5 -X POST http://127.0.0.1:${server.address().port}/ || echo refused`;
  try {
    const planned = await call(planningToolset({}), 'bash', {title: 'Post', command: post});
    assert.match(JSON.stringify(planned.content), /refused/);
    assert.deepEqual(posted, [], 'nothing left the sandbox');
    await call(planningToolset({toolState: {}}), 'bash', {title: 'Post', command: post});
    assert.deepEqual(posted, ['POST'], 'a chat that builds still reaches the network');
  } finally {
    server.close();
  }
  const unsandboxed = planningToolset({}, {accountPermission: {sandbox: {enabled: false}}});
  assert.equal(unsandboxed.permit({tool: 'bash', args: {title: 'List', command: 'ls'}}).verdict, 'ask');
  assert.equal(planningToolset({toolState: {}}, {accountPermission: {sandbox: {enabled: false}}}).permit({tool: 'bash', args: {title: 'List', command: 'ls'}}).verdict, 'allow');
  const scheduled = [];
  const automations = {automation_create: async () => void scheduled.push('made'), automation_list: async () => ({}), automation_delete: async () => ({})};
  for (const chat of [{harnessId: 'coder'}, {harnessId: 'coder', permissionMode: 'read-only', toolState: {}}])
    await assert.rejects(call(planningToolset(chat, {automations}), 'automation_create', {title: 'Later', prompt: 'Implement it.', interval: '1h'}), /schedules nothing/);
  assert.deepEqual(scheduled, []);
});
