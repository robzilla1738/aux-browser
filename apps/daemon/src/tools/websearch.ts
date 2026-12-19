import {parseHTML} from 'linkedom';
import {getDomain} from 'tldts';
import {Type} from 'typebox';
import {nanoid} from '../ids.ts';
import {text, type Tool} from './common.ts';
import {buildWebSearchToolResult} from './helpers.ts';

/** Each query asks its engine for `PER_QUERY` results (Brave's most for one request); the model asks up to `MAX_QUERIES`
 * queries and `max_results` merged results, `DEFAULT_RESULTS` unless it says. */
export const PER_QUERY = 20, MAX_QUERIES = 10, DEFAULT_RESULTS = 20, MAX_RESULTS = MAX_QUERIES * PER_QUERY;
export const CACHE_MS = 5 * 60_000, CACHE_ENTRIES = 64, REDIRECTS_AT_ONCE = 3;
export const NO_BROWSER = 'Web search needs the Aux browser.';
const FALLBACK_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
/** The headers a browser sends for a page it navigates to (6.2, the table). */
export const BROWSER_HEADERS: Readonly<Record<string, string>> = {
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'none', 'Sec-Fetch-User': '?1', 'Upgrade-Insecure-Requests': '1',
};

export interface SearchResult {url: string; title: string; snippet: string; publishedAtText?: string; sourceName?: string;
  /** Where the result was read (its search page), and the link's `ping` beacon: what a click on it sends. */
  from?: string; ping?: string}
/** A query refused as limited (a bot challenge, 403, 429 or 503): the no-results error then says so. */
export class SearchLimitedError extends Error {
  override name = 'SearchLimitedError';
}
/** Google answered with its consent page (consent.google.com) for this browser profile: no search runs until it is accepted. */
export class SearchConsentError extends Error {
  override name = 'SearchConsentError';
}
export const consentNeeded = (page: string) => `Google is asking for consent in this browser profile: open ${page} in the browser, accept it, then search again.`;
/** Whether an address is Google's consent page. */
export const isConsentPage = (url: string) => {
  try {
    return new URL(url).hostname === 'consent.google.com';
  } catch {
    return false;
  }
};

/** A cookie site (scheme and registrable domain, by the public suffix list with its private part, so each hosting tenant such
 * as `you.github.io` is a site of its own, as browsers count it): a hop reached from another one is cross-site. */
export const siteOf = (url: URL) => `${url.protocol}//${getDomain(url.hostname, {allowPrivateDomains: true}) ?? url.hostname}`;

type BrowserFetch = (url: string, init?: RequestInit) => Promise<Response>;
/** The chat's browser fetch (6.2, steps 1 to 4): `send` is the chat's bound DevTools client (for the browser's user agent),
 * `cookiesFor` the profile's cookies for an address, as a `Cookie` header (empty when there are none or it may not be read);
 * `crossSite`: the address was reached by a redirect from another site. */
export function createBrowserFetch({send, cookiesFor, permitUrl}: {
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown>;
  cookiesFor(url: string, crossSite: boolean): Promise<string>;
  /** The chat's network check for the current tool call; throws to refuse. */
  permitUrl(url: string): void | Promise<void>;
}) {
  let agent: Promise<string> | undefined;
  const userAgent = () => agent ??= send('Browser.getVersion').then(reply => (reply as {userAgent?: string}).userAgent || FALLBACK_AGENT, () => FALLBACK_AGENT);
  return async (url: string, init: RequestInit = {}): Promise<Response> => {
    init.signal?.throwIfAborted();
    await permitUrl(url);
    // Caller credentials lose forwarding authority permanently when a redirect changes origin. Browser cookies below
    // are looked up separately for each approved URL, never copied from the previous response's request.
    const forwarded = new Headers(init.headers), sites = new Set<string>();
    let previousOrigin = new URL(url).origin;
    const headersFor = async (target: string) => {
      init.signal?.throwIfAborted();
      const address = new URL(target), origin = address.origin, site = siteOf(address), crossSite = [...sites].some(earlier => earlier !== site);
      sites.add(site);
      if (origin !== previousOrigin) for (const name of ['cookie', 'authorization', 'proxy-authorization']) forwarded.delete(name);
      previousOrigin = origin;
      const headers = new Headers(forwarded);
      if (!headers.has('cookie')) {
        const cookies = await cookiesFor(target, crossSite).catch(() => '');
        if (cookies) headers.set('cookie', cookies);
      }
      init.signal?.throwIfAborted();
      if (!headers.has('user-agent')) headers.set('user-agent', await userAgent());
      for (const [name, value] of Object.entries(BROWSER_HEADERS)) if (!headers.has(name)) headers.set(name, value);
      // A header given as '' is one the caller's request doesn't send (a beacon has no Sec-Fetch-User).
      return Object.fromEntries([...headers].filter(([, value]) => value !== ''));
    };
    return navigate(url, headersFor, permitUrl, init.signal ?? undefined, init.redirect !== 'manual', init.method ?? 'GET', typeof init.body === 'string' ? init.body : undefined);
  };
}

const MAX_REDIRECTS = 5;
/** A GET sent with exactly these headers (Node's `fetch` replaces `Sec-Fetch-*`), its redirects followed by hand, each
 * through the network check. The answer is a `Response` whose `url` is where it ended. */
async function navigate(url: string, headersFor: (url: string) => Promise<Record<string, string>>, permitUrl: (url: string) => void | Promise<void>, signal?: AbortSignal, follow = true, method = 'GET', payload?: string): Promise<Response> {
  // undici is CommonJS: bundled, its exports arrive as the module's default (as src/http-client.ts loads it). Before 579 this
  // took `request` from the namespace, which the bundle doesn't have, so every Google search through the browser failed.
  const loaded = await import('undici') as typeof import('undici') & {default?: typeof import('undici')};
  const {request} = loaded.default ?? loaded;
  let target = url;
  for (let hops = 0; ; hops++) {
    const reply = await request(target, {method: method as 'GET', headers: await headersFor(target), ...payload === undefined ? {} : {body: payload}, ...signal ? {signal} : {}});
    const location = reply.statusCode >= 300 && reply.statusCode < 400 ? reply.headers.location : undefined;
    if (location && follow && hops < MAX_REDIRECTS) {
      await reply.body.dump();
      target = new URL(String(location), target).href;
      // Google's consent page is where the search ends: it is not loaded (googleSearch tells the person to accept it).
      if (isConsentPage(target)) return ended(new Response(null, {status: 200}), target);
      await permitUrl(target);
      continue;
    }
    const body = Buffer.from(await reply.body.arrayBuffer());
    const response = new Response(reply.statusCode === 204 || reply.statusCode === 304 ? null : body, {status: reply.statusCode,
      headers: Object.entries(reply.headers).flatMap(([name, value]) => (Array.isArray(value) ? value.map(one => [name, one]) : value === undefined ? [] : [[name, String(value)]])) as [string, string][]});
    return ended(response, target);
  }
}
const ended = (response: Response, url: string) => Object.defineProperty(response, 'url', {value: url});

/** A Google redirect link (`/url?q=…`) as its target; anything else as it is, absolute. Only a web address is a result:
 * any other scheme (javascript:, data:, file:, a custom app's) gives none. */
function googleTarget(href: string, base: string): string | undefined {
  try {
    const url = new URL(href, base), target = url.pathname === '/url' ? new URL(url.searchParams.get('q') ?? url.searchParams.get('url') ?? url.href, base) : url;
    return target.protocol === 'http:' || target.protocol === 'https:' ? target.href : undefined;
  } catch {
    return undefined;
  }
}
const LEADING_DATE = /^((?:[A-Z][a-z]{2} \d{1,2}, \d{4})|(?:\d{1,2} [A-Z][a-z]{2} \d{4})|(?:\d+ (?:minute|hour|day|week|month|year)s? ago))\s*[—–-]\s*/;

/** The results of one Google page (6.2, "Parsing the page"): each `div[data-rpos]` block, up to `limit`. */
export function parseGoogleResults(html: string, limit = PER_QUERY, base = 'https://www.google.com'): SearchResult[] {
  const {document} = parseHTML(html);
  const results: SearchResult[] = [];
  for (const block of document.querySelectorAll('div[data-rpos]')) {
    const heading = block.querySelector('h3'), link = heading?.closest('a') ?? block.querySelector('a[href]');
    const href = link?.getAttribute('href');
    if (!heading || !href) continue;
    const url = googleTarget(href, base), title = heading.textContent.trim();
    if (!url) continue;
    // The snippet: the block's text past its title link, whitespace collapsed; a leading date split off.
    const rest = [...block.querySelectorAll('div, span')].filter(node => !link!.contains(node) && !node.querySelector('div, span') && node.textContent.trim())
      .map(node => node.textContent.trim()).filter(part => part !== title).join(' ').replace(/\s+/g, ' ').trim();
    const dated = LEADING_DATE.exec(rest);
    let sourceName: string | undefined;
    try {
      sourceName = new URL(url).hostname;
    } catch {
      sourceName = undefined;
    }
    results.push({url, title, snippet: dated ? rest.slice(dated[0].length) : rest, ...dated ? {publishedAtText: dated[1]} : {}, ...sourceName ? {sourceName} : {}});
    if (results.length >= limit) break;
  }
  return results;
}

/** An engine that did not answer within its limit: the search says so when nothing else came back. */
class SearchTimedOutError extends Error {}
/** How long one search engine's answer may take, body included. A stalled Google fetch would otherwise hold one of the
 * daemon's two Google places, and a stalled Brave call the search, until the tool call's own limit. */
export const SEARCH_FETCH_MS = 20_000;
/** `work` with the chat's signal and the engine's own limit; a limit that ran out says so, by the engine's name. */
async function limited<T>(engine: string, signal: AbortSignal | undefined, ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const timeout = AbortSignal.timeout(ms);
  // Raced against the limit too, so a step that does not honour the abort still gives the search back in time.
  const expired = new Promise<never>((_, reject) => timeout.addEventListener('abort', () => reject(timeout.reason), {once: true}));
  expired.catch(() => {});
  try {
    return await Promise.race([work(signal ? AbortSignal.any([signal, timeout]) : timeout), expired]);
  } catch (error) {
    if (timeout.aborted && !signal?.aborted) throw new SearchTimedOutError(`${engine} did not answer within ${ms / 1000} s.`, {cause: error});
    throw error;
  }
}

/** One query on Brave Search (6.2, step 1). */
async function braveSearch(query: string, key: string, base: string, fetchMs: number, signal?: AbortSignal): Promise<SearchResult[]> {
  const url = new URL('/res/v1/web/search', base);
  url.searchParams.set('q', query);
  url.searchParams.set('count', String(PER_QUERY));
  const body = await limited('Brave Search', signal, fetchMs, async within => {
    const response = await fetch(url, {headers: {Accept: 'application/json', 'X-Subscription-Token': key}, signal: within});
    if (!response.ok) throw new Error(`Brave Search failed: ${response.status}`);
    return await response.json() as {web?: {results?: {url: string; title?: string; description?: string; age?: string}[]}};
  });
  return (body.web?.results ?? []).map(result => ({url: result.url, title: result.title ?? '', snippet: result.description ?? '', ...result.age ? {publishedAtText: result.age} : {}}));
}

/** Reads a results page where it renders (tools/rendered-search.ts): the chat's browser, in a background agent tab.
 * `showChallenge` says whether a bot check met there is brought to the front for the person (once a search); `shown`: it was. */
export type RenderSearch = (url: string, signal?: AbortSignal, showChallenge?: () => boolean) => Promise<{url: string; results: SearchResult[]; challenge: boolean; consent?: boolean; shown?: boolean}>;

/** Google's answer to a fetch that needs JavaScript (a <noscript> refresh to this path): it carries no results. */
const ENABLE_JS = '/httpservice/retry/enablejs';

async function googleSearch(query: string, perQuery: number, browserFetch: (url: string, init?: RequestInit) => Promise<Response>, base: string, render: RenderSearch | undefined, fetchMs: number, signal?: AbortSignal, showChallenge?: () => boolean, onBatchBlock?: (error: SearchLimitedError | SearchConsentError) => void): Promise<SearchResult[]> {
  const url = new URL('/search', base);
  url.searchParams.set('q', query);
  url.searchParams.set('num', String(Math.min(2 * perQuery, 100)));
  let inTab = '';
  if (render) {
    const rendered = await render(url.href, signal, showChallenge).catch((error: unknown) => {
      if (error instanceof SearchLimitedError || error instanceof SearchConsentError) throw error;
      if (signal?.aborted || isStopped(error)) throw error;
      inTab = `The agent tab could not read Google (${(error as Error)?.message ?? String(error)}).`;
      return undefined;
    });
    if (rendered?.consent || (rendered && isConsentPage(rendered.url))) {
      const err = new SearchConsentError(consentNeeded(url.href));
      onBatchBlock?.(err);
      throw err;
    }
    if (rendered?.challenge) {
      const err = new SearchLimitedError(rendered.shown
        ? `Google showed a bot check in the agent tab, now in front of the user at ${rendered.url}. Retry this search once they have solved it; meanwhile open pages directly with openTab, or use a Brave Search key.`
        : `Google Search returned a bot challenge. Open ${rendered.url} in the browser, solve it, then retry.`);
      onBatchBlock?.(err);
      throw err;
    }
    if (rendered?.results.length) return rendered.results.slice(0, perQuery).map(result => ({...result, from: url.href}));
    if (rendered) inTab = `The agent tab showed Google's page for "${query}" with no results it could read.`;
  }
  const also = (message: string) => (inTab ? `${inTab} ${message}` : message);
  try {
    const [response, html] = await limited('Google Search', signal, fetchMs, async within => {
      const answer = await browserFetch(url.href, {signal: within});
      return [answer, await answer.text()] as const;
    });
    const ended = response.url || url.href;
    if (isConsentPage(ended)) throw new SearchConsentError(consentNeeded(url.href));
    if (new URL(ended).pathname.startsWith('/sorry/')) throw new SearchLimitedError(also(`Google Search returned a bot challenge. Open ${response.url} in the browser, solve it, then retry.`));
    if (!response.ok) {
      const message = also(`Google Search fetch failed: ${response.status}`);
      throw [403, 429, 503].includes(response.status) ? new SearchLimitedError(message) : new Error(message);
    }
    const results = parseGoogleResults(html, perQuery, base).map(result => ({...result, from: url.href}));
    if (results.length) return results;
    throw new Error(also(html.includes(ENABLE_JS) ? `Google answered the daemon's own fetch with its page that needs JavaScript. Open ${url.href} with openTab and read the page.`
      : `Google Search HTML parsing failed for "${query}". Open ${url.href} in the browser and inspect the page directly.`));
  } catch (error) {
    // A fetch that failed outright (a timeout, the network) still says what the tab did first.
    if (inTab && error instanceof Error && !error.message.startsWith(inTab) && !(error instanceof SearchConsentError) && !isStopped(error)) error.message = also(error.message);
    throw error;
  }
}

/** Whether a search ended because it was stopped (its chat's stop, the daemon's quit). */
const isStopped = (error: unknown) => (error as Error | undefined)?.name === 'AbortError' || (error as {code?: string} | undefined)?.code === 'ABORT_ERR' || (error as Error | undefined)?.name === 'RequestAbortedError';
const normal = (query: string) => query.trim().replace(/\s+/g, ' ').toLowerCase();
/** Per account, outside incognito: a query's results for 5 minutes, 64 entries, the oldest dropped; a failure is not kept. */
const caches = new Map<number, Map<string, {at: number; results: Promise<SearchResult[]>}>>();

export interface WebSearchContext {
  accountId: number;
  profileId?: string | undefined;
  incognito?: boolean;
  /** The account's saved Brave Search key (`brave-search`), if any. */
  braveKey(): Promise<string | undefined> | string | undefined;
  /** The chat's browser fetch (`createBrowserFetch`); absent, a chat has no browser. */
  browser?: ((url: string, init?: RequestInit) => Promise<Response>) | undefined;
  /** The chat's browser, to read a results page that needs JavaScript where it renders. */
  render?: RenderSearch | undefined;
  readSource?(url: string, query: string, signal?: AbortSignal, maxChars?: number): Promise<import('../browse/source-page.ts').SourcePage>;
  /** For tests: where Brave and Google are. */
  braveBase?: string;
  googleBase?: string;
  /** For tests: how long an engine's answer may take (`SEARCH_FETCH_MS`). */
  fetchMs?: number;
  /** For tests: how long one result link's lookup may take (`LOOKUP_MS`). */
  lookupMs?: number;
  now?: () => number;
}

export function createWebSearchTool(context: WebSearchContext, description = ''): Tool<{objective: string; search_queries: string[]; max_results?: number; mode?: 'basic' | 'advanced'}> & {readSource?: WebSearchContext['readSource']} {
  const braveBase = context.braveBase ?? 'https://api.search.brave.com', googleBase = context.googleBase ?? 'https://www.google.com', now = context.now ?? Date.now;
  const fetchMs = context.fetchMs ?? SEARCH_FETCH_MS;
  return {
    name: 'websearch', label: 'websearch', description,
    parameters: Type.Object({objective: Type.String(), search_queries: Type.Array(Type.String(), {minItems: 1, maxItems: MAX_QUERIES}),
      max_results: Type.Optional(Type.Integer({minimum: 1, maximum: MAX_RESULTS})),
      mode: Type.Optional(Type.Union([Type.Literal('basic'), Type.Literal('advanced')]))}),
    async execute(_toolCallId, {objective, search_queries: queries, max_results: wanted}, signal) {
      const most = Math.min(MAX_RESULTS, Math.max(1, wanted ?? DEFAULT_RESULTS));
      signal?.throwIfAborted();
      const key = await context.braveKey();
      if (!key && !context.browser) throw new Error(NO_BROWSER);
      const engine = key ? 'brave' : 'google';
      // A bot check Google shows is brought to the person once a search, not once a query.
      let challengeShown = false;
      const showOnce = () => !challengeShown && (challengeShown = true);
      // The objective and the queries, each once: the first spelling of a repeated one is kept.
      const firsts = new Map<string, string>();
      for (const query of [objective, ...queries]) if (query.trim() && !firsts.has(normal(query))) firsts.set(normal(query), query.trim());
      const asked = [...firsts.values()];
      // On multi-query Google searches, stop queued sibling queries immediately if one hits a bot challenge or consent page
      // so the remaining queries don't keep churning tabs into /sorry/. Single-query searches keep `signal` untouched.
      const batchStop = engine === 'google' && asked.length > 1 ? new AbortController() : undefined;
      const querySignal = batchStop ? (signal ? AbortSignal.any([signal, batchStop.signal]) : batchStop.signal) : signal;
      const onBatchBlock = batchStop ? (error: SearchLimitedError | SearchConsentError) => {
        if (!batchStop.signal.aborted) batchStop.abort(error);
      } : undefined;
      const cache = context.incognito ? undefined : caches.get(context.accountId) ?? caches.set(context.accountId, new Map()).get(context.accountId)!;
      const one = (query: string): Promise<SearchResult[]> => {
        const at = JSON.stringify([engine, engine === 'google' ? context.profileId : null, normal(query)]), held = cache?.get(at);
        // Another chat's search for the same query, stopped there, is searched again here.
        if (held && now() - held.at < CACHE_MS) return held.results.catch(error => (isStopped(error) && !signal?.aborted ? search(query, at) : Promise.reject(error)));
        return search(query, at);
      };
      const search = (query: string, at: string): Promise<SearchResult[]> => {
        const results = engine === 'brave' ? braveSearch(query, key!, braveBase, fetchMs, signal)
          : googleSearch(query, PER_QUERY, context.browser!, googleBase, context.render, fetchMs, querySignal, showOnce, onBatchBlock);
        if (cache) {
          cache.delete(at);
          cache.set(at, {at: now(), results});
          while (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
          results.catch(() => { if (cache.get(at)?.results === results) cache.delete(at); });
        }
        return results;
      };
      // A cached search may belong to another chat. Stop this wait without cancelling that chat's request.
      const pending = Promise.allSettled(asked.map(one));
      const settled = signal ? await new Promise<Awaited<typeof pending>>((resolve, reject) => {
        const stop = () => {
          signal.removeEventListener('abort', stop);
          reject(signal.reason);
        };
        signal.addEventListener('abort', stop, {once: true});
        void pending.then(results => {
          signal.removeEventListener('abort', stop);
          resolve(results);
        });
        if (signal.aborted) stop();
      }) : await pending;
      signal?.throwIfAborted();
      const limited = settled.some(outcome => outcome.status === 'rejected' && outcome.reason instanceof SearchLimitedError);
      // Every result found, then resolved to the pages they name until `most` distinct ones: Google's links to one page under two
      // tokens are one source.
      const found = mergeRanks(settled.flatMap(outcome => outcome.status === 'fulfilled' ? [outcome.value] : []));
      const resolution = engine === 'google' ? await resolveResults(found, googleBase, context.browser, signal, most, context.lookupMs ?? LOOKUP_MS) : {kept: found.slice(0, most), limited: false, tally: undefined};
      const resolved = resolution.kept;
      signal?.throwIfAborted();
      if (!resolved.length) {
        const page = `https://www.google.com/search?q=${encodeURIComponent(objective)}`;
        const consent = settled.find(outcome => outcome.status === 'rejected' && outcome.reason instanceof SearchConsentError);
        if (consent) throw (consent as PromiseRejectedResult).reason;
        const late = settled.find(outcome => outcome.status === 'rejected' && outcome.reason instanceof SearchTimedOutError);
        if (late) throw new Error(`${(late as PromiseRejectedResult).reason.message} Try again, or open ${page} with openTab and read the page.`);
        // What each query met, once each: the model reads the real causes, not only the summary.
        const reasons = [...new Set(settled.flatMap(outcome => (outcome.status === 'rejected' && !isStopped(outcome.reason) ? [String((outcome.reason as Error)?.message ?? outcome.reason)] : [])))];
        const why = reasons.length ? ` What happened: ${reasons.join(' ')}` : '';
        throw new Error((limited || resolution.limited
          ? `Web search was refused as automated (a bot check or a rate limit). Open ${page} with openTab and read the page, or add a Brave Search key in Settings › Agent.`
          : `Web search has no results here. Open ${page} with openTab and read the page.`) + why);
      }
      const {result, details} = buildWebSearchToolResult({session_id: nanoid(), results: resolved.map(item => ({url: item.url, title: item.title, publish_date: item.publishedAtText ?? null, excerpts: item.snippet ? [item.snippet] : []}))});
      // What the model reads (DM-5): each result's id, address, title, and its date and excerpts when it has them. The
      // search's own id and empty fields tell it nothing; the chat page reads the sources from `details`.
      const read = result.results.map(({publish_date, excerpts, ...rest}) => ({...rest, ...publish_date ? {publish_date} : {}, ...excerpts.length ? {excerpts} : {}}));
      return text(JSON.stringify({results: read}), {...details, ...resolution.tally ? {auxLookups: resolution.tally} : {}});
    },
    readSource: context.readSource,
  };
}

// Every successful query gets its next distinct result in rank order, objective first.
// Keep the tail for replacement when resolving a redirect reveals a duplicate destination.
function mergeRanks(lists: SearchResult[][]): SearchResult[] {
  const seen = new Set<string>(), kept: SearchResult[] = [];
  const cursors = lists.map(list => list.values());
  let previous = -1;
  while (kept.length !== previous) {
    previous = kept.length;
    for (const cursor of cursors) {
      for (const result of cursor) {
        const key = URL.parse(result.url)?.href ?? result.url;
        if (seen.has(key)) continue;
        seen.add(key);
        kept.push(result);
        break;
      }
    }
  }
  return kept;
}

/** Google's own hosts, whose pages are never a source: its search and redirect pages. A fixed list, never a pattern that
 * someone else's subdomain (google.example.com, google.github.io) could match. */
const GOOGLE_OWN = new Set(['google.com', 'www.google.com', 'consent.google.com']);
/** Whether a link is one of Google's result links (`/goto?url=<token>`, `/url?q=`): only on the search's own origin. */
/** An address's origin with a trailing dot dropped from its host (`www.google.com.` is `www.google.com`). */
const originOf = (url: URL) => `${url.protocol}//${url.hostname.replace(/\.$/, '')}${url.port ? `:${url.port}` : ''}`;
const isGoogleLink = (url: URL, google: string) => originOf(url) === google && (url.pathname === '/goto' || url.pathname === '/url');
/** Whether an address is a loopback, private or link-local one (or names this Mac): never a search result's page. */
export function isLocalAddress(url: URL): boolean {
  // The URL parser has already written any IPv4 form (decimal, hex, octal) as dotted decimal; a trailing dot is the same host.
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (host === 'localhost' || /\.(localhost|local|internal|lan|home\.arpa)$/.test(host) || !host.includes('.') && !host.includes(':')) return true;
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host)?.slice(1).map(Number);
  if (v4) {
    const [a, b, c] = v4 as [number, number, number];
    // This network, private, loopback, shared (CGNAT), link-local, the IETF and documentation ranges, benchmarking, and
    // multicast and above.
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113) || a >= 224;
  }
  // IPv6: the unspecified and loopback addresses and any IPv4 embedded at the front (::/96, ::ffff:0:0/96), NAT64's
  // (64:ff9b::/96), unique local (fc00::/7), link-local (fe80::/10), documentation (2001:db8::/32) and multicast (ff00::/8).
  if (host.includes(':')) return host.startsWith('::') || /^64:ff9b:/.test(host) || /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || /^2001:db8:/.test(host) || /^ff/.test(host);
  return false;
}
/** A source's address: a web page, http or https, not one of Google's own pages and not a local one. */
const isTarget = (url: URL, google: string) => (url.protocol === 'http:' || url.protocol === 'https:') && originOf(url) !== google && !GOOGLE_OWN.has(url.hostname.replace(/\.$/, '').toLowerCase()) && !isLocalAddress(url);

/** How long one lookup may take: past it, that result is dropped and the search goes on. */
export const LOOKUP_MS = 4000;
/** How each of a search's results was turned into its page (or not), as counts: written to the result's details
 * (`auxLookups`), never a token or an address, so a host run can say why sources are missing. */
export type LookupTally = {direct: number; redirect: number; notice: number; page: number; refused: number; timedOut: number; failed: number; dropped: number};
export const emptyTally = (): LookupTally => ({direct: 0, redirect: 0, notice: 0, page: 0, refused: 0, timedOut: 0, failed: 0, dropped: 0});
/** Google refusing a lookup as automated: an HTTP refusal, challenge redirect or timed Continue page. */
const LIMITED = Symbol('limited');
/** A Redirect Notice's one outside target, or Google's observed timed Continue soft limit. Other pages give no target. */
function lookupPageTarget(html: string, link: URL, google: string): URL | undefined | typeof LIMITED {
  const {document} = parseHTML(html), found = new Set<string>();
  // Observed Google soft limits enable a disabled Continue button after a script's delay. They are not destination
  // notices: do not evaluate their scripts, synthesize a click or send their replacement token another request.
  const delayed = [...document.querySelectorAll('script')].some(script => /\bdelayMillis\s*=\s*\d+/.test(script.textContent));
  if (delayed && [...document.querySelectorAll('button[disabled], [role="button"][disabled]')].some(button => /^continue$/i.test(button.textContent.trim()))) return LIMITED;
  for (const anchor of document.querySelectorAll('a[href]')) {
    try {
      const url = new URL(anchor.getAttribute('href') ?? '', link);
      if (isTarget(url, google)) found.add(url.href);
    } catch {
      // Not an address.
    }
  }
  return found.size === 1 ? new URL([...found][0]!) : undefined;
}
/** Where one of Google's result links leads, asked as a click asks it, through the chat's browser fetch (its network check,
 * its cookies and user agent): the link's `ping` beacon first, then the link itself as a same-origin navigation from the
 * search page (`Referer` its origin), never followed, so the page itself isn't loaded. The answer's `Location` is the page;
 * a "Redirect Notice" page's one outside link is too. A `/url?q=` answer is taken apart; a `/url` without one is asked the
 * same way, once. Undefined when it can't be told; LIMITED on refusal (the first one ends the search's lookups not yet sent). */
async function leadsTo(link: URL, google: string, browserFetch: BrowserFetch | undefined, signal: AbortSignal | undefined, tally: LookupTally,
  click: {from?: string | undefined; ping?: string | undefined}, queue: {signal: AbortSignal; lookupMs: number; refuse(): void}): Promise<URL | undefined | typeof LIMITED> {
  const refused = (): typeof LIMITED => {queue.refuse(); tally.refused++; return LIMITED;};
  for (let hop = 0; ; hop++) {
    const inner = link.pathname === '/url' ? link.searchParams.get('q') ?? link.searchParams.get('url') : null;
    if (inner && /^https?:/i.test(inner)) return (tally.redirect++, new URL(inner));
    if (!browserFetch || hop > 1) return (tally.failed++, undefined);
    const timeout = AbortSignal.timeout(queue.lookupMs), within = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const referer = `${google}/`;
    try {
      if (queue.signal.aborted) {signal?.throwIfAborted(); return undefined;}
      const ping = hop === 0 && click.ping ? new URL(click.ping, link) : undefined;
      if (ping && originOf(ping) === google) {
        // The beacon a click on the result sends (Chrome's <a ping>): its answer isn't needed, only that it was sent.
        await browserFetch(ping.href, {method: 'POST', body: 'PING', redirect: 'manual', signal: within, headers: {'Content-Type': 'text/ping', 'Ping-From': click.from ?? referer, 'Ping-To': link.href,
          'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-User': '', 'Upgrade-Insecure-Requests': '', Referer: referer}})
          .then(response => response.body?.cancel().catch(() => undefined), () => undefined);
      }
      if (queue.signal.aborted) {signal?.throwIfAborted(); return undefined;}
      const response = await browserFetch(link.href, {redirect: 'manual', signal: within, headers: {Referer: referer, 'Sec-Fetch-Site': 'same-origin'}});
      const location = response.headers.get('location');
      if ([403, 429, 503].includes(response.status)) {await response.body?.cancel().catch(() => undefined); return refused();}
      if (!location) {
        const html = response.status === 200 && /html/i.test(response.headers.get('content-type') ?? '') ? (await response.text()).slice(0, 262_144) : (await response.body?.cancel().catch(() => undefined), '');
        const target = html ? lookupPageTarget(html, link, google) : undefined;
        if (target === LIMITED) return refused();
        if (target) tally.notice++;
        else tally.page++;
        return target;
      }
      await response.body?.cancel().catch(() => undefined);
      const next = new URL(location, link);
      if (originOf(next) === google && next.pathname.startsWith('/sorry/')) return refused();
      if (isGoogleLink(next, google) && next.pathname === '/url') {link = next; continue;}
      tally.redirect++;
      return next;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (timeout.aborted) tally.timedOut++;
      else tally.failed++;
      return undefined;
    }
  }
}

/** Each result as the page it names (Google's `/goto` and `/url` links resolved in batches of at most three and never more
 * than the sources still missing) until `limit` distinct pages are found. A result that can't be resolved to a web page, or
 * that is one of Google's own, is dropped: the model is never handed a Google token link. Two results that lead to the same
 * page are one. The first refusal ends lookups not yet sent; already requested answers
 * and later direct public results are kept, and `limited` says why unresolved links are missing. */
async function resolveResults(results: readonly SearchResult[], base: string, browserFetch: BrowserFetch | undefined, signal: AbortSignal | undefined, limit: number,
  lookupMs: number): Promise<{kept: SearchResult[]; limited: boolean; tally: LookupTally}> {
  const google = new URL(base).origin, kept: SearchResult[] = [], seen = new Set<string>(), tally = emptyTally();
  let limited = false;
  const stopWaiting = new AbortController(), queue = {signal: signal ? AbortSignal.any([signal, stopWaiting.signal]) : stopWaiting.signal, lookupMs,
    refuse() {limited = true; stopWaiting.abort();}};
  for (let at = 0; at < results.length && kept.length < limit;) {
    const take = Math.min(REDIRECTS_AT_ONCE, limit - kept.length), slice = results.slice(at, at + take);
    at += take;
    const batch = await Promise.all(slice.map(async result => {
      let url: URL | undefined;
      try {
        url = new URL(result.url);
      } catch {
        return undefined;
      }
      const google_ = isGoogleLink(url, google);
      if (!google_) tally.direct++;
      let target: URL | undefined | typeof LIMITED = url;
      if (google_) target = limited ? undefined : await leadsTo(url, google, browserFetch, signal, tally, {from: result.from, ping: result.ping}, queue);
      if (target === LIMITED) return undefined;
      if (!target || !isTarget(target, google)) return (tally.dropped++, undefined);
      const {from: _from, ping: _ping, ...kept} = result;
      return {...kept, url: target.href, sourceName: target.hostname};
    }));
    for (const result of batch) if (result && !seen.has(result.url) && kept.length < limit) {
      seen.add(result.url);
      kept.push(result);
    }
  }
  return {kept, limited, tally};
}

/** Forgets every cached search (tests, an account removed). */
export const clearWebSearchCache = (accountId?: number) => (accountId === undefined ? caches.clear() : void caches.delete(accountId));
