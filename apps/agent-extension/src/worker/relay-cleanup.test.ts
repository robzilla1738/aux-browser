import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createLease} from './lease.ts';
import {ALLOWED_METHODS, createRelay, EMPTY_RELAY, REFUSALS, type RelayState} from './relay.ts';
import {createState} from './state.ts';
import {counter, fakeBrowser} from './testing/fakes.ts';

async function fixture(hasTab = async (_tabId: number) => false) {
  const lease = createLease({uuid: counter(), isServiceWorker: true});
  const state = createState(fakeBrowser().wake().chrome.storage.session, lease).slot<RelayState>('relay', EMPTY_RELAY);
  await state.update(() => ({contexts: {task: {}}, attachments: {session: {taskId: 'task', tabId: 4, targetId: 'target-4', children: [], fetching: [], downloadLease: 'download-lease'}}}));
  let failDownload = false, failDetach = false, detachCount = 0, detachWork = async () => {}, attachWork = async () => {};
  const events: object[] = [];
  const sent: string[] = [], calls: {source: object; method: string; params: unknown}[] = [], lookups: string[] = [];
  let releaseReply: () => Promise<unknown> = async () => ({released: true, status: 'released', pendingReads: 0});
  let navigationError: Error | undefined;
  const reopen = () => createRelay({state, lease, uuid: counter(), now: () => 0, hasTab, tabOfTarget: async target => (lookups.push(target), Number(target.slice(7))), attach: () => attachWork(),
    async detach() { detachCount++; await detachWork(); if (failDetach) throw new Error('unknown detach outcome'); },
    async send(source, method, params) {
      sent.push(method);
      calls.push({source, method, params});
      if (failDownload) throw new Error('unknown download release outcome');
      if (method === 'Page.navigate' && navigationError) throw navigationError;
      return method === 'Aux.releaseDownloads' ? releaseReply() : {};
    },
    isPicking: () => false, validate: undefined, emit: event => (events.push(event), true),
  });
  return {relay: reopen(), reopen, state, events, sent, calls, lookups, detachCount: () => detachCount, failDownload: (value: boolean) => { failDownload = value; }, failDetach: (value: boolean) => { failDetach = value; },
    failNavigation: (error: Error) => { navigationError = error; }, onRelease: (work: () => Promise<unknown>) => { releaseReply = work; },
    onDetach: (work: () => Promise<void>) => { detachWork = work; }, onAttach: (work: () => Promise<void>) => { attachWork = work; }};
}

test('unknown download release preserves both lease and attachment for retry', async () => {
  const {relay, state, sent, detachCount, failDownload} = await fixture();
  failDownload(true);
  await assert.rejects(relay.closeTask('task'), /unknown download release outcome/);
  assert.equal((await state.read()).attachments.session?.downloadLease, 'download-lease');
  assert.equal(detachCount(), 0);
  await assert.rejects(relay.run('task', {}, 'Aux.debuggerDispatch', {sessionId: 'session', method: 'Page.enable'}, new AbortController().signal)!, /closing/);
  await assert.rejects(relay.downloadsOf('task', 4), /session is unavailable/);
  failDownload(false);
  await relay.closeTask('task');
  assert.deepEqual(await state.read(), EMPTY_RELAY);
  assert.deepEqual(sent, ['Aux.releaseDownloads', 'Aux.releaseDownloads']);
});

test('relay task closure fences new attachments until its captured cleanup finishes', {timeout: 5_000}, async () => {
  const {relay, state, onDetach} = await fixture();
  let finish!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
  onDetach(async () => { entered(); await gate; });
  const closing = relay.closeTask('task');
  await started;
  try {
    await assert.rejects(relay.run('task', {}, 'Aux.debuggerAttach', {targetId: 'target-5'}, new AbortController().signal)!, /closing/);
  } finally {
    finish();
    await closing;
  }
  assert.deepEqual(await state.read(), EMPTY_RELAY);
});

test('a command whose signal was aborted before it got here closes its task and is refused, as one aborted later is', async () => {
  const {relay, state, sent} = await fixture();
  const stopped = new AbortController();
  stopped.abort();
  await assert.rejects(relay.run('task', {}, 'Aux.debuggerAttach', {targetId: 'target-5'}, stopped.signal)!, /closing/);
  await relay.closeTask('task');
  assert.deepEqual([await state.read(), sent], [EMPTY_RELAY, ['Aux.releaseDownloads']]);
});

test('relay closure waits for an already issued attachment before taking its cleanup snapshot', {timeout: 5_000}, async () => {
  const {relay, state, onAttach, detachCount} = await fixture();
  let finish!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
  onAttach(async () => { entered(); await gate; });
  const attaching = relay.run('task', {}, 'Aux.debuggerAttach', {targetId: 'target-5'}, new AbortController().signal)!;
  await started;
  let settled = false;
  const closing = relay.closeTask('task').then(() => { settled = true; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    assert.equal(detachCount(), 0);
  } finally {
    finish();
    await attaching;
    await closing;
  }
  assert.equal(detachCount(), 2);
  assert.deepEqual(await state.read(), EMPTY_RELAY);
});

test('a task closes without waiting for a page command the page never answers: the detach fails it', {timeout: 5_000}, async () => {
  const lease = createLease({uuid: counter(), isServiceWorker: true});
  const state = createState(fakeBrowser().wake().chrome.storage.session, lease).slot<RelayState>('relay', EMPTY_RELAY);
  let fail!: (error: Error) => void;
  const detached: number[] = [];
  const relay = createRelay({state, lease, uuid: counter(), now: () => 0, hasTab: async () => true, tabOfTarget: async () => 4, attach: async () => {},
    // The browser fails a command still waiting when its debugger detaches.
    async detach(tabId) { detached.push(tabId); fail(new Error('Detached while handling command.')); },
    send: (_, method) => method === 'Runtime.evaluate' ? new Promise((_, reject) => { fail = reject; }) : Promise.resolve({}),
    isPicking: () => false, validate: undefined, emit: () => true});
  const signal = new AbortController().signal;
  const {sessionId} = await relay.run('task', {}, 'Aux.debuggerAttach', {targetId: 'target-4'}, signal) as {sessionId: string};
  const hung = relay.run('task', {}, 'Aux.debuggerDispatch', {sessionId, method: 'Runtime.evaluate', params: {expression: 'new Promise(() => {})', awaitPromise: true}}, signal)!;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await relay.run('task', {}, 'Aux.debuggerCloseTask', {}, signal), {closed: true});
  await assert.rejects(hung, /Detached/);
  assert.deepEqual([detached, await state.read()], [[4], EMPTY_RELAY]);
  // The tab is free again: another chat's task may attach it.
  assert.ok(await relay.run('other', {}, 'Aux.debuggerAttach', {targetId: 'target-4'}, signal));
});

test('a dispatch whose attachment was let go while it was on its way sends nothing (another task may hold the tab by then)', async () => {
  const lease = createLease({uuid: counter(), isServiceWorker: true});
  const state = createState(fakeBrowser().wake().chrome.storage.session, lease).slot<RelayState>('relay', EMPTY_RELAY);
  const sent: string[] = [];
  let checking!: () => void;
  const relay = createRelay({state, lease, uuid: counter(), now: () => 0, hasTab: async () => true, tabOfTarget: async () => 4, attach: async () => {}, detach: async () => {},
    send: async (_, method) => void sent.push(method), isPicking: () => false, emit: () => true,
    // The chosen tab's check is under way when the task closes.
    validate: () => new Promise(resolve => { checking = () => resolve(undefined); }), tabUrl: async () => undefined});
  const signal = new AbortController().signal, reference = {targetId: 'target-4', url: 'https://example.com/', documentCapability: 'cap'};
  const attaching = relay.run('task', {}, 'Aux.debuggerAttach', {targetId: 'target-4', reference}, signal)!;
  await new Promise(resolve => setImmediate(resolve));
  checking();
  const {sessionId} = await attaching as {sessionId: string};
  const dispatching = relay.run('task', {}, 'Aux.debuggerDispatch', {sessionId, method: 'Input.dispatchMouseEvent', params: {type: 'mousePressed', x: 1, y: 1}}, signal)!;
  await new Promise(resolve => setImmediate(resolve));
  // The close finishes while the dispatch is still being checked.
  await relay.closeTask('task');
  checking();
  await assert.rejects(dispatching, {message: REFUSALS.session});
  assert.ok(!sent.includes('Input.dispatchMouseEvent'), sent.join(' '));
});

test('unknown detach preserves custody without retrying a completed download release', async () => {
  const {relay, reopen, state, sent, failDetach} = await fixture();
  failDetach(true);
  await assert.rejects(relay.closeTask('task'), /unknown detach outcome/);
  assert.ok((await state.read()).attachments.session);
  assert.equal((await state.read()).attachments.session?.downloadLease, undefined);
  failDetach(false);
  await assert.rejects(reopen().run('task', {}, 'Aux.debuggerAttach', {targetId: 'target-5'}, new AbortController().signal)!, /closing/);
  await reopen().closeTask('task');
  assert.deepEqual(await state.read(), EMPTY_RELAY);
  assert.deepEqual(sent, ['Aux.releaseDownloads']);
});

test('navigation preserves a definitive Chrome rejection and distinguishes loss after dispatch', async () => {
  const {relay, failNavigation, sent} = await fixture();
  const signal = new AbortController().signal;
  const navigate = () => relay.run('task', {}, 'Aux.debuggerDispatch', {
    sessionId: 'session', method: 'Page.navigate', params: {url: 'http://['},
  }, signal)!;
  for (const reply of [
    {code: -32000, message: 'Cannot navigate to invalid URL'},
    {code: -32602, message: 'Invalid parameters'},
  ]) {
    const error = new Error(JSON.stringify(reply));
    failNavigation(error);
    await assert.rejects(navigate, value => value === error);
  }
  for (const message of ['Cannot navigate to invalid URL', 'Detached while handling command.',
    JSON.stringify({code: -32000, message: 'Inspected target navigated or closed'})]) {
    const error = new Error(message);
    failNavigation(error);
    await assert.rejects(navigate, {code: 'AUX_NAVIGATION_REPLY_LOST', cause: error, message});
  }
  assert.deepEqual(sent, Array(5).fill('Page.navigate'));
});

test('a target_closed detach proves closure only when the native tab is absent', async () => {
  for (const {reason, hasTab, proof} of [
    {reason: 'target_closed', hasTab: async () => false, proof: {targetClosed: true}},
    {reason: 'target_closed', hasTab: async () => true, proof: {targetStillPresent: true}},
    {reason: 'target_closed', hasTab: async () => { throw new Error('Tab inventory unavailable'); }, proof: {}},
    {reason: 'canceled_by_user', hasTab: async () => false, proof: {canceledByUser: true}},
  ]) {
    const {relay, events} = await fixture(hasTab);
    await relay.onDetach({tabId: 4}, reason);
    assert.deepEqual(events, [{method: 'aux.browserActionEvent', taskId: 'task', context: {},
      event: {method: 'Target.detachedFromTarget', sessionId: 'session',
        params: {sessionId: 'session', targetId: 'target-4', ...proof}}}]);
  }
});

test('a live detached tab can reattach only after the same task releases its original download lease', async () => {
  const {relay, state, calls, onRelease, detachCount} = await fixture(async () => true);
  const signal = new AbortController().signal;
  await relay.onDetach({tabId: 4}, 'target_closed');
  await assert.rejects(relay.run('another-task', {}, 'Aux.debuggerAttach', {targetId: 'target-4'}, signal)!, /Another chat/);
  assert.deepEqual(calls, []);
  onRelease(async () => { throw new Error('Release unavailable'); });
  await assert.rejects(relay.run('task', {}, 'Aux.debuggerAttach', {targetId: 'target-4'}, signal)!, /Release unavailable/);
  assert.equal((await state.read()).attachments.session?.downloadLease, 'download-lease');
  onRelease(async () => ({released: true, status: 'released', pendingReads: 0}));
  const {sessionId} = await relay.run('task', {}, 'Aux.debuggerAttach', {targetId: 'target-4'}, signal)! as {sessionId: string};
  assert.equal(detachCount(), 0, 'the retired debugger is already detached');
  assert.notEqual(sessionId, 'session');
  assert.equal((await state.read()).attachments[sessionId]?.targetId, 'target-4');
  assert.deepEqual(calls, [
    {source: {tabId: 4}, method: 'Aux.releaseDownloads', params: {lease: 'download-lease', targetId: 'target-4'}},
    {source: {tabId: 4}, method: 'Aux.releaseDownloads', params: {lease: 'download-lease', targetId: 'target-4'}},
    {source: {tabId: 4}, method: 'Aux.beginDownloads', params: {}},
  ]);
});

test('detached cleanup sends only original identities and waits for a terminal release receipt', async () => {
  const {relay, state, onRelease, calls, lookups, detachCount} = await fixture();
  let finish!: (value: unknown) => void, entered!: () => void;
  const gate = new Promise(resolve => { finish = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
  onRelease(() => { entered(); return gate; });
  await relay.onDetach({tabId: 4}, 'target_closed');
  assert.equal((await state.read()).attachments.session?.downloadLease, 'download-lease');
  let settled = false;
  const closing = relay.closeTask('task').then(() => { settled = true; });
  try {
    await Promise.race([started, closing]);
    assert.equal(settled, false);
    assert.equal((await state.read()).attachments.session?.downloadLease, 'download-lease');
    assert.deepEqual(calls, [{source: {tabId: 4}, method: 'Aux.releaseDownloads', params: {lease: 'download-lease', targetId: 'target-4'}}]);
    assert.deepEqual(lookups, []);
    assert.equal(detachCount(), 0);
    await assert.rejects(relay.run('task', {}, 'Aux.debuggerAttach', {targetId: 'target-5'}, new AbortController().signal)!, /closing/);
  } finally {
    finish({released: true, status: 'released', pendingReads: 0});
    await closing;
  }
  assert.deepEqual(await state.read(), EMPTY_RELAY);
});

test('quiet native expiry completes cleanup only through an explicit already-absent receipt', async () => {
  const {relay, state, onRelease} = await fixture();
  onRelease(async () => ({released: true, status: 'already-absent', pendingReads: 0}));
  await relay.closeTask('task');
  assert.deepEqual(await state.read(), EMPTY_RELAY);
});

test('old and malformed release replies retain closing custody and can retry from terminal proof', async () => {
  const replies = [undefined, null, {}, [], {released: false, status: 'released', pendingReads: 0},
    {released: true, status: 'pending', pendingReads: 0}, {released: true, status: 'released', pendingReads: 1},
    {released: true, status: 'released', pendingReads: '0'}, {released: true, status: 'released', pendingReads: -1},
    {released: true, status: ['released'], pendingReads: 0}, {released: true, status: 'already-absent', pendingReads: 0, extra: true},
    Object.assign(Object.create({released: true, status: 'released', pendingReads: 0}), {one: 1, two: 2, three: 3})];
  for (const reply of replies) {
    const {relay, reopen, state, onRelease, detachCount} = await fixture();
    onRelease(async () => reply);
    await assert.rejects(relay.closeTask('task'), /cleanup.*confirmed/);
    assert.equal((await state.read()).attachments.session?.downloadLease, 'download-lease');
    assert.equal((await state.read()).closingTasks?.task, true);
    assert.equal(detachCount(), 0);
    onRelease(async () => ({released: true, status: 'already-absent', pendingReads: 0}));
    await reopen().closeTask('task');
    assert.deepEqual(await state.read(), EMPTY_RELAY);
  }
});

test('unknown token, identity and teardown errors retain the captured lease', async () => {
  for (const message of ['Unknown or evicted lease', 'Original target mismatch', 'Original profile manager unavailable']) {
    const {relay, state, onRelease, detachCount} = await fixture();
    onRelease(async () => { throw new Error(message); });
    await assert.rejects(relay.closeTask('task'), {message});
    assert.equal((await state.read()).attachments.session?.downloadLease, 'download-lease');
    assert.equal(detachCount(), 0);
  }
});

test('historical missing target identity is refused without a lookup or native release attempt', async () => {
  const {relay, state, calls, lookups, detachCount} = await fixture();
  await state.update(value => {
    const {targetId: _, ...historical} = value.attachments.session!;
    return {...value, attachments: {session: historical}};
  });
  await assert.rejects(relay.closeTask('task'), /target identity/);
  assert.equal((await state.read()).attachments.session?.downloadLease, 'download-lease');
  assert.deepEqual(calls, []);
  assert.deepEqual(lookups, []);
  assert.equal(detachCount(), 0);
});

test('a detach event with no outstanding download lease is completed cleanup', async () => {
  const {relay, state} = await fixture();
  await state.update(value => {
    const {downloadLease: _, ...attachment} = value.attachments.session!;
    return {...value, attachments: {session: attachment}};
  });
  await relay.onDetach({tabId: 4}, 'target_closed');
  await relay.closeTask('task');
  assert.deepEqual(await state.read(), EMPTY_RELAY);
});

test('concurrent Fetch.enable and child detach update fetching and children from latest state without lost updates', async () => {
  const lease = createLease({uuid: counter(), isServiceWorker: true});
  const state = createState(fakeBrowser().wake().chrome.storage.session, lease).slot<RelayState>('relay', EMPTY_RELAY);
  await state.update(() => ({
    contexts: {task: {}},
    attachments: {session: {taskId: 'task', tabId: 4, targetId: 'target-4', children: ['child-1', 'child-2'], fetching: []}},
  }));
  const gates = new Map<string, PromiseWithResolvers<unknown>>();
  const relay = createRelay({
    state,
    lease,
    uuid: counter(),
    now: () => 0,
    hasTab: async () => true,
    tabOfTarget: async () => 4,
    attach: async () => {},
    detach: async () => {},
    send(source, method) {
      if (method === 'Fetch.enable') {
        const key = source.sessionId ?? '';
        const gate = Promise.withResolvers<unknown>();
        gates.set(key, gate);
        return gate.promise;
      }
      return Promise.resolve({});
    },
    isPicking: () => false,
    validate: undefined,
    emit: () => true,
  });
  const signal = new AbortController().signal;
  const rootEnable = relay.run('task', {}, 'Aux.debuggerDispatch', {sessionId: 'session', method: 'Fetch.enable'}, signal)!;
  const childEnable = relay.run('task', {}, 'Aux.debuggerDispatch', {sessionId: 'child-1', method: 'Fetch.enable'}, signal)!;
  while (gates.size < 2) await new Promise(resolve => setImmediate(resolve));
  gates.get('')!.resolve({});
  gates.get('child-1')!.resolve({});
  await Promise.all([rootEnable, childEnable]);
  assert.deepEqual((await state.read()).attachments.session?.fetching.toSorted(), ['', 'child-1']);
  await relay.run('task', {}, 'Aux.debuggerDetach', {sessionId: 'child-1'}, signal);
  const after = (await state.read()).attachments.session!;
  assert.deepEqual(after.children, ['child-2']);
  assert.deepEqual(after.fetching, ['']);
});

test('onDetach checks hasTab for non-user detach reasons and proves targetStillPresent when tab survives', async () => {
  for (const [reason, tabExists, expected] of [
    ['target_closed', true, {targetStillPresent: true}],
    ['replaced_with_devtools', true, {targetStillPresent: true}],
    [undefined, true, {targetStillPresent: true}],
    ['target_closed', false, {targetClosed: true}],
    ['canceled_by_user', true, {canceledByUser: true}],
  ] as const) {
    const lease = createLease({uuid: counter(), isServiceWorker: true});
    const state = createState(fakeBrowser().wake().chrome.storage.session, lease).slot<RelayState>('relay', EMPTY_RELAY);
    await state.update(() => ({
      contexts: {task: {accountId: 0}},
      attachments: {session: {taskId: 'task', tabId: 4, targetId: 'target-4', children: [], fetching: []}},
    }));
    const emitted: {event?: {method?: string; params?: Record<string, unknown>}}[] = [];
    let checked = 0;
    const relay = createRelay({
      state,
      lease,
      uuid: counter(),
      now: () => 0,
      hasTab: async () => { checked++; return tabExists; },
      tabOfTarget: async () => 4,
      attach: async () => {},
      detach: async () => {},
      send: async () => ({}),
      isPicking: () => false,
      validate: undefined,
      emit: message => { emitted.push(message as never); return true; },
    });
    await relay.onDetach({tabId: 4}, reason);
    assert.equal(checked, reason === 'canceled_by_user' ? 0 : 1);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0]?.event?.method, 'Target.detachedFromTarget');
    assert.deepEqual(emitted[0]?.event?.params, {sessionId: 'session', targetId: 'target-4', ...expected});
  }
});

test('attach passes the freshly rebound documentCapability to Aux.beginDownloads when a parked tab navigated before reattach', async () => {
  const lease = createLease({uuid: counter(), isServiceWorker: true});
  const state = createState(fakeBrowser().wake().chrome.storage.session, lease).slot<RelayState>('relay', EMPTY_RELAY);
  const sent: {method: string; params: Record<string, unknown> | undefined}[] = [];
  const staleRef = {targetId: 'target-4', url: 'https://example.com/old', documentCapability: 'cap-old'};
  const freshRef = {targetId: 'target-4', url: 'https://example.com/new', documentCapability: 'cap-fresh'};
  const relay = createRelay({
    state,
    lease,
    uuid: counter(),
    now: () => 0,
    hasTab: async () => true,
    tabOfTarget: async () => 4,
    attach: async () => {},
    detach: async () => {},
    send: async (_source, method, params) => {
      sent.push({method, params: params as Record<string, unknown> | undefined});
      return method === 'Aux.beginDownloads' ? {lease: 'lease-1'} : {};
    },
    isPicking: () => false,
    validate: async ref => (ref.documentCapability === 'cap-fresh' ? undefined : 'stale'),
    tabUrl: async () => 'https://example.com/new',
    rebind: async () => freshRef,
    emit: () => true,
  });
  const attached = await relay.run('task', {}, 'Aux.debuggerAttach', {targetId: 'target-4', reference: staleRef}, new AbortController().signal) as {sessionId: string};
  assert.ok(attached.sessionId);
  const begin = sent.find(call => call.method === 'Aux.beginDownloads');
  assert.deepEqual(begin?.params, {__auxDocumentCapability: 'cap-fresh'});
});

test('relay allows CDP console/mock/throttle/emulate methods and forwards Log.entryAdded events', async () => {
  const {relay, events, sent} = await fixture(async () => true);
  const signal = new AbortController().signal;
  for (const method of [
    'Runtime.enable', 'Log.enable', 'Fetch.fulfillRequest', 'Network.emulateNetworkConditions',
    'Emulation.setCPUThrottlingRate', 'Emulation.clearDeviceMetricsOverride', 'Emulation.setEmulatedMedia',
    'Emulation.setUserAgentOverride', 'Emulation.setDeviceMetricsOverride',
  ]) {
    assert.ok(ALLOWED_METHODS.has(method), `${method} must be in ALLOWED_METHODS`);
    await relay.run('task', {}, 'Aux.debuggerDispatch', {sessionId: 'session', method, params: {}}, signal);
  }
  assert.equal(sent.length, 9);
  relay.onEvent({tabId: 4}, 'Log.entryAdded', {entry: {level: 'error', text: 'CORS blocked'}});
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(events.length, 1);
  assert.deepEqual((events[0] as {event?: unknown}).event, {
    method: 'Log.entryAdded',
    sessionId: 'session',
    params: {entry: {level: 'error', text: 'CORS blocked'}},
  });
});

test('relay caches capability validation for high-frequency Network telemetry and decouples telemetry from command replies', async () => {
  const lease = createLease({uuid: counter(), isServiceWorker: true});
  const state = createState(fakeBrowser().wake().chrome.storage.session, lease).slot<RelayState>('relay', EMPTY_RELAY);
  let validations = 0;
  let releasePendingValidation: (() => void) | undefined;
  let holdNextValidation = false;
  const emitted: {event?: {method?: string}}[] = [];
  const relay = createRelay({
    state,
    lease,
    uuid: counter(),
    now: () => 0,
    hasTab: async () => true,
    tabOfTarget: async () => 4,
    attach: async () => {},
    detach: async () => {},
    send: async (_source, method) => (method === 'Aux.beginDownloads' ? {lease: 'l1'} : {ok: true}),
    isPicking: () => false,
    validate: async () => {
      validations++;
      if (holdNextValidation) {
        holdNextValidation = false;
        await new Promise<void>(resolve => { releasePendingValidation = resolve; });
      }
      return undefined;
    },
    tabUrl: async () => 'https://example.com/',
    emit: event => (emitted.push(event as {event?: {method?: string}}), true),
  });
  const signal = new AbortController().signal;
  const ref = {targetId: 'target-4', url: 'https://example.com/', documentCapability: 'cap-1'};
  const {sessionId} = await relay.run('task', {}, 'Aux.debuggerAttach', {targetId: 'target-4', reference: ref}, signal) as {sessionId: string};
  const beforeEvents = validations;
  // Burst of 20 Network.* telemetry events reuses the already-validated capability (0 extra validate IPCs).
  for (let i = 0; i < 20; i++) {
    relay.onEvent({tabId: 4}, 'Network.requestWillBeSent', {requestId: `r-${i}`});
  }
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(validations, beforeEvents, 'Network.* telemetry events skip redundant validateTabReferences IPCs');
  assert.equal(emitted.filter(e => e.event?.method === 'Network.requestWillBeSent').length, 20);
  // Main-frame navigation invalidates the cached capability so the next check re-validates.
  relay.onEvent({tabId: 4}, 'Page.frameNavigated', {frame: {id: 'F1', url: 'https://example.com/next'}});
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(validations > beforeEvents, 'main-frame navigation invalidates capability cache');
  // Command dispatch still succeeds cleanly without being blocked by telemetry queue.
  assert.deepEqual(await relay.run('task', {}, 'Aux.debuggerDispatch', {sessionId, method: 'Page.getFrameTree', params: {}}, signal), {ok: true});
  releasePendingValidation?.();
});
