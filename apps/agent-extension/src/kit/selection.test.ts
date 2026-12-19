import assert from 'node:assert/strict';
import {test} from 'node:test';
import {actOnEach, groupState, groupToggled, kept, NOTHING, ranged, rowAfter, toggled, type Selection} from './selection.ts';

const ORDER = ['a', 'b', 'c', 'd', 'e'];
const chosen = (selection: Selection) => [...selection.ids].sort();

test('a press toggles its row and is where the next range starts; a range joins what was chosen, in either direction', () => {
  const one = toggled(NOTHING, 'b');
  assert.deepEqual([chosen(one), one.anchor], [['b'], 'b']);
  assert.deepEqual([chosen(toggled(one, 'b')), toggled(one, 'b').anchor], [[], 'b']);
  const down = ranged(one, ORDER, 'd');
  assert.deepEqual([chosen(down), down.anchor], [['b', 'c', 'd'], 'b']);
  assert.deepEqual(chosen(ranged(down, ORDER, 'a')), ['a', 'b', 'c', 'd'], 'back up from the same row, keeping the rows already chosen');
});

test('a range with nowhere to start is its row alone; one to a row that is not listed changes nothing', () => {
  assert.deepEqual([chosen(ranged(NOTHING, ORDER, 'c')), ranged(NOTHING, ORDER, 'c').anchor], [['c'], 'c']);
  assert.deepEqual(chosen(ranged(NOTHING, ORDER, 'c', 'gone')), ['c']);
  assert.deepEqual(chosen(ranged(NOTHING, ORDER, 'e', 'c')), ['c', 'd', 'e'], 'from the row the focus was on');
  const one = toggled(NOTHING, 'a');
  assert.equal(ranged(one, ORDER, 'gone'), one);
});

test('a group is all, some or none; its checkbox chooses all of it, and clears it only when all were chosen', () => {
  const some = toggled(NOTHING, 'a');
  assert.deepEqual([groupState(NOTHING, ['a', 'b']), groupState(some, ['a', 'b']), groupState(some, ['a']), groupState(some, [])], ['none', 'some', 'all', 'none']);
  const whole = groupToggled(some, ['a', 'b']);
  assert.deepEqual([chosen(whole), whole.anchor, chosen(groupToggled(toggled(whole, 'e'), ['a', 'b']))], [['a', 'b'], 'a', ['e']]);
});

test('a row that left the list leaves the selection; a list that only read itself again changes nothing', () => {
  const two = toggled(toggled(NOTHING, 'a'), 'c');
  assert.equal(kept(two, ORDER), two);
  assert.equal(kept(two, ['c', 'a', 'x']), two, 'the order may change');
  const fewer = kept(two, ['a', 'b']);
  assert.deepEqual([chosen(fewer), fewer.anchor], [['a'], undefined]);
});

test('the focus goes to the row after the last removed one, else the nearest before, else to no row', () => {
  assert.deepEqual(
    [rowAfter(ORDER, new Set(['b', 'c'])), rowAfter(ORDER, new Set(['a', 'c'])), rowAfter(ORDER, new Set(['d', 'e'])), rowAfter(ORDER, new Set(['b', 'e'])), rowAfter(ORDER, new Set(ORDER)), rowAfter([], new Set(['a']))],
    ['d', 'd', 'c', 'd', undefined, undefined],
  );
});

test('each row gets its own request, four at a time; the ones that failed are told apart, in the order asked', async () => {
  let running = 0;
  let most = 0;
  const asked: string[] = [];
  const outcome = await actOnEach(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'], async id => {
    asked.push(id);
    most = Math.max(most, ++running);
    await new Promise(resolve => setTimeout(resolve, 2));
    running--;
    if (id === 'c' || id === 'h') throw new Error('refused');
  });
  assert.deepEqual([most, asked.length, outcome], [4, 9, {done: ['a', 'b', 'd', 'e', 'f', 'g', 'i'], failed: ['c', 'h']}]);
  assert.deepEqual(await actOnEach([], async () => {}), {done: [], failed: []});
});
