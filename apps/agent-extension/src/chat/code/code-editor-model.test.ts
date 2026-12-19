// The Files editor's plain helpers: the worker's tokens as coloured runs, the one change between two texts, the indent a
// file uses.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {changeBetween, detectIndent, tokenRuns} from './code-editor-model.ts';

test("the worker's Shiki tokens become coloured runs per line, neighbours of one colour joined and plain text left out", () => {
  assert.deepEqual(tokenRuns([
    [{content: 'const', light: '#d73a49', dark: '#f97583'}, {content: ' '}, {content: 'a', light: '#24292e'}, {content: ' =', light: '#24292e'}],
    [],
    [{content: '  '}, {content: '1', light: '#005cc5', dark: '#79b8ff'}, {content: '', light: '#000'}],
  ]), [
    {line: 0, start: 0, end: 5, light: '#d73a49', dark: '#f97583'},
    {line: 0, start: 6, end: 9, light: '#24292e'},
    {line: 2, start: 2, end: 3, light: '#005cc5', dark: '#79b8ff'},
  ]);
});

test('a reload or format changes only what differs, and nothing when the texts match', () => {
  assert.deepEqual(changeBetween('let a = 1;\nlet b = 2;\n', 'let a = 1;\nlet b = 3;\n'), {from: 19, to: 20, insert: '3'});
  assert.deepEqual(changeBetween('abc', 'abxc'), {from: 2, to: 2, insert: 'x'});
  assert.equal(changeBetween('same', 'same'), null);
});

test('the indent a file already uses', () => {
  assert.equal(detectIndent('a\n\tb\n\tc\n'), '\t');
  assert.equal(detectIndent('a\n    b\n        c\n'), '    ');
  assert.equal(detectIndent('a\n'), '  ');
});
