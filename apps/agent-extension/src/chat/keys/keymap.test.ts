import assert from 'node:assert/strict';
import {test} from 'node:test';
import {actionFor, CODING_KEYS, keymapOf, overridesOf, sameChord, withChord} from './keymap.ts';

const press = (code: string, keys: {ctrl?: boolean; alt?: boolean; meta?: boolean; shift?: boolean} = {}, key = code) =>
  ({key, code, ctrlKey: !!keys.ctrl, altKey: !!keys.alt, metaKey: !!keys.meta, shiftKey: !!keys.shift, repeat: false});

test('every default is its own chord', () => {
  const chords = CODING_KEYS.map(key => key.chord);
  for (const [index, chord] of chords.entries()) assert.ok(!chords.some((other, at) => at !== index && sameChord(chord, other)), chord);
});

test('Option chords match by where the key is, not the character it types', () => {
  const keymap = keymapOf({});
  assert.equal(actionFor(keymap, press('KeyG', {alt: true, meta: true}, '©')), 'changes');
  assert.equal(actionFor(keymap, press('KeyZ', {alt: true, meta: true, shift: true}, '¸')), 'redo');
  assert.equal(actionFor(keymap, press('Enter', {alt: true, meta: true}, 'Enter')), 'approve');
  assert.equal(actionFor(keymap, press('Tab', {shift: true}, 'Tab')), 'plan-mode');
  assert.equal(actionFor(keymap, press('Backquote', {ctrl: true}, '`')), 'terminal');
  assert.equal(actionFor(keymap, press('KeyG', {meta: true}, 'g')), undefined);
});

test('a person’s keys replace the default, and an empty chord is none', () => {
  const keymap = keymapOf(overridesOf({commit: 'Command+Shift+Enter', push: '', nonsense: 'Command+J', model: 3}));
  assert.equal(actionFor(keymap, press('Enter', {meta: true, shift: true})), 'commit');
  assert.equal(actionFor(keymap, press('KeyK', {alt: true, meta: true})), undefined);
  assert.equal(actionFor(keymap, press('KeyK', {meta: true, shift: true})), undefined);
  assert.equal(actionFor(keymap, press('KeyM', {alt: true, meta: true})), 'model');
});

test('chords match in any order, and a default is not saved as a change', () => {
  assert.ok(sameChord('Command+Alt+I', 'Alt+Command+I'));
  assert.ok(!sameChord('', ''));
  assert.deepEqual(withChord({commit: 'Command+J'}, 'commit', 'Alt+Command+K'), {});
  assert.deepEqual(withChord({}, 'fork', 'Alt+Command+K', 'commit'), {commit: '', fork: 'Alt+Command+K'});
});
