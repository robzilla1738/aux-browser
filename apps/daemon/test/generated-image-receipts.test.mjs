import assert from 'node:assert/strict';
import {test} from 'node:test';
const {codexImageReceipts, CODEX_IMAGE_PATH} = await import(new URL('../src/data/codex-image-receipts.ts', import.meta.url).href);

const result = (providerName, images) => ({role: 'toolResult', toolName: 'generate_image', isError: false, details: {providerName, images}});
test('any provider\'s generated image is receipted when its path, size and type are right', () => {
  const claude = {path: 'artifacts/claude-code-image-112233aabbccddee.webp', mimeType: 'image/webp', bytes: 10};
  assert.deepEqual(codexImageReceipts(result('Claude Code', [claude])), [claude]);
  assert.deepEqual(codexImageReceipts(result('Codex', [{path: 'artifacts/codex-image-112233aabbccddee.png', mimeType: 'image/png', bytes: 5}])).length, 1);
  assert.deepEqual(codexImageReceipts(result('', [claude])), []);
  assert.deepEqual(codexImageReceipts(result('Grok', [{...claude, mimeType: 'image/png'}])), [], 'the type follows the extension');
  for (const path of ['artifacts/../x-image-112233aabbccddee.png', 'artifacts/-image-112233aabbccddee.png', 'artifacts/a-image-1122.png', 'notes/a-image-112233aabbccddee.png'])
    assert.equal(CODEX_IMAGE_PATH.test(path), false, path);
});
