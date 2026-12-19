// Zero-dependency incremental Markdown block splitter and healer (PatchmarkStream).
// Splits streaming replies into immutable settled blocks + one active tail block so settled blocks
// keep object identity across frames, footnotes never disable block memoization, and citation
// normalization only scans blocks that actually contain citation markers.
import {normalisedCitations} from '../citations.ts';
import {draftFence} from '../drafts/draft.ts';
import {inlineCodeKind} from './inline-code-kind.ts';
import {withoutMarkers} from './without-markers.ts';

export type PatchmarkBlockKind = 'prose' | 'code' | 'mermaid' | 'visual' | 'draft' | 'math' | 'table';

export type PatchmarkBlock = {
  readonly id: string;
  readonly kind: PatchmarkBlockKind;
  readonly raw: string;
  readonly settled: boolean;
  readonly start: number;
  readonly end: number;
  readonly language?: string;
  readonly code?: string;
  readonly math?: string;
  /** True when the block needs React islands (citations, links, images, file paths, tables, footnote refs, raw HTML). */
  readonly interactive: boolean;
  readonly hasCitations: boolean;
  readonly hasMath: boolean;
  readonly hasFootnoteRefs: boolean;
};

export type PatchmarkFootnote = {
  readonly id: string;
  readonly number: number;
  readonly body: string;
};

export type PatchmarkProjection = {
  readonly blocks: readonly PatchmarkBlock[];
  readonly footnotes: readonly PatchmarkFootnote[];
  readonly footnoteNumbers: Readonly<Record<string, number>>;
  readonly referenceDefinitions: Readonly<Record<string, string>>;
};

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/;
const MATH_OPEN = /^ {0,3}\$\$\s*$/;
const MATH_SINGLE = /^ {0,3}\$\$(.+?)\$\$\s*$/;
const FOOTNOTE_DEF = /^ {0,3}\[\^([^\]\s]+)\]:[ \t]*(.*)$/;
const LINK_REF_DEF = /^ {0,3}\[(?!\^)([^\]\n]+)\]:[ \t]*(.*)$/;
const LINK_REF_DEST = /^(?:<[^<>\n]*>|[^\s<>]+)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t]*$/;
const LINK_REF_TITLE_LINE = /^[ \t]*(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\))[ \t]*$/;
const ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const HR_LINE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const TABLE_SEP = /^ {0,3}\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)+\|?[ \t]*$/;
const LIST_ITEM = /^ {0,3}(?:[-*+][ \t]+|\d{1,9}[.)][ \t]+)/;
const TASK_LIST_ITEM = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[[ xX]\](?:[ \t]|$)/m;
const NESTED_FENCE = /^[ \t>]*(`{3,}|~{3,})/m;
const RICH_BLOCKQUOTE = /^[ \t]*>[ \t]*(?:>|#{1,6}(?:[ \t]|$)|(?:[-*+]|\d{1,9}[.)])[ \t]+|`{3,}|~{3,}|(?:-[ \t]*){3,}$|(?:\*[ \t]*){3,}$|(?:_[ \t]*){3,}$|\|)/m;
const BLOCKQUOTE = /^ {0,3}>/;
const INLINE_MATH = /(?:^|[^\\$])\$(?!\s)(?:[^$\n]|\\\$)+?(?<!\s)\$(?![\d$])/;
const FOOTNOTE_REF = /\[\^([^\]\s]+)\](?!:)/;
const HTML_TAG = /<\/?[a-zA-Z][a-zA-Z0-9-]*[\s>/]/;
const MARKDOWN_LINK_OR_IMG = /!?\[[^\]]*\]\(/;
const AUTOLINK = /https?:\/\/|<[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const INLINE_CODE = /`([^`\n]+)`/g;
const REF_LINK = /^ {0,3}\[[^\]]+\]:[ \t]+\S/;
const BRACKET_LABEL = /\[([^\]\n]+)\]/g;
const EMPTY_REF_DEFS: Readonly<Record<string, string>> = Object.freeze({});

function normalizeRefLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Collects only the link reference definitions referenced by `raw`, preserving block memoization for unrelated blocks. */
export function collectReferencedDefinitions(
  raw: string,
  referenceDefinitions: Readonly<Record<string, string>>,
): string | undefined {
  if (!raw.includes('[') || referenceDefinitions === EMPTY_REF_DEFS || Object.keys(referenceDefinitions).length === 0) return undefined;
  const matched: string[] = [];
  const seen = new Set<string>();
  BRACKET_LABEL.lastIndex = 0;
  for (let match = BRACKET_LABEL.exec(raw); match; match = BRACKET_LABEL.exec(raw)) {
    const end = match.index + match[0].length;
    if (raw[end] === '(') continue;
    const label = match[1]!;
    if (label.startsWith('^')) continue;
    const key = normalizeRefLabel(label);
    if (!key || seen.has(key)) continue;
    const def = referenceDefinitions[key];
    if (def) {
      seen.add(key);
      matched.push(def);
    }
  }
  return matched.length ? matched.join('\n') : undefined;
}

/** Fast-path citation normalization: O(1) no-op unless the block actually holds citation markers. */
export function normaliseBlockCitations(text: string): string {
  if (!text.includes('\uE200') && !text.includes('citation')) return text;
  return normalisedCitations(text);
}

/** True if inline prose contains any construct that needs interactive React components rather than static HTML. */
function isInteractiveProse(raw: string): boolean {
  if (raw.includes('\uE200') || raw.includes('<citation')) return true;
  if (MARKDOWN_LINK_OR_IMG.test(raw) || AUTOLINK.test(raw) || HTML_TAG.test(raw)) return true;
  if (FOOTNOTE_REF.test(raw) || REF_LINK.test(raw)) return true;
  // GFM constructs that need full Streamdown/remark rendering (nested fences, task lists, rich blockquotes).
  if (NESTED_FENCE.test(raw) || TASK_LIST_ITEM.test(raw) || RICH_BLOCKQUOTE.test(raw)) return true;
  // Reference-style link usage like [label][ref] or [label][]
  if (/\[[^\]]+\]\[[^\]]*\]/.test(raw)) return true;
  if (raw.includes('`')) {
    INLINE_CODE.lastIndex = 0;
    for (let match = INLINE_CODE.exec(raw); match; match = INLINE_CODE.exec(raw)) {
      if (inlineCodeKind(match[1]!) === 'path') return true;
    }
  }
  return false;
}

function classifyFence(info: string): {kind: 'code' | 'mermaid' | 'visual' | 'draft'; language: string} {
  const token = info.trim().split(/\s+/)[0] ?? '';
  const lower = token.toLowerCase();
  if (lower === 'mermaid') return {kind: 'mermaid', language: 'mermaid'};
  if (lower === 'visual') return {kind: 'visual', language: 'visual'};
  const draft = draftFence(token);
  if (draft) return {kind: 'draft', language: draft};
  return {kind: 'code', language: token};
}

function makeBlock(
  kind: PatchmarkBlockKind,
  raw: string,
  start: number,
  end: number,
  settled: boolean,
  extra?: {language?: string; code?: string; math?: string},
): PatchmarkBlock {
  const normalized = kind === 'prose' || kind === 'table' ? normaliseBlockCitations(raw) : raw;
  const hasCitations = (kind === 'prose' || kind === 'table') && normalized.includes('<citation');
  const hasFootnoteRefs = (kind === 'prose' || kind === 'table') && FOOTNOTE_REF.test(normalized);
  const hasMath = kind === 'math' || ((kind === 'prose' || kind === 'table') && (normalized.includes('$') && (INLINE_MATH.test(normalized) || normalized.includes('$$'))));
  const interactive = kind !== 'prose' && kind !== 'math' ? true : isInteractiveProse(normalized);
  return {
    id: `${kind}:${start}`,
    kind,
    raw: normalized,
    settled,
    start,
    end,
    ...(extra?.language !== undefined ? {language: extra.language} : {}),
    ...(extra?.code !== undefined ? {code: extra.code} : {}),
    ...(extra?.math !== undefined ? {math: extra.math} : {}),
    interactive,
    hasCitations,
    hasMath,
    hasFootnoteRefs,
  };
}

type Line = {text: string; start: number; end: number; hasNewline: boolean};

function scanLines(source: string, baseOffset: number): Line[] {
  const lines: Line[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    const nl = source.indexOf('\n', cursor);
    if (nl < 0) {
      lines.push({text: source.slice(cursor), start: baseOffset + cursor, end: baseOffset + source.length, hasNewline: false});
      break;
    }
    const text = source[nl - 1] === '\r' ? source.slice(cursor, nl - 1) : source.slice(cursor, nl);
    lines.push({text, start: baseOffset + cursor, end: baseOffset + nl + 1, hasNewline: true});
    cursor = nl + 1;
  }
  return lines;
}

function isBlank(line: Line): boolean {
  return line.text.trim().length === 0;
}

function isFenceClose(line: Line, markerChar: string, markerLen: number): boolean {
  const trimmed = line.text.trimEnd();
  let spaces = 0;
  while (spaces < trimmed.length && trimmed[spaces] === ' ') spaces++;
  if (spaces > 3) return false;
  let count = 0;
  while (spaces + count < trimmed.length && trimmed[spaces + count] === markerChar) count++;
  return count >= markerLen && spaces + count === trimmed.length;
}

function isTableStart(lines: readonly Line[], index: number): boolean {
  const header = lines[index];
  const sep = lines[index + 1];
  if (!header || !sep) return false;
  return header.text.includes('|') && TABLE_SEP.test(sep.text);
}

/**
 * Heals an active streaming prose tail by stripping incomplete trailing block markers
 * without re-parsing earlier settled blocks.
 */
export function healStreamingTail(raw: string): string {
  return withoutMarkers(raw);
}

type ParsedRefDef = {key: string; raw: string; start: number; end: number; settled: boolean};

type ParsedSlice = {
  blocks: PatchmarkBlock[];
  footnotes: {id: string; body: string; start: number; end: number; settled: boolean}[];
  refDefs: ParsedRefDef[];
};

function parseSlice(source: string, baseOffset: number, isStreaming: boolean): ParsedSlice {
  const lines = scanLines(source, baseOffset);
  const blocks: PatchmarkBlock[] = [];
  const footnotes: {id: string; body: string; start: number; end: number; settled: boolean}[] = [];
  const refDefs: ParsedRefDef[] = [];
  let i = 0;

  while (i < lines.length) {
    while (i < lines.length && isBlank(lines[i]!)) i++;
    if (i >= lines.length) break;

    const first = lines[i]!;
    const blockStart = first.start;

    // 1. Fenced code / mermaid / visual / draft block
    const fenceMatch = FENCE_OPEN.exec(first.text);
    if (fenceMatch && !(fenceMatch[1]![0] === '`' && fenceMatch[2]!.includes('`'))) {
      const marker = fenceMatch[1]!;
      const info = fenceMatch[2]!;
      // While streaming, hold a fence whose opening info line has no newline yet so language/card type doesn't flash.
      if (isStreaming && !first.hasNewline) break;
      const {kind, language} = classifyFence(info);
      const codeLines: string[] = [];
      let closed = false;
      i += 1;
      while (i < lines.length) {
        const line = lines[i]!;
        if (isFenceClose(line, marker[0]!, marker.length)) {
          closed = true;
          i += 1;
          break;
        }
        codeLines.push(line.text);
        i += 1;
      }
      const endLine = lines[i - 1]!;
      const blockEnd = endLine.end;
      const raw = source.slice(blockStart - baseOffset, blockEnd - baseOffset);
      const settled = closed || !isStreaming;
      blocks.push(makeBlock(kind, raw, blockStart, blockEnd, settled, {language, code: codeLines.join('\n')}));
      continue;
    }

    // 2. Display math block ($$...$$)
    const singleMath = MATH_SINGLE.exec(first.text);
    if (singleMath && (!isStreaming || first.hasNewline)) {
      const raw = source.slice(blockStart - baseOffset, first.end - baseOffset);
      const settled = first.hasNewline || !isStreaming;
      blocks.push(makeBlock('math', raw, blockStart, first.end, settled, {math: singleMath[1]!.trim()}));
      i += 1;
      continue;
    }
    if (MATH_OPEN.test(first.text)) {
      if (isStreaming && !first.hasNewline) break;
      const mathLines: string[] = [];
      let closed = false;
      i += 1;
      while (i < lines.length) {
        const line = lines[i]!;
        if (MATH_OPEN.test(line.text)) {
          closed = true;
          i += 1;
          break;
        }
        mathLines.push(line.text);
        i += 1;
      }
      const endLine = lines[i - 1]!;
      const raw = source.slice(blockStart - baseOffset, endLine.end - baseOffset);
      const settled = closed || !isStreaming;
      if (closed || !isStreaming) {
        blocks.push(makeBlock('math', raw, blockStart, endLine.end, settled, {math: mathLines.join('\n').trim()}));
      } else {
        // Hold unclosed streaming math block as plain active prose until closing $$ arrives.
        blocks.push(makeBlock('prose', raw, blockStart, endLine.end, false));
      }
      continue;
    }

    // 3. Footnote definition ([^id]: body + indented continuation lines)
    const fnMatch = FOOTNOTE_DEF.exec(first.text);
    if (fnMatch) {
      const id = fnMatch[1]!;
      const bodyLines = [fnMatch[2]!];
      i += 1;
      while (i < lines.length) {
        const line = lines[i]!;
        if (isBlank(line)) {
          const next = lines[i + 1];
          if (next && /^(?: {2,}|\t)/.test(next.text)) {
            bodyLines.push('');
            i += 1;
            continue;
          }
          break;
        }
        if (/^(?: {2,}|\t)/.test(line.text)) {
          bodyLines.push(line.text.replace(/^(?: {2,4}|\t)/, ''));
          i += 1;
          continue;
        }
        break;
      }
      const endLine = lines[i - 1]!;
      const settled = !isStreaming || i < lines.length;
      footnotes.push({id, body: bodyLines.join('\n').trim(), start: blockStart, end: endLine.end, settled});
      continue;
    }

    // 3b. Link reference definition ([label]: destination ["title"]) extracted out-of-band for cross-block reference links
    const refMatch = LINK_REF_DEF.exec(first.text);
    if (refMatch) {
      const key = normalizeRefLabel(refMatch[1]!);
      const rest = refMatch[2]!.trim();
      let consumedEnd = i;
      let valid = false;
      let hasTitle = false;
      if (rest && LINK_REF_DEST.test(rest)) {
        valid = true;
        hasTitle = /[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\))[ \t]*$/.test(rest);
      } else if (!rest && i + 1 < lines.length && LINK_REF_DEST.test(lines[i + 1]!.text.trim())) {
        consumedEnd = i + 1;
        valid = true;
        hasTitle = /[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\))[ \t]*$/.test(lines[i + 1]!.text.trim());
      }
      if (valid && key) {
        if (!hasTitle && consumedEnd + 1 < lines.length && LINK_REF_TITLE_LINE.test(lines[consumedEnd + 1]!.text)) {
          consumedEnd += 1;
        }
        const endLine = lines[consumedEnd]!;
        const raw = source.slice(blockStart - baseOffset, endLine.end - baseOffset).trimEnd();
        const settled = !isStreaming || consumedEnd + 1 < lines.length;
        refDefs.push({key, raw, start: blockStart, end: endLine.end, settled});
        i = consumedEnd + 1;
        continue;
      }
    }

    // 4. ATX heading or horizontal rule (single-line block)
    if (ATX_HEADING.test(first.text) || HR_LINE.test(first.text)) {
      if (isStreaming && !first.hasNewline && healStreamingTail(first.text) === '') break;
      const raw = source.slice(blockStart - baseOffset, first.end - baseOffset);
      const settled = !isStreaming || i + 1 < lines.length;
      blocks.push(makeBlock('prose', raw, blockStart, first.end, settled));
      i += 1;
      continue;
    }

    // 5. GFM pipe table
    if (isTableStart(lines, i)) {
      i += 2;
      while (i < lines.length && !isBlank(lines[i]!) && lines[i]!.text.includes('|')) i += 1;
      const endLine = lines[i - 1]!;
      const rawSlice = source.slice(blockStart - baseOffset, endLine.end - baseOffset);
      const settled = !isStreaming || (i < lines.length && isBlank(lines[i]!));
      const raw = settled ? rawSlice : healStreamingTail(rawSlice);
      if (raw.trim()) blocks.push(makeBlock('table', raw, blockStart, endLine.end, settled));
      continue;
    }

    // 6. List block (keeps contiguous or loose list items — and nested fences inside items — together)
    if (LIST_ITEM.test(first.text)) {
      const firstBody = first.text.replace(LIST_ITEM, '');
      const firstFence = /^(`{3,}|~{3,})/.exec(firstBody);
      let nestedFence: {char: string; len: number} | undefined = firstFence ? {char: firstFence[1]![0]!, len: firstFence[1]!.length} : undefined;
      i += 1;
      while (i < lines.length) {
        const line = lines[i]!;
        if (nestedFence) {
          const trimmed = line.text.trim();
          if (trimmed.length >= nestedFence.len && [...trimmed].every(ch => ch === nestedFence!.char)) {
            nestedFence = undefined;
          }
          i += 1;
          continue;
        }
        if (isBlank(line)) {
          let lookahead = i + 1;
          while (lookahead < lines.length && isBlank(lines[lookahead]!)) lookahead += 1;
          const next = lines[lookahead];
          if (next && (LIST_ITEM.test(next.text) || /^(?: {2,}|\t)/.test(next.text))) {
            i = lookahead;
            continue;
          }
          break;
        }
        if (/^(?: {2,}|\t)/.test(line.text)) {
          const innerFence = /^[ \t]+(`{3,}|~{3,})/.exec(line.text);
          if (innerFence) nestedFence = {char: innerFence[1]![0]!, len: innerFence[1]!.length};
          i += 1;
          continue;
        }
        if (FENCE_OPEN.test(line.text) || ATX_HEADING.test(line.text) || HR_LINE.test(line.text) || FOOTNOTE_DEF.test(line.text)) break;
        const nextItemFence = LIST_ITEM.test(line.text) ? /^(`{3,}|~{3,})/.exec(line.text.replace(LIST_ITEM, '')) : null;
        if (nextItemFence) nestedFence = {char: nextItemFence[1]![0]!, len: nextItemFence[1]!.length};
        i += 1;
      }
      const endLine = lines[i - 1]!;
      const rawSlice = source.slice(blockStart - baseOffset, endLine.end - baseOffset);
      const settled = !isStreaming || (i < lines.length && isBlank(lines[i]!));
      const raw = settled ? rawSlice : healStreamingTail(rawSlice);
      if (raw.trim()) blocks.push(makeBlock('prose', raw, blockStart, endLine.end, settled));
      continue;
    }

    // 7. Blockquote
    if (BLOCKQUOTE.test(first.text)) {
      i += 1;
      while (i < lines.length && !isBlank(lines[i]!) && !FENCE_OPEN.test(lines[i]!.text) && !ATX_HEADING.test(lines[i]!.text)) i += 1;
      const endLine = lines[i - 1]!;
      const rawSlice = source.slice(blockStart - baseOffset, endLine.end - baseOffset);
      const settled = !isStreaming || (i < lines.length && isBlank(lines[i]!));
      const raw = settled ? rawSlice : healStreamingTail(rawSlice);
      if (raw.trim()) blocks.push(makeBlock('prose', raw, blockStart, endLine.end, settled));
      continue;
    }

    // 8. Paragraph (stops at blank line, fence, heading, hr, math, footnote def, list, blockquote, or table)
    i += 1;
    while (i < lines.length) {
      const line = lines[i]!;
      if (isBlank(line)) break;
      if (FENCE_OPEN.test(line.text) || MATH_OPEN.test(line.text) || ATX_HEADING.test(line.text) || FOOTNOTE_DEF.test(line.text) || LINK_REF_DEF.test(line.text) || BLOCKQUOTE.test(line.text) || isTableStart(lines, i)) break;
      // Setext underline (`===` or `---`) stays attached to its paragraph!
      if (HR_LINE.test(line.text) && !/^ {0,3}-+\s*$/.test(line.text)) break;
      i += 1;
    }
    const endLine = lines[i - 1]!;
    const rawSlice = source.slice(blockStart - baseOffset, endLine.end - baseOffset);
    const settled = !isStreaming || (i < lines.length && isBlank(lines[i]!));
    const raw = settled ? rawSlice : healStreamingTail(rawSlice);
    if (raw.trim()) blocks.push(makeBlock('prose', raw, blockStart, endLine.end, settled));
  }

  return {blocks, footnotes, refDefs};
}

/** Whether two records hold the same keys and values. */
export function sameRecord<Value>(a: Readonly<Record<string, Value>>, b: Readonly<Record<string, Value>>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && a[key] === b[key]);
}

const sameFootnotes = (a: readonly PatchmarkFootnote[], b: readonly PatchmarkFootnote[]) =>
  a.length === b.length && a.every((item, index) => item.id === b[index]!.id && item.number === b[index]!.number && item.body === b[index]!.body);

/** `next` holding `previous`'s objects wherever they say the same thing: a settled block of the same source, and unchanged
 * footnotes and definitions. A delta then changes the tail block's props alone, whether the projection was made here or
 * came back from the worker as a copy. */
export function keepUnchanged(previous: PatchmarkProjection | undefined, next: PatchmarkProjection): PatchmarkProjection {
  if (!previous) return next;
  const drawn = new Map(previous.blocks.map(block => [block.id, block]));
  return {
    blocks: next.blocks.map(block => {
      const was = drawn.get(block.id);
      return was?.settled && block.settled && was.raw === block.raw ? was : block;
    }),
    footnotes: sameFootnotes(previous.footnotes, next.footnotes) ? previous.footnotes : next.footnotes,
    footnoteNumbers: sameRecord(previous.footnoteNumbers, next.footnoteNumbers) ? previous.footnoteNumbers : next.footnoteNumbers,
    referenceDefinitions: sameRecord(previous.referenceDefinitions, next.referenceDefinitions) ? previous.referenceDefinitions : next.referenceDefinitions,
  };
}

/**
 * Stateful incremental splitter for one streaming reply. Reuses settled block references across frames
 * so appending tokens only scans the active tail block.
 */
export class PatchmarkStream {
  private lastText = '';
  private lastStreaming = false;
  private settledOffset = 0;
  private settledBlocks: PatchmarkBlock[] = [];
  private settledFootnotes: {id: string; body: string; start: number; end: number}[] = [];
  private settledRefDefs: {key: string; raw: string; start: number; end: number}[] = [];
  private cached: PatchmarkProjection | undefined;

  reset(): void {
    this.lastText = '';
    this.lastStreaming = false;
    this.settledOffset = 0;
    this.settledBlocks = [];
    this.settledFootnotes = [];
    this.settledRefDefs = [];
    this.cached = undefined;
  }

  project(text: string, isStreaming: boolean): PatchmarkProjection {
    if (this.cached && text === this.lastText && isStreaming === this.lastStreaming) {
      return this.cached;
    }
    // Check if the committed prefix still matches; if the reply was edited/rewound, trim back cleanly.
    if (!text.startsWith(this.lastText.slice(0, this.settledOffset))) {
      this.settledOffset = 0;
      this.settledBlocks = [];
      this.settledFootnotes = [];
      this.settledRefDefs = [];
    }

    const tail = text.slice(this.settledOffset);
    const parsed = parseSlice(tail, this.settledOffset, isStreaming);

    // Promote newly settled prefix items (keeping the last block un-committed while streaming if it could still grow via setext/loose-list/blank line).
    let nextSettledOffset = this.settledOffset;
    const promotedBlocks: PatchmarkBlock[] = [];
    const activeBlocks: PatchmarkBlock[] = [];
    const trailingBoundary = isStreaming ? Math.max(0, parsed.blocks.length - 1) : parsed.blocks.length;

    for (let idx = 0; idx < parsed.blocks.length; idx++) {
      const block = parsed.blocks[idx]!;
      if (idx < trailingBoundary && block.settled) {
        promotedBlocks.push(block);
        if (block.end > nextSettledOffset) nextSettledOffset = block.end;
      } else {
        activeBlocks.push(block);
      }
    }

    const promotedFootnotes: {id: string; body: string; start: number; end: number}[] = [];
    const activeFootnotes: {id: string; body: string; start: number; end: number}[] = [];
    for (const fn of parsed.footnotes) {
      if (fn.settled && (!activeBlocks.length || fn.end <= activeBlocks[0]!.start)) {
        promotedFootnotes.push({id: fn.id, body: fn.body, start: fn.start, end: fn.end});
        if (fn.end > nextSettledOffset) nextSettledOffset = fn.end;
      } else {
        activeFootnotes.push({id: fn.id, body: fn.body, start: fn.start, end: fn.end});
      }
    }

    const promotedRefDefs: {key: string; raw: string; start: number; end: number}[] = [];
    const activeRefDefs: {key: string; raw: string; start: number; end: number}[] = [];
    for (const def of parsed.refDefs) {
      if (def.settled && (!activeBlocks.length || def.end <= activeBlocks[0]!.start)) {
        promotedRefDefs.push({key: def.key, raw: def.raw, start: def.start, end: def.end});
        if (def.end > nextSettledOffset) nextSettledOffset = def.end;
      } else {
        activeRefDefs.push({key: def.key, raw: def.raw, start: def.start, end: def.end});
      }
    }

    if (promotedBlocks.length || promotedFootnotes.length || promotedRefDefs.length) {
      this.settledBlocks = [...this.settledBlocks, ...promotedBlocks];
      this.settledFootnotes = [...this.settledFootnotes, ...promotedFootnotes];
      this.settledRefDefs = [...this.settledRefDefs, ...promotedRefDefs];
      this.settledOffset = nextSettledOffset;
    }

    const allBlocks = activeBlocks.length ? [...this.settledBlocks, ...activeBlocks] : this.settledBlocks;
    const allFnRaw = activeFootnotes.length ? [...this.settledFootnotes, ...activeFootnotes] : this.settledFootnotes;
    const allRefRaw = activeRefDefs.length ? [...this.settledRefDefs, ...activeRefDefs] : this.settledRefDefs;

    const footnoteNumbers: Record<string, number> = {};
    const footnotes: PatchmarkFootnote[] = [];
    const seen = new Set<string>();
    for (const fn of allFnRaw) {
      if (seen.has(fn.id)) continue;
      seen.add(fn.id);
      const number = footnotes.length + 1;
      footnoteNumbers[fn.id] = number;
      footnotes.push({id: fn.id, number, body: fn.body});
    }

    let referenceDefinitions: Readonly<Record<string, string>> = EMPTY_REF_DEFS;
    if (allRefRaw.length) {
      const defs: Record<string, string> = {};
      for (const def of allRefRaw) {
        if (!(def.key in defs)) defs[def.key] = def.raw;
      }
      referenceDefinitions = defs;
    }

    this.lastText = text;
    this.lastStreaming = isStreaming;
    this.cached = keepUnchanged(this.cached, {blocks: allBlocks, footnotes, footnoteNumbers, referenceDefinitions});
    return this.cached;
  }
}

/** One-shot stateless projection helper for tests and static documents. */
export function splitPatchmarkBlocks(text: string, isStreaming = false): PatchmarkProjection {
  return new PatchmarkStream().project(text, isStreaming);
}
