import assert from 'node:assert/strict';
import {test} from 'node:test';
import {COMMIT, FLICK, isAtRest, isNewChatEntry, landing, NEW_CHAT_ENTRY, rubber, stepSpring, swipeTarget, wheelPixels, type Motion} from './sections.ts';

test('a swipe follows the fingers between its two sections and gives way less and less past either end', () => {
  assert.deepEqual([rubber(0, 0, 1), rubber(0.4, 0, 1), rubber(-0.4, -1, 0), rubber(1, 0, 1)], [0, 0.4, -0.4, 1]);
  const pulls = [0.05, 0.2, 1, 10].map(over => rubber(1 + over, 0, 1) - 1);
  assert.ok(pulls.every((pull, index) => pull > 0 && pull < 0.12 && (index === 0 || pull > pulls[index - 1]!)), 'more pull, a little more give, never past the limit');
  assert.ok(Math.abs(rubber(-0.2, 0, 1) + (rubber(1.2, 0, 1) - 1)) < 1e-12, 'the same give at either end');
  assert.ok(rubber(0.3, -1, 0) > 0 && rubber(0.3, -1, 0) < 0.12, 'pulling New chat the wrong way past Home gives way too');
});

test('a swipe let go goes on past its commit share or on a flick that way, and otherwise back where it began', () => {
  assert.deepEqual([landing(0, 1, COMMIT + 0.01, 0), landing(0, 1, COMMIT - 0.01, 0), landing(0, 1, 0.02, FLICK + 0.1), landing(0, 1, 0.3, -FLICK - 1)], [1, 0, 1, 0]);
  assert.deepEqual([landing(1, 0, 1 - COMMIT - 0.01, 0), landing(1, 0, 0.95, 0), landing(1, 0, 0.98, -FLICK - 0.1)], [0, 1, 0]);
  assert.deepEqual([landing(0, -1, -COMMIT - 0.01, 0), landing(0, -1, -0.05, 0), landing(0, -1, -0.02, -FLICK - 0.1)], [-1, 0, -1], 'New chat, over Home');
});

test('only a vertical swipe starts one, toward a section there is: up from Home is Chats, down is New chat; a pinch never', () => {
  const wheel = (deltaX: number, deltaY: number, ctrlKey = false) => ({deltaX, deltaY, ctrlKey});
  assert.deepEqual([swipeTarget(0, wheel(0, 8)), swipeTarget(0, wheel(0, -8)), swipeTarget(1, wheel(0, -8)), swipeTarget(1, wheel(0, 8)), swipeTarget(-1, wheel(0, 8)), swipeTarget(-1, wheel(0, -8)), swipeTarget(0, wheel(12, 8)), swipeTarget(0, wheel(0, 8, true))],
    [1, -1, 0, undefined, 0, undefined, undefined, undefined]);
  assert.deepEqual([wheelPixels({deltaY: 3, deltaMode: 0}, 800), wheelPixels({deltaY: 3, deltaMode: 1}, 800), wheelPixels({deltaY: 1, deltaMode: 2}, 800)], [3, 48, 800]);
});

test('the spring carries the page to its section within half a second and rests there without overshooting much', () => {
  let motion: Motion = {position: 0.2, velocity: 2};
  let highest = 0;
  for (let frame = 0; frame < 30 && !isAtRest(motion, 1); frame++) (motion = stepSpring(motion, 1, 1 / 60), (highest = Math.max(highest, motion.position)));
  assert.ok(isAtRest(motion, 1) || Math.abs(motion.position - 1) < 0.002, `at ${motion.position}`);
  assert.ok(highest < 1.03, `overshot to ${highest}`);
  assert.deepEqual(stepSpring({position: 0, velocity: 0}, 1, 5), stepSpring({position: 0, velocity: 0}, 1, 1 / 30), 'a stalled frame is one 30th');
});

test('New chat\'s history entry is told by its state alone, whatever else a state holds', () => {
  assert.deepEqual([isNewChatEntry(NEW_CHAT_ENTRY), isNewChatEntry({...NEW_CHAT_ENTRY, other: 1}), isNewChatEntry(null), isNewChatEntry(undefined), isNewChatEntry({auxNewTab: 'home'}), isNewChatEntry('new-chat')], [true, true, false, false, false, false]);
});
