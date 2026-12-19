import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import {
  AUX_CURSOR_PATH,
  QUICK_GAP_MS,
  bezierControls,
  bezierPoint,
  clampToViewport,
  easeGhost,
  glideDurationMs,
  initialEntryPoint,
  inverseZoomScale,
  isBackToBack,
  quickDurationMs,
  scrollNudge,
} from './agent-cursor-motion.ts';
import {createAgentCursorController, type CursorEnv} from './agent-cursor.ts';
import {startCore, type Page} from './core.ts';
import type {ContentChrome, ContentListener} from './registry.ts';

function makeClock() {
  let time = 1000;
  let nextId = 1;
  const timers = new Map<number, {at: number; fn: () => void}>();
  const rafs = new Map<number, (ts: number) => void>();
  return {
    now: () => time,
    raf: (cb: (ts: number) => void) => {
      const id = nextId++;
      rafs.set(id, cb);
      return id;
    },
    cancelRaf: (id: number) => {
      rafs.delete(id);
    },
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, {at: time + Math.max(0, ms), fn});
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (id: ReturnType<typeof setTimeout>) => {
      timers.delete(id as unknown as number);
    },
    pendingRafCount: () => rafs.size,
    pendingTimerCount: () => timers.size,
  };
}

test('CursorMotion parity: logarithmic duration, quick back-to-back pace, upward-bowed Bezier, and GhostCursor easing', () => {
  assert.equal(glideDurationMs({x: 100, y: 100}, {x: 100.5, y: 100.5}), 0);
  const shortMs = glideDurationMs({x: 100, y: 100}, {x: 130, y: 100});
  const longMs = glideDurationMs({x: 0, y: 0}, {x: 1400, y: 900});
  assert.ok(shortMs >= 220 && shortMs < longMs && longMs <= 750, `expected 220 <= ${shortMs} < ${longMs} <= 750`);

  assert.equal(isBackToBack(1000, 1000 + QUICK_GAP_MS), true);
  assert.equal(isBackToBack(1000, 1000 + QUICK_GAP_MS + 1), false);
  assert.equal(isBackToBack(undefined, 1200), false);
  assert.equal(quickDurationMs(300), 100);
  assert.equal(quickDurationMs(90), 60);
  assert.equal(quickDurationMs(0), 0);

  const [rc1, rc2] = bezierControls({x: 100, y: 300}, {x: 500, y: 300});
  assert.ok(rc1.y < 300 && rc2.y < 300, 'rightward arc bows upward');
  assert.ok(300 - rc1.y <= 60.001, 'arc height capped at 60 px');
  const [lc1, lc2] = bezierControls({x: 500, y: 300}, {x: 100, y: 300});
  assert.ok(lc1.y < 300 && lc2.y < 300, 'leftward arc also bows upward');

  const mid = bezierPoint(0.5, {x: 100, y: 300}, rc1, rc2, {x: 500, y: 300});
  assert.ok(mid.x > 100 && mid.x < 500 && mid.y < 300);

  assert.equal(easeGhost(0), 0);
  assert.equal(easeGhost(1), 1);
  const e25 = easeGhost(0.25);
  const e50 = easeGhost(0.5);
  const e75 = easeGhost(0.75);
  assert.ok(e25 < e50 && e50 < e75 && e50 > 0.5);

  assert.deepEqual(clampToViewport({x: -10, y: 999}, {width: 1000, height: 600}), {x: 0, y: 600});
  assert.equal(inverseZoomScale(2), 0.5);
  assert.equal(inverseZoomScale(0), 1);
  assert.ok(initialEntryPoint({x: 300, y: 200}, {width: 1000, height: 600}).x !== 300);
  assert.ok(scrollNudge(0, 200).y > 0);
  assert.ok(AUX_CURSOR_PATH.length > 20);
});

test('createAgentCursorController mounts zero <aux-agent-cursor> DOM elements and schedules zero rAF/timers', () => {
  const browser = new Window({url: 'https://example.com/'});
  after(() => browser.happyDOM.close());
  const clock = makeClock();
  const controller = createAgentCursorController({
    document: browser.document as unknown as Document,
    window: browser as unknown as CursorEnv['window'],
    now: clock.now,
    raf: clock.raf,
    cancelRaf: clock.cancelRaf,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });

  assert.deepEqual(controller.handle({type: 'aux-cursor:action', action: {kind: 'click', x: 240, y: 180}, animate: true}), {ok: true});
  assert.deepEqual(controller.handle({type: 'aux-cursor:browsing', active: true}), {ok: true});
  assert.deepEqual(controller.handle({type: 'aux-cursor:suspend'}), {ok: true});
  assert.deepEqual(controller.handle({type: 'aux-cursor:resume'}), {ok: true});
  assert.deepEqual(controller.handle({type: 'aux-cursor:hide'}), {ok: true});
  assert.equal(controller.isShown, false);
  assert.equal(controller.position, null);
  assert.equal(browser.document.querySelector('aux-agent-cursor'), null, 'zero <aux-agent-cursor> mounted in page DOM');
  assert.equal(clock.pendingRafCount(), 0, 'zero rAF loops scheduled');
  assert.equal(clock.pendingTimerCount(), 0, 'zero timers scheduled');
  controller.dispose();
});

test('core.ts ignores aux-cursor messages with zero script injection', () => {
  const scope: Record<string, unknown> = {};
  const loaded: string[] = [];
  let listener: ContentListener | undefined;

  const chrome: ContentChrome = {
    runtime: {
      id: 'aux-test',
      getURL: path => `chrome-extension://aux-test/${path}`,
      async sendMessage(message) {
        const msg = message as {type?: string; feature?: string};
        if (msg.type === 'aux-content:load' && msg.feature) loaded.push(msg.feature);
        return {ok: true};
      },
      onMessage: {
        addListener: fn => { listener = fn; },
        removeListener: () => { listener = undefined; },
      },
    },
    storage: {
      local: {get: async () => ({})},
      onChanged: {addListener() {}, removeListener() {}},
    },
  };

  const page: Page = {
    isTopFrame: true,
    isPasswordField: () => false,
    hasSelection: () => false,
    focusAt() {},
    listen: () => () => {},
    timer: () => () => {},
    now: () => 0,
  };

  const stop = startCore(chrome, page, scope);
  assert.ok(listener);

  const replies: unknown[] = [];
  assert.equal(listener!({type: 'aux-cursor:hide'}, {}, reply => replies.push(reply)), false);
  assert.equal(listener!({type: 'aux-cursor:action', action: {kind: 'click', x: 40, y: 50}}, {}, reply => replies.push(reply)), false);
  assert.equal(listener!({type: 'aux-cursor:browsing', active: true}, {}, reply => replies.push(reply)), false);
  assert.deepEqual(loaded, [], 'core.ts never loads agent-cursor content script');
  assert.deepEqual(replies, [{ok: true}, {ok: true}, {ok: true}]);

  stop?.();
});
