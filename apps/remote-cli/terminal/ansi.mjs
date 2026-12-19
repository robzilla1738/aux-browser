// The terminal client's look: the terminal's own font, foreground and background, text
// dimmed for anything secondary, one accent for focus, green only for "needs you", red only for failure. Colour comes in
// three depths: exact tints once the background is known (24-bit), the 256-colour cube, or the 16 named colours, whose
// shades the person's own terminal theme decides. NO_COLOR keeps bold, dim and underline and drops every colour.

const ESC = '\x1b[';
const ANSI = /\x1b\[[0-9;:?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
export const stripAnsi = text => text.replace(ANSI, '');

const graphemes = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
const ZERO = /^[\p{Mn}\p{Me}\p{Cf}]+$/u;
const WIDE = /[ᄀ-ᅟ⌚⌛〈〉⏩-⏬⏰⏳◽◾☔☕♈-♓♿⚓⚡⚪⚫⚽⚾⛄⛅⛎⛔⛪⛲⛳⛵⛺⛽✅✊✋✨❌❎❓-❕❗➕-➗➰➿⬛⬜⭐⭕⺀-〾ぁ-㏿㐀-䶿一-鿿ꀀ-꓏ꥠ-꥿가-힣豈-﫿︐-︙︰-﹯＀-｠￠-￦\u{16fe0}-\u{1b2ff}\u{1f004}\u{1f0cf}\u{1f18e}\u{1f191}-\u{1f19a}\u{1f200}-\u{1f251}\u{1f300}-\u{1f64f}\u{1f680}-\u{1f6ff}\u{1f7e0}-\u{1f7eb}\u{1f90c}-\u{1f9ff}\u{1fa70}-\u{1faff}\u{20000}-\u{3fffd}]/u;

/** Columns one grapheme takes: 0 for marks and joiners, 2 for wide and emoji, else 1. */
export function graphemeWidth(grapheme) {
  if (grapheme === '\t') return 4;
  const code = grapheme.codePointAt(0);
  if (code < 32 || (code >= 0x7f && code < 0xa0)) return 0;
  if (ZERO.test(grapheme)) return 0;
  if (WIDE.test(grapheme) || /\p{Extended_Pictographic}️/u.test(grapheme) || /\p{Regional_Indicator}{2}/u.test(grapheme)) return 2;
  return 1;
}
/** Columns a string takes on screen, its escapes left out. */
export function textWidth(text) {
  let width = 0;
  for (const {segment} of graphemes.segment(stripAnsi(text))) width += graphemeWidth(segment);
  return width;
}
export const splitGraphemes = text => Array.from(graphemes.segment(text), part => part.segment);

// ---- colour ------------------------------------------------------------------------------------------------------
const hex = value => [1, 3, 5].map(at => parseInt(value.slice(at, at + 2), 16));
const mix = (a, b, amount) => a.map((channel, index) => Math.round(channel + (b[index] - channel) * amount));
const luminance = rgb => {
  const [r, g, b] = rgb.map(value => (value /= 255) <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
export const contrast = (a, b) => {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
};
/** The nearest of the 6×6×6 cube and the grey ramp, for 256 colours. */
const cube = rgb => {
  const level = value => value < 48 ? 0 : value < 115 ? 1 : Math.min(5, Math.floor((value - 35) / 40));
  const [r, g, b] = rgb.map(level), grey = Math.round((rgb[0] + rgb[1] + rgb[2]) / 3);
  const steps = [0, 95, 135, 175, 215, 255], cubed = [steps[r], steps[g], steps[b]];
  const greyIndex = Math.max(0, Math.min(23, Math.round((grey - 8) / 10))), greyRgb = Array(3).fill(8 + greyIndex * 10);
  const distance = other => other.reduce((sum, value, index) => sum + (value - rgb[index]) ** 2, 0);
  return distance(greyRgb) < distance(cubed) ? 232 + greyIndex : 16 + 36 * r + 6 * g + b;
};

/** Aux's accent, green and red, tuned for each ground (the Mac's and the phone's tokens). */
const TONES = {
  dark: {accent: '#8fb0ec', needs: '#7fcf9a', fail: '#f29086', dim: '#8d929b', ground: '#1c1c1e', ink: '#e6e6e8'},
  light: {accent: '#2c5fbf', needs: '#1d7a3e', fail: '#b42318', dim: '#686d76', ground: '#ffffff', ink: '#1c1c1e'},
};
/** The 16 named colours: blue for the accent, green and red as the rules say; bright on dark grounds. */
const NAMED = {dark: {accent: 94, needs: 92, fail: 91}, light: {accent: 34, needs: 32, fail: 31}};

/** How deep the terminal's colour goes: `none` with NO_COLOR or a dumb terminal. */
export function colorDepth(env = process.env, stream = process.stdout) {
  if ('NO_COLOR' in env && env.NO_COLOR !== '') return 'none';
  if (env.TERM === 'dumb') return 'none';
  if (/^(truecolor|24bit)$/i.test(env.COLORTERM ?? '')) return 'truecolor';
  if (/-256(color)?$/i.test(env.TERM ?? '') || stream?.getColorDepth?.(env) >= 8) return '256';
  return '16';
}

/** A ground from COLORFGBG ("15;0"): dark for the dark ANSI indexes; undefined when it says nothing. */
export function groundFromEnv(env = process.env) {
  const bg = Number((env.COLORFGBG ?? '').split(';').at(-1));
  if (!Number.isInteger(bg) || (env.COLORFGBG ?? '') === '') return undefined;
  return [0, 1, 2, 3, 4, 5, 6, 8].includes(bg) ? 'dark' : 'light';
}
/** An OSC 11 answer (`rgb:RRRR/GGGG/BBBB`) as #rrggbb, or undefined. */
export function parseBackground(answer) {
  const match = /\]11;rgb:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})/i.exec(answer);
  if (!match) return undefined;
  return `#${match.slice(1).map(part => Math.round(parseInt(part, 16) / (16 ** part.length - 1) * 255).toString(16).padStart(2, '0')).join('')}`;
}

/** The styles by name, as SGR open and close strings. `background` is the terminal's own (#rrggbb) when it said. */
export function createTheme({depth = '16', ground = 'dark', background} = {}) {
  const dark = background ? luminance(hex(background)) < 0.4 : ground !== 'light';
  const mode = dark ? 'dark' : 'light', tones = TONES[mode];
  const base = background ? hex(background) : hex(tones.ground);
  const fg = rgb => depth === 'truecolor' ? `${ESC}38;2;${rgb.join(';')}m` : depth === '256' ? `${ESC}38;5;${cube(rgb)}m` : '';
  const bg = rgb => depth === 'truecolor' ? `${ESC}48;2;${rgb.join(';')}m` : depth === '256' ? `${ESC}48;5;${cube(rgb)}m` : '';
  // A dim grey that still reads (WCAG AA, 4.5:1) on the actual ground, lightened or darkened until it does.
  let dimRgb = hex(tones.dim);
  for (let step = 0; step < 10 && contrast(dimRgb, base) < 4.5; step++) dimRgb = mix(dimRgb, dark ? [255, 255, 255] : [0, 0, 0], 0.15);
  const tone = name => depth === 'none' ? '' : depth === '16' ? `${ESC}${NAMED[mode][name]}m` : fg(hex(tones[name]));
  const styles = {
    bold: [`${ESC}1m`, `${ESC}22m`],
    italic: [`${ESC}3m`, `${ESC}23m`],
    underline: [`${ESC}4m`, `${ESC}24m`],
    strike: [`${ESC}9m`, `${ESC}29m`],
    dim: depth === 'truecolor' || depth === '256' ? [fg(dimRgb), `${ESC}39m`] : [`${ESC}2m`, `${ESC}22m`],
    accent: [tone('accent'), depth === 'none' ? '' : `${ESC}39m`],
    needs: [tone('needs'), depth === 'none' ? '' : `${ESC}39m`],
    fail: [tone('fail'), depth === 'none' ? '' : `${ESC}39m`],
    inverse: [`${ESC}7m`, `${ESC}27m`],
  };
  // Diffs: an added line on a faint wash of the accent, a removed one dimmed on a faint wash of the text colour. With 16
  // colours the sign and the dim carry it.
  const washed = (rgb, amount) => depth === 'truecolor' || depth === '256' ? [bg(mix(base, rgb, amount)), `${ESC}49m`] : ['', ''];
  styles.added = washed(hex(tones.accent), dark ? 0.16 : 0.1);
  styles.removed = washed(hex(tones.ink), dark ? 0.08 : 0.06);
  styles.code = washed(hex(tones.ink), dark ? 0.07 : 0.05);
  // Inline code: its wash where there is colour, else bold so it still stands apart.
  styles.inlineCode = styles.code[0] ? styles.code : styles.bold;
  return {mode, depth, background, styles, washes: depth === 'truecolor' || depth === '256',
    /** `text` in the named styles (space-separated); a style the depth lacks is left out. */
    paint(text, style) {
      if (!style || !text) return text;
      let open = '', close = '';
      for (const name of style.split(' ')) {
        const pair = styles[name];
        if (!pair || !pair[0]) continue;
        open += pair[0];
        close = pair[1] + close;
      }
      return open ? `${open}${text}${close}` : text;
    },
  };
}
/** No escapes at all: plain mode and pipes. */
export const PLAIN_THEME = {mode: 'dark', depth: 'none', styles: {}, washes: false, paint: text => text};

/** Asks the terminal its background (OSC 11), with a device-attributes query after it: every terminal answers the
 * second, so one that ignores the first is known at once instead of after a timeout. */
export function askBackground(input, output, waitMs = 250) {
  return new Promise(resolve => {
    let answer = '';
    const done = value => {
      clearTimeout(timer);
      input.off('data', heard);
      resolve(value);
    };
    const heard = chunk => {
      answer += chunk.toString('latin1');
      const color = parseBackground(answer);
      if (color) done(color);
      else if (/\x1b\[\?[\d;]*c/.test(answer)) done(undefined);
    };
    const timer = setTimeout(() => done(undefined), waitMs);
    input.on('data', heard);
    output.write('\x1b]11;?\x1b\\\x1b[c');
  });
}

// ---- spans and wrapping --------------------------------------------------------------------------------------------
/**
 * A styled run of text: `[text, style]`. Lines are wrapped from spans, never from painted strings, so a style is closed
 * at the end of every line and opened again on the next.
 */
export function wrapSpans(spans, width, theme, {indent = '', hang = indent, hard = false} = {}) {
  const lines = [];
  let line = [], used = 0, prefix = indent;
  const room = () => Math.max(1, width - textWidth(prefix));
  const flush = () => {
    lines.push(prefix + line.map(([text, style]) => theme.paint(text, style)).join('').replace(/\s+$/, ''));
    line = [];
    used = 0;
    prefix = hang;
  };
  const push = (text, style) => {
    const last = line.at(-1);
    if (last && last[1] === style) last[0] += text;
    else line.push([text, style]);
    used += textWidth(text);
  };
  for (const [text, style] of spans) {
    for (const [index, paragraph] of String(text).split('\n').entries()) {
      if (index > 0) flush();
      const words = hard ? [paragraph] : paragraph.split(/(\s+)/);
      for (const word of words) {
        if (!word) continue;
        const size = textWidth(word);
        if (/^\s+$/.test(word) && !hard) {
          if (used === 0) continue;
          if (used + size > room()) { flush(); continue; }
          push(word, style);
          continue;
        }
        if (used + size <= room()) { push(word, style); continue; }
        if (used > 0 && size <= room() && !hard) flush();
        if (size <= room() - used) { push(word, style); continue; }
        // A word longer than the line is cut where it must be.
        for (const grapheme of splitGraphemes(word)) {
          const cell = graphemeWidth(grapheme);
          if (used + cell > room()) flush();
          push(grapheme, style);
        }
      }
    }
  }
  if (line.length || lines.length === 0) flush();
  return lines;
}

/** The start of `text` that fits in `width` columns, with an ellipsis when cut. */
export function clip(text, width) {
  if (textWidth(text) <= width) return text;
  let out = '', used = 0;
  for (const grapheme of splitGraphemes(text)) {
    const cell = graphemeWidth(grapheme);
    if (used + cell > width - 1) break;
    out += grapheme;
    used += cell;
  }
  return `${out.trimEnd()}…`;
}
