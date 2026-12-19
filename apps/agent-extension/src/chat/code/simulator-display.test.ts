import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import {
  classifyPointerGesture,
  displayPoint,
  formatRecordingDuration,
  simulatorInputs,
  simulatorKey,
  simulatorLayout,
  simulatorVideoRotation,
  validatePushPayload,
} from './simulator-display.ts';

test('the device aperture follows asymmetrical native artwork in either landscape direction', () => {
  const bezel = {image: '', width: 460, height: 870, screen: {x: 21, y: 32, width: 400, height: 800}};
  assert.deepEqual(simulatorLayout(400, 800, false, bezel), {width: 460, height: 870, screen: bezel.screen, rotation: 0});
  assert.deepEqual(simulatorLayout(800, 400, false, bezel), {width: 870, height: 460, screen: {x: 32, y: 39, width: 800, height: 400}, rotation: 270});
  assert.deepEqual(simulatorLayout(400, 800, false, bezel, 180).screen, {x: 39, y: 38, width: 400, height: 800});
  assert.deepEqual(simulatorLayout(800, 400, false, bezel, 90).screen, {x: 38, y: 21, width: 800, height: 400});
});

test('the fallback fits the entire captured iPhone, iPad or square display without stretching', () => {
  for (const [width, height] of [[1206, 2622], [2360, 1640], [700, 700]] as const) {
    const {screen} = simulatorLayout(width, height, true);
    assert.equal(screen.width, width);
    assert.equal(screen.height, height);
  }
});

test('pointer mapping uses the visible screen bounds at any zoom or scroll offset', () => {
  assert.deepEqual(displayPoint(145, 390, {left: -55, top: 30, width: 400, height: 800}), {x: 0.5, y: 0.45});
  assert.deepEqual(displayPoint(-60, 900, {left: -55, top: 30, width: 400, height: 800}), {x: 0, y: 1});
});

test('the simulator keyboard routes navigation and editing shortcuts only as intended', () => {
  const press = (key: string, captured: boolean, modifiers: Partial<KeyboardEvent> = {}) =>
    simulatorKey({key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, ...modifiers}, captured);
  assert.equal(press('Tab', false), undefined);
  assert.deepEqual(press('Enter', false), {kind: 'capture'});
  assert.deepEqual(press('Tab', true), {kind: 'send', key: 'Tab'});
  assert.deepEqual(press('Tab', true, {shiftKey: true}), {kind: 'send', key: 'BackTab'});
  assert.deepEqual(press('Escape', true, {shiftKey: true}), {kind: 'release'});
  assert.deepEqual(press('a', true, {metaKey: true}), {kind: 'send', key: 'SelectAll'});
  assert.deepEqual(press('Backspace', true, {metaKey: true}), {kind: 'send', key: 'DeleteToLineStart'});
  assert.deepEqual(press('Backspace', true, {altKey: true}), {kind: 'send', key: 'DeletePreviousWord'});
  assert.equal(press('Backspace', true, {isComposing: true}), undefined);
});

test('typing during a tap is batched in FIFO order and a long paste keeps every Unicode character', async () => {
  const release = Promise.withResolvers<void>(), settled = Promise.withResolvers<void>();
  const calls: {action: string; args: Record<string, unknown>}[] = [];
  const queue = simulatorInputs(async input => {
    calls.push(input);
    if (input.action === 'tap') await release.promise;
  }, error => assert.fail(String(error)), settled.resolve);
  queue.push('tap', {x: 0.5, y: 0.3});
  queue.push('type', {text: 'a'.repeat(255)});
  queue.push('type', {text: '🌱b'});
  queue.push('key', {key: 'Backspace'});
  queue.push('type', {text: 'c'});
  assert.equal(calls.length, 1);
  release.resolve();
  await settled.promise;
  assert.deepEqual(calls.map(op => op.action), ['tap', 'type', 'type', 'key', 'type']);
  assert.deepEqual(calls.filter(op => op.action === 'type').map(op => op.args.text), ['a'.repeat(255), '🌱b', 'c']);
});

test('a failed input reports the error and stops queued gestures', async () => {
  const gate = Promise.withResolvers<void>(), settled = Promise.withResolvers<void>();
  const stopped = Error('Simulator stopped');
  const calls: string[] = [];
  let failure: unknown;
  const queue = simulatorInputs(async input => { calls.push(input.action); await gate.promise; }, error => { failure = error; }, settled.resolve);
  queue.push('type', {text: 'Hello'});
  queue.push('tap', {x: 0.5, y: 0.3});
  gate.reject(stopped);
  await settled.promise;
  assert.deepEqual(calls, ['type']);
  assert.equal(failure, stopped);
});

test('live AXe portrait scanout follows both landscape orientations and upside-down portrait; oriented images pass through', () => {
  const raster = {width: 1032, height: 1376};
  const landscape = {width: 2752, height: 2064};
  const portrait = {width: 2064, height: 2752};
  for (const rotation of [90, 270] as const) {
    assert.equal(simulatorVideoRotation(raster, {...landscape, rotation}), rotation);
    assert.equal(simulatorVideoRotation(landscape, {...landscape, rotation}), 0);
    assert.equal(simulatorVideoRotation(undefined, {...landscape, rotation}), 0);
  }
  assert.equal(simulatorVideoRotation(raster, {...portrait, rotation: 180}), 180);
  assert.equal(simulatorVideoRotation(raster, {...portrait, rotation: 0}), 0);
});

test('pointer mapping accounts for aspect-fit letterboxing, gesture classification, extended keys, and push validation', () => {
  // 400x400 box showing a 1:2 portrait display -> fitted content rect is left=100, width=200.
  assert.deepEqual(displayPoint(200, 200, {left: 0, top: 0, width: 400, height: 400}, 0.5), {x: 0.5, y: 0.5});
  assert.deepEqual(displayPoint(100, 0, {left: 0, top: 0, width: 400, height: 400}, 0.5), {x: 0, y: 0});
  assert.deepEqual(displayPoint(300, 400, {left: 0, top: 0, width: 400, height: 400}, 0.5), {x: 1, y: 1});
  assert.equal(classifyPointerGesture(2, 50), 'tap');
  assert.equal(classifyPointerGesture(40, 120), 'swipe');
  assert.equal(classifyPointerGesture(40, 480), 'drag');
  assert.equal(formatRecordingDuration(65_400), '1:05');

  const press = (key: string, modifiers: Partial<KeyboardEvent> = {}) =>
    simulatorKey({key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, ...modifiers}, true);
  assert.deepEqual(press('z', {metaKey: true}), {kind: 'send', key: 'Undo'});
  assert.deepEqual(press('z', {metaKey: true, shiftKey: true}), {kind: 'send', key: 'Redo'});
  assert.deepEqual(press('c', {metaKey: true}), {kind: 'send', key: 'Copy'});
  assert.deepEqual(press('Home'), {kind: 'send', key: 'Home'});

  assert.deepEqual(validatePushPayload('{"aps":{"alert":"ok"}}'), {ok: true});
  assert.deepEqual(validatePushPayload('{"Simulator Target Bundle":"com.test.app","aps":{"badge":1}}'), {ok: true, targetBundle: 'com.test.app'});
  assert.equal(validatePushPayload('{"alert":"missing aps"}').ok, false);
  assert.equal(validatePushPayload('not json').ok, false);
});
