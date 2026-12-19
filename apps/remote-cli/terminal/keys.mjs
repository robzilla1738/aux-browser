// Keys from a raw terminal: the bytes of one read as key events, a bracketed paste as one `paste`. The mouse is never
// asked for, so the terminal's own selection and scrolling keep working.

const CSI_KEYS = {A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end', Z: 'tab', P: 'f1', Q: 'f2', R: 'f3', S: 'f4'};
const TILDE_KEYS = {1: 'home', 2: 'insert', 3: 'delete', 4: 'end', 5: 'pageup', 6: 'pagedown', 7: 'home', 8: 'end', 15: 'f5', 17: 'f6', 18: 'f7', 19: 'f8', 20: 'f9', 21: 'f10', 23: 'f11', 24: 'f12'};
const PASTE_START = '\x1b[200~', PASTE_END = '\x1b[201~';

const key = (name, extra = {}) => ({name, ctrl: false, meta: false, shift: false, ...extra});
/** CSI modifier numbers: 1 + (shift 1, alt 2, ctrl 4). */
const modifiers = number => {
  const bits = Math.max(0, (Number(number) || 1) - 1);
  return {shift: !!(bits & 1), meta: !!(bits & 2), ctrl: !!(bits & 4)};
};

/** A stateful reader: `feed(text)` returns the events complete so far, holding a sequence cut between reads. */
export function createKeyReader() {
  let held = '', paste;
  return {
    feed(chunk) {
      let text = held + chunk;
      held = '';
      const events = [];
      while (text.length) {
        if (paste !== undefined) {
          const end = text.indexOf(PASTE_END);
          if (end < 0) { paste += text; text = ''; break; }
          events.push(key('paste', {text: (paste + text.slice(0, end)).replace(/\r\n?/g, '\n')}));
          paste = undefined;
          text = text.slice(end + PASTE_END.length);
          continue;
        }
        if (text.startsWith(PASTE_START)) { paste = ''; text = text.slice(PASTE_START.length); continue; }
        const [event, used] = readOne(text);
        if (used === 0) { held = text; break; }
        if (event) events.push(event);
        text = text.slice(used);
      }
      return events;
    },
    /** A lone Escape left waiting for the rest of a sequence that never came. */
    flush() {
      if (!held) return [];
      const events = held === '\x1b' ? [key('escape')] : [...held].map(character => key('text', {text: character}));
      held = '';
      return events;
    },
  };
}

/** One event from the start of `text` and how much it used; 0 when the sequence is not complete yet. */
function readOne(text) {
  const first = text[0];
  if (first === '\x1b') {
    if (text.length === 1) return [undefined, 0];
    const second = text[1];
    if (second === '[' || second === 'O') {
      const match = /^\x1b[[O]([\d;:]*)([ -/]*)([@-~])/.exec(text);
      if (!match) return /^\x1b[[O][\d;:]*$/.test(text) ? [undefined, 0] : [key('escape'), 1];
      const [whole, parameters, , final] = match;
      const parts = parameters.split(';');
      if (final === '~') {
        const name = TILDE_KEYS[parts[0]];
        return [name ? key(name, modifiers(parts[1])) : undefined, whole.length];
      }
      if (final === 'u') {
        // CSI u (kitty, iTerm2's "report keys"): codepoint;modifiers.
        const code = Number(parts[0]), mods = modifiers(parts[1]);
        if (code === 13) return [key('enter', mods), whole.length];
        if (code === 27) return [key('escape', mods), whole.length];
        if (code === 9) return [key('tab', mods), whole.length];
        if (code === 127) return [key('backspace', mods), whole.length];
        return [mods.ctrl ? key(String.fromCodePoint(code).toLowerCase(), mods) : key('text', {...mods, text: String.fromCodePoint(code)}), whole.length];
      }
      const name = CSI_KEYS[final];
      if (!name) return [undefined, whole.length];
      const mods = modifiers(parts[1]);
      return [key(name, final === 'Z' ? {...mods, shift: true} : mods), whole.length];
    }
    // Alt (Meta) with a key: ESC then the key.
    if (second === '\r' || second === '\n') return [key('enter', {meta: true}), 2];
    if (second === '\x7f' || second === '\b') return [key('backspace', {meta: true}), 2];
    if (second === '\x1b') return [key('escape'), 1];
    if (second.charCodeAt(0) >= 32) return [key(second.toLowerCase(), {meta: true, shift: second !== second.toLowerCase()}), 2];
    const [inner, used] = readOne(text.slice(1));
    if (!inner) return [undefined, used === 0 ? 0 : used + 1];
    return [{...inner, meta: true}, used + 1];
  }
  if (first === '\r') return [key('enter'), text[1] === '\n' ? 2 : 1];
  if (first === '\n') return [key('j', {ctrl: true}), 1];
  if (first === '\t') return [key('tab'), 1];
  if (first === '\x7f' || first === '\b') return [key('backspace'), 1];
  if (first === '\x00') return [key('space', {ctrl: true}), 1];
  const code = first.charCodeAt(0);
  if (code < 32) return [key(String.fromCharCode(code + 96), {ctrl: true}), 1];
  // Printable text: as much as is plain, one event (typing is fast; a paste without brackets is still one edit).
  const plain = /^[^\x00-\x1f\x7f]+/u.exec(text)[0];
  return [key('text', {text: plain}), plain.length];
}
