import {decodeText} from './decode.ts';
export {decodeText} from './decode.ts';
import {DOMParser, parseHTML} from 'linkedom';
import {cleanItems, cut, LIVE_LIMITS, webUrl, type FeedSource, type FoundFeed, type LiveItem} from '../../../shared/live-folder.ts';
import {discard, freshFor, readBody, send, statusError, USER_AGENT, type Reach} from './http.ts';
import {FetchError, type FetchContext, type FetchResult, type SourceDriver, type Validators} from './source.ts';

const ACCEPT = 'application/rss+xml, application/atom+xml, application/feed+json, application/xml;q=0.9, text/xml;q=0.9, text/html;q=0.8, */*;q=0.5';
const ATOM = 'http://www.w3.org/2005/Atom', CONTENT = 'http://purl.org/rss/1.0/modules/content/', RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const FEED_TYPES: Record<string, FoundFeed['type']> = {'application/rss+xml': 'rss', 'application/atom+xml': 'atom', 'application/feed+json': 'json', 'application/json': 'json'};
/** Redirects followed for one fetch: a loop's guard, past any real chain of moves. */
const HOPS = 10;
const TOO_LARGE = 'This feed is larger than 10 MB.';

export type ParsedFeed = {title?: string; items: LiveItem[]; ttlMs?: number};

/** The little of linkedom's XML elements read here (the daemon has no DOM types). */
type Node = {tagName: string; textContent: string | null; children: Iterable<Node>; parentElement: Node | null; getAttribute(name: string): string | null};

/** An element's namespace and local name. linkedom's XML mode keeps qualified names without namespaces, so the prefix is
 * looked up in the `xmlns` declarations around the element, as an XML parser does. */
function nameOf(element: Node): [ns: string, local: string] {
  const colon = element.tagName.indexOf(':'), prefix = colon < 0 ? '' : element.tagName.slice(0, colon);
  const declaration = prefix ? `xmlns:${prefix}` : 'xmlns';
  for (let at: Node | null = element; at; at = at.parentElement) {
    const ns = at.getAttribute(declaration);
    if (ns !== null) return [ns, element.tagName.slice(colon + 1)];
  }
  return ['', element.tagName.slice(colon + 1)];
}
const childrenOf = (element: Node, ns: string, local: string) => [...element.children].filter(child => {
  const [childNs, childLocal] = nameOf(child);
  return childNs === ns && childLocal === local;
});
const childOf = (element: Node, ns: string, local: string): Node | undefined => childrenOf(element, ns, local)[0];
const textOf = (element: Node | undefined) => element?.textContent?.trim() || undefined;

/** `href` resolved against the element's xml:base (and its parents'), then the feed's address. */
function resolve(href: string | null | undefined, element: Node, url: string): string | undefined {
  const bases: string[] = [];
  for (let at: Node | null = element; at; at = at.parentElement) bases.push(at.getAttribute('xml:base') ?? '');
  const base = bases.reduceRight((base, next) => next && URL.canParse(next, base) ? new URL(next, base).href : base, url);
  return href?.trim() && URL.canParse(href.trim(), base) ? new URL(href.trim(), base).href : undefined;
}

/** Text as an HTML fragment reads: tags dropped, entities decoded. A feed's titles and descriptions are often escaped HTML. */
function htmlText(value: string): string {
  if (!value.includes('<') && !value.includes('&')) return value;
  const {document} = parseHTML(`<!doctype html><html><head></head><body>${value}</body></html>`);
  for (const element of document.body.querySelectorAll('script, style')) element.remove();
  return document.body.textContent ?? '';
}
/** Plain text with HTML's entities decoded: XML knows only five, so `&nbsp;` and the like are left as written. */
const plainText = (value: string) => value.includes('&') ? htmlText(value.replaceAll('<', '&lt;')) : value;

/** A title for an item with none: the start of its text, else its address's host and path. */
function untitled(text: string | undefined, url: string | undefined): string {
  const all = cut(text ?? '', LIVE_LIMITS.title);
  // Past 80 characters, cut at the last whole word.
  if (all.length > 80) return `${all.slice(0, 81).replace(/\s*\S*$/, '') || cut(all, 80)}…`;
  if (all) return all;
  if (!url || !URL.canParse(url)) return '';
  const {host, pathname} = new URL(url);
  return pathname === '/' ? host : host + pathname;
}

/** An Atom `<link>` to show: rel alternate (or none), HTML first. */
function alternate(element: Node, ns: string, url: string): string | undefined {
  const links = childrenOf(element, ns, 'link').filter(link => (link.getAttribute('rel')?.trim().toLowerCase() || 'alternate') === 'alternate' && link.getAttribute('href'));
  const type = (link: Node) => link.getAttribute('type')?.split(';')[0]?.trim().toLowerCase();
  const best = links.find(link => type(link) === 'text/html') ?? links.find(link => !type(link)) ?? links[0];
  return best && resolve(best.getAttribute('href'), best, url);
}

/** An Atom text construct as plain text (`type` text, html or xhtml). */
function atomText(element: Node | undefined): string | undefined {
  if (!element) return undefined;
  const type = element.getAttribute('type')?.trim().toLowerCase(), text = element.textContent ?? '';
  return (type === 'html' || type === 'text/html' ? htmlText(text) : plainText(text)).trim() || undefined;
}

/** An RSS 2.0 or 1.0 `<item>`, its elements in `ns`. */
function rssItem(item: Node, ns: string, url: string): LiveItem {
  const guid = childOf(item, ns, 'guid'), id = textOf(guid);
  const permalink = guid && guid.getAttribute('isPermaLink')?.trim().toLowerCase() !== 'false' ? id : undefined;
  const href = resolve(textOf(childOf(item, ns, 'link')), item, url) ?? alternate(item, ATOM, url) ?? resolve(permalink, item, url);
  const title = textOf(childOf(item, ns, 'title')), description = textOf(childOf(item, ns, 'description')) ?? textOf(childOf(item, CONTENT, 'encoded'));
  return {key: id ?? href ?? '', title: (title && htmlText(title).trim()) || untitled(description && htmlText(description), href), url: href ?? ''};
}

function atomEntry(entry: Node, ns: string, url: string): LiveItem {
  const id = textOf(childOf(entry, ns, 'id')), href = alternate(entry, ns, url) ?? webUrl(id);
  const title = atomText(childOf(entry, ns, 'title')) ?? untitled(atomText(childOf(entry, ns, 'summary') ?? childOf(entry, ns, 'content')), href);
  return {key: id ?? href ?? '', title, url: href ?? ''};
}

function jsonFeed(text: string, url: string): ParsedFeed | null {
  let feed: Record<string, unknown>;
  try {
    feed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!feed || typeof feed !== 'object' || typeof feed.version !== 'string' || !/^https?:\/\/jsonfeed\.org\/version\//.test(feed.version) || !Array.isArray(feed.items)) return null;
  const string = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined;
  const items = feed.items.filter(item => item && typeof item === 'object').map((item: Record<string, unknown>) => {
    const id = typeof item.id === 'number' ? String(item.id) : string(item.id);
    const link = string(item.url) ?? string(item.external_url), href = link && URL.canParse(link, url) ? new URL(link, url).href : undefined;
    const html = string(item.content_html);
    return {key: id ?? href ?? '', title: string(item.title) ?? untitled(string(item.summary) ?? string(item.content_text) ?? (html && htmlText(html)), href), url: href ?? ''};
  });
  const title = string(feed.title);
  return {...title ? {title: cut(title, LIVE_LIMITS.title)} : {}, items: cleanItems(items)};
}

/** A feed's title, items in the feed's order and `ttl`, or null when `text` isn't a feed. `baseUrl`: the address it came from,
 * which relative links resolve against. */
export function parseFeed(text: string, contentType: string | undefined, baseUrl: string): ParsedFeed | null {
  const start = text.trimStart()[0];
  if (start === '{' || /[/+]json\b/i.test(contentType ?? '')) return jsonFeed(text, baseUrl);
  if (start !== '<') return null;
  let root: Node | null | undefined;
  try {
    root = new DOMParser().parseFromString(text, 'text/xml').documentElement as unknown as Node | null | undefined;
  } catch {
    return null;
  }
  if (!root) return null;
  const [rootNs, rootLocal] = nameOf(root);
  let feed: {title: string | undefined; items: LiveItem[]; ttl?: string | undefined};
  if (rootLocal === 'rss') {
    const channel = childOf(root, rootNs, 'channel');
    feed = channel
      ? {title: htmlText(textOf(childOf(channel, rootNs, 'title')) ?? ''), items: childrenOf(channel, rootNs, 'item').map(item => rssItem(item, rootNs, baseUrl)), ttl: textOf(childOf(channel, rootNs, 'ttl'))}
      : {title: undefined, items: []};
  } else if (rootLocal === 'RDF' && rootNs === RDF) {
    // RSS 1.0 (and 0.90): the channel and the items sit side by side, in the RSS namespace the channel names.
    const channel = [...root.children].find(child => nameOf(child)[1] === 'channel'), ns = channel ? nameOf(channel)[0] : '';
    feed = {title: htmlText((channel && textOf(childOf(channel, ns, 'title'))) ?? ''), items: childrenOf(root, ns, 'item').map(item => rssItem(item, ns, baseUrl))};
  } else if (rootLocal === 'feed' && (rootNs === ATOM || rootNs === '')) {
    feed = {title: atomText(childOf(root, rootNs, 'title')), items: childrenOf(root, rootNs, 'entry').map(entry => atomEntry(entry, rootNs, baseUrl))};
  } else {
    return null;
  }
  const title = feed.title && cut(feed.title, LIVE_LIMITS.title), ttl = Number(feed.ttl);
  return {...title ? {title} : {}, items: cleanItems(feed.items), ...ttl > 0 && Number.isFinite(ttl) ? {ttlMs: ttl * 60_000} : {}};
}

/** The feeds a page names (`<link rel="alternate">` of a feed type), in the page's order, each once. */
export function findFeeds(html: string, pageUrl: string): FoundFeed[] {
  const {document} = parseHTML(html);
  const baseHref = document.querySelector('base[href]')?.getAttribute('href')?.trim();
  const base = baseHref && URL.canParse(baseHref, pageUrl) ? new URL(baseHref, pageUrl).href : pageUrl;
  const pageTitle = cut(document.title ?? '', LIVE_LIMITS.title), seen = new Set<string>(), found: FoundFeed[] = [];
  for (const link of document.querySelectorAll('link[rel][href]')) {
    const rel = (link.getAttribute('rel') ?? '').toLowerCase().split(/\s+/), href = (link.getAttribute('href') ?? '').trim();
    const type = FEED_TYPES[(link.getAttribute('type') ?? '').split(';')[0]!.trim().toLowerCase()];
    const url = type && rel.includes('alternate') && URL.canParse(href, base) ? webUrl(new URL(href, base).href) : undefined;
    if (!type || !url || seen.has(url)) continue;
    seen.add(url);
    found.push({url, type, title: cut(link.getAttribute('title') ?? '', LIVE_LIMITS.title) || pageTitle || new URL(url).hostname});
  }
  return found;
}

const isHtml = (contentType: string | undefined, text: string) =>
  /^\s*(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType ?? '') || /^\s*(?:<!doctype html|<html[\s>])/i.test(text);

/** GETs `url`, following redirects by hand. `moved`: every hop was permanent (301, 308), so the source moved for good. */
async function get(url: string, headers: Record<string, string>, reach: Reach): Promise<{response: Response; url: string; moved: boolean}> {
  let moved = true;
  for (let hop = 0; hop <= HOPS; hop++) {
    const response = await send(reach, url, headers, 'manual'), location = response.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) return {response, url, moved: moved && hop > 0};
    discard(response);
    const next = URL.canParse(location, url) ? webUrl(new URL(location, url).href) : undefined;
    if (!next) throw new FetchError('invalid', `${new URL(url).host} sent Aux to an address that isn’t on the web.`);
    moved &&= response.status === 301 || response.status === 308;
    url = next;
  }
  throw new FetchError('invalid', `${new URL(url).host} redirects too many times.`);
}

const validatorsOf = (headers: Headers, fallback: Validators = {}): Validators => {
  const etag = headers.get('etag') ?? fallback.etag, lastModified = headers.get('last-modified') ?? fallback.lastModified;
  return {...etag ? {etag} : {}, ...lastModified ? {lastModified} : {}};
};

/** One feed fetch: the result, or the page found at `url` instead of a feed. */
async function load(url: string, context: FetchContext, validators: Validators): Promise<{result: FetchResult} | {page: string; url: string}> {
  const headers = {accept: ACCEPT, 'user-agent': USER_AGENT,
    ...validators.etag ? {'if-none-match': validators.etag} : {}, ...validators.lastModified ? {'if-modified-since': validators.lastModified} : {}};
  const {response, url: at, moved} = await get(url, headers, context);
  const movedTo = moved ? {movedTo: at} : {}, fresh = freshFor(response.headers);
  if (response.status === 304) {
    discard(response);
    return {result: {status: 'not-modified', ...validatorsOf(response.headers, validators), ...fresh ? {freshMs: fresh} : {}, ...movedTo}};
  }
  if (!response.ok) throw statusError(response, at);
  const contentType = response.headers.get('content-type') ?? undefined;
  const text = decodeText(await readBody(response, context, at, TOO_LARGE), contentType), feed = parseFeed(text, contentType, at);
  if (feed) {
    const freshMs = Math.max(fresh ?? 0, feed.ttlMs ?? 0);
    return {result: {status: 'ok', items: feed.items, ...feed.title ? {title: feed.title} : {}, ...validatorsOf(response.headers), ...freshMs ? {freshMs} : {}, ...movedTo}};
  }
  if (isHtml(contentType, text)) return {page: text, url: at};
  throw new FetchError('invalid', 'This address isn’t a feed.');
}

export const feedDriver: SourceDriver<FeedSource> = {
  kind: 'feed',
  everyMs: 15 * 60_000,
  async fetch(source, context) {
    const first = await load(source.url, context, context.validators);
    if ('result' in first) return first.result;
    const feeds = findFeeds(first.page, first.url);
    if (!feeds[0]) throw new FetchError('invalid', 'This page doesn’t name a feed.');
    // The page's first feed, which the folder follows from now on.
    const second = await load(feeds[0].url, context, {});
    if (!('result' in second)) throw new FetchError('invalid', 'The feed this page names isn’t one Aux can read.');
    return {...second.result, movedTo: second.result.movedTo ?? feeds[0].url, ...second.result.status === 'ok' ? {feeds} : {}};
  },
};
