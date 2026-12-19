// The composer: a multi-line editor with the keys a shell has (Ctrl-A/E/K/U/W, Alt-B/F, Alt-Backspace), ↑ and ↓ through
// history on its first and last lines, and the token under the cursor for @ files and / commands.
import {graphemeWidth, splitGraphemes} from './ansi.mjs';

const WORD = /[\p{L}\p{N}_]/u;

export function createComposer(history = []) {
  let text = '', cursor = 0, browsing = -1, draft = '';
  const entries = [...history];
  const set = (value, at = value.length) => { text = value; cursor = Math.max(0, Math.min(value.length, at)); };
  /** Grapheme boundaries, so the cursor never lands inside one. */
  const stops = () => {
    const out = [0];
    let at = 0;
    for (const grapheme of splitGraphemes(text)) out.push(at += grapheme.length);
    return out;
  };
  const prevStop = () => stops().findLast(stop => stop < cursor) ?? 0;
  const nextStop = () => stops().find(stop => stop > cursor) ?? text.length;
  const lineStart = () => text.lastIndexOf('\n', cursor - 1) + 1;
  const lineEnd = () => { const end = text.indexOf('\n', cursor); return end < 0 ? text.length : end; };
  const wordLeft = () => {
    let at = cursor;
    while (at > 0 && !WORD.test(text[at - 1])) at--;
    while (at > 0 && WORD.test(text[at - 1])) at--;
    return at;
  };
  const wordRight = () => {
    let at = cursor;
    while (at < text.length && !WORD.test(text[at])) at++;
    while (at < text.length && WORD.test(text[at])) at++;
    return at;
  };
  const cut = (from, to) => { set(text.slice(0, from) + text.slice(to), from); };
  const column = () => cursor - lineStart();

  return {
    get text() { return text; },
    get cursor() { return cursor; },
    get history() { return entries; },
    set,
    clear: () => { set(''); browsing = -1; },
    insert(value) { set(text.slice(0, cursor) + value + text.slice(cursor), cursor + value.length); browsing = -1; },
    remember(value) {
      if (value.trim() && entries.at(-1) !== value) entries.push(value);
      browsing = -1;
    },
    /** One key; true when it was the composer's. */
    key(event) {
      const {name, ctrl, meta} = event;
      if (name === 'text' && !ctrl) { this.insert(event.text); return true; }
      if (name === 'paste') { this.insert(event.text); return true; }
      if ((name === 'enter' && meta) || (name === 'j' && ctrl)) { this.insert('\n'); return true; }
      if (name === 'backspace') { if (meta || ctrl) cut(wordLeft(), cursor); else if (cursor > 0) cut(prevStop(), cursor); return true; }
      if (name === 'w' && ctrl) { cut(wordLeft(), cursor); return true; }
      if (name === 'delete' || (name === 'd' && ctrl && text)) { if (cursor < text.length) cut(cursor, nextStop()); return true; }
      if (name === 'left' || (name === 'b' && ctrl)) { cursor = meta || ctrl && name === 'left' ? wordLeft() : prevStop(); return true; }
      if (name === 'right' || (name === 'f' && ctrl)) { cursor = meta || ctrl && name === 'right' ? wordRight() : nextStop(); return true; }
      if (name === 'b' && meta) { cursor = wordLeft(); return true; }
      if (name === 'f' && meta) { cursor = wordRight(); return true; }
      if (name === 'd' && meta) { cut(cursor, wordRight()); return true; }
      if (name === 'home' || (name === 'a' && ctrl)) { cursor = lineStart(); return true; }
      if (name === 'end' || (name === 'e' && ctrl)) { cursor = lineEnd(); return true; }
      if (name === 'k' && ctrl) { cut(cursor, lineEnd() === cursor && cursor < text.length ? cursor + 1 : lineEnd()); return true; }
      if (name === 'u' && ctrl) { cut(lineStart(), cursor); return true; }
      if (name === 'up') {
        if (text.lastIndexOf('\n', cursor - 1) >= 0) {
          const want = column(), start = text.lastIndexOf('\n', lineStart() - 2) + 1, previousEnd = lineStart() - 1;
          cursor = Math.min(start + want, previousEnd);
          return true;
        }
        if (!entries.length) return true;
        if (browsing < 0) { draft = text; browsing = entries.length; }
        if (browsing > 0) { browsing--; set(entries[browsing]); }
        return true;
      }
      if (name === 'down') {
        if (text.indexOf('\n', cursor) >= 0) {
          const want = column(), nextStart = lineEnd() + 1, nextEnd = (end => end < 0 ? text.length : end)(text.indexOf('\n', nextStart));
          cursor = Math.min(nextStart + want, nextEnd);
          return true;
        }
        if (browsing < 0) return true;
        browsing++;
        if (browsing >= entries.length) { browsing = -1; set(draft); } else set(entries[browsing]);
        return true;
      }
      return false;
    },
    /** The `@word` or leading `/word` the cursor is in: what completion offers for, and where it starts and ends. */
    token() {
      const before = text.slice(0, cursor);
      const at = /(^|\s)@([^\s@]*)$/.exec(before);
      if (at) return {kind: 'file', query: at[2], start: cursor - at[2].length - 1, end: cursor + (/^[^\s]*/.exec(text.slice(cursor))?.[0].length ?? 0)};
      const slash = /^\/([\w:-]*)$/.exec(before);
      if (slash && !text.slice(cursor).trim()) return {kind: 'command', query: slash[1], start: 0, end: text.length};
      return undefined;
    },
    replace(start, end, value) { set(text.slice(0, start) + value + text.slice(end), start + value.length); },
    /** Rows to draw at `width` after `prompt` (later rows indented to match), and where the cursor is among them. */
    layout(width, promptWidth = 2) {
      const room = Math.max(4, width - promptWidth - 1);
      const rows = [];
      let row = '', used = 0, cursorRow = 0, cursorColumn = 0, at = 0;
      const place = () => { cursorRow = rows.length; cursorColumn = used; };
      for (const grapheme of splitGraphemes(text)) {
        if (at === cursor) place();
        if (grapheme === '\n') { rows.push(row); row = ''; used = 0; at += 1; continue; }
        const cell = graphemeWidth(grapheme) || 1;
        if (used + cell > room) { rows.push(row); row = ''; used = 0; if (at === cursor) place(); }
        row += grapheme === '\t' ? '    ' : grapheme;
        used += cell;
        at += grapheme.length;
      }
      if (at === cursor) place();
      rows.push(row);
      if (cursorColumn >= room) { cursorRow++; cursorColumn = 0; if (cursorRow >= rows.length) rows.push(''); }
      return {rows, cursorRow, cursorColumn};
    },
  };
}
