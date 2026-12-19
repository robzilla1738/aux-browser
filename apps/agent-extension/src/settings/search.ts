
import {t} from '../strings/t.ts';
import {categoryFor, MENU} from './routes.ts';

export type Field = {title: string; description?: string; terms?: readonly string[]};
/** A section's `terms` find it by what is done in it, where its rows are the person's own (their Spaces, links, apps). */
export type PageDefinition = {page: string; title: string; terms?: readonly string[]; sections: readonly {title: string; fields: readonly Field[]; terms?: readonly string[]}[]};

export type Entry =
  | {kind: 'page'; page: string; title: string; href?: string; terms?: readonly string[]}
  | {kind: 'section'; page: string; pageTitle: string; title: string; terms?: readonly string[]}
  | {kind: 'field'; page: string; pageTitle: string; section: string; title: string; description?: string; terms?: readonly string[]};

export const RESULT_LIMIT = 12;

// The three plugin tabs have the same page heading. Name the tab in
// search while keeping the shared heading as an alias and breadcrumb.
const tabNames: Readonly<Record<string, string>> = {
  'plugins/skills': t('Skills'),
  'plugins/agents': t('Agents & Commands'),
  'plugins/mcps': t('MCPs'),
};

// A folder and its first page can have different names (Memory and Saved
// memories). Either exact label takes precedence over aliases on other pages.
const menuLabels = new Map(MENU.flatMap(section => section.items.flatMap(item => item.page ? [[item.page, item.label] as const] : [])));

// Retain searches by former group names while linking to the current page.
const previousGroups: Readonly<Record<string, readonly string[]>> = {
  [t('Work')]: ['projects', 'recordings', 'routines', 'channels', 'archived-chats'],
  [t('Tools')]: ['lasso', 'mini-popup', 'developers', 'experiments'],
  [t('Experiments')]: ['experiments/webkit', 'experiments/widgets', 'experiments/context-awareness', 'experiments/playbooks', 'live-folders'],
};

export function breadcrumb(entry: Entry): string {
  const category = categoryFor(entry.page);
  if (entry.kind === 'page') return tabNames[entry.page] ? t('Skills & MCPs') : category ?? t('Settings');
  const parent = entry.kind === 'field' && entry.section !== entry.pageTitle && entry.section !== entry.title ? entry.section : undefined;
  return [entry.pageTitle, parent].filter(Boolean).join(' › ');
}

/** Every page, section and field, in page order. Pages under a hidden page and gated sections are left out. */
export function indexOf(pages: readonly PageDefinition[], hidden: readonly string[] = [], hiddenSections?: ReadonlyMap<string, readonly string[]>): Entry[] {
  const shown = pages.filter(({page}) => !hidden.some(prefix => page === prefix || page.startsWith(`${prefix}/`)));
  const entries = shown.flatMap(({page, title: pageTitle, terms, sections}): Entry[] => {
    const tab = tabNames[page];
    const title = tab ?? pageTitle;
    const aliases = [...(terms ?? [])];
    if (tab) aliases.push(pageTitle);
    for (const [group, pages] of Object.entries(previousGroups)) {
      if (pages.includes(page)) aliases.push(group);
    }
    const omitted = hiddenSections?.get(page);
    const visibleSections = omitted?.length ? sections.filter(section => !omitted.includes(section.title)) : sections;
    return [
      {kind: 'page', page, title, ...(aliases.length ? {terms: aliases} : {})},
      ...visibleSections.flatMap((section): Entry[] => [
        {kind: 'section', page, pageTitle: title, title: section.title, ...(section.terms ? {terms: section.terms} : {})},
        ...section.fields.map((field): Entry => ({kind: 'field', page, pageTitle: title, section: section.title, ...field})),
      ]),
    ];
  });
  // Native destinations live outside the settings router. Open the same
  // address as the menu, without going through a second page of controls.
  for (const {items} of MENU) {
    for (const {id, label, href, terms} of items) {
      if (href && !hidden.includes(id)) entries.push({kind: 'page', page: id, title: label, href, terms});
    }
  }
  return entries;
}

/** Case and accents do not count. */
const plain = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const wordsOf = (text: string) => plain(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** How well one typed word matches one text: 0 when it does not. */
export function wordScore(word: string, text: string): number {
  const target = plain(text).trim();
  const at = target.indexOf(word);
  if (at < 0) return 0;
  if (target === word) return 120;
  const words = wordsOf(target);
  if (words.includes(word)) return 105;
  if (at === 0) return 90 - 0.25 * Math.min(target.length - word.length, 20);
  if (words.some(candidate => candidate.startsWith(word))) return 80;
  return 65 - 0.5 * Math.min(at, 20);
}

function weightedTexts(entry: Entry): [text: string, weight: number][] {
  if (entry.kind === 'page') return [[entry.title, 3], ...(entry.terms ?? []).map((term): [string, number] => [term, 2])];
  const texts: [string, number][] = [[entry.title, 3], [entry.pageTitle, 1.5], ...(entry.terms ?? []).map((term): [string, number] => [term, 2])];
  if (entry.kind === 'field') {
    texts.push([entry.section, 1.5]);
    if (entry.description) texts.push([entry.description, 1]);
  }
  return texts;
}

/** The sum over the typed words of each word's best weighted score; 0 when any word matches nothing. */
export function entryScore(entry: Entry, words: readonly string[]): number {
  const texts = weightedTexts(entry);
  let total = 0;
  for (const word of words) {
    const best = Math.max(...texts.map(([text, weight]) => wordScore(word, text) * weight));
    if (best === 0) return 0;
    total += best;
  }
  return total;
}

/** The best twelve, by score, ties in index order. Nothing for a blank query. */
export function search(index: readonly Entry[], query: string): Entry[] {
  const words = wordsOf(query);
  if (!words.length) return [];
  const phrase = words.join(' ');
  const ranked = index.map((entry, order) => {
    const category = entry.kind === 'page' ? categoryFor(entry.page) : undefined;
    const score = entryScore(entry, words);
    // A named alias such as “API key” should find the provider editor ahead
    // of a partial match such as the switch to sync API keys.
    const exact = entry.terms?.some(term => wordsOf(term).join(' ') === phrase);
    const categoryMatch = category && plain(category) === phrase;
    const direct = entry.kind === 'page' && [entry.title, menuLabels.get(entry.page)].some(label => label && wordsOf(label).join(' ') === phrase);
    const boost = words.length * (direct ? 400 : exact || categoryMatch ? 360 : 0);
    return {entry, order, score: Math.max(score, boost)};
  }).filter(({score}) => score > 0).sort((a, b) => b.score - a.score || a.order - b.order);
  // A page, section and field can share a name. Keep the best matching
  // destination once, retaining identically named controls in distinct groups.
  const seen = new Set<string>();
  const results: Entry[] = [];
  for (const {entry} of ranked) {
    const target = [entry.page, entry.title, entry.kind === 'field' && entry.section !== entry.title ? entry.section : ''].join('\0');
    if (seen.has(target)) continue;
    seen.add(target);
    results.push(entry);
    if (results.length === RESULT_LIMIT) break;
  }
  return results;
}

export type SearchKey = {key: string; isComposing: boolean};
export type SearchMove = {kind: 'select'; index: number} | {kind: 'open'} | {kind: 'clear'} | {kind: 'leave'} | undefined;

/** What a key in the search field does (section 4, "Keys in the field"). */
export function searchKey({key, isComposing}: SearchKey, state: {query: string; count: number; selected: number}): SearchMove {
  if (isComposing) return undefined;
  if (key === 'Escape') return state.query ? {kind: 'clear'} : {kind: 'leave'};
  if (!state.count) return undefined;
  if (key === 'ArrowDown') return {kind: 'select', index: (state.selected + 1) % state.count};
  if (key === 'ArrowUp') return {kind: 'select', index: (state.selected - 1 + state.count) % state.count};
  if (key === 'Enter') return {kind: 'open'};
  return undefined;
}
