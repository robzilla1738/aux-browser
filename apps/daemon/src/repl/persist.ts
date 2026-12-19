
type Token = {kind: 'word' | 'punct' | 'skip'; text: string; start: number; end: number};

const REGEX_BEFORE = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^', '=>', 'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'await', 'yield']);
const CONTINUES = /[,(=[+\-*/%&|^!?:{<>.~]$/;
/** Words that begin a statement that is not an expression, so a step that ends with one has no value. */
const STATEMENT_WORDS = new Set(['var', 'const', 'function', 'class', 'if', 'else', 'for', 'while', 'do', 'try', 'catch', 'finally', 'switch', 'return', 'throw', 'break', 'continue', 'debugger', 'with', 'import', 'export']);
/** Words whose statement takes a body after its parenthesized head (`for (…) body`), and words a body follows at once. */
const HEADS = new Set(['for', 'while', 'if', 'with']), BODY_AFTER = new Set(['else', 'do']);
/** Words that join two expressions, so they never begin a statement. */
const OPERATOR_WORDS = new Set(['in', 'instanceof', 'of']);
const comment = (token: Token) => token.kind === 'skip' && /^\/[/*]/.test(token.text);

/** The source as tokens: words (identifiers, keywords, numbers), punctuation, and skipped spans (strings, templates,
 * comments, regular expressions), each with its position. */
function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  const significant = () => {
    for (let index = tokens.length - 1; index >= 0; index--) if (tokens[index]!.kind !== 'skip' || !/^\/[/*]/.test(tokens[index]!.text)) return tokens[index];
    return undefined;
  };
  /** The end of a template literal starting at `from` (after its backtick), its `${…}` parts followed to their brace. */
  const templateEnd = (from: number): number => {
    let index = from;
    while (index < source.length) {
      const character = source[index]!;
      if (character === '\\') index += 2;
      else if (character === '`') return index + 1;
      else if (character === '$' && source[index + 1] === '{') {
        let depth = 1;
        index += 2;
        while (index < source.length && depth > 0) {
          const inner = source[index]!;
          if (inner === '{') depth++;
          else if (inner === '}') depth--;
          else if (inner === '`') { index = templateEnd(index + 1); continue; }
          else if (inner === '"' || inner === '\'') { index = quoteEnd(index); continue; }
          index++;
        }
      } else index++;
    }
    return source.length;
  };
  const quoteEnd = (from: number): number => {
    const quote = source[from]!;
    let index = from + 1;
    while (index < source.length && source[index] !== quote && source[index] !== '\n') index += source[index] === '\\' ? 2 : 1;
    return Math.min(index + 1, source.length);
  };
  while (at < source.length) {
    const character = source[at]!, start = at;
    if (/\s/.test(character)) { at++; continue; }
    if (character === '/' && source[at + 1] === '/') {
      at = source.indexOf('\n', at);
      if (at < 0) at = source.length;
      tokens.push({kind: 'skip', text: source.slice(start, at), start, end: at});
    } else if (character === '/' && source[at + 1] === '*') {
      const close = source.indexOf('*/', at + 2);
      at = close < 0 ? source.length : close + 2;
      tokens.push({kind: 'skip', text: source.slice(start, at), start, end: at});
    } else if (character === '"' || character === '\'') {
      at = quoteEnd(at);
      tokens.push({kind: 'skip', text: source.slice(start, at), start, end: at});
    } else if (character === '`') {
      at = templateEnd(at + 1);
      tokens.push({kind: 'skip', text: source.slice(start, at), start, end: at});
    } else if (character === '/' && (() => { const previous = significant(); return !previous || REGEX_BEFORE.has(previous.text); })()) {
      // A regular expression: to its closing slash outside a class, then its flags.
      let index = at + 1, inClass = false;
      while (index < source.length && source[index] !== '\n') {
        const inner = source[index]!;
        if (inner === '\\') { index += 2; continue; }
        if (inner === '[') inClass = true;
        else if (inner === ']') inClass = false;
        else if (inner === '/' && !inClass) break;
        index++;
      }
      index++;
      while (index < source.length && /[a-z]/i.test(source[index]!)) index++;
      at = index;
      tokens.push({kind: 'skip', text: source.slice(start, at), start, end: at});
    } else if (/[\w$]/.test(character)) {
      while (at < source.length && /[\w$]/.test(source[at]!)) at++;
      tokens.push({kind: 'word', text: source.slice(start, at), start, end: at});
    } else {
      at += source.startsWith('=>', at) ? 2 : 1;
      tokens.push({kind: 'punct', text: source.slice(start, at), start, end: at});
    }
  }
  return tokens;
}

/** The step's source as the body of a sloppy async function whose top-level declarations become globals. */
export function persistentBody(source: string, {completion = false}: {completion?: boolean} = {}): string {
  const tokens = tokenize(source), edits: {at: number; remove?: number; insert: string}[] = [], hoisted: string[] = [];
  // Page.url() returns a primitive, unlike title() and readPage(). When a
  // step explicitly chains a promise handler on a browser handle's URL,
  // lift that single read into an async call. Never replay a side effect,
  // box ordinary URL strings or add handlers to String.prototype.
  if (source.includes('url')) {
    const code = tokens.filter(token => !comment(token));
    for (let i = 2; i < code.length; i++) {
      if (code[i]!.text !== 'url' || code[i - 1]?.text !== '.' ||
          code[i + 1]?.text !== '(' || code[i + 2]?.text !== ')' || code[i + 3]?.text !== '.' ||
          !['catch', 'then', 'finally'].includes(code[i + 4]?.text ?? '') || code[i + 5]?.text !== '(') continue;
      const last = code[i - 2]?.text === '?' ? i - 3 : i - 2;
      if (code[last]?.kind !== 'word') continue;
      let first = last;
      while (code[first - 1]?.text === '.' && code[first - 2]?.kind === 'word') first -= 2;
      if (code[first]!.text === 'super' || ['.', '#', 'new'].includes(code[first - 1]?.text ?? '')) continue;
      // Start with a name so the call cannot continue a semicolon-free
      // previous line. A callback serialized for page.evaluate runs outside
      // the sandbox and keeps its original receiver there.
      edits.push({at: code[first]!.start, insert: 'globalThis.Reflect.apply(typeof __auxURLReceiver === "function" ? __auxURLReceiver : x => x, null, ['},
        {at: code[last]!.end, insert: '])'});
    }
  }
  let depth = 0;
  const significantBefore = (index: number) => {
    for (let at = index - 1; at >= 0; at--) if (tokens[at]!.kind !== 'skip' || !/^\/[/*]/.test(tokens[at]!.text)) return tokens[at];
    return undefined;
  };
  /** Whether token `index` begins a statement: the first, or after `;`, a block's `}`, or a line that does not continue. */
  const startsStatement = (index: number) => {
    const previous = significantBefore(index);
    if (!previous) return true;
    if (previous.text === ';' || previous.text === '}') return true;
    return source.slice(previous.end, tokens[index]!.start).includes('\n') && !CONTINUES.test(previous.text);
  };
  /** The index just past the statement that starts at token `from`: its `;` at the same depth, or a line end that ends it. */
  const statementEnd = (from: number) => {
    let level = 0;
    for (let index = from; index < tokens.length; index++) {
      const token = tokens[index]!;
      if ('([{'.includes(token.text) && token.kind === 'punct') level++;
      else if (')]}'.includes(token.text) && token.kind === 'punct') {
        if (level === 0) return {index, at: token.start};
        level--;
      } else if (token.text === ';' && level === 0) return {index, at: token.start};
      const next = tokens[index + 1];
      if (level === 0 && next && source.slice(token.end, next.start).includes('\n') && !CONTINUES.test(token.text) && !/^[.?[(+\-*/%&|^=<>,]/.test(next.text)) return {index: index + 1, at: token.end};
    }
    return {index: tokens.length, at: source.length};
  };
  /** The top-level commas of the declarator list from token `from` to `end`, and whether each declarator has an `=`. */
  const declarators = (from: number, end: number) => {
    const parts: {start: number; end: number; init: boolean}[] = [];
    let level = 0, start = from, init = false;
    for (let index = from; index < end; index++) {
      const token = tokens[index]!;
      if (token.kind === 'punct' && '([{'.includes(token.text)) level++;
      else if (token.kind === 'punct' && ')]}'.includes(token.text)) level--;
      else if (level === 0 && token.text === '=') init = true;
      else if (level === 0 && token.text === ',') { parts.push({start, end: index, init}); start = index + 1; init = false; }
    }
    parts.push({start, end, init});
    return parts;
  };

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token.kind === 'punct') {
      if ('([{'.includes(token.text)) depth++;
      else if (')]}'.includes(token.text)) depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0 || token.kind !== 'word' || !startsStatement(index)) continue;
    const next = tokens[index + 1];
    if ((token.text === 'const' || token.text === 'let' || token.text === 'var') && next && (next.kind === 'word' || next.text === '{' || next.text === '[')) {
      // `let` alone may be a name (`let = 1`): only a declaration when a name or a pattern follows.
      if (next.kind === 'word' && /^(in|of|instanceof)$/.test(next.text)) continue;
      const end = statementEnd(index + 1);
      if (next.text === '{' || next.text === '[') {
        edits.push({at: token.start, remove: token.end - token.start + (source[token.end] === ' ' ? 1 : 0), insert: ';('}, {at: end.at, insert: ')'});
      } else {
        edits.push({at: token.start, remove: token.end - token.start + (source[token.end] === ' ' ? 1 : 0), insert: ''});
        for (const part of declarators(index + 1, end.index)) if (!part.init && part.end > part.start) edits.push({at: tokens[part.end - 1]!.end, insert: ' = undefined'});
      }
    } else if (token.text === 'function' || (token.text === 'async' && next?.text === 'function')) {
      const at = token.text === 'async' ? index + 2 : index + 1, name = tokens[at]?.text === '*' ? tokens[at + 1] : tokens[at];
      if (name?.kind === 'word') hoisted.push(name.text);
    } else if (token.text === 'class' && next?.kind === 'word') {
      edits.push({at: token.start, insert: `${next.text} = `});
    }
  }
  if (completion) {
    // The last top-level statement: a token at depth 0 that starts one. A line that begins with what can continue the line
    // before (`.x`, `(`, `[`, `+`, a template) continues it, as JavaScript reads it. After a `}`, which may close a block or
    // an object, only a name, a keyword or a string surely starts the next. A start missed this way leaves the statement
    // before it as the last one, which then holds the rest, as JavaScript would have read it. A body without braces after
    // `for (…)`, `while (…)`, `if (…)`, `with (…)`, `else` or `do` is part of its statement, even on a line of its own: a
    // `return` there would end a loop after one pass.
    let level = 0, last = -1;
    /** The tokens a body follows; the open parentheses, by index; the levels of `do`s still waiting for their `while`; and the
     * `while`s that end a `do` (no body follows them). */
    const heads = new Set<Token>(), opens: number[] = [], doing: number[] = [], tails = new Set<Token>();
    const wordBefore = (index: number) => {
      for (let at = index - 1; at >= 0; at--) if (!comment(tokens[at]!)) return tokens[at]!.kind === 'word' && tokens[at - 1]?.text !== '.' ? tokens[at] : undefined;
      return undefined;
    };
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index]!;
      if (comment(token)) continue;
      const previous = significantBefore(index), word = token.kind === 'word' && !OPERATOR_WORDS.has(token.text);
      const separated = !previous || (!heads.has(previous) && (previous.text === ';' || (previous.text === '}' && (word || (token.kind === 'skip' && /^['"]/.test(token.text))))
        || (source.slice(previous.end, token.start).includes('\n') && !CONTINUES.test(previous.text) && !/^[.?[(+\-*/%&|^=<>,`]/.test(token.text) && !OPERATOR_WORDS.has(token.text))));
      if (level === 0 && separated) last = index;
      if (token.kind === 'word' && previous?.text !== '.') {
        if (BODY_AFTER.has(token.text)) heads.add(token);
        if (token.text === 'do') doing.push(level);
        // A `do`'s own `while (…)` ends its statement; it has no body.
        if (token.text === 'while' && doing.at(-1) === level) {
          doing.pop();
          tails.add(token);
        }
      }
      if (token.kind === 'punct' && '([{'.includes(token.text)) {
        if (token.text === '(') opens.push(index);
        level++;
      } else if (token.kind === 'punct' && ')]}'.includes(token.text)) {
        level = Math.max(0, level - 1);
        if (token.text === ')') {
          const open = opens.pop(), before = open === undefined ? undefined : wordBefore(open);
          const head = before?.text === 'await' ? wordBefore(tokens.indexOf(before)) : before;
          if (head && HEADS.has(head.text) && !tails.has(head)) heads.add(token);
        }
      }
    }
    const first = tokens[last], next = tokens.slice(last + 1).find(token => !comment(token));
    const statement = !first || first.text === '{' || first.text === ';' || (first.kind === 'word' && (STATEMENT_WORDS.has(first.text) || next?.text === ':'
      || (first.text === 'async' && next?.text === 'function') || (first.text === 'let' && (next?.kind === 'word' || next?.text === '[' || next?.text === '{'))));
    if (!statement) {
      const end = tokens.findLast(token => !comment(token))!;
      edits.push({at: first.start, insert: 'return ('}, {at: end.text === ';' ? end.start : end.end, insert: '\n)'});
    }
  }
  let body = source;
  for (const edit of edits.sort((a, b) => b.at - a.at)) body = body.slice(0, edit.at) + edit.insert + body.slice(edit.at + (edit.remove ?? 0));
  return `${hoisted.map(name => `globalThis[${JSON.stringify(name)}] = ${name};`).join(' ')}\n${body}`;
}

/** Whether the source holds an `import` statement (`import x from`, `import {a}`, `import * as`, `import "x"`), read as
 * tokens so a string, template, comment or regular expression that says `import` doesn't count, and neither do `import(`,
 * `import.meta` or a property named `import`. */
export function importsStatically(source: string): boolean {
  const tokens = tokenize(source).filter(token => token.kind !== 'skip' || !/^\/[/*]/.test(token.text));
  return tokens.some((token, index) => {
    if (token.kind !== 'word' || token.text !== 'import' || tokens[index - 1]?.text === '.') return false;
    const next = tokens[index + 1];
    return !!next && (next.kind === 'word' || next.text === '{' || next.text === '*' || (next.kind === 'skip' && /^['"]/.test(next.text)));
  });
}
