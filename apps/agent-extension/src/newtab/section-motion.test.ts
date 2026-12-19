import assert from 'node:assert/strict';
import {test} from 'node:test';
import {COMMIT, IDLE_MS, type Section} from './sections.ts';
import {createSectionMotion, type SectionMotion} from './section-motion.ts';

const HEIGHT = 800;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** A window with a wheel and frames the test turns, under a motion between Home (0) and Chats (1). */
async function within(run: (page: {motion: SectionMotion; drawn: number[]; arrived: Section[]; wheel(pixels: number): void; frames(count: number): Promise<void>; scrolling: {now: boolean}}) => Promise<void>) {
  const listeners = new Map<string, (event: unknown) => void>();
  let due: (FrameRequestCallback | undefined)[] = [];
  const window = {
    innerHeight: HEIGHT,
    addEventListener: (type: string, listener: (event: unknown) => void) => void listeners.set(type, listener),
    removeEventListener: (type: string) => void listeners.delete(type),
    matchMedia: () => ({matches: false}),
    requestAnimationFrame: (callback: FrameRequestCallback) => due.push(callback),
    cancelAnimationFrame: (id: number) => void (due[id - 1] = undefined),
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {value: window, configurable: true, writable: true});
  const drawn: number[] = [];
  const arrived: Section[] = [];
  /** Whether something under the pointer scrolls the way the wheel goes. */
  const scrolling = {now: false};
  const motion = createSectionMotion({scrolls: () => scrolling.now, target: (from, event) => (from === 0 && event.deltaY > 0 ? 1 : from === 1 && event.deltaY < 0 ? 0 : undefined), draw: ({position}) => void drawn.push(position), arrive: to => void arrived.push(to)}, 0);
  try {
    await run({
      motion, drawn, arrived, scrolling,
      wheel: pixels => listeners.get('wheel')!({deltaX: 0, deltaY: pixels, deltaMode: 0, ctrlKey: false, target: null, preventDefault() {}}),
      async frames(count) {
        for (let frame = 0; frame < count; frame++) {
          await wait(16);
          const now = due;
          due = [];
          for (const callback of now) callback?.(performance.now());
        }
      },
    });
  } finally {
    motion.stop();
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  }
}

test('a swipe follows the fingers; past its commit share the spring carries it on, taking the rest of its own events', () =>
  within(async ({drawn, arrived, wheel, frames}) => {
    wheel(40);
    wheel(40);
    assert.deepEqual(drawn, [40 / HEIGHT, 80 / HEIGHT], 'one to one with the fingers');
    for (let step = 0; step < 4; step++) wheel(40);
    assert.ok(drawn.at(-1)! > COMMIT && drawn.at(-1)! <= 0.21, 'it went on from where the fingers had it');
    const followed = drawn.length;
    wheel(200);
    assert.equal(drawn.length, followed, 'its momentum moves nothing once it has gone on');
    await frames(60);
    assert.deepEqual([arrived, drawn.at(-1)], [[1], 1]);
  }));

test('a swipe begun while the spring still moves starts where the page is, so it can be caught and turned back', () =>
  within(async ({motion, drawn, arrived, wheel, frames}) => {
    motion.go(1, 0);
    await frames(6);
    const caught = drawn.at(-1)!;
    assert.ok(caught > 0.2 && caught < 0.95, `on its way at ${caught}`);
    wheel(-8);
    assert.ok(Math.abs(drawn.at(-1)! - (caught - 8 / HEIGHT)) < 1e-9, 'no jump back to Chats before following the fingers');
    await wait(IDLE_MS + 40);
    await frames(60);
    assert.deepEqual(arrived, [0], 'let go short of the way back, it lands where it was turned to: Home');
  }));

test('fingers back against a swipe’s momentum swipe straight back, with no pause first', () =>
  within(async ({drawn, arrived, wheel, frames}) => {
    for (let step = 0; step < 6; step++) wheel(40);
    await frames(3);
    wheel(30);
    wheel(20);
    const coasting = drawn.length;
    wheel(-40);
    assert.ok(drawn.length > coasting, 'the turn back follows the fingers at once');
    for (let step = 0; step < 6; step++) wheel(-40);
    await frames(60);
    assert.deepEqual(arrived, [0], 'and it lands Home, where it was turned');
  }));

test('a gesture something under the pointer scrolled stays that thing’s when it runs out of room', () =>
  within(async ({drawn, arrived, wheel, frames, scrolling}) => {
    scrolling.now = true;
    wheel(40);
    scrolling.now = false;
    for (let step = 0; step < 10; step++) wheel(40);
    await frames(10);
    assert.deepEqual([drawn, arrived], [[], []], 'the field reached its end and the page did not move');
    await wait(IDLE_MS + 40);
    for (let step = 0; step < 6; step++) wheel(40);
    assert.ok(drawn.length > 0, 'a new gesture after the pause swipes');
  }));
