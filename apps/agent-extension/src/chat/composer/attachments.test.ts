import assert from 'node:assert/strict';
import {test} from 'node:test';
import {BASE64_CHUNK_BYTES} from '../../platform/base64.ts';
import {canRemove, chipDetail, chipName, chipOf, removesLastBadge, type Chip, ATTACHMENT_LIMIT_BYTES, attachedFiles, fileAsBase64, textAsBase64, textFile} from './attachments.ts';
import {ACCEPTED_FILES, fileType, looksLikeText, PASTED_TEXT_FROM, pastedText} from './attachments.ts';

test('each kind of chip has its name and detail line', () => {
  const chips: Chip[] = [
    {kind: 'tab', title: 'Pull requests', url: 'https://github.com/pulls'},
    {kind: 'selection', text: `  A long\n selected   passage ${'x'.repeat(80)}`, source: 'text'},
    {kind: 'selection', text: 'area', source: 'area'},
    {kind: 'selection', text: 'quoted answer', source: 'transcript'},
    {kind: 'file', name: 'plan.final.PDF', mimeType: 'application/pdf'},
    {kind: 'file', name: 'README', mimeType: 'text/markdown'},
    {kind: 'file', name: 'Pasted text.txt', mimeType: 'text/plain', pasted: {characterCount: 17, preview: 'line one line two'}},
    {kind: 'folder', name: 'src', path: '/Users/me/project/src'},
    {kind: 'uploading', name: 'video.mov'},
  ];
  assert.deepEqual(chips.map(chipDetail), ['github.com', 'Selected Text', 'Selected Area', 'Annotation', 'PDF', 'MARKDOWN', 'Pasted text · 17 chars', '/Users/me/project/src', 'Uploading...']);
  assert.deepEqual(chips.map(chipName).map(name => name.slice(0, 20)), ['Pull requests', 'A long selected pass', 'area', 'quoted answer', 'plan.final.PDF', 'README', 'line one line two', 'src', 'video.mov']);
  assert.equal(chipName(chips[1]!).length, 72);
  assert.ok(chipName(chips[1]!).endsWith('...'));
  assert.deepEqual([chipName({kind: 'selection', text: ' ', source: 'area'}), chipName({kind: 'selection', text: '', source: 'text'})], ['Selected area', 'Selected text']);
  assert.deepEqual(chips.map(canRemove), [true, true, true, true, true, true, true, true, false]);
});

test('Backspace or Delete on an empty input removes the last badge, but not during composition', () => {
  const press = {key: 'Backspace', isComposing: false};
  assert.deepEqual(
    [removesLastBadge(press, '', 2), removesLastBadge({...press, key: 'Delete'}, '', 1), removesLastBadge(press, 'a', 2), removesLastBadge(press, '', 0), removesLastBadge({...press, isComposing: true}, '', 2), removesLastBadge({...press, key: 'a'}, '', 2)],
    [true, true, false, false, false, false],
  );
});

test('a file is typed by the browser, its extension or its well-known name, else by its bytes; any file is taken; long pasted text becomes a file', async () => {
  assert.deepEqual([fileType({name: 'a.heic', type: 'image/heic'}), fileType({name: 'plan.PDF', type: ''}), fileType({name: 'notes.md', type: ''}), fileType({name: 'data.jsonl', type: ''}), fileType({name: 'movie.mov', type: ''}), fileType({name: 'app.dmg', type: 'application/x-apple-diskimage'}), fileType({name: 'README', type: ''})], ['image/heic', 'application/pdf', 'text/markdown', 'application/x-ndjson', 'video/quicktime', 'application/x-apple-diskimage', 'text/x-source']);
  assert.deepEqual(['main.rs', 'server.go', 'View.swift', 'lib.cpp', 'App.vue', 'fix.patch', 'Dockerfile', 'Makefile', '.gitignore'].map(name => fileType({name, type: ''})), ['text/plain', 'text/plain', 'text/plain', 'text/plain', 'text/plain', 'text/plain', 'text/x-source', 'text/x-source', 'text/plain']);
  assert.equal(ACCEPTED_FILES, '', 'the chooser offers every file');
  assert.equal(fileType({name: 'notes.weird', type: 'application/octet-stream'}), undefined);
  assert.deepEqual(await Promise.all([new Blob(['fn main() {}\n']), new Blob([new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0])]), new Blob([new Uint8Array([0xc3, 0x28])])].map(looksLikeText)), [true, false, false]);
  const {attached} = await attachedFiles([new File(['key = 1\n'], 'settings.weird', {type: ''}), new File([new Uint8Array([0, 1, 2])], 'blob.bin', {type: ''})]);
  assert.deepEqual(attached.map(each => each.mimeType), ['text/plain', 'application/octet-stream']);
  const long = `  ${'word '.repeat(1_200)}`;
  const made = pastedText(long, 'id1', text => `b64:${text.length}`);
  assert.deepEqual([PASTED_TEXT_FROM, made.name, made.mimeType, made.data, made.pastedText.characterCount, made.pastedText.preview.length, made.pastedText.preview.endsWith('…'), pastedText('short one', 'x', () => '').pastedText.preview], [32 * 1024, 'Pasted text.txt', 'text/plain', `b64:${long.length}`, long.length, 80, true, 'short one']);
});

test('UTF-8 sampling permits a partial code point only when there are more bytes', async () => {
  const size = 64 * 1024;
  for (const character of ['é', '日', '🌲']) {
    for (let offset = 1; offset < Buffer.byteLength(character); offset++) {
      const file = new Blob(['a'.repeat(size - offset), character]);
      assert.equal(await looksLikeText(file), true);
      assert.equal(await looksLikeText(file.slice(0, size)), false);
    }
  }
  assert.equal(await looksLikeText(new Blob(['a'.repeat(size - 1), Uint8Array.of(0xff, 1)])), false);
  assert.equal(await looksLikeText(new Blob(['a'.repeat(size - 1), Uint8Array.of(0, 1)])), false);
});

test('a chip from each kind of attachment record', () => {
  assert.deepEqual(
    [
      chipOf({id: 't', type: 'tab', targetId: 'T', name: 'Docs', url: 'https://a.example/d', faviconUrl: 'https://a.example/f.ico'}),
      chipOf({id: 's', type: 'selection', name: 'x', text: 'chosen words', selectionKind: 'text', sourceKind: 'document'}),
      chipOf({id: 'n', type: 'selection', name: 'x', text: 'my note', selectionKind: 'text', sourceKind: 'chat'}),
      chipOf({id: 'd', type: 'directory', name: 'src', path: '/p/src'}),
      chipOf({id: 'f', type: 'file', name: 'a.png', mimeType: 'image/png', data: 'AAAA'}),
      chipOf({id: 'u', type: 'file', name: 'b.mov', mimeType: 'video/quicktime'}, true),
    ],
    [
      {kind: 'tab', title: 'Docs', url: 'https://a.example/d', faviconUrl: 'https://a.example/f.ico'},
      {kind: 'selection', text: 'chosen words', source: 'text'},
      {kind: 'selection', text: 'my note', source: 'transcript'},
      {kind: 'folder', name: 'src', path: '/p/src'},
      {kind: 'file', name: 'a.png', mimeType: 'image/png', pasted: undefined, image: 'data:image/png;base64,AAAA'},
      {kind: 'uploading', name: 'b.mov'},
    ],
  );
});

test('a file over the limit is refused by name before it is read; one under it is read whole, a piece at a time', async () => {
  let reads = 0;
  const large = Object.assign(new File(['x'], 'holiday.mov', {type: 'video/quicktime'}), {arrayBuffer: () => (reads++, Promise.reject(new Error('read')))});
  Object.defineProperty(large, 'size', {value: ATTACHMENT_LIMIT_BYTES + 1});
  const small = new File(['hello'], 'notes.txt', {type: 'text/plain'});
  const {attached, notice} = await attachedFiles([large, small]);
  assert.deepEqual([reads, notice, attached.map(each => [each.name, each.data])], [0, 'holiday.mov is larger than 100 MB.', [['notes.txt', 'aGVsbG8=']]]);
  // Longer than one piece, and not a multiple of three: the pieces join into the same base64 as the bytes in one go.
  const bytes = Uint8Array.from({length: 3 * 0x4000 * 17 + 2}, (_, index) => (index * 31) % 251);
  assert.equal(await fileAsBase64(new Blob([bytes])), Buffer.from(bytes).toString('base64'));
});

test("a tab Aux has no reference for says so on its chip, its title kept", () => {
  const chip = chipOf({id: 'tab:T1', type: 'tab', targetId: 'T1', name: 'Settings', url: 'chrome://settings', unreachable: true});
  assert.deepEqual([chipName(chip), chipDetail(chip)], ['Settings', 'Aux can’t open this page']);
});

test('pasted multi-byte UTF-8 text and chunk-boundary binary files encode byte-identically to Buffer', async () => {
  const samples = [
    '',
    'a',
    'ab',
    'abc',
    'Cafe\u0301 — 日本語・中文・한국어 · 👨‍👩‍👧‍👦🚀 · مرحبا',
    `Header\n${'emoji 👨‍👩‍👧‍👦 + CJK 日本語 + combining e\u0301 | '.repeat(2_000)}`,
  ];
  for (const sample of samples) {
    const expected = Buffer.from(sample, 'utf8').toString('base64');
    assert.equal(textAsBase64(sample), expected);
    const attachment = textFile(sample, 'id', 'Pasted text.txt');
    assert.equal(attachment.data, expected);
    assert.equal(attachment.pastedText.byteLength, Buffer.byteLength(sample, 'utf8'));
    assert.equal(attachment.pastedText.characterCount, sample.length);
  }

  for (const length of [0, 1, 2, 3, 4, 5, 6, BASE64_CHUNK_BYTES - 1, BASE64_CHUNK_BYTES, BASE64_CHUNK_BYTES + 1, 2 * BASE64_CHUNK_BYTES + 2]) {
    const bytes = Uint8Array.from({length}, (_, i) => (i * 29 + 7) & 0xff);
    assert.equal(await fileAsBase64(new Blob([bytes])), Buffer.from(bytes).toString('base64'), `fileAsBase64 length=${length}`);
  }
});

test('pasted text preview matches trim().replace(/\\s+/g, " ") across whitespace, 80-char boundaries, and 1 MiB strings', () => {
  const refPreview = (value: string) => {
    const collapsed = value.trim().replace(/\s+/g, ' ');
    return collapsed.length <= 80 ? collapsed : `${collapsed.slice(0, 79)}…`;
  };
  const cases = [
    '',
    '   \t\n\r\u00a0\u3000\ufeff  ',
    '  hello \t\n  world   ',
    'a'.repeat(78),
    'a'.repeat(79),
    'a'.repeat(80),
    'a'.repeat(81),
    `${'a'.repeat(80)}   \t\n  `,
    `   ${'a'.repeat(80)}   `,
    `${'a'.repeat(80)}   b`,
    `${'a'.repeat(79)}   b`,
    `${'a'.repeat(78)}   b`,
    `${'a'.repeat(78)}   b   `,
    `${'a'.repeat(78)}   b   c`,
    `${' '.repeat(100_000)}leading   after   huge\tspaces   `,
    `${' '.repeat(100_000)}${'x'.repeat(80)}   `,
    `${' '.repeat(100_000)}${'x'.repeat(81)}`,
    'x'.repeat(1024 * 1024),
    `  ${'word\t\n '.repeat(150_000)}`,
    `${'🚀'.repeat(40)}   `,
    `${'🚀'.repeat(40)} a`,
  ];
  for (const sample of cases) {
    const actual = pastedText(sample, 'id', () => '').pastedText.preview;
    assert.equal(actual, refPreview(sample), `preview mismatch for len=${sample.length}`);
  }
});
