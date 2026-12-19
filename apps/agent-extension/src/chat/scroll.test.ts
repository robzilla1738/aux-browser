import assert from 'node:assert/strict';
import {test} from 'node:test';
import {afterResize, estimatedHeight, follow, freezeAbove, keepsBottomInView, offsetKeeping, OPENED, showJumpToLatest, turnHeights, type FollowEvent, type FollowState} from './scroll.ts';

const after = (state: FollowState, ...events: FollowEvent[]) => events.reduce(follow, state);
const moved = (distanceFromBottom: number): FollowEvent => ({type: 'position-changed', distanceFromBottom});
const streaming = after(OPENED, {type: 'streaming-started'});
const idleDetached = after(OPENED, {type: 'user-scrolled'});

test('the final streaming glide does not flash Jump to latest above the input', () => {
  const done = after(streaming, {type: 'streaming-ended'});
  const returning = after(done, {type: 'scroll-to-bottom-pressed'});
  for (const mode of [OPENED, streaming, returning]) assert.equal(showJumpToLatest(mode, 52, false), false);
  assert.equal(showJumpToLatest(done, 52, true), false);
  assert.equal(showJumpToLatest(done, 24, false), false);
  assert.equal(showJumpToLatest(done, 52, false), true);
  assert.equal(showJumpToLatest(after(streaming, {type: 'user-scrolled'}), 52, false), true);
});

test('a chat opens at the bottom and stays there while it draws, until the reader scrolls or a run starts or ends', () => {
  assert.deepEqual([OPENED.mode, after(idleDetached, {type: 'opened'}).mode, keepsBottomInView(OPENED), keepsBottomInView(after(OPENED, moved(0), moved(120)))], ['opening', 'opening', true, true]);
  assert.deepEqual([after(OPENED, {type: 'user-scrolled'}).mode, after(OPENED, {type: 'streaming-started'}).mode, after(OPENED, {type: 'streaming-ended'}).mode], ['detached', 'attached', 'detached']);
});

test('the reader scrolling detaches, and cancels a journey under way', () => {
  assert.equal(after(streaming, {type: 'user-scrolled'}).mode, 'detached');
  assert.deepEqual(after(streaming, {type: 'scroll-to-bottom-pressed'}, {type: 'user-scrolled'}), {mode: 'detached', isStreaming: true, target: undefined});
});

test('a position more than 24 px from the bottom detaches; within 24 px attaches only while streaming', () => {
  assert.deepEqual([after(streaming, moved(25)).mode, after(streaming, moved(25), moved(24)).mode, after(streaming, moved(25), moved(0)).mode], ['detached', 'attached', 'attached']);
  assert.deepEqual([after(idleDetached, moved(0)).mode, after(idleDetached, moved(10)).mode, after(idleDetached, moved(300)).mode], ['detached', 'detached', 'detached']);
});

test('positions passed while settling decide nothing', () => {
  const settling = after(streaming, moved(900), {type: 'scroll-to-bottom-pressed'});
  assert.deepEqual([settling.mode, after(settling, moved(500)).mode, after(settling, moved(10)).mode], ['settling', 'settling', 'settling']);
});

test('Scroll to bottom settles toward the bottom and arrives attached if streaming, else detached', () => {
  assert.deepEqual(after(streaming, moved(900), {type: 'scroll-to-bottom-pressed'}), {mode: 'settling', isStreaming: true, target: 'bottom'});
  assert.equal(after(streaming, moved(900), {type: 'scroll-to-bottom-pressed'}, {type: 'arrived'}).mode, 'attached');
  assert.equal(after(idleDetached, {type: 'scroll-to-bottom-pressed'}, {type: 'arrived'}).mode, 'detached');
  assert.equal(after(streaming, {type: 'arrived'}), streaming);
});

test('a jump to a turn settles there, then detaches, even while streaming', () => {
  const jumping = after(streaming, {type: 'jumped-to-turn', turn: 'turn-3'});
  assert.deepEqual([jumping.mode, jumping.target, after(jumping, {type: 'arrived'}).mode], ['settling', {turn: 'turn-3'}, 'detached']);
});

test('streaming starting attaches from any mode; streaming ending detaches the attached and leaves the others', () => {
  assert.equal(after(idleDetached, {type: 'streaming-started'}).mode, 'attached');
  assert.equal(after(idleDetached, {type: 'scroll-to-bottom-pressed'}, {type: 'streaming-started'}).mode, 'attached');
  assert.equal(after(streaming, {type: 'streaming-ended'}).mode, 'detached');
  assert.equal(after(streaming, {type: 'user-scrolled'}, {type: 'streaming-ended'}).mode, 'detached');
  assert.equal(after(streaming, moved(900), {type: 'scroll-to-bottom-pressed'}, {type: 'streaming-ended'}).mode, 'settling');
});

test('so a reader who scrolls up during an answer is left alone, and a new run brings the view back', () => {
  const reading = after(streaming, {type: 'user-scrolled'}, moved(400), moved(800));
  const grew = {byComposer: false, distanceFromBottom: 400};
  assert.deepEqual([reading.mode, afterResize(reading, grew), after(reading, {type: 'streaming-ended'}, {type: 'streaming-started'}).mode], ['detached', 'keep-anchor', 'attached']);
  assert.equal(afterResize(streaming, grew), 'scroll-to-bottom');
});

test('a list at its bottom when the run ended stays there as the composer grows; a reader above it, or a fold opened, keeps its place', () => {
  const ended = after(streaming, {type: 'streaming-ended'});
  assert.equal(ended.mode, 'detached');
  assert.deepEqual([
    afterResize(ended, {byComposer: true, distanceFromBottom: 10}),
    afterResize(ended, {byComposer: true, distanceFromBottom: 200}),
    afterResize(ended, {byComposer: false, distanceFromBottom: 0}),
    afterResize(after(ended, {type: 'jumped-to-turn', turn: 't1'}), {byComposer: true, distanceFromBottom: 0}),
  ], ['scroll-to-bottom', 'keep-anchor', 'keep-anchor', 'none']);
});

test('a turn measured below the reader moves the estimate, but not the turns above the first one drawn', () => {
  const keys = ['t1', 't2', 't3', 't4'], frozen = new Map<string, number>();
  const first = turnHeights(keys, new Map([['t3', 300]]), frozen);
  freezeAbove(frozen, keys, first, new Map([['t3', 300]]), 2);
  const measured = new Map([['t3', 300], ['t4', 500]]);
  assert.deepEqual([first, turnHeights(keys, measured, frozen)], [[300, 300, 300, 300], [300, 300, 300, 500]]);
  // Drawn and measured at last, a turn's own height replaces what was held for it.
  measured.set('t1', 140);
  freezeAbove(frozen, keys, turnHeights(keys, measured, frozen), measured, 0);
  assert.deepEqual([turnHeights(keys, measured, frozen), [...frozen.keys()]], [[140, 300, 300, 500], ['t2']]);
});

test('an unmeasured turn is its own hint, else the median of those measured within 88 and 600, else 120', () => {
  assert.deepEqual([estimatedHeight(undefined, []), estimatedHeight(240, [10, 20]), estimatedHeight(undefined, [100, 300, 200]), estimatedHeight(undefined, [100, 300]), estimatedHeight(undefined, [10, 20, 30]), estimatedHeight(undefined, [900, 800, 700])], [120, 240, 200, 200, 88, 600]);
});

test('when heights change above the anchor, the offset moves by as much, so the anchor stays where it was', () => {
  assert.deepEqual([offsetKeeping(1000, 400, 640), offsetKeeping(1000, 400, 350), offsetKeeping(1000, 400, 400)], [1240, 950, 1000]);
});
