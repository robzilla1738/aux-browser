// A shortcut as keys, one keycap each (conformance E13): what a written chord such as 'Ctrl+Shift+Space' or
// 'Meta+Shift+A' draws, and its keys' names spelled out for a screen reader and a tooltip. `Keycaps.tsx` draws it.
import {t, tSense} from '../strings/t.ts';

/** One key: what its cap shows, and its name in words. */
export type Key = {glyph: string; name: string};

/** The modifiers in the Mac's order (⌃ ⌥ ⇧ ⌘), each with the names a written chord may give it. Elsewhere Meta and
 * Command are Ctrl, and Super is the Windows key. */
const MODIFIERS: {names: string[]; mac: string; other: string; name(isMac: boolean): string}[] = [
  {names: ['Ctrl', 'Control', 'MacCtrl'], mac: '⌃', other: 'Ctrl', name: () => tSense('keyboard key', 'Control')},
  {names: ['Alt', 'Option'], mac: '⌥', other: 'Alt', name: isMac => (isMac ? tSense('keyboard key', 'Option') : tSense('keyboard key', 'Alt'))},
  {names: ['Shift'], mac: '⇧', other: 'Shift', name: () => tSense('keyboard key', 'Shift')},
  {names: ['Meta', 'Command', 'Cmd'], mac: '⌘', other: 'Ctrl', name: isMac => (isMac ? t('Command') : tSense('keyboard key', 'Control'))},
  {names: ['Super'], mac: '⌘', other: 'Windows', name: isMac => (isMac ? t('Command') : t('Windows'))},
];

/** The keys that are not letters, digits or F-keys: a glyph where the Mac draws one, else a readable name. A key's
 * name is translated as the key (`tSense`), apart from the same word elsewhere: "Tab" the key, not a browser tab. */
function named(part: string, isMac: boolean): Key | undefined {
  const word = (glyph: string, name = glyph): Key => ({glyph, name});
  switch (part) {
    case 'Space': return word(tSense('keyboard key', 'Space'));
    case 'Enter': case 'Return': return isMac ? word('↩', tSense('keyboard key', 'Return')) : word(tSense('keyboard key', 'Enter'));
    case 'Tab': return word(tSense('keyboard key', 'Tab'));
    case 'Escape': case 'Esc': return word(tSense('keyboard key', 'Esc'), tSense('keyboard key', 'Escape'));
    case 'Backspace': return isMac ? word('⌫', tSense('keyboard key', 'Delete')) : word(tSense('keyboard key', 'Backspace'));
    case 'Delete': return isMac ? word('⌦', tSense('keyboard key', 'Forward Delete')) : word(tSense('keyboard key', 'Delete'));
    case 'Up': case 'ArrowUp': return word('↑', tSense('keyboard key', 'Up Arrow'));
    case 'Down': case 'ArrowDown': return word('↓', tSense('keyboard key', 'Down Arrow'));
    case 'Left': case 'ArrowLeft': return word('←', tSense('keyboard key', 'Left Arrow'));
    case 'Right': case 'ArrowRight': return word('→', tSense('keyboard key', 'Right Arrow'));
    case 'PageUp': return word(tSense('keyboard key', 'Page Up'));
    case 'PageDown': return word(tSense('keyboard key', 'Page Down'));
    case 'Home': return word(tSense('keyboard key', 'Home'));
    case 'End': return word(tSense('keyboard key', 'End'));
    case 'Insert': return word(t('Insert'));
    case 'Comma': return word(',', t('Comma'));
    case 'Period': return word('.', tSense('keyboard key', 'Period'));
    case 'Slash': return word('/', t('Slash'));
    case 'Backslash': return word('\\', tSense('keyboard key', 'Backslash'));
    case 'Semicolon': return word(';', t('Semicolon'));
    case 'Quote': return word("'", t('Quote'));
    case 'Backquote': return word('`', t('Backquote'));
    case 'Equal': return word('=', t('Equal'));
    case 'Minus': return word('-', tSense('keyboard key', 'Minus'));
    case 'BracketLeft': return word('[', tSense('keyboard key', 'Left Bracket'));
    case 'BracketRight': return word(']', tSense('keyboard key', 'Right Bracket'));
  }
  return undefined;
}

/** A written chord's keys in the order a Mac draws them: the modifiers ⌃ ⌥ ⇧ ⌘, then the key. 'Ctrl+Shift+Space' is
 * [⌃ Control] [⇧ Shift] [Space Space]; 'Meta+K' is [⌘ Command] [K K]. Elsewhere the modifiers are words (Ctrl, Alt,
 * Shift, Windows). An empty chord has no keys. */
export function chordKeys(chord: string, isMac = true): Key[] {
  const parts = chord.split('+').filter(Boolean);
  const isModifier = (part: string) => MODIFIERS.some(modifier => modifier.names.includes(part));
  const modifiers = MODIFIERS.filter(modifier => parts.some(part => modifier.names.includes(part)))
    .map(modifier => ({glyph: isMac ? modifier.mac : modifier.other, name: modifier.name(isMac)}))
    // Meta and Ctrl, or Meta and Super, can be one key: draw it once.
    .filter((key, index, keys) => keys.findIndex(each => each.glyph === key.glyph) === index);
  // A letter, digit or F-key is itself, a letter in capitals.
  const plain = (part: string): Key => (part.length === 1 ? {glyph: part.toUpperCase(), name: part.toUpperCase()} : {glyph: part, name: part});
  const rest = parts.filter(part => !isModifier(part)).map(part => named(part, isMac) ?? plain(part));
  return [...modifiers, ...rest];
}

/** The Mac's modifier glyphs, and the key glyphs a drawn shortcut may end in, by the names `named` knows them by. */
const GLYPH_MODIFIERS: Record<string, string> = {'⌃': 'Ctrl', '⌥': 'Alt', '⇧': 'Shift', '⌘': 'Meta'};
const GLYPH_KEYS: Record<string, string> = {'↩': 'Enter', '⏎': 'Enter', '⌫': 'Backspace', '⌦': 'Delete', '↑': 'Up', '↓': 'Down', '←': 'Left', '→': 'Right', '⎋': 'Escape', '⇥': 'Tab'};

/** A shortcut as the host draws it ('⇧⌘A', '⌘1', '⌥⌘←') as keys, one per cap: each modifier glyph, then the key. */
export function drawnKeys(drawn: string): Key[] {
  const modifiers: string[] = [];
  let rest = drawn.trim();
  while (rest && GLYPH_MODIFIERS[rest[0]!]) {
    modifiers.push(GLYPH_MODIFIERS[rest[0]!]!);
    rest = rest.slice(1).trim();
  }
  return chordKeys([...modifiers, GLYPH_KEYS[rest] ?? rest].join('+'));
}

/** The keys' names as a screen reader says them: "Control Shift Space". */
export const spokenKeys = (keys: readonly Key[]): string => keys.map(key => key.name).join(' ');

/** The keys' names as a tooltip spells them: "Control + Shift + Space". */
export const spelledKeys = (keys: readonly Key[]): string => keys.map(key => key.name).join(' + ');
