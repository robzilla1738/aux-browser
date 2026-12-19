import {getDomain} from 'tldts';
import {z} from 'zod';
import {neutralise} from '../engine/agent-message.ts';

// ---------------------------------------------------------------------------------------------------------------------
// Terms

const WORD = /[\p{L}\p{N}][\p{L}\p{N}+#._-]*/gu;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/** The distinct lower-case words of `text`, in order of first appearance. */
export function searchTerms(text: string): string[] {
  return [...new Set(text.toLowerCase().match(WORD) ?? [])];
}

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'i', 'me', 'my', 'mine', 'myself', 'we', 'us', 'our', 'ours', 'you', 'your', 'yours', 'he', 'him', 'his', 'she', 'her', 'hers', 'it', 'its',
  'they', 'them', 'their', 'theirs', 'this', 'that', 'these', 'those', 'am', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'do', 'does', 'did', 'done', 'doing',
  'have', 'has', 'had', 'having', 'can', 'could', 'will', 'would', 'shall', 'should', 'may', 'might', 'must', 'what', 'when', 'where', 'which', 'who', 'whom',
  'whose', 'why', 'how', 'about', 'for', 'of', 'on', 'in', 'at', 'to', 'from', 'with', 'and', 'or', 'by', 'as', 'into', 'any', 'some', 'there', 'please', 'tell',
  'think', 'best', 'help', 'recommend', 'summarize', 'summary', 'discuss', 'conversation', 'recent', 'today', 'yesterday',
]);
const REQUEST_WORDS = new Set(['ask', 'asked', 'say', 'said', 'starting', 'studying', 'considering', 'topics', 'cover', 'covers']);

/** The words a recall looks for: stop words dropped, then the request words too unless that leaves nothing; at most 32. */
export function recallTerms(queries: readonly string[]): string[] {
  const terms = searchTerms(queries.join(' ').replace(/['’]s\b/giu, '')).filter(term => !STOP_WORDS.has(term)).slice(0, 32);
  const focused = terms.filter(term => !REQUEST_WORDS.has(term));
  return focused.length ? focused : terms;
}

/** The term and its singular or plural forms. */
export function termForms(term: string): string[] {
  const forms = [term];
  if (term.endsWith('s')) {
    if (term.length > 4 && !/[sui]s$/.test(term)) {
      forms.push(term.slice(0, -1));
      if (term.endsWith('ies')) forms.push(`${term.slice(0, -3)}y`);
    }
  } else {
    forms.push(`${term}s`);
    if (term.endsWith('y')) forms.push(`${term.slice(0, -1)}ies`);
  }
  return forms;
}

const wholeWordAt = (text: string, at: number, length: number) => !LETTER_OR_DIGIT.test(text[at - 1] ?? '') && !LETTER_OR_DIGIT.test(text[at + length] ?? '');
/** Each place (at or after `from`) a form of the term stands as a whole word in the lower-case text, with its length. */
function occurrences(lower: string, term: string, from = 0): {at: number; length: number}[] {
  const found: {at: number; length: number}[] = [];
  for (const form of termForms(term)) {
    for (let at = lower.indexOf(form, from); at >= 0; at = lower.indexOf(form, at + 1)) if (wholeWordAt(lower, at, form.length)) found.push({at, length: form.length});
  }
  return found.sort((a, b) => a.at - b.at || b.length - a.length);
}
/** The earliest position, at or after `from`, where a form of the term stands as a whole word; −1 when none. */
export function termPosition(text: string, term: string, from = 0): number {
  return occurrences(text.toLowerCase(), term, from)[0]?.at ?? -1;
}

/** Lower case, every run of characters that are not letters or digits one space, trimmed. */
export const normalizeIdentity = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** The shortest stretch of the text holding every term as a whole word. */
export function tightestWindow(text: string, terms: readonly string[]): {at: number; span: number} | null {
  if (!terms.length) return null;
  const lower = text.toLowerCase(), places = terms.map(term => occurrences(lower, term));
  if (places.some(list => !list.length)) return null;
  let best: {at: number; span: number} | null = null;
  // Each occurrence of the first term's list in turn anchors a window with the nearest occurrence of every other term.
  const all = places.flatMap((list, index) => list.map(place => ({...place, index}))).sort((a, b) => a.at - b.at);
  for (let start = 0; start < all.length; start++) {
    const seen = new Map<number, {at: number; length: number}>();
    for (let end = start; end < all.length; end++) {
      if (!seen.has(all[end]!.index)) seen.set(all[end]!.index, all[end]!);
      if (seen.size === terms.length) {
        const at = all[start]!.at, span = Math.max(...[...seen.values()].map(place => place.at + place.length)) - at;
        if (!best || span < best.span) best = {at, span};
        break;
      }
    }
  }
  return best;
}

/** From 100 characters before the tightest window's start to 300 after it. */
export function snippetWindow(text: string, terms: readonly string[]): string | undefined {
  const window = tightestWindow(text, terms);
  return window ? text.slice(Math.max(0, window.at - 100), window.at + 300) : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// Scoring

const holds = (text: string, term: string) => termPosition(text, term) >= 0;
const phrase = (text: string, first: string, second: string) => {
  const lower = text.toLowerCase();
  return occurrences(lower, first).some(({at, length}) => {
    const rest = lower.slice(at + length), gap = rest.match(/^\s+/)?.[0].length;
    return gap !== undefined && occurrences(rest, second, gap).some(place => place.at === gap);
  });
};

/** How well text (and its metadata) answers the terms (7.6). */
export function relevance(text: string, metadata: string, terms: readonly string[], allowMetadataOnly = false, requireText = true): number {
  if (!terms.length) return 0;
  const inText = terms.filter(term => holds(text, term)).length, anywhere = terms.filter(term => holds(text, term) || holds(metadata, term)).length;
  if (requireText && !inText) return 0;
  if (!allowMetadataOnly && anywhere < Math.min(terms.length, Math.max(2, Math.ceil(terms.length / 2)))) return 0;
  const bonus = terms.length === 1 ? (inText ? 2 : 0) : terms.slice(1).some((term, index) => phrase(text, terms[index]!, term)) ? 2 : 0;
  return (requireText ? inText * 4 : anywhere) * 3 / terms.length + bonus;
}

export type Span = {from: number; to: number; score: number; matchAt: number};
export type Passages = {text: string; spans: Span[]};
type Unit = {from: number; to: number; paragraph: number; line: number; heading: boolean; bullet: boolean; listItem: boolean};

const FENCE = /^\s*(`{3,}|~{3,})/;
const STRUCTURAL = /^\s*(?:[-*+•]\s|\d+[.)]\s|#{1,6}\s|\|)/;
const LIST_ITEM = /^\s*(?:[-*+•]\s|\d+[.)]\s)/;
/** The text cut into units (7.6): sentences within lines, a fenced block whole, a list item, heading or table row whole. */
function unitsOf(text: string): Unit[] {
  const units: Unit[] = [], lines = text.split('\n');
  let offset = 0, paragraph = 0, inParagraph = false;
  const newParagraph = () => {
    if (inParagraph) paragraph++;
    inParagraph = false;
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!, start = offset;
    const fence = line.match(FENCE);
    if (fence) {
      // From the opening fence to the matching close, or the end.
      let end = index + 1;
      while (end < lines.length && !lines[end]!.trimStart().startsWith(fence[1]!)) end++;
      const last = Math.min(end, lines.length - 1), to = start + lines.slice(index, last + 1).join('\n').length;
      newParagraph();
      units.push({from: start, to, paragraph, line: index, heading: false, bullet: false, listItem: false});
      paragraph++;
      offset = to + 1;
      index = last;
      continue;
    }
    offset += line.length + 1;
    if (!line.trim()) {
      newParagraph();
      continue;
    }
    if (STRUCTURAL.test(line)) {
      newParagraph();
      units.push({from: start, to: start + line.length, paragraph, line: index, heading: false, bullet: /^\s*•/.test(line), listItem: LIST_ITEM.test(line)});
      paragraph++;
      continue;
    }
    // Each plain line is a paragraph of its own: a passage widens within its line (and over a heading right before it).
    newParagraph();
    inParagraph = true;
    const heading = line.trim().length < 80 && !/[.!?]["”’)]?\s*$/.test(line.trim());
    const breaks = [...line.matchAll(/(?<=[.!?])\s+(?=[\p{Lu}"“'‘])/gu)];
    let from = 0;
    for (const found of [...breaks, null]) {
      const to = found ? found.index : line.length;
      units.push({from: start + from, to: start + to, paragraph, line: index, heading, bullet: false, listItem: false});
      if (found) from = found.index + found[0].length;
    }
  }
  return units;
}

/** The passages of `text` that answer any alternative (a list of terms), scored with `relevance` (7.6). */
export function selectPassages(text: string, alternatives: readonly (readonly string[])[], metadata = '', named = false): Passages {
  if (!alternatives.length) return {text, spans: text ? [{from: 0, to: text.length, score: 0, matchAt: 0}] : []};
  const units = unitsOf(text), all = [...new Set(alternatives.flat())];
  const gapless = (a: Unit, b: Unit) => !text.slice(a.to, b.from).includes('\n\n') && b.line - a.line <= 1;
  let spans: Span[] = [];
  units.forEach((unit, index) => {
    const own = text.slice(unit.from, unit.to);
    if (!all.some(term => holds(own, term))) return;
    let first = index, last = index;
    // Back one unit: the same paragraph, or a heading or bullet right before with no blank line.
    const before = units[index - 1];
    if (before && (before.paragraph === unit.paragraph || ((before.heading || before.bullet) && gapless(before, unit)))) first = index - 1;
    // Forward to the end of the paragraph; then over a heading that follows, to the end of its paragraph.
    while (units[last + 1]?.paragraph === unit.paragraph) last++;
    const next = units[last + 1];
    if (next?.heading && gapless(units[last]!, next)) for (last++; units[last + 1]?.paragraph === next.paragraph;) last++;
    // A passage ending in `:` takes in the list items that follow.
    if (text.slice(units[first]!.from, units[last]!.to).trimEnd().endsWith(':')) while (units[last + 1]?.listItem && gapless(units[last]!, units[last + 1]!)) last++;
    const from = units[first]!.from, to = units[last]!.to, passage = text.slice(from, to);
    let score = 0, matchAt = unit.from;
    for (const terms of alternatives) {
      const value = relevance(passage, metadata, terms, named);
      if (value > score || (value === score && score === 0 && matchAt === unit.from)) {
        if (value > score) score = value;
        const window = tightestWindow(own, terms.filter(term => holds(own, term)));
        matchAt = unit.from + (window?.at ?? 0);
      }
    }
    spans.push({from, to, score, matchAt});
  });
  const best = Math.max(0, ...spans.map(span => span.score));
  spans = named ? spans : spans.filter(span => span.score > 0 && span.score >= best / 2);
  // Overlapping passages merge, keeping the higher score and its match.
  const merged: Span[] = [];
  for (const span of spans.sort((a, b) => a.from - b.from)) {
    const previous = merged.at(-1);
    if (previous && span.from < previous.to) {
      previous.to = Math.max(previous.to, span.to);
      if (span.score > previous.score) Object.assign(previous, {score: span.score, matchAt: span.matchAt});
    } else merged.push({...span});
  }
  if (!merged.length && named) {
    const first = units.find(unit => !unit.heading);
    if (first) return {text, spans: [{from: first.from, to: first.to, score: 0, matchAt: first.from}]};
  }
  return {text, spans: merged};
}

/** A passage's identity: fenced code as it is, trimmed; other text with every run of white space one space, trimmed. */
export const passageKey = (text: string): string => /^\s*(`{3,}|~{3,})/m.test(text) ? text.trim() : text.replace(/\s+/g, ' ').trim();

/** Only the spans whose text no earlier one in `seen` holds; each kept one's key joins `seen`. */
export function uniquePassages(passages: Passages, seen: string[]): Passages {
  return {text: passages.text, spans: passages.spans.filter(span => {
    const key = passageKey(passages.text.slice(span.from, span.to));
    if (seen.some(known => known.includes(key))) return false;
    seen.push(key);
    return true;
  })};
}

const FRAMING_BYTES = 12, LEAST_CONTENT_BYTES = 40;
const bytes = (text: string) => Buffer.byteLength(text);
/** The text cut to at most `max` bytes, never inside a character. */
const cutBytes = (text: string, max: number) => {
  let out = '';
  for (const character of text) {
    if (bytes(out) + bytes(character) > max) break;
    out += character;
  }
  return out;
};

/** The passages within `budget` bytes, best first, put back in text order with `…` where text was skipped (7.6). */
export function evidenceExcerpt(passages: Passages, budget: number, seen: string[] = []): string {
  const {text, spans} = passages;
  if (budget <= 0 || !spans.length) return '';
  if (spans.length === 1 && spans[0]!.from === 0 && spans[0]!.to === text.length && bytes(text) <= budget) {
    seen.push(passageKey(text));
    return text;
  }
  let remaining = budget;
  const chosen: {from: number; to: number; text: string}[] = [];
  for (const span of [...spans].sort((a, b) => b.score - a.score || b.from - a.from)) {
    const whole = text.slice(span.from, span.to), size = bytes(whole);
    if (size + FRAMING_BYTES <= remaining) {
      chosen.push({from: span.from, to: span.to, text: whole});
      remaining -= size + FRAMING_BYTES;
      continue;
    }
    if (remaining - FRAMING_BYTES < LEAST_CONTENT_BYTES) break;
    const start = Math.max(span.from, span.matchAt - 100), piece = cutBytes(text.slice(start, span.to), remaining - FRAMING_BYTES);
    chosen.push({from: start, to: start + piece.length, text: piece});
    remaining -= bytes(piece) + FRAMING_BYTES;
  }
  for (const piece of chosen) seen.push(passageKey(piece.text));
  const lines: string[] = [];
  let end = 0;
  for (const piece of chosen.sort((a, b) => a.from - b.from)) {
    if (piece.from > end || (!lines.length && piece.from > 0)) lines.push('…');
    lines.push(piece.text);
    end = piece.to;
  }
  if (lines.length && end < text.length) lines.push('…');
  return lines.join('\n');
}

const READ_BLOCK_RESERVE_BYTES = 2048;
/** Shares `budget` bytes among blocks of `sizes`, smallest first; `reserved` blocks go last with a floor held back for them. */
export function fairShares(sizes: readonly number[], budget: number, reserved: readonly boolean[]): number[] {
  const shares = Array<number>(sizes.length).fill(0), indexes = sizes.map((_, index) => index);
  const floor = Math.min(indexes.reduce((total, index) => total + (reserved[index] ? Math.min(sizes[index]!, READ_BLOCK_RESERVE_BYTES) : 0), 0), Math.floor(Math.max(0, budget) / 2));
  let remaining = Math.max(0, budget) - floor;
  const share = (group: number[]) => group.sort((a, b) => sizes[a]! - sizes[b]!).forEach((index, position, sorted) => {
    shares[index] = Math.min(sizes[index]!, Math.floor(remaining / (sorted.length - position)));
    remaining -= shares[index]!;
  });
  share(indexes.filter(index => !reserved[index]));
  remaining += floor;
  share(indexes.filter(index => reserved[index]));
  return shares;
}

export type Identity = {text: string; quoted: string[]; terms: string[]};
const containsWords = (haystack: string, needle: string) => !!needle && ` ${haystack} `.includes(` ${needle} `);
/** Whether a window's title names the thing a query looks for (7.6). */
export function namesSource(windowTitle: string, appName: string, {identities}: {identities: readonly Identity[]}): boolean {
  const title = windowTitle ?? '', app = normalizeIdentity(appName ?? '');
  const prefixes = [...title.matchAll(/ [-–—|] /g)].map(found => title.slice(0, found.index));
  const candidates = [title, ...prefixes], first = prefixes[0] ?? title;
  for (const identity of identities) {
    const terms = identity.terms;
    for (const candidate of candidates) {
      const normal = normalizeIdentity(candidate);
      if (!normal || normal === app) continue;
      const words = normal.split(' ');
      if (identity.text.includes(` ${normal} `) && (words.length > 1 || candidate.trim().startsWith('@') || normal === terms.join(' '))) return true;
      if (candidate === first && terms.length > 1 && words.length > terms.length) {
        const lastWord = normalizeIdentity(candidate.replace(/\s*[([{][^)\]}]*[)\]}]\s*$/, '')).split(' ').at(-1) ?? '';
        let at = 0;
        const inOrder = terms.every(term => {
          const found = words.findIndex((word, index) => index >= at && word === term);
          if (found < 0) return false;
          at = found + 1;
          return true;
        });
        if (lastWord.startsWith(terms.at(-1)!) && inOrder) return true;
      }
    }
    const normalTitle = normalizeIdentity(title);
    if (identity.quoted.some(quoted => containsWords(normalTitle, quoted) && (quoted.includes(' ') || candidates.some(candidate => normalizeIdentity(candidate) === quoted)))) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------------------------------
// Rows and stays

export type EventRow = {id: string; occurredAt: number; source: string; kind: string; appName: string; bundleId?: string | null; windowTitle: string; url: string | null;
  domain: string | null; blobId: string | null; contentBytes: number; axMode: string | null; submitted: number | boolean; targetId?: string | null;
  repeats?: number; firstOccurredAt?: number; stay?: string};

/** The stay a row belongs to: a page Aux's script captured by app, tab and URL; anything else by app and window title. */
export const stayKey = (row: Pick<EventRow, 'source' | 'appName' | 'windowTitle' | 'url' | 'targetId'>): string => row.source === 'aux_dom'
  ? `${row.appName}\n${row.targetId ?? row.url ?? row.windowTitle}\n${row.url ?? row.windowTitle}` : `${row.appName}\n${row.windowTitle}`;

/** Consecutive rows (newest first) of the same content, source, kind, submitted flag and stay become one. */
export function collapseAdjacentByBlobId(rows: readonly EventRow[]): EventRow[] {
  const out: EventRow[] = [];
  for (const row of rows) {
    const stay = stayKey(row), previous = out.at(-1);
    if (previous && previous.blobId === row.blobId && previous.source === row.source && previous.kind === row.kind && !!previous.submitted === !!row.submitted && previous.stay === stay) {
      previous.repeats! += 1;
      previous.firstOccurredAt = row.firstOccurredAt ?? row.occurredAt;
      continue;
    }
    out.push({...row, repeats: 1, firstOccurredAt: row.firstOccurredAt ?? row.occurredAt, stay});
  }
  return out;
}

const DWELL_GAP_MS = 10 * 60_000, GLANCE_MS = 5_000, STAY_SHOWN_MS = 60 * 60_000, SNIPPET_CHARS = 300, INLINE_BYTES = 2048;
const INLINE_KINDS = new Set(['keyboard.text_input', 'selection.changed', 'screen.ocr']);
export type Found = {content: string; score: number; chromeOnly?: boolean};
type Pointer = Record<string, unknown> & {snippet: string; hasContent: boolean; score: number; axMode: string | null};
type Stay = {key: string; newest: number; oldest: number; result?: Pointer & {kinds: Record<string, number>; stay: {from: number; to: number}; repeats?: number; firstOccurredAt?: number}};

const pointerOf = (row: EventRow, found: Found): Pointer => {
  const text = neutralise(found.content.replace(/\s+/g, ' ').trim());
  const snippet = INLINE_KINDS.has(row.kind) && row.contentBytes <= INLINE_BYTES ? cutBytes(text, INLINE_BYTES) : text.length > SNIPPET_CHARS ? `${text.slice(0, SNIPPET_CHARS)}…` : text;
  const repeated = (row.repeats ?? 1) > 1;
  return {id: row.id, occurredAt: row.occurredAt, source: row.source, kind: row.kind, appName: neutralise(row.appName ?? ''), windowTitle: neutralise(row.windowTitle ?? ''),
    url: row.url, domain: row.domain, contentBytes: row.contentBytes, axMode: row.axMode, submitted: !!row.submitted, snippet, hasContent: row.contentBytes > 0,
    ...repeated ? {repeats: row.repeats, firstOccurredAt: row.firstOccurredAt} : {}, score: found.score, ...found.chromeOnly ? {chromeOnly: true} : {}};
};
/** Lower is better: content first, an empty snippet last, then a change capture, then the score. */
const rankOf = (pointer: Pointer) => [pointer.snippet ? 0 : 1, pointer.hasContent ? 0 : 1, (pointer.axMode === 'diffFromPrevious' ? 0 : 1) - pointer.score * 100_000];
const ranksBetter = (a: Pointer, b: Pointer) => {
  const [x, y] = [rankOf(a), rankOf(b)];
  for (let index = 0; index < x.length; index++) if (x[index] !== y[index]) return x[index]! < y[index]!;
  return false;
};
const IDENTITY = ['id', 'source', 'kind', 'appName', 'windowTitle', 'url', 'domain', 'contentBytes', 'axMode', 'submitted', 'snippet', 'hasContent', 'score'] as const;

/** Folds collapsed rows, newest first, into stays per source (7.6); matched rows become the results in `out`. */
export function createDwellFolder(out: Record<string, unknown>[]) {
  const sources = new Map<string, {current?: Stay; remembered: Stay[]}>();
  return function fold(row: EventRow, found?: Found) {
    const state = sources.get(row.source) ?? sources.set(row.source, {remembered: []}).get(row.source)!, key = row.stay ?? stayKey(row), oldest = row.firstOccurredAt ?? row.occurredAt;
    let stay = state.current;
    if (!stay || stay.key !== key || stay.oldest - row.occurredAt > DWELL_GAP_MS) {
      if (stay) {
        // A stay longer than a glance forgets the ones remembered before it.
        if (stay.newest - stay.oldest >= GLANCE_MS) state.remembered = [];
        state.remembered.push(stay);
      }
      const resumed = state.remembered.findIndex(known => known.key === key && known.oldest - row.occurredAt <= DWELL_GAP_MS);
      stay = resumed >= 0 ? state.remembered.splice(resumed, 1)[0]! : {key, newest: row.occurredAt, oldest};
      state.current = stay;
    }
    stay.oldest = Math.min(stay.oldest, oldest);
    const shown = () => ({from: Math.max(stay!.oldest, stay!.newest - STAY_SHOWN_MS), to: stay!.newest});
    if (found) {
      const pointer = pointerOf(row, found), count = row.repeats ?? 1;
      if (INLINE_KINDS.has(row.kind)) out.push(pointer);
      else if (!stay.result) {
        const {repeats: _repeats, firstOccurredAt: _first, ...rest} = pointer;
        const result = {...rest, ...count > 1 ? {repeats: count, firstOccurredAt: oldest} : {}, kinds: {[row.kind]: count}, stay: shown()} as NonNullable<Stay['result']>;
        stay.result = result;
        out.push(result);
      } else {
        const result = stay.result;
        result.kinds[row.kind] = (result.kinds[row.kind] ?? 0) + count;
        result.repeats = (result.repeats ?? 1) + count;
        result.firstOccurredAt = oldest;
        if (ranksBetter(pointer, result)) {
          for (const field of IDENTITY) (result as Record<string, unknown>)[field] = pointer[field];
          if (pointer.chromeOnly) result.chromeOnly = true;
          else delete result.chromeOnly;
        }
      }
    }
    if (stay.result) stay.result.stay = shown();
  };
}

/** Where a history row starts: an event's first time, a summary's window start, a visit's time. */
export function historyRowStart(row: {type: string; occurredAt?: number; firstOccurredAt?: number; windowFrom?: number; at?: number}): number {
  if (row.type === 'summary') return row.windowFrom!;
  if (row.type === 'visit') return row.at!;
  return row.firstOccurredAt ?? row.occurredAt!;
}

export {kindLabel} from './kind-label.ts';
/** `max − 1` characters and `…` when longer. */
export const clip = (text: string, max: number): string => text.length <= max ? text : `${text.slice(0, max - 1)}…`;

// ---------------------------------------------------------------------------------------------------------------------
// Inputs

/** Whether an app is a web browser, by a whole word of its name. */
const browserNames = new Set(['aux', 'arc', 'brave', 'browser', 'chrome', 'edge', 'firefox', 'opera', 'safari', 'vivaldi']);
export const isBrowserApp = (name: string): boolean => (name ?? '').toLowerCase().split(/\W+/).some(word => browserNames.has(word));

/** A site's host, registrable domain (by the public suffix list) and the domain logins are matched by; null when unreadable. */
export function resolveCredentialDomain(value: string): {hostname: string; registrableDomain: string; preferredDomain: string} | null {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) return null;
  let hostname: string;
  try {
    hostname = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return null;
  }
  if (!hostname) return null;
  const registrableDomain = getDomain(hostname) ?? '';
  return {hostname, registrableDomain, preferredDomain: registrableDomain || hostname};
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A time: a date is the start (or, with `end`, the end) of that local day; a date-time or a number as given. */
const timeOf = (end: boolean) => z.union([z.number(), z.string()]).transform((value, context) => {
  if (typeof value === 'number') return value;
  if (DAY.test(value)) {
    const [year, month, day] = value.split('-').map(Number) as [number, number, number];
    return end ? new Date(year, month - 1, day + 1).getTime() - 1 : new Date(year, month - 1, day).getTime();
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    context.addIssue({code: 'custom', message: `not a time: ${value}`});
    return z.NEVER;
  }
  return parsed;
});

export const MAX_HISTORY_QUERIES = 20;
export const MAX_HISTORY_READ_IDS = 50;
export const MAX_HISTORY_MATCH_LENGTH = 1000;
export const MAX_HISTORY_CONTEXT_LINES = 500;

/** `history_search`'s query (7.5 step 2). */
export const contextAwarenessSearchQuerySchema = z.object({
  queries: z.array(z.string().trim().min(1)).max(MAX_HISTORY_QUERIES).optional(),
  from: timeOf(false).optional(),
  to: timeOf(true).optional(),
  app: z.string().trim().optional(),
  domain: z.string().transform((value, context) => {
    const domain = resolveCredentialDomain(value);
    if (!domain || /\s/.test(value.trim())) {
      context.addIssue({code: 'custom', message: `not a domain: ${value}`});
      return z.NEVER;
    }
    return domain.preferredDomain;
  }).optional(),
  limit: z.number().int().min(1).max(100).default(20),
  offset: z.number().int().min(0).default(0),
});

/** `history_read`'s query (7.6): 1 to 50 ids, each without its `⟨ ⟩` / `‹ ›` and `e:` / `s:` prefix. */
export const contextAwarenessReadQuerySchema = z.object({
  ids: z.array(z.string().transform(id => id.trim().replace(/^[⟨‹]|[⟩›]$/g, '').replace(/^[es]:/, ''))).min(1).max(MAX_HISTORY_READ_IDS),
  offset: z.number().int().min(0).optional(),
  match: z.string().min(1).max(MAX_HISTORY_MATCH_LENGTH).optional(),
  contextLines: z.number().int().min(0).max(MAX_HISTORY_CONTEXT_LINES).optional(),
});
