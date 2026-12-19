// Markdown as the terminal shows a reply: headings in bold, emphasis and code inline, lists with hanging indents,
// quotes dimmed, tables in aligned columns and code in its own wash. No frames and no rules: space separates blocks.
import {textWidth, wrapSpans} from './ansi.mjs';
import {diffLineStyle} from './diff.mjs';

const INLINE = /(`+)([\s\S]*?[^`])\1(?!`)|\*\*(?=\S)([\s\S]*?\S)\*\*|__(?=\S)([\s\S]*?\S)__|~~(?=\S)([\s\S]*?\S)~~|\*(?=[^\s*])([\s\S]*?[^\s*])\*|(?<![\w])_(?=[^\s_])([\s\S]*?[^\s_])_(?![\w])|\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|<(https?:\/\/[^>\s]+)>/g;

const join = (...styles) => styles.filter(Boolean).join(' ');

/** The spans of one line of inline Markdown, each in `base` plus its own emphasis. */
export function inlineSpans(text, base = '') {
  const spans = [];
  let at = 0;
  for (const match of text.matchAll(INLINE)) {
    if (match.index > at) spans.push([text.slice(at, match.index), base]);
    const [, ticks, code, bold, bold2, strike, italic, italic2, label, url, auto] = match;
    if (ticks) spans.push([code.replace(/^ (.*) $/, '$1'), join(base, 'inlineCode')]);
    else if (bold ?? bold2) spans.push(...inlineSpans(bold ?? bold2, join(base, 'bold')));
    else if (strike) spans.push(...inlineSpans(strike, join(base, 'strike')));
    else if (italic ?? italic2) spans.push(...inlineSpans(italic ?? italic2, join(base, 'italic')));
    else if (label) {
      spans.push(...inlineSpans(label, join(base, 'underline')));
      if (url !== label && !url.startsWith('#')) spans.push([` (${url})`, join(base, 'dim')]);
    } else if (auto) spans.push([auto, join(base, 'underline')]);
    at = match.index + match[0].length;
  }
  if (at < text.length) spans.push([text.slice(at), base]);
  return spans;
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
// A line that is only bold ("**What changed**"): a heading, as a reply writes one.
const BOLD_LINE = /^\s{0,3}\*\*[^*]+\*\*:?\s*$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(\[[ xX]\]\s+)?(.*)$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const cells = line => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, '|'));

/**
 * The lines of `text` as Markdown at `width` columns, each starting with `indent`. `style` is laid under everything (a
 * quote's dim). Fenced code keeps its lines; a fence marked diff is drawn as one.
 */
export function renderMarkdown(text, width, theme, {indent = '', style = ''} = {}) {
  const source = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  const gap = () => { if (out.length && out.at(-1) !== '') out.push(''); };
  const paragraph = [];
  const endParagraph = () => {
    if (!paragraph.length) return;
    gap();
    out.push(...wrapSpans(inlineSpans(paragraph.join(' '), style), width, theme, {indent}));
    paragraph.length = 0;
  };
  for (let index = 0; index < source.length; index++) {
    const line = source[index];
    const fence = FENCE.exec(line);
    if (fence) {
      endParagraph();
      const close = new RegExp(`^\\s{0,3}${fence[1][0]}{${fence[1].length},}\\s*$`), code = [];
      while (++index < source.length && !close.test(source[index])) code.push(source[index]);
      gap();
      const language = fence[2].toLowerCase();
      const diff = language === 'diff' || language === 'patch';
      if (language && !diff) out.push(`${indent}${theme.paint(language, 'dim')}`);
      const room = Math.max(10, width - textWidth(indent) - 2);
      for (const row of code.length ? code : ['']) {
        const lineStyle = diff ? diffLineStyle(row) : 'code';
        const pieces = wrapSpans([[row.replace(/\t/g, '  ') || ' ', lineStyle]], room + 2, theme, {indent: '', hard: true});
        for (const piece of pieces) {
          // The pad carries the code's wash to the edge; with no wash it would only be trailing spaces.
          const row = `${indent}${theme.paint('  ', lineStyle)}${piece}`;
          out.push(theme.washes ? `${row}${theme.paint(' '.repeat(Math.max(0, room - textWidth(piece))), lineStyle)}` : row.trimEnd());
        }
      }
      continue;
    }
    if (!line.trim()) { endParagraph(); continue; }
    const heading = HEADING.exec(line);
    if (heading || BOLD_LINE.test(line)) {
      endParagraph();
      gap();
      out.push(...wrapSpans(heading ? inlineSpans(heading[2], join(style, 'bold')) : inlineSpans(line.trim(), style), width, theme, {indent}));
      continue;
    }
    if (RULE.test(line)) { endParagraph(); gap(); continue; }
    if (QUOTE.test(line)) {
      endParagraph();
      const quoted = [];
      for (; index < source.length && QUOTE.test(source[index]); index++) quoted.push(source[index].replace(QUOTE, ''));
      index--;
      gap();
      out.push(...renderMarkdown(quoted.join('\n'), width, theme, {indent: `${indent}  `, style: join(style, 'dim')}).filter((row, at, all) => row || (at > 0 && at < all.length - 1)));
      continue;
    }
    if (line.includes('|') && TABLE_RULE.test(source[index + 1] ?? '')) {
      endParagraph();
      const rows = [cells(line)];
      for (index += 2; index < source.length && source[index].includes('|') && source[index].trim(); index++) rows.push(cells(source[index]));
      index--;
      gap();
      out.push(...table(rows, width, theme, indent, style));
      continue;
    }
    const item = ITEM.exec(line);
    if (item) {
      endParagraph();
      if (out.length && out.at(-1) !== '' && !/^\s*([-*+]|\d{1,9}[.)])\s/.test(source[index - 1] ?? '') && !(source[index - 1] ?? '').startsWith(' ')) out.push('');
      const depth = Math.floor(item[1].replace(/\t/g, '  ').length / 2);
      const ordered = /\d/.test(item[2]);
      const marker = item[3] ? (/x/i.test(item[3]) ? '✓' : '○') : ordered ? item[2].replace(')', '.') : '•';
      let body = item[4];
      // Lines that carry on the item: indented, and not an item or block of their own.
      while (index + 1 < source.length && /^\s{2,}\S/.test(source[index + 1]) && !ITEM.test(source[index + 1]) && !FENCE.test(source[index + 1])) body += ` ${source[++index].trim()}`;
      const lead = `${indent}${'  '.repeat(depth)}`;
      const first = `${lead}${theme.paint(marker, ordered ? style : join(style, 'dim'))} `;
      out.push(...wrapSpans(inlineSpans(body, style), width, theme, {indent: first, hang: `${lead}${' '.repeat(textWidth(marker) + 1)}`}));
      continue;
    }
    paragraph.push(line.trim());
  }
  endParagraph();
  while (out.at(-1) === '') out.pop();
  return out;
}

/** A table as aligned columns, the header in bold; one too wide for the screen is drawn row by row instead. */
function table(rows, width, theme, indent, style) {
  const columns = Math.max(...rows.map(row => row.length));
  const sizes = Array.from({length: columns}, (_, column) => Math.max(...rows.map(row => textWidth(row[column] ?? ''))));
  const total = sizes.reduce((sum, size) => sum + size, 0) + (columns - 1) * 3 + textWidth(indent);
  if (total <= width) {
    return rows.map((row, at) => indent + sizes.map((size, column) => {
      const cell = row[column] ?? '';
      const padded = cell + ' '.repeat(size - textWidth(cell));
      return at === 0 ? theme.paint(padded, join(style, 'bold')) : wrapSpans(inlineSpans(padded, style), Infinity, theme)[0];
    }).join('   ').replace(/\s+$/, ''));
  }
  const [head, ...body] = rows, lines = [];
  for (const row of body) {
    if (lines.length) lines.push('');
    row.forEach((cell, column) => lines.push(...wrapSpans([[`${head[column] ?? ''}  `, join(style, 'dim')], ...inlineSpans(cell, style)], width, theme, {indent, hang: `${indent}  `})));
  }
  return lines;
}
