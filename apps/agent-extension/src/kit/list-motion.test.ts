import assert from 'node:assert/strict';
import test from 'node:test';
import {moveRows} from './list-motion.ts';

type Frames = {opacity?: number[]; translate?: string[]};
/** A row at a place in the list, which records what it is asked to animate. */
const row = (key: string, top: number) => {
  const played: Frames[] = [];
  return {
    dataset: {key} as {key?: string}, style: {}, played, inert: false, isRemoved: false,
    getBoundingClientRect() { return {top: this.top, bottom: this.top + 30, left: 0, width: 200, height: 30}; },
    getAnimations: () => [],
    animate(frames: Frames) { played.push(frames); return {finished: Promise.resolve()}; },
    remove() { this.isRemoved = true; },
    top,
  };
};

const rebuilt = (isReduced: boolean) => {
  Object.assign(globalThis, {matchMedia: () => ({matches: isReduced})});
  const [stays, goes, far, comes] = [row('stays', 40), row('goes', 0), row('far', 900), row('comes', 40)];
  let rows = [goes, stays, far];
  const list = {animate() {}, checkVisibility: () => true, clientLeft: 0, clientTop: 0, scrollLeft: 0, scrollTop: 0,
    querySelectorAll: () => rows.filter(each => each.dataset.key), append: (each: typeof stays) => rows.push(each),
    getBoundingClientRect: () => ({top: 0, bottom: 300, left: 0})};
  moveRows(list as unknown as HTMLElement, () => ((stays.top = 0), (far.top = 860), (rows = [stays, comes, far])));
  return {stays, goes, far, comes};
};

test('a rebuilt list glides what stayed, fades in what came, and fades out what left, out of reach', async () => {
  const {stays, goes, far, comes} = rebuilt(false);
  assert.deepEqual([stays.played, comes.played[0]?.opacity, goes.played[0]?.opacity], [[{translate: ['0px 40px', '0 0']}], [0, 1], [1, 0]]);
  assert.deepEqual([goes.inert, goes.dataset.key], [true, undefined]);
  assert.deepEqual(far.played, [], 'a row out of sight is not animated');
  await new Promise(resolve => setTimeout(resolve));
  assert.equal(goes.isRemoved, true);
});

test('with reduced motion the list is only rebuilt', () => {
  assert.deepEqual(Object.values(rebuilt(true)).map(each => each.played.length), [0, 0, 0, 0]);
});
