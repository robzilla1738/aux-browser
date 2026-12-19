
export type TextMatcher = {kind: 'exact'; value: string} | {kind: 'substring'; value: string} | {kind: 'pattern'; source: string; flags: string};
export type Step =
  | {kind: 'ref'; ref: string; frame: number | null; element: number}
  | {kind: 'role'; role: string; name?: TextMatcher; level?: number; includeHidden?: boolean; states: Partial<Record<'checked' | 'disabled' | 'expanded' | 'pressed' | 'selected', boolean | 'mixed'>>}
  | {kind: 'text'; matcher: TextMatcher}
  | {kind: 'label'; matcher: TextMatcher}
  | {kind: 'css'; selector: string};
export type Selector = Step & {hasText?: TextMatcher; visibleOnly?: boolean; nth?: number | 'last'; nthFirst?: boolean};

export class SelectorError extends Error {
  override name = 'SelectorError';
}

const REF = /^(?:\[ref=)?(?:f(\d+))?e(\d+)\]?$/;
const unescapeQuoted = (inner: string, quoteChar: '"' | "'") => inner.replace(/\\(.)/g, (_, ch: string) => (ch === quoteChar || ch === '\\' ? ch : `\\${ch}`));

/** A matcher as `getByText` takes one: `"exact"` in quotes, `/pattern/flags`, or anything else as a substring. */
export function textMatcher(value: string): TextMatcher {
  const pattern = value.match(/^\/(.*)\/([dgimsuvy]*)$/s);
  if (pattern) return {kind: 'pattern', source: pattern[1]!, flags: pattern[2]!};
  const dq = value.match(/^"(.*)"$/s);
  if (dq) return {kind: 'exact', value: unescapeQuoted(dq[1]!, '"')};
  const sq = value.match(/^'(.*)'$/s);
  if (sq) return {kind: 'exact', value: unescapeQuoted(sq[1]!, "'")};
  return {kind: 'substring', value};
}

/** A matcher for Playwright pseudo-selectors (`:has-text("…")` / `:text("…")` are always substring unless regex; `:text-is("…")` is exact). */
function pseudoTextMatcher(value: string, exact: boolean): TextMatcher {
  const pattern = value.match(/^\/(.*)\/([dgimsuvy]*)$/s);
  if (pattern) return {kind: 'pattern', source: pattern[1]!, flags: pattern[2]!};
  const dq = value.match(/^"(.*)"$/s);
  const sq = !dq ? value.match(/^'(.*)'$/s) : null;
  const text = dq ? unescapeQuoted(dq[1]!, '"') : sq ? unescapeQuoted(sq[1]!, "'") : value;
  return {kind: exact ? 'exact' : 'substring', value: text};
}

export function matches(matcher: TextMatcher, value: string): boolean {
  const flat = value.replace(/\s+/g, ' ').trim();
  if (matcher.kind === 'exact') return flat === matcher.value;
  if (matcher.kind === 'pattern') return new RegExp(matcher.source, matcher.flags).test(flat);
  return flat.toLowerCase().includes(matcher.value.replace(/\s+/g, ' ').trim().toLowerCase());
}

function roleStep(rest: string): Step {
  const [, role, filters = ''] = rest.match(/^([a-z0-9-]+)((?:\[[^\]]*\])*)$/i) ?? [];
  if (!role) throw new SelectorError(`Not a role selector: role:${rest}`);
  const step: Extract<Step, {kind: 'role'}> = {kind: 'role', role: role.toLowerCase(), states: {}};
  if (/^h[1-6]$/.test(step.role)) Object.assign(step, {role: 'heading', level: Number(step.role[1])});
  let regex: string | undefined, regexFlags = '';
  for (const [, key, operator, raw] of filters.matchAll(/\[([a-z-]+)(\*?=)([^\]]*)\]/gi)) {
    const trimmed = raw!.trim();
    const dq = trimmed.match(/^"(.*)"(i)?$/s);
    const sq = !dq ? trimmed.match(/^'(.*)'(i)?$/s) : null;
    const regexLit = !dq && !sq ? trimmed.match(/^\/(.*)\/([dgimsuvy]*)$/s) : null;
    const value = dq ? unescapeQuoted(dq[1]!, '"') : sq ? unescapeQuoted(sq[1]!, "'") : decodeURIComponent(trimmed);
    if (key === 'name') {
      if (regexLit) step.name = {kind: 'pattern', source: regexLit[1]!, flags: regexLit[2]!};
      else if ((dq && dq[2] === 'i') || (sq && sq[2] === 'i')) step.name = {kind: 'substring', value};
      else step.name = operator === '*=' ? {kind: 'substring', value} : {kind: 'exact', value};
    } else if (key === 'name-regex') regex = value;
    else if (key === 'name-regex-flags') regexFlags = value;
    else if (key === 'level') step.level = Number(value);
    else if (key === 'include-hidden') step.includeHidden = value === 'true';
    else if (['checked', 'disabled', 'expanded', 'pressed', 'selected'].includes(key!)) step.states[key as 'checked'] = value === 'mixed' ? 'mixed' : value === 'true';
    else throw new SelectorError(`Unknown role filter [${key}]`);
  }
  if (regex !== undefined) step.name = {kind: 'pattern', source: regex, flags: regexFlags};
  return step;
}

/** Finds the matching opening `(` for a closing `)` at `end`, respecting outer quoted arguments and escapes
 * without tripping on unquoted apostrophes (e.g. `:has-text(What's New)`). */
function findOpenParen(text: string, end: number): number {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  let seenToken = false;
  for (let i = end; i >= 0; i--) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) {
        let backslashes = 0;
        for (let b = i - 1; b >= 0 && text[b] === '\\'; b--) backslashes++;
        if (backslashes % 2 === 0) quote = null;
      }
      continue;
    }
    if (i === end) { depth = 1; continue; }
    if (!seenToken && /\s/.test(ch)) continue;
    if (!seenToken && (ch === '"' || ch === "'")) {
      quote = ch;
      seenToken = true;
      continue;
    }
    seenToken = true;
    if (ch === ')') depth++;
    else if (ch === '(') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const TRAILING_PSEUDO = /:(nth|has-text|text-is|text)$/;

/** Splits a single selector string on Playwright `>>` combinators and descendant spaces after custom pseudos. */
function expandSelectorText(input: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: '"' | "'" | null = null;
  let parenDepth = 0, bracketDepth = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if ((ch === '"' || ch === "'") && (i === 0 || /[\s(=,[:]/.test(input[i - 1]!))) { quote = ch; continue; }
    if (ch === '(') { parenDepth++; continue; }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth--;
      // Descendant combinator immediately after `:has-text(...)`, `:text(...)`, `:text-is(...)`, or `:nth(...)`
      // e.g. `tr:has-text("Build 58") button` → `['tr:has-text("Build 58")', 'button']`.
      if (parenDepth === 0 && bracketDepth === 0 && i + 1 < input.length && /\s/.test(input[i + 1]!)) {
        const open = findOpenParen(input, i);
        if (open > 0 && TRAILING_PSEUDO.test(input.slice(start, open))) {
          let next = i + 1;
          while (next < input.length && /\s/.test(input[next]!)) next++;
          if (next < input.length && !/^[>+~,]/.test(input[next]!) && input.slice(next, next + 2) !== '>>') {
            parts.push(input.slice(start, i + 1).trim());
            start = next;
            i = next - 1;
          }
        }
      }
      continue;
    }
    if (parenDepth === 0 && bracketDepth === 0 && /\s/.test(ch) && input.slice(start, i).endsWith(':visible')) {
      let next = i + 1;
      while (next < input.length && /\s/.test(input[next]!)) next++;
      if (next < input.length && !/^[>+~,]/.test(input[next]!) && input.slice(next, next + 2) !== '>>') {
        parts.push(input.slice(start, i).trim());
        start = next;
        i = next - 1;
      }
      continue;
    }
    if (ch === '[') { bracketDepth++; continue; }
    if (ch === ']') { if (bracketDepth > 0) bracketDepth--; continue; }
    if (parenDepth === 0 && bracketDepth === 0 && ch === '>' && input[i + 1] === '>') {
      parts.push(input.slice(start, i).trim());
      start = i + 2;
      i++;
    }
  }
  parts.push(input.slice(start).trim());
  return parts;
}

/** One selector, as `page.locator(selector)` takes it. */
export function parseSelector(selector: string): Selector {
  let rest = selector.trim();
  if (!rest) throw new SelectorError('The selector is empty. Take a fresh snapshot and use a ref from it.');
  let nth: Selector['nth'], hasText: TextMatcher | undefined, visibleOnly: boolean | undefined, nthFirst: boolean | undefined;
  for (;;) {
    if (rest.endsWith(':visible')) {
      visibleOnly = true;
      rest = rest.slice(0, -':visible'.length);
      continue;
    }
    if (rest.endsWith(')')) {
      const open = findOpenParen(rest, rest.length - 1);
      if (open > 0) {
        const prefix = rest.slice(0, open);
        const match = TRAILING_PSEUDO.exec(prefix);
        if (match) {
          const kind = match[1]!;
          const inner = rest.slice(open + 1, -1).trim();
          if (kind === 'nth') {
            const nthArg = /^(\d+|-1|last)$/.exec(inner);
            if (nthArg) {
              nth = nthArg[1] === 'last' || nthArg[1] === '-1' ? 'last' : Number(nthArg[1]);
              if (hasText !== undefined) nthFirst = true;
              rest = prefix.slice(0, -match[0].length);
              continue;
            }
          } else {
            hasText = pseudoTextMatcher(inner, kind === 'text-is');
            rest = prefix.slice(0, -match[0].length);
            continue;
          }
        }
      }
    }
    break;
  }
  rest = rest.trim();
  if (rest.startsWith('css=')) rest = rest.slice(4).trim();
  const ref = rest.match(REF);
  let step: Step;
  if (ref) step = {kind: 'ref', ref: `${ref[1] ? `f${ref[1]}` : ''}e${ref[2]}`, frame: ref[1] ? Number(ref[1]) : null, element: Number(ref[2])};
  else if (rest.startsWith('role:') || rest.startsWith('role=')) step = roleStep(rest.slice(5));
  else if (rest.startsWith('text:') || rest.startsWith('text=')) step = {kind: 'text', matcher: textMatcher(rest.slice(5))};
  else if (rest.startsWith('label:') || rest.startsWith('label=')) step = {kind: 'label', matcher: textMatcher(rest.slice(6))};
  else if (!rest && (hasText || visibleOnly || nth !== undefined)) step = {kind: 'css', selector: '*'};
  else step = {kind: 'css', selector: rest};
  return {
    ...step,
    ...(hasText ? {hasText} : {}),
    ...(visibleOnly ? {visibleOnly} : {}),
    ...(nth === undefined ? {} : {nth}),
    ...(nthFirst ? {nthFirst} : {}),
  };
}

/** A chained locator's steps, each searched inside the matches of the one before. A ref names its frame, so it may only
 * be the first step, and only on the page's own locator. */
export function parseChain(selectors: readonly string[], {inFrame = false}: {inFrame?: boolean} = {}): Selector[] {
  const expanded = selectors.flatMap(raw => {
    const trimmed = raw.trim();
    if (!trimmed) return [raw];
    return expandSelectorText(trimmed);
  });
  const steps: Selector[] = [];
  for (const part of expanded) {
    const nthStep = /^nth=(\d+|-1|last)$/.exec(part);
    if (nthStep && steps.length > 0) {
      const prev = steps.at(-1)!;
      prev.nth = nthStep[1] === 'last' || nthStep[1] === '-1' ? 'last' : Number(nthStep[1]);
      continue;
    }
    if (part === 'visible=true' && steps.length > 0) {
      steps.at(-1)!.visibleOnly = true;
      continue;
    }
    steps.push(parseSelector(part));
  }
  steps.forEach((step, index) => {
    if (step.kind === 'ref' && inFrame) throw new SelectorError('Pass the snapshot ref to page.locator(ref). Aux will look it up in the frame that supplied it.');
    if (step.kind === 'ref' && index > 0) throw new SelectorError(`A ref (${step.ref}) already names its frame: give it to page.locator, not to a frame or another locator.`);
  });
  return steps;
}
