// What a step shows with display() goes to the model as read_file's images do (TOOL-4; browser-control.md "The REPL
// result"): through the preparer, and an image it can't prepare is left out with a line saying so.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createReplSession, IMAGE_LEFT_OUT} from '../src/repl/session.ts';

test('display() images go through the preparer; one it cannot prepare is left out and the step says so', async () => {
  const asked = [];
  const repl = await createReplSession({prepareImage: async image => {
    asked.push([image.mimeType, Buffer.from(image.data, 'base64').length]);
    return image.mimeType === 'image/png' ? {data: Buffer.from('small').toString('base64'), mimeType: 'image/jpeg'} : undefined;
  }});
  try {
    const result = await repl.run('display(Buffer.alloc(4096))\ndisplay({data: Buffer.alloc(8), mimeType: "image/tiff"})');
    assert.deepEqual(asked, [['image/png', 4096], ['image/tiff', 8]]);
    assert.deepEqual(result.content.slice(1), [{type: 'image', data: Buffer.from('small').toString('base64'), mimeType: 'image/jpeg'}]);
    assert.ok(result.content[0].text.includes(IMAGE_LEFT_OUT), result.content[0].text);
  } finally {
    await repl.dispose();
  }
});

test('bytes the step made itself display as a screenshot\'s do, through the same preparer, and still cross to the host as bytes', async () => {
  const seen = [];
  const repl = await createReplSession({prepareImage: async image => (seen.push([image.mimeType, [...Buffer.from(image.data, 'base64')]]), image)});
  try {
    const result = await repl.run(`const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2])
display(png)
display({data: png.buffer, mimeType: "image/png"})
display(new Uint8Array(png.buffer, 4, 2))
console.log(new TextDecoder().decode(new Uint8Array([104, 105])), typeof Buffer.from(new Uint16Array([1, 2])).length)`);
    assert.equal(result.isError, undefined, result.content[0].text);
    assert.deepEqual(seen, [['image/png', [0x89, 0x50, 0x4e, 0x47, 1, 2]], ['image/png', [0x89, 0x50, 0x4e, 0x47, 1, 2]], ['image/png', [1, 2]]]);
    assert.match(result.content[0].text, /^hi number$/m);
  } finally {
    await repl.dispose();
  }
});
