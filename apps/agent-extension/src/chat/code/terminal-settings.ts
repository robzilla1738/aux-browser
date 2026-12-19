// The terminal's look, kept in the page's storage and followed live by every open terminal (Settings › Developers ›
// Terminal, settings-developers.md): its font, type size, line height and cursor. The agent's settings tool reaches the
// same keys (shared/browser-settings.ts).
import {TERMINAL_CURSOR_BLINK_KEY, TERMINAL_CURSOR_KEY, TERMINAL_CURSORS, TERMINAL_FONT_KEY, TERMINAL_FONT_SIZE_KEY, TERMINAL_FONT_SIZES, TERMINAL_FONTS, TERMINAL_LINE_HEIGHT_KEY,
  TERMINAL_LINE_HEIGHTS} from '../../../../shared/page-storage-keys.ts';
import {setStored, useStored} from './stored.ts';
import './openmono-nerd/openmono-nerd.css';

export type TerminalFont = (typeof TERMINAL_FONTS)[number];
export type TerminalCursor = (typeof TERMINAL_CURSORS)[number];
export type TerminalLook = {font: TerminalFont; fontSize: number; lineHeight: number; cursor: TerminalCursor; cursorBlink: boolean};

/** Each font's stack, its own name first. `aux` is the page's code font (`--aux-font-mono`, which the page bundles);
 * OpenMono Nerd is bundled too (openmono-nerd/openmono-nerd.css). */
export const TERMINAL_FONT_STACKS: Readonly<Record<Exclude<TerminalFont, 'aux'>, string>> = {
  openmono: '"OpenMono Nerd", Menlo, monospace',
  'sf-mono': '"SF Mono", SFMono-Regular, Menlo, monospace',
  menlo: 'Menlo, monospace',
  monaco: 'Monaco, Menlo, monospace',
  courier: '"Courier New", Courier, monospace',
};
/** The names the font menu shows: a font's own name, as every Mac app shows it. */
export const TERMINAL_FONT_NAMES: Readonly<Record<TerminalFont, string>> = {aux: 'JetBrains Mono', openmono: 'OpenMono Nerd', 'sf-mono': 'SF Mono', menlo: 'Menlo', monaco: 'Monaco', courier: 'Courier New'};

/** A kept value, or the list's first (the default) when it is absent or not one of the list's. */
const oneOf = <Value extends string>(values: readonly Value[], kept: string | null): Value => (values as readonly string[]).includes(kept ?? '') ? kept as Value : values[0]!;

export function terminalLookOf(kept: {font: string | null; fontSize: string | null; lineHeight: string | null; cursor: string | null; cursorBlink: string | null}): TerminalLook {
  return {
    font: oneOf(TERMINAL_FONTS, kept.font),
    fontSize: Number(oneOf(TERMINAL_FONT_SIZES, kept.fontSize)),
    lineHeight: Number(oneOf(TERMINAL_LINE_HEIGHTS, kept.lineHeight)),
    cursor: oneOf(TERMINAL_CURSORS, kept.cursor),
    cursorBlink: kept.cursorBlink !== '0',
  };
}

/** The family a font reads as on this page: `aux` is the page's code font. */
export const terminalFontFamily = (font: TerminalFont, pageMono: string): string => (font === 'aux' ? pageMono || 'monospace' : TERMINAL_FONT_STACKS[font]);

/** Loads each face the terminal draws a family in (regular, bold, italic, bold italic), so its grid is measured, and its
 * styled text drawn, in the font itself: Ghostty draws a cell in a face that is still loading in a fallback, and keeps it
 * until the row changes. A bundled font's faces are separate files, each loaded only when asked for. */
export const loadTerminalFont = (fontSize: number, fontFamily: string): Promise<unknown> =>
  Promise.all(['', 'bold ', 'italic ', 'italic bold '].map(style => document.fonts?.load(`${style}${fontSize}px ${fontFamily}`))).catch(() => undefined);

export function useTerminalLook(): TerminalLook {
  return terminalLookOf({
    font: useStored(TERMINAL_FONT_KEY, null),
    fontSize: useStored(TERMINAL_FONT_SIZE_KEY, null),
    lineHeight: useStored(TERMINAL_LINE_HEIGHT_KEY, null),
    cursor: useStored(TERMINAL_CURSOR_KEY, null),
    cursorBlink: useStored(TERMINAL_CURSOR_BLINK_KEY, null),
  });
}

/** Each change is kept as the list writes it; a default is kept as no value, so a later default applies. */
const keep = <Value extends string>(key: string, values: readonly Value[], value: Value) => setStored(key, value === values[0] ? null : value);
export const setTerminalFont = (font: TerminalFont) => keep(TERMINAL_FONT_KEY, TERMINAL_FONTS, font);
export const setTerminalFontSize = (size: number) => keep(TERMINAL_FONT_SIZE_KEY, TERMINAL_FONT_SIZES, String(size) as (typeof TERMINAL_FONT_SIZES)[number]);
export const setTerminalLineHeight = (height: number) => keep(TERMINAL_LINE_HEIGHT_KEY, TERMINAL_LINE_HEIGHTS, String(height) as (typeof TERMINAL_LINE_HEIGHTS)[number]);
export const setTerminalCursor = (cursor: TerminalCursor) => keep(TERMINAL_CURSOR_KEY, TERMINAL_CURSORS, cursor);
export const setTerminalCursorBlink = (blinks: boolean) => setStored(TERMINAL_CURSOR_BLINK_KEY, blinks ? null : '0');
