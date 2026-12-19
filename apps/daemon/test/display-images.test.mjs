// The images a REPL step shows are prepared in memory (TOOL-4; tools/model-images.ts `createImageBytesPreparer`): one that
// fits goes as it is with no file, one that needs re-encoding is on disk only while sips works, and nothing is cached.
import assert from 'node:assert/strict';
import {mkdtempSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {encodePng} from '../src/capture/png.ts';
import {createImageBytesPreparer} from '../src/tools/model-images.ts';

const folder = mkdtempSync(path.join(tmpdir(), 'aux-display-images-'));
after(() => rmSync(folder, {recursive: true, force: true}));

test('a PNG that fits goes as it is without the disk; a large one is re-encoded from a private file removed at once', async () => {
  const ran = [];
  const launcher = (file, args) => (ran.push([file, ...args]), {done: Promise.resolve({exitCode: 1, signal: null}), kill() {}});
  const prepare = createImageBytesPreparer({launcher, tmpDir: path.join(folder, 'work')});
  const small = encodePng({width: 4, height: 3, pixels: Buffer.alloc(4 * 3 * 4, 200)});
  assert.deepEqual(await prepare(small), {type: 'image', data: small.toString('base64'), mimeType: 'image/png', bytes: small.length, resized: false});
  assert.deepEqual(ran, [], 'no sips, no file');
  assert.equal(await prepare(Buffer.from('not an image')), undefined);
  // A screenshot 4,000 px wide: sips is asked to make it a JPEG that fits (here it fails, so the image is left out).
  const wide = Buffer.from(small);
  wide.writeUInt32BE(4000, 16);
  assert.equal(await prepare(wide), undefined);
  assert.ok(ran.length >= 1 && ran.every(([file, ...args]) => file === '/usr/bin/sips' && args.includes('jpeg')), JSON.stringify(ran));
  assert.deepEqual(readdirSync(path.join(folder, 'work')), [], 'nothing left on disk');
});
