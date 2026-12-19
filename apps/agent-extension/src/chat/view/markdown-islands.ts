import {RenderCache, renderBudget} from './render-cache.ts';
// Static HTML & KaTeX block renderer + 200-entry LRU cache for settled Markdown prose and math islands.
// Isomorphic: runs identically in the Markdown Web Worker, main thread, and Node/SSR tests.
import katex from 'katex';
import {inlineCodeKind} from './inline-code-kind.ts';
import type {PatchmarkBlock} from './patchmark-stream.ts';

export const MARKDOWN_HTML_CACHE_MAX = 200;

export type BlockIslandRoute = 'static-html' | 'code' | 'mermaid' | 'visual' | 'draft' | 'math' | 'react';

/** Decides whether a block renders as a cached static HTML island or mounts a dedicated interactive React island. */
export function classifyBlockIsland(block: PatchmarkBlock, isStreamingTail: boolean): BlockIslandRoute {
  if (block.kind === 'mermaid') return 'mermaid';
  if (block.kind === 'visual') return 'visual';
  if (block.kind === 'draft') return 'draft';
  if (block.kind === 'code') return 'code';
  if (block.kind === 'math') return 'math';
  if (block.kind === 'table') return 'react';
  // Keep the active streaming tail and blocks with interactive elements (citations, links, images, file paths, footnote refs) in React.
  if (isStreamingTail || block.interactive) return 'react';
  return 'static-html';
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Renders LaTeX math with KaTeX safely (`trust: false`, never throws on partial/invalid TeX). */
export function renderMathHtml(tex: string, displayMode: boolean): string {
  try {
    return katex.renderToString(tex, {
      displayMode,
      throwOnError: false,
      strict: false,
      trust: false,
      output: 'htmlAndMathml',
    });
  } catch {
    return `<code class="chat-math__fallback">${escapeHtml(tex)}</code>`;
  }
}

const INLINE_CODE_CLASS = 'rounded bg-muted px-1.5 py-0.5 font-mono text-sm';

/** Renders inline Markdown formatting (inline code, inline $math$, strong, em, del) to safe HTML. */
function renderInline(source: string): string {
  const placeholders: string[] = [];
  const stash = (html: string) => {
    const id = placeholders.length;
    placeholders.push(html);
    return `\u0000${id}\u0000`;
  };

  // 1. Inline code spans (preserve literal contents, including `$` and `*`)
  let text = source.replace(/(`+)([^`]+?)\1/g, (_match, _ticks: string, body: string) => {
    const trimmed = body.length >= 2 && body.startsWith(' ') && body.endsWith(' ') && body.trim() ? body.slice(1, -1) : body;
    const kind = inlineCodeKind(trimmed);
    const kindAttr = kind ? ` data-inline-code-kind="${kind}"` : '';
    return stash(`<code class="${INLINE_CODE_CLASS}" data-streamdown="inline-code"${kindAttr}>${escapeHtml(trimmed)}</code>`);
  });

  // 2. Inline KaTeX math ($...$) and inline display math ($$...$$)
  text = text.replace(/\$\$(.+?)\$\$/g, (_match, expr: string) =>
    stash(`<span class="chat-math chat-math--display" data-math="display">${renderMathHtml(expr.trim(), true)}</span>`),
  );
  text = text.replace(/(^|[^\\$])\$(?!\s)((?:[^$\n]|\\\$)+?)(?<!\s)\$(?![\d$])/g, (_match, before: string, expr: string) =>
    `${before}${stash(`<span class="chat-math chat-math--inline" data-math="inline">${renderMathHtml(expr.replace(/\\\$/g, '$'), false)}</span>`)}`,
  );

  // 3. Escape all remaining raw HTML characters
  text = escapeHtml(text);

  // 4. Escaped punctuation (\*, \_, \$, etc.)
  text = text.replace(/\\([\\`*_{}[\]()#+\-.!$~])/g, '$1');

  // 5. Bold + italic, bold, italic, strikethrough
  text = text.replace(/\*\*\*(.+?)\*\*\*/g, '<strong data-streamdown="strong"><em>$1</em></strong>');
  text = text.replace(/\*\*(.+?)\*\*/g, '<strong data-streamdown="strong">$1</strong>');
  text = text.replace(/(^|[\s(])__(.+?)__(?=[\s.,;:!?)]|$)/g, '$1<strong data-streamdown="strong">$2</strong>');
  text = text.replace(/(?<!\*)\*(?!\s)(.+?)(?<!\s)\*(?!\*)/g, '<em>$1</em>');
  text = text.replace(/(^|[\s(])_(?!\s)(.+?)(?<!\s)_(?=[\s.,;:!?)]|$)/g, '$1<em>$2</em>');
  text = text.replace(/~~(.+?)~~/g, '<del>$1</del>');

  // 6. Hard line breaks (two trailing spaces or backslash before newline)
  text = text.replace(/(?: {2,}|\\)\n/g, '<br/>').replace(/\n/g, '\n');

  // 7. Restore stashed inline code & KaTeX fragments
  return text.replace(/\u0000(\d+)\u0000/g, (_match, index: string) => placeholders[Number(index)] ?? '');
}

const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*#*$/;
const HR_RE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const UL_ITEM_RE = /^( *)([-*+])[ \t]+(.*)$/;
const OL_ITEM_RE = /^( *)(\d+)[.)][ \t]+(.*)$/;

function renderList(lines: readonly string[]): string {
  const firstOl = OL_ITEM_RE.exec(lines[0]!);
  const ordered = !!firstOl;
  const tag = ordered ? 'ol' : 'ul';
  const attr = ordered ? 'ordered-list' : 'unordered-list';
  const startAttr = ordered && firstOl && Number(firstOl[2]) !== 1 ? ` start="${Number(firstOl[2])}"` : '';

  const items: string[] = [];
  let current: string[] = [];
  const baseIndent = (ordered ? firstOl?.[1] : UL_ITEM_RE.exec(lines[0]!)?.[1])?.length ?? 0;

  const flushItem = () => {
    if (!current.length) return;
    // Detect nested list lines inside an item
    const parts: string[] = [];
    let i = 0;
    while (i < current.length) {
      const line = current[i]!;
      if (UL_ITEM_RE.test(line) || OL_ITEM_RE.test(line)) {
        const sub: string[] = [];
        while (i < current.length && (UL_ITEM_RE.test(current[i]!) || OL_ITEM_RE.test(current[i]!) || current[i]!.startsWith('  ') || current[i] === '')) {
          if (current[i] !== '') sub.push(current[i]!);
          i++;
        }
        parts.push(renderList(sub));
      } else {
        const para: string[] = [];
        while (i < current.length && current[i] !== '' && !UL_ITEM_RE.test(current[i]!) && !OL_ITEM_RE.test(current[i]!)) {
          para.push(current[i]!);
          i++;
        }
        if (para.length) parts.push(`<p data-streamdown="paragraph">${renderInline(para.join('\n'))}</p>`);
        while (i < current.length && current[i] === '') i++;
      }
    }
    const inner = parts.length === 1 && parts[0]!.startsWith('<p ') && !current.includes('')
      ? parts[0]!.slice(parts[0]!.indexOf('>') + 1, -4)
      : parts.join('');
    items.push(`<li data-streamdown="list-item">${inner}</li>`);
    current = [];
  };

  for (const line of lines) {
    const match = ordered ? OL_ITEM_RE.exec(line) : UL_ITEM_RE.exec(line);
    if (match && match[1]!.length <= baseIndent + 1) {
      flushItem();
      current.push(match[3]!);
    } else if (line.trim() === '') {
      current.push('');
    } else {
      current.push(line.replace(new RegExp(`^ {1,${baseIndent + 2}}`), ''));
    }
  }
  flushItem();
  return `<${tag} data-streamdown="${attr}"${startAttr}>${items.join('')}</${tag}>`;
}

/** Renders a settled static prose or display-math block to Aux-styled sanitized HTML. */
export function renderStaticBlockHtml(block: Pick<PatchmarkBlock, 'kind' | 'raw' | 'math'>): string {
  if (block.kind === 'math') {
    const expr = block.math ?? block.raw.replace(/^ {0,3}\$\$\s*|\s*\$\$\s*$/g, '').trim();
    return `<div class="chat-math-block" data-math="display">${renderMathHtml(expr, true)}</div>`;
  }
  const trimmed = block.raw.trim();
  if (!trimmed) return '';
  const lines = trimmed.split(/\r?\n/);

  // Single-line ATX heading
  if (lines.length === 1) {
    const heading = HEADING_RE.exec(lines[0]!);
    if (heading) {
      const level = heading[1]!.length;
      return `<h${level} data-streamdown="heading-${level}">${renderInline(heading[2] ?? '')}</h${level}>`;
    }
    if (HR_RE.test(lines[0]!)) {
      return '<hr data-streamdown="horizontal-rule"/>';
    }
  }

  // Setext heading (paragraph followed by === or ---)
  if (lines.length >= 2 && /^ {0,3}(?:=+|-+)\s*$/.test(lines.at(-1)!)) {
    const level = lines.at(-1)!.trimStart().startsWith('=') ? 1 : 2;
    return `<h${level} data-streamdown="heading-${level}">${renderInline(lines.slice(0, -1).join('\n'))}</h${level}>`;
  }

  // Blockquote
  if (lines[0]!.trimStart().startsWith('>')) {
    const inner = lines.map(line => line.replace(/^ {0,3}> ?/, '')).join('\n');
    const innerParagraphs = inner.split(/\n{2,}/).filter(Boolean).map(p => `<p data-streamdown="paragraph">${renderInline(p)}</p>`).join('');
    return `<blockquote data-streamdown="blockquote">${innerParagraphs}</blockquote>`;
  }

  // Ordered or unordered list
  if (UL_ITEM_RE.test(lines[0]!) || OL_ITEM_RE.test(lines[0]!)) {
    return renderList(lines);
  }

  // Plain paragraph
  return `<p data-streamdown="paragraph">${renderInline(trimmed)}</p>`;
}

export class MarkdownHtmlCache<Value = string> extends RenderCache<Value> {
  constructor(maxEntries = MARKDOWN_HTML_CACHE_MAX, budget = renderBudget(8)) {
    super(maxEntries, budget, (key, value) => 2 * (key.length + (typeof value === 'string' ? value.length : 0)));
  }
}

export const staticHtmlCache = new MarkdownHtmlCache<string>(MARKDOWN_HTML_CACHE_MAX);

export function cachedStaticBlockHtml(block: Pick<PatchmarkBlock, 'kind' | 'raw' | 'math'>): string {
  const key = `${block.kind}\u0000${block.raw}`;
  const hit = staticHtmlCache.get(key);
  if (hit !== undefined) return hit;
  const html = renderStaticBlockHtml(block);
  staticHtmlCache.set(key, html);
  return html;
}
