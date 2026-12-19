// The chat's Canvas (side panel): artifacts the agent or the person writes, each a versioned document drawn offline in
// the visual frame page (aux-visual-frame.html, default-src 'none'). HTML and SVG are drawn as written; Markdown is
// converted with raw HTML escaped; React (TSX/JSX) is compiled here and run by a small runtime inside the frame, with
// Tailwind classes turned into real rules. Nothing is fetched: what a document names by address does not load.
import {prepared, THEME_STYLE_ID, type Scheme} from '../visual/visual.ts';

export type CanvasKind = 'html' | 'svg' | 'markdown' | 'react';
export type CanvasAuthor = 'agent' | 'user';
export type CanvasSummary = {id: string; title: string; kind: CanvasKind; language?: string; currentVersion: number; versionCount: number; sizeBytes: number; createdAt: string | number; updatedAt: string | number};
export type CanvasView = {id: string; sessionId: string; title: string; kind: CanvasKind; language?: string; currentVersion: number; version: number; versionCount: number; content: string; summary?: string; author: CanvasAuthor; createdAt: string | number; updatedAt: string | number};
export type CanvasVersion = {version: number; summary?: string; author: CanvasAuthor; createdAt: string | number; sizeBytes: number};
export type CanvasVersions = {artifactId: string; title: string; kind: CanvasKind; currentVersion: number; versions: CanvasVersion[]};
export type CanvasDiff = {artifactId: string; fromVersion: number; toVersion: number; diff: string; linesAdded: number; linesDeleted: number};
export type CanvasUpdated = {accountId: number; sessionId: string; artifactId: string; title: string; kind: CanvasKind; version: number; action: 'created' | 'updated' | 'reverted'; updatedAt: string | number};

export const CANVAS_EVENT = 'session:canvas-updated';
export const CANVAS_ERROR = 'aux-canvas-error';
export const CANVAS_KINDS: readonly CanvasKind[] = ['html', 'svg', 'markdown', 'react'];

/** The bus's canvas event for this chat, checked field by field; any other event is nothing. */
export function canvasUpdated(data: Record<string, unknown>, accountId: number, sessionId: string): CanvasUpdated | undefined {
  if (data.accountId !== accountId || data.sessionId !== sessionId || typeof data.artifactId !== 'string' || typeof data.version !== 'number') return undefined;
  if (data.action !== 'created' && data.action !== 'updated' && data.action !== 'reverted') return undefined;
  return {accountId, sessionId, artifactId: data.artifactId, version: data.version, action: data.action, title: typeof data.title === 'string' ? data.title : '',
    kind: CANVAS_KINDS.includes(data.kind as CanvasKind) ? data.kind as CanvasKind : 'html', updatedAt: typeof data.updatedAt === 'string' || typeof data.updatedAt === 'number' ? data.updatedAt : Date.now()};
}

/** The list a daemon answers, or none: an older daemon has no canvas.list. */
export const canvasList = (reply: unknown): CanvasSummary[] => {
  const artifacts = (reply as {artifacts?: unknown} | null | undefined)?.artifacts;
  return Array.isArray(artifacts) ? artifacts as CanvasSummary[] : [];
};

/** A preview's error report: the frame's own message, or nothing for any other message. */
export function canvasError(data: unknown): string | undefined {
  const message = data as {type?: unknown; message?: unknown} | null;
  return message?.type === CANVAS_ERROR && typeof message.message === 'string' ? message.message.slice(0, 2_000) : undefined;
}

/** The language a kind's source is written in, for the code pane and a copied block. */
export const sourceLanguage = (kind: CanvasKind, language?: string): string => language || {html: 'html', svg: 'svg', markdown: 'markdown', react: 'tsx'}[kind];

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, character => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[character]!);
const scriptJson = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

// ---- The error reporter, which runs first inside every document

export function canvasReporter() {
  const post = (message: unknown) => parent.postMessage({type: 'aux-canvas-error', message: String(message || 'Error').slice(0, 2000)}, '*');
  addEventListener('error', event => post(event.error instanceof Error ? `${event.error.name}: ${event.error.message}` : event.message));
  addEventListener('unhandledrejection', event => {
    const reason = event.reason as unknown;
    post(reason instanceof Error ? `${reason.name}: ${reason.message}` : reason);
  });
  (window as unknown as {__auxCanvasError: typeof post}).__auxCanvasError = post;
}
const REPORTER = `<script>(${canvasReporter.toString()})()</script>`;

/** The document as prepared for the visual frame, the error reporter running before anything the document runs. */
function withReporter(html: string, variables: Record<string, string>, scheme: Scheme): string {
  const ready = prepared(html, variables, scheme);
  const at = ready.indexOf(`<style id="${THEME_STYLE_ID}">`);
  return ready.slice(0, at) + REPORTER + ready.slice(at);
}

// ---- Markdown, raw HTML escaped

const PROSE = `
body { padding: 20px 24px 32px; max-width: 760px; margin: 0 auto; overflow-wrap: anywhere; }
h1, h2, h3, h4, h5, h6 { line-height: 1.25; margin: 1.4em 0 0.5em; font-weight: 600; }
h1 { font-size: 1.75em; } h2 { font-size: 1.4em; } h3 { font-size: 1.2em; } h4, h5, h6 { font-size: 1em; }
body > :first-child { margin-top: 0; }
p, ul, ol, blockquote, pre, table { margin: 0 0 1em; }
ul, ol { padding-inline-start: 1.5em; } li + li { margin-top: 0.25em; } li > ul, li > ol { margin: 0.25em 0 0; }
li.task { list-style: none; margin-inline-start: -1.4em; } li.task input { margin-inline-end: 0.5em; }
code { font-size: 0.9em; padding: 0.1em 0.35em; border-radius: 4px; background: var(--muted); }
pre { padding: 12px 14px; border-radius: 8px; background: var(--muted); overflow: auto; line-height: 1.45; }
pre code { padding: 0; background: none; font-size: 0.875em; }
blockquote { padding: 0 1em; border-inline-start: 3px solid var(--border); color: var(--muted-foreground); }
hr { border: 0; border-top: 1px solid var(--border); margin: 1.5em 0; }
table { border-collapse: collapse; display: block; overflow: auto; }
th, td { padding: 6px 12px; border: 1px solid var(--border); text-align: start; }
th { font-weight: 600; background: var(--muted); }
img { max-width: 100%; }
`;

const ENTITY_SAFE = /^(https?:|mailto:|tel:|#|\/|\.{1,2}\/|data:image\/)/i;
const safeUrl = (url: string) => ENTITY_SAFE.test(url) || !/^[a-z][a-z0-9+.-]*:/i.test(url) ? url : '#';

function inline(source: string): string {
  const held: string[] = [];
  const hold = (html: string) => `\u0000${held.push(html) - 1}\u0000`;
  let text = source.replace(/(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, (_, _ticks: string, code: string) => hold(`<code>${escapeHtml(code.replace(/^ (.*) $/, '$1'))}</code>`));
  text = escapeHtml(text)
    .replace(/!\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+&quot;(.*?)&quot;)?\s*\)/g, (_, alt: string, url: string, title?: string) => hold(`<img src="${safeUrl(url)}" alt="${alt}"${title ? ` title="${title}"` : ''}>`))
    .replace(/\[([^\]]+)\]\(\s*([^)\s]+)(?:\s+&quot;(.*?)&quot;)?\s*\)/g, (_, label: string, url: string, title?: string) => `<a href="${safeUrl(url)}"${title ? ` title="${title}"` : ''}>${label}</a>`)
    .replace(/&lt;(https?:\/\/[^\s&]+)&gt;/g, (_, url: string) => `<a href="${url}">${url}</a>`)
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '<strong>$2</strong>')
    .replace(/(^|[^\w*])\*(?=\S)([\s\S]*?\S)\*(?!\*)/g, '$1<em>$2</em>')
    .replace(/(^|[^\w])_(?=\S)([\s\S]*?\S)_(?!\w)/g, '$1<em>$2</em>')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>')
    .replace(/( {2,}|\\)\n/g, '<br>\n');
  return text.replace(/\u0000(\d+)\u0000/g, (_, index: string) => held[Number(index)]!);
}

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/;
const HEADING = /^ {0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}>/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, '|'));
const startsBlock = (line: string, next: string | undefined) => FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || ITEM.test(line) || (line.includes('|') && next !== undefined && TABLE_RULE.test(next));
const indentOf = (line: string) => line.match(/^\s*/)![0].replace(/\t/g, '    ').length;

function list(lines: string[], at: number): {html: string; next: number} {
  const first = ITEM.exec(lines[at]!)!;
  const base = indentOf(first[1]!);
  const isOrdered = /\d/.test(first[2]!);
  const items: string[] = [];
  let index = at;
  while (index < lines.length) {
    const marker = ITEM.exec(lines[index]!);
    if (!marker || indentOf(marker[1]!) !== base || /\d/.test(marker[2]!) !== isOrdered) break;
    const body = [marker[3]!];
    index++;
    while (index < lines.length) {
      const line = lines[index]!;
      if (!line.trim()) {
        if (index + 1 < lines.length && indentOf(lines[index + 1]!) > base && lines[index + 1]!.trim()) { body.push(''); index++; continue; }
        break;
      }
      if (indentOf(line) <= base && (ITEM.test(line) || startsBlock(line, lines[index + 1]))) break;
      body.push(line.replace(new RegExp(`^\\s{0,${base + 2 + (isOrdered ? 1 : 0)}}`), ''));
      index++;
    }
    const task = /^\[([ xX])\]\s+/.exec(body[0]!);
    if (task) body[0] = body[0]!.slice(task[0].length);
    let html = blocks(body);
    if (!body.includes('')) html = html.replace(/^<p>([\s\S]*?)<\/p>/, '$1');
    items.push(task ? `<li class="task"><input type="checkbox" disabled${task[1] === ' ' ? '' : ' checked'}>${html}</li>` : `<li>${html}</li>`);
  }
  const start = isOrdered ? Number.parseInt(first[2]!, 10) : 1;
  return {html: isOrdered ? `<ol${start !== 1 ? ` start="${start}"` : ''}>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`, next: index};
}

function blocks(lines: string[]): string {
  const out: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (!line.trim()) { index++; continue; }
    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      index++;
      while (index < lines.length && !lines[index]!.trim().startsWith(fence[1]!)) body.push(lines[index++]!);
      index++;
      out.push(`<pre><code${fence[2] ? ` class="language-${escapeHtml(fence[2])}"` : ''}>${escapeHtml(body.join('\n'))}</code></pre>`);
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) { out.push(`<h${heading[1]!.length}>${inline(heading[2] ?? '')}</h${heading[1]!.length}>`); index++; continue; }
    if (RULE.test(line)) { out.push('<hr>'); index++; continue; }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (index < lines.length && QUOTE.test(lines[index]!)) body.push(lines[index++]!.replace(/^ {0,3}> ?/, ''));
      out.push(`<blockquote>${blocks(body)}</blockquote>`);
      continue;
    }
    if (line.includes('|') && index + 1 < lines.length && TABLE_RULE.test(lines[index + 1]!)) {
      const head = cells(line);
      const aligns = cells(lines[index + 1]!).map(cell => cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'right' : cell.startsWith(':') ? 'left' : '');
      const cell = (tag: string, text: string, column: number) => `<${tag}${aligns[column] ? ` style="text-align:${aligns[column]}"` : ''}>${inline(text)}</${tag}>`;
      index += 2;
      const rows: string[] = [];
      while (index < lines.length && lines[index]!.includes('|') && lines[index]!.trim()) rows.push(`<tr>${cells(lines[index++]!).map((text, column) => cell('td', text, column)).join('')}</tr>`);
      out.push(`<table><thead><tr>${head.map((text, column) => cell('th', text, column)).join('')}</tr></thead>${rows.length ? `<tbody>${rows.join('')}</tbody>` : ''}</table>`);
      continue;
    }
    if (ITEM.test(line)) {
      const made = list(lines, index);
      out.push(made.html);
      index = made.next;
      continue;
    }
    const paragraph = [line.trim()];
    index++;
    while (index < lines.length && lines[index]!.trim() && !startsBlock(lines[index]!, lines[index + 1])) paragraph.push(lines[index++]!.trim());
    out.push(`<p>${inline(paragraph.join('\n'))}</p>`);
  }
  return out.join('\n');
}

/** Markdown as HTML: headings, paragraphs, emphasis, code, links, lists, quotes, tables, fences and rules; raw HTML is text. */
export const markdownHtml = (source: string): string => blocks(source.replace(/\r\n?/g, '\n').split('\n'));

// ---- TSX and JSX to JavaScript

export class CanvasCompileError extends Error {
  line: number;
  constructor(message: string, line: number) {
    super(`${message} (line ${line})`);
    this.name = 'SyntaxError';
    this.line = line;
  }
}

const isIdStart = (character: string | undefined) => !!character && /[A-Za-z_$\u00a0-\uffff]/.test(character);
const isIdPart = (character: string | undefined) => !!character && /[\w$\u00a0-\uffff]/.test(character);
const EXPRESSION_WORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await', 'default']);
const ENTITIES: Record<string, string> = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', copy: '©', reg: '®', trade: '™', mdash: '—', ndash: '–', hellip: '…', rarr: '→', larr: '←', uarr: '↑', darr: '↓', times: '×', middot: '·', bull: '•', deg: '°', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”'};
const decodeEntities = (text: string) => text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (whole, name: string) =>
  name[0] === '#' ? String.fromCodePoint(name[1]!.toLowerCase() === 'x' ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1))) : ENTITIES[name] ?? whole);

/** JSX text as React reads it: lines trimmed where they meet, blank lines dropped, the rest joined by a space. */
function jsxText(raw: string): string {
  const lines = raw.split(/\r\n|\n|\r/);
  if (lines.length === 1) return decodeEntities(raw);
  const kept = lines.map((line, index) => {
    let text = line.replace(/\t/g, ' ');
    if (index > 0) text = text.replace(/^ +/, '');
    if (index < lines.length - 1) text = text.replace(/ +$/, '');
    return text;
  }).filter(Boolean);
  return decodeEntities(kept.join(' '));
}

const REACT_MODULES = new Set(['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', 'react-dom/server']);

/**
 * A component module as the body of a function that returns its component. TypeScript is stripped (interfaces, type
 * aliases, annotations, `as`/`satisfies`, generics, `!`), JSX becomes `__h(type, props, ...children)`, imports from react
 * and lucide-react are taken from the runtime (any other is a stand-in), and the default export is what is returned.
 */
export function compileReact(source: string): string {
  const src = source.replace(/\r\n?/g, '\n');
  let i = 0;
  let defaultName: string | undefined;
  let declaresReact = false;
  const fail = (message: string, at = i): never => { throw new CanvasCompileError(message, src.slice(0, at).split('\n').length); };
  const startsWord = (word: string, at = i) => src.startsWith(word, at) && !isIdPart(src[at + word.length]) && !isIdPart(src[at - 1]);

  const skipSpace = () => {
    const from = i;
    while (i < src.length) {
      if (/\s/.test(src[i]!)) i++;
      else if (src.startsWith('//', i)) { const end = src.indexOf('\n', i); i = end < 0 ? src.length : end; }
      else if (src.startsWith('/*', i)) { const end = src.indexOf('*/', i + 2); if (end < 0) fail('Unterminated comment'); i = end + 2; }
      else break;
    }
    return src.slice(from, i);
  };
  const nextAfterSpace = () => { const at = i; skipSpace(); const found = i; i = at; return found; };
  const readIdent = () => { const from = i; while (isIdPart(src[i])) i++; return src.slice(from, i); };
  const expect = (text: string) => { if (!src.startsWith(text, i)) fail(`Expected "${text}"`); i += text.length; };
  const readString = () => {
    const quote = src[i]!, from = i++;
    while (src[i] !== quote) {
      if (i >= src.length || src[i] === '\n') fail('Unterminated string', from);
      i += src[i] === '\\' ? 2 : 1;
    }
    i++;
    return src.slice(from, i);
  };
  const readTemplate = (): string => {
    let out = '`';
    const from = i++;
    for (;;) {
      if (i >= src.length) fail('Unterminated template literal', from);
      const character = src[i]!;
      if (character === '\\') { out += src.slice(i, i + 2); i += 2; }
      else if (character === '`') { i++; return out + '`'; }
      else if (character === '$' && src[i + 1] === '{') { i += 2; out += '${' + scan('}') + '}'; i++; }
      else { out += character; i++; }
    }
  };
  const readRegex = () => {
    const from = i;
    let inClass = false, at = i + 1;
    for (;;) {
      const character = src[at];
      if (character === undefined || character === '\n') fail('Unterminated regular expression', from);
      if (character === '\\') { at += 2; continue; }
      if (character === '[') inClass = true;
      else if (character === ']') inClass = false;
      else if (character === '/' && !inClass) break;
      at++;
    }
    at++;
    while (isIdPart(src[at])) at++;
    i = at;
    return src.slice(from, at);
  };
  /** Skips a bracketed span whatever it holds (types only), `=>` not closing an angle. */
  const skipBalanced = () => {
    const closers: string[] = [];
    const pairs: Record<string, string> = {'(': ')', '[': ']', '{': '}', '<': '>'};
    do {
      const character = src[i];
      if (character === undefined) fail('Unexpected end of file');
      if (character === '"' || character === "'") { readString(); continue; }
      if (character === '`') { readTemplate(); continue; }
      if (character === '=' && src[i + 1] === '>') { i += 2; continue; }
      if (character === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) { skipSpace(); continue; }
      if (pairs[character!]) closers.push(pairs[character!]!);
      else if (character === closers.at(-1)) closers.pop();
      else if (')]}'.includes(character!) && character !== '>') fail(`Unexpected "${character}"`);
      i++;
    } while (closers.length);
  };

  // A type, structurally: operands joined by | and &, each with its [] and <...> suffixes; a conditional type.
  const parseType = (): void => {
    skipSpace();
    if (src[i] === '|' || src[i] === '&') i++;
    parseOperand();
    for (;;) {
      const at = i;
      skipSpace();
      const character = src[i];
      if ((character === '|' || character === '&') && src[i + 1] !== character && src[i + 1] !== '=') { i++; parseOperand(); continue; }
      if (startsWord('extends')) {
        i += 7;
        parseOperand();
        const after = i;
        skipSpace();
        if (src[i] === '?' && src[i + 1] !== '.' && src[i + 1] !== '?') { i++; parseType(); skipSpace(); expect(':'); parseType(); }
        else i = after;
        continue;
      }
      i = at;
      return;
    }
  };
  const parseOperand = (): void => {
    skipSpace();
    for (const word of ['keyof', 'typeof', 'readonly', 'unique', 'infer', 'new', 'asserts']) if (startsWord(word)) { i += word.length; skipSpace(); }
    const character = src[i];
    if (character === '(') {
      skipBalanced();
      const at = i;
      skipSpace();
      if (src.startsWith('=>', i)) { i += 2; parseType(); return; }
      i = at;
    } else if (character === '[' || character === '{') skipBalanced();
    else if (character === '<') { skipBalanced(); skipSpace(); parseOperand(); return; }
    else if (character === '"' || character === "'") readString();
    else if (character === '`') readTemplate();
    else if (character === '-' || /\d/.test(character ?? '')) { i++; while (/[\w.]/.test(src[i] ?? '')) i++; }
    else if (isIdStart(character)) {
      readIdent();
      while (src[i] === '.' && isIdStart(src[i + 1])) { i++; readIdent(); }
      if (src[i] === '<') skipBalanced();
      const at = i;
      skipSpace();
      if (startsWord('is')) { i += 2; parseType(); return; }
      i = at;
    } else fail('Expected a type');
    while (src[i] === '[') skipBalanced();
  };
  /** `<A, B = C>` after a name, when a call follows; fails on anything that is not type arguments. */
  const skipTypeArguments = () => {
    expect('<');
    for (;;) {
      parseType();
      skipSpace();
      if (src[i] === '=') { i++; parseType(); skipSpace(); }
      if (src[i] === ',') { i++; skipSpace(); if (src[i] === '>') { i++; return; } continue; }
      expect('>');
      return;
    }
  };
  const tryTypeArguments = (): boolean => {
    const at = i;
    try {
      skipTypeArguments();
      const next = src[nextAfterSpace()];
      if (next === '(' || next === '`') return true;
    } catch (failure) {
      if (!(failure instanceof CanvasCompileError)) throw failure;
    }
    i = at;
    return false;
  };

  const sourceOf = (name: string): string | undefined => {
    if (REACT_MODULES.has(name)) return '__React';
    if (name === 'lucide-react' || name.startsWith('lucide-react/')) return '__lucide';
    if (/\.(css|scss|sass|less)$/.test(name)) return undefined;
    return `__module(${JSON.stringify(name)})`;
  };
  /** An import as declarations from the runtime: `import A, {b as c} from 'react'` → `const A = …; const {b: c} = …;`. */
  const parseImport = (): string => {
    skipSpace();
    if (src[i] === '"' || src[i] === "'") { readString(); skipEnd(); return ''; }
    let isTypeOnly = false;
    if (startsWord('type')) { const at = i; i += 4; skipSpace(); if (src[i] === '{' || src[i] === '*' || (isIdStart(src[i]) && !startsWord('from'))) isTypeOnly = true; else i = at; }
    let byDefault: string | undefined, namespace: string | undefined;
    const named: string[] = [];
    if (isIdStart(src[i])) { byDefault = readIdent(); skipSpace(); if (src[i] === ',') { i++; skipSpace(); } }
    if (src[i] === '*') { i++; skipSpace(); expect('as'); skipSpace(); namespace = readIdent(); skipSpace(); }
    if (src[i] === '{') {
      i++;
      for (;;) {
        skipSpace();
        if (src[i] === '}') { i++; break; }
        let isType = false;
        if (startsWord('type')) { const at = i; i += 4; skipSpace(); if (isIdStart(src[i]) && !startsWord('as')) isType = true; else i = at; }
        const imported = src[i] === '"' || src[i] === "'" ? JSON.parse(readString().replace(/^'|'$/g, '"')) as string : readIdent();
        if (!imported) fail('Expected an imported name');
        skipSpace();
        let local = imported;
        if (startsWord('as')) { i += 2; skipSpace(); local = readIdent(); skipSpace(); }
        if (!isType) named.push(imported === local ? local : `${JSON.stringify(imported)}: ${local}`);
        if (src[i] === ',') i++;
      }
      skipSpace();
    }
    if (!startsWord('from')) fail('Expected "from"');
    i += 4;
    skipSpace();
    if (src[i] !== '"' && src[i] !== "'") fail('Expected a module name');
    const raw = readString();
    const module = sourceOf(raw.slice(1, -1));
    skipEnd();
    if (isTypeOnly || !module) return '';
    if ([byDefault, namespace].includes('React')) declaresReact = true;
    return [
      byDefault ? `const ${byDefault} = ${module}.default;` : '',
      namespace ? `const ${namespace} = ${module};` : '',
      named.length ? `const {${named.join(', ')}} = ${module};` : '',
    ].join(' ');
  };
  const skipEnd = () => {
    const at = i;
    while (src[i] === ' ' || src[i] === '\t') i++;
    if (startsWord('with') || startsWord('assert')) { i += src[i] === 'w' ? 4 : 6; skipSpace(); skipBalanced(); }
    while (src[i] === ' ' || src[i] === '\t') i++;
    if (src[i] === ';') i++;
    else if (i !== at && src[i] !== '\n') i = at;
  };
  const skipStatementTo = (end: string) => { while (i < src.length && src[i] !== end && src[i] !== '\n') { if ('([{<'.includes(src[i]!)) skipBalanced(); else i++; } if (src[i] === ';') i++; };

  // ---- JSX
  const readJsxName = () => {
    const from = i;
    while (isIdPart(src[i]) || src[i] === '-' || src[i] === ':' || src[i] === '.') i++;
    if (from === i) fail('Expected a JSX name');
    return src.slice(from, i);
  };
  const isComment = (code: string) => !code.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '').trim();
  const parseJsx = (): string => {
    const from = i++;
    skipSpace();
    if (src[i] === '>') { i++; return `__h(__Fragment, null${children('', from)})`; }
    const name = readJsxName();
    const type = !name.includes('.') && (/^[a-z]/.test(name) || name.includes('-') || name.includes(':')) ? JSON.stringify(name) : name;
    const props: string[] = [];
    for (;;) {
      skipSpace();
      const character = src[i];
      if (character === undefined) fail(`Unclosed <${name}>`, from);
      if (character === '/') { i++; skipSpace(); expect('>'); return `__h(${type}, ${props.length ? `{${props.join(', ')}}` : 'null'})`; }
      if (character === '>') { i++; break; }
      if (character === '{') {
        i++;
        skipSpace();
        expect('...');
        props.push('...' + scan('}'));
        i++;
        continue;
      }
      const attribute = readJsxName();
      skipSpace();
      if (src[i] !== '=') { props.push(`${JSON.stringify(attribute)}: true`); continue; }
      i++;
      skipSpace();
      let value: string;
      if (src[i] === '"' || src[i] === "'") {
        const end = src.indexOf(src[i]!, i + 1);
        if (end < 0) fail('Unterminated attribute');
        value = JSON.stringify(decodeEntities(src.slice(i + 1, end)));
        i = end + 1;
      } else if (src[i] === '{') {
        i++;
        value = scan('}');
        i++;
        if (isComment(value)) fail(`Empty expression for ${attribute}`);
      } else if (src[i] === '<') value = parseJsx();
      else value = fail(`Expected a value for ${attribute}`);
      props.push(`${JSON.stringify(attribute)}: ${value}`);
    }
    return `__h(${type}, ${props.length ? `{${props.join(', ')}}` : 'null'}${children(name, from)})`;
  };
  const children = (name: string, from: number): string => {
    let out = '', text = '';
    const flush = () => { const value = jsxText(text); if (value) out += ', ' + JSON.stringify(value); text = ''; };
    for (;;) {
      const character = src[i];
      if (character === undefined) fail(name ? `Unclosed <${name}>` : 'Unclosed <>', from);
      if (character === '<' && src[i + 1] === '/') {
        flush();
        i += 2;
        skipSpace();
        const closing = src[i] === '>' ? '' : readJsxName();
        skipSpace();
        expect('>');
        if (closing !== name) fail(name ? `Expected </${name}> but found </${closing}>` : `Expected </> but found </${closing}>`);
        return out;
      }
      if (character === '<') { flush(); out += ', ' + parseJsx(); continue; }
      if (character === '{') {
        flush();
        i++;
        const code = scan('}');
        i++;
        if (!isComment(code)) out += ', ' + code;
        continue;
      }
      text += character;
      i++;
    }
  };

  // ---- Statements and expressions
  type Frame = {kind: '(' | '[' | 'object' | 'block'; ternary: number; declaring: boolean};
  function scan(stop: ')' | '}' | ''): string {
    let out = '';
    let previous = '', previousKind: 'start' | 'word' | 'value' | 'punct' = 'start', newline = false, isLineStart = false;
    const frames: Frame[] = [{kind: stop === '' ? 'block' : '(', ternary: 0, declaring: false}];
    const isValueEnd = () => previousKind === 'value' || (previousKind === 'word' && !EXPRESSION_WORDS.has(previous));
    const atExpression = () => previousKind === 'start' || (previousKind === 'punct' && !')]}'.includes(previous)) || (previousKind === 'word' && EXPRESSION_WORDS.has(previous));
    const atStatement = () => frames.at(-1)!.kind === 'block' && (previousKind === 'start' || isLineStart || [';', '}', '{'].includes(previous));
    const punct = (text: string) => { out += text; i += text.length; previous = text; previousKind = 'punct'; };
    while (i < src.length) {
      const character = src[i]!;
      const frame = frames.at(-1)!;
      if (frames.length === 1 && character === stop) return out;
      if (/\s/.test(character) || (character === '/' && (src[i + 1] === '/' || src[i + 1] === '*'))) {
        const space = skipSpace();
        out += space;
        if (space.includes('\n')) newline = true;
        continue;
      }
      isLineStart = newline;
      newline = false;
      if (character === '"' || character === "'") { out += readString(); previous = '"'; previousKind = 'value'; continue; }
      if (character === '`') { out += readTemplate(); previous = '`'; previousKind = 'value'; continue; }
      if (/\d/.test(character) || (character === '.' && /\d/.test(src[i + 1] ?? '') && !isValueEnd())) {
        const from = i;
        while (/[\w.]/.test(src[i] ?? '') || ((src[i] === '+' || src[i] === '-') && /e/i.test(src[i - 1]!) && !/^0x/i.test(src.slice(from, i)))) i++;
        out += src.slice(from, i);
        previous = '0';
        previousKind = 'value';
        continue;
      }
      if (isIdStart(character)) {
        const from = i;
        const word = readIdent();
        const isMember = previous === '.' || previous === '?.';
        if (!isMember && atStatement()) {
          const after = src[nextAfterSpace()];
          if (word === 'import' && after !== '(' && after !== '.') { out += parseImport(); previous = ';'; previousKind = 'punct'; continue; }
          if (word === 'export') {
            skipSpace();
            if (startsWord('default')) {
              i += 7;
              skipSpace();
              const at = i;
              if (startsWord('async')) { i += 5; skipSpace(); }
              if (startsWord('function') || startsWord('class')) {
                i += src[i] === 'f' ? 8 : 5;
                skipSpace();
                if (src[i] === '*') { i++; skipSpace(); }
                const name = readIdent();
                i = at;
                if (name) { defaultName = name; previous = ';'; previousKind = 'punct'; continue; }
              }
              i = at;
              out += '__exports.default = ';
              previous = '=';
              previousKind = 'punct';
              continue;
            }
            if (src[i] === '{' || src[i] === '*') {
              const clause = i;
              if (src[i] === '{') skipBalanced(); else i++;
              const aliased = /(\w+)\s+as\s+default\b/.exec(src.slice(clause, i));
              if (aliased) defaultName = aliased[1];
              skipSpace();
              if (startsWord('as')) { i += 2; skipSpace(); readIdent(); skipSpace(); }
              if (startsWord('from')) { i += 4; skipSpace(); readString(); }
              skipEnd();
              continue;
            }
            previous = ';';
            previousKind = 'punct';
            continue;
          }
          if (word === 'interface' && isIdStart(after)) {
            while (i < src.length && src[i] !== '{') { if (src[i] === '<') skipBalanced(); else i++; }
            skipBalanced();
            continue;
          }
          if (word === 'type' && isIdStart(after)) {
            skipSpace();
            readIdent();
            skipSpace();
            if (src[i] === '<') skipBalanced();
            skipSpace();
            if (src[i] === '=') {
              i++;
              parseType();
              skipEnd();
              continue;
            }
            i = from + 4;
          }
          if (word === 'declare' && isIdStart(after)) { skipStatementTo(';'); continue; }
          if (word === 'enum' || ((word === 'const' || word === 'declare') && /^\s+enum\b/.test(src.slice(i)))) fail('Enums are not supported here; use a const object', from);
        }
        if (!isMember && (word === 'as' || word === 'satisfies') && isValueEnd() && !/^\s*[,)\]}:;=]/.test(src.slice(i))) {
          skipSpace();
          if (startsWord('const')) i += 5; else parseType();
          continue;
        }
        if (!isMember && (word === 'const' || word === 'let' || word === 'var')) frame.declaring = true;
        if (!isMember && word === 'React') declaresReact ||= /^\s*=/.test(src.slice(i)) && ['const', 'let', 'var'].includes(previous);
        if (!isMember && ['public', 'private', 'protected', 'readonly', 'abstract', 'override'].includes(word) && frame.kind === '(' && isIdStart(src[nextAfterSpace()])) continue;
        out += word;
        previous = word;
        previousKind = 'word';
        continue;
      }
      switch (character) {
        case '<': {
          if (atExpression() && (isIdStart(src[i + 1]) || src[i + 1] === '>')) {
            const at = i++;
            readIdent();
            const genericArrow = /^\s*(,|extends\b)/.test(src.slice(i));
            i = at;
            if (genericArrow) { skipBalanced(); continue; }
            out += parseJsx();
            previous = ')';
            previousKind = 'value';
            continue;
          }
          if (isValueEnd() && !/\s/.test(src[i - 1]!) && tryTypeArguments()) continue;
          punct(src[i + 1] === '=' ? '<=' : '<');
          continue;
        }
        case '/':
          if (atExpression()) { out += readRegex(); previous = '/'; previousKind = 'value'; continue; }
          punct('/');
          continue;
        case '(': case '[': case '{': {
          const isBlock = character === '{' && (previousKind === 'start' || [')', '=>', ';', '{', '}'].includes(previous) || ['else', 'try', 'finally', 'do'].includes(previous)
            || (previousKind === 'word' && !EXPRESSION_WORDS.has(previous) && !['const', 'let', 'var'].includes(previous)));
          frames.push({kind: character === '{' ? (isBlock ? 'block' : 'object') : character, ternary: 0, declaring: false});
          punct(character);
          continue;
        }
        case ')': case ']': case '}': {
          if (frames.length === 1) fail(`Unexpected "${character}"`);
          frames.pop();
          out += character;
          i++;
          previous = character;
          previousKind = character === '}' && frame.kind === 'block' ? 'punct' : 'value';
          continue;
        }
        case ':': {
          const isType = frame.ternary === 0 && frame.kind !== '[' && (frame.kind === '(' || previous === ')' || (frame.kind === 'block' && frame.declaring));
          if (frame.ternary > 0) frame.ternary--;
          if (isType && !(frame.kind === 'object' && previous !== ')')) { i++; parseType(); continue; }
          punct(':');
          continue;
        }
        case '?': {
          if (src[i + 1] === '.' && !/\d/.test(src[i + 2] ?? '')) { punct('?.'); continue; }
          if (src[i + 1] === '?') { punct(src[i + 2] === '=' ? '??=' : '??'); continue; }
          const after = (() => { const at = i; i++; skipSpace(); const found = src[i]; i = at; return found; })();
          if ((frame.kind === '(' || frame.declaring) && isValueEnd() && (after === ':' || ((after === ',' || after === ')') && frame.kind === '(') || (after === '=' && src[i + 2] !== '='))) { i++; continue; }
          frame.ternary++;
          punct('?');
          continue;
        }
        case '!':
          if (isValueEnd() && !/\s/.test(src[i - 1]!) && src[i + 1] !== '=') { i++; continue; }
          punct('!');
          continue;
        case '=':
          if (src[i + 1] === '>') { punct('=>'); continue; }
          if (src[i + 1] !== '=') frame.declaring = false;
          punct(src.startsWith('===', i) ? '===' : src[i + 1] === '=' ? '==' : '=');
          continue;
        case ';':
          frame.declaring = false;
          frame.ternary = 0;
          punct(';');
          continue;
        case '.':
          punct(src.startsWith('...', i) ? '...' : '.');
          continue;
        default:
          punct(character);
      }
    }
    if (stop || frames.length > 1) fail('Unexpected end of file');
    return out;
  }

  const body = scan('');
  return `const __exports = {};${declaresReact ? '' : ' const React = __React;'}\n${body}\n;return __exports.default ?? ${defaultName ?? 'undefined'} ?? (typeof App !== "undefined" ? App : undefined);`;
}

// ---- The React runtime, which runs inside the frame (it may use nothing from outside itself)

export function canvasRuntime() {
  type Props = Record<string, any>;
  type Node_ = {type: any; props: Props; key: unknown; $$aux: true};
  type Instance = {v: Node_; type: any; dom?: Node; kids: Instance[]; hooks?: any[]; parent?: Instance; svg: boolean; dead?: boolean; component?: any; target?: Node};
  const report = (error: unknown) => (window as any).__auxCanvasError?.(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  const SVG = 'http://www.w3.org/2000/svg';
  const Fragment = Symbol.for('aux.fragment'), TEXT = Symbol.for('aux.text'), PORTAL = Symbol.for('aux.portal');
  const isElement = (value: any): value is Node_ => value != null && typeof value === 'object' && value.$$aux === true;
  function h(type: any, props: Props | null, ...children: any[]): Node_ {
    const own: Props = {...props};
    const key = own.key;
    delete own.key;
    if (children.length) own.children = children.length === 1 ? children[0] : children;
    return {type, props: own, key: key ?? null, $$aux: true};
  }
  const text = (value: string): Node_ => ({type: TEXT, props: {value}, key: null, $$aux: true});
  const flatten = (children: any): Node_[] => [children].flat(Infinity).map(child => isElement(child) ? child : child == null || typeof child === 'boolean' ? text('') : text(String(child)));

  // ---- Hooks
  let current: Instance | undefined, hookIndex = 0;
  const effects: (() => void)[] = [];
  const hook = <T,>(init: () => T): T => {
    if (!current) throw new Error('Hooks can only be called inside a component');
    const hooks = (current.hooks ??= []);
    const at = hookIndex++;
    if (!(at in hooks)) hooks[at] = init();
    return hooks[at];
  };
  const changed = (before: readonly unknown[] | undefined, after: readonly unknown[] | undefined) => !after || !before || after.length !== before.length || after.some((value, index) => !Object.is(value, before[index]));
  function useReducer(reducer: (state: any, action: any) => any, initial: any, init?: (value: any) => any) {
    const owner = current!;
    const state = hook(() => ({value: init ? init(initial) : initial, reducer, dispatch: undefined as any}));
    state.reducer = reducer;
    state.dispatch ??= (action: any) => {
      const next = state.reducer(state.value, action);
      if (Object.is(next, state.value)) return;
      state.value = next;
      schedule(owner);
    };
    return [state.value, state.dispatch];
  }
  const useState = (initial: any) => useReducer((state, action) => typeof action === 'function' ? action(state) : action, initial, typeof initial === 'function' ? (make: () => any) => make() : undefined);
  function useEffect(run: () => any, deps?: readonly unknown[]) {
    const effect = hook(() => ({deps: undefined as readonly unknown[] | undefined, cleanup: undefined as any, ran: false}));
    if (effect.ran && !changed(effect.deps, deps)) return;
    effect.ran = true;
    effect.deps = deps;
    effects.push(() => {
      if (typeof effect.cleanup === 'function') effect.cleanup();
      effect.cleanup = run();
    });
  }
  function useMemo(make: () => any, deps?: readonly unknown[]) {
    const memo = hook(() => ({deps: undefined as readonly unknown[] | undefined, value: undefined as any, made: false}));
    if (!memo.made || changed(memo.deps, deps)) Object.assign(memo, {deps, value: make(), made: true});
    return memo.value;
  }
  const useCallback = (run: any, deps?: readonly unknown[]) => useMemo(() => run, deps);
  const useRef = (initial?: any) => hook(() => ({current: initial}));
  let ids = 0;
  const useId = () => hook(() => `:a${++ids}:`);
  function readContext(owner: Instance | undefined, context: any) {
    for (let at = owner?.parent; at; at = at.parent) if (at.type?.$$provider && at.type.context === context) return at.v.props.value;
    return context.default;
  }
  const useContext = (context: any) => readContext(current, context);
  function createContext(fallback: any) {
    const context: any = {default: fallback, $$provider: true};
    context.context = context;
    context.Provider = context;
    context.Consumer = {$$consumer: true, context};
    return context;
  }
  function useSyncExternalStore(subscribe: (changed: () => void) => () => void, read: () => any) {
    const [, force] = useReducer(count => count + 1, 0);
    useEffect(() => {
      return subscribe(force);
    }, [subscribe]);
    return read();
  }
  const useImperativeHandle = (ref: any, make: () => any, deps?: readonly unknown[]) => useEffect(() => {
    const value = make();
    if (typeof ref === 'function') ref(value); else if (ref) ref.current = value;
  }, deps);
  class Component {
    props: Props; state: any; __instance?: Instance;
    static isReactComponent = true;
    constructor(props: Props) { this.props = props; }
    setState(update: any) {
      this.state = {...this.state, ...(typeof update === 'function' ? update(this.state, this.props) : update)};
      if (this.__instance) schedule(this.__instance);
    }
    forceUpdate() { if (this.__instance) schedule(this.__instance); }
  }

  // ---- Properties
  const UNITLESS = new Set(['opacity', 'zIndex', 'fontWeight', 'lineHeight', 'flex', 'flexGrow', 'flexShrink', 'order', 'zoom', 'gridRow', 'gridColumn', 'gridRowStart', 'gridRowEnd', 'gridColumnStart', 'gridColumnEnd', 'columnCount', 'fillOpacity', 'strokeOpacity', 'strokeWidth', 'tabSize', 'aspectRatio', 'scale', 'animationIterationCount', 'strokeDashoffset', 'strokeMiterlimit', 'lineClamp', 'WebkitLineClamp']);
  const SVG_CASE = new Set(['viewBox', 'preserveAspectRatio', 'gradientUnits', 'gradientTransform', 'patternUnits', 'patternContentUnits', 'patternTransform', 'markerWidth', 'markerHeight', 'markerUnits', 'refX', 'refY', 'pathLength', 'clipPathUnits', 'maskUnits', 'maskContentUnits', 'spreadMethod', 'stdDeviation', 'textLength', 'lengthAdjust', 'baseFrequency', 'numOctaves', 'filterUnits', 'primitiveUnits', 'startOffset', 'tableValues', 'kernelMatrix', 'keyPoints', 'keySplines', 'keyTimes', 'repeatCount', 'attributeName', 'calcMode', 'viewTarget', 'zoomAndPan', 'xChannelSelector', 'yChannelSelector', 'diffuseConstant', 'specularExponent', 'specularConstant', 'surfaceScale', 'limitingConeAngle', 'pointsAtX', 'pointsAtY', 'pointsAtZ', 'edgeMode', 'kernelUnitLength', 'targetX', 'targetY']);
  const cssName = (name: string) => name.startsWith('--') ? name : name.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase()).replace(/^ms-/, '-ms-');
  function setStyle(element: HTMLElement, before: any, after: any) {
    if (typeof after === 'string') { element.style.cssText = after; return; }
    const old = before && typeof before === 'object' ? before : {};
    const next = after && typeof after === 'object' ? after : {};
    const assign = (name: string, value: any) => element.style.setProperty(cssName(name), value == null || value === false ? '' : typeof value === 'number' && value !== 0 && !UNITLESS.has(name) && !name.startsWith('--') ? `${value}px` : String(value));
    for (const name in old) if (!(name in next)) assign(name, '');
    for (const name in next) if (old[name] !== next[name]) assign(name, next[name]);
  }
  const textInput = (props: Props, tag: string) => tag === 'textarea' || (tag === 'input' && !['checkbox', 'radio', 'file', 'button', 'submit', 'reset', 'range', 'color'].includes(String(props.type ?? 'text')));
  function setEvent(element: any, name: string, handler: any, props: Props, tag: string) {
    const capture = name.endsWith('Capture');
    let type = name.slice(2, capture ? -7 : undefined).toLowerCase();
    if (type === 'doubleclick') type = 'dblclick';
    if (type === 'change' && textInput(props, tag)) type = 'input';
    const store = (element.__aux ??= {});
    const slot = type + (capture ? ':capture' : '');
    if (!store[slot]) {
      element.addEventListener(type, (event: any) => {
        event.nativeEvent ??= event;
        event.persist ??= () => {};
        event.isPropagationStopped ??= () => event.cancelBubble;
        try { store[slot]?.(event); } catch (error) { report(error); }
        // A controlled field shows its value again unless the update gave it a new one.
        queueMicrotask(() => {
          const now = store.props as Props | undefined;
          if (now && 'value' in now && now.value != null && element.value !== String(now.value)) element.value = String(now.value);
          if (now && 'checked' in now && element.checked !== !!now.checked) element.checked = !!now.checked;
        });
      }, capture);
      store[slot + ':bound'] = true;
    }
    store[slot] = typeof handler === 'function' ? handler : undefined;
  }
  function setProp(element: any, name: string, value: any, previous: any, props: Props, svg: boolean, tag: string) {
    if (name === 'children' || name === 'ref' || name === 'key' || name === '__self' || name === '__source') return;
    if (name === 'dangerouslySetInnerHTML') { const html = value?.__html ?? ''; if (element.innerHTML !== html) element.innerHTML = html; return; }
    if (name === 'style') return setStyle(element, previous, value);
    if (/^on[A-Z]/.test(name)) return setEvent(element, name, value, props, tag);
    if (!svg && (name === 'value' || name === 'checked' || name === 'selected' || name === 'indeterminate' || name === 'muted')) {
      const next = name === 'value' ? (value == null ? '' : String(value)) : !!value;
      if (element[name] !== next) element[name] = next;
      if (name === 'value' && tag === 'select') queueMicrotask(() => { if (element.value !== next) element.value = next; });
      return;
    }
    if (name === 'defaultValue' || name === 'defaultChecked') { if (previous === undefined) element[name === 'defaultValue' ? 'value' : 'checked'] = name === 'defaultValue' ? String(value ?? '') : !!value; return; }
    if (name === 'autoFocus') { if (value && previous === undefined) queueMicrotask(() => element.focus?.()); return; }
    const attribute = name === 'className' ? 'class' : name === 'htmlFor' ? 'for' : svg ? (SVG_CASE.has(name) ? name : name === 'xlinkHref' ? 'href' : cssName(name)) : name;
    if (value == null || (value === false && !/^(aria|data)-/.test(attribute))) element.removeAttribute(attribute);
    else element.setAttribute(attribute, value === true && !/^(aria|data)-/.test(attribute) ? '' : String(value));
  }
  function setProps(element: any, before: Props, after: Props, svg: boolean, tag: string) {
    for (const name in before) if (!(name in after)) setProp(element, name, undefined, before[name], after, svg, tag);
    for (const name in after) if (before[name] !== after[name] || name === 'value' || name === 'checked') setProp(element, name, after[name], before[name], after, svg, tag);
    (element.__aux ??= {}).props = after;
  }
  const setRef = (ref: any, value: any) => { if (typeof ref === 'function') ref(value); else if (ref && typeof ref === 'object') ref.current = value; };

  // ---- Reconciling
  const nodesOf = (instance: Instance): Node[] => instance.dom ? [instance.dom] : instance.kids.flatMap(nodesOf);
  function place(parent: Node, nodes: Node[], before: Node | null) {
    for (let index = nodes.length - 1; index >= 0; index--) {
      const node = nodes[index]!;
      if (node.parentNode !== parent || node.nextSibling !== before) parent.insertBefore(node, before);
      before = node;
    }
  }
  const rendered = new Set<Instance>();
  function childrenOf(instance: Instance): Node_[] {
    const {type, props} = instance.v;
    rendered.add(instance);
    let out: any;
    if (type === Fragment || type === PORTAL || type?.$$provider) out = props.children;
    else if (type?.$$consumer) out = props.children?.(readContext(instance, type.context));
    else if (type?.prototype instanceof Component || type?.isReactComponent) {
      const component = (instance.component ??= Object.assign(new type(props), {__instance: instance}));
      if (!instance.hooks) {
        instance.hooks = [];
        if (component.componentDidMount) effects.push(() => component.componentDidMount());
      } else if (component.componentDidUpdate) effects.push(() => component.componentDidUpdate(component.props));
      component.props = props;
      out = component.render();
    } else if (typeof type === 'function') {
      current = instance;
      hookIndex = 0;
      try { out = type(props); } finally { current = undefined; }
    } else throw new Error(`Element type is invalid: ${String(type)}. Check what this component imports.`);
    const list = flatten(out);
    return list.length ? list : [text('')];
  }
  function create(v: Node_, parent: Instance | undefined, svg: boolean): Instance {
    const instance: Instance = {v, type: v.type, kids: [], svg, ...(parent ? {parent} : {})};
    if (v.type === TEXT) instance.dom = document.createTextNode(v.props.value);
    else if (typeof v.type === 'string') {
      const isSvg = svg || v.type === 'svg';
      const element = isSvg ? document.createElementNS(SVG, v.type) : document.createElement(v.type);
      instance.svg = isSvg;
      instance.dom = element;
      setProps(element, {}, v.props, isSvg, v.type);
      if (!v.props.dangerouslySetInnerHTML) instance.kids = reconcile(element, instance, [], flatten(v.props.children), isSvg && v.type !== 'foreignObject');
      setRef(v.props.ref, element);
    } else if (v.type === PORTAL) {
      instance.dom = document.createTextNode('');
      instance.target = v.props.container;
      instance.kids = reconcile(instance.target!, instance, [], childrenOf(instance), false);
    } else instance.kids = reconcile(null, instance, [], childrenOf(instance), svg);
    return instance;
  }
  function patch(instance: Instance, v: Node_) {
    const before = instance.v;
    instance.v = v;
    if (v.type === TEXT) {
      if (before.props.value !== v.props.value) (instance.dom as Text).data = v.props.value;
    } else if (typeof v.type === 'string') {
      setProps(instance.dom, before.props, v.props, instance.svg, v.type);
      if (!v.props.dangerouslySetInnerHTML) instance.kids = reconcile(instance.dom!, instance, instance.kids, flatten(v.props.children), instance.svg && v.type !== 'foreignObject');
      if (before.props.ref !== v.props.ref) { setRef(before.props.ref, null); setRef(v.props.ref, instance.dom); }
    } else if (v.type === PORTAL) instance.kids = reconcile(instance.target!, instance, instance.kids, childrenOf(instance), false);
    else instance.kids = reconcile(null, instance, instance.kids, childrenOf(instance), instance.svg);
  }
  function unmount(instance: Instance, detach: boolean) {
    instance.dead = true;
    for (const each of instance.hooks ?? []) if (typeof each?.cleanup === 'function') each.cleanup();
    instance.component?.componentWillUnmount?.();
    if (instance.v.type === PORTAL) instance.kids.forEach(kid => unmount(kid, true));
    if (instance.dom) {
      if (typeof instance.v.type === 'string') { setRef(instance.v.props.ref, null); instance.kids.forEach(kid => unmount(kid, false)); }
      if (detach) instance.dom.parentNode?.removeChild(instance.dom);
    } else instance.kids.forEach(kid => unmount(kid, detach));
  }
  function reconcile(parentDom: Node | null, owner: Instance, old: Instance[], next: Node_[], svg: boolean): Instance[] {
    const keyed = new Map<unknown, Instance>();
    for (const each of old) if (each.v.key != null) keyed.set(each.v.key, each);
    const used = new Set<Instance>();
    const made = next.map((v, index) => {
      const candidate = v.key != null ? keyed.get(v.key) : old[index]?.v.key == null ? old[index] : undefined;
      if (candidate && !used.has(candidate) && candidate.type === v.type && (v.type !== PORTAL || candidate.target === v.props.container)) {
        used.add(candidate);
        patch(candidate, v);
        return candidate;
      }
      return create(v, owner, svg);
    });
    for (const each of old) if (!used.has(each)) unmount(each, true);
    if (parentDom) place(parentDom, made.flatMap(nodesOf), null);
    return made;
  }

  // ---- Updates
  const dirty = new Set<Instance>();
  let queued = false, flushes = 0;
  const depth = (instance: Instance) => { let count = 0; for (let at = instance.parent; at; at = at.parent) count++; return count; };
  function runEffects() {
    while (effects.length) {
      const run = effects.shift()!;
      try { run(); } catch (error) { report(error); }
    }
  }
  function schedule(instance: Instance) {
    dirty.add(instance);
    if (queued) return;
    queued = true;
    queueMicrotask(flush);
  }
  function flush() {
    queued = false;
    if (++flushes > 500) { dirty.clear(); report(new Error('Too many re-renders: an update keeps scheduling another.')); return; }
    setTimeout(() => (flushes = 0));
    rendered.clear();
    for (const instance of [...dirty].sort((a, b) => depth(a) - depth(b))) {
      dirty.delete(instance);
      if (instance.dead || rendered.has(instance)) continue;
      try {
        const nodes = nodesOf(instance);
        const parent = nodes[0]!.parentNode, after = nodes.at(-1)!.nextSibling;
        instance.kids = reconcile(null, instance, instance.kids, childrenOf(instance), instance.svg);
        if (parent) place(parent, nodesOf(instance), after);
      } catch (error) { report(error); }
    }
    runEffects();
  }
  let hasRoot = false;
  function createRoot(container: Element) {
    const root: Instance = {v: h('div', null), type: 'root', kids: [], svg: false, dom: container};
    return {
      render(element: any) {
        hasRoot = true;
        try {
          rendered.clear();
          root.kids = reconcile(container, root, root.kids, flatten(element), false);
        } catch (error) { report(error); }
        runEffects();
      },
      unmount() { root.kids.forEach(kid => unmount(kid, true)); root.kids = []; },
    };
  }

  // ---- Stand-ins for what is not here: lucide icons, and any other module
  const ICONS: Record<string, string> = {
    Check: '<path d="M20 6 9 17l-5-5"/>', X: '<path d="M18 6 6 18M6 6l12 12"/>', Plus: '<path d="M5 12h14M12 5v14"/>', Minus: '<path d="M5 12h14"/>',
    ChevronRight: '<path d="m9 18 6-6-6-6"/>', ChevronLeft: '<path d="m15 18-6-6 6-6"/>', ChevronDown: '<path d="m6 9 6 6 6-6"/>', ChevronUp: '<path d="m18 15-6-6-6 6"/>',
    ArrowRight: '<path d="M5 12h14M13 5l7 7-7 7"/>', ArrowLeft: '<path d="M19 12H5M11 19l-7-7 7-7"/>', ArrowUp: '<path d="M12 19V5M5 11l7-7 7 7"/>', ArrowDown: '<path d="M12 5v14M19 13l-7 7-7-7"/>',
    Search: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.5-4.5"/>', Menu: '<path d="M4 6h16M4 12h16M4 18h16"/>', Circle: '<circle cx="12" cy="12" r="9"/>',
    Square: '<rect x="4" y="4" width="16" height="16" rx="2"/>', MoreHorizontal: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
    MoreVertical: '<circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/>', Info: '<circle cx="12" cy="12" r="9"/><path d="M12 16v-5M12 8h.01"/>',
    AlertCircle: '<circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/>', CheckCircle: '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
    XCircle: '<circle cx="12" cy="12" r="9"/><path d="m15 9-6 6M9 9l6 6"/>', Clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    Sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    Moon: '<path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5Z"/>', Play: '<path d="M7 4v16l13-8Z"/>', Pause: '<path d="M8 4v16M16 4v16"/>',
    Home: '<path d="M3 11 12 3l9 8M5 9.5V21h14V9.5"/>', User: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>', Mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>',
    Trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>', Edit: '<path d="M4 20h4L19 9l-4-4L4 16Z"/>', Copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V4H4v12h4"/>',
    ExternalLink: '<path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6"/>', Download: '<path d="M12 4v12M6 11l6 6 6-6M4 20h16"/>', Upload: '<path d="M12 20V8M6 13l6-6 6 6M4 4h16"/>',
    Settings: '<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="8" stroke-dasharray="3 2.3"/>', Star: '<path d="m12 3 2.8 5.8 6.2.9-4.5 4.4 1 6.2L12 17.4l-5.5 2.9 1-6.2L3 9.7l6.2-.9Z"/>',
    Heart: '<path d="M12 20s-8-4.7-8-10.5A4.5 4.5 0 0 1 12 7a4.5 4.5 0 0 1 8 2.5C20 15.3 12 20 12 20Z"/>', Bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4ZM10 21h4"/>',
    Calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>', Filter: '<path d="M3 5h18l-7 8v6l-4 2v-8Z"/>', RefreshCw: '<path d="M20 11a8 8 0 0 0-14.5-4.5L3 9M4 13a8 8 0 0 0 14.5 4.5L21 15M3 4v5h5M21 20v-5h-5"/>',
    Loader2: '<path d="M21 12a9 9 0 1 1-6.2-8.6"/>', Zap: '<path d="M13 2 4 14h7l-1 8 9-12h-7Z"/>', Eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
    Lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>', Send: '<path d="M22 2 11 13M22 2l-7 20-4-9-9-4Z"/>',
  };
  const icon = (name: string) => {
    const shape = ICONS[name.replace(/^Lucide/, '').replace(/Icon$/, '')];
    const draw = ({size = 24, color = 'currentColor', strokeWidth = 2, absoluteStrokeWidth: _absolute, className, ...rest}: Props) => h('svg', {
      xmlns: SVG, width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: color, strokeWidth, strokeLinecap: 'round', strokeLinejoin: 'round',
      className: ['lucide', className].filter(Boolean).join(' '), 'aria-hidden': rest['aria-label'] ? undefined : 'true', ...rest,
      dangerouslySetInnerHTML: {__html: shape ?? '<rect x="4" y="4" width="16" height="16" rx="4" stroke-dasharray="2 2"/>'},
    });
    return Object.assign(draw, {displayName: name});
  };
  const icons = new Proxy({} as Record<string, any>, {get: (cache, name) => typeof name !== 'string' ? undefined : name === '__esModule' ? true : (cache[name] ??= name === 'default' ? icons : icon(name))});
  const join = (...values: any[]): string => values.flat(Infinity).flatMap(value => !value ? [] : typeof value === 'object' ? Object.keys(value).filter(key => value[key]) : [String(value)]).join(' ');
  const MOTION = new Set(['initial', 'animate', 'exit', 'transition', 'variants', 'whileHover', 'whileTap', 'whileFocus', 'whileInView', 'whileDrag', 'layout', 'layoutId', 'drag', 'dragConstraints', 'viewport', 'onAnimationComplete']);
  const standIn = (tag: string) => Object.assign(({children, asChild: _asChild, ...props}: Props) => h(tag, Object.fromEntries(Object.entries(props).filter(([name]) => !MOTION.has(name))), children), {displayName: tag});
  const tags = new Proxy({} as Record<string, any>, {get: (cache, tag) => typeof tag === 'string' ? (cache[tag] ??= standIn(tag)) : undefined});
  const TAG_OF: Record<string, string> = {Button: 'button', Input: 'input', Textarea: 'textarea', Label: 'label', Select: 'select', Table: 'table', Badge: 'span', Separator: 'hr'};
  const modules = new Map<string, any>();
  const module = (name: string) => {
    if (!modules.has(name)) {
      const cache: Record<string, any> = {};
      const proxy: any = new Proxy(cache, {get(_, key) {
        if (typeof key !== 'string') return undefined;
        if (key === '__esModule') return true;
        if (key in cache) return cache[key];
        if (key === 'motion' || key === 'm') return (cache[key] = tags);
        if (['clsx', 'cn', 'cx', 'twMerge', 'classNames', 'classnames', 'default'].includes(key) && !/^[A-Z]/.test(name)) return (cache[key] = key === 'default' && name.includes('/') && /\/[A-Z]/.test(name) ? standIn('div') : join);
        if (key === 'AnimatePresence' || key === 'Fragment') return (cache[key] = ({children}: Props) => children);
        return (cache[key] = /^[A-Z]/.test(key) ? standIn(TAG_OF[key] ?? 'div') : () => undefined);
      }});
      modules.set(name, proxy);
    }
    return modules.get(name);
  };

  const React: any = {
    createElement: h, Fragment, Component, PureComponent: Component, StrictMode: Fragment, Suspense: ({children}: Props) => children, createContext, useState, useReducer, useEffect,
    useLayoutEffect: useEffect, useInsertionEffect: useEffect, useMemo, useCallback, useRef, useContext, useId, useSyncExternalStore, useImperativeHandle,
    useTransition: () => [false, (run: () => void) => run()], useDeferredValue: (value: any) => value, useDebugValue: () => {}, startTransition: (run: () => void) => run(),
    memo: (type: any) => type, forwardRef: (render: any) => (props: Props) => render(props, props.ref), isValidElement: isElement, createRef: () => ({current: null}),
    lazy: (load: () => Promise<any>) => function Lazy(props: Props) {
      const [loaded, setLoaded] = useState(null);
      useEffect(() => void load().then(module => setLoaded(() => module.default ?? module), report), []);
      return loaded ? h(loaded, props) : null;
    },
    cloneElement: (element: Node_, props: Props | null, ...children: any[]) => ({...element, key: props?.key ?? element.key, props: {...element.props, ...props, ...(children.length ? {children: children.length === 1 ? children[0] : children} : {})}}),
    Children: {
      toArray: (children: any) => [children].flat(Infinity).filter(child => child != null && typeof child !== 'boolean'),
      map: (children: any, map: (child: any, index: number) => any) => React.Children.toArray(children).map(map),
      forEach: (children: any, run: (child: any, index: number) => void) => React.Children.toArray(children).forEach(run),
      count: (children: any) => React.Children.toArray(children).length,
      only: (children: any) => React.Children.toArray(children)[0],
    },
    createRoot, render: (element: any, container: Element) => createRoot(container).render(element), createPortal: (children: any, container: Element) => h(PORTAL, {container}, children),
    flushSync: (run: () => void) => run(), version: '19.0.0-aux',
  };
  React.default = React;
  (window as any).__auxCanvas = {
    React, h, Fragment, lucide: icons, module, report,
    mount(component: any) {
      if (hasRoot) return;
      if (typeof component !== 'function' && !(component && typeof component === 'object' && isElement(component))) throw new Error('Nothing to show: export a default component, for example export default function App() { … }');
      const root = document.getElementById('root') ?? document.body.appendChild(document.createElement('div'));
      createRoot(root).render(isElement(component) ? component : h(component, null));
    },
  };
}

// ---- Tailwind: real rules for the classes the source names

const PALETTE: Record<string, [number, number]> = {
  slate: [257, 0.042], gray: [264, 0.03], zinc: [286, 0.016], neutral: [0, 0], stone: [56, 0.012], red: [25, 0.245], orange: [47, 0.21], amber: [70, 0.19],
  yellow: [86, 0.19], lime: [131, 0.22], green: [150, 0.2], emerald: [163, 0.17], teal: [183, 0.14], cyan: [215, 0.15], sky: [237, 0.17], blue: [260, 0.22],
  indigo: [277, 0.24], violet: [293, 0.25], purple: [303, 0.265], fuchsia: [322, 0.29], pink: [354, 0.23], rose: [16, 0.24],
};
const SHADES: Record<string, [number, number]> = {50: [98.5, 0.08], 100: [96.2, 0.16], 200: [92, 0.3], 300: [87, 0.52], 400: [76, 0.8], 500: [66, 1], 600: [57.5, 0.95], 700: [50.5, 0.85], 800: [44.5, 0.72], 900: [39.5, 0.6], 950: [28.5, 0.45]};
const THEME_COLORS = new Set(['background', 'foreground', 'muted', 'muted-foreground', 'primary', 'primary-foreground', 'secondary', 'secondary-foreground', 'accent', 'accent-foreground', 'popover', 'popover-foreground', 'border', 'input', 'ring', 'brand', 'destructive', 'success', 'surface-primary', 'surface-secondary', 'card', 'card-foreground']);
const BREAKPOINTS: Record<string, number> = {sm: 640, md: 768, lg: 1024, xl: 1280, '2xl': 1536};
const PSEUDO: Record<string, string> = {hover: ':hover', focus: ':focus', 'focus-visible': ':focus-visible', 'focus-within': ':focus-within', active: ':active', disabled: ':disabled', visited: ':visited', checked: ':checked', first: ':first-child', last: ':last-child', odd: ':nth-child(odd)', even: ':nth-child(even)', placeholder: '::placeholder', invalid: ':invalid', required: ':required', 'read-only': ':read-only', before: '::before', after: '::after', selection: '::selection', open: '[open]', empty: ':empty'};
const TEXT_SIZES: Record<string, [string, string]> = {xs: ['0.75rem', '1rem'], sm: ['0.875rem', '1.25rem'], base: ['1rem', '1.5rem'], lg: ['1.125rem', '1.75rem'], xl: ['1.25rem', '1.75rem'], '2xl': ['1.5rem', '2rem'], '3xl': ['1.875rem', '2.25rem'], '4xl': ['2.25rem', '2.5rem'], '5xl': ['3rem', '1'], '6xl': ['3.75rem', '1'], '7xl': ['4.5rem', '1'], '8xl': ['6rem', '1'], '9xl': ['8rem', '1']};
const RADII: Record<string, string> = {none: '0', sm: '0.125rem', '': '0.25rem', md: '0.375rem', lg: '0.5rem', xl: '0.75rem', '2xl': '1rem', '3xl': '1.5rem', full: '9999px'};
const MAX_WIDTHS: Record<string, string> = {xs: '20rem', sm: '24rem', md: '28rem', lg: '32rem', xl: '36rem', '2xl': '42rem', '3xl': '48rem', '4xl': '56rem', '5xl': '64rem', '6xl': '72rem', '7xl': '80rem', prose: '65ch', none: 'none', 'screen-sm': '640px', 'screen-md': '768px', 'screen-lg': '1024px', 'screen-xl': '1280px', 'screen-2xl': '1536px'};
const SHADOWS: Record<string, string> = {'2xs': '0 1px rgb(0 0 0 / 0.05)', xs: '0 1px 2px 0 rgb(0 0 0 / 0.05)', sm: '0 1px 3px 0 rgb(0 0 0 / 0.1), 0 1px 2px -1px rgb(0 0 0 / 0.1)', '': '0 1px 3px 0 rgb(0 0 0 / 0.1), 0 1px 2px -1px rgb(0 0 0 / 0.1)', md: '0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1)', lg: '0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1)', xl: '0 20px 25px -5px rgb(0 0 0 / 0.1), 0 8px 10px -6px rgb(0 0 0 / 0.1)', '2xl': '0 25px 50px -12px rgb(0 0 0 / 0.25)', inner: 'inset 0 2px 4px 0 rgb(0 0 0 / 0.05)', none: '0 0 #0000'};
const SHADOW_STACK = 'box-shadow:var(--tw-ring,0 0 #0000),var(--tw-shadow,0 0 #0000)';
const FONT_WEIGHTS: Record<string, number> = {thin: 100, extralight: 200, light: 300, normal: 400, medium: 500, semibold: 600, bold: 700, extrabold: 800, black: 900};
const LEADING: Record<string, string> = {none: '1', tight: '1.25', snug: '1.375', normal: '1.5', relaxed: '1.625', loose: '2'};
const TRACKING: Record<string, string> = {tighter: '-0.05em', tight: '-0.025em', normal: '0em', wide: '0.025em', wider: '0.05em', widest: '0.1em'};
const BLURS: Record<string, string> = {none: '0', xs: '4px', sm: '8px', '': '8px', md: '12px', lg: '16px', xl: '24px', '2xl': '40px', '3xl': '64px'};
const EASE: Record<string, string> = {linear: 'linear', in: 'cubic-bezier(0.4, 0, 1, 1)', out: 'cubic-bezier(0, 0, 0.2, 1)', 'in-out': 'cubic-bezier(0.4, 0, 0.2, 1)'};
const TRANSITIONS: Record<string, string> = {'': 'color, background-color, border-color, text-decoration-color, fill, stroke, opacity, box-shadow, transform, translate, scale, rotate, filter, backdrop-filter', all: 'all', colors: 'color, background-color, border-color, text-decoration-color, fill, stroke', opacity: 'opacity', shadow: 'box-shadow', transform: 'transform, translate, scale, rotate'};
const KEYFRAMES = '@keyframes aux-spin{to{transform:rotate(360deg)}}@keyframes aux-ping{75%,100%{transform:scale(2);opacity:0}}@keyframes aux-pulse{50%{opacity:.5}}@keyframes aux-bounce{0%,100%{transform:translateY(-25%);animation-timing-function:cubic-bezier(.8,0,1,1)}50%{transform:none;animation-timing-function:cubic-bezier(0,0,.2,1)}}';
const ANIMATIONS: Record<string, string> = {spin: 'aux-spin 1s linear infinite', ping: 'aux-ping 1s cubic-bezier(0,0,.2,1) infinite', pulse: 'aux-pulse 2s cubic-bezier(.4,0,.6,1) infinite', bounce: 'aux-bounce 1s infinite', none: 'none'};
const STATIC: Record<string, string> = {
  block: 'display:block', 'inline-block': 'display:inline-block', inline: 'display:inline', flex: 'display:flex', 'inline-flex': 'display:inline-flex', grid: 'display:grid', 'inline-grid': 'display:inline-grid',
  hidden: 'display:none', contents: 'display:contents', table: 'display:table', 'table-row': 'display:table-row', 'table-cell': 'display:table-cell', 'flow-root': 'display:flow-root', 'list-item': 'display:list-item',
  'flex-row': 'flex-direction:row', 'flex-col': 'flex-direction:column', 'flex-row-reverse': 'flex-direction:row-reverse', 'flex-col-reverse': 'flex-direction:column-reverse',
  'flex-wrap': 'flex-wrap:wrap', 'flex-nowrap': 'flex-wrap:nowrap', 'flex-wrap-reverse': 'flex-wrap:wrap-reverse', 'flex-1': 'flex:1 1 0%', 'flex-auto': 'flex:1 1 auto', 'flex-initial': 'flex:0 1 auto', 'flex-none': 'flex:none',
  grow: 'flex-grow:1', 'grow-0': 'flex-grow:0', 'flex-grow': 'flex-grow:1', 'flex-grow-0': 'flex-grow:0', shrink: 'flex-shrink:1', 'shrink-0': 'flex-shrink:0', 'flex-shrink': 'flex-shrink:1', 'flex-shrink-0': 'flex-shrink:0',
  'items-start': 'align-items:flex-start', 'items-end': 'align-items:flex-end', 'items-center': 'align-items:center', 'items-baseline': 'align-items:baseline', 'items-stretch': 'align-items:stretch',
  'justify-start': 'justify-content:flex-start', 'justify-end': 'justify-content:flex-end', 'justify-center': 'justify-content:center', 'justify-between': 'justify-content:space-between', 'justify-around': 'justify-content:space-around', 'justify-evenly': 'justify-content:space-evenly', 'justify-stretch': 'justify-content:stretch',
  'justify-items-start': 'justify-items:start', 'justify-items-center': 'justify-items:center', 'justify-items-end': 'justify-items:end', 'justify-items-stretch': 'justify-items:stretch', 'justify-self-center': 'justify-self:center', 'justify-self-end': 'justify-self:end', 'justify-self-start': 'justify-self:start',
  'self-auto': 'align-self:auto', 'self-start': 'align-self:flex-start', 'self-end': 'align-self:flex-end', 'self-center': 'align-self:center', 'self-stretch': 'align-self:stretch', 'self-baseline': 'align-self:baseline',
  'content-center': 'align-content:center', 'content-start': 'align-content:flex-start', 'content-end': 'align-content:flex-end', 'content-between': 'align-content:space-between', 'content-around': 'align-content:space-around',
  'place-items-center': 'place-items:center', 'place-content-center': 'place-content:center', 'place-self-center': 'place-self:center', 'grid-flow-row': 'grid-auto-flow:row', 'grid-flow-col': 'grid-auto-flow:column', 'grid-flow-dense': 'grid-auto-flow:dense',
  static: 'position:static', fixed: 'position:fixed', absolute: 'position:absolute', relative: 'position:relative', sticky: 'position:sticky', isolate: 'isolation:isolate',
  visible: 'visibility:visible', invisible: 'visibility:hidden', collapse: 'visibility:collapse',
  'text-left': 'text-align:left', 'text-center': 'text-align:center', 'text-right': 'text-align:right', 'text-justify': 'text-align:justify', 'text-start': 'text-align:start', 'text-end': 'text-align:end',
  'font-sans': 'font-family:var(--font-sans)', 'font-mono': 'font-family:var(--font-mono)', 'font-serif': 'font-family:ui-serif, Georgia, Cambria, serif',
  italic: 'font-style:italic', 'not-italic': 'font-style:normal', underline: 'text-decoration-line:underline', overline: 'text-decoration-line:overline', 'line-through': 'text-decoration-line:line-through', 'no-underline': 'text-decoration-line:none',
  uppercase: 'text-transform:uppercase', lowercase: 'text-transform:lowercase', capitalize: 'text-transform:capitalize', 'normal-case': 'text-transform:none',
  truncate: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap', 'text-ellipsis': 'text-overflow:ellipsis', 'text-clip': 'text-overflow:clip',
  'whitespace-normal': 'white-space:normal', 'whitespace-nowrap': 'white-space:nowrap', 'whitespace-pre': 'white-space:pre', 'whitespace-pre-line': 'white-space:pre-line', 'whitespace-pre-wrap': 'white-space:pre-wrap', 'whitespace-break-spaces': 'white-space:break-spaces',
  'break-words': 'overflow-wrap:break-word', 'break-all': 'word-break:break-all', 'break-keep': 'word-break:keep-all', 'text-wrap': 'text-wrap:wrap', 'text-nowrap': 'text-wrap:nowrap', 'text-balance': 'text-wrap:balance', 'text-pretty': 'text-wrap:pretty',
  'tabular-nums': 'font-variant-numeric:tabular-nums', antialiased: '-webkit-font-smoothing:antialiased', 'subpixel-antialiased': '-webkit-font-smoothing:auto',
  'list-none': 'list-style-type:none', 'list-disc': 'list-style-type:disc', 'list-decimal': 'list-style-type:decimal', 'list-inside': 'list-style-position:inside', 'list-outside': 'list-style-position:outside',
  'border-solid': 'border-style:solid', 'border-dashed': 'border-style:dashed', 'border-dotted': 'border-style:dotted', 'border-double': 'border-style:double', 'border-none': 'border-style:none', 'border-hidden': 'border-style:hidden',
  'border-collapse': 'border-collapse:collapse', 'border-separate': 'border-collapse:separate', 'table-auto': 'table-layout:auto', 'table-fixed': 'table-layout:fixed',
  'cursor-pointer': 'cursor:pointer', 'cursor-default': 'cursor:default', 'cursor-not-allowed': 'cursor:not-allowed', 'cursor-wait': 'cursor:wait', 'cursor-text': 'cursor:text', 'cursor-move': 'cursor:move', 'cursor-grab': 'cursor:grab', 'cursor-grabbing': 'cursor:grabbing', 'cursor-help': 'cursor:help', 'cursor-crosshair': 'cursor:crosshair',
  'select-none': 'user-select:none', 'select-text': 'user-select:text', 'select-all': 'user-select:all', 'select-auto': 'user-select:auto',
  'pointer-events-none': 'pointer-events:none', 'pointer-events-auto': 'pointer-events:auto', 'resize-none': 'resize:none', resize: 'resize:both', 'resize-x': 'resize:horizontal', 'resize-y': 'resize:vertical',
  'outline-none': 'outline:2px solid transparent;outline-offset:2px', outline: 'outline-style:solid', 'outline-dashed': 'outline-style:dashed',
  'sr-only': 'position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border-width:0',
  'not-sr-only': 'position:static;width:auto;height:auto;padding:0;margin:0;overflow:visible;clip:auto;white-space:normal',
  'object-cover': 'object-fit:cover', 'object-contain': 'object-fit:contain', 'object-fill': 'object-fit:fill', 'object-none': 'object-fit:none', 'object-center': 'object-position:center', 'object-top': 'object-position:top',
  'aspect-square': 'aspect-ratio:1 / 1', 'aspect-video': 'aspect-ratio:16 / 9', 'aspect-auto': 'aspect-ratio:auto',
  container: 'width:100%;margin-inline:auto;max-width:1280px', transform: '', 'transform-gpu': 'will-change:transform', 'will-change-transform': 'will-change:transform',
  grayscale: 'filter:grayscale(100%)', invert: 'filter:invert(100%)', 'mix-blend-multiply': 'mix-blend-mode:multiply',
  'bg-fixed': 'background-attachment:fixed', 'bg-cover': 'background-size:cover', 'bg-contain': 'background-size:contain', 'bg-center': 'background-position:center', 'bg-no-repeat': 'background-repeat:no-repeat', 'bg-clip-text': '-webkit-background-clip:text;background-clip:text',
  'snap-x': 'scroll-snap-type:x mandatory', 'snap-y': 'scroll-snap-type:y mandatory', 'snap-start': 'scroll-snap-align:start', 'snap-center': 'scroll-snap-align:center', 'scroll-smooth': 'scroll-behavior:smooth',
  'appearance-none': 'appearance:none', 'box-border': 'box-sizing:border-box', 'box-content': 'box-sizing:content-box', 'float-left': 'float:left', 'float-right': 'float:right', 'float-none': 'float:none', 'clear-both': 'clear:both',
  'line-clamp-none': 'overflow:visible;display:block;-webkit-box-orient:horizontal;-webkit-line-clamp:unset',
};
const GRADIENT_SIDES: Record<string, string> = {t: 'to top', tr: 'to top right', r: 'to right', br: 'to bottom right', b: 'to bottom', bl: 'to bottom left', l: 'to left', tl: 'to top left'};
const SIDES: Record<string, string[]> = {'': [''], x: ['-left', '-right'], y: ['-top', '-bottom'], t: ['-top'], r: ['-right'], b: ['-bottom'], l: ['-left'], s: ['-inline-start'], e: ['-inline-end']};
const CORNERS: Record<string, string[]> = {t: ['top-left', 'top-right'], r: ['top-right', 'bottom-right'], b: ['bottom-right', 'bottom-left'], l: ['top-left', 'bottom-left'], tl: ['top-left'], tr: ['top-right'], br: ['bottom-right'], bl: ['bottom-left'], s: ['start-start', 'end-start'], e: ['start-end', 'end-end']};

const round = (value: number) => Number(value.toFixed(4));
const arbitrary = (value: string) => /^\[(.+)\]$/.exec(value)?.[1]!.replace(/_/g, ' ');
const spacing = (value: string): string | undefined => value === 'px' ? '1px' : value === '0' ? '0px' : /^\d+(\.\d+)?$/.test(value) ? `${round(Number(value) * 0.25)}rem` : arbitrary(value);
const fraction = (value: string) => { const match = /^(\d+)\/(\d+)$/.exec(value); return match ? `${round(Number(match[1]) / Number(match[2]) * 100)}%` : undefined; };
const negate = (value: string | undefined, isNegative: boolean) => value === undefined || !isNegative ? value : value === '0px' || value === '0' ? value : `calc(${value} * -1)`;
function size(value: string, axis: 'w' | 'h'): string | undefined {
  const named: Record<string, string> = {full: '100%', screen: axis === 'w' ? '100vw' : '100vh', svh: '100svh', dvh: '100dvh', lvh: '100lvh', svw: '100svw', dvw: '100dvw', min: 'min-content', max: 'max-content', fit: 'fit-content', auto: 'auto'};
  return named[value] ?? fraction(value) ?? spacing(value);
}
function color(value: string): string | undefined {
  const [name, alpha] = value.startsWith('[') ? [value, undefined] : value.split('/') as [string, string | undefined];
  const base: Record<string, string> = {white: '#fff', black: '#000', transparent: 'transparent', current: 'currentColor', inherit: 'inherit'};
  let found = base[name] ?? (THEME_COLORS.has(name) ? `var(--${name === 'card' ? 'surface-primary' : name === 'card-foreground' ? 'foreground' : name})` : undefined);
  if (!found) {
    const match = /^([a-z]+)-(\d{2,3})$/.exec(name);
    const hue = match && PALETTE[match[1]!], shade = match && SHADES[match[2]!];
    if (hue && shade) found = `oklch(${shade[0]}% ${round(hue[1] * shade[1])} ${hue[0]})`;
  }
  if (!found) {
    const raw = arbitrary(name);
    if (raw && (/^#|^(rgb|hsl|oklch|oklab|lab|lch|color|var)\(/.test(raw))) found = raw;
  }
  if (!found) return undefined;
  if (!alpha) return found;
  const percent = /^\d+$/.test(alpha) ? `${alpha}%` : arbitrary(alpha);
  return percent ? `color-mix(in oklab, ${found} ${percent}, transparent)` : undefined;
}
const isLength = (value: string) => /^\d|^\[\d|^\[(calc|clamp|min|max|var)\(/.test(value) || value === 'px';

type Made = {decls: string; rank?: number; select?: (selector: string) => string};
/** A utility's declarations, or nothing for a name that is not one. */
function utility(name: string, isNegative: boolean): Made | undefined {
  if (name in STATIC) return {decls: STATIC[name]!};
  const [head, ...restParts] = name.split('-');
  const rest = restParts.join('-');
  const space = (value: string) => negate(spacing(value) ?? (value === 'auto' ? 'auto' : undefined), isNegative);
  // Spacing: padding, margin, gap, space-between, inset.
  const box = /^(p|m)([xytrblse]?)$/.exec(head!);
  if (box && rest) {
    const value = space(rest);
    if (value === undefined || (box[1] === 'p' && value === 'auto')) return undefined;
    const property = box[1] === 'p' ? 'padding' : 'margin';
    return {decls: SIDES[box[2]!]!.map(side => `${property}${side}:${value}`).join(';'), rank: box[2] ? (box[2] === 'x' || box[2] === 'y' ? 1 : 2) : 0};
  }
  if (head === 'gap') {
    const [axis, value] = rest.startsWith('x-') ? ['column-gap', rest.slice(2)] : rest.startsWith('y-') ? ['row-gap', rest.slice(2)] : ['gap', rest];
    const found = spacing(value);
    return found ? {decls: `${axis}:${found}`, rank: axis === 'gap' ? 0 : 1} : undefined;
  }
  if (head === 'space' && /^[xy]-/.test(rest)) {
    const value = negate(spacing(rest.slice(2)), isNegative);
    if (!value) return undefined;
    return {decls: rest[0] === 'x' ? `margin-inline-end:${value}` : `margin-block-end:${value}`, select: selector => `${selector}>:not(:last-child)`};
  }
  if (head === 'divide' && /^[xy](-|$)/.test(rest)) {
    const width = rest.length === 1 ? '1px' : spacing(rest.slice(2)) && `${rest.slice(2)}px`;
    return width ? {decls: rest[0] === 'x' ? `border-inline-end-width:${width};border-inline-end-style:solid` : `border-bottom-width:${width};border-bottom-style:solid`, select: selector => `${selector}>:not(:last-child)`} : undefined;
  }
  if (head === 'divide' && color(rest)) return {decls: `border-color:${color(rest)}`, select: selector => `${selector}>:not(:last-child)`};
  const inset: Record<string, string[]> = {inset: ['inset'], 'inset-x': ['left', 'right'], 'inset-y': ['top', 'bottom'], top: ['top'], right: ['right'], bottom: ['bottom'], left: ['left'], start: ['inset-inline-start'], end: ['inset-inline-end']};
  const insetKey = rest.startsWith('x-') || rest.startsWith('y-') ? `${head}-${rest[0]}` : head!;
  if (inset[insetKey] && (head === 'inset' || rest)) {
    const value = rest.replace(/^[xy]-/, '');
    const found = negate(value === 'auto' ? 'auto' : value === 'full' ? '100%' : fraction(value) ?? spacing(value), isNegative);
    return found ? {decls: inset[insetKey]!.map(property => `${property}:${found}`).join(';'), rank: insetKey === 'inset' ? 0 : 1} : undefined;
  }
  // Sizing.
  const sizing: Record<string, [string[], 'w' | 'h']> = {w: [['width'], 'w'], h: [['height'], 'h'], size: [['width', 'height'], 'w'], 'min-w': [['min-width'], 'w'], 'min-h': [['min-height'], 'h'], 'max-w': [['max-width'], 'w'], 'max-h': [['max-height'], 'h']};
  const sizeKey = (head === 'min' || head === 'max') ? `${head}-${restParts[0]}` : head!;
  if (sizing[sizeKey]) {
    const value = sizeKey === head ? rest : restParts.slice(1).join('-');
    const [properties, axis] = sizing[sizeKey]!;
    const found = (sizeKey === 'max-w' ? MAX_WIDTHS[value] : undefined) ?? (value === 'none' ? 'none' : size(value, axis));
    return found ? {decls: properties.map(property => `${property}:${found}`).join(';')} : undefined;
  }
  if (head === 'basis') { const found = size(rest, 'w'); return found ? {decls: `flex-basis:${found}`} : undefined; }
  // Type.
  if (head === 'text') {
    if (TEXT_SIZES[rest]) return {decls: `font-size:${TEXT_SIZES[rest]![0]};line-height:${TEXT_SIZES[rest]![1]}`};
    if (rest.startsWith('[') && isLength(rest)) return {decls: `font-size:${arbitrary(rest)}`};
    const found = color(rest);
    return found ? {decls: `color:${found}`} : undefined;
  }
  if (head === 'font' && FONT_WEIGHTS[rest]) return {decls: `font-weight:${FONT_WEIGHTS[rest]}`};
  if (head === 'leading') { const found = LEADING[rest] ?? spacing(rest); return found ? {decls: `line-height:${found}`, rank: 1} : undefined; }
  if (head === 'tracking') { const found = TRACKING[rest] ?? arbitrary(rest); return found ? {decls: `letter-spacing:${found}`} : undefined; }
  if (head === 'line' && restParts[0] === 'clamp' && /^\d+$/.test(restParts[1] ?? '')) return {decls: `overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:${restParts[1]}`};
  if (head === 'decoration') { const found = color(rest); return found ? {decls: `text-decoration-color:${found}`} : /^\d$/.test(rest) ? {decls: `text-decoration-thickness:${rest}px`} : undefined; }
  if (head === 'underline' && restParts[0] === 'offset') return {decls: `text-underline-offset:${restParts[1]}px`};
  // Colors and backgrounds.
  if (head === 'bg') {
    if (restParts[0] === 'gradient' && restParts[1] === 'to' && GRADIENT_SIDES[restParts[2]!]) return {decls: `background-image:linear-gradient(${GRADIENT_SIDES[restParts[2]!]}, var(--tw-gradient-stops))`};
    if (restParts[0] === 'linear' && restParts[1] === 'to' && GRADIENT_SIDES[restParts[2]!]) return {decls: `background-image:linear-gradient(${GRADIENT_SIDES[restParts[2]!]}, var(--tw-gradient-stops))`};
    const found = color(rest);
    return found ? {decls: `background-color:${found}`} : rest.startsWith('[url(') ? {decls: `background-image:${arbitrary(rest)}`} : undefined;
  }
  if (head === 'from' || head === 'via' || head === 'to') {
    const found = color(rest);
    if (!found) return undefined;
    const stops = 'var(--tw-gradient-from, transparent), var(--tw-gradient-via, var(--tw-gradient-from, transparent)), var(--tw-gradient-to, transparent)';
    return {decls: `--tw-gradient-${head}:${found};--tw-gradient-stops:${stops}`, rank: head === 'from' ? 0 : head === 'via' ? 1 : 2};
  }
  for (const [prefix, property] of [['fill', 'fill'], ['stroke', 'stroke'], ['accent', 'accent-color'], ['caret', 'caret-color'], ['placeholder', 'color'], ['outline', 'outline-color']] as const) {
    if (head !== prefix) continue;
    if (prefix === 'stroke' && /^\d+$/.test(rest)) return {decls: `stroke-width:${rest}`};
    if (prefix === 'outline' && /^\d+$/.test(rest)) return {decls: `outline-width:${rest}px;outline-style:solid`};
    if (prefix === 'outline' && restParts[0] === 'offset') return {decls: `outline-offset:${restParts[1]}px`};
    const found = color(rest);
    if (found) return {decls: `${property}:${found}`, ...(prefix === 'placeholder' ? {select: (selector: string) => `${selector}::placeholder`} : {})};
  }
  // Borders and corners.
  if (head === 'border') {
    const side = /^([xytrblse])(?:-(.*))?$/.exec(rest);
    const value = side ? side[2] ?? '' : rest;
    const sides = SIDES[side ? side[1]! : '']!;
    if (value === '' || isLength(value)) {
      const width = value === '' ? '1px' : /^\d+$/.test(value) ? `${value}px` : arbitrary(value) ?? '1px';
      return {decls: sides.map(each => `border${each}-width:${width}`).join(';'), rank: side ? (side[1] === 'x' || side[1] === 'y' ? 1 : 2) : 0};
    }
    const found = color(value);
    return found ? {decls: sides.map(each => `border${each}-color:${found}`).join(';'), rank: side ? 2 : 0} : undefined;
  }
  if (head === 'rounded') {
    const corner = /^(tl|tr|br|bl|t|r|b|l|s|e)(?:-(.*))?$/.exec(rest);
    const value = corner ? corner[2] ?? '' : rest;
    const radius = RADII[value] ?? arbitrary(value);
    if (radius === undefined) return undefined;
    return corner ? {decls: CORNERS[corner[1]!]!.map(each => `border-${each}-radius:${radius}`).join(';'), rank: 1} : {decls: `border-radius:${radius}`};
  }
  // Effects.
  if (head === 'shadow') {
    if (rest in SHADOWS) return {decls: `--tw-shadow:${SHADOWS[rest]};${SHADOW_STACK}`};
    const found = color(rest);
    return found ? {decls: `--tw-shadow-color:${found}`} : undefined;
  }
  if (name === 'shadow') return {decls: `--tw-shadow:${SHADOWS['']};${SHADOW_STACK}`};
  if (head === 'ring') {
    if (rest === '' || /^\d+$/.test(rest)) return {decls: `--tw-ring:0 0 0 ${rest === '' ? 3 : rest}px var(--tw-ring-color, color-mix(in oklab, var(--ring, #3b82f6) 50%, transparent));${SHADOW_STACK}`};
    if (restParts[0] === 'offset') return undefined;
    const found = color(rest);
    return found ? {decls: `--tw-ring-color:${found}`} : undefined;
  }
  if (head === 'opacity' && /^\d+$/.test(rest)) return {decls: `opacity:${Number(rest) / 100}`};
  if (head === 'blur' && rest in BLURS) return {decls: `filter:blur(${BLURS[rest]})`};
  if (name === 'blur') return {decls: `filter:blur(${BLURS['']})`};
  if (head === 'backdrop' && restParts[0] === 'blur') { const found = BLURS[restParts.slice(1).join('-')]; return found ? {decls: `-webkit-backdrop-filter:blur(${found});backdrop-filter:blur(${found})`} : undefined; }
  if (head === 'transition') { const found = TRANSITIONS[rest]; return found ? {decls: `transition-property:${found};transition-timing-function:cubic-bezier(0.4, 0, 0.2, 1);transition-duration:150ms`} : rest === 'none' ? {decls: 'transition-property:none'} : undefined; }
  if (name === 'transition') return {decls: `transition-property:${TRANSITIONS['']};transition-timing-function:cubic-bezier(0.4, 0, 0.2, 1);transition-duration:150ms`};
  if ((head === 'duration' || head === 'delay') && /^\d+$/.test(rest)) return {decls: `transition-${head === 'duration' ? 'duration' : 'delay'}:${rest}ms`, rank: 1};
  if (head === 'ease' && EASE[rest]) return {decls: `transition-timing-function:${EASE[rest]}`, rank: 1};
  if (head === 'animate' && ANIMATIONS[rest]) return {decls: `animation:${ANIMATIONS[rest]}`};
  // Transforms.
  if (head === 'scale') {
    const axis = /^[xy]-/.test(rest) ? rest[0] : '';
    const value = axis ? rest.slice(2) : rest;
    if (!/^\d+$/.test(value)) return undefined;
    const amount = `${(isNegative ? -1 : 1) * Number(value) / 100}`;
    return {decls: axis === 'x' ? `--tw-scale-x:${amount};scale:var(--tw-scale-x) var(--tw-scale-y, 1)` : axis === 'y' ? `--tw-scale-y:${amount};scale:var(--tw-scale-x, 1) var(--tw-scale-y)` : `scale:${amount}`};
  }
  if (head === 'rotate') { const value = /^\d+$/.test(rest) ? `${rest}deg` : arbitrary(rest); return value ? {decls: `rotate:${isNegative ? `calc(${value} * -1)` : value}`} : undefined; }
  if (head === 'translate' && /^[xy]-/.test(rest)) {
    const value = rest.slice(2);
    const found = negate(value === 'full' ? '100%' : fraction(value) ?? spacing(value), isNegative);
    if (!found) return undefined;
    return {decls: `--tw-translate-${rest[0]}:${found};translate:var(--tw-translate-x, 0) var(--tw-translate-y, 0)`};
  }
  // Grid, order and stacking.
  if (head === 'grid' && (restParts[0] === 'cols' || restParts[0] === 'rows')) {
    const value = restParts.slice(1).join('-');
    const property = restParts[0] === 'cols' ? 'grid-template-columns' : 'grid-template-rows';
    return /^\d+$/.test(value) ? {decls: `${property}:repeat(${value}, minmax(0, 1fr))`} : value === 'none' ? {decls: `${property}:none`} : arbitrary(value) ? {decls: `${property}:${arbitrary(value)}`} : undefined;
  }
  if ((head === 'col' || head === 'row') && restParts[0] === 'span') {
    const value = restParts[1];
    const property = head === 'col' ? 'grid-column' : 'grid-row';
    return value === 'full' ? {decls: `${property}:1 / -1`} : /^\d+$/.test(value ?? '') ? {decls: `${property}:span ${value} / span ${value}`} : undefined;
  }
  if ((head === 'col' || head === 'row') && (restParts[0] === 'start' || restParts[0] === 'end') && /^\d+$/.test(restParts[1] ?? '')) return {decls: `${head === 'col' ? 'grid-column' : 'grid-row'}-${restParts[0]}:${restParts[1]}`, rank: 1};
  if (head === 'auto' && (restParts[0] === 'cols' || restParts[0] === 'rows')) {
    const values: Record<string, string> = {auto: 'auto', min: 'min-content', max: 'max-content', fr: 'minmax(0, 1fr)'};
    const found = values[restParts[1] ?? ''];
    return found ? {decls: `grid-auto-${restParts[0] === 'cols' ? 'columns' : 'rows'}:${found}`} : undefined;
  }
  if (head === 'order') { const value = rest === 'first' ? '-9999' : rest === 'last' ? '9999' : rest === 'none' ? '0' : /^\d+$/.test(rest) ? `${isNegative ? '-' : ''}${rest}` : undefined; return value ? {decls: `order:${value}`} : undefined; }
  if (head === 'z') { const value = rest === 'auto' ? 'auto' : /^\d+$/.test(rest) ? `${isNegative ? '-' : ''}${rest}` : arbitrary(rest); return value ? {decls: `z-index:${value}`} : undefined; }
  if (head === 'columns' && /^\d+$/.test(rest)) return {decls: `columns:${rest}`};
  if (head === 'overflow') {
    const axis = /^[xy]-/.test(rest) ? `-${rest[0]}` : '';
    const value = axis ? rest.slice(2) : rest;
    return ['auto', 'hidden', 'scroll', 'visible', 'clip'].includes(value) ? {decls: `overflow${axis}:${value}`, rank: axis ? 1 : 0} : undefined;
  }
  if (head === 'aspect' && arbitrary(rest)) return {decls: `aspect-ratio:${arbitrary(rest)}`};
  return undefined;
}

const escapeClass = (name: string) => name.replace(/^(\d)/, character => `\\3${character} `).replace(/[^\w-]/g, character => `\\${character}`);

/** The CSS for every Tailwind class the source names: utilities with their variants (states, dark, breakpoints, group). */
export function tailwindCss(source: string): string {
  const rules: {css: string; order: number}[] = [];
  let hasAnimation = false;
  const seen = new Set<string>();
  for (const candidate of source.split(/[\s"'`{}<>=;\\]+/)) {
    if (!candidate || candidate.length > 160 || seen.has(candidate)) continue;
    seen.add(candidate);
    const parts = candidate.split(/:(?![^[]*\])/);
    let base = parts.pop()!;
    const isImportant = base.startsWith('!') || base.endsWith('!');
    base = base.replace(/^!|!$/g, '');
    const isNegative = base.startsWith('-');
    const made = utility(isNegative ? base.slice(1) : base, isNegative);
    if (!made) continue;
    let selector = `.${escapeClass(candidate)}`;
    let media = '', mediaOrder = 0, variantOrder = 0, isValid = true;
    for (const variant of parts) {
      if (PSEUDO[variant]) { selector += PSEUDO[variant]; variantOrder = Math.max(variantOrder, 1); }
      else if (variant.startsWith('group-') && PSEUDO[variant.slice(6)]) { selector = `.group${PSEUDO[variant.slice(6)]} ${selector}`; variantOrder = Math.max(variantOrder, 1); }
      else if (variant.startsWith('peer-') && PSEUDO[variant.slice(5)]) { selector = `.peer${PSEUDO[variant.slice(5)]} ~ ${selector}`; variantOrder = Math.max(variantOrder, 1); }
      else if (variant === 'dark') { media += '@media (prefers-color-scheme: dark){'; variantOrder = Math.max(variantOrder, 2); }
      else if (variant === 'motion-safe' || variant === 'motion-reduce') media += `@media (prefers-reduced-motion: ${variant === 'motion-safe' ? 'no-preference' : 'reduce'}){`;
      else if (variant === 'print') media += '@media print{';
      else if (BREAKPOINTS[variant]) { media += `@media (min-width: ${BREAKPOINTS[variant]}px){`; mediaOrder = Math.max(mediaOrder, BREAKPOINTS[variant]!); }
      else if (variant.startsWith('max-') && BREAKPOINTS[variant.slice(4)]) media += `@media (max-width: ${BREAKPOINTS[variant.slice(4)]! - 0.02}px){`;
      else { isValid = false; break; }
    }
    if (!isValid || !made.decls) continue;
    if (made.decls.includes('aux-')) hasAnimation = true;
    const decls = isImportant ? made.decls.split(';').map(decl => `${decl} !important`).join(';') : made.decls;
    const rule = `${made.select ? made.select(selector) : selector}{${decls}}`;
    rules.push({css: media + rule + '}'.repeat((media.match(/\{/g) ?? []).length), order: mediaOrder * 100 + variantOrder * 10 + (made.rank ?? 0)});
  }
  return (hasAnimation ? KEYFRAMES : '') + rules.sort((a, b) => a.order - b.order).map(rule => rule.css).join('\n');
}

const PREFLIGHT = `*,::before,::after{box-sizing:border-box;border:0 solid var(--border, #e5e7eb);margin:0;padding:0}
html{line-height:1.5;-webkit-text-size-adjust:100%;tab-size:4;scrollbar-width:auto}
html::-webkit-scrollbar,body::-webkit-scrollbar{display:initial}
h1,h2,h3,h4,h5,h6{font-size:inherit;font-weight:inherit}
a{color:inherit;text-decoration:inherit}
b,strong{font-weight:bolder}
img,svg,video,canvas,audio,iframe,embed,object{display:block;vertical-align:middle}
img,video{max-width:100%;height:auto}
button,input,select,optgroup,textarea{font:inherit;color:inherit;letter-spacing:inherit;background-color:transparent;border-radius:0}
button,[role=button]{cursor:pointer}
:disabled{cursor:default}
ol,ul,menu{list-style:none}
table{border-collapse:collapse;text-indent:0;border-color:inherit}
textarea{resize:vertical}
input::placeholder,textarea::placeholder{opacity:1;color:color-mix(in oklab,currentColor 50%,transparent)}
[hidden]:where(:not([hidden=until-found])){display:none!important}`;

// ---- The documents

const FILL = 'html, body { height: 100%; } body { overflow: auto; }';

/** The document a kind's content is drawn as, prepared for the visual frame with the chat's theme and the error reporter. */
export function buildCanvasDocument(kind: CanvasKind, content: string, variables: Record<string, string>, scheme: Scheme): string {
  switch (kind) {
    case 'html':
      return withReporter(content, variables, scheme);
    case 'svg':
      return withReporter(`<!doctype html><html><head><style>${FILL} body { display: grid; place-items: center; padding: 16px; box-sizing: border-box; } body > svg { display: block; max-width: 100%; max-height: 100%; width: auto; height: auto; color: var(--foreground); }</style></head><body>${content.replace(/^\s*<\?xml[^>]*>\s*/i, '')}</body></html>`, variables, scheme);
    case 'markdown':
      return withReporter(`<!doctype html><html><head><style>${PROSE}</style></head><body>${markdownHtml(content)}</body></html>`, variables, scheme);
    case 'react': {
      let script: string;
      try {
        const code = compileReact(content);
        script = `(function(){var aux=window.__auxCanvas;try{aux.mount(new Function('__aux','const {React: __React, h: __h, Fragment: __Fragment, lucide: __lucide, module: __module} = __aux;\\n'+${scriptJson(code)})(aux))}catch(error){aux.report(error)}})()`;
      } catch (failure) {
        script = `window.__auxCanvasError(${scriptJson(failure instanceof Error ? `${failure.name}: ${failure.message}` : String(failure))})`;
      }
      return withReporter(`<!doctype html><html><head><style>${PREFLIGHT}\n${tailwindCss(content)}</style></head><body><div id="root"></div><script>(${canvasRuntime.toString()})()</script><script>${script}</script></body></html>`, variables, scheme);
    }
  }
}
