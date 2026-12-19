// Passages from the document the browser actually rendered, with its headings and final URL.
// Reuses a small transient reader-tab pool per World (at most SOURCE_TAB_POOL_SIZE concurrent tabs) so deep research
// reads 4-10 pages cleanly across 1-2 reused tabs instead of spawning dozens/100+ Agent Tabs.
import {getDomain} from 'tldts';
import {extractBlocks} from './read-page.ts';
import {classify, probePage, CHALLENGE_SELECTORS, type Probe} from './security.ts';
import {refusal} from './sites.ts';
import type {Page, World} from '../browser/world.ts';
import type {fetchCoordinator} from '../agent/ask-first/machines.ts';

export type Passage = {index: number; heading: string; text: string; offset?: number};
export type SourcePage = {url: string; title: string; passages: Passage[]; blocks?: Passage[]};
type ReaderHost = {world: World; keepResearchTab?: ((targetId: string, url: string) => boolean) | undefined; coordinator: ReturnType<typeof fetchCoordinator>; admit(): void; permit(url: string): void; checkSite(url: string): Promise<void>};

/** What a source page gives research: its passages, best matches first, up to this many characters (a page read over the
 * network gives the same, engine/research.ts), and how long its page may take to load. */
export const SOURCE_CHARS = 12_000, SOURCE_CHARS_MAX = 24_000, SOURCE_LOAD_MS = 30_000;
/** Concurrent transient reader tabs per browser World; further pages in the same research batch queue and reuse them. */
export const SOURCE_TAB_POOL_SIZE = 2;

export const sourceCharsFor = (contextWindow: number | undefined): number => {
  const window = contextWindow && contextWindow > 0 ? contextWindow : 128_000;
  return Math.min(SOURCE_CHARS_MAX, Math.max(SOURCE_CHARS, Math.floor(window / 16)));
};

/** Minimum readable prose characters extracted to treat a page as readable even if a challenge marker is present (e.g. an
 * embedded Turnstile/reCAPTCHA comment form or leftover Cloudflare script). */
const MIN_READABLE_PROSE = 200;

interface ReaderWaiter {
  signal?: AbortSignal | undefined;
  resolve(page: Page | undefined): void;
  reject(error: unknown): void;
}
interface ReaderSlot {
  busy: boolean;
  waiters: ReaderWaiter[];
}
const readerPools = new WeakMap<World, ReaderSlot[]>();

// Assign reads before site checks start. Each tab hands off to its own next
// source, so a slow earlier page cannot displace a later one in the chat.
function readerSlot(world: World): ReaderSlot {
  let pool = readerPools.get(world);
  if (!pool) {
    pool = Array.from({length: SOURCE_TAB_POOL_SIZE}, () => ({busy: false, waiters: []}));
    readerPools.set(world, pool);
  }
  const load = (slot: ReaderSlot) => Number(slot.busy) + slot.waiters.length;
  return pool.reduce((best, slot) => load(slot) < load(best) ? slot : best);
}

function acquireReaderSlot(slot: ReaderSlot, signal?: AbortSignal): Promise<Page | undefined> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (!slot.busy) {
    slot.busy = true;
    return Promise.resolve(undefined);
  }
  return new Promise<Page | undefined>((resolve, reject) => {
    const waiter: ReaderWaiter = {
      signal,
      resolve(page) {
        signal?.removeEventListener('abort', onAbort);
        resolve(page);
      },
      reject(error) {
        signal?.removeEventListener('abort', onAbort);
        reject(error);
      },
    };
    const onAbort = () => {
      const idx = slot.waiters.indexOf(waiter);
      if (idx >= 0) slot.waiters.splice(idx, 1);
      reject(signal!.reason);
    };
    signal?.addEventListener('abort', onAbort, {once: true});
    slot.waiters.push(waiter);
  });
}

function releaseReaderSlot(slot: ReaderSlot, reusable: Page | undefined): boolean {
  while (slot.waiters.length > 0) {
    const next = slot.waiters.shift()!;
    if (next.signal?.aborted) continue;
    next.resolve(reusable);
    return reusable !== undefined;
  }
  slot.busy = false;
  return false;
}

export async function readSourcePage(host: ReaderHost, address: string, query: string, signal?: AbortSignal, maxChars = SOURCE_CHARS): Promise<SourcePage> {
  // A redirect may stay within the source's registrable site (http to https, www. or not, another subdomain), never leave it.
  const requested = new URL(address), site = getDomain(requested.hostname, {allowPrivateDomains: true}) ?? requested.hostname;
  const admit = async (url: string) => {
    signal?.throwIfAborted();
    host.admit();
    host.permit(url);
    await host.checkSite(url);
    if (!/^https?:$/.test(new URL(url).protocol) || await refusal(url, [site])) throw new Error('The source redirected outside its admitted site.');
  };
  const slot = readerSlot(host.world);
  const reused = await acquireReaderSlot(slot, signal);
  let page = reused?.closed ? undefined : reused;
  let free: (() => Promise<void>) | undefined, closing: Promise<unknown> | undefined;
  let healthy = false;
  const close = () => {
    if (!page) return Promise.resolve();
    return closing ??= page.close();
  };
  const stop = () => { void close().catch(() => {}); };
  signal?.addEventListener('abort', stop, {once: true});
  try {
    await admit(address);
    signal?.throwIfAborted();
    if (!page || page.closed) page = await host.world.openTab();
    if (signal?.aborted) {
      await close().catch(() => {});
      signal.throwIfAborted();
    }
    free = await host.coordinator.hold(page.sessionId, {name: 'sites', types: new Set(['Document']), async judge(event) {
      if (event.request.method !== 'GET') return 'fail';
      try { await admit(event.request.url); return 'continue'; } catch { return 'fail'; }
    }});
    await page.goto(address, {timeout: SOURCE_LOAD_MS});
    await admit(page.url());
    const finding = classify(await page.inWorld<Probe>(probePage as never, CHALLENGE_SELECTORS));
    const extracted = await passages(page, query, maxChars);
    if (finding && (!extracted || extracted.proseChars < MIN_READABLE_PROSE)) {
      throw new Error('The site requires a person to continue. Its page could not be read.');
    }
    if (!extracted) throw new Error('The source has no readable passages.');
    const source = extracted.source;
    await admit(source.url);
    if (source.url !== page.url()) throw new Error('The page changed while reading the source.');
    healthy = true;
    return source;
  } finally {
    signal?.removeEventListener('abort', stop);
    await free?.().catch(() => {});
    const canReuse = healthy && !signal?.aborted && !!page && !page.closed;
    const passed = releaseReaderSlot(slot, canReuse ? page : undefined);
    if (!passed && canReuse && page && host.keepResearchTab?.(page.targetId, page.url())) {
      await host.world.releasePage(page.targetId);
    } else if (!passed) await close().catch(() => {});
  }
}

async function passages(page: Page, query: string, maxChars = SOURCE_CHARS): Promise<{source: SourcePage; proseChars: number} | undefined> {
  const read = await page.inWorld<ReturnType<typeof extractBlocks>>(extractBlocks as never, {links: false, research: true});
  const blocks: Passage[] = [];
  let heading = '', proseChars = 0;
  for (const [index, block] of read.blocks.entries()) {
    if (block.type === 'heading') { heading = block.text.slice(0, 240); continue; }
    if (block.type === 'rule' || !block.text.trim()) continue;
    proseChars += block.text.trim().length;
    blocks.push({index, heading, text: block.text});
  }
  if (!blocks.length) return undefined;
  const selected = rankPassages(blocks, query, maxChars);
  const reusable = !read.cut && !read.loading && !read.transient;
  return {source: {url: read.url, title: read.title, passages: selected, ...reusable && {blocks}}, proseChars};
}

const segments = new Intl.Segmenter('und', {granularity: 'word'});

function* words(text: string) {
  for (const {segment, index, isWordLike} of segments.segment(text)) {
    if (isWordLike || /\p{Sc}/u.test(segment)) yield {term: segment.toLowerCase(), index};
  }
}

// Keep the broad coverage score. Within a paragraph, center the excerpt on the
// tightest cluster of distinct query concepts, not on a boilerplate first hit.
function rankedEvidence(blocks: readonly Passage[], query: string) {
  const terms = new Set(Array.from(words(query), word => word.term));
  const phrase = query.trim().toLowerCase();
  return blocks.map(block => {
    const hits = new Set<string>();
    const recent = new Map<string, number>();
    let focus = 0, best = 0;
    const exact = phrase ? block.text.toLowerCase().indexOf(phrase) : -1;
    for (const {term, index} of words(block.text)) {
      if (!terms.has(term)) continue;
      hits.add(term);
      recent.delete(term);
      recent.set(term, index);
      for (const [key, at] of recent) {
        if (at >= index - 240) break;
        recent.delete(key);
      }
      const first = recent.values().next().value ?? index;
      const nearby = block.text.slice(first, index + term.length + 48);
      const score = recent.size + 0.25 / (1 + index - first) + (/[\p{Sc}%]|\d/u.test(nearby) ? 0.1 : 0);
      if (score > best) {
        focus = first;
        best = score;
      }
    }
    for (const {term} of words(block.heading)) if (terms.has(term)) hits.add(term);
    const matchesPhrase = exact >= 0 && terms.size > 1 && hits.size === terms.size;
    return {block, focus: matchesPhrase ? exact : focus, score: hits.size, best: best + Number(matchesPhrase)};
  }).sort((a, b) => b.score - a.score || b.best - a.best || a.block.index - b.block.index);
}

export function citationExcerpt(passages: readonly Passage[], query: string): string {
  return rankedEvidence(passages, query)[0]?.block.text ?? '';
}

/** Keep stable positions, even when the best evidence lies deep inside a long paragraph. */
export function rankPassages(blocks: readonly Passage[], query: string, maxChars: number): Passage[] {
  const selected: Passage[] = [];
  const seen = new Map<string, Set<string>>();
  let left = maxChars;
  for (const {block, focus} of rankedEvidence(blocks, query)) {
    if (left <= 0) break;
    const texts = seen.get(block.heading) ?? new Set<string>();
    if (texts.has(block.text)) continue;
    texts.add(block.text);
    seen.set(block.heading, texts);
    const offset = Math.max(0, Math.min(block.text.length - left, focus - Math.floor(left / 3)));
    const text = block.text.slice(offset, offset + left);
    selected.push({...block, text, ...offset && {offset}});
    left -= text.length;
  }
  return selected.sort((a, b) => a.index - b.index);
}
