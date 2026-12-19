// Marking up a picture before it is sent (markup.ts): the history undo and redo walk, and how big it is shown and saved.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {added, arrowHead, canRedo, canUndo, cleared, EMPTY, fitted, markedUpName, marksOf, redone, savedScale, undone, type Mark, type Point} from './markup.ts';

const line = (x: number): Mark => ({tool: 'rectangle', color: '#ff3b30', width: 4, from: [x, x], to: [x + 10, x + 10]});

test('undo and redo walk the marks; a new mark drops what was undone; clear is one more step', () => {
  let history = added(added(EMPTY, line(1)), line(2));
  assert.deepEqual([marksOf(history).length, canUndo(history), canRedo(history)], [2, true, false]);
  history = undone(history);
  assert.deepEqual([marksOf(history).length, canRedo(history)], [1, true]);
  history = added(history, line(3));
  assert.deepEqual([marksOf(history).map(mark => (mark as {from: Point}).from[0]), canRedo(history)], [[1, 3], false]);
  history = cleared(history);
  assert.deepEqual(marksOf(history), []);
  assert.equal(marksOf(undone(history)).length, 2);
  assert.equal(cleared(EMPTY), EMPTY, 'clearing nothing is no step');
  assert.equal(redone(EMPTY), EMPTY);
});

test('a picture is shown as large as fits; a small one is saved at the size it shows, a large one at its own', () => {
  assert.deepEqual(fitted({width: 2000, height: 500}, {width: 400, height: 300}), {width: 400, height: 100});
  assert.deepEqual(fitted({width: 300, height: 3000}, {width: 900, height: 600}), {width: 60, height: 600});
  assert.deepEqual(fitted({width: 2, height: 2}, {width: 900, height: 600}), {width: 600, height: 600});
  assert.equal(savedScale({width: 2, height: 2}, 600, 2), 600);
  assert.equal(savedScale({width: 3000, height: 2000}, 900, 2), 1);
  assert.equal(savedScale({width: 1000, height: 1000}, 900, 2), 2);
  assert.equal(savedScale({width: 3000, height: 100}, 1600, 2), 1, 'never past 4096 on the longest side');
});

test('an arrow head points back along its line; a marked-up picture keeps its name as a PNG', () => {
  const [left, right] = arrowHead([0, 0], [100, 0], 4);
  assert.ok(left[0] < 100 && right[0] < 100 && left[1] === -right[1]);
  // On a tiny picture the line is a sliver of a pixel, and so is its head: it looks the same size on screen.
  assert.ok(Math.hypot(...arrowHead([0, 0], [1, 1], 0.01)[0].map((value, index) => value - [1, 1][index]!) as [number, number]) < 0.1);
  assert.deepEqual([markedUpName('Screen Shot.jpeg'), markedUpName('diagram'), markedUpName('a.b.webp')], ['Screen Shot.png', 'diagram.png', 'a.b.png']);
});
