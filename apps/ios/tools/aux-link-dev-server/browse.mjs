// "Browse for me" and page reads for the dev server. The browse run is a DEVELOPMENT FIXTURE;
// page.read really fetches the page, then falls back to a fixture if that fails.

const MAX_TEXT = 40_000;

const titleCase = (text) => text.replace(/\b\p{L}/gu, (c) => c.toUpperCase());

/** Five plausible sources for `query`. The last one is skipped, so the answer cites [1]–[4]. */
export function fakeSources(query) {
  const topic = query.trim().replace(/[?!.]+$/, '') || 'this topic';
  const q = encodeURIComponent(topic);
  return [
    { id: 1, title: `${titleCase(topic)} - Wikipedia`, url: `https://en.wikipedia.org/wiki/Special:Search?search=${q}` },
    { id: 2, title: `${titleCase(topic)} | Britannica`, url: `https://www.britannica.com/search?query=${q}` },
    { id: 3, title: `${titleCase(topic)}: what to know | AP News`, url: `https://apnews.com/search?q=${q}` },
    { id: 4, title: `Research on ${topic} | Nature`, url: `https://www.nature.com/search?q=${q}` },
    { id: 5, title: `What's the deal with ${topic}? : r/explainlikeimfive`, url: `https://www.reddit.com/r/explainlikeimfive/search/?q=${q}`, skip: true },
  ];
}

/** The fake answer, as Markdown with inline [n] citations. */
export function fakeAnswer(query) {
  const topic = query.trim().replace(/[?!.]+$/, '') || 'this topic';
  return [
    `## ${titleCase(topic)}\n\n`,
    `This answer comes from the Aux Link dev server, not real research. It shows how Aux on your Mac would summarize “${topic}” from the pages it read [1][2].\n\n`,
    `- **Background:** The overview pages agree on the basics [1].\n`,
    `- **Context:** The encyclopedia entry adds history and definitions [2].\n`,
    `- **Latest:** Recent reporting covers what changed lately [3].\n`,
    `- **Research:** Published studies go deeper than the summaries [4].\n\n`,
    `Reddit was skipped because it needed a login.`,
  ].join('');
}

/** Splits text into word-sized deltas that keep their trailing whitespace. */
export const deltas = (text) => text.match(/\S+\s*|\s+/g) ?? [];

/**
 * Fetches `href` (following redirects, `timeoutMs` budget) and returns a LinkPageRead.
 * Any failure returns a fixture page that says what went wrong.
 */
export async function readPage(href, { timeoutMs = 15_000 } = {}) {
  try {
    const response = await fetch(href, {
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) AuxLinkDevServer/1',
      },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.text();
    const type = response.headers.get('content-type') ?? '';
    const page = /html|xml/i.test(type) || /<html|<body|<title/i.test(body.slice(0, 2000))
      ? extractReadable(body)
      : { title: '', text: clip(collapse(body)), byline: null, siteName: null };
    const url = response.url || href;
    return { url, ...page, title: page.title || new URL(url).hostname };
  } catch (error) {
    return fixturePage(href, error.name === 'TimeoutError' ? `it took longer than ${timeoutMs / 1000} seconds` : error.message);
  }
}

export function fixturePage(href, reason) {
  return {
    url: href,
    title: `${new URL(href).hostname} (dev server fixture)`,
    text: `The Aux Link dev server couldn't load ${href} (${reason}), so this is fixture text. On a real Mac, Aux loads the page in its own browser with your logins and returns the readable text here.`,
    byline: null,
    siteName: 'Aux Link dev server',
  };
}

/** A crude reader view: title and meta from the head, body text without scripts, styles and chrome. */
export function extractReadable(html, maxChars = MAX_TEXT) {
  const title = collapse(decodeEntities(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? ''));
  const body = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg|nav|header|footer|aside|form|iframe|head)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|main|li|ul|ol|tr|table|blockquote|pre|h[1-6])\s*>/gi, '\n\n')
    .replace(/<[^>]+>/g, ' ');
  return {
    title,
    text: clip(collapse(decodeEntities(body)), maxChars),
    byline: meta(html, 'author'),
    siteName: meta(html, 'og:site_name'),
  };
}

function clip(text, maxChars = MAX_TEXT) {
  return text.length > maxChars ? `${text.slice(0, maxChars).trimEnd()}…` : text;
}

/** Collapses runs of spaces, keeps paragraph breaks. */
function collapse(text) {
  return text
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function meta(html, name) {
  for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = Object.fromEntries([...tag.matchAll(/([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)].map((m) => [m[1].toLowerCase(), m[3] ?? m[4]]));
    if ((attrs.name ?? attrs.property)?.toLowerCase() === name && attrs.content) return collapse(decodeEntities(attrs.content)) || null;
  }
  return null;
}

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };

function decodeEntities(text) {
  return text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (whole, code) => {
    if (code[0] === '#') {
      const point = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : whole;
    }
    return NAMED[code.toLowerCase()] ?? whole;
  });
}
