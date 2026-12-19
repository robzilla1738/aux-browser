// A shell command as one exact text, for "Do not ask again for this command": the daemon keeps it and
// matches it, and the approval card shows it. Only what the shell itself ignores is normalized: runs of unquoted spaces
// and tabs become one space, a line continuation goes, an unquoted line break between commands becomes `;`, and the
// control operators (`&&`, `||`, `|`, `|&`, `;`, `&`) are spaced the same way. Every word keeps its own text, quotes and
// escapes included, so two commands normalize alike only when the shell would run them alike. A compound command stays
// whole: it is never cut to a prefix, a program or a pattern. Anything whose spacing the shell reads (a comment, a
// here-document, a command or process substitution, `${…}`, an open quote) is kept exactly as typed, trimmed.

const OPERATORS = new Set(['&&', '||', '|', '|&', ';', ';;', '&']);
const VERBATIM = /`|\$\(|\$\{|<\(|>\(|<</;

/** The command's words and operators, or undefined where the shell reads its spacing itself. */
export function shellTokens(command: string): string[] | undefined {
  if (VERBATIM.test(command)) return undefined;
  const tokens: string[] = [];
  let word = '', quote = '';
  const end = () => { if (word) tokens.push(word); word = ''; };
  const operator = (text: string) => { end(); tokens.push(text); };
  for (let at = 0; at < command.length; at++) {
    const character = command[at]!, next = command[at + 1];
    if (quote) {
      if (character === '\\' && quote === '"' && next === '\n') { at++; continue; }
      if (character === '\\' && quote === '"' && next !== undefined) { word += character + next; at++; continue; }
      if (character === quote) quote = '';
      word += character;
      continue;
    }
    if (character === '\\') {
      if (next === '\n') { at++; continue; }
      word += character + (next ?? '');
      at++;
      continue;
    }
    if (character === "'" || character === '"') { quote = character; word += character; continue; }
    if (character === '#' && !word) return undefined;
    if (character === ' ' || character === '\t') { end(); continue; }
    if (character === '\n') {
      // A line break ends a command, except after an operator (`a &&⏎ b`) or where there is none yet.
      end();
      const last = tokens.at(-1);
      if (last !== undefined && !OPERATORS.has(last)) tokens.push(';');
      continue;
    }
    // `>&`, `<&`, `&>` and `>|` are redirections, part of their word.
    if (character === '&' && next !== '&' && (next === '>' || /[<>]$/.test(word))) { word += character; continue; }
    if (character === '|' && /[>]$/.test(word)) { word += character; continue; }
    if (character === '&' || character === '|' || character === ';') {
      const pair = character + (next ?? '');
      if (pair === '&&' || pair === '||' || pair === '|&' || pair === ';;') { operator(pair); at++; }
      else operator(character);
      continue;
    }
    word += character;
  }
  if (quote) return undefined;
  end();
  while (tokens.at(-1) === ';') tokens.pop();
  return tokens;
}

/** The command as the one text "Do not ask again" keeps for it. */
export function exactCommand(command: string): string {
  const tokens = shellTokens(command);
  if (!tokens) return command.trim();
  return tokens.reduce((text, token) => !text ? token : token === ';' || token === ';;' ? text + token : `${text} ${token}`, '');
}
