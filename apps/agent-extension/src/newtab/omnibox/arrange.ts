import {switchAction, type Match} from './match.ts';
import {scopeRow} from './scopes.ts';

const MOST_ROWS = 8;
const MOST_YOURS = 4;
const MOST_SUGGESTIONS = 4;

const isSearch = (match: Match) => match.isSearchType === true;
export const isBookmark = (match: Match) => match.type === 'bookmark-title' || /bookmark/i.test(match.iconPath ?? '');
export const isOpenTab = (match: Match) => match.type === 'open-tab' || switchAction(match) >= 0;

type Place = {host: string; path: string};
/** A web address's host without "www." and its path without a trailing slash; nothing for any other address. */
function placeOf(url: string | undefined): Place | undefined {
  if (!url || !URL.canParse(url)) return undefined;
  const {protocol, host, pathname} = new URL(url);
  return /^https?:$/.test(protocol) && host ? {host: host.replace(/^www\./i, '').toLowerCase(), path: pathname.replace(/\/+$/, '')} : undefined;
}
const sameWords = (a: string | undefined, b: string | undefined) => (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase();
const pageKey = (match: Match) => URL.parse(match.destinationUrl ?? '')?.href ?? match.destinationUrl ?? '';

/** Each address once, the first kept: the browser lists a page under history and again under its bookmark or its tab,
 * so this follows `byKind`. */
export function oncePerPage<Navigation extends Match>(navs: readonly Navigation[]): Navigation[] {
  const seen = new Set<string>();
  return navs.filter(nav => !seen.has(pageKey(nav)) && seen.add(pageKey(nav)));
}

/** The person's own first: open tabs, then bookmarks, then history, each in the browser's order. */
const byKind = (navs: readonly Match[]): Match[] => [...navs.filter(isOpenTab), ...navs.filter(nav => !isOpenTab(nav) && isBookmark(nav)), ...navs.filter(nav => !isOpenTab(nav) && !isBookmark(nav))];

/**
 * The site the typed text names: prefer its front page when the browser found it, otherwise keep the browser's
 * best matching destination on that host. One stray visit is not enough to promote it.
 */
export function namedSite<Navigation extends Match>(typed: string, navs: readonly Navigation[]): Navigation | undefined {
  const word = typed.trim().toLowerCase();
  if (word.length < 2 || !/^[a-z0-9][a-z0-9.-]*$/.test(word)) return undefined;
  const host = navs.map(nav => placeOf(nav.destinationUrl)?.host).find(found => found?.startsWith(word));
  if (!host) return undefined;
  const there = navs.filter(nav => placeOf(nav.destinationUrl)?.host === host);
  const front = there.find(nav => placeOf(nav.destinationUrl)!.path === '');
  if (there.length < 2 && !there.some(nav => isBookmark(nav) || isOpenTab(nav))) return undefined;
  return front ?? there[0];
}

/** The matches as the list shows them, for text typed outside a scope. */
export function arranged(matches: readonly Match[], typed: string): Match[] {
  const scopes = matches.filter(match => scopeRow(match));
  const rest = matches.filter(match => !scopeRow(match));
  const searches = rest.filter(isSearch);
  // The search engine's own results pages in history say nothing the search rows do not.
  const results = placeOf(searches[0]?.destinationUrl);
  const navs = oncePerPage(byKind(rest.filter(match => !isSearch(match)))).filter(nav => {
    const place = placeOf(nav.destinationUrl);
    return !(results && place && place.host === results.host && place.path === results.path);
  });
  // The browser's first row leads unless the text names a site of the person's: an address the browser chose stays.
  const browsers = rest[0];
  const site = browsers && !isSearch(browsers) ? undefined : namedSite(typed, navs);
  const first = site ?? browsers;
  const isSiteFirst = first !== undefined && !isSearch(first);
  const yours = navs.filter(nav => !first || pageKey(nav) !== pageKey(first)).slice(0, isSiteFirst ? MOST_YOURS - 1 : MOST_YOURS);
  // What was typed is searched for first; a suggestion that only repeats a row above it (an entity's "GitHub", "Company") goes.
  const said = first && !isSiteFirst ? [first.contents] : [];
  const kept = searches.filter(search => search !== first && !said.some(words => sameWords(words, search.contents)) && said.push(search.contents));
  const typedSearch = kept.find(search => sameWords(search.contents, typed));
  return [...scopes, ...(first ? [first] : []), ...yours, ...(typedSearch ? [typedSearch] : []), ...kept.filter(search => search !== typedSearch).slice(0, MOST_SUGGESTIONS)].slice(0, MOST_ROWS);
}
