import assert from 'node:assert/strict';
import {test} from 'node:test';

const {Locator} = await import('../src/browser/world.ts');
function page(facts, view = {width: 1000, height: 800, scrollX: 0, scrollY: 300}) {
  const shots = [];
  // The main frame's element: the locator asks which frame, then reads it there.
  return {shots, frameManager: {mainFrameId: 'main'}, locatorTarget: async (_where, steps) => ({frameId: 'main', steps}), inFrame: async () => facts, read: async () => view,
    screenshot: async options => (shots.push(options), Buffer.from('png'))};
}

test('the element\'s box plus 8 px, with the scroll added, as one clip', async () => {
  const p = page({left: 60, top: 100, x: 63, y: 105, width: 300, height: 18});
  assert.equal(String(await new Locator(p, ['#a']).screenshot()), 'png');
  assert.deepEqual(p.shots, [{type: 'png', clip: {x: 52, y: 392, width: 316, height: 34}}]);
});

test('a margin is kept within the viewport; a given margin and format are used', async () => {
  const p = page({left: 0, top: 0, x: 4, y: 4, width: 8, height: 8});
  await new Locator(p, ['#a']).screenshot({margin: 20, type: 'jpeg', quality: 70});
  assert.deepEqual(p.shots, [{type: 'jpeg', quality: 70, clip: {x: 0, y: 300, width: 28, height: 28}}]);
});

test('an element out of view, or none, is refused', async () => {
  await assert.rejects(new Locator(page({left: 60, top: 1491, x: 210, y: 1500, width: 300, height: 18}), ['#a']).screenshot(), /not in the viewport: call scrollIntoViewIfNeeded/);
  await assert.rejects(new Locator(page(null), ['#a']).screenshot(), {message: 'No element matches the locator.'});
});
