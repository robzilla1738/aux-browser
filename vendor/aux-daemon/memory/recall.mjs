/** What a memory search hands the model: the helper's ranked chunks, turned into the few that answer
 * the question. The helper's `score` is a rank, so on its own every search returns something. Here a
 * hit must be about the question (its cosine to the query, or the query's own words in it), stale
 * evidence gives way to what is believed now, a subject named in the question brings its page forward,
 * repeats are dropped and the result stops at a size the prompt can afford. Pure. */
import path from 'node:path';
import {CONFIRMED, isArchived, isBriefing, isEpisodic, normalize} from './pages.mjs';

/** A hit at least this close to the question is about it (bekko-a8m cosines: answers measure 0.32 to
 * 0.61 on the bench folder, the helper fixtures and a real memory folder, unrelated pages 0.03 to 0.25). */
export const SIMILARITY_FLOOR = 0.3;
/** A hit that carries the question's own words needs less. */
export const WORD_FLOOR = 0.15;
/** A hit far behind the best one adds nothing unless it has the question's words (on a real folder the answer
 * measured 0.48 to 0.61 and the stragglers behind it 0.30 to 0.36). */
export const RELATIVE_FLOOR = 0.7;
/** How many chunks one page may give a result. */
export const PER_PAGE = 2;
/** The excerpts a result may carry, in characters (about 6,000 tokens; scales up to 48,000 on larger windows). */
export const BUDGET = 24_000;
export const recallBudget = contextWindow => {
  const window = contextWindow && contextWindow > 0 ? contextWindow : 128_000;
  return Math.min(48_000, Math.max(BUDGET, Math.floor(window / 16)));
};
/** How many candidates to ask the index for per query, whatever the result size. */
export const CANDIDATES = 10;

const WEIGHT = {confirmed: 1.2, history: 0.55, subject: 1.1, named: 1.25};
const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'what', 'when', 'where', 'which', 'who', 'whom', 'why', 'how', 'does', 'did', 'was', 'were', 'are', 'has', 'have', 'had',
  'his', 'her', 'their', 'our', 'your', 'you', 'they', 'them', 'she', 'him', 'its', 'about', 'from', 'into', 'any', 'all', 'can', 'could', 'would', 'should', 'user', 'users', 'not',
  'but', 'out', 'use', 'used', 'get', 'got']);

/** The words of a question that carry it: letters and digits, three or more, common words left out. */
export const wordsOf = text => [...new Set(String(text ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(word => word.length >= 3 && !STOP.has(word)))];

/** Whether `text` has `word` as a word of its own, or as the start of one (plural, tense). */
const hasWord = (text, word) => {
  const found = new Set(String(text ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u));
  return found.has(word) || [...found].some(other => other.length > word.length && other.startsWith(word) && other.length - word.length <= 3);
};

/** The question's words that tell hits apart: a word most of the hits carry (the user's own name, the
 * product's) says nothing about which hit answers. With few hits every word counts. */
function telling(words, texts) {
  if (texts.length < 4) return words;
  return words.filter(word => texts.filter(text => hasWord(text, word)).length <= texts.length / 2);
}

/** Whether a question names this subject: its title or one of its other names, as whole words. */
export function names(question, subject) {
  const text = ` ${String(question ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
  return [subject.title, ...subject.aliases].some(name => {
    const wanted = String(name ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    return wanted.length >= 3 && !STOP.has(wanted) && text.includes(` ${wanted} `);
  });
}

const sectionOf = headings => {
  const names = (headings ?? []).map(heading => String(heading).trim().toLowerCase());
  return names.includes(CONFIRMED.toLowerCase()) ? 'confirmed' : names.includes('history') ? 'history' : 'current';
};

/** Two excerpts that say the same thing: neighbouring chunks of one page that share most of their lines,
 * equal once normalized, one inside the other, or sharing nearly all their words. */
function repeats(a, b) {
  if (a.page === b.page && a.lineEnd > a.line && b.lineEnd > b.line) {
    const shared = Math.min(a.lineEnd, b.lineEnd) - Math.max(a.line, b.line) + 1;
    if (shared > Math.min(a.lineEnd - a.line, b.lineEnd - b.line) / 2) return true;
  }
  if (a.key === b.key || (a.key.length > 40 && b.key.includes(a.key)) || (b.key.length > 40 && a.key.includes(b.key))) return true;
  if (a.words.size < 6 || b.words.size < 6) return false;
  let shared = 0;
  for (const word of a.words) if (b.words.has(word)) shared++;
  return shared / (a.words.size + b.words.size - shared) >= 0.8;
}

/** `results`: the memory manager's hits for all `queries` (`path` absolute or memory-relative, `headings`,
 * `excerpt`, `score`, and `similarity` where the helper reports it). `subjects`: the pages' `subjectOf`.
 * Returns the hits to show, best first, each with `page` (memory-relative), `section` and `confirmed`.
 * `history` keeps evidence entries at full weight, for a question about how something came to be. */
export function rank(results, {queries = [], root = '', subjects = [], maxResults = 5, history = false, budget = BUDGET} = {}) {
  const named = new Set(subjects.filter(subject => queries.some(query => names(query, subject))).map(subject => subject.path));
  const textOf = result => `${result.title ?? ''} ${result.excerpt ?? ''}`, words = telling(wordsOf(queries.join(' ')), results.map(textOf));
  const hits = results.map(result => {
    const page = (root && path.isAbsolute(result.path) ? path.relative(root, result.path) : result.path).split(path.sep).join('/').replace(/^memory\//, '');
    // The question's words count as a sign only when at least half of them are there: one common word of five
    // ("live", "check") is in almost any page.
    const section = sectionOf(result.headings), carried = words.filter(word => hasWord(textOf(result), word)).length;
    const worded = (carried > 0 && carried >= words.length / 2) || named.has(page);
    // The helper's score orders hits by rank alone; how close a hit is to the question weighs in where it is known.
    let score = result.score * (typeof result.similarity === 'number' ? 0.5 + result.similarity : 1);
    if (section === 'confirmed') score *= WEIGHT.confirmed;
    if (section === 'history' && !history) score *= WEIGHT.history;
    if (!isBriefing(page) && !isEpisodic(page) && section !== 'history') score *= WEIGHT.subject;
    if (named.has(page)) score *= WEIGHT.named;
    const key = normalize(String(result.excerpt ?? '').replace(/\s+/g, ' '));
    return {...result, page, section, confirmed: section === 'confirmed', worded, score, key, words: new Set(wordsOf(key))};
  }).filter(hit => !isArchived(hit.page) && hit.page !== 'TAXONOMY.md');

  // Without the helper's cosine (an older helper) nothing can be judged off-topic, so everything stays.
  const measured = hits.filter(hit => typeof hit.similarity === 'number'), best = Math.max(0, ...measured.map(hit => hit.similarity));
  const relevant = hits.filter(hit => typeof hit.similarity !== 'number'
    || (hit.worded ? hit.similarity >= WORD_FLOOR : hit.similarity >= SIMILARITY_FLOOR && hit.similarity >= best * RELATIVE_FLOOR));

  const kept = [], perPage = new Map();
  let used = 0;
  for (const hit of relevant.sort((a, b) => b.score - a.score)) {
    if (kept.length >= maxResults) break;
    if ((perPage.get(hit.page) ?? 0) >= PER_PAGE || kept.some(other => repeats(hit, other))) continue;
    const size = String(hit.excerpt ?? '').length;
    if (kept.length && used + size > budget) break;
    used += size;
    perPage.set(hit.page, (perPage.get(hit.page) ?? 0) + 1);
    kept.push(hit);
  }
  return kept.map(({key, words: _words, worded, ...hit}) => hit);
}
