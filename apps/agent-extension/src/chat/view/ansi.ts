// A command's output as a terminal would show its text: the colours and weights it asked for (SGR), and nothing of the
// rest of the terminal's language (cursor moves, titles, links), which would only show as noise. A line rewritten in place
// (a progress bar's `\r`) shows its last state.

/** The eight colours a program names; the bright ones are drawn as these. */
export const TONES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'] as const;
export type Tone = (typeof TONES)[number];
export type AnsiSpan = {text: string; tone?: Tone; bold?: true; dim?: true; italic?: true; underline?: true};
type Style = Omit<AnsiSpan, 'text'>;

// CSI (`ESC [ … final`), OSC (`ESC ] … BEL` or `ESC \`), a character-set choice, a one-character escape, or an escape the
// output was cut off inside (a command stopped part way): that one is dropped, not drawn.
const ESCAPE = /\x1b(?:\[([0-9;:?]*)[ -/]*([@-~])|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[()*+][0-9A-Za-z]|[=>78DEHMNOZc\\]|(?:\[[0-9;:?]*[ -/]*|[()*+])?$)/g;

/** The 256-colour palette's first sixteen are the named ones; any other colour is left as the text's own. */
const toneOf = (index: number): Tone | undefined => (index < 16 ? TONES[index % 8] : undefined);

function styled(style: Style, parameters: string): Style {
  const codes = parameters === '' ? [0] : parameters.split(/[;:]/).map(Number);
  let next: Style = {...style};
  for (let at = 0; at < codes.length; at++) {
    const code = codes[at]!;
    if (code === 0) next = {};
    else if (code === 1) next.bold = true;
    else if (code === 2) next.dim = true;
    else if (code === 3) next.italic = true;
    else if (code === 4) next.underline = true;
    else if (code === 22) (delete next.bold, delete next.dim);
    else if (code === 23) delete next.italic;
    else if (code === 24) delete next.underline;
    else if (code === 39) delete next.tone;
    else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) next.tone = TONES[code % 10]!;
    else if (code === 38 || code === 48) {
      // An extended colour: `5;n` or `2;r;g;b`. A background is never drawn.
      const index = codes[at + 1] === 5 ? codes[at + 2] : undefined;
      if (code === 38) {
        const tone = index === undefined ? undefined : toneOf(index);
        if (tone) next.tone = tone;
        else delete next.tone;
      }
      at += codes[at + 1] === 5 ? 2 : codes[at + 1] === 2 ? 4 : 0;
    }
  }
  return next;
}

const sameStyle = (a: Style, b: Style) => a.tone === b.tone && a.bold === b.bold && a.dim === b.dim && a.italic === b.italic && a.underline === b.underline;

/** Whether text holds anything terminal-only: plain text is drawn as it is. */
export const hasTerminalCodes = (text: string): boolean => /[\x1b\r]/.test(text);

export function ansiSpans(raw: string): AnsiSpan[] {
  const text = raw.replace(/\r+\n/g, '\n').split('\n').map(line => line.slice(line.lastIndexOf('\r') + 1)).join('\n');
  const spans: AnsiSpan[] = [];
  let style: Style = {}, from = 0;
  const add = (words: string) => {
    if (!words) return;
    const last = spans.at(-1);
    if (last && sameStyle(last, style)) last.text += words;
    else spans.push({text: words, ...style});
  };
  for (const match of text.matchAll(ESCAPE)) {
    add(text.slice(from, match.index));
    from = match.index + match[0].length;
    if (match[2] === 'm') style = styled(style, match[1] ?? '');
  }
  add(text.slice(from));
  return spans;
}
