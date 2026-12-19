// What a token field reads from its plain text, without loading the editor: the tokens, how each is written, and
// where they stand in a text.

/** An inline token: a tab, model, chat, file or folder mention, a pull request, a skill, a command, or a Lasso placeholder
 * such as `{text}`. A pull request's `name` is its number. */
export type Token = {id: string; type: 'tab' | 'model' | 'chat' | 'file' | 'directory' | 'pull-request' | 'skill' | 'command' | 'placeholder'; name: string; label?: string};

/** How a token is written in the plain text: `@mention`, `#number`, `$skill`, `/command`, `{placeholder}`. */
export const writtenForm = (token: Pick<Token, 'type' | 'name' | 'id'>): string =>
  token.type === 'placeholder' ? `{${token.id}}` : token.type === 'skill' ? `$${token.name}` : token.type === 'command' ? `/${token.name}` : token.type === 'pull-request' ? `#${token.name}` : `@${token.name}`;

/** The clipboard type a field's copied pills go on with their text: the references they stand for, as JSON. */
export const REFERENCES_MIME = 'application/x-aux-references';

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const WORD_END = /[\p{L}\p{N}_-]$/u;

/** What may not stand right before a mention, skill or command: a word, a path or an address (`site/docs`, `x$pdf`,
 * `a@b`). Another token may: pills are written back to back. */
const INSIDE = /[\p{L}\p{N}_/:.$@#-]/u;

/** The text cut at each token written in it, the token in its place. The longest form wins; a form that ends in a word
 * character is one only where the word ends there too (`$pdf` is not in `$pdfs`), a mention or skill only where a word
 * could begin, and a command only at the text's start, as the composer offers one. */
export function tokenParts(text: string, tokens: readonly Token[]): (string | Token)[] {
  const written = new Map(tokens.map(token => [writtenForm(token), token]));
  if (!written.size) return text ? [text] : [];
  const forms = [...written.keys()].sort((a, b) => b.length - a.length).map(form => escaped(form) + (WORD_END.test(form) ? '(?![\\p{L}\\p{N}_-])' : ''));
  const pattern = new RegExp(forms.join('|'), 'gu');
  const parts: (string | Token)[] = [];
  let taken = 0;
  for (const match of text.matchAll(pattern)) {
    const at = match.index, token = written.get(match[0])!;
    const isStart = at === 0 || at === taken && parts.length > 0 && typeof parts.at(-1) !== 'string';
    const fits = token.type === 'placeholder' || isStart || (token.type !== 'command' && !INSIDE.test(text[at - 1]!));
    if (!fits || (token.type === 'command' && text.slice(0, at).trim() !== '')) continue;
    if (at > taken) parts.push(text.slice(taken, at));
    parts.push(token);
    taken = at + match[0].length;
  }
  if (taken < text.length) parts.push(text.slice(taken));
  return parts;
}

/** The query after an open `{` before the caret, or nothing when the caret is not in one. */
export const braceQuery = (text: string, caret: number): string | undefined => /\{([^\s{}]*)$/.exec(text.slice(0, caret))?.[1];
