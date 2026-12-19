// A pattern from a step is matched on the daemon within a time limit (TOOL-2): one that backtracks without end is stopped
// and refused, instead of holding the thread every chat shares.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {testAll, PATTERN_BUDGET_MS} from '../src/browser/bounded-regex.ts';
import {parseTree, search} from '../src/browse/tree.ts';
import {formatRead} from '../src/browse/read-page.ts';

const EVIL = /(a+)+c/, LONG = `${'a'.repeat(40)}b`;

test('a pattern that would backtrack for ever is stopped at its budget, everywhere a step\'s pattern is matched', {timeout: 20_000}, () => {
  assert.deepEqual(testAll(/b/g, ['abc', 'x', 'b']), [true, false, true], 'a plain pattern, its g flag no state');
  for (const run of [() => testAll(EVIL, [LONG]), () => search(parseTree(`- text: "${LONG}"`), EVIL, 2, 10_000),
    () => formatRead({title: 'T', url: 'https://t.test/', blocks: [{type: 'paragraph', text: LONG}]}, {find: EVIL}, false)]) {
    const started = Date.now();
    assert.throws(run, /took longer than \d+ ms to match and was stopped/);
    assert.ok(Date.now() - started < PATTERN_BUDGET_MS * 4, 'stopped near its budget');
  }
});
