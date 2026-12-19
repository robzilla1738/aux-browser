import assert from 'node:assert/strict';
import {test} from 'node:test';
import {atRest, ringOf, sagOf, step, STEP, toLocal, toWorld, type Body, type Rig} from './lanyard-physics.ts';

const rig: Rig = {length: 300, reach: 37 + 210, width: 296, height: 420};
const run = (body: Body, seconds: number, each?: (body: Body) => void, forces = {}) => {
  for (let n = 0; n < seconds / STEP; n++) {
    step(body, rig, forces);
    each?.(body);
  }
};

test('a badge dropped from above the window falls, catches on the strap, and comes to hang still and straight', () => {
  const body: Body = {c: {x: 40, y: -rig.height / 2 - 40}, v: {x: 0, y: 0}, angle: 0.15, spin: 0.3};
  // Above the strap's top it falls free (the drop-in lets go of the strap until the ring passes below it).
  while (ringOf(body, rig).y < 0) step(body, rig, {isLifted: true});
  run(body, 30);
  const ring = ringOf(body, rig);
  assert.ok(Math.abs(Math.hypot(ring.x, ring.y) - rig.length) < 0.5, 'the strap is taut at its length');
  assert.ok(Math.abs(ring.x) < 2 && Math.abs(body.angle) < 0.01, `it hangs straight down (${ring.x.toFixed(2)}, ${body.angle.toFixed(4)})`);
});

test('a thrown badge swings on a strap that never stretches, and swings smoothly: no shudder along the strap', () => {
  const body = atRest(rig);
  body.v.x = 1800;
  let longest = 0;
  const angles: number[] = [];
  run(body, 6, now => {
    const ring = ringOf(now, rig);
    longest = Math.max(longest, Math.hypot(ring.x, ring.y) - rig.length);
    angles.push(now.angle);
  });
  // The angle's second difference, step to step, once the throw's own jolt has passed: a jitter shows as a spike, a swing
  // as a gentle curve.
  const roughest = Math.max(...angles.slice(24).map((angle, n) => Math.abs(angle - 2 * angles[n + 23]! + angles[n + 22]!)));
  assert.ok(longest < 0.01, `the strap stays its length (${longest})`);
  assert.ok(roughest < 1e-3, `the turn changes smoothly (${roughest})`);
});

test('a pointer brushing the lower right of the card pushes it along and turns it', () => {
  const body = atRest(rig);
  const at = toWorld(body, {x: rig.width / 2 - 20, y: rig.height / 2 - 30});
  for (let n = 0; n < 0.08 / STEP; n++) step(body, rig, {brush: {at, v: {x: 1400, y: 0}}});
  assert.ok(body.v.x > 0, 'it moves the way the pointer went');
  assert.notEqual(Math.sign(body.spin), 0, 'and turns about its hold');
});

test('a held badge follows the hand at the point it was taken', () => {
  const body = atRest(rig);
  const grip = toLocal(body, toWorld(body, {x: 60, y: 120}));
  const at = {x: 120, y: rig.length + rig.reach + 60};
  run(body, 1, undefined, {hand: {grip, at}});
  const held = toWorld(body, grip);
  assert.ok(Math.hypot(held.x - at.x, held.y - at.y) < 1, 'the held point is under the hand');
});

test('a slack strap sags, a taut one does not', () => {
  assert.equal(sagOf(300, 300), 0);
  assert.ok(sagOf(300, 200) > 40);
});
