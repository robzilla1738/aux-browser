// A written chord as keycaps (shortcut.ts): one key per cap, the Mac's modifier order, and the keys spelled out for a
// screen reader and the tooltip. Keycaps.tsx drawing them is tested on Settings › Shortcuts (settings.test.ts).
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {chordKeys, drawnKeys, spelledKeys, spokenKeys} from './shortcut.ts';

const glyphs = (chord: string, isMac = true) => chordKeys(chord, isMac).map(key => key.glyph);

test('a chord is one key per cap, modifiers in the Mac’s order ⌃ ⌥ ⇧ ⌘ whatever order they were written in', () => {
  assert.deepEqual(glyphs('Ctrl+Shift+Space'), ['⌃', '⇧', 'Space']);
  assert.deepEqual(glyphs('Meta+Shift+A'), ['⇧', '⌘', 'A']);
  assert.deepEqual(glyphs('Shift+Command+Alt+MacCtrl+k'), ['⌃', '⌥', '⇧', '⌘', 'K']);
  assert.deepEqual([glyphs('Control+Option+Cmd+T'), glyphs('Meta+Super+N')], [['⌃', '⌥', '⌘', 'T'], ['⌘', 'N']]);
  assert.deepEqual(glyphs(''), []);
});

test('named keys read as words or the Mac’s own glyphs, never run together', () => {
  assert.deepEqual(['Enter', 'Return', 'Tab', 'Escape', 'Esc', 'Backspace', 'Delete', 'Up', 'ArrowDown', 'PageUp', 'Home', 'Comma', 'Period', 'BracketLeft', 'F5', '1'].map(key => glyphs(key)[0]), ['↩', '↩', 'Tab', 'Esc', 'Esc', '⌫', '⌦', '↑', '↓', 'Page Up', 'Home', ',', '.', '[', 'F5', '1']);
});

test('elsewhere the modifiers are words: Meta and Command are Ctrl, Super the Windows key, Return is Enter', () => {
  assert.deepEqual([glyphs('Meta+Shift+A', false), glyphs('Ctrl+Meta+K', false), glyphs('Super+Alt+Enter', false)], [['Shift', 'Ctrl', 'A'], ['Ctrl', 'K'], ['Alt', 'Windows', 'Enter']]);
});

test('the keys are spelled out: by name for a screen reader, joined with + for the tooltip', () => {
  const keys = chordKeys('Ctrl+Shift+Space');
  assert.deepEqual([spokenKeys(keys), spelledKeys(keys)], ['Control Shift Space', 'Control + Shift + Space']);
  assert.equal(spelledKeys(chordKeys('Alt+Command+Enter')), 'Option + Command + Return');
  assert.equal(spokenKeys(chordKeys('Command+Backspace')), 'Command Delete');
  assert.equal(spelledKeys(chordKeys('Alt+Space', false)), 'Alt + Space');
});

test('a shortcut the host draws in glyphs is split into its keys, one per cap', () => {
  assert.deepEqual(['⌘1', '⇧⌘A', '⌃⌥⌘T', '⌥⌘←', '⌘↩', '⌘J'].map(drawn => drawnKeys(drawn).map(key => key.glyph)), [['⌘', '1'], ['⇧', '⌘', 'A'], ['⌃', '⌥', '⌘', 'T'], ['⌥', '⌘', '←'], ['⌘', '↩'], ['⌘', 'J']]);
  assert.equal(spokenKeys(drawnKeys('⌥⌘←')), 'Option Command Left Arrow');
  assert.deepEqual(drawnKeys(''), []);
});
