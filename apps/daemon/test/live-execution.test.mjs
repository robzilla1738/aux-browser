import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {setImmediate as tick} from 'node:timers/promises';
import {test} from 'node:test';
import {createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {ChatSession, memoryChatStore} from '../src/engine/session.ts';
import {checkLiveHighlight, highlightOptions, withLiveHighlights} from '../src/browser/live-highlight.ts';
import {liveExecution} from '../src/computer/live-execution.ts';
import {cursorGlides, liveCursor} from '../src/computer/live-cursor.ts';
import {openLivePanel} from '../src/computer/live-panel.ts';
import {liveBatchStep, liveStep, NO_MATCH} from '../src/computer/live-actions.ts';
import {findControls, withExactLabel} from '../../../vendor/aux-daemon/computer/mac-view.mjs';

const target = {bundleId: 'dev.aux.browser', pid: 9};
const native = {bundleId: 'dev.aux.test', pid: 4, windowId: 5};
const model = {id: 'live', name: 'Live', api: 'fixture', provider: 'fixture', baseUrl: 'http://fixture.invalid',
  reasoning: false, input: ['text'], cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}, contextWindow: 200000, maxTokens: 8192};

function harness({permission = 'allow', canAct = true, cli = false, perform, browserCommand} = {}) {
  const calls = [], generations = [], checks = [];
  const {store, state} = memoryChatStore();
  const agent = new ChatSession({
    model, systemPrompt: () => 'You are Aux.', store,
    ...cli && {cli: {sessionId: 'fixture', processes: {}, access: () => 'guard'}},
    tools: [{name: 'repl', label: 'Browser', description: 'Runs a browser step.',
      parameters: {type: 'object', properties: {title: {type: 'string'}, code: {type: 'string'}}, required: ['title', 'code']},
      async execute(_id, args) {calls.push(args); return perform ? perform() : {content: [{type: 'text', text: 'OK'}]};}}],
    permit({tool}) {checks.push(tool); return permission;},
    streamFn(_model, context) {
      generations.push(context);
      const stream = createAssistantMessageEventStream();
      const message = {role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        content: [{type: 'text', text: 'The chart is on the right.'}], stopReason: 'stop',
        usage: {input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {...model.cost, total: 0}}};
      stream.push({type: 'start', partial: {...message, content: []}});
      stream.push({type: 'done', reason: 'stop', message});
      stream.end();
      return stream;
    },
  });
  const live = liveExecution({accountId: 1, sessionId: 'fixture', tabId: 'tab', browserCommand,
    server: Promise.resolve({async startRun(_account, _id, run) { void run(agent).catch(() => {}); }, async waitForIdle() {}}),
    assertCurrent() {}, assertWindow() {}, canAct: () => canAct});
  return {agent, live, checks, calls, generations, state};
}

for (const cli of [true, false]) test(`Live runs one authorized action with zero model calls then asks the selected ${cli ? 'CLI' : 'API'}`, async () => {
  const {live, calls, generations, checks, state} = harness({cli});
  const {signal} = new AbortController();
  const label = 'Click " + globalThis.x + "';
  assert.equal(await live.perform({kind: 'click', label}, target, signal), 'done');
  assert.deepEqual(checks, ['repl']);
  assert.equal(calls.length, 1);
  const source = JSON.parse(calls[0].code.match(/new RegExp\(("(?:[^"\\]|\\.)*")/)[1]);
  const exact = new RegExp(source, 'iu');
  assert.ok(exact.test(label.toUpperCase()));
  assert.ok(!exact.test(label + ' plus extra'));
  assert.ok(!exact.test('Click " globalThis!x "'));
  assert.equal(generations.length, 0);
  const receipt = state.rows.find(row => row.auxLocalAction);
  assert.deepEqual(receipt.content, [{type: 'text', text: 'Clicked the button.'}]);
  assert.ok(receipt.timestamp > state.rows.find(row => row.stopReason === 'toolUse').timestamp);
  const reply = await live.ask('Where is the chart?', target, signal, () => {});
  assert.equal(reply, 'The chart is on the right.');
  assert.match(generations[0].messages[0].content, /locator\.highlight\(\{mark: "circle"\}\)/);
  assert.equal(generations.length, 1);
  assert.equal(calls.length, 2);
  assert.match(calls[1].code, /capture: true/);
});

test('the local receipt is final at dispatch, even when the next screen question comes 102s later', async context => {
  let at = Date.now();
  context.mock.method(Date, 'now', () => at);
  const start = at;
  const {agent, state, live, generations} = harness({perform() {
    at += 700;
    return {content: [{type: 'text', text: 'ok'}]};
  }});
  const events = [];
  const unsubscribe = agent.subscribe(event => events.push(event));
  const {signal} = new AbortController();
  const compare = {kind: 'compare', request: 'choose the quickest trip for at most 45 dollars', choice: {group: 'trip', rank: 'duration', maxCents: 4500}};
  assert.equal(await live.perform(compare, target, signal), 'done');
  unsubscribe();
  assert.equal(generations.length, 0);
  const reply = state.rows.at(-2);
  assert.equal(reply.auxLocalAction, true);
  assert.deepEqual(reply.content, [{type: 'text', text: 'Clicked the fastest match.'}]);
  assert.equal(reply.usage.totalTokens, 0);
  assert.equal(reply.stopReason, 'stop');
  assert.equal(reply.completedAt - start, 700);
  assert.equal(state.rows.at(-1).event, 'finished');
  assert.equal(state.rows.at(-1).timestamp, reply.completedAt);
  assert.deepEqual(agent.messages.at(-1), reply);
  assert.deepEqual(events.findLast(event => event.type === 'message_end').message, reply);
  assert.deepEqual(events.findLast(event => event.type === 'agent_end').messages.at(-1), reply);
  at += 102_000;
  await live.ask('What is cheapest on this page?', target, signal, () => {});
  assert.equal(generations.length, 1);
  assert.deepEqual(state.rows.filter(row => row.auxLocalAction), [reply]);
  assert.equal(state.rows.filter(row => row.role === 'assistant' && row.stopReason === 'stop').length, 2);
});

test('an unmatched control never earns a success receipt or a model call inside the local turn', async () => {
  const {live, state, generations} = harness({perform: () => ({content: [{type: 'text', text: NO_MATCH}], details: {output: NO_MATCH}})});
  assert.equal(await live.perform({kind: 'click', label: 'Next'}, target, new AbortController().signal), 'unresolved');
  assert.ok(!state.rows.some(row => row.auxLocalAction));
  assert.equal(generations.length, 0);
});

test('Slipstream guidance uses only a strict mark, selected tab and active turn', async () => {
  const step = liveStep({kind: 'point', label: 'Choose Sky', mark: 'circle'}, target, 'tab');
  assert.match(step.args.code, /await target\.highlight\(\{"mark":"circle"\}\)/);
  assert.doesNotMatch(step.args.code, /\.evaluate\(|\.click\(|\.focus\(/);
  for (const options of [{mark: 'click'}, {mark: 'circle', code: 'foo'}, {mark: 'highlight', x: 1}, {}, null])
    assert.equal(highlightOptions.safeParse(options).success, false);
  let current = true;
  const continueLater = Promise.withResolvers();
  let pending;
  await withLiveHighlights('tab', () => assert.ok(current, 'cancelled'), async () => {
    checkLiveHighlight('tab');
    assert.throws(() => checkLiveHighlight('other'), /current Slipstream tab/);
    current = false;
    assert.throws(() => checkLiveHighlight('tab'), /cancelled/);
    pending = continueLater.promise.then(() => checkLiveHighlight('tab'));
  });
  continueLater.resolve();
  await assert.rejects(pending, /turn ended/);
  assert.throws(() => checkLiveHighlight('tab'), /current Slipstream tab/);
});

test('an explicit denial is final and Read only never dispatches input', async () => {
  const {signal} = new AbortController();
  const blocked = harness({permission: 'deny'});
  await assert.rejects(blocked.live.perform({kind: 'key', key: 'enter'}, target, signal), /not confirmed/);
  assert.deepEqual([blocked.checks, blocked.calls, blocked.generations], [['repl'], [], []]);
  assert.ok(!blocked.state.rows.some(row => row.auxLocalAction));
  const read = harness({canAct: false});
  assert.equal(await read.live.perform({kind: 'scroll', direction: 'top'}, target, signal), 'unresolved');
  assert.deepEqual(read.calls, []);
});

test('a pending action tells Mini about approval and Stop unwinds it before any effect', async () => {
  const {live, calls, state} = harness({permission: 'ask'});
  const controller = new AbortController(), review = Promise.withResolvers();
  const pending = live.perform({kind: 'key', key: 'enter'}, target, controller.signal, review.resolve);
  assert.equal(await review.promise, 'Review in Mini');
  controller.abort();
  await assert.rejects(pending);
  assert.deepEqual(calls, []);
  assert.ok(!state.rows.some(row => row.auxLocalAction));
});

test('Mac input requires a window and named clicks use the whole label, preserving ordinary Mac search', () => {
  assert.equal(liveStep({kind: 'click', label: 'Save'}, {pid: 4, bundleId: 'app'}), undefined);
  const step = liveStep({kind: 'click', label: 'Save'}, native);
  const button = {role: 'AXButton', title: 'Save as', actions: ['AXPress'], ref: 'b1', identifier: 'Save'};
  const view = {elements: new Map([['b1', button]])};
  assert.equal(findControls(view, {name: 'Save'}).matches.length, 1);
  assert.equal(withExactLabel(() => findControls(view, step.args)).matches.length, 0);
  button.title = 'Save';
  assert.equal(withExactLabel(() => findControls(view, step.args)).matches.length, 1);
  assert.deepEqual(liveStep({kind: 'key', key: 'enter'}, native).args, {windowId: 5, keys: ['return']});
});

test('only the dedicated Live stream can submit, run concurrently across targets, interrupt and close once', async () => {
  const writes = [], actions = [], closed = [];
  const child = Object.assign(new EventEmitter(), {stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
    auxClose: () => closed.push('child')});
  child.stdin.on('data', bytes => writes.push(JSON.parse(String(bytes))));
  const ask = Promise.withResolvers();
  let signal;
  const panel = openLivePanel(child, {async perform(action, origin) {actions.push([action, origin]); return 'done';},
    async ask(_text, _target, active) { signal = active; return ask.promise; }}, () => closed.push('panel'));
  const send = event => child.stdout.write(JSON.stringify({type: 'live', ...event}) + '\n');
  send({event: 'submit', text: 'press enter'});
  send({event: 'ready'});
  await panel.ready;
  send({type: 'health', event: 'submit', text: 'press enter'});
  send({event: 'submit', ...target, text: 'find it'});
  await tick();
  // Fast local action on another target runs immediately without killing the running ask.
  send({event: 'submit', ...native, text: 'down'});
  await tick();
  assert.equal(signal.aborted, false);
  assert.deepEqual(actions, [[{kind: 'key', key: 'down'}, native]]);
  assert.equal(writes.at(-1).state, 'working', 'the original question remains active');
  // Explicit interrupt aborts the active ask and suppresses any late answer.
  send({event: 'interrupt'});
  await tick();
  assert.equal(signal.aborted, true);
  ask.resolve('old answer');
  await tick();
  assert.ok(!writes.some(entry => entry.text === 'old answer'));
  send({event: 'stop'});
  panel.close();
  assert.deepEqual(closed, ['child', 'panel']);
});

test('a question about this page brings one lightweight tool observation, reserving screenshots for visual prompts', async () => {
  const {live, calls, checks, generations} = harness();
  await live.ask('Pick the lowest price on this page', target, new AbortController().signal, () => {});
  assert.deepEqual(checks, ['repl']);
  assert.equal(calls.length, 1);
  assert.match(calls[0].code, /snapshot\(p, \{capture: false\}\)/);
  assert.equal(generations.length, 1);
  assert.equal(generations[0].messages.at(-1).role, 'toolResult');

  await live.ask('Where is the red chart on this page?', target, new AbortController().signal, () => {});
  assert.equal(calls.length, 2);
  assert.match(calls[1].code, /snapshot\(p, \{capture: true\}\)/);
  assert.equal(generations.length, 2);
});

test('a stale native window or Stop after admission never sends a keystroke or retries it with a model', async () => {
  for (const stop of [false, true]) {
    const controller = new AbortController();
    let inputs = 0;
    const windows = [];
    const agent = {
      tools: [{name: 'mac_keys', execute() { inputs++; }}],
      interrupt() {},
      async prompt(_, {tools, liveStep}) {
        await tools[0].execute(liveStep.callId, liveStep.args);
      },
    };
    const live = liveExecution({
      server: Promise.resolve({async startRun(_account, _id, run) { void run(agent).catch(() => {}); }, async waitForIdle() {}}),
      assertCurrent() {}, canAct: () => true,
      async assertWindow(expected) {
        windows.push(expected);
        if (stop) controller.abort();
        else throw new Error('The selected window changed.');
      },
    });
    await assert.rejects(live.perform({kind: 'key', key: 'enter'}, native, controller.signal), stop ? /abort/i : /window changed/);
    assert.deepEqual(windows, [native]);
    assert.equal(inputs, 0);
  }
});

test('cursor settings are private to the active panel and follow Aux again on exit', () => {
  const daemon = {};
  const before = liveCursor(daemon, 1, 'one');
  assert.equal(cursorGlides(daemon, 1, 'one', true), false, 'Slipstream starts instant');
  before.change('default');
  assert.equal(cursorGlides(daemon, 1, 'one', true), true, 'Follow Aux remains available');
  before.change('instant');
  assert.equal(cursorGlides(daemon, 1, 'one', true), false);
  assert.equal(cursorGlides(daemon, 2, 'one', true), true);
  assert.equal(cursorGlides(daemon, 1, 'two', true), true);
  const after = liveCursor(daemon, 1, 'two');
  after.change('glide');
  before.close();
  assert.equal(cursorGlides(daemon, 1, 'two', false), true);
  after.close();
  assert.equal(cursorGlides(daemon, 1, 'two', false), false);
});

test('only the current active tab in the bound profile can be the new Slipstream target', async () => {
  const {selectedLiveTab} = await import('../src/computer/live-actions.ts');
  const tab = (targetId, windowId, active = true, focusedWindow = false) => ({targetId, windowId, active, focusedWindow});
  assert.equal(selectedLiveTab([tab('old', 1, false), tab('selected', 1)], 1), 'selected');
  assert.equal(selectedLiveTab([tab('old', 1), tab('front', 2, true, true)], 1), 'front');
  assert.equal(selectedLiveTab([tab('a', 1), tab('b', 2)], 3), undefined);
  assert.equal(selectedLiveTab([tab('other', 2)], 1), undefined);
  assert.equal(selectedLiveTab([tab('old', 1), tab('other', 2, false, true)], 1), undefined);
  assert.equal(selectedLiveTab([], 1), undefined);
});

test('a text-only answer is not a successful action, and blocked input names the setting', async () => {
  const {live, calls} = harness();
  const {signal} = new AbortController();
  await assert.rejects(live.ask('Open Notes', native, signal, () => {}), /Work in Mac apps/);
  await assert.rejects(live.ask('Click Continue', target, signal, () => {}), /No action confirmed/);
  assert.equal(calls.length, 1, 'only the initial observation, no blind replay');
  const read = harness({canAct: false});
  await assert.rejects(read.live.ask('Click Continue', target, signal, () => {}), /read only/);
  assert.deepEqual(read.calls, []);
});

test('opening an address uses the permission-aware tab API and verifies foreground selection', async () => {
  const url = 'https://example.com/?query=hello%22';
  const step = liveStep({kind: 'newTab', url}, target, 'tab');
  const run = new Function('listBrowserTabs', 'getTabByTargetId', 'openTab', 'return (async () => {' + step.args.code + '})()');
  let active = 'tab';
  const list = async () => [{targetId: active, active: true}];
  const open = async address => {
    assert.equal(address, url);
    return {targetId: 'new', async bringToFront() { active = 'new'; }};
  };
  await run(list, () => ({}), open);
  assert.equal(active, 'new');
  await assert.rejects(run(list, () => ({}), open), /selected tab changed/);
  assert.equal(liveStep({kind: 'newTab', url}, native), undefined);
});

test('New Tab and returning to Aux use the native profile window with tool permissions and no Mac self-input', async () => {
  const commands = [];
  const browserCommand = async action => { commands.push(action); };
  const {live, checks, calls, generations} = harness({browserCommand});
  const run = (session, action, current) => session.perform(action, current, new AbortController().signal);
  const focus = {kind: 'activate', app: 'Aux'};
  const open = {kind: 'newTab'};
  assert.equal(await run(live, focus, native), 'done');
  assert.equal(await run(live, open, target), 'done');
  assert.equal(await run(live, {...open, aux: true}, native), 'done');
  assert.deepEqual(checks, ['slipstream_browser', 'slipstream_browser', 'slipstream_browser']);
  assert.deepEqual([calls, generations], [[], []]);
  assert.equal(await run(harness({browserCommand, canAct: false}).live, focus, native), 'unresolved');
  await assert.rejects(run(harness({browserCommand, permission: 'deny'}).live, open, target));
  assert.deepEqual(commands, ['focus', 'newTab', 'newTab']);
});

test('changing parent laneVersion evicts stale idle and in-flight child lanes instead of reusing stale permissions or model', async () => {
  let version = 'auto:model-a';
  const created = [];
  const startedOn = [];
  const gates = new Map();

  function makeSession(id) {
    const {store} = memoryChatStore();
    return new ChatSession({
      model, systemPrompt: () => 'You are Aux.', store, tools: [],
      streamFn(_m, context) {
        const stream = createAssistantMessageEventStream();
        const prompt = String(context.messages.at(-1)?.content ?? '');
        const finish = () => {
          const message = {role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
            content: [{type: 'text', text: `${id}:${prompt}`}], stopReason: 'stop',
            usage: {input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {...model.cost, total: 0}}};
          stream.push({type: 'start', partial: {...message, content: []}});
          stream.push({type: 'done', reason: 'stop', message});
          stream.end();
        };
        const gate = gates.get(prompt);
        if (gate) void gate.promise.then(finish);
        else finish();
        return stream;
      },
    });
  }

  const sessions = new Map([['primary', makeSession('primary')]]);
  const live = liveExecution({
    accountId: 1, sessionId: 'primary', tabId: 'tab',
    laneVersion: () => version,
    async createLaneSession() {
      const id = `lane-${created.length + 1}-${version}`;
      created.push(id);
      sessions.set(id, makeSession(id));
      return id;
    },
    server: Promise.resolve({
      async startRun(_a, id, run) { startedOn.push(id); void run(sessions.get(id)).catch(() => {}); },
      async waitForIdle() {},
    }),
    assertCurrent() {}, assertWindow() {}, canAct: () => true,
  });

  // 1. Allocate lane-1 while primary is busy, then finish lane-1 so it sits idle in the pool.
  const holdPrimary = Promise.withResolvers();
  gates.set('hold-1', holdPrimary);
  const p1 = live.ask('hold-1', target, new AbortController().signal, () => {});
  await tick();
  assert.equal(await live.ask('quick-1', target, new AbortController().signal, () => {}), 'lane-1-auto:model-a:quick-1');

  // 2. While version is unchanged, lane-1 is reused.
  assert.equal(await live.ask('quick-2', target, new AbortController().signal, () => {}), 'lane-1-auto:model-a:quick-2');
  assert.equal(created.length, 1);

  // 3. Switch parent access/model version: idle lane-1 must be evicted and a fresh lane-2 allocated!
  version = 'full-access:model-b';
  assert.equal(await live.ask('quick-3', target, new AbortController().signal, () => {}), 'lane-2-full-access:model-b:quick-3');
  assert.equal(created.length, 2);

  // 4. Switch version while lane-2 is IN FLIGHT: on release it must be evicted, so next call allocates lane-3!
  const holdLane2 = Promise.withResolvers();
  gates.set('hold-lane2', holdLane2);
  const p2 = live.ask('hold-lane2', target, new AbortController().signal, () => {});
  await tick();
  version = 'auto:model-c';
  holdLane2.resolve();
  assert.equal(await p2, 'lane-2-full-access:model-b:hold-lane2');
  assert.equal(await live.ask('quick-4', target, new AbortController().signal, () => {}), 'lane-3-auto:model-c:quick-4');
  assert.equal(created.length, 3);

  holdPrimary.resolve();
  await p1;
});

test('dodge runs for mac_act and visual snapshots, but skips mac_open and mac_keys to avoid bar flicker', async () => {
  const dodges = [];
  const {store} = memoryChatStore();
  const agent = new ChatSession({
    model, systemPrompt: () => 'You are Aux.', store,
    tools: [
      {name: 'mac_open', label: 'Open', description: 'Open app.', parameters: {type: 'object', properties: {app: {type: 'string'}, op: {type: 'string'}}},
        async execute() { return {content: [{type: 'text', text: 'OK'}], details: {result: {performed: true}}}; }},
      {name: 'mac_keys', label: 'Keys', description: 'Keys.', parameters: {type: 'object', properties: {windowId: {type: 'number'}, keys: {type: 'array'}}},
        async execute() { return {content: [{type: 'text', text: 'OK'}]}; }},
      {name: 'mac_act', label: 'Act', description: 'Act.', parameters: {type: 'object', properties: {windowId: {type: 'number'}, name: {type: 'string'}, role: {type: 'string'}, action: {type: 'string'}}},
        async execute() { return {content: [{type: 'text', text: 'OK'}]}; }},
      {name: 'repl', label: 'Browser', description: 'REPL.', parameters: {type: 'object', properties: {title: {type: 'string'}, code: {type: 'string'}}},
        async execute() { return {content: [{type: 'text', text: 'OK'}]}; }},
    ],
    streamFn() {
      const stream = createAssistantMessageEventStream();
      const message = {role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        content: [{type: 'text', text: 'Red chart.'}], stopReason: 'stop',
        usage: {input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {...model.cost, total: 0}}};
      stream.push({type: 'start', partial: {...message, content: []}});
      stream.push({type: 'done', reason: 'stop', message});
      stream.end();
      return stream;
    },
  });
  const live = liveExecution({
    accountId: 1, sessionId: 'fixture', tabId: 'tab',
    server: Promise.resolve({async startRun(_a, _id, run) { void run(agent).catch(() => {}); }, async waitForIdle() {}}),
    assertCurrent() {}, assertWindow() {}, canAct: () => true,
  });
  live.setDodge(hide => dodges.push(hide));

  assert.equal(await live.perform({kind: 'activate', app: 'Calendar'}, native, new AbortController().signal), 'done');
  assert.equal(await live.perform({kind: 'key', key: 'enter'}, native, new AbortController().signal), 'done');
  assert.deepEqual(dodges, [], 'mac_open and mac_keys must not dodge the Slipstream bar');

  assert.equal(await live.perform({kind: 'click', label: 'Save'}, native, new AbortController().signal), 'done');
  assert.deepEqual(dodges, [true, false], 'mac_act must dodge and restore');

  dodges.length = 0;
  await live.ask('Where is the red chart on this page?', target, new AbortController().signal, () => {});
  assert.deepEqual(dodges, [true, false], 'visual snapshot capture:true must dodge and restore');
});

test('role-agnostic click resolves unique button or interactive control and rejects ambiguous or hidden controls', async () => {
  const makePage = (roles, withLiveControl = false) => {
    const clicked = [];
    const page = {
      getByRole(role, {name}) {
        const items = (roles[role] ?? []).filter(item => name.test(item.label));
        return {
          async count() { return items.length; },
          async isVisible() { return items.length === 1 && items[0].visible !== false; },
          async click() { clicked.push({role, label: items[0].label}); },
        };
      },
      ...(withLiveControl ? {
        async liveControl(label, role) {
          clicked.push({via: 'liveControl', label, role: role ?? null});
          return {async click() { clicked.push({via: 'liveControlClick', label}); }};
        },
      } : {}),
    };
    return {page, clicked};
  };
  const runCode = async (action, page) => {
    const step = liveStep(action, target, 'tab');
    const logs = [];
    const fn = new Function('listBrowserTabs', 'getTabByTargetId', 'console', 'return (async () => {' + step.args.code + '})()');
    await fn(async () => [{targetId: 'tab', active: true}], () => page, {log: v => logs.push(v)});
    return logs;
  };

  // Falls back to unique link when no button matches.
  const linkCase = makePage({link: [{label: 'Settings'}]});
  await runCode({kind: 'click', label: 'Settings'}, linkCase.page);
  assert.deepEqual(linkCase.clicked, [{role: 'link', label: 'Settings'}]);

  // Prefers unique visible button when present.
  const btnCase = makePage({button: [{label: 'Settings'}], link: [{label: 'Settings'}]});
  await runCode({kind: 'click', label: 'Settings'}, btnCase.page);
  assert.deepEqual(btnCase.clicked, [{role: 'button', label: 'Settings'}]);

  // Hidden button must not shadow a unique visible link, while hidden-only button still throws.
  const hiddenBtnWithLink = makePage({button: [{label: 'Settings', visible: false}], link: [{label: 'Settings'}]});
  await runCode({kind: 'click', label: 'Settings'}, hiddenBtnWithLink.page);
  assert.deepEqual(hiddenBtnWithLink.clicked, [{role: 'link', label: 'Settings'}]);
  const hiddenBtnOnly = makePage({button: [{label: 'Send', visible: false}]});
  await assert.rejects(runCode({kind: 'click', label: 'Send'}, hiddenBtnOnly.page), /Choose one visible control/);

  // Rejects ambiguous interactive roles (link + tab both named Settings).
  const ambiguous = makePage({link: [{label: 'Settings'}], tab: [{label: 'Settings'}]});
  await assert.rejects(runCode({kind: 'click', label: 'Settings'}, ambiguous.page), /Choose one visible control/);

  // Explicit role stays strict (button-only rejects missing button even if link exists).
  const strictBtn = makePage({link: [{label: 'Settings'}]});
  const logs = await runCode({kind: 'click', label: 'Settings', role: 'button'}, strictBtn.page);
  assert.deepEqual(logs, [NO_MATCH]);

  // Uses p.liveControl fast path when available on Page.
  const fastCase = makePage({}, true);
  await runCode({kind: 'click', label: 'Settings'}, fastCase.page);
  assert.deepEqual(fastCase.clicked, [{via: 'liveControl', label: 'Settings', role: null}, {via: 'liveControlClick', label: 'Settings'}]);
});

test('batched compound browser actions execute in one REPL call with zero model turns and safe failure boundaries', async () => {
  const {live, calls, generations, checks} = harness();
  const actions = [
    {kind: 'fill', label: 'Destination', value: 'Boston'},
    {kind: 'select', label: 'Service', value: 'Express'},
    {kind: 'click', label: 'Preview'},
  ];
  assert.equal(await live.performBatch(actions, target, new AbortController().signal), 'done');
  assert.deepEqual(checks, ['repl']);
  assert.equal(calls.length, 1, 'entire compound sequence must run in one REPL call');
  assert.equal(generations.length, 0);
  assert.match(calls[0].code, /target\.fill\("Boston"\)/);
  assert.match(calls[0].code, /target\.selectOption/);
  assert.match(calls[0].code, /target\.click\(\)/);

  // Verify step 0 NO_MATCH logs NO_MATCH while step > 0 failure throws without replaying step 0.
  const batch = liveBatchStep(actions, target, 'tab');
  assert.ok(batch);
  assert.match(batch.args.code, /Slipstream by Aux found no matching control/);
  assert.match(batch.args.code, /The selected target changed\. Stopped before the next action\./);
});

test('liveStep maps navigate, shortcut, tabOp, zoom, appOp, and windowOp across browser and native targets', () => {
  assert.match(liveStep({kind: 'navigate', direction: 'back'}, target, 'tab').args.code, /p\.goBack\(\)/);
  assert.match(liveStep({kind: 'navigate', direction: 'forward'}, target, 'tab').args.code, /p\.goForward\(\)/);
  assert.match(liveStep({kind: 'navigate', direction: 'reload'}, target, 'tab').args.code, /p\.reload\(\)/);
  assert.match(liveStep({kind: 'shortcut', keys: 'Meta+k'}, target, 'tab').args.code, /p\.keyboard\.press\("Meta\+k"\)/);
  assert.match(liveStep({kind: 'zoom', op: 'in'}, target, 'tab').args.code, /p\.keyboard\.press\('Meta\+='\)/);
  assert.deepEqual(liveStep({kind: 'tabOp', op: 'close'}, target, 'tab'), {name: 'slipstream_browser', args: {action: 'closeTab'}});
  assert.deepEqual(liveStep({kind: 'tabOp', op: 'next'}, target, 'tab'), {name: 'slipstream_browser', args: {action: 'nextTab'}});
  assert.deepEqual(liveStep({kind: 'tabOp', op: 'previous'}, target, 'tab'), {name: 'slipstream_browser', args: {action: 'previousTab'}});
  assert.match(liveStep({kind: 'tabOp', op: 'reopen'}, target, 'tab').args.code, /Meta\+Shift\+T/);
  assert.match(liveStep({kind: 'scroll', direction: 'down', amount: 400}, target, 'tab').args.code, /mouse\.wheel\(0, 400\)/);

  const player = {...native, appName: 'Plexamp'};
  const track = {kind: 'track', direction: 'next'};
  assert.deepEqual(liveStep(track, player), {name: 'mac_keys', args: {windowId: 5, keys: ['next']}});
  assert.deepEqual(liveStep({...track, app: 'Plex Amp'}, player),
    {name: 'mac_act', track: 'next', args: {windowId: 5, name: 'Next track', role: 'button', action: 'press'}});
  assert.equal(liveStep({...track, app: 'Music'}, player), undefined);
  assert.equal(liveStep(track, {...player, bundleId: 'dev.aux.browser'}), undefined);

  // Mac app window ops and shortcuts go through mac_open / mac_act / mac_keys.
  assert.deepEqual(liveStep({kind: 'appOp', app: 'Slack', op: 'hide'}, target), {name: 'mac_open', args: {app: 'Slack', op: 'hide'}});
  assert.deepEqual(liveStep({kind: 'appOp', app: 'Notes', op: 'quit'}, native), {name: 'mac_open', args: {app: 'Notes', op: 'quit'}});
  assert.deepEqual(liveStep({kind: 'windowOp', op: 'minimize'}, native), {name: 'mac_act', args: {windowId: 5, window: 'minimize'}});
  assert.deepEqual(liveStep({kind: 'shortcut', keys: 'Meta+Shift+z'}, native), {name: 'mac_keys', args: {windowId: 5, keys: ['cmd+shift+z']}});
  assert.deepEqual(liveStep({kind: 'key', key: 'pagedown'}, native), {name: 'mac_keys', args: {windowId: 5, keys: ['pagedown']}});
});

test('two concurrent asks and immediate corrections use parallel child lane sessions without stalling on dead unwind', async () => {
  const createdLanes = [];
  const startedOn = [];
  const gates = new Map();
  const unwindGate = Promise.withResolvers();

  function makeSession(id) {
    const {store} = memoryChatStore();
    return new ChatSession({
      model, systemPrompt: () => 'You are Aux.', store,
      tools: [{name: 'repl', label: 'Browser', description: 'Runs browser code.',
        parameters: {type: 'object', properties: {title: {type: 'string'}, code: {type: 'string'}}, required: ['title', 'code']},
        async execute() { return {content: [{type: 'text', text: 'OK'}]}; }}],
      streamFn(_model, context) {
        const stream = createAssistantMessageEventStream();
        const promptText = String(context.messages.at(-1)?.content ?? '');
        const gate = gates.get(promptText);
        const finish = () => {
          const message = {role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
            content: [{type: 'text', text: 'Reply:' + id + ':' + promptText}], stopReason: 'stop',
            usage: {input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {...model.cost, total: 0}}};
          stream.push({type: 'start', partial: {...message, content: []}});
          stream.push({type: 'done', reason: 'stop', message});
          stream.end();
        };
        if (gate) void gate.promise.then(finish);
        else finish();
        return stream;
      },
    });
  }

  const sessions = new Map([['primary', makeSession('primary')]]);
  const live = liveExecution({
    accountId: 1, sessionId: 'primary', tabId: 'tab',
    async createLaneSession() {
      const id = 'lane-' + (createdLanes.length + 1);
      createdLanes.push(id);
      sessions.set(id, makeSession(id));
      return id;
    },
    server: Promise.resolve({
      async startRun(_account, id, run) {
        startedOn.push(id);
        void run(sessions.get(id)).catch(() => {});
      },
      async waitForIdle(_account, id) {
        if (id === 'primary' && gates.has('hold-unwind')) await unwindGate.promise;
      },
    }),
    assertCurrent() {}, assertWindow() {}, canAct: () => true,
  });

  const g1 = Promise.withResolvers();
  const g2 = Promise.withResolvers();
  gates.set('Question one', g1);
  gates.set('Question two', g2);

  const p1 = live.ask('Question one', target, new AbortController().signal, () => {});
  await tick();
  const p2 = live.ask('Question two', target, new AbortController().signal, () => {});
  await tick();
  assert.deepEqual(startedOn, ['primary', 'lane-1'], 'second ask must allocate parallel lane while primary is busy');

  // Fast action while BOTH asks are still running allocates lane-2 and completes immediately!
  const fast = await live.perform({kind: 'scroll', direction: 'down'}, target, new AbortController().signal);
  assert.equal(fast, 'done');
  assert.deepEqual(startedOn, ['primary', 'lane-1', 'lane-2']);

  g1.resolve();
  g2.resolve();
  assert.equal(await p1, 'Reply:primary:Question one');
  assert.equal(await p2, 'Reply:lane-1:Question two');

  // Now simulate a slow waitForIdle unwind on primary after abort: a correction runs immediately on an idle lane!
  const g3 = Promise.withResolvers();
  gates.set('Slow question', g3);
  gates.set('hold-unwind', unwindGate);
  const c1 = new AbortController();
  const cancelledRun = live.ask('Slow question', target, c1.signal, () => {});
  await tick();
  c1.abort();
  const correctionRes = await live.perform({kind: 'click', label: 'Back'}, target, new AbortController().signal);
  assert.equal(correctionRes, 'done', 'correction must not stall behind primary waitForIdle unwind');
  unwindGate.resolve();
  g3.resolve();
  await cancelledRun.catch(() => {});
});

test('ask streams throttled text_delta progress updates live before final answer', async () => {
  const {store} = memoryChatStore();
  const chunkGate = Promise.withResolvers();
  const agent = new ChatSession({
    model, systemPrompt: () => 'You are Aux.', store, tools: [],
    streamFn() {
      const stream = createAssistantMessageEventStream();
      const base = {role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        content: [{type: 'text', text: ''}], stopReason: 'stop',
        usage: {input: 1, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 4, cost: {...model.cost, total: 0}}};
      stream.push({type: 'start', partial: {...base, content: []}});
      stream.push({type: 'text_start', contentIndex: 0, partial: base});
      stream.push({type: 'text_delta', contentIndex: 0, delta: 'Hello ', partial: {...base, content: [{type: 'text', text: 'Hello '}]}});
      void chunkGate.promise.then(() => {
        const finalMsg = {...base, content: [{type: 'text', text: 'Hello world!'}]};
        stream.push({type: 'text_delta', contentIndex: 0, delta: 'world!', partial: finalMsg});
        stream.push({type: 'done', reason: 'stop', message: finalMsg});
        stream.end();
      });
      return stream;
    },
  });
  const live = liveExecution({
    accountId: 1, sessionId: 'fixture', tabId: 'tab',
    server: Promise.resolve({async startRun(_a, _id, run) { void run(agent).catch(() => {}); }, async waitForIdle() {}}),
    assertCurrent() {}, assertWindow() {}, canAct: () => true,
  });

  const updates = [];
  const pending = live.ask('Say hello', target, new AbortController().signal, text => updates.push(text));
  await tick();
  assert.ok(updates.includes('Hello'), 'first text_delta must stream immediately to progress before completion');
  chunkGate.resolve();
  assert.equal(await pending, 'Hello world!');
});

test('an empty Aux selection at speech onset never attaches a later foreground tab', async () => {
  let lookups = 0;
  const snapshots = [];
  const live = liveExecution({
    accountId: 1, sessionId: 'fixture', server: Promise.resolve({}),
    assertCurrent() {}, assertWindow() {}, canAct: () => true,
    async resolveTabInfo() { lookups++; return {targetId: 'other-window'}; },
    async prefetchSnapshot(tabId) { snapshots.push(tabId); return 'tab'; },
  });
  const missing = {...target, browserTab: null};
  live.prefetch(missing);
  await tick();
  assert.deepEqual([lookups, snapshots], [0, []]);
  assert.equal(await live.watch({kind: 'watch', label: 'Accept'}, missing, new AbortController().signal, () => {}), 'unresolved');
  live.prefetch(target);
  await tick();
  assert.deepEqual([lookups, snapshots], [1, ['other-window']]);
});

test('speechStart prefetches tab and lightweight snapshot so non-visual ask skips redundant REPL observation', async () => {
  let resolveCount = 0;
  let prefetchCount = 0;
  const replCalls = [];
  const {store} = memoryChatStore();
  const generations = [];
  const checks = [];
  const agent = new ChatSession({
    model, systemPrompt: () => 'You are Aux.', store,
    tools: [{name: 'repl', label: 'Browser', description: 'Runs browser step.',
      parameters: {type: 'object', properties: {title: {type: 'string'}, code: {type: 'string'}}, required: ['title', 'code']},
      async execute(_id, args) { replCalls.push(args); return {content: [{type: 'text', text: 'LIVE_SNAP'}]}; }}],
    permit({tool}) { checks.push(tool); return 'allow'; },
    streamFn(_m, context) {
      generations.push(context);
      const stream = createAssistantMessageEventStream();
      const message = {role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        content: [{type: 'text', text: 'Lowest is $12.'}], stopReason: 'stop',
        usage: {input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {...model.cost, total: 0}}};
      stream.push({type: 'start', partial: {...message, content: []}});
      stream.push({type: 'done', reason: 'stop', message});
      stream.end();
      return stream;
    },
  });

  const live = liveExecution({
    accountId: 1, sessionId: 'fixture',
    async resolveTab() { resolveCount++; return 'tab-1'; },
    async prefetchSnapshot(tabId) { prefetchCount++; return `PREFETCHED_TREE(${tabId})`; },
    server: Promise.resolve({async startRun(_a, _id, run) { void run(agent).catch(() => {}); }, async waitForIdle() {}}),
    assertCurrent() {}, assertWindow() {}, canAct: () => true,
  });

  live.prefetch(target);
  await tick();
  await tick();
  assert.equal(resolveCount, 1);
  assert.equal(prefetchCount, 1);

  const reply = await live.ask('Pick the lowest price on this page', target, new AbortController().signal, () => {});
  assert.equal(reply, 'Lowest is $12.');
  assert.equal(resolveCount, 1, 'tab cache hit skips redundant resolveTab IPC');
  assert.deepEqual(checks, ['repl'], 'permission check still runs for prefetched observation');
  assert.equal(replCalls.length, 0, 'prefetched snapshot skips redundant REPL execution');
  const toolResult = generations[0].messages.find(m => m.role === 'toolResult');
  assert.match(JSON.stringify(toolResult), /PREFETCHED_TREE\(tab-1\)/);

  // Visual prompt still runs a fresh capture: true observation!
  await live.ask('What color is the chart on this page?', target, new AbortController().signal, () => {});
  assert.equal(replCalls.length, 1);
  assert.match(replCalls[0].code, /snapshot\(p, \{capture: true\}\)/);

  // Mutating local action invalidates the prefetched snapshot so subsequent asks observe fresh DOM.
  await live.perform({kind: 'scroll', direction: 'down'}, target, new AbortController().signal);
  await live.ask('Pick the lowest price on this page', target, new AbortController().signal, () => {});
  assert.equal(replCalls.length, 3, 'scroll + fresh non-visual observation after invalidation');
  assert.match(replCalls[2].code, /snapshot\(p, \{capture: false\}\)/);
});

test('assertWindow receives resumed=false on normal dispatch and resumed=true after suspension', async () => {
  const seen = [];
  for (const suspend of [false, true]) {
    const agent = {
      status: 'idle',
      tools: [{name: 'mac_keys', execute() { return {content: [{type: 'text', text: 'ok'}]}; }}],
      interrupt() {},
      async prompt(_, {tools, liveStep, onStatus}) {
        if (suspend) onStatus('suspended');
        const response = await tools[0].execute(liveStep.callId, liveStep.args);
        liveStep.complete({...response, isError: false});
      },
    };
    const live = liveExecution({
      accountId: 1, sessionId: 'fixture',
      server: Promise.resolve({async startRun(_a, _id, run) { void run(agent).catch(() => {}); }, async waitForIdle() {}}),
      assertCurrent() {}, canAct: () => true,
      async assertWindow(_expected, _signal, opts) { seen.push(Boolean(opts?.resumed)); },
    });
    assert.equal(await live.perform({kind: 'key', key: 'enter'}, native, new AbortController().signal), 'done');
  }
  assert.deepEqual(seen, [false, true]);
});

test('openLivePanel handles speechStart, cancelTask, liveTasks, liveDodge, and 1-hop spoken cleanup preserving corrections', async () => {
  const writes = [], prefetches = [], actions = [];
  const child = Object.assign(new EventEmitter(), {stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
    auxClose() {}});
  child.stdin.on('data', bytes => writes.push(JSON.parse(String(bytes))));

  const ask1 = Promise.withResolvers();
  const ask2 = Promise.withResolvers();
  const askSignals = new Map();
  const panel = openLivePanel(
    child,
    {
      prefetch(origin) { prefetches.push(origin); },
      async perform(action, origin) { actions.push([action, origin]); return 'done'; },
      async ask(text, _origin, signal) {
        askSignals.set(text, signal);
        return text.includes('one') ? ask1.promise : ask2.promise;
      },
    },
    () => {},
    undefined,
    {
      async selection() { return {mode: 'system', language: 'en-US'}; },
      async transcribe() { return ''; },
      cleanSpoken(raw) {
        if (/^scratch that,\s*/i.test(raw)) return raw.replace(/^scratch that,\s*/i, '');
        return raw.replace(/^um,\s*/i, '');
      },
    },
  );
  const send = event => child.stdout.write(JSON.stringify({type: 'live', ...event}) + '\n');
  send({event: 'ready'});
  await panel.ready;

  // speechStart triggers prefetch without disturbing anything.
  send({event: 'speechStart', ...target});
  await tick();
  assert.deepEqual(prefetches, [target]);

  // Start two concurrent asks -> liveTasks lists both.
  send({event: 'submit', ...target, text: 'Task one'});
  send({event: 'submit', ...target, text: 'Task two'});
  await tick();
  const multi = writes.findLast(w => w.command === 'liveTasks');
  assert.equal(multi.tasks.length, 2);

  // cancelTask cancels ONLY Task one while Task two keeps running!
  send({event: 'cancelTask', taskId: multi.tasks[0].id});
  await tick();
  assert.equal(askSignals.get('Task one').aborted, true);
  assert.equal(askSignals.get('Task two').aborted, false);

  // 1-hop spoken submit with correction prefix cleaned away STILL aborts Task two immediately!
  send({event: 'submit', ...target, text: 'Scratch that, click Back', spoken: true});
  await tick();
  await tick();
  assert.equal(askSignals.get('Task two').aborted, true, 'raw correction prefix must survive 1-hop spoken cleanup');
  assert.deepEqual(actions, [[{kind: 'click', label: 'Back'}, target]]);

  // liveDodge deduplicates hide/show toggles.
  panel.dodge(true);
  panel.dodge(true);
  panel.dodge(false);
  const dodges = writes.filter(w => w.command === 'liveDodge');
  assert.deepEqual(dodges, [{command: 'liveDodge', hide: true}, {command: 'liveDodge', hide: false}]);

  // Multi-byte UTF-8 labels/text in liveTasks stay within strict C++ byte & char limits.
  const longEmoji = '🔥'.repeat(120);
  send({event: 'submit', ...target, text: longEmoji});
  await tick();
  const latestTasks = writes.findLast(w => w.command === 'liveTasks');
  assert.ok(latestTasks.tasks.every(t => Buffer.byteLength(t.label, 'utf8') <= 160 && t.label.length <= 160));
  assert.ok(latestTasks.tasks.every(t => Buffer.byteLength(t.text, 'utf8') <= 4096 && t.text.length <= 4096));

  ask1.resolve('ignored');
  ask2.resolve('ignored');
  panel.close();
});

test('1-hop spoken fallback cleanTranscriptText preserves form replacement ("Actually, make that Dallas")', async () => {
  const actions = [];
  const child = Object.assign(new EventEmitter(), {stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
    auxClose() {}});
  const panel = openLivePanel(
    child,
    {
      async perform(action) { actions.push(action); return 'done'; },
      async ask(text) { actions.push({ask: text}); return 'ok'; },
    },
    () => {},
  );
  const send = event => child.stdout.write(JSON.stringify({type: 'live', ...event}) + '\n');
  send({event: 'ready'});
  await panel.ready;
  send({event: 'submit', ...target, text: 'Set Destination to Austin', spoken: true});
  await new Promise(resolve => setTimeout(resolve, 20));
  send({event: 'submit', ...target, text: 'Actually, make that Dallas', spoken: true});
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(actions, [
    {kind: 'fill', label: 'Destination', value: 'Austin'},
    {kind: 'fill', label: 'Destination', value: 'Dallas'},
  ]);
  panel.close();
});

test('ask suppresses CLI commentary deltas and returns only clean final_answer text', async () => {
  const {store} = memoryChatStore();
  const agent = new ChatSession({
    model, systemPrompt: () => 'You are Aux.', store, tools: [],
    streamFn() {
      const stream = createAssistantMessageEventStream();
      const commentary = {type: 'text', text: 'Let me check the tabs first.', textSignature: JSON.stringify({v: 1, id: 'm1', phase: 'commentary'})};
      const finalPart = {type: 'text', text: '<citation refs="1">It is 72°F.</citation>', textSignature: JSON.stringify({v: 1, id: 'm2', phase: 'final_answer'})};
      const base = {role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        content: [commentary], stopReason: 'stop',
        usage: {input: 1, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 4, cost: {...model.cost, total: 0}}};
      stream.push({type: 'start', partial: {...base, content: []}});
      stream.push({type: 'text_start', contentIndex: 0, partial: base});
      stream.push({type: 'text_delta', contentIndex: 0, delta: commentary.text, partial: base});
      const finalMsg = {...base, content: [commentary, finalPart]};
      stream.push({type: 'text_start', contentIndex: 1, partial: finalMsg});
      stream.push({type: 'text_delta', contentIndex: 1, delta: finalPart.text, partial: finalMsg});
      stream.push({type: 'done', reason: 'stop', message: finalMsg});
      stream.end();
      return stream;
    },
  });
  const live = liveExecution({
    accountId: 1, sessionId: 'fixture', tabId: 'tab',
    server: Promise.resolve({async startRun(_a, _id, run) { void run(agent).catch(() => {}); }, async waitForIdle() {}}),
    assertCurrent() {}, assertWindow() {}, canAct: () => true,
  });

  const updates = [];
  const reply = await live.ask('What is the temperature?', target, new AbortController().signal, text => updates.push(text));
  assert.equal(reply, 'It is 72°F.');
  assert.ok(!updates.some(u => u.includes('Let me check')), `commentary leaked into updates: ${JSON.stringify(updates)}`);
  assert.ok(updates.includes('It is 72°F.'));
});

test('screen-directed Mac app asks auto-observe active window and dodge for visual look', async () => {
  const macCalls = [];
  const dodges = [];
  const generations = [];
  const {store} = memoryChatStore();
  const agent = new ChatSession({
    model, systemPrompt: () => 'You are Aux.', store,
    tools: [{
      name: 'mac_observe', label: 'Mac Observe', description: 'Read Mac window.',
      parameters: {type: 'object', properties: {windowId: {type: 'number'}, look: {type: 'boolean'}}, required: ['windowId']},
      async execute(_id, args) { macCalls.push(args); return {content: [{type: 'text', text: 'AXWindow: Build Error'}]}; },
    }],
    streamFn(_m, context) {
      generations.push(context);
      const stream = createAssistantMessageEventStream();
      const message = {role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        content: [{type: 'text', text: 'Missing semicolon on line 4.'}], stopReason: 'stop',
        usage: {input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {...model.cost, total: 0}}};
      stream.push({type: 'start', partial: {...message, content: []}});
      stream.push({type: 'done', reason: 'stop', message});
      stream.end();
      return stream;
    },
  });
  const live = liveExecution({
    accountId: 1, sessionId: 'fixture',
    server: Promise.resolve({async startRun(_a, _id, run) { void run(agent).catch(() => {}); }, async waitForIdle() {}}),
    assertCurrent() {}, assertWindow() {}, canAct: () => true,
  });
  live.setDodge(hide => dodges.push(hide));

  const xcode = {bundleId: 'com.apple.dt.Xcode', pid: 4, windowId: 55, appName: 'Xcode', windowTitle: 'App.swift'};
  await live.ask('Explain this error', xcode, new AbortController().signal, () => {});
  assert.deepEqual(macCalls, [{windowId: 55}]);
  assert.deepEqual(dodges, []);
  assert.match(generations[0].messages[0].content, /Active app: Xcode \(com\.apple\.dt\.Xcode\)/);
  assert.match(generations[0].messages[0].content, /Active window: App\.swift \(windowId 55\)/);

  await live.ask('What color is the chart on this screen?', xcode, new AbortController().signal, () => {});
  assert.deepEqual(macCalls, [{windowId: 55}, {windowId: 55, look: true}]);
  assert.deepEqual(dodges, [true, false]);
});

test('openLivePanel validates rich target fields and does not double-prewarm on voice event', async () => {
  let prewarmCalls = 0;
  const submittedTargets = [];
  const child = Object.assign(new EventEmitter(), {stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), auxClose() {}});
  const panel = openLivePanel(
    child,
    {
      async perform() { return 'done'; },
      async ask(_text, origin) { submittedTargets.push(origin); return 'ok'; },
    },
    () => {},
    undefined,
    {
      async selection() { return {mode: 'system', language: 'en-US'}; },
      async transcribe() { return ''; },
      prewarm() { prewarmCalls++; },
    },
  );
  const send = event => child.stdout.write(JSON.stringify({type: 'live', ...event}) + '\n');
  send({event: 'ready'});
  await panel.ready;
  send({event: 'voice', id: '00000000-0000-4000-8000-000000000001'});
  send({event: 'submit', text: 'Explain this', bundleId: 'com.apple.Notes', pid: 12, windowId: 34, appName: 'Notes', windowTitle: 'Plan', selectedText: 'Buy milk'});
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(prewarmCalls, 1, 'voiceChannel prewarms once without duplicate call in openLivePanel');
  assert.deepEqual(submittedTargets, [{bundleId: 'com.apple.Notes', pid: 12, windowId: 34, appName: 'Notes', windowTitle: 'Plan', selectedText: 'Buy milk'}]);
  panel.close();
});

test('all lanes of a panel follow its cursor override until close', () => {
  const daemon = {};
  const panel = liveCursor(daemon, 1, 'parent');
  panel.addLane('first');
  panel.addLane('second');
  for (const id of ['parent', 'first', 'second']) assert.equal(cursorGlides(daemon, 1, id, true), false);
  panel.change('glide');
  assert.equal(cursorGlides(daemon, 1, 'second', false), true);
  assert.equal(cursorGlides(daemon, 2, 'second', false), false);
  panel.close();
  assert.equal(cursorGlides(daemon, 1, 'second', false), false);
});

test('a visual question gets an image, while a screen check completes after observation alone', async () => {
  const {calls, live} = harness();
  for (const text of ['Summarize the Cold War', 'Explain relativity']) await live.ask(text, target, new AbortController().signal, () => {});
  assert.equal(calls.length, 0);
  await live.ask('What color is the logo?', target, new AbortController().signal, () => {});
  assert.match(calls[0].code, /capture: true/);
  await live.ask('Check the total on the screen', target, new AbortController().signal, () => {});
  assert.match(calls[1].code, /capture: false/);
});

test('Stop watching cancels typed watches awaiting a tab without dropping other commands or later watches', async t => {
  const child = Object.assign(new EventEmitter(), {stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), auxClose() {}});
  const selection = Promise.withResolvers();
  const calls = [];
  const panel = openLivePanel(child, {
    captureTarget: () => selection.promise,
    async watch(action) { calls.push(['watch', action.label]); return 'done'; },
    async perform(action) { calls.push(['click', action.label]); return 'done'; },
  }, () => {});
  t.after(panel.close);
  const send = event => child.stdout.write(JSON.stringify({type: 'live', ...event}) + '\n');
  send({event: 'ready'});
  await panel.ready;
  const submit = text => send({event: 'submit', text, ...target});
  submit('Keep clicking First whenever it changes');
  submit('Click Continue');
  submit('Stop watching');
  submit('Keep clicking Next whenever it changes');
  selection.resolve({...target, browserTab: {windowId: 9, id: 1}});
  await tick();
  assert.deepEqual(calls, [['click', 'Continue'], ['watch', 'Next']]);
});

test('speech binds to the onset tab, drops cancelled clips and never replays an older action over a correction', async () => {
  const child = Object.assign(new EventEmitter(), {stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), auxClose() {}});
  const calls = [];
  let tab = 1;
  const panel = openLivePanel(child, {
    async captureTarget(target) { return {...target, browserTab: {windowId: 9, id: tab}}; },
    async perform(action, origin) { calls.push([action.label, origin.browserTab.id]); return 'done'; },
    async ask() { assert.fail(); },
  }, () => {});
  const send = event => child.stdout.write(JSON.stringify({type: 'live', ...event}) + '\n');
  send({event: 'ready'});
  await panel.ready;
  const begin = utterance => send({event: 'speechStart', utterance, ...target});
  const submit = (utterance, text) => send({event: 'submit', utterance, text, ...target});
  begin(1); // Cough with no transcript.
  begin(2);
  begin(3);
  tab = 2;
  begin(4);
  submit(3, 'Actually, click Beta');
  submit(2, 'Click Alpha');
  submit(4, 'Click Next');
  send({event: 'speechDiscard', utterance: 1});
  submit(1, 'Click Other');
  await tick();
  assert.deepEqual(calls, [['Beta', 1], ['Next', 2]]);
  begin(5);
  send({event: 'interrupt'});
  submit(5, 'Click Old');
  await tick();
  assert.equal(calls.length, 2);
  panel.close();
});
