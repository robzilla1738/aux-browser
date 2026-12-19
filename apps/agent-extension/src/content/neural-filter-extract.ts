// Site-aware feed item extraction for the On-Device Neural Web Filter.
// Recognizes X/Twitter, Reddit, YouTube, Hacker News, LinkedIn, plus generic article/feed containers.
// Pure DOM reading only: zero network requests, zero innerHTML, zero mutation.

export type FeedSite = 'x' | 'reddit' | 'youtube' | 'hackernews' | 'linkedin' | 'generic';

export interface FeedCandidate {
  element: HTMLElement;
  /** Companion elements that belong to the same feed item (e.g. Hacker News subtext + spacer rows). */
  companions: HTMLElement[];
  text: string;
  site: FeedSite;
}

const MIN_SITE_TEXT_LEN = 4;
const MIN_GENERIC_TEXT_LEN = 12;
const MAX_TEXT_LEN = 1200;
const MAX_GENERIC_RAW_LEN = 12_000;

export function detectFeedSite(hostname: string): FeedSite {
  const h = hostname.trim().toLowerCase().replace(/^www\./, '');
  if (/^(.+\.)?(x|twitter)\.com$/.test(h)) return 'x';
  if (/^(.+\.)?reddit\.com$/.test(h)) return 'reddit';
  if (/^(.+\.)?youtube\.com$/.test(h)) return 'youtube';
  if (h === 'news.ycombinator.com') return 'hackernews';
  if (/^(.+\.)?linkedin\.com$/.test(h)) return 'linkedin';
  return 'generic';
}

const cleanText = (raw: string | null | undefined): string =>
  (raw ?? '').replace(/\s+/g, ' ').trim();

function joinParts(parts: readonly (string | null | undefined)[]): string {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const part of parts) {
    const clean = cleanText(part);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    kept.push(clean);
  }
  const joined = kept.join(' — ');
  return joined.length <= MAX_TEXT_LEN ? joined : joined.slice(0, MAX_TEXT_LEN);
}

function queryTexts(root: Element, selector: string): string[] {
  const out: string[] = [];
  for (const el of root.querySelectorAll(selector)) {
    const value = cleanText(el.textContent);
    if (value) out.push(value);
  }
  return out;
}

function meaningfulImageAlts(root: Element, selector: string): string[] {
  const out: string[] = [];
  for (const el of root.querySelectorAll(selector)) {
    const alt = cleanText(el.getAttribute('alt'));
    if (alt.length >= 6 && !/^image$/i.test(alt)) out.push(alt);
  }
  return out;
}

const SITE_TEXT_SELECTORS: Readonly<Record<FeedSite, string>> = {
  x: '[data-testid="tweetText"],[data-testid="twitterArticleReadView"],[data-testid="card.wrapper"],[data-testid="cardPoll"],[data-testid="socialContext"]',
  reddit: '[slot="title"],a[slot="full-post-link"],h1,h2,h3,a.title,[data-testid="post-title"],[slot="text-body"],[slot="comment"],[data-click-id="text"],shreddit-post-flair,.tagline',
  youtube: '#video-title,#video-title-link,a#video-title,.yt-lockup-metadata-view-model-wiz__title,h3,#description-text,#content-text,.yt-core-attributed-string,#channel-name,ytd-channel-name',
  hackernews: '.titleline>a,.titleline,.sitestr,.commtext',
  linkedin: '.update-components-text,.feed-shared-text,.feed-shared-update-v2__description,.update-components-article__title,.update-components-actor__name,.update-components-actor__description',
  generic: 'h1,h2,h3,h4,p,figcaption',
};

/** Extracts normalized, content-first text from one feed element (used for initial scan and recycling checks). */
export function extractTextForSite(element: HTMLElement, site: FeedSite): string {
  const parts: (string | null | undefined)[] = [];
  if (site === 'reddit') {
    parts.push(
      element.getAttribute('post-title'),
      ...queryTexts(element, SITE_TEXT_SELECTORS.reddit),
      element.getAttribute('subreddit-prefixed-name') || element.getAttribute('subreddit-name'),
    );
  } else if (site === 'x') {
    parts.push(
      ...queryTexts(element, SITE_TEXT_SELECTORS.x),
      ...meaningfulImageAlts(element, '[data-testid="tweetPhoto"] img[alt]'),
      ...queryTexts(element, '[data-testid="User-Name"]'),
    );
  } else {
    parts.push(...queryTexts(element, SITE_TEXT_SELECTORS[site]));
  }
  return joinParts(parts.length ? parts : [element.textContent]);
}

const SITE_SELECTORS: Readonly<Record<Exclude<FeedSite, 'generic'>, string>> = {
  x: 'article[data-testid="tweet"]',
  reddit: 'shreddit-post, article[data-testid="post-container"], div.thing.link, shreddit-comment',
  youtube: 'ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, ytd-reel-item-renderer, ytd-comment-thread-renderer, yt-lockup-view-model',
  hackernews: 'tr.athing',
  linkedin: '.feed-shared-update-v2, div[data-urn^="urn:li:activity:"], div[data-id^="urn:li:activity:"]',
};

const GENERIC_SELECTOR = 'article, [role="article"], [role="feed"] > [role="listitem"], main [role="listitem"], [data-testid^="feedItem"], .feed-item, .post, .story, .entry';

function hackerNewsCompanions(row: HTMLElement): HTMLElement[] {
  if (!row.matches('tr.athing')) return [];
  const companions: HTMLElement[] = [];
  const next = row.nextElementSibling;
  if (next instanceof HTMLElement && next.tagName === 'TR' && !next.classList.contains('athing')) {
    companions.push(next);
    const spacer = next.nextElementSibling;
    if (spacer instanceof HTMLElement && spacer.tagName === 'TR' && spacer.classList.contains('spacer')) {
      companions.push(spacer);
    }
  }
  return companions;
}

/** Finds feed/article candidate items inside `root` without selecting wrapper shells or Aux's own pills. */
export function findFeedCandidates(root: ParentNode, hostname: string): FeedCandidate[] {
  const site = detectFeedSite(hostname);
  const selector = site === 'generic' ? GENERIC_SELECTOR : SITE_SELECTORS[site];
  const matched = Array.from(root.querySelectorAll(selector)).filter((node): node is HTMLElement => node instanceof HTMLElement);
  const minLen = site === 'generic' ? MIN_GENERIC_TEXT_LEN : MIN_SITE_TEXT_LEN;
  const candidates: FeedCandidate[] = [];
  const seen = new Set<HTMLElement>();

  for (const element of matched) {
    if (seen.has(element)) continue;
    if (element.closest('aux-neural-pill')) continue;
    if (site === 'generic') {
      if (element.querySelectorAll(GENERIC_SELECTOR).length >= 3) continue;
      if ((element.textContent ?? '').length > MAX_GENERIC_RAW_LEN) continue;
    } else if (site === 'linkedin' || site === 'youtube') {
      // Avoid selecting both an outer card wrapper (e.g. ytd-rich-item-renderer) and an inner lockup/update.
      if (element.parentElement?.closest(SITE_SELECTORS[site])) continue;
    }
    const text = extractTextForSite(element, site);
    if (text.length < minLen) continue;
    seen.add(element);
    candidates.push({
      element,
      companions: site === 'hackernews' ? hackerNewsCompanions(element) : [],
      text,
      site,
    });
  }
  return candidates;
}

/** Stable lightweight fingerprint for detecting recycled virtualized feed cells (e.g. X/Twitter). */
export function textSignature(text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${text.length}:${(hash >>> 0).toString(36)}`;
}
