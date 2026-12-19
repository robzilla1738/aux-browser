// Reusable flattened CDP sessions for Remote Control browser live view (src/remote/live-view.ts):
// 100 captures issue 302 CDP commands (vs 500 before), zero Runtime/DOM/Page.enable side effects,
// prompt detach on idle/target change/forget/LRU eviction/close, and single-retry recovery on stale sessions.
import assert from 'node:assert/strict';
import {test} from 'node:test';

const {LIVE_VIEW_IDLE_MS, createBrowserViews} = await import(new URL('../src/remote/live-view.ts', import.meta.url).href);

function fakeCdp({failOn} = {}) {
  const sent = [], attached = new Map();
  let nextSession = 1, frameSeq = 0;
  const cdp = {
    sent,
    attached,
    async send(method, params, sessionId) {
      sent.push({method, params, sessionId: sessionId ?? null});
      if (failOn?.(method, params, sessionId)) throw new Error(`CDP error on ${method} (${sessionId ?? 'root'})`);
      if (method === 'Target.attachToTarget') {
        assert.equal(params.flatten, true, 'must use flattened CDP session');
        const id = `S${nextSession++}`;
        attached.set(id, params.targetId);
        return {sessionId: id};
      }
      if (method === 'Target.detachFromTarget') {
        attached.delete(params.sessionId);
        return {};
      }
      assert.ok(sessionId && attached.has(sessionId), `${method} requires a live attached session`);
      if (method === 'Page.getLayoutMetrics') {
        return {
          cssVisualViewport: {pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800},
          layoutViewport: {pageX: 0, pageY: 0, clientWidth: 2560, clientHeight: 1600},
          cssLayoutViewport: {pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800},
        };
      }
      if (method === 'Page.captureScreenshot') {
        return {data: Buffer.from(`jpeg-${++frameSeq}`).toString('base64')};
      }
      if (method === 'Target.getTargetInfo') {
        return {targetInfo: {title: `Tab ${attached.get(sessionId)}`, url: `https://example.com/${attached.get(sessionId)}`}};
      }
      throw new Error(`unexpected CDP method: ${method}`);
    },
  };
  return cdp;
}

const ALLOWED_METHODS = new Set(['Target.attachToTarget', 'Target.detachFromTarget', 'Page.getLayoutMetrics', 'Page.captureScreenshot', 'Target.getTargetInfo']);

test('100 consecutive captures reuse one flattened CDP session (302 commands total) and detach on idle', async t => {
  assert.equal(LIVE_VIEW_IDLE_MS, 2_500);
  t.mock.timers.enable({apis: ['setTimeout']});
  let clock = 0;
  const cdp = fakeCdp();
  const views = createBrowserViews({intervalMs: 500, now: () => clock});
  const target = {cdp, targetId: 'T1', url: 'https://example.com/T1'};
  let since = 0;

  for (let i = 0; i < 100; i++) {
    clock += 500;
    t.mock.timers.tick(500);
    const view = await views.read('1:chat', target, {since, live: true});
    assert.equal(view.kind, 'browser');
    assert.equal(view.live, true);
    assert.ok(view.image?.startsWith('data:image/jpeg;base64,'));
    since = view.at;
  }

  // Still attached right after capture 100 (1 attach + 100 * 3 = 301 commands).
  assert.equal(cdp.attached.size, 1);
  assert.equal(cdp.sent.length, 301);

  // Throttled poll within interval resets idle timer without taking a capture.
  t.mock.timers.tick(2_000);
  clock += 200;
  const throttled = await views.read('1:chat', target, {since, live: true});
  assert.equal(throttled.image, undefined);
  assert.equal(cdp.attached.size, 1);
  t.mock.timers.tick(1_000);
  assert.equal(cdp.attached.size, 1, 'idle timer was reset by live poll');

  // After 2,500 ms with no poll, session detaches cleanly.
  t.mock.timers.tick(1_500);
  await Promise.resolve();
  assert.equal(cdp.attached.size, 0, 'idle session detached');
  assert.equal(cdp.sent.length, 302, '1 attach + 100 * 3 capture commands + 1 detach = 302');
  assert.equal(cdp.sent.filter(call => call.method === 'Target.attachToTarget').length, 1);
  assert.equal(cdp.sent.filter(call => call.method === 'Target.detachFromTarget').length, 1);
  assert.ok(cdp.sent.every(call => ALLOWED_METHODS.has(call.method)), 'zero Runtime/DOM/Page.enable calls');
});

test('target change, null source, forget, LRU eviction, and close each detach promptly', async () => {
  let clock = 0;
  const cdp = fakeCdp();
  const views = createBrowserViews({intervalMs: 500, idleMs: 60_000, maxChats: 2, now: () => clock});

  // Target replacement on same view detaches old target immediately.
  clock += 500;
  await views.read('1:a', {cdp, targetId: 'T1', url: 'https://example.com/1'}, {since: 0, live: true});
  assert.deepEqual([...cdp.attached.values()], ['T1']);
  clock += 500;
  await views.read('1:a', {cdp, targetId: 'T2', url: 'https://example.com/2'}, {since: 0, live: true});
  assert.deepEqual([...cdp.attached.values()], ['T2']);

  // Second chat opens, then touch chat '1:a' so '1:b' is LRU, then open '1:c' to evict '1:b'.
  clock += 500;
  await views.read('1:b', {cdp, targetId: 'T3', url: 'https://example.com/3'}, {since: 0, live: true});
  assert.deepEqual([...cdp.attached.values()].sort(), ['T2', 'T3']);
  clock += 100;
  await views.read('1:a', {cdp, targetId: 'T2', url: 'https://example.com/2'}, {since: 0, live: true});
  clock += 500;
  await views.read('1:c', {cdp, targetId: 'T4', url: 'https://example.com/4'}, {since: 0, live: true});
  assert.deepEqual([...cdp.attached.values()].sort(), ['T2', 'T4'], 'LRU eviction detached T3');

  // forget() detaches immediately.
  views.forget('1:a');
  assert.deepEqual([...cdp.attached.values()], ['T4']);

  // Null source detaches immediately while keeping last frame.
  const closedTab = await views.read('1:c', null, {since: 0, live: false});
  assert.equal(closedTab.live, false);
  assert.ok(closedTab.image);
  assert.equal(cdp.attached.size, 0);

  // close() detaches every remaining active lease (daemon shutdown hook).
  clock += 500;
  await views.read('1:d', {cdp, targetId: 'T5', url: 'https://example.com/5'}, {since: 0, live: true});
  await views.read('1:e', {cdp, targetId: 'T6', url: 'https://example.com/6'}, {since: 0, live: true});
  assert.equal(cdp.attached.size, 2);
  await views.close();
  assert.equal(cdp.attached.size, 0, 'close detached all active sessions');
});

test('stale reused session detaches and retries once on a fresh attach before counting failure', async () => {
  let clock = 0, stale = false;
  const cdp = fakeCdp({
    failOn: (method, _params, sessionId) => stale && sessionId === 'S1' && method === 'Page.getLayoutMetrics',
  });
  const views = createBrowserViews({intervalMs: 500, idleMs: 60_000, now: () => clock});
  const target = {cdp, targetId: 'T1', url: 'https://example.com/T1'};

  clock += 500;
  const first = await views.read('1:s', target, {since: 0, live: true});
  assert.ok(first.image);
  assert.deepEqual([...cdp.attached.keys()], ['S1']);

  // Renderer swap invalidates S1: live view detaches S1, attaches S2, and succeeds on the retry.
  stale = true;
  clock += 500;
  const recovered = await views.read('1:s', target, {since: first.at, live: true});
  assert.ok(recovered.at > first.at && recovered.image, 'recovered transparently on first retry');
  assert.deepEqual([...cdp.attached.keys()], ['S2']);
  assert.equal(cdp.sent.filter(call => call.method === 'Target.detachFromTarget' && call.params.sessionId === 'S1').length, 1);

  // Subsequent poll reuses S2 with zero new attaches.
  clock += 500;
  const third = await views.read('1:s', target, {since: recovered.at, live: true});
  assert.ok(third.at > recovered.at && third.image);
  assert.equal(cdp.sent.filter(call => call.method === 'Target.attachToTarget').length, 2);
  await views.close();
  assert.equal(cdp.attached.size, 0);
});

test('double failure on stale retry counts one failure without looping, and finished chat detaches after still', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  let clock = 0, breakAll = false;
  const cdp = fakeCdp({
    failOn: method => breakAll && method === 'Page.captureScreenshot',
  });
  const views = createBrowserViews({intervalMs: 500, now: () => clock});
  const target = {cdp, targetId: 'T1', url: 'https://example.com/T1'};

  // Finished chat takes one still, then detaches on idle even if polled again with live: false.
  clock += 500;
  const still = await views.read('1:done', target, {since: 0, live: false});
  assert.ok(still.image && !still.live);
  assert.equal(cdp.attached.size, 1);
  t.mock.timers.tick(1_500);
  clock += 1_500;
  await views.read('1:done', target, {since: still.at, live: false});
  t.mock.timers.tick(1_000);
  await Promise.resolve();
  assert.equal(cdp.attached.size, 0, 'finished chat does not keep session attached while idle');

  // Re-attach while live, then fail both the stale session and its single fresh retry.
  clock += 500;
  await views.read('1:live', target, {since: 0, live: true});
  const attachesBefore = cdp.sent.filter(call => call.method === 'Target.attachToTarget').length;
  breakAll = true;
  clock += 500;
  const failed = await views.read('1:live', target, {since: 999, live: true});
  assert.equal(failed.image, undefined);
  assert.equal(cdp.sent.filter(call => call.method === 'Target.attachToTarget').length, attachesBefore + 1, 'retried exactly once');
  assert.equal(cdp.attached.size, 0, 'failed retry detached fresh session');

  // Throttled for intervalMs after the failure (no immediate re-attach).
  await views.read('1:live', target, {since: 999, live: true});
  assert.equal(cdp.sent.filter(call => call.method === 'Target.attachToTarget').length, attachesBefore + 1);
  await views.close();
});
