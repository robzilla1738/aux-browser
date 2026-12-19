import assert from 'node:assert/strict';
import {test} from 'node:test';

const {createBrowserCapture, BROWSER_BUNDLE_ID} = await import(new URL('../src/context-awareness/capture.ts', import.meta.url).href);

function harness({agentTabs = [], active = undefined, field = {sensitive: false}, agentFocused = () => false} = {}) {
  let clock = 1_000_000;
  const queue = [], listeners = {events: new Set(), opens: new Set()}, captures = [], events = [], trees = new Map(), docs = [];
  const timers = {set: (callback, ms) => {
    const entry = {at: clock + ms, callback};
    queue.push(entry);
    return entry;
  }, clear: entry => void queue.splice(queue.indexOf(entry) >>> 0, queue.includes(entry) ? 1 : 0)};
  /** Moves the clock, firing every timer due on the way, in order. */
  const advance = async ms => {
    const until = clock + ms;
    for (;;) {
      queue.sort((a, b) => a.at - b.at);
      const next = queue[0];
      if (!next || next.at > until) break;
      queue.shift();
      clock = next.at;
      next.callback();
      await new Promise(resolve => setImmediate(resolve));
    }
    clock = until;
    await new Promise(resolve => setImmediate(resolve));
  };
  let opened = false;
  const evals = [];
  const cdp = {
    async send(method, params) {
      if (!opened) {
        opened = true;
        for (const listener of listeners.opens) listener();
      }
      if (method === 'Target.getBrowserContexts') return {browserContextIds: ['incognito'], defaultBrowserContextId: 'default'};
      if (method === 'Target.attachToTarget') return {sessionId: `s-${params.targetId}`};
      if (method === 'Page.getFrameTree') return {frameTree: {frame: {id: 'f'}}};
      if (method === 'Page.createIsolatedWorld') return {executionContextId: 1};
      if (method === 'Runtime.evaluate') {
        evals.push(params);
        if (params.expression.startsWith('(() =>')) return {result: {value: field}};
        const id = [...trees.keys()].find(key => key === lastAttached) ?? lastAttached, entry = trees.get(id);
        entry?.during?.();
        return {result: {value: {tree: entry?.tree ?? '- heading "Hello"', redactions: {inspected: 0, byRule: {}}}}};
      }
      if (method === 'Network.getCookies') return {cookies: [{name: 'SID', value: 'x'}]};
      return {};
    },
    onEvent: listener => (listeners.events.add(listener), () => listeners.events.delete(listener)),
    onOpen: listener => (listeners.opens.add(listener), () => listeners.opens.delete(listener)),
    close() {},
  };
  let lastAttached;
  const send = cdp.send;
  cdp.send = (method, params, sessionId) => {
    if (method === 'Target.attachToTarget') lastAttached = params.targetId;
    return send(method, params, sessionId);
  };
  const capture = createBrowserCapture({
    connect: () => cdp, isCurrent: () => true, allowed: () => ({allowed: true}), agentOwned: id => agentTabs.includes(id),
    activeTab: async () => active, agentWindowFocused: accountId => agentFocused(accountId), logger: {info() {}, warn() {}},
    recordCapture: async entry => (captures.push(entry), {changed: true}),
    recordEvent: async (_accountId, input) => void events.push(input),
    fetch: async url => (docs.push(String(url)), new Response('A'.repeat(40_000), {status: 200})),
    now: () => clock, timers,
  });
  const target = (targetId, url, browserContextId = 'default', type = 'page') => {
    for (const listener of listeners.events) listener({method: 'Target.targetInfoChanged', params: {targetInfo: {targetId, type, url, title: `Title ${targetId}`, browserContextId}}});
  };
  return {capture, advance, target, captures, events, trees, docs, evals, setActive: id => (active = id)};
}

test('start: discovery is never captured; only the person\'s http(s) tabs in the default context are', async () => {
  const h = harness({agentTabs: ['agent'], active: 'tab'});
  h.capture.start(0, 1);
  await h.advance(10);
  h.target('tab', 'https://example.com/');
  await h.advance(5000);
  assert.deepEqual(h.captures.length, 0, 'within 3 s of connecting a target is discovery');
  h.capture.reportNativeAttention({bundleId: BROWSER_BUNDLE_ID, idleSeconds: 1});
  h.capture.reportTabSignal({targetId: 'tab', url: 'https://example.com/', kind: 'activation', dwelled: false});
  for (const [id, url, context] of [['agent', 'https://example.com/a', 'default'], ['incog', 'https://example.com/i', 'incognito'], ['file', 'file:///x', 'default']]) h.target(id, url, context);
  h.target('tab', 'https://example.com/next');
  await h.advance(2100);
  assert.deepEqual(h.captures.map(entry => [entry.targetId, entry.trigger, entry.shape]), [['tab', 'navigation', 'aria']], 'a navigation in the active, attended tab after 2 s');
  // The same URL again waits 60 s and is a sweep re-read of a sweep member.
  h.target('tab', 'https://example.com/next');
  await h.advance(30_000);
  assert.equal(h.captures.length, 1);
  await h.advance(31_000);
  assert.deepEqual(h.captures.at(-1).trigger, 'sweep');
});

test('an activation waits 15 s since the last capture; a capture whose address changes meanwhile is discarded', async () => {
  const h = harness({active: 'tab'});
  h.capture.start(0, 1);
  await h.advance(3100);
  h.capture.reportNativeAttention({bundleId: BROWSER_BUNDLE_ID, idleSeconds: 1});
  h.capture.reportTabSignal({targetId: 'tab', url: 'https://example.com/', kind: 'activation', dwelled: false});
  h.target('tab', 'https://example.com/');
  await h.advance(2100);
  assert.equal(h.captures.length, 1);
  h.capture.reportTabSignal({targetId: 'tab', url: 'https://example.com/', kind: 'activation'});
  await h.advance(10_000);
  assert.equal(h.captures.length, 1, 'not before 15 s');
  h.trees.set('tab', {tree: '- heading "Moved"', during: () => h.target('tab', 'https://example.com/elsewhere')});
  await h.advance(6000);
  // The capture of the old address was discarded; the new address is its own navigation, captured 2 s later.
  assert.ok(!h.captures.some(entry => entry.url === 'https://example.com/' && entry.content.includes('Moved')), 'the address changed during the snapshot');
  assert.equal(h.captures.at(-1).url, 'https://example.com/elsewhere');
});

test('a Google Docs document is read as text, at most 32,000 bytes, through its export', async () => {
  const h = harness({active: 'doc'});
  h.capture.start(0, 1);
  await h.advance(3100);
  h.capture.reportNativeAttention({bundleId: BROWSER_BUNDLE_ID, idleSeconds: 1});
  h.capture.reportTabSignal({targetId: 'doc', url: 'https://docs.google.com/document/u/1/d/abc/edit', kind: 'activation', dwelled: false});
  h.target('doc', 'https://docs.google.com/document/u/1/d/abc/edit');
  await h.advance(2100);
  assert.deepEqual([h.docs, h.captures[0].shape, Buffer.byteLength(h.captures[0].content)], [['https://docs.google.com/document/u/1/d/abc/export?format=txt'], 'text', 32_000]);
});

test('native signals: another app\'s and an unattributed one are dropped; typed text in a sensitive field is never recorded', async () => {
  const h = harness({active: 'tab', field: {sensitive: true}});
  h.capture.start(0, 1);
  await h.advance(3100);
  h.target('tab', 'https://example.com/');
  h.capture.reportTabSignal({targetId: 'tab', url: 'https://example.com/', kind: 'activation', dwelled: false});
  await h.capture.reportNativeBrowserSignal({bundleId: 'com.apple.Notes', kind: 'mouse.click'});
  await h.capture.reportNativeBrowserSignal({bundleId: BROWSER_BUNDLE_ID, kind: 'keyboard.text_started'});
  await h.capture.reportNativeBrowserSignal({bundleId: BROWSER_BUNDLE_ID, kind: 'keyboard.text_input', text: 'hunter2', characterCount: 7});
  await h.capture.reportNativeBrowserSignal({bundleId: BROWSER_BUNDLE_ID, kind: 'mouse.click', button: 'left', clickCount: 1});
  assert.deepEqual(h.events.map(event => [event.kind, event.content, event.payload]), [['keyboard.text_input', undefined, {kind: 'keyboard.text_input', characterCount: 7}],
    ['mouse.click', undefined, {kind: 'mouse.click', button: 'left', clickCount: 1}]]);
  const stats = h.capture.stats();
  assert.deepEqual([stats.native.foreignBundle, stats.native.suppressed.sensitiveField], [1, 1]);
  // probeField must run in the isolated world (contextId set), never touching the page's main world.
  const fieldProbes = h.evals.filter(call => call.expression.startsWith('(() =>'));
  assert.ok(fieldProbes.length >= 1 && fieldProbes.every(call => call.contextId === 1), 'probeField runs in isolated world');
  // Context awareness queue recognizes session.started / session.ended as attention sightings.
  const {isAttentionSighting} = await import(new URL('../src/context-awareness/queue.ts', import.meta.url).href);
  assert.equal(isAttentionSighting({kind: 'session.started', payload: {}}), true);
  assert.equal(isAttentionSighting({kind: 'session.ended', payload: {}}), true);
});

test('native signals while one of Aux\'s agent surfaces has focus are the agent UI\'s, not the page\'s: dropped and counted (2.4)', async () => {
  let focused = true;
  const h = harness({active: 'tab', agentFocused: accountId => accountId === 0 && focused});
  h.capture.start(0, 1);
  await h.advance(3100);
  h.target('tab', 'https://example.com/');
  h.capture.reportTabSignal({targetId: 'tab', url: 'https://example.com/', kind: 'activation', dwelled: false});
  await h.capture.reportNativeBrowserSignal({bundleId: BROWSER_BUNDLE_ID, kind: 'mouse.click', button: 'left', clickCount: 1});
  await h.capture.reportNativeBrowserSignal({bundleId: BROWSER_BUNDLE_ID, kind: 'keyboard.submit'});
  assert.deepEqual([h.events, h.capture.stats().native.suppressed.agentUi], [[], 2]);
  focused = false;
  await h.capture.reportNativeBrowserSignal({bundleId: BROWSER_BUNDLE_ID, kind: 'mouse.click', button: 'left', clickCount: 1});
  assert.deepEqual([h.events.map(event => event.kind), h.capture.stats().native.suppressed.agentUi], [['mouse.click'], 2]);
});

test('the agent surfaces\' reports say which has focus, until they go stale', async () => {
  const {attentionOf, liveSurfaces} = await import(new URL('../src/namespaces/ui-attention.ts', import.meta.url).href);
  const daemon = {}, now = Date.now();
  attentionOf(daemon).set(0, new Map([['panel', {surfaceId: 'panel', focused: true, visible: true, updatedAt: now - 1000}], ['old', {surfaceId: 'old', focused: true, visible: true, updatedAt: now - 61_000}],
    ['hidden', {surfaceId: 'hidden', focused: false, visible: false, updatedAt: now - 31_000}]]));
  assert.deepEqual([liveSurfaces(daemon, 0, now).map(surface => surface.surfaceId), liveSurfaces(daemon, 1, now)], [['panel'], []]);
});

test('tab signals keep their order, and stop clears everything', async () => {
  const h = harness();
  h.capture.start(0, 1);
  h.capture.reportTabSignal({targetId: 'a', url: 'https://a.test/', kind: 'activation', observedAt: 10, sequence: 2, dwelled: false});
  h.capture.reportTabSignal({targetId: 'b', url: 'https://b.test/', kind: 'activation', observedAt: 10, sequence: 1, dwelled: false});
  h.capture.reportTabSignal({targetId: 'c', url: 'https://c.test/', kind: 'activation', dwelled: false});
  assert.deepEqual(h.capture.stats().signals.activation, 3);
  h.capture.stop();
  assert.equal(h.capture.account(), undefined);
});
