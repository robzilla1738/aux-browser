import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const {runWorkflow, WORKFLOW_LIMITS} = await import(new URL('../src/engine/workflow.ts', import.meta.url).href);
const home = mkdtempSync(path.join(os.tmpdir(), 'aux-workflow-'));
after(() => rmSync(home, {recursive: true, force: true}));

/** A host whose children answer "Noted: <prompt>" after `delayMs`, or never finish when `hang`. */
function hostOf({delayMs = 0, hang = false} = {}) {
  const started = [], stopped = [], notified = [], tracked = [];
  let peak = 0, live = 0;
  const finished = new Map();
  return {
    started, stopped, notified, tracked, get peak() { return peak; },
    taskDir: home, write: work => work(),
    async start({prompt}) {
      const id = `child-${started.length + 1}`;
      started.push(prompt);
      peak = Math.max(peak, ++live);
      finished.set(id, Promise.withResolvers());
      if (!hang) setTimeout(() => finished.get(id).resolve({status: 'idle', result: `Noted: ${prompt}`}), delayMs);
      return id;
    },
    async settle(id, signal) {
      signal.addEventListener('abort', () => finished.get(id).resolve({status: 'interrupted', result: ''}), {once: true});
      const result = await finished.get(id).promise;
      live--;
      return {taskId: id, model: {}, selectionSource: 'inherit', ...result};
    },
    answered: async () => true,
    /** A child whose prompt names "record" recorded its structured result. */
    structured: id => started[Number(id.slice('child-'.length)) - 1].startsWith('record') ? {value: {answer: 42}} : undefined,
    async stop(id) {
      stopped.push(id);
      finished.get(id).resolve({status: 'interrupted', result: ''});
    },
    async notify(text, details) { notified.push({text, details}); },
    track(run, stop) { tracked.push({done: run(), stop}); return true; },
    remember() {},
  };
}

test('a run queues large fan-out and returns every child result', async () => {
  const host = hostOf({delayMs: 1});
  const {text, details} = await runWorkflow(host, {script: 'const all = await parallel(Array.from({length: 130}, (_, n) => () => agent(`n${n}`)));\nreturn all.filter(r => r.ok).length;'});
  assert.equal(host.started.length, 130);
  assert.equal(host.peak, Math.min(130, WORKFLOW_LIMITS.concurrency));
  assert.match(text, /^Workflow wf-[0-9a-f]{8} completed — 130\/130 agents ok across 0 phase\(s\)/);
  assert.match(text, /\n- \[agent 130\] ok/);
  assert.match(text, /\n\nResult:\n130$/);
  const saved = JSON.parse(readFileSync(path.join(details.runDir, 'result.json'), 'utf8'));
  assert.equal(saved.status, 'completed');
  assert.equal(saved.result, 130);
  assert.equal(saved.agents.length, 130);
  assert.equal(readFileSync(path.join(details.runDir, 'script.js'), 'utf8').startsWith('const all'), true);
});

test('the workflow script and its artifacts preserve long and structured child results', async () => {
  const host = hostOf(), output = 'x'.repeat(262_144) + 'TAIL';
  host.settle = async () => ({status: 'idle', result: output});
  const {details} = await runWorkflow(host, {script: "return await agent('record it', {schema: {type: 'object'}});"});
  const saved = JSON.parse(readFileSync(path.join(details.runDir, 'result.json'), 'utf8'));
  const expected = {output, structured: {answer: 42}, ok: true};
  assert.deepEqual(saved.result, expected);
  assert.deepEqual(saved.agents[0], {...expected, label: 'agent 1', taskId: 'child-1'});
});

test('script code that runs over 2 s without awaiting is stopped and the run fails', async () => {
  const {text} = await runWorkflow(hostOf(), {script: 'for (;;) {}'});
  assert.match(text, /^Workflow wf-[0-9a-f]{8} failed .*\nRun dir: .*\nError: The script ran for more than 2000 ms without awaiting anything/);
});

test('a phase must be one meta declares; an agent takes the current phase', async () => {
  const declared = await runWorkflow(hostOf(), {script: "export const meta = {name: 'p', phases: [{title: 'A'}]};\nphase('A');\nawait agent('x', {label: 'a'});\nphase('B');"});
  assert.match(declared.text, /^Workflow "p" failed — 1\/1 agents ok across 1 phase\(s\)/);
  assert.match(declared.text, /\nError: Unknown phase "B": declare it in meta.phases \("A"\)\.\n\nAgents:\n- \[a\] \(A\) ok$/);
});

test('a model that is not "provider/modelId" fails the call, not the run; a schema answer comes through structured_output (12.7)', async () => {
  const host = hostOf();
  const {text, details} = await runWorkflow(host, {script: `const a = await agent('x', {model: 'nope'});
const b = await agent('record it', {schema: {type: 'object', properties: {answer: {type: 'number'}}}});
const c = await agent('forget it', {schema: {type: 'object'}});
const d = await agent('y', {schema: 'not a schema'});
return [a.ok, b, c, d.error];`});
  assert.match(text, /completed — 1\/4 agents ok/);
  assert.match(text, /- \[agent 1\] failed: model must be "provider\/modelId", not "nope"/);
  assert.deepEqual(host.started, ['record it\n\nGive your result by calling `structured_output` once, as your last action.', 'forget it\n\nGive your result by calling `structured_output` once, as your last action.']);
  const [plain, recorded, forgot, refused] = JSON.parse(readFileSync(path.join(home, 'tmp/workflows', details.runId, 'result.json'), 'utf8')).result;
  assert.deepEqual([plain, recorded.ok, recorded.structured], [false, true, {answer: 42}]);
  assert.deepEqual([forgot.ok, forgot.output.startsWith('Noted: forget it'), forgot.error], [false, true, 'The agent completed the turn without submitting a result through structured_output.']);
  assert.equal(refused, 'schema must be a JSON Schema object.');
});

test('a run stopped part way stops its children and says so', async () => {
  const host = hostOf({hang: true}), stop = new AbortController();
  const running = runWorkflow(host, {script: "await agent('wait');\nreturn 1;"}, stop.signal);
  await new Promise(resolve => setTimeout(resolve, 100));
  stop.abort();
  const {text} = await running;
  assert.deepEqual(host.stopped, ['child-1']);
  assert.match(text, /^Workflow wf-[0-9a-f]{8} interrupted .*\nRun dir: .*\nError: The workflow was stopped\./);
});

test('a versioned workflow reuses completed steps and reconciles exactly one reserved child after interruption', async () => {
  const checkpointDirectory = path.join(home, 'checkpoint-test');
  const first = hostOf(), interrupted = new AbortController();
  const running = Promise.withResolvers(), uncertain = Promise.withResolvers(), launched = [], restored = [];
  const input = {checkpoint: {key: 'reproduce-test-review', version: 1}, args: {branch: 'main', CI: true}, script: `
    const reproduced = await agent('Reproduce', {id: 'reproduce'});
    if (!reproduced.ok) return reproduced;
    const tested = await agent('Run checks: ' + reproduced.output, {id: 'test'});
    if (!tested.ok) return tested;
    return await agent('Review: ' + tested.output, {id: 'review'});
  `};
  const result = (taskId, output) => ({taskId, status: 'idle', selectionSource: 'inherit', model: {}, result: output});
  Object.assign(first, {checkpointDirectory, async recover() { return undefined; },
    async start({taskId, prompt}) {
      launched.push({taskId, prompt});
      return taskId;
    },
    async settle(taskId) {
      if (launched[0].taskId === taskId) return result(taskId, 'Confirmed the issue');
      running.resolve();
      return uncertain.promise;
    },
    async stop() { uncertain.resolve({status: 'interrupted', result: ''}); },
  });
  const original = runWorkflow(first, input, interrupted.signal);
  await running.promise;
  interrupted.abort();
  const stopped = await original;
  assert.equal(stopped.details.status, 'interrupted');
  assert.equal(launched.length, 2);

  const resumed = hostOf();
  Object.assign(resumed, {checkpointDirectory, async recover({taskId}) {
    restored.push(taskId);
    return undefined;
  }, async start() { assert.fail('an unverified action must never start again'); }});
  const paused = await runWorkflow(resumed, input);
  assert.equal(paused.details.status, 'paused');
  assert.match(paused.text, /Review checkpoint step “test”/);
  assert.deepEqual(restored, [launched[1].taskId]);

  resumed.recover = async ({taskId}) => {
    assert.equal(taskId, launched[1].taskId);
    return result(taskId, 'All tests passed');
  };
  resumed.start = async ({taskId, prompt}) => { restored.push(prompt); return taskId; };
  resumed.settle = async taskId => result(taskId, 'Ready');
  const finished = await runWorkflow(resumed, {...input, args: {CI: true, branch: 'main'}});
  assert.equal(finished.details.runId, stopped.details.runId);
  assert.equal(finished.details.status, 'completed');
  assert.deepEqual(restored, [launched[1].taskId, 'Review: All tests passed']);
  assert.deepEqual(await runWorkflow(resumed, input), finished);
  await assert.rejects(runWorkflow(resumed, {...input, checkpoint: {key: input.checkpoint.key, version: 2}}), /different source or arguments/);
});

test('the daemon starts a saved background workflow on the same Mac after startup recovery', {timeout: 25_000}, async () => {
  const fixture = await startTestDaemon({start: {detectAgentClis: async () => ({directories: [], providers: []})}});
  let restarted;
  try {
    const api = await fixture.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
    const chat = await caller.sessions.create({accountId: 0, harnessId: 'coder', runtimeConfig: {workingDirs: [fixture.home]}});
    const {checkpointWorkflow} = await import('../src/engine/workflow-checkpoint.ts');
    const original = fixture.running.daemon;
    const input = {checkpoint: {key: 'workflow-restart-test', version: 2}, script: 'return args.expected;', args: {expected: 'Resumed on this Mac'}};
    const directory = path.join(original.data.paths.accountRoot(0), 'workflow-checkpoints', chat.id);
    const receipt = checkpointWorkflow({directory, write: work => work()}, input);
    assert.equal(receipt.acquire(), true);
    receipt.release();
    original.data.stateDb(0).$client.prepare('UPDATE sessions SET tool_state = ? WHERE id = ?')
      .run(JSON.stringify({coder: {workflows: {[receipt.runId]: {background: true, taskIds: [], checkpoint: input.checkpoint}}}}), chat.id);
    const result = path.join(original.data.paths.accountTaskRoot(0), 'sessions', chat.id, 'tmp', 'workflows', receipt.runId, 'result.json');
    await original.shutdown('test restart');
    restarted = await fixture.bundle.startDaemon(original.config, {
      keys: fixture.bundle.staticKeys([fixture.publicKey.export({type: 'spki', format: 'pem'})]),
      logger: fixture.bundle.createLogger({console: false, write() {}}), stageLog() {}, nativeStandIn: true, tabReconciliation: false, contextAwarenessPasses: false,
      httpFetch: globalThis.fetch, detectAgentClis: async () => ({directories: [], providers: []}),
    });
    await restarted.lifecycle;
    for (let attempt = 0; attempt < 400 && !existsSync(result); attempt++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(JSON.parse(readFileSync(result, 'utf8')).result, input.args.expected);
    const row = JSON.parse(readFileSync(path.join(directory, receipt.runId + '.json'), 'utf8'));
    assert.equal(row.result.details.status, 'completed');
  } finally {
    await restarted?.daemon.shutdown('test complete');
    await fixture.close();
  }
});

test('a background run answers at once and reports when it ends', async () => {
  const host = hostOf({delayMs: 20});
  const {text, details} = await runWorkflow(host, {script: "return (await agent('later')).output;", background: true});
  assert.match(text, /^Workflow launched in background \(run wf-[0-9a-f]{8}\)\./);
  assert.equal(details.background, true);
  await host.tracked[0].done;
  assert.equal(host.notified.length, 1);
  assert.match(host.notified[0].text, /completed — 1\/1 agents ok[\s\S]*Result:\nNoted: later$/);
});

test('a child asked for a schema gets structured_output with that schema as it is; it records the value and ends the run', async () => {
  const {chatToolset} = await import(new URL('../src/engine/toolset.ts', import.meta.url).href);
  const {STRUCTURED_OUTPUT_DESCRIPTION} = await import(new URL('../src/prompts/tools.ts', import.meta.url).href);
  const schema = {type: 'object', properties: {answer: {type: 'number'}}, required: ['answer']}, saved = [];
  const host = {controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task'), accountRoot: path.join(home, 'task/u/0'), saveToolState: changed => saved.push(changed)};
  const child = chatToolset({id: 'child-1', cwd: home, parentId: 'parent', permissionMode: 'full-access', trigger: {type: 'subagent', structuredSchema: schema}}, host);
  const tool = child.tools.find(candidate => candidate.name === 'structured_output');
  assert.deepEqual([tool.parameters, tool.description, tool.label], [schema, STRUCTURED_OUTPUT_DESCRIPTION, 'Structured Output']);
  const result = await tool.execute('call-1', {answer: 42});
  assert.deepEqual([result.content[0].text, result.details, result.terminate, saved], ['Recorded structured result.', {answer: 42}, true, [{structured: {value: {answer: 42}}}]]);
  assert.ok(!chatToolset({id: 'other', cwd: home, permissionMode: 'full-access'}, host).names.includes('structured_output'), 'only a child asked for one');
});

/** A host whose children each wait on the approvals listed for them (`{requestId, scope}`), one after another, before they answer. */
function approvingHost(asks, {verdicts = {}, deliver = () => true} = {}) {
  const host = hostOf({hang: true}), state = new Map(), asked = [], open = [];
  const next = id => {
    const entry = state.get(id), request = entry.left.shift();
    return request ? {status: 'suspended', result: '', pendingApproval: {requestId: request.requestId, toolCallId: `call-${request.requestId}`, scope: request.scope ?? {type: 'tool', tool: 'bash'}}}
      : {status: 'idle', result: `done after ${entry.verdicts.join(',') || 'nothing'}`};
  };
  return Object.assign(host, {
    asked, open,
    async start({label}) {
      const id = `child-${state.size + 1}`;
      state.set(id, {left: [...asks[label] ?? []], verdicts: [], current: undefined});
      return id;
    },
    async settle(id) {
      const entry = state.get(id);
      entry.current ??= next(id);
      return {taskId: id, model: {}, selectionSource: 'inherit', ...entry.current};
    },
    async stop(id) { host.stopped.push(id); },
    /** The agent server's part, as namespaces/agent-server.ts has it: ask through the chat, send the verdict down. */
    async approval(taskId, pending, {ask, signal}) {
      asked.push({taskId, requestId: pending.requestId, foreground: !!ask});
      open.push(pending.requestId);
      const given = ask ? await ask({scope: pending.scope, source: {taskId, requestId: pending.requestId}}, signal).catch(error => ({verdict: `refused: ${error.message}`})) : {verdict: verdicts[pending.requestId] ?? 'allow'};
      open.splice(open.indexOf(pending.requestId), 1);
      if (!deliver(pending.requestId)) return;
      const entry = state.get(taskId);
      entry.verdicts.push(given?.verdict);
      entry.current = undefined;
    },
  });
}

test('a child\'s approval is asked through the chat, one card at a time, and the child goes on with each answer (12.5, 12.7)', async () => {
  const host = approvingHost({a: [{requestId: 'r1'}, {requestId: 'r2'}], b: [{requestId: 'r3'}]}), cards = [];
  let most = 0;
  const ask = async (request, signal) => {
    most = Math.max(most, host.open.length);
    cards.push(request);
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(signal.aborted, false);
    return {verdict: request.source.requestId === 'r2' ? 'deny' : 'allow'};
  };
  const {text, details} = await runWorkflow(host, {script: 'return (await parallel([() => agent("x", {label: "a"}), () => agent("y", {label: "b"})])).map(r => r.output);', ask});
  assert.match(text, /completed — 2\/2 agents ok/);
  assert.deepEqual(JSON.parse(readFileSync(path.join(details.runDir, 'result.json'), 'utf8')).result, ['done after allow,deny', 'done after allow']);
  assert.equal(most, 1, 'the chat waits on one answer at a time');
  // The card is the child's own request, named as its: the parent's suspension of 12.5.
  assert.deepEqual(cards.map(card => [card.source.taskId, card.source.requestId, card.scope.tool]).sort(), [['child-1', 'r1', 'bash'], ['child-1', 'r2', 'bash'], ['child-2', 'r3', 'bash']]);
  assert.deepEqual(host.stopped, []);
});

test('a background run raises no card of its own; an approval that reaches nobody ends the child, and so does a question', async () => {
  const background = approvingHost({a: [{requestId: 'r1'}]}, {verdicts: {r1: 'deny'}});
  await runWorkflow(background, {script: 'return (await agent("x", {label: "a"})).output;', background: true, ask: async () => assert.fail('a background run has no call to ask from')});
  await background.tracked[0].done;
  assert.deepEqual(background.asked, [{taskId: 'child-1', requestId: 'r1', foreground: false}]);
  assert.match(background.notified[0].text, /Result:\ndone after deny$/);

  const lost = approvingHost({a: [{requestId: 'r1'}]}, {deliver: () => false});
  const unanswered = await runWorkflow(lost, {script: 'return await agent("x", {label: "a"});', ask: async () => ({verdict: 'allow'})});
  assert.match(unanswered.text, /- \[a\] failed: It needed an approval, and the answer did not reach it\./);
  assert.deepEqual([lost.asked.length, lost.stopped], [1, ['child-1']], 'asked once, then stopped');

  const question = hostOf({hang: true});
  question.settle = async id => ({taskId: id, model: {}, selectionSource: 'inherit', status: 'suspended', result: ''});
  const asked = await runWorkflow(question, {script: 'return await agent("x", {label: "q"});'});
  assert.match(asked.text, /- \[q\] failed: It stopped to ask the user something other than an approval/);
  assert.deepEqual(question.stopped, ['child-1']);
});

test('a card still open when the run ends is dismissed with it', async () => {
  const host = approvingHost({a: [{requestId: 'r1'}]}), carded = Promise.withResolvers(), start = host.start;
  let dismissed;
  const ask = (request, signal) => new Promise((resolve, reject) => {
    carded.resolve();
    signal.addEventListener('abort', () => { dismissed = signal.reason.message; reject(signal.reason); }, {once: true});
  });
  // The script does not wait for its first agent, so the run ends with that one's card asked.
  host.start = async input => { if (input.label === 'b') await carded.promise; return start(input); };
  const {text} = await runWorkflow(host, {script: 'agent("x", {label: "a"}); return (await agent("y", {label: "b"})).output;', ask});
  assert.match(text, /completed/);
  assert.equal(dismissed, 'The workflow ended before this was answered.');
});

test('the relay\'s rules: the verdict goes down, never "always"; a chat gone, stopped or Read only refuses; a background run tells its chat', async () => {
  const {createSubagents} = await import(new URL('../src/engine/subagents.ts', import.meta.url).href);
  const chats = new Map(), listeners = new Set(), sent = [], told = [];
  const change = (id, fields) => { Object.assign(chats.get(id), fields); for (const listener of listeners) listener(0, id); };
  const subagents = createSubagents({
    store: {get: (account, id) => chats.get(id), insert() {}, update() {}, listAllMessageRows: async () => [], appendMessage() {}},
    run: async () => {}, steerOrQueue: async (account, id, message) => void told.push([id, message.kind, message.metadata]),
    // The child's session: an answer ends its wait.
    loaded: async (account, id) => ({resolveSuspension: (toolCallId, response, suspensionId) => { sent.push([id, toolCallId, suspensionId, response]); change(id, {status: 'running', suspension: null}); }}),
    resolve: async () => undefined, category: () => undefined, listModels: async () => [], places: {controlHome: home, taskHome: home, accountRoot: () => home},
    onChatChange: listener => (listeners.add(listener), () => listeners.delete(listener)),
  });
  const waiting = (scope = {type: 'tool', tool: 'bash'}) => {
    chats.set('child', {id: 'child', title: 'Tests', parentId: 'parent', status: 'suspended', suspension: {id: 'r1', kind: 'approval', toolCallId: 'x1', request: {scope}}});
    sent.length = told.length = 0;
  };
  const signal = new AbortController().signal, cards = [];
  const ask = verdict => async request => (cards.push(request), verdict);
  chats.set('parent', {id: 'parent', permissionMode: 'guard'});

  waiting();
  await subagents.relayApproval(0, 'parent', 'child', 'r1', {ask: ask({verdict: 'allow', always: true}), signal});
  assert.deepEqual(cards, [{scope: {type: 'tool', tool: 'bash'}, source: {taskId: 'child', requestId: 'r1'}}], 'the child\'s own request, named as its');
  assert.deepEqual(sent, [['child', 'x1', 'r1', {verdict: 'allow'}]]);

  // The chat was stopped while its card was asked: the card's rejection refuses.
  waiting();
  await subagents.relayApproval(0, 'parent', 'child', 'r1', {ask: async () => { throw new Error('The chat is not running.'); }, signal});
  assert.deepEqual(sent, [['child', 'x1', 'r1', {verdict: 'deny'}]]);

  // Read only now: nothing but a read is asked for a child.
  chats.get('parent').permissionMode = 'read-only';
  cards.length = 0;
  waiting();
  await subagents.relayApproval(0, 'parent', 'child', 'r1', {ask: ask({verdict: 'allow'}), signal});
  assert.deepEqual([cards, sent], [[], [['child', 'x1', 'r1', {verdict: 'deny'}]]]);
  waiting({type: 'file', mode: 'read', path: '/elsewhere/notes.txt'});
  await subagents.relayApproval(0, 'parent', 'child', 'r1', {ask: ask({verdict: 'allow'}), signal});
  assert.deepEqual([cards.length, sent[0][3]], [1, {verdict: 'allow'}]);

  // The chat deleted.
  chats.delete('parent');
  waiting();
  await subagents.relayApproval(0, 'parent', 'child', 'r1', {ask: ask({verdict: 'allow'}), signal});
  assert.deepEqual(sent, [['child', 'x1', 'r1', {verdict: 'deny'}]]);

  // A background run: its chat is told (12.5), and the relay waits for the child's answer, which request_approval sends.
  chats.set('parent', {id: 'parent', permissionMode: 'guard'});
  waiting();
  let done = false;
  const relayed = subagents.relayApproval(0, 'parent', 'child', 'r1', {signal}).then(() => { done = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([told.map(([id, kind, metadata]) => [id, kind, metadata.taskId, metadata.requestId, metadata.mode]), done], [[['parent', 'subagent_approval', 'child', 'r1', 'wakeup']], false]);
  const held = subagents.pendingApproval(0, 'parent', 'child', 'r1');
  await subagents.forwardVerdict(0, 'child', held.toolCallId, held.id, 'allow');
  await relayed;
  assert.equal(done, true);
  // A request that is no longer the child's asks nothing.
  await subagents.relayApproval(0, 'parent', 'child', 'r1', {ask: () => assert.fail('nothing to ask'), signal});
});
