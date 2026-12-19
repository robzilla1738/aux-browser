import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import {wheelSwipe, pointerDuration} from './simulator-gestures.ts';

test('a wheel stroke scrolls toward the pointer delta and stays inside the active display', () => {
  assert.deepEqual(wheelSwipe(.5, .5, 0, .25, 80), {x:.5,y:.5,toX:.5,toY:.25,durationMs:80});
  for (const [dx, dy] of [[.8,.9],[-2,3],[0,-.75],[-.5,-.5]] as const) {
    const {x,y,toX,toY} = wheelSwipe(.02,.99,dx,dy,9000);
    for (const n of [x,y,toX,toY]) assert.ok(n >= .024 && n <= .976);
    assert.equal(Math.sign(x-toX), Math.sign(dx));
    assert.equal(Math.sign(y-toY), Math.sign(dy));
  }
});

test('pointer durations are integral and within the native gesture limit', () => {
  assert.equal(pointerDuration(50, 751.4), 701);
  assert.equal(pointerDuration(20, 20), 1);
  assert.equal(pointerDuration(0, 13200), 10000);
});
