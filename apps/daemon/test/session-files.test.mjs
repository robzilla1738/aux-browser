// A chat file's HTTP answer (src/namespaces/session-files.ts, CORE-4): byte ranges read only their bytes, and a preview
// keeps within the limits it asks for, scaled with sips, or is refused.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {appendFileSync, mkdirSync, mkdtempSync, rmSync, readdirSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {encodePng} from '../src/capture/png.ts';
import {fileBody, sessionFileResponder} from '../src/namespaces/session-files.ts';

const folder = mkdtempSync(path.join(tmpdir(), 'aux-session-files-')), scratch = path.join(folder, 'scratch');
after(() => rmSync(folder, {recursive: true, force: true}));
const capture = (file, args) => new Promise(resolve => execFile(file, args, (error, stdout) => resolve({exitCode: error ? 1 : 0, stdout: String(stdout)})));
const admit = work => work();
const respond = sessionFileResponder({capture, scratch, admit});
/** A file of the chat, and its answer. */
const answer = (name, range = null, limits) => {
  const file = path.join(folder, name), {size, mtimeMs} = statSync(file);
  return respond(file, size, mtimeMs, name.endsWith('.png') ? 'image/png' : 'text/plain', range, limits);
};
const picture = (name, width, height) => {
  const pixels = Buffer.alloc(width * height * 4);
  for (let at = 0; at < pixels.length; at += 4) pixels.set([(at / 4) % width % 256, (at / 4 / width) % 256, 128, 255], at);
  writeFileSync(path.join(folder, name), encodePng({width, height, pixels}));
};
const dimensions = bytes => [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
const LIMITS = {maxWidth: 1600, maxHeight: 1600, maxBytes: 1_048_576};

test('a picture over the preview limits arrives within them; one that cannot fit maxBytes is refused', async () => {
  picture('wide.png', 2400, 1200);
  const scaled = await answer('wide.png', null, LIMITS), bytes = Buffer.from(await scaled.arrayBuffer());
  assert.deepEqual([scaled.status, scaled.headers.get('content-type'), dimensions(bytes)], [200, 'image/png', [1600, 800]]);
  assert.ok(bytes.length <= LIMITS.maxBytes && Number(scaled.headers.get('content-length')) === bytes.length);
  assert.deepEqual(readdirSync(scratch), [], 'nothing of the picture is left on disk');
  assert.equal((await answer('wide.png', null, {...LIMITS, maxBytes: 100})).status, 413);
  picture('small.png', 40, 20);
  const small = await answer('small.png', null, LIMITS);
  assert.equal(Buffer.from(await small.arrayBuffer()).length, statSync(path.join(folder, 'small.png')).size, 'within the limits: the file as it is');
  writeFileSync(path.join(folder, 'notes.txt'), 'x'.repeat(2000));
  assert.equal((await answer('notes.txt', null, {maxBytes: 1000})).status, 413);
});

test('a range is answered with just its bytes', async () => {
  writeFileSync(path.join(folder, 'recording.txt'), Buffer.from([...Array(256).keys()]));
  const part = await answer('recording.txt', 'bytes=10-19');
  assert.deepEqual([part.status, part.headers.get('content-range'), [...Buffer.from(await part.arrayBuffer())]], [206, 'bytes 10-19/256', [...Array(10).keys()].map(at => at + 10)]);
  const tail = await answer('recording.txt', 'bytes=-4');
  assert.deepEqual([...Buffer.from(await tail.arrayBuffer())], [252, 253, 254, 255]);
  assert.equal((await answer('recording.txt', 'bytes=300-')).status, 416);
  assert.equal((await (await answer('recording.txt')).arrayBuffer()).byteLength, 256);
});

test('a body nobody reads holds no descriptor; one cancelled midway closes it; the whole file is the bytes stat counted', async () => {
  const file = path.join(folder, 'long.bin'), descriptors = () => readdirSync('/dev/fd').length;
  writeFileSync(file, Buffer.alloc(200_000, 7));
  const before = descriptors();
  const dropped = await answer('long.bin'), ranged = await answer('long.bin', 'bytes=0-9');
  assert.equal(descriptors(), before, 'answering opens nothing (a client gone, a HEAD)');
  await dropped.body.cancel();
  const reader = ranged.body.getReader();
  assert.equal((await reader.read()).value.length, 10);
  await reader.cancel();
  const midway = fileBody(file, 0, 199_999).getReader();
  await midway.read();
  assert.equal(descriptors(), before + 1, 'open while it is read');
  await midway.cancel();
  assert.equal(descriptors(), before, 'closed when cancelled');
  const whole = await answer('long.bin');
  appendFileSync(file, Buffer.alloc(5000, 1));
  assert.equal((await whole.arrayBuffer()).byteLength, 200_000, 'grown after stat: the content-length still holds');
});

test('a sips failure is tried again on the next request; a real answer is kept', async () => {
  picture('flaky.png', 2400, 1200);
  let calls = 0, refuse = 'probe';
  const flaky = sessionFileResponder({scratch: path.join(folder, 'flaky-scratch'), admit, capture: (file, args) => {
    calls++;
    const converting = args.includes('--out');
    return refuse === 'probe' || refuse === 'convert' && converting ? Promise.resolve({exitCode: 1, stdout: ''}) : capture(file, args);
  }});
  const ask = () => {
    const file = path.join(folder, 'flaky.png'), {size, mtimeMs} = statSync(file);
    return flaky(file, size, mtimeMs, 'image/png', null, LIMITS);
  };
  const width = async reply => dimensions(Buffer.from(await (await reply).arrayBuffer()))[0];
  assert.equal(await width(ask()), 2400, 'sips refused: the picture as it is');
  refuse = 'convert';
  assert.equal(await width(ask()), 2400, 'no conversion made: the picture as it is');
  refuse = false;
  assert.equal(await width(ask()), 1600, 'asked again, not answered from the failure');
  const made = calls;
  assert.equal(await width(ask()), 1600);
  assert.equal(calls, made, 'the picture made is kept');
});

test('what an earlier daemon left of sips’s output goes at start, and nothing else in the folder', async () => {
  const left = path.join(folder, 'left-scratch'), ours = `${'a'.repeat(64)}-123e4567-e89b-12d3-a456-426614174000.png`;
  mkdirSync(left);
  for (const name of [ours, 'notes.txt']) writeFileSync(path.join(left, name), 'x');
  const fresh = sessionFileResponder({capture, scratch: left, admit});
  picture('tidy.png', 2400, 1200);
  const file = path.join(folder, 'tidy.png'), {size, mtimeMs} = statSync(file);
  assert.equal((await fresh(file, size, mtimeMs, 'image/png', null, LIMITS)).status, 200);
  assert.deepEqual(readdirSync(left), ['notes.txt']);
});
