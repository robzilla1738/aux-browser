import assert from 'node:assert/strict';
import {test} from 'node:test';
import {keepPlace, liveViewReserve, readPlace, within} from '../live-view/live-view.ts';
import {MAC_VIEW_KEY, merged} from './mac-view.ts';

test('the place and minimized state are kept for every chat; a broken record reads as the start', () => {
  const kept = new Map<string, string>();
  const storage = {getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value)};
  assert.deepEqual(readPlace(storage, MAC_VIEW_KEY), {dx: 0, dy: 0, minimized: false});
  keepPlace(storage, MAC_VIEW_KEY, {dx: -40, dy: 12, minimized: true});
  assert.deepEqual([readPlace(storage, MAC_VIEW_KEY), kept.get(MAC_VIEW_KEY)], [{dx: -40, dy: 12, minimized: true}, '{"dx":-40,"dy":12,"minimized":true}']);
  kept.set(MAC_VIEW_KEY, 'not json');
  assert.deepEqual(readPlace(storage, MAC_VIEW_KEY), {dx: 0, dy: 0, minimized: false});
});

test('a reply without a picture keeps the one shown while it is of the same window; null clears it', () => {
  const shown = {app: 'Notes', windowId: 1, live: true, at: 3, image: 'data:image/png;base64,AA', width: 800, height: 600, corner: 10};
  assert.equal(merged(shown, {app: 'Notes', windowId: 1, live: true, at: 3})?.image, shown.image);
  assert.equal(merged(shown, {app: 'Mail', windowId: 2, live: true, at: 3})?.image, undefined);
  assert.equal(merged(shown, null), null);
});

test('a move keeps the card whole inside the transcript', () => {
  const card = {left: 100, top: 8, width: 288, height: 220};
  const area = {width: 400, height: 600};
  assert.deepEqual([within(-500, -50, card, area), within(50, 900, card, area), within(-20, 30, card, area)], [{dx: -100, dy: -8}, {dx: 12, dy: 372}, {dx: -20, dy: 30}]);
});

test('docked live views reserve right space beside a readable column, or top space when narrow or minimized', () => {
  assert.deepEqual(liveViewReserve(1070, []), {inlineEnd: 0, blockStart: 0});
  // Laptop window (1070px) with default 264px card: 1070 - 284 = 786px >= 420px -> reserve right, zero top shift.
  assert.deepEqual(liveViewReserve(1070, [{width: 264, bottom: 200, minimized: false}]), {inlineEnd: 284, blockStart: 0});
  // Wide window (1480px): reserves right (CSS clamp keeps the 896px column centered with zero shift).
  assert.deepEqual(liveViewReserve(1480, [{width: 264, bottom: 200, minimized: false}]), {inlineEnd: 284, blockStart: 0});
  // Narrow window (620px) or oversized card (520px in 900px): too tight side-by-side (< 420px), clears top instead.
  assert.deepEqual(liveViewReserve(620, [{width: 264, bottom: 200, minimized: false}]), {inlineEnd: 0, blockStart: 208});
  assert.deepEqual(liveViewReserve(900, [{width: 520, bottom: 340, minimized: false}]), {inlineEnd: 0, blockStart: 348});
  // Minimized pill keeps full column width and clears only the pill height at the top.
  assert.deepEqual(liveViewReserve(1070, [{width: 196, bottom: 44, minimized: true}]), {inlineEnd: 0, blockStart: 52});
  // Stacked open + minimized cards take the widest open card when side-by-side, or lowest bottom when stacked above.
  assert.deepEqual(liveViewReserve(1070, [{width: 264, bottom: 190, minimized: false}, {width: 300, bottom: 380, minimized: false}]), {inlineEnd: 320, blockStart: 0});
  assert.deepEqual(liveViewReserve(640, [{width: 264, bottom: 190, minimized: false}, {width: 300, bottom: 380, minimized: false}]), {inlineEnd: 0, blockStart: 388});
});
