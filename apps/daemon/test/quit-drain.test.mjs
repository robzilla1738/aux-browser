// Quitting Aux with chats still loaded. The browser asks its daemon to drain only after its own main
// loop has ended, when Chromium refuses every extension function with "The browser is shutting down."; candidate 641's
// first quit had three chats holding a browser task, each closure was refused that way, and the drain ended incomplete
// ("background.failed Aux agent sessions did not settle", then budget.exhausted 15 s later). A chat that ran a subagent
// and is idle, a chat holding a browser task, and a live Computer Use helper all settle inside the drain.
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {REPO, loadBundle, startTestDaemon, tempHome} from './helpers.mjs';
import {standInBrowser} from './browser-standin.mjs';

const cases = await import('./sample-model.mjs');
const QUITTING = 'The browser is shutting down.';
const chunk = (delta, finish = null) => `data: ${JSON.stringify({id: 'c', object: 'chat.completion.chunk', created: 1, model: 'fixture-model', choices: [{index: 0, delta, finish_reason: finish}]})}\n\n`;
/** The fixture model: each request answers the next scripted step, a tool call or the closing text. */
const scripted = steps => {
  let turn = 0;
  return async url => {
    assert.equal(String(url), 'http://fixture.invalid/v1/chat/completions', 'synthetic model only');
    const step = steps[turn++];
    const events = step?.tool
      ? [chunk({role: 'assistant', tool_calls: [{index: 0, id: `call_${turn}`, type: 'function', function: {name: step.tool, arguments: JSON.stringify(step.args)}}]}), chunk({}, 'tool_calls')]
      : [chunk({role: 'assistant', content: step?.text ?? 'Done.'}), chunk({}, 'stop')];
    return new Response([...events, 'data: [DONE]\n\n'].join(''), {status: 200, headers: {'content-type': 'text/event-stream'}});
  };
};
const unclean = stages => stages.filter(line => /\.failed|budget\.exhausted/.test(line));

test('a chat that ran a subagent and is idle settles at shutdown', {timeout: 30_000}, async () => {
  const server = await startTestDaemon(), api = await server.running.api(), realFetch = globalThis.fetch;
  const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});
  writeFileSync(path.join(server.home, 'control/u/0/models.json'), JSON.stringify(cases.SESSION_MODELS_JSON));
  globalThis.fetch = scripted([{tool: 'subagent', args: {action: 'spawn', description: 'Pick a crop', prompt: 'Name one crop for spring.'}}, {text: 'Peas.'}, {text: 'Peas it is.'}]);
  try {
    const chat = await caller.sessions.createAndPrompt({accountId: 0, title: 'Parent', model: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false},
      message: {role: 'user', content: [{type: 'text', text: 'Ask a subagent.'}], timestamp: Date.now()}});
    const id = chat.session?.id ?? chat.id, {lifecycle} = server.running.daemon;
    await lifecycle.waitForIdle(0, id);
    const rows = (await lifecycle.sessions.listAllMessageRows(0, id)).map(row => row.msg), spawned = rows.find(row => row.role === 'toolResult' && row.toolName === 'subagent');
    assert.equal(spawned?.isError, false, JSON.stringify(spawned?.content));
    await lifecycle.waitForIdle(0, spawned.details.taskId);
    const started = Date.now();
    await server.running.daemon.shutdown('test');
    assert.deepEqual(unclean(server.stages), []);
    assert.ok(server.stages.includes('[Aux shutdown stage] daemon.exit'), server.stages.join('\n'));
    assert.ok(Date.now() - started < 5000, 'settled, not waited out');
  } finally {
    globalThis.fetch = realFetch;
    await server.close();
  }
});

test('a turn running when Aux quits ends with a record that Aux quit, its finished row and a shutdown reason', {timeout: 30_000}, async () => {
  const made = tempHome(), realFetch = globalThis.fetch;
  let server = await startTestDaemon({home: made.home});
  try {
    const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});
    writeFileSync(path.join(server.home, 'control/u/0/models.json'), JSON.stringify(cases.SESSION_MODELS_JSON));
    globalThis.fetch = scripted([{tool: 'bash', args: {command: 'sleep 30', title: 'Wait'}}, {text: 'Done.'}]);
    const chat = await caller.sessions.createAndPrompt({accountId: 0, title: 'Waits', model: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false},
      message: {role: 'user', content: 'Wait a while.', timestamp: Date.now()}});
    const id = chat.session?.id ?? chat.id, rows = async () => (await server.running.daemon.lifecycle.sessions.listAllMessageRows(0, id)).map(row => row.msg);
    for (let tries = 0; tries < 100 && !(await rows()).some(row => row.role === 'assistant' && row.stopReason === 'toolUse'); tries++) await new Promise(resolve => setTimeout(resolve, 100));
    await server.running.daemon.shutdown('test');
    server = await startTestDaemon({home: made.home});
    const after = await rows(), turnId = after.find(row => row.role === 'turn-lifecycle' && row.event === 'started')?.turnId;
    const end = after.slice(after.findLastIndex(row => row.role === 'assistant'));
    assert.deepEqual(end.map(row => [row.role, row.stopReason ?? row.event, row.errorMessage ?? row.turnId]),
      [['assistant', 'aborted', 'Aux quit while this task was running.'], ['turn-lifecycle', 'finished', turnId]]);
    const turn = server.running.daemon.lifecycle.sessions.getLatestTurn(0, id);
    assert.deepEqual([!!turn.finishedAt, turn.abortReason], [true, {kind: 'shutdown'}]);
    assert.equal(server.running.daemon.lifecycle.sessions.get(0, id).status, 'aborted');
  } finally {
    globalThis.fetch = realFetch;
    await server.close();
    made.remove();
  }
});

test('a chat a quit left aborted with its turn open is closed at its next load, once', {timeout: 30_000}, async () => {
  const server = await startTestDaemon(), realFetch = globalThis.fetch;
  try {
    const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});
    writeFileSync(path.join(server.home, 'control/u/0/models.json'), JSON.stringify(cases.SESSION_MODELS_JSON));
    const store = server.running.daemon.lifecycle.sessions;
    const chat = await caller.sessions.create({accountId: 0, title: 'Cut off', model: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false}});
    const turnId = 'turn-cut-off', at = Date.now() - 60_000;
    for (const row of [{role: 'turn-lifecycle', event: 'started', turnId, timestamp: at},
      {role: 'user', content: [{type: 'text', text: 'Run sleep 25.'}], timestamp: at + 1},
      {role: 'assistant', content: [{type: 'toolCall', id: 'call_1', name: 'bash', arguments: {command: 'sleep 25'}}], api: 'openai-completions', provider: cases.SESSION_MODEL.provider, model: cases.SESSION_MODEL.modelId, usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}}, stopReason: 'toolUse', timestamp: at + 2},
      {role: 'toolResult', toolCallId: 'call_1', toolName: 'bash', content: [{type: 'text', text: 'This operation was aborted'}], isError: true, timestamp: at + 3}]) await store.appendMessage(0, chat.id, row);
    store.update(0, chat.id, {status: 'aborted'});
    globalThis.fetch = scripted([{text: 'Again.'}]);
    await caller.sessions.queue({accountId: 0, sessionId: chat.id, prompt: 'Go on.'});
    await server.running.daemon.lifecycle.waitForIdle(0, chat.id);
    const rows = (await store.listAllMessageRows(0, chat.id)).map(row => row.msg), from = rows.findIndex(row => row.role === 'toolResult');
    assert.deepEqual(rows.slice(from + 1, from + 4).map(row => [row.role, row.stopReason ?? row.event, row.errorMessage ?? row.turnId]),
      [['assistant', 'aborted', 'Aux quit while this task was running.'], ['turn-lifecycle', 'finished', turnId], ['turn-lifecycle', 'started', rows[from + 3]?.turnId]]);
    assert.equal(rows.filter(row => row.errorMessage === 'Aux quit while this task was running.').length, 1, 'closed once');
    const closed = store.listTurnOverviews(0, chat.id).turns.find(turn => turn.id === turnId);
    assert.deepEqual([closed?.status, closed?.abortReason], ['interrupted', {kind: 'shutdown'}]);
  } finally {
    globalThis.fetch = realFetch;
    await server.close();
  }
});

test('a chat holding a browser task settles when the quitting browser refuses its closure', {timeout: 30_000}, async () => {
  let server;
  const selectedSessions = {capture: (accountId, chatId) => ({assertCurrent() {}, get taskDir() { return `${server.home}/task/u/${accountId}/sessions/${chatId}`; }})};
  server = await startTestDaemon({start: {selectedSessions}});
  const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});
  const browser = standInBrowser(), answer = browser.answer, realFetch = globalThis.fetch;
  let quitting = false, refused = 0, last = Date.now();
  // The quitting browser: every command the worker is asked fails with Chromium's own refusal.
  browser.answer = async command => {
    last = Date.now();
    if (quitting) {
      if (command.params?.command?.method === 'Aux.debuggerCloseTask') refused++;
      throw new Error(QUITTING);
    }
    return answer(command);
  };
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  await browser.connect(server, await server.token());
  writeFileSync(path.join(server.home, 'control/u/0/models.json'), JSON.stringify(cases.SESSION_MODELS_JSON));
  globalThis.fetch = scripted([{tool: 'repl', args: {title: 'Open a page', code: 'page = await openTab("https://fixtures.test/short.html"); console.log(await page.title())'}}, {text: 'Done.'}]);
  try {
    const chat = await caller.sessions.createAndPrompt({accountId: 0, title: 'Browses', trigger: {type: 'user', source: 'remix'}, model: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false},
      browserBinding: {profileId: 'Default', browserMode: 'default', windowId: 7}, message: {role: 'user', content: 'Open the page.', timestamp: Date.now()}});
    const {lifecycle} = server.running.daemon;
    await lifecycle.waitForIdle(0, chat.id);
    const result = (await lifecycle.sessions.listAllMessageRows(0, chat.id)).map(row => row.msg).findLast(row => row.role === 'toolResult');
    assert.equal(result?.isError, false, JSON.stringify(result?.content));
    // The chat is idle, as 641's were: what follows a finished turn (its notification) has been sent.
    while (Date.now() - last < 500) await new Promise(resolve => setTimeout(resolve, 50));
    quitting = true;
    const started = Date.now();
    await server.running.daemon.shutdown('test');
    assert.equal(refused, 1, 'the chat still held its browser task, and its closure met the quitting browser');
    assert.deepEqual(unclean(server.stages), [], JSON.stringify(server.lines.filter(line => line.lvl !== 'info' && line.lvl !== 'debug')));
    assert.ok(server.stages.includes('[Aux shutdown stage] daemon.exit'), server.stages.join('\n'));
    assert.ok(!server.lines.some(line => /Shutdown remains incomplete/.test(line.msg)), 'the native owner is not retained');
    assert.ok(Date.now() - started < 5000, 'settled, not waited out');
  } finally {
    globalThis.fetch = realFetch;
    browser.close();
    await server.close();
  }
});

test('only the browser\'s own quitting refusal closes a task; any other closure failure is untracked work, and the drain names it', {timeout: 30_000}, async () => {
  const bundle = await loadBundle(), {createBoundCdp} = await bundle.loadBrowser();
  const bridgeThat = message => ({
    async runCommand({method}) {
      if (method === 'Aux.getBrowserActionContext') return {accountId: 0, profileId: 'Default', windowId: 7};
      if (method === 'Aux.debuggerAttach') return {sessionId: 'S1'};
      throw new Error(message);
    },
    listConnectedProfiles: () => [{profileId: 'Default', connectionId: 'c1'}],
    onBrowserActionEvent: () => () => {},
  });
  let untracked = 0;
  const quit = await createBoundCdp({bridge: bridgeThat(QUITTING), accountId: 0, profileId: 'Default', chatId: 'a', windowId: 7, noteUntracked: () => untracked++});
  await quit.send('Target.attachToTarget', {targetId: 'T1', flatten: true});
  assert.deepEqual(await quit.close(), {closed: true});
  assert.equal(untracked, 0);
  await assert.rejects(quit.send('Target.getTargets'), {message: 'The browser task is closed.'});
  const failed = await createBoundCdp({bridge: bridgeThat('The debugger could not be detached.'), accountId: 0, profileId: 'Default', chatId: 'b', windowId: 7, noteUntracked: () => untracked++});
  await assert.rejects(failed.close(), {message: 'The debugger could not be detached.'});
  assert.equal(untracked, 1);
  // The drain log names what failed inside a group.
  const exits = [], server = await startTestDaemon({start: {exit: status => exits.push(status), shutdownBudgetMs: 60}});
  server.running.daemon.onStop('background', () => { throw new AggregateError([new Error('The debugger could not be detached.')], 'Aux agent sessions did not settle'); });
  await server.running.daemon.shutdown('test');
  assert.ok(server.stages.includes('[Aux shutdown stage] background.failed Aux agent sessions did not settle: The debugger could not be detached.'), server.stages.join('\n'));
  // What the native host's exit would have ended.
  for (const deadline = Date.now() + 5000; !exits.length && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 5));
  await server.running.sockets.close();
  server.running.server.closeAllConnections();
  await new Promise(resolve => server.running.server.close(resolve));
});

// 642's first quit: a notification the worker never answered (it was waiting on macOS's permission question) timed out as
// "Browser action settlement timed out: Aux.runBoundBrowserAction" 91 s before the quit, and that old failure alone made the
// drain unclean (broker.failed with operations: 0, then budget.exhausted). An unanswered action is the caller's failure at
// once and the boundary's held operation until the browser answers late or its connection ends; it is never a failure
// kept for the daemon's life.
const silentBrowser = async () => {
  const server = await startTestDaemon(), browser = standInBrowser(), answer = browser.answer, asked = [];
  let silent = () => false;
  browser.answer = command => {
    const inner = command.params?.command?.method ?? command.method;
    asked.push(inner);
    return silent(inner) ? new Promise(() => {}) : answer(command);
  };
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  await browser.connect(server, await server.token());
  return {server, browser, asked, bridge: server.running.daemon.bridge, route: {accountId: 0, profileId: 'Default', browserMode: 'default', windowId: 7}, silence: when => { silent = when; }};
};
const cleanQuit = async (server, limitMs) => {
  const started = Date.now();
  await server.running.daemon.shutdown('test');
  assert.deepEqual(unclean(server.stages), [], server.stages.join('\n'));
  assert.ok(server.stages.includes('[Aux shutdown stage] daemon.exit'), server.stages.join('\n'));
  assert.ok(Date.now() - started < limitMs, `settled in ${Date.now() - started} ms, not waited out`);
};

test('a notification the browser never answered fails its caller and leaves a later quit clean', {timeout: 30_000}, async t => {
  const {server, browser, bridge, route, silence, asked} = await silentBrowser();
  silence(method => method === 'Aux.showNotification');
  try {
    // The cancel's 5 s grace passes on a mocked clock: the command's own 40 ms, then the grace, once the browser has it.
    t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: Date.now()});
    const started = Date.now();
    const settled = assert.rejects(bridge.runCommand({method: 'Aux.showNotification', params: {title: 'Done', message: 'Peas.'}}, route, {timeoutMs: 40}), {message: 'Browser action settlement timed out: Aux.runBoundBrowserAction'});
    while (!asked.includes('Aux.showNotification')) await new Promise(setImmediate);
    t.mock.timers.tick(40);
    t.mock.timers.tick(5000);
    await settled;
    assert.ok(Date.now() - started > 4000, 'the cancel was given its grace before the caller was told');
    t.mock.timers.reset();
    // The browser still answers everything else, and the chat's work goes on.
    assert.deepEqual(await bridge.runCommand({method: 'Aux.listTabs', params: {accountId: 0}}, route), {items: []});
    await cleanQuit(server, 3000);
  } finally {
    browser.close();
    await server.close();
  }
});

test('an unanswered action is held until the browser answers late, and a quit meanwhile ends it with its connection', {timeout: 30_000}, async t => {
  const {server, browser, bridge, route} = await silentBrowser();
  // The worker's late answer to a command the daemon gave up on: sent by hand, as the stand-in answers only once.
  let late;
  const answer = browser.answer;
  browser.answer = command => command.params?.command?.method === 'Aux.playNotificationSound' ? new Promise(resolve => { late = resolve; }) : answer(command);
  const counts = [];
  try {
    // The cancel's 5 s grace passes on a mocked clock, once the browser has the command.
    t.mock.timers.enable({apis: ['setTimeout']});
    const settled = assert.rejects(bridge.runCommand({method: 'Aux.playNotificationSound', params: {sound: 'success'}}, route, {timeoutMs: 40}), /settlement timed out/);
    while (!late) await new Promise(setImmediate);
    t.mock.timers.tick(40);
    t.mock.timers.tick(5000);
    await settled;
    t.mock.timers.reset();
    const instance = await bridge.instance();
    assert.equal(instance.unanswered.size, 1, 'held, not forgotten');
    late({ok: true});
    for (const deadline = Date.now() + 2000; instance.unanswered.size && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 10));
    counts.push(instance.unanswered.size);
    assert.deepEqual(counts, [0], 'the late answer ended it');
    await cleanQuit(server, 3000);
  } finally {
    browser.close();
    await server.close();
  }
});

test('a browser that goes silent at quit is not waited for: commands in flight and sent during the stop settle with its connection', {timeout: 30_000}, async () => {
  const {server, browser, bridge, route, silence, asked} = await silentBrowser();
  try {
    // One action in flight when the quit begins, and one a stop sends after it began: neither is ever answered.
    silence(method => method !== 'Aux.getBrowserActionContext');
    const inFlight = bridge.runCommand({method: 'Aux.listTabs', params: {accountId: 0}}, route).then(() => 'answered', error => error.message);
    while (!asked.includes('Aux.listTabs')) await new Promise(resolve => setTimeout(resolve, 5));
    let during;
    server.running.daemon.onStop('background', () => { during = bridge.runCommand({method: 'Aux.clearAiTabsGroup', params: {}}, route).then(() => 'answered', error => error.message); return during.then(() => {}); });
    await cleanQuit(server, 4000);
    assert.equal(await inFlight, 'extension did not answer while Aux was stopping');
    assert.equal(await during, 'extension did not answer while Aux was stopping');
  } finally {
    browser.close();
    await server.close();
  }
});

test('a task closure ends the task whatever became of its chat or its connection', async () => {
  const bundle = await loadBundle(), {createBoundCdp} = await bundle.loadBrowser();
  const sent = [];
  let connected = true, closureAnswer = () => ({closed: true}), chatRow = {createdAt: 1, browserBinding: {profileId: 'Default', windowId: 7}};
  const bridge = {
    async runCommand({method}) {
      sent.push(method);
      if (method === 'Aux.getBrowserActionContext') return {accountId: 0, profileId: 'Default', windowId: 7};
      if (method === 'Aux.debuggerAttach') return {sessionId: 'S1'};
      return closureAnswer();
    },
    listConnectedProfiles: () => connected ? [{profileId: 'Default', connectionId: 'c1'}] : [],
    onBrowserActionEvent: () => () => {},
  };
  let untracked = 0;
  const open = async chatId => {
    const task = await createBoundCdp({bridge, chat: () => chatRow, accountId: 0, profileId: 'Default', chatId, windowId: 7, noteUntracked: () => untracked++});
    await task.send('Target.attachToTarget', {targetId: 'T1', flatten: true});
    return task;
  };
  // The chat changed under the task (its browser binding): commands are refused, and the closure is still sent.
  const changed = await open('a');
  chatRow = {createdAt: 1, browserBinding: {profileId: 'Default', windowId: 9}};
  await assert.rejects(changed.send('Target.getTargets'), {message: 'The browser task\'s account, chat or route changed.'});
  assert.deepEqual(await changed.close(), {closed: true});
  assert.equal(sent.at(-1), 'Aux.debuggerCloseTask');
  // The worker's answer for a task whose profile or window changed: it closed the task itself.
  const gone = await open('b');
  closureAnswer = () => { throw new Error('The original browser task profile or window changed.'); };
  assert.deepEqual(await gone.close(), {closed: true});
  // The connection ended with pages attached (the browser is gone), before the closure and during it.
  const before = await open('c');
  connected = false;
  const asked = sent.length;
  assert.deepEqual(await before.close(), {closed: true});
  assert.equal(sent.length, asked, 'nothing is sent to a connection that is gone');
  connected = true;
  const during = await open('d');
  closureAnswer = () => { connected = false; throw new Error('extension disconnected'); };
  assert.deepEqual(await during.close(), {closed: true});
  assert.equal(untracked, 0);
  await assert.rejects(during.send('Target.getTargets'), {message: 'The browser task is closed.'});
});

test('a live Computer Use helper is closed and its exit waited for by the computer-use stop', async () => {
  const {computerUseFactory, createComputerUseBridge} = await import(new URL('../src/computer/bridge.ts', import.meta.url).href);
  const binding = {}, handles = [];
  const frozen = (name, value) => Object.defineProperty(binding, name, {value, writable: false, configurable: false, enumerable: true});
  frozen('supervisedTasksEnabled', false);
  // The native owner's close: the helper is signalled, and its `close` event comes only once it is reaped.
  frozen('createAccountComputerUseProcess', (_accountId, _expected, callback) => {
    const handle = {closed: false, reaped: false, write() {}, endInput() {}, kill() {}, close() { this.closed = true; setTimeout(() => { this.reaped = true; callback('close', {code: null, signal: 'SIGTERM'}); }, 50); }};
    handles.push(handle);
    return handle;
  });
  const bridge = createComputerUseBridge({factory: () => computerUseFactory(binding, 'darwin'),
    accounts: {getAccount: () => ({id: 0, createdAt: 100}), getAll: () => ({profileAccountBindings: {Default: {accountId: 0, profileId: 'Default', profileIndex: 0, profilePath: '/x/Default'}}})},
    isInstallationAccount: () => true, selectedIdentity: (accountId, profileId) => ({accountId, profileId}), externalOwner: () => ({suspended: false, epoch: 1}), guard: () => ({assert() {}, dispose() {}})});
  const helper = bridge.process(bridge.identity({id: 0, createdAt: 100}), 'actuator');
  handles[0].callback?.('spawn', 4242);
  const exits = [];
  helper.on('exit', (code, signal) => exits.push([code, signal]));
  await bridge.closeAll();
  assert.deepEqual([handles[0].closed, handles[0].reaped, exits], [true, true, [[null, 'SIGTERM']]]);
});
