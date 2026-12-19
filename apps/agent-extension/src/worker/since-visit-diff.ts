
export const BLOCK_KINDS = ['text', 'heading', 'item', 'cell', 'code', 'quote'] as const;
export type BlockKind = (typeof BLOCK_KINDS)[number];

/** One readable block as the content script reads it. `times` are character spans the page marks as times. */
export type PageBlock = {kind: BlockKind; text: string; times?: Array<[number, number]>};

/** A block reduced to word fingerprints; `spans` (character ranges of each word) only exist for the live page. */
export type Print = {kind: number; hashes: Uint32Array; spans?: Uint32Array};

export type BlockChange = {
  /** The block's index in the page as read now. */
  index: number;
  kind: 'added' | 'edited';
  /** Character ranges of new words inside the block (edited blocks only). */
  ranges: Array<[number, number]>;
  /** Changes next to each other in the page form one stop when stepping through. */
  group: number;
};

export type PageDiff = {
  changes: BlockChange[];
  /** How many stops there are to step through. */
  groups: number;
  /** Readable blocks of the last visit that are gone. */
  removed: number;
  /** The page is a different page now (almost nothing left of the old one): nothing to show. */
  replaced: boolean;
};

const VERSION = 1;
const MASK = fnv('\u0000mask');
/** Edits inside the same stretch of page count from half the words shared; anywhere else from 70%. */
const NEAR = 0.5;
const FAR = 0.7;
/**
 * A word in more of the old page's blocks than this is one of its stop-words ("the", "and", a site's name): it still
 * counts towards how much two blocks share, but sharing only such words never makes a block an edit of another.
 * Looking blocks up by their other words keeps a long, wordy page linear instead of comparing every pair of blocks.
 */
const COMMON = 32;
/** Word-level diffs are exact up to this many cells, then counted by word (a runaway guard, never reached by prose). */
const LCS_CELLS = 1_000_000;

function fnv(text: string, seed = 0x811c9dc5): number {
  let hash = seed;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const UNIT = '(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|wks?|weeks?|mo|mos|months?|y|yrs?|years?)';
const COUNTED = '(?:views?|likes?|comments?|repl(?:y|ies)|points?|followers?|following|shares?|stars?|upvotes?|votes?|reactions?|subscribers?|watching|online|members?|reads?|retweets?|reposts?|downloads?|clicks?|forks?|answers?|people|users?|visitors?|hits?|plays?|listens?|ratings?|reviews?)';
const NUMBER = '\\d[\\d,.]*\\s?[kmb]?';

/** Text that changes on every visit without the page changing: times, dates, ages, counters, ids. */
const NOISE = new RegExp(
  [
    `\\d{4}-\\d{2}-\\d{2}(?:[t ]\\d{1,2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?(?:z|[+-]\\d{2}:?\\d{2})?)?`,
    `\\b\\d{1,2}[/.]\\d{1,2}[/.]\\d{2,4}\\b`,
    `\\b\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\s?[ap]\\.?m\\.?)?(?![\\w])`,
    `\\b\\d{1,2}\\s?[ap]\\.?m\\b\\.?`,
    `\\b${MONTH}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?\\b`,
    `\\b\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH}\\b\\.?(?:,?\\s+\\d{4})?`,
    `\\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\\b`,
    `\\b(?:\\d+|an?|one|a few|several)\\s*${UNIT}\\s+ago\\b`,
    `\\bin\\s+(?:\\d+|an?|one|a few)\\s*(?:minutes?|hours?|days?|weeks?|months?|years?)\\b`,
    `\\b\\d+\\s?(?:s|m|h|d|w|mo|y)\\b(?![.,]\\d)`,
    `\\b(?:just now|today|yesterday|tomorrow|tonight|last (?:night|week|month|year)|this (?:morning|afternoon|evening|week|month|year))\\b`,
    `\\b${NUMBER}(?=\\s*${COUNTED}\\b)`,
    `(?<=\\b${COUNTED}:?\\s*)${NUMBER}\\b`,
    `\\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\b`,
  ].join('|'),
  'giu',
);

const WORDS = new Intl.Segmenter('und', {granularity: 'word'});

/** A word that is an id rather than a word: a hex run or a long mix of letters and digits. */
function randomId(word: string): boolean {
  let digits = 0;
  let letters = 0;
  for (const char of word) {
    if (char >= '0' && char <= '9') digits++;
    else letters++;
  }
  if (digits === 0 || letters === 0) return false;
  if (word.length >= 7 && /^[0-9a-f]+$/i.test(word)) return true;
  return word.length >= 12 && digits >= 2 && letters >= 2;
}

const PLAIN_NUMBER = /^\d[\d,.]*$/;
const CURRENCY = /[$€£¥₹₩%]/u;

/** Reduces one block to word fingerprints, noise masked: each noisy stretch becomes one MASK word. */
export function printBlock(block: PageBlock, withSpans = false): Print {
  const masked: Array<[number, number]> = [...(block.times ?? [])];
  for (const match of block.text.matchAll(NOISE)) masked.push([match.index, match.index + match[0].length]);
  masked.sort((a, b) => a[0] - b[0]);

  const words: Array<{start: number; end: number; text: string}> = [];
  for (const part of WORDS.segment(block.text)) {
    if (part.isWordLike) words.push({start: part.index, end: part.index + part.segment.length, text: part.segment});
  }
  // A short block that is only a figure ("1,204", "Comments (12)") is a counter, unless it is a price.
  const counter = words.length <= 3 && !CURRENCY.test(block.text);

  const hashes: number[] = [];
  const spans: number[] = [];
  let cursor = 0;
  let joined = -1;
  for (const word of words) {
    while (cursor < masked.length && masked[cursor]![1] <= word.start) cursor++;
    const span = masked[cursor];
    const inMask = span !== undefined && span[0] < word.end;
    if (inMask && joined === cursor) {
      spans[spans.length - 1] = word.end;
      continue;
    }
    joined = inMask ? cursor : -1;
    const noise = inMask || randomId(word.text) || (counter && PLAIN_NUMBER.test(word.text));
    hashes.push(noise ? MASK : fnv(word.text.normalize('NFKC').toLowerCase()));
    spans.push(word.start, word.end);
  }
  const print: Print = {kind: Math.max(0, BLOCK_KINDS.indexOf(block.kind)), hashes: Uint32Array.from(hashes)};
  if (withSpans) print.spans = Uint32Array.from(spans);
  return print;
}

export function printPage(blocks: PageBlock[], withSpans = false): Print[] {
  return blocks.map(block => printBlock(block, withSpans));
}

/** A block with no words, or only noise ("3h ago"), never counts as a change. */
function quiet(print: Print): boolean {
  return print.hashes.every(hash => hash === MASK);
}

/** The stored form: [version, blocks, then per block (kind << 24 | words) and its word fingerprints]. */
export function encode(prints: Print[]): Uint32Array {
  const size = 2 + prints.reduce((sum, print) => sum + 1 + print.hashes.length, 0);
  const data = new Uint32Array(size);
  data[0] = VERSION;
  data[1] = prints.length;
  let at = 2;
  for (const print of prints) {
    data[at++] = ((print.kind << 24) | print.hashes.length) >>> 0;
    data.set(print.hashes, at);
    at += print.hashes.length;
  }
  return data;
}

/** Reads the stored form back; anything not written by this version reads as no snapshot. */
export function decode(data: Uint32Array): Print[] | null {
  if (data.length < 2 || data[0] !== VERSION) return null;
  const prints: Print[] = [];
  let at = 2;
  for (let block = 0; block < data[1]!; block++) {
    const head = data[at++];
    if (head === undefined) return null;
    const length = head & 0xffffff;
    if (at + length > data.length) return null;
    prints.push({kind: head >>> 24, hashes: data.slice(at, at + length)});
    at += length;
  }
  return at === data.length ? prints : null;
}

function blockKey(print: Print): string {
  let first = 0x811c9dc5;
  let second = 0x01000193;
  for (const hash of print.hashes) {
    first = Math.imul(first ^ hash, 0x01000193) >>> 0;
    second = Math.imul(second ^ hash, 0x5bd1e995) >>> 0;
  }
  return `${print.hashes.length}:${first}:${second}`;
}

/** The longest run of pairs whose old positions keep their order: the page's unmoved backbone. */
function backbone(pairs: Array<[number, number]>): Array<[number, number]> {
  const tails: number[] = [];
  const previous = new Int32Array(pairs.length).fill(-1);
  for (let index = 0; index < pairs.length; index++) {
    const value = pairs[index]![1];
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (pairs[tails[middle]!]![1] < value) low = middle + 1;
      else high = middle;
    }
    if (low > 0) previous[index] = tails[low - 1]!;
    tails[low] = index;
  }
  const chain: Array<[number, number]> = [];
  for (let index = tails.at(-1) ?? -1; index >= 0; index = previous[index]!) chain.push(pairs[index]!);
  return chain.reverse();
}

function wordSet(print: Print): Set<number> {
  const set = new Set<number>();
  for (const hash of print.hashes) if (hash !== MASK) set.add(hash);
  return set;
}

function dice(a: Set<number>, b: Set<number>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const hash of a) if (b.has(hash)) shared++;
  return (2 * shared) / (a.size + b.size);
}

/** Positions in `now` of words that are new against `old`; `lost` says whether any old (non-noise) word is gone. */
function newWords(old: Uint32Array, now: Uint32Array): {added: number[]; lost: boolean} {
  let head = 0;
  while (head < old.length && head < now.length && old[head] === now[head]) head++;
  let tail = 0;
  while (tail < old.length - head && tail < now.length - head && old[old.length - 1 - tail] === now[now.length - 1 - tail]) tail++;
  const a = old.subarray(head, old.length - tail);
  const b = now.subarray(head, now.length - tail);
  const added: number[] = [];
  if (a.length * b.length <= LCS_CELLS) {
    const width = b.length + 1;
    const table = new Uint32Array((a.length + 1) * width);
    for (let i = a.length - 1; i >= 0; i--) {
      for (let j = b.length - 1; j >= 0; j--) {
        table[i * width + j] = a[i] === b[j] ? table[(i + 1) * width + j + 1]! + 1 : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    let lost = false;
    while (j < b.length) {
      if (i < a.length && a[i] === b[j]) {
        i++;
        j++;
      } else if (i < a.length && table[(i + 1) * width + j]! >= table[i * width + j + 1]!) {
        if (a[i++] !== MASK) lost = true;
      }
      else added.push(head + j++);
    }
    for (; i < a.length; i++) if (a[i] !== MASK) lost = true;
    return {added, lost};
  }
  const left = new Map<number, number>();
  for (const hash of a) left.set(hash, (left.get(hash) ?? 0) + 1);
  b.forEach((hash, j) => {
    const count = left.get(hash) ?? 0;
    if (count > 0) left.set(hash, count - 1);
    else added.push(head + j);
  });
  return {added, lost: [...left].some(([hash, count]) => count > 0 && hash !== MASK)};
}

/** Character ranges of the added words, neighbours joined, noise words left out. */
function wordRanges(print: Print, positions: number[]): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let last = -2;
  for (const position of positions) {
    if (print.hashes[position] === MASK || !print.spans) continue;
    const start = print.spans[position * 2]!;
    const end = print.spans[position * 2 + 1]!;
    const range = ranges.at(-1);
    if (range && position === last + 1) range[1] = end;
    else ranges.push([start, end]);
    last = position;
  }
  return ranges;
}

/** What is new or edited in `now` (the page read with spans) since `old` (the stored snapshot). */
export function comparePages(old: Print[], now: Print[]): PageDiff {
  const pairs: Array<[number, number]> = [];
  const pairedOld = new Int32Array(old.length).fill(-1);
  const pairedNew = new Int32Array(now.length).fill(-1);

  // Unchanged blocks, wherever they moved to.
  const byKey = new Map<string, number[]>();
  old.forEach((print, index) => {
    if (quiet(print)) return;
    const key = blockKey(print);
    const list = byKey.get(key);
    if (list) list.push(index);
    else byKey.set(key, [index]);
  });
  now.forEach((print, index) => {
    if (quiet(print)) return;
    const match = byKey.get(blockKey(print))?.shift();
    if (match === undefined) return;
    pairs.push([index, match]);
    pairedOld[match] = index;
    pairedNew[index] = match;
  });

  // Each unpaired block sits in a stretch between two unmoved neighbours; edits there pair more easily.
  const spine = backbone(pairs);
  const before = new Int32Array(now.length);
  const after = new Int32Array(now.length);
  {
    let spineAt = 0;
    let low = -1;
    for (let index = 0; index < now.length; index++) {
      while (spineAt < spine.length && spine[spineAt]![0] < index) low = spine[spineAt++]![1];
      before[index] = low;
      after[index] = spineAt < spine.length ? spine[spineAt]![1] : old.length;
    }
  }

  // Edited blocks: unpaired new blocks against unpaired old ones that share a word other than a stop-word.
  const oldWords = new Map<number, Set<number>>();
  const spread = new Map<number, number>();
  old.forEach((print, index) => {
    if (quiet(print)) return;
    const set = wordSet(print);
    for (const hash of set) spread.set(hash, (spread.get(hash) ?? 0) + 1);
    if (pairedOld[index] === -1) oldWords.set(index, set);
  });
  const anchors = (set: Set<number>) => [...set].filter(hash => (spread.get(hash) ?? 0) <= COMMON);
  const holders = new Map<number, number[]>();
  for (const [index, set] of oldWords) {
    for (const hash of anchors(set)) {
      const list = holders.get(hash);
      if (list) list.push(index);
      else holders.set(hash, [index]);
    }
  }
  const candidates: Array<{now: number; old: number; score: number}> = [];
  now.forEach((print, index) => {
    if (pairedNew[index] !== -1 || quiet(print)) return;
    const set = wordSet(print);
    const scored = new Set<number>();
    for (const hash of anchors(set)) {
      for (const holder of holders.get(hash) ?? []) {
        if (scored.has(holder)) continue;
        scored.add(holder);
        const score = dice(set, oldWords.get(holder)!);
        const near = holder > before[index]! && holder < after[index]!;
        if (score >= (near ? NEAR : FAR)) candidates.push({now: index, old: holder, score: near ? score + 1 : score});
      }
    }
  });
  candidates.sort((a, b) => b.score - a.score || a.now - b.now);
  const edits = new Map<number, number>();
  for (const {now: index, old: holder} of candidates) {
    if (pairedNew[index] !== -1 || pairedOld[holder] !== -1) continue;
    pairedNew[index] = holder;
    pairedOld[holder] = index;
    edits.set(index, holder);
  }

  // One block swapped for one block in the same spot ("$45" to "$49") is an edit even with no word in common.
  const stretches = new Map<string, number[]>();
  now.forEach((print, index) => {
    if (pairedNew[index] !== -1 || quiet(print)) return;
    const key = `${before[index]}:${after[index]}`;
    const members = stretches.get(key);
    if (members) members.push(index);
    else stretches.set(key, [index]);
  });
  for (const [key, members] of stretches) {
    if (members.length !== 1) continue;
    const [low, high] = key.split(':').map(Number) as [number, number];
    const left: number[] = [];
    for (let holder = low + 1; holder < high && left.length < 2; holder++) if (pairedOld[holder] === -1 && !quiet(old[holder]!)) left.push(holder);
    if (left.length !== 1) continue;
    pairedNew[members[0]!] = left[0]!;
    pairedOld[left[0]!] = members[0]!;
    edits.set(members[0]!, left[0]!);
  }

  const meaningfulOld = old.filter(print => !quiet(print)).length;
  const keptOld = old.filter((print, index) => !quiet(print) && pairedOld[index] !== -1).length;
  const removed = meaningfulOld - keptOld;
  if (meaningfulOld >= 8 && keptOld / meaningfulOld < 0.25) return {changes: [], groups: 0, removed, replaced: true};

  const changes: BlockChange[] = [];
  let groups = 0;
  let open = false;
  now.forEach((print, index) => {
    if (quiet(print)) return;
    let change: BlockChange | null = null;
    const holder = edits.get(index);
    if (pairedNew[index] === -1) change = {index, kind: 'added', ranges: [], group: 0};
    else if (holder !== undefined) {
      const {added, lost} = newWords(old[holder]!.hashes, print.hashes);
      const real = added.filter(position => print.hashes[position] !== MASK);
      if (real.length > 0 || lost) change = {index, kind: 'edited', ranges: wordRanges(print, real), group: 0};
    }
    if (!change) {
      open = false;
      return;
    }
    if (!open) groups++;
    open = true;
    change.group = groups - 1;
    changes.push(change);
  });
  return {changes, groups, removed, replaced: false};
}
