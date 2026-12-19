import assert from 'node:assert/strict';
import {test} from 'node:test';
import {isAway} from './away.ts';

test('a press outside the capsule and the panel is away; inside either, or on a hidden panel\'s place with no panel, is judged by what shows', () => {
  const capsule = {left: 40, top: 40, right: 660, bottom: 92}, panel = {left: 40, top: 100, right: 660, bottom: 300};
  assert.equal(isAway(100, 60, [capsule, panel]), false);
  assert.equal(isAway(100, 200, [capsule, panel]), false);
  assert.equal(isAway(100, 400, [capsule, panel]), true, 'below the panel');
  assert.equal(isAway(100, 200, [capsule, undefined]), true, 'no panel shows: its place is away');
  assert.equal(isAway(100, 200, [capsule, {left: 40, top: 100, right: 660, bottom: 100}]), true, 'an empty panel takes no presses');
  assert.equal(isAway(20, 60, [capsule, panel]), true, 'the shadow margin');
});
