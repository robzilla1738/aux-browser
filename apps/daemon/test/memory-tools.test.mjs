// The memory tools' page helpers (tools.md, the memory row).
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {applyMemoryEdits, historyLines, listPages, sliceLines, toMemoryRelative} from '../src/memory/tool-helpers.ts';

const root = mkdtempSync(path.join(os.tmpdir(), 'aux-memory-tools-'));
after(() => rmSync(root, {recursive: true, force: true}));

test('a memory path: relative, with memory/ and ./ dropped; one that leaves the folder is refused', () => {
  assert.equal(toMemoryRelative(root, 'memory/USER.md'), 'USER.md');
  assert.equal(toMemoryRelative(root, './people/jane.md'), 'people/jane.md');
  assert.equal(toMemoryRelative(root, path.join(root, 'episodic/2026-11-13.md')), 'episodic/2026-11-13.md');
  assert.equal(toMemoryRelative(root, ''), '');
  assert.throws(() => toMemoryRelative(root, '../secrets.md'), /Not inside memory/);
  assert.throws(() => toMemoryRelative(root, '/etc/passwd'), /Not inside memory/);
});

test('a line range says where to go on; an edit must match exactly once', () => {
  const page = Array.from({length: 5}, (_, at) => `line ${at + 1}`).join('\n');
  assert.equal(sliceLines(page, 2, 2), 'line 2\nline 3\n\n[Lines 2–3 of 5. Continue with offset 4.]');
  assert.equal(sliceLines(page, 4), 'line 4\nline 5');
  assert.equal(applyMemoryEdits('a b c', [{oldText: 'b', newText: 'B'}]), 'a B c');
  assert.throws(() => applyMemoryEdits('a b b', [{oldText: 'b', newText: 'B'}]), /more than once/);
  assert.throws(() => applyMemoryEdits('a', [{oldText: 'z', newText: 'B'}]), /Not found/);
});

test('a page read without its History keeps the file\'s line numbers, which memory_search gives: a hit\'s line and a continued read point at the same line', () => {
  const page = ['# Jane', '', '## Facts', '- Likes tea.', '', '## History', '- 2026-11-01: said so.', '- 2026-11-02: again.', '', '## Notes', '- Lives in Porto.'].join('\n');
  assert.deepEqual([...historyLines(page)], [6, 7, 8, 9]);
  assert.equal(sliceLines(page, 1, 2000, historyLines(page)), '# Jane\n\n## Facts\n- Likes tea.\n\n## Notes\n- Lives in Porto.');
  // A search hit on "Porto" is line 11 of the file; a read from there shows it, and a short read goes on by the file's lines.
  assert.equal(page.split('\n')[10], '- Lives in Porto.');
  assert.equal(sliceLines(page, 11, 2000, historyLines(page)), '- Lives in Porto.');
  assert.equal(sliceLines(page, 4, 4, historyLines(page)), '- Likes tea.\n\n\n[Lines 4–7 of 11. Continue with offset 8.]');
  assert.equal(sliceLines(page, 1, 2000, new Set()).split('\n').length, 11, 'asked for, History is shown');
  assert.deepEqual([...historyLines('# A\n## History\n- x')], [2, 3], 'a History at the end runs to the last line');
  // A search hit inside a History: the read goes on with what follows it, or, at the page's end, says what is there.
  assert.equal(sliceLines(page, 7, 2000, historyLines(page)), '## Notes\n- Lives in Porto.');
  const ending = '# A\n## History\n- x';
  assert.equal(sliceLines(ending, 2, 2000, historyLines(ending)), '[Lines 2–3 of 3 are the page\'s History: read them with history true.]');
});

test('a folder lists its pages with sizes and dates, hidden files left out', async () => {
  mkdirSync(path.join(root, 'people'), {recursive: true});
  writeFileSync(path.join(root, 'USER.md'), '# User\n');
  writeFileSync(path.join(root, 'people/jane.md'), '# Jane\n');
  writeFileSync(path.join(root, '.local-memory-activation'), 'ready');
  assert.match(await listPages(root, ''), /^people\/jane\.md \(7 bytes, \d{4}-\d\d-\d\d\)\nUSER\.md \(7 bytes, \d{4}-\d\d-\d\d\)$/);
  assert.equal(await listPages(path.join(root, 'nothing'), 'nothing'), 'No memory pages under nothing.');
});
