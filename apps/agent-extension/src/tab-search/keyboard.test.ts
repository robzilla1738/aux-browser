import assert from 'node:assert/strict';
import {test} from 'node:test';
import {clampSelection, fieldKeyIntent, isCloseShortcut, stepSelection} from './keyboard.ts';
import {scopeForKey} from './scopes.ts';

test('arrows move the selection and Return commits; Escape is left to the host', () => {
  const intents = ['ArrowDown', 'ArrowUp', 'Enter', 'Escape', 'a'].map(key => fieldKeyIntent({key, isComposing: false}));
  assert.deepEqual(intents, ['next', 'previous', 'commit', undefined, undefined]);
});

test('nothing happens while an input method composes', () => {
  assert.deepEqual(['ArrowDown', 'ArrowUp', 'Enter'].map(key => fieldKeyIntent({key, isComposing: true})), [undefined, undefined, undefined]);
});

test('Command-Shift-A and Control-Shift-A close the bar', () => {
  const press = (more: object) => ({key: 'A', metaKey: false, ctrlKey: false, shiftKey: true, ...more});
  assert.deepEqual([isCloseShortcut(press({metaKey: true})), isCloseShortcut(press({ctrlKey: true})), isCloseShortcut(press({})), isCloseShortcut(press({metaKey: true, shiftKey: false}))], [true, true, false, false]);
});

test('the selection wraps at both ends and clamps when the list shrinks', () => {
  assert.deepEqual([stepSelection(2, 3, 1), stepSelection(0, 3, -1), stepSelection(0, 0, 1)], [0, 2, 0]);
  assert.deepEqual([clampSelection(5, 3), clampSelection(1, 3), clampSelection(4, 0)], [2, 1, 0]);
});

test('Command and a digit choose a scope, with no other modifier', () => {
  const press = (key: string, more: object = {}) => scopeForKey({key, metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, ...more});
  assert.deepEqual(['1', '2', '5', '6', '7', '0', 'a'].map(key => press(key)), ['tabs', 'history', 'actions', 'sessions', undefined, undefined, undefined]);
  assert.deepEqual([press('1', {metaKey: false}), press('1', {shiftKey: true}), press('1', {altKey: true})], [undefined, undefined, undefined]);
});
