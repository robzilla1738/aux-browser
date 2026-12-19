import assert from 'node:assert/strict';
import {test} from 'node:test';
import {codeExcerpt, lineRange, parseSourceExcerpt, SOURCE_EXCERPT_MIME, terminalExcerpt} from './excerpt.ts';

test('an excerpt records the source and keeps only the selected code, including indentation', async () => {
  const lines = ['unselected', '  selected', 'also selected', 'unselected'];
  const range = lineRange(3, 2, lines.length);
  assert.ok(range);
  const file = codeExcerpt({path: 'src/app.ts', revision: 'abc123', lines, range});
  assert.equal(file.name, 'app.ts-L2-L3.txt');
  assert.equal(await file.text(), 'File: "src/app.ts"\nVersion: abc123\nLines: 2-3\n\n  selected\nalso selected');
  assert.equal(lineRange(0, 3, lines.length), undefined);
  assert.equal(lineRange(2, 5, lines.length), undefined);
});

test('a stored excerpt reopens exactly the captured text and provenance', async () => {
  const code = codeExcerpt({path: 'src/検証 file.ts', revision: '6b23d9c', lines: ['before', ' const a = 1;', 'after'], range: {first: 2, last: 2}});
  assert.equal(code.type, SOURCE_EXCERPT_MIME);
  assert.deepEqual(parseSourceExcerpt(await code.text()), {kind: 'code', source: 'src/検証 file.ts', context: '6b23d9c', first: 2, last: 2, body: ' const a = 1;'});
  assert.equal(parseSourceExcerpt((await code.text()).replace('Lines: 2-2', 'Lines: 2-3')), undefined);
  const shell = terminalExcerpt({terminal: 2, folder: '/repo/source', range: {first: 8, last: 10}, text: 'npm test\n✓ Passed'});
  assert.deepEqual(parseSourceExcerpt(await shell.text()), {kind: 'terminal', source: '2', context: '/repo/source', first: 8, last: 10, body: 'npm test\n✓ Passed'});
});
