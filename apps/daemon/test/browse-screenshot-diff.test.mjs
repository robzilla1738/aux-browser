import assert from 'node:assert/strict';
import {test} from 'node:test';
import {BYTES_ONLY, comparePictures, createScreenshotDiff, DiffImage, NEEDS_BASELINE} from '../src/browse/screenshot-diff.ts';

/** A canvas stand-in: a "PNG" here is an 8-byte PNG header + JSON {width, height, pixels}, decoded by the stubs below. */
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function withCanvas(work) {
  const saved = {createImageBitmap: globalThis.createImageBitmap, OffscreenCanvas: globalThis.OffscreenCanvas};
  globalThis.createImageBitmap = async blob => {
    const raw = Buffer.from(await blob.arrayBuffer());
    return JSON.parse((raw.subarray(0, 8).equals(PNG_HEADER) ? raw.subarray(8) : raw).toString());
  };
  globalThis.OffscreenCanvas = class {
    constructor(width, height) { Object.assign(this, {width, height}); }
    getContext() {
      const canvas = this;
      return {drawImage: bitmap => void (canvas.drawn = bitmap), getImageData: () => ({data: Uint8ClampedArray.from(canvas.drawn.pixels)}),
        createImageData: (width, height) => ({data: new Uint8ClampedArray(width * height * 4)}), putImageData: data => void (canvas.out = data)};
    }
    async convertToBlob() { return new Blob([JSON.stringify({red: [...this.out.data].filter((value, index) => index % 4 === 0 && value === 255).length})]); }
  };
  return work().finally(() => Object.assign(globalThis, saved));
}
const picture = (width, height, pixel = [10, 20, 30, 255], changes = {}) => {
  const pixels = [];
  for (let index = 0; index < width * height; index++) pixels.push(...(changes[index] ?? pixel));
  return Buffer.concat([PNG_HEADER, Buffer.from(JSON.stringify({width, height, pixels}))]);
};

test('the comparison: a pixel differs only past threshold × 255; another size never matches', () => withCanvas(async () => {
  const before = picture(4, 2), after = picture(4, 2, undefined, {1: [10, 20, 60, 255], 5: [12, 20, 30, 255]});
  const compared = await comparePictures(null, {before: before.toString('base64'), after: after.toString('base64'), threshold: 0.1});
  assert.deepEqual({...compared, image: undefined}, {width: 4, height: 2, changedPixels: 1, sameSize: true, image: undefined});
  const looser = await comparePictures(null, {before: before.toString('base64'), after: after.toString('base64'), threshold: 0.2});
  assert.equal(looser.changedPixels, 0);
  const bigger = await comparePictures(null, {before: before.toString('base64'), after: picture(4, 3).toString('base64'), threshold: 0.1});
  assert.deepEqual([bigger.sameSize, bigger.changedPixels], [false, 4]);
}));

test('the answer: matches, counts and a 4-decimal ratio, with a picture for display; the errors', () => withCanvas(async () => {
  let fresh = picture(10, 10, undefined, {0: [255, 255, 255, 255]});
  const page = {screenshot: async () => fresh, inWorld: (fn, arg) => fn(null, arg)};
  const diff = createScreenshotDiff({currentPage: () => page});
  const answer = await diff({baseline: picture(10, 10)});
  assert.deepEqual({...answer, image: undefined}, {matches: false, changedPixels: 1, changedRatio: 0.01, width: 10, height: 10, image: undefined});
  assert.ok(answer.image instanceof DiffImage && answer.image.mimeType === 'image/png');
  assert.match(answer.image.describe(), /display\(result\.image\)/);
  fresh = picture(10, 10);
  assert.equal((await diff({baseline: picture(10, 10).toString('base64')})).matches, true, 'a base64 baseline');
  await assert.rejects(diff({}), {message: NEEDS_BASELINE});
  await assert.rejects(diff({baseline: '/tmp/before.png'}), {message: BYTES_ONLY});
  await assert.rejects(diff({baseline: picture(2, 2), path: '/tmp/diff.png'}), /cannot save its picture/);
  const saved = [];
  const saving = createScreenshotDiff({currentPage: () => page, load: async path => (saved.push(['load', path]), picture(10, 10)), save: async (path, bytes) => saved.push(['save', path, bytes.length > 0])});
  assert.equal((await saving({baseline: 'before.png', path: 'diff.png'})).path, 'diff.png');
  // Extensionless file paths longer than 32 chars (even base64-alphabet divisible by 4) load from disk instead of decoding as base64.
  const extensionless = 'artifacts/screenshots/homePageBaseline01';
  assert.equal((await saving({baseline: extensionless})).matches, true);
  await assert.rejects(diff({baseline: extensionless}), {message: BYTES_ONLY});
  assert.deepEqual(saved, [['load', 'before.png'], ['save', 'diff.png', true], ['load', extensionless]]);
}));
