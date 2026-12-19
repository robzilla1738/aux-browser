import assert from 'node:assert/strict';
import {test} from 'node:test';
import {inputClient, isLocalPage, movement, naturalInputEnabled} from '../src/browse/natural-input.ts';

/** Fixed randomness and a clock that only moves when paced. */
function pace(seed = 7) {
  let state = seed, clock = 0;
  const slept = [];
  return {slept, random: () => (state = (state * 16807) % 2147483647) / 2147483647, sleep: async ms => void (slept.push(ms), clock += ms), now: () => clock};
}
function fakeClient() {
  const sent = [], listeners = [];
  return {sent, emit: event => listeners.forEach(listener => listener(event)), onEvent: listener => (listeners.push(listener), () => {}),
    send: async (method, params = {}, sessionId) => {
      sent.push([method, params, sessionId]);
      if (method === 'Page.createIsolatedWorld') return {executionContextId: 41};
      if (method === 'Page.getLayoutMetrics') return {cssLayoutViewport: {clientWidth: 1200, clientHeight: 800}};
      if (method === 'Page.getFrameTree') return {frameTree: {frame: {id: 'F1', url: 'http://localhost:5173/'}}};
      return {};
    }};
}

test('a movement curves toward its target and never jumps the whole way; under 2 px there is none', () => {
  const {points, gaps} = movement({x: 100, y: 100}, {x: 600, y: 400}, pace());
  assert.ok(points.length >= 8, `${points.length} samples`);
  assert.equal(gaps.length, points.length);
  assert.ok(gaps.every(gap => gap >= 8 && gap <= 17));
  assert.ok(!points.some(point => point.x === 600 && point.y === 400), 'the target itself is left off');
  const last = points.at(-1);
  assert.ok(Math.hypot(last.x - 600, last.y - 400) < 40, 'it ends near the target');
  const bowed = Math.max(...points.map(point => Math.abs((point.x - 100) * 300 - (point.y - 100) * 500) / Math.hypot(500, 300)));
  assert.ok(bowed > 5, 'it bows off the straight line');
  assert.deepEqual(movement({x: 10, y: 10}, {x: 11, y: 11}, pace()), {points: [], gaps: []});
});

test('the client paces a click (travel, then press and release on one aim) and passes everything else straight through', async () => {
  const client = fakeClient(), timing = pace(), wrapped = inputClient(client, {enabled: true, pace: timing});
  await wrapped.send('Runtime.evaluate', {expression: '1'}, 'S1');
  assert.deepEqual(client.sent.map(([method]) => method), ['Runtime.evaluate'], 'straight through');
  await Promise.all([
    wrapped.send('Input.dispatchMouseEvent', {type: 'mousePressed', x: 300, y: 200, button: 'left', clickCount: 1}, 'S1'),
    wrapped.send('Input.dispatchMouseEvent', {type: 'mouseReleased', x: 300, y: 200, button: 'left', clickCount: 1}, 'S1'),
  ]);
  const mouse = client.sent.filter(([method]) => method === 'Input.dispatchMouseEvent').map(([, params]) => params);
  const press = mouse.findIndex(params => params.type === 'mousePressed');
  assert.ok(press > 3, 'the pointer travelled before the press');
  assert.ok(mouse.slice(0, press).every(params => params.type === 'mouseMoved'));
  assert.equal(mouse.at(-1).type, 'mouseReleased', 'the release waits for the press');
  assert.deepEqual([mouse[press].x, mouse[press].y], [mouse.at(-1).x, mouse.at(-1).y], 'the same aim for press and release');
  assert.ok(Math.hypot(mouse[press].x - 300, mouse[press].y - 200) < 12, 'a few pixels off centre');
  assert.ok(timing.slept.some(ms => ms >= 40 && ms <= 110) && timing.slept.some(ms => ms >= 55 && ms <= 120), 'a press and a release wait');
  // The viewport is read for the first movement only: after it the pointer's place is known.
  await wrapped.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x: 500, y: 400}, 'S1');
  assert.equal(client.sent.filter(([method]) => method === 'Page.getLayoutMetrics').length, 1);
});

test('keys within a second of the last wait; a wheel of 40 px or more glides in frames that add up', async () => {
  const client = fakeClient(), timing = pace(), wrapped = inputClient(client, {enabled: true, pace: timing});
  await wrapped.send('Input.dispatchKeyEvent', {type: 'keyDown', key: 'a'}, 'S1');
  const before = timing.slept.length;
  await wrapped.send('Input.dispatchKeyEvent', {type: 'keyDown', key: 'b'}, 'S1');
  assert.ok(timing.slept.length === before + 1 && timing.slept.at(-1) >= 30 && timing.slept.at(-1) <= 100);
  await wrapped.send('Input.dispatchMouseEvent', {type: 'mouseWheel', x: 10, y: 10, deltaX: 0, deltaY: 600}, 'S1');
  const frames = client.sent.filter(([method, params]) => method === 'Input.dispatchMouseEvent' && params.type === 'mouseWheel').map(([, params]) => params.deltaY);
  assert.ok(frames.length >= 4);
  assert.ok(Math.abs(frames.reduce((sum, delta) => sum + delta, 0) - 600) < 1e-6);
  const small = fakeClient();
  await inputClient(small, {enabled: true, pace: pace()}).send('Input.dispatchMouseEvent', {type: 'mouseWheel', x: 1, y: 1, deltaX: 0, deltaY: 20}, 'S1');
  assert.equal(small.sent.length, 1, 'a small wheel is sent as it is');
});

test('focus: Page.enable unconditionally enables focus emulation (keeping background tabs visible, focused, and unthrottled)', async () => {
  const client = fakeClient();
  await inputClient(client, {enabled: true, pace: pace()}).send('Page.enable', {}, 'S1');
  assert.deepEqual(client.sent.map(([method, params]) => [method, params.enabled]), [['Page.enable', undefined], ['Emulation.setFocusEmulationEnabled', true]]);
  const off = fakeClient();
  assert.equal(inputClient(off, {enabled: false}), off);
  assert.deepEqual(['1', 'true', 'ON', 'yes', '0', 'no', undefined].map(value => naturalInputEnabled(value === undefined ? {} : {AUX_NATURAL_INPUT: value})), [true, true, true, true, false, false, false]);
  // The default: the press goes as sent, at once, and background tabs enable focus emulation immediately with zero extra Runtime.evaluate RTT.
  const direct = fakeClient(), timing = pace(), saved = process.env.AUX_NATURAL_INPUT;
  delete process.env.AUX_NATURAL_INPUT;
  try {
    const wrapped = inputClient(direct, {pace: timing});
    await wrapped.send('Page.enable', {}, 'S1');
    await wrapped.send('Input.dispatchMouseEvent', {type: 'mousePressed', x: 300, y: 200, button: 'left', clickCount: 1}, 'S1');
    await wrapped.send('Input.dispatchKeyEvent', {type: 'keyDown', key: 'a'}, 'S1');
    await wrapped.send('Input.dispatchKeyEvent', {type: 'keyDown', key: 'b'}, 'S1');
  } finally {
    if (saved !== undefined) process.env.AUX_NATURAL_INPUT = saved;
  }
  assert.deepEqual(direct.sent.map(([method, params]) => [method, params.type ?? params.enabled ?? null]), [['Page.enable', null], ['Emulation.setFocusEmulationEnabled', true],
    ['Input.dispatchMouseEvent', 'mousePressed'], ['Input.dispatchKeyEvent', 'keyDown'], ['Input.dispatchKeyEvent', 'keyDown']]);
  assert.deepEqual([direct.sent[2][1].x, direct.sent[2][1].y], [300, 200], 'no aim offset');
  assert.deepEqual(timing.slept, [], 'nothing waits');
});

test('inputClient never injects aux-pointer isolated worlds or DOM overlays on localhost or public pages', async () => {
  assert.deepEqual(['http://localhost:3000/', 'https://app.test/', 'http://192.168.1.4/', 'http://dev.local/', 'https://example.com/', 'file:///x', 'http://[::1]:8080/'].map(isLocalPage),
    [true, true, true, true, false, false, true]);
  const client = fakeClient(), wrapped = inputClient(client, {enabled: true, pace: pace()});
  await wrapped.send('Page.getFrameTree', {}, 'S1');
  await wrapped.send('Input.dispatchMouseEvent', {type: 'mousePressed', x: 50, y: 60, button: 'left', clickCount: 1}, 'S1');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(client.sent.filter(([method]) => method === 'Page.createIsolatedWorld' || method === 'Runtime.evaluate'), [], 'localhost pages receive zero aux-pointer world or DOM evaluation');
  client.emit({method: 'Page.frameNavigated', sessionId: 'S1', params: {frame: {id: 'F1', url: 'https://example.com/'}}});
  const before = client.sent.length;
  await wrapped.send('Input.dispatchMouseEvent', {type: 'mousePressed', x: 400, y: 300, button: 'left', clickCount: 1}, 'S1');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(!client.sent.slice(before).some(([method]) => method === 'Runtime.evaluate' || method === 'Page.createIsolatedWorld'), 'public pages receive zero pointer injection');
});
