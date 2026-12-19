import assert from 'node:assert/strict';
import test from 'node:test';
import {buttonOrigin} from './namespaces/code-simulator-bezel.mjs';

const body = {x: 0, y: 9, width: 1124, height: 1468};
function origin(anchor, align, x, y, width, height) {
  return buttonOrigin({anchor, align, offsets: {normal: {x, y}}}, body, {width, height});
}

test('iPad power and volume artwork attaches to the straight case edges', () => {
  assert.deepEqual(origin('top', 'trailing', -74, 8, 63, 16), {x: 987, y: 1});
  assert.deepEqual(origin('right', 'leading', -8, 100, 16, 52), {x: 1116, y: 109});
});

test('trailing side artwork and centered Home artwork align by their own dimensions', () => {
  assert.deepEqual(origin('right', 'trailing', -10, -20, 16, 52), {x: 1114, y: 1405});
  assert.deepEqual(origin('bottom', 'center', 0, -65, 48, 48), {x: 538, y: 1412});
});
