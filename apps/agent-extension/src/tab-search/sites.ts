
/** One page the person has: a history entry, a bookmark or an open tab. */
export type Page = {url: string; title?: string; visits?: number; typed?: number; lastVisit?: number; isBookmarked?: boolean; isOpen?: boolean};

/** Everything known about one site (a host without "www."). */
type Entry = {
  host: string;
  /** The front page's address, as it was visited: its scheme and its "www." if it had one. */
  url: string;
  /** The front page's own title, where the person has been there. */
  title?: string;
  urls: Set<string>;
  visits: number;
  typed: number;
  lastVisit: number;
  isBookmarked: boolean;
  isOpen: boolean;
};

export type SiteIndex = ReadonlyMap<string, Entry>;

/** The site leading the list, and the whole address the field would hold with its completion accepted. */
export type Site = {host: string; url: string; title?: string; completion: string};

const DAY_MS = 86_400_000;

/** An address's host without "www.", and whether it is the site's front page; nothing for anything but the web. */
function placeOf(url: string): {host: string; origin: string; isFront: boolean} | undefined {
  const page = URL.parse(url);
  if (!page || !/^https?:$/.test(page.protocol) || !page.hostname) return undefined;
  return {host: page.hostname.replace(/^www\./, ''), origin: page.origin, isFront: page.pathname === '/' && !page.search};
}

/** The address a page is known by: without its fragment or a trailing slash. */
export const pageKey = (url: string): string => {
  const page = URL.parse(url);
  if (!page) return url;
  page.hash = '';
  return page.href.replace(/\/$/, '');
};

function add(index: Map<string, Entry>, page: Page): void {
  const place = placeOf(page.url);
  if (!place) return;
  const key = pageKey(page.url);
  const entry = index.get(place.host) ?? {host: place.host, url: `${place.origin}/`, urls: new Set(), visits: 0, typed: 0, lastVisit: 0, isBookmarked: false, isOpen: false};
  if (!index.has(place.host)) index.set(place.host, entry);
  // The same page from history, a bookmark and a tab counts its visits once.
  if (!entry.urls.has(key)) {
    entry.urls.add(key);
    entry.visits += page.visits ?? 0;
    entry.typed += page.typed ?? 0;
  }
  entry.lastVisit = Math.max(entry.lastVisit, page.lastVisit ?? 0);
  entry.isBookmarked ||= page.isBookmarked === true;
  entry.isOpen ||= page.isOpen === true;
  if (place.isFront) {
    entry.url = `${place.origin}/`;
    entry.title ||= page.title?.trim() || undefined;
  }
}

export function siteIndex(pages: Iterable<Page>): SiteIndex {
  const index = new Map<string, Entry>();
  for (const page of pages) add(index, page);
  return index;
}

/** Visits and typed visits, the typed ones counting most, worth less the longer ago; a bookmark or an open tab adds to it. */
export function frecency(entry: Pick<Entry, 'visits' | 'typed' | 'lastVisit' | 'isBookmarked' | 'isOpen'>, now: number): number {
  const age = entry.isOpen ? 0 : (now - entry.lastVisit) / DAY_MS;
  const weight = age <= 4 ? 1 : age <= 14 ? 0.7 : age <= 31 ? 0.5 : age <= 90 ? 0.3 : 0.1;
  return (entry.visits + 5 * entry.typed + (entry.isBookmarked ? 10 : 0) + (entry.isOpen ? 10 : 0)) * weight;
}

/** A page's own worth, 0 to 1, for ranking it among the pages a query found. */
export const pageWorth = (page: Pick<Page, 'visits' | 'typed' | 'lastVisit'>, now: number): number =>
  1 - 1 / (1 + frecency({visits: page.visits ?? 0, typed: page.typed ?? 0, lastVisit: page.lastVisit ?? 0, isBookmarked: false, isOpen: false}, now) / 10);

/** One stray visit does not make a site the person's; one letter needs a site they type or keep. */
const isFamiliar = (entry: Entry, typedLength: number) =>
  typedLength === 1 ? entry.typed >= 1 || entry.isBookmarked || entry.isOpen : entry.typed >= 1 || entry.visits >= 2 || entry.isBookmarked || entry.isOpen;

export function siteFor(typed: string, index: SiteIndex, now: number, more: readonly Page[] = []): Site | undefined {
  const lead = /^(?:https?:\/\/)?(?:www\.)?/i.exec(typed)![0];
  const word = typed.slice(lead.length).toLowerCase();
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(word)) return undefined;
  const found = new Map<string, Entry>();
  for (const [host, entry] of index) if (host.startsWith(word)) found.set(host, entry);
  // A page found for this query adds to its site's entry, on a copy: the index the next keystroke reads stays as it is.
  for (const page of more) {
    const host = placeOf(page.url)?.host;
    if (!host?.startsWith(word)) continue;
    const known = found.get(host);
    if (known && known === index.get(host)) found.set(host, {...known, urls: new Set(known.urls)});
    add(found, page);
  }
  const best = [...found.values()]
    .filter(entry => isFamiliar(entry, word.length))
    .sort((a, b) => frecency(b, now) - frecency(a, now) || a.host.length - b.host.length || a.host.localeCompare(b.host))[0];
  if (!best) return undefined;
  // The rest of the host after what was typed, in the case the person typed it.
  return {host: best.host, url: best.url, title: best.title, completion: typed + best.host.slice(word.length)};
}
