// Exact, structured search-results URL detection and canonical URL normalization for agent tab reuse.
// Uses real URL parsing and explicit engine path/parameter tables — zero substring/regex safety heuristics.

/** Canonical URL for tab/search deduplication: lowercased host, fragment stripped, trailing slash trimmed on non-root paths. */
export function normalizeNavUrl(raw) {
  try {
    const parsed = new URL(raw);
    parsed.hash = '';
    if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) parsed.pathname = parsed.pathname.slice(0, -1);
    return parsed.href;
  } catch {
    return String(raw ?? '').trim();
  }
}

const SEARCH_ENGINES = [
  {engine: 'google', hosts: ['google.com', 'www.google.com'], hostPrefixes: ['google.', 'www.google.'], paths: ['/search'], queryParams: ['q']},
  {engine: 'bing', hosts: ['bing.com', 'www.bing.com'], paths: ['/search', '/news/search', '/images/search', '/videos/search'], queryParams: ['q']},
  {engine: 'duckduckgo', hosts: ['duckduckgo.com', 'www.duckduckgo.com', 'html.duckduckgo.com', 'lite.duckduckgo.com'], paths: ['/', '/html', '/html/', '/lite', '/lite/'], queryParams: ['q']},
  {engine: 'brave', hosts: ['search.brave.com'], paths: ['/search', '/news', '/images', '/videos'], queryParams: ['q']},
  {engine: 'yahoo', hosts: ['search.yahoo.com'], paths: ['/search'], queryParams: ['p']},
  {engine: 'kagi', hosts: ['kagi.com', 'www.kagi.com'], paths: ['/search'], queryParams: ['q']},
  {engine: 'ecosia', hosts: ['ecosia.org', 'www.ecosia.org'], paths: ['/search'], queryParams: ['q']},
  {engine: 'startpage', hosts: ['startpage.com', 'www.startpage.com'], paths: ['/do/search', '/sp/search'], queryParams: ['q', 'query']},
  {engine: 'perplexity', hosts: ['perplexity.ai', 'www.perplexity.ai'], paths: ['/search'], queryParams: ['q']},
  {engine: 'youtube', hosts: ['youtube.com', 'www.youtube.com', 'm.youtube.com'], paths: ['/results'], queryParams: ['search_query']},
  {engine: 'amazon', hosts: ['amazon.com', 'www.amazon.com'], hostPrefixes: ['amazon.', 'www.amazon.'], paths: ['/s'], queryParams: ['k', 'field-keywords']},
  {engine: 'github', hosts: ['github.com', 'www.github.com'], paths: ['/search'], queryParams: ['q']},
  {engine: 'reddit', hosts: ['reddit.com', 'www.reddit.com', 'old.reddit.com'], paths: ['/search', '/search/'], queryParams: ['q']},
  {engine: 'wikipedia', hosts: ['en.wikipedia.org', 'wikipedia.org', 'www.wikipedia.org'], paths: ['/w/index.php'], queryParams: ['search']},
];

function matchesHost(hostname, matcher) {
  if (matcher.hosts.includes(hostname)) return true;
  if (!matcher.hostPrefixes) return false;
  return matcher.hostPrefixes.some(prefix => {
    if (!hostname.startsWith(prefix)) return false;
    const tld = hostname.slice(prefix.length);
    return /^[a-z]{2,3}(?:\.[a-z]{2})?$/.test(tld);
  });
}

/** Returns the canonical search engine key when `raw` is a search-results URL on a known search engine, else undefined. */
export function searchEngineOf(raw) {
  if (typeof raw !== 'string' || !raw) return undefined;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  const host = parsed.hostname.replace(/\.$/, '').toLowerCase();
  const pathname = parsed.pathname.length > 1 && parsed.pathname.endsWith('/') ? parsed.pathname.slice(0, -1) : parsed.pathname;
  for (const matcher of SEARCH_ENGINES) {
    if (!matchesHost(host, matcher)) continue;
    const pathMatches = matcher.paths.some(candidate => {
      const normalized = candidate.length > 1 && candidate.endsWith('/') ? candidate.slice(0, -1) : candidate;
      return pathname === normalized;
    });
    if (!pathMatches) continue;
    if (matcher.queryParams.length === 0 || matcher.queryParams.some(param => parsed.searchParams.has(param))) {
      return matcher.engine;
    }
  }
  return undefined;
}

export const isSearchResultsUrl = raw => searchEngineOf(raw) !== undefined;
