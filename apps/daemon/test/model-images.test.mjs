import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync, mkdirSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import zlib from 'node:zlib';
import {createModelImagePreparer} from '../src/tools/model-images.ts';
import {directLauncher} from '../src/tools/shell.ts';
import {createReadFileTool} from '../src/tools/files.ts';
import {attachmentImageBudget, attachmentImages} from '../src/engine/attachment-images.ts';

const crcTable = Array.from({length: 256}, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = buffer => {
  let c = 0xffffffff;
  for (const byte of buffer) c = crcTable[(c ^ byte) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const name = Buffer.from(type), out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  name.copy(out, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([name, data])), 8 + data.length);
  return out;
};
const noisyPng = (width, height) => {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4);
  head[8] = 8; head[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let seed = 7;
  for (let at = 0; at < raw.length; at += width * 3 + 1) {
    raw[at] = 0;
    for (let i = 1; i <= width * 3; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      raw[at + i] = seed >>> 24;
    }
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw, {level: 1})), chunk('IEND', Buffer.alloc(0))]);
};
const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jF7sAAAAASUVORK5CYII=', 'base64');

test('a large noisy image is resized into the provider budget once and served from cache unchanged', async (t) => {
  if (process.platform !== 'darwin') return t.skip('sips is macOS image infrastructure');
  const folder = mkdtempSync(path.join(os.tmpdir(), 'aux-model-image-')), cache = path.join(folder, 'cache'), file = path.join(folder, 'noise.png');
  try {
    writeFileSync(file, noisyPng(2100, 1200));
    let launches = 0;
    const launcher = (program, args, options) => (launches++, directLauncher(program, args, options));
    const prepare = createModelImagePreparer({launcher, cacheDir: cache});
    const first = await prepare(file, 'image/png');
    assert.equal(first.mimeType, 'image/jpeg');
    assert.equal(first.resized, true);
    assert.ok(first.bytes < 4_718_592, `${first.bytes}`);
    const afterFirst = launches;
    assert.ok(afterFirst >= 2, `probe and resize ran (${afterFirst})`);
    const second = await prepare(file, 'image/png');
    assert.deepEqual(second, first);
    assert.equal(launches, afterFirst, 'the unchanged file is not probed, read or resized again');
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
});

test('read_file uses the preparation pipeline instead of writing oversized raw image bytes into the transcript', async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'aux-read-image-'));
  try {
    writeFileSync(path.join(folder, 'photo.png'), tinyPng);
    const calls = [], prepareImage = async given => {
      calls.push(given);
      return {type: 'image', data: 'AAAA', mimeType: 'image/jpeg', bytes: 3, resized: true};
    };
    const read = createReadFileTool({cwd: folder, taskDir: folder, memoryDir: folder}, {prepareImage});
    const result = await read.execute('c1', {path: 'photo.png'});
    assert.deepEqual(calls, [path.join(folder, 'photo.png')]);
    assert.deepEqual(result.content[1], {type: 'image', data: 'AAAA', mimeType: 'image/jpeg'});
    assert.ok(!JSON.stringify(result).includes(tinyPng.toString('base64')));
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
});

test('attachment hydration uses the same preparation pipeline only inside the chat attachment folder', async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'aux-attachment-image-'));
  try {
    mkdirSync(path.join(folder, 'attachments'));
    writeFileSync(path.join(folder, 'attachments', 'photo.png'), tinyPng);
    const attachment = {type: 'file', name: 'photo.png', path: './attachments/photo.png', mimeType: 'image/png'};
    const calls = [], prepareImage = async given => {
      calls.push(given);
      return {type: 'image', data: 'BBBB', mimeType: 'image/jpeg', bytes: 3, resized: true};
    };
    const rows = [{role: 'user', content: 'look', attachments: [attachment], timestamp: 1}];
    const images = await attachmentImages(rows, folder, prepareImage);
    assert.deepEqual(calls, [path.join(folder, 'attachments', 'photo.png')]);
    assert.deepEqual(images.get(attachment), {type: 'image', data: 'BBBB', mimeType: 'image/jpeg'});
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
});

test('attachments are kept in steps and prepared at a fixed cap: one more photo changes no earlier one until the next step', async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'aux-attachment-steps-'));
  try {
    mkdirSync(path.join(folder, 'attachments'));
    const attachments = Array.from({length: 17}, (_, index) => {
      writeFileSync(path.join(folder, 'attachments', `p${index}.png`), tinyPng);
      return {type: 'file', name: `p${index}.png`, path: `./attachments/p${index}.png`, mimeType: 'image/png'};
    });
    const caps = new Set(), prepared = [], prepareImage = async (file, _type, cap) => {
      caps.add(cap);
      prepared.push(path.basename(file));
      return {type: 'image', data: path.basename(file), mimeType: 'image/jpeg', bytes: 3, resized: true};
    };
    const names = list => list.map(attachment => attachment.name);
    const anthropic = attachmentImageBudget({api: 'anthropic-messages'});
    assert.deepEqual([anthropic, attachmentImageBudget({api: 'openai-responses'}), attachmentImageBudget({api: 'openai-completions'}), attachmentImageBudget()].map(bytes => bytes / 1024 / 1024), [14, 24, 24, 6]);
    const kept = async (count, budget = anthropic) => {
      prepared.length = 0;
      const images = await attachmentImages(attachments.slice(0, count).map((attachment, index) => ({role: 'user', content: 'look', attachments: [attachment], timestamp: index})), folder, prepareImage, budget);
      return attachments.filter(attachment => images.has(attachment)).map(attachment => attachment.name);
    };
    assert.deepEqual(await kept(14), names(attachments.slice(0, 14)));
    // The fifteenth is one over: the oldest leave down to half the budget, and only those seven are prepared.
    assert.deepEqual([await kept(15), prepared.length], [names(attachments.slice(8, 15)), 7]);
    assert.deepEqual(await kept(17), names(attachments.slice(8, 17)), 'a later photo moved the cut');
    assert.equal(caps.size, 1, 'every photo for one model is prepared at the same cap');
    // Any other server keeps at least the eight every model kept before, each at a smaller cap.
    assert.deepEqual(await kept(8, attachmentImageBudget()), names(attachments.slice(0, 8)), 'any other server keeps eight');
    // An older attachment that carries a PDF's bytes is no photo, and does not count toward the budget.
    const pdf = {type: 'file', name: 'brief.pdf', mimeType: 'application/pdf', data: Buffer.from('%PDF-1.4 brief').toString('base64')};
    const withPdf = await attachmentImages([{role: 'user', content: 'read', attachments: [pdf], timestamp: -1},
      ...attachments.slice(0, 14).map((attachment, index) => ({role: 'user', content: 'look', attachments: [attachment], timestamp: index}))], folder, prepareImage, anthropic);
    assert.equal(withPdf.size, 14);
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
});

test('image preparation rejects spoofed non-images and leaves no unencrypted resized temp files on disk', async (t) => {
  if (process.platform !== 'darwin') return t.skip('sips is macOS image infrastructure');
  const {readdirSync} = await import('node:fs');
  const folder = mkdtempSync(path.join(os.tmpdir(), 'aux-model-image-sec-')), cache = path.join(folder, 'cache');
  try {
    const fakeSvg = path.join(folder, 'spoof.png');
    writeFileSync(fakeSvg, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    const bigPng = path.join(folder, 'big.png');
    writeFileSync(bigPng, noisyPng(2100, 1200));
    const prepare = createModelImagePreparer({launcher: directLauncher, cacheDir: cache});
    assert.equal(await prepare(fakeSvg, 'image/png'), undefined, 'spoofed SVG rejected before sips');
    const resized = await prepare(bigPng, 'image/png', 200_000);
    assert.ok(resized && resized.bytes <= 200_000 && resized.resized === true, 'respects per-call maxBytes cap');
    assert.deepEqual(readdirSync(cache), [], 'resized temporary output files are removed from disk');
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
});
