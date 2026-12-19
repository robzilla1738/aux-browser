import {orderedRows, type ExportEntry} from './spaces-file.ts';

export const LIVE_SOURCE_KINDS = ['feed', 'github'] as const;
export type LiveSourceKind = (typeof LIVE_SOURCE_KINDS)[number];

/** What a GitHub live folder lists. `search` is any GitHub issue search the person writes (`is:pr label:bug`). */
export const GITHUB_FILTERS = ['review-requested', 'authored', 'assigned', 'issues-assigned', 'mentioned', 'search'] as const;
export type GitHubFilter = (typeof GITHUB_FILTERS)[number];

export type FeedSource = {kind: 'feed'; url: string};
/** `repo`: `owner/name`, to keep to one repository. `search`: the query, for the `search` filter only. */
export type GitHubSource = {kind: 'github'; filter: GitHubFilter; repo?: string; search?: string};
export type LiveSource = FeedSource | GitHubSource;

/** One link a source gives. `key` is the source's own stable id for it (a feed entry's guid or link, a GitHub node id), at
 * most 512 characters; the same item keeps its key across fetches. `version` grows when the item changes in a way that
 * should catch the eye again (a GitHub pull request's last update); a source that has none leaves it out, and its items are
 * new once only. */
export type LiveItem = {key: string; title: string; url: string; version?: number};

/** Bounds that stop runaway input, never a real source: a title's and an address's length, a GitHub search's. */
export const LIVE_LIMITS = {title: 1000, url: 8192, key: 512, search: 256, repo: 140} as const;
const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

export type LiveSourceErrorCode = 'invalid-feed-url' | 'invalid-github-filter' | 'invalid-github-repo' | 'missing-github-search' | 'search-too-long' | 'invalid-source-kind';

export class LiveSourceError extends Error {
  readonly code: LiveSourceErrorCode;
  constructor(code: LiveSourceErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** `text` trimmed and cut to `max` characters, never inside a surrogate pair. */
export function cut(text: string, max: number) {
  const trimmed = text.replace(/\s+/g, ' ').trim();
  if (trimmed.length <= max) return trimmed;
  const end = /[\uD800-\uDBFF]/.test(trimmed[max - 1]!) ? max - 1 : max;
  return trimmed.slice(0, end).trimEnd();
}

/** A web address an item or a feed may have: `http:` or `https:`, with a host, no user name or password. */
export function webUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.length > LIVE_LIMITS.url || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname && !url.username && !url.password ? url.href : undefined;
}

/** A source as given (by Settings, or read back from a file), checked and in its one form; throws LiveSourceError in words
 * Settings shows as they are. A feed address may be the feed or any page that names one: the daemon finds it. */
export function parseSource(value: unknown): LiveSource {
  const given = (value ?? {}) as Record<string, unknown>;
  if (given.kind === 'feed') {
    const typed = typeof given.url === 'string' ? given.url.trim() : '';
    // A bare host (`example.com/blog`) is a web address.
    const url = webUrl(typed) ?? (/^[^\s:/]+\.[^\s:/]+(?:[/?#]|$)/.test(typed) ? webUrl(`https://${typed}`) : undefined);
    if (!url) throw new LiveSourceError('invalid-feed-url', 'Enter a web address, such as https://example.com/feed.');
    return {kind: 'feed', url};
  }
  if (given.kind === 'github') {
    const filter = given.filter as GitHubFilter;
    if (!GITHUB_FILTERS.includes(filter)) throw new LiveSourceError('invalid-github-filter', 'Choose what this folder lists from GitHub.');
    const repo = typeof given.repo === 'string' ? given.repo.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$|\/+$/g, '') : '';
    if (repo && (!REPO.test(repo) || repo.length > LIVE_LIMITS.repo)) throw new LiveSourceError('invalid-github-repo', 'Enter a repository as owner/name.');
    const search = typeof given.search === 'string' ? given.search.trim() : '';
    if (filter === 'search' && !search) throw new LiveSourceError('missing-github-search', 'Enter a GitHub search, such as is:pr is:open label:bug.');
    if (search.length > LIVE_LIMITS.search) throw new LiveSourceError('search-too-long', `A search is at most ${LIVE_LIMITS.search} characters.`);
    return {kind: 'github', filter, ...repo ? {repo} : {}, ...filter === 'search' ? {search} : {}};
  }
  throw new LiveSourceError('invalid-source-kind', 'Choose a feed or GitHub.');
}

/** Whether two sources are the same one. */
export const sameSource = (a: LiveSource, b: LiveSource) => JSON.stringify(parseSource(a)) === JSON.stringify(parseSource(b));

const GITHUB_QUERY: Record<Exclude<GitHubFilter, 'search'>, string> = {
  'review-requested': 'is:pr is:open archived:false review-requested:@me',
  authored: 'is:pr is:open archived:false author:@me',
  assigned: 'is:pr is:open archived:false assignee:@me',
  'issues-assigned': 'is:issue is:open archived:false assignee:@me',
  mentioned: 'is:open archived:false mentions:@me',
};
/** The GitHub issue search a GitHub source runs, newest activity first. */
export function githubQuery(source: GitHubSource): string {
  const base = source.filter === 'search' ? source.search! : GITHUB_QUERY[source.filter];
  return `${base}${source.repo ? ` repo:${source.repo}` : ''}`;
}

export const GITHUB_FILTER_NAMES: Record<GitHubFilter, string> = {
  'review-requested': 'Review requests',
  authored: 'My pull requests',
  assigned: 'Pull requests assigned to me',
  'issues-assigned': 'Issues assigned to me',
  mentioned: 'Mentions',
  search: 'GitHub search',
};

/** A new folder's name before the source says better (a feed's own title): the site, or what the GitHub search lists. */
export function defaultTitle(source: LiveSource): string {
  if (source.kind === 'feed') return new URL(source.url).hostname.replace(/^www\./, '');
  if (source.filter === 'search') return cut(source.search!, 60);
  return source.repo ? `${GITHUB_FILTER_NAMES[source.filter]} · ${source.repo.split('/')[1]}` : GITHUB_FILTER_NAMES[source.filter];
}

/** What the source is, in a line: "Feed · example.com", "GitHub · Review requests in aux/aux". */
export function sourceLabel(source: LiveSource): string {
  if (source.kind === 'feed') return `Feed · ${new URL(source.url).hostname.replace(/^www\./, '')}`;
  const what = source.filter === 'search' ? source.search! : GITHUB_FILTER_NAMES[source.filter];
  return `GitHub · ${what}${source.repo ? ` in ${source.repo}` : ''}`;
}

/** An item as a folder holds it: a key of the source's, a title, a web address. Items with neither address nor key are left
 * out, and of two with one key the first stays. */
export function cleanItems(items: readonly LiveItem[]): LiveItem[] {
  const seen = new Set<string>(), out: LiveItem[] = [];
  for (const item of items) {
    const url = webUrl(item.url), key = typeof item.key === 'string' ? item.key.slice(0, LIVE_LIMITS.key) : '';
    if (!url || !key || seen.has(key)) continue;
    seen.add(key);
    out.push({key, title: cut(String(item.title ?? ''), LIVE_LIMITS.title), url,
      ...Number.isSafeInteger(item.version) && item.version! > 0 ? {version: item.version} : {}});
  }
  return out;
}

/** Whether the person hasn't seen `item` yet: never opened, or changed since (`version` past the one they opened). */
export const isUnread = (item: LiveItem, read: Readonly<Record<string, number>>) =>
  !Object.hasOwn(read, item.key) || (item.version ?? 0) > read[item.key]!;

export type LiveOperation = Record<string, unknown> & {op: string};

/** The indexes (into `values`) of a longest strictly increasing run of `values`. */
function longestRising(values: readonly number[]): Set<number> {
  const tails: number[] = [], back = new Array<number>(values.length).fill(-1);
  values.forEach((value, index) => {
    let low = 0, high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (values[tails[middle]!]! < value) low = middle + 1; else high = middle;
    }
    if (low > 0) back[index] = tails[low - 1]!;
    tails[low] = index;
  });
  const out = new Set<number>();
  for (let index = tails.at(-1) ?? -1; index >= 0; index = back[index]!) out.add(index);
  return out;
}

const sameUrl = (a: string | undefined, b: string) => a === b || (!!a && URL.canParse(a) && new URL(a).href === new URL(b).href);

/** The operations that bring a live folder in line with its source's `items`, in the source's order, at the top of the folder.
 *
 * - An item's entry is `idOf(key)`, the same on every Mac, so two Macs filling one folder fill it with the same entries.
 * - The folder's items the person already has stay where they are when they are already in order; only the rest move.
 * - An item the person took over is never put back (`released`): one they moved out of the folder (its entry is elsewhere,
 *   `elsewhere`), or one they removed (it was in the folder at the last fill, `present`, and is gone).
 * - An item gone from the source is archived (restorable), or, open in a tab (`hasLiveTab`), moved out of the folder and left
 *   open as an ordinary tab. Only an item this Mac's last fill held (`present`) is: one it never held came with another
 *   Mac's newer list (Spaces sync brought it), and stays (`strangers`) until this Mac's own list says otherwise.
 * - Whatever the person put in the folder themselves (entries that aren't `ours`) is left alone.
 *
 * `children` are the folder's entries now; `elsewhere` every other entry id in the export. Answers the operations, the keys
 * newly released, the entry each listed item has after them, and the strangers. */
export function mergeOperations({folder, children, elsewhere, items, released, present, idOf, ours}: {
  folder: {entryId: string; spaceId: string; pinned: boolean};
  children: readonly (ExportEntry & {hasLiveTab?: boolean})[];
  elsewhere: ReadonlySet<string>;
  items: readonly LiveItem[];
  released: ReadonlySet<string>;
  present: ReadonlySet<string>;
  idOf(key: string): string;
  ours(entryId: string): boolean;
}): {ops: LiveOperation[]; released: string[]; listed: Map<string, string>; strangers: string[]} {
  const here = new Map(children.map(entry => [entry.entryId, entry])), newlyReleased: string[] = [];
  const listed = new Map<string, string>(), wanted: {item: LiveItem; entryId: string; known: ExportEntry | undefined}[] = [];
  for (const item of items) {
    if (released.has(item.key)) continue;
    const entryId = idOf(item.key), known = here.get(entryId);
    if (!known && (elsewhere.has(entryId) || present.has(entryId))) {
      newlyReleased.push(item.key);
      continue;
    }
    // An entry of the folder's that isn't a tab can't be an item; the folder keeps it as it is.
    if (known && known.kind !== 'tab') continue;
    listed.set(item.key, entryId);
    wanted.push({item, entryId, known});
  }
  // Of the items already in the folder, the most that are already in the source's order stay.
  const order = new Map(orderedRows(children, entry => entry.afterId, entry => entry.entryId).map((entry, index) => [entry.entryId, index]));
  const known = wanted.filter(row => row.known);
  const stays = new Set([...longestRising(known.map(row => order.get(row.entryId)!))].map(index => known[index]!.entryId));
  const ops: LiveOperation[] = [];
  let before: string | null = null;
  for (const {item, entryId, known: entry} of wanted) {
    const fields = {title: item.title, titleMode: item.title ? 'manual' : 'automatic', launchUrl: item.url};
    const same = entry && sameUrl(entry.launchUrl, item.url) && (item.title ? entry.title === item.title && entry.titleMode === 'manual' : entry.titleMode === 'automatic');
    if (!(entry && stays.has(entryId) && same)) {
      // In place when it stays; otherwise just after the item before it.
      const afterId = entry && stays.has(entryId) ? entry.afterId : before;
      ops.push({op: 'upsertEntry', entryId, spaceId: folder.spaceId, pinned: folder.pinned, parentId: folder.entryId, afterId, kind: 'tab', ...fields, keepInSpace: true});
    }
    before = entryId;
  }
  const kept = new Set(listed.values()), strangers: string[] = [];
  for (const entry of children) {
    if (entry.kind !== 'tab' || !ours(entry.entryId) || kept.has(entry.entryId)) continue;
    if (present.has(entry.entryId)) ops.push({op: 'removeEntry', entryId: entry.entryId, action: entry.hasLiveTab ? 'unkeep' : 'archive'});
    else strangers.push(entry.entryId);
  }
  return {ops, released: newlyReleased, listed, strangers};
}

/** What the browser's sidebar shows of the live folders (`liveFolders.marks`): each folder's source and state, and the
 * entries of the items not yet seen. */
export type LiveFolderMark = {
  id: string; entryId: string; kind: LiveSourceKind;
  /** `ready`: filled from its source; `checking`: a fill is under way; `error`: the last check failed (`message` says why);
   * `waiting`: not filled on this Mac yet. */
  state: 'ready' | 'checking' | 'error' | 'waiting';
  message?: string; checkedAt?: number; unread: number;
};
export type LiveFolderMarks = {folders: LiveFolderMark[]; unread: string[]};

/** A live folder as Settings lists it (`liveFolders.list`). `title`: the folder's name in the sidebar; `present`: the folder is
 * in this Mac's sidebar (false while its Space isn't loaded here, before Spaces sync brings it, while it is archived, or if it
 * never landed); `archived`: it is in the archive, paused. */
export type LiveFolderRow = {
  id: string; entryId: string; spaceId: string; spaceName: string; title: string;
  source: LiveSource; label: string; state: LiveFolderMark['state']; message?: string;
  checkedAt?: number; nextAt?: number; items: number; unread: number; present: boolean; archived?: boolean;
};
/** How the daemon reaches GitHub: the GitHub CLI's sign-in (`gh auth login`), a token saved in Settings, or neither. */
export type GitHubConnection = {via: 'cli' | 'token' | 'none'; login?: string; tokenSaved: boolean; message?: string};
export type LiveFolderList = {folders: LiveFolderRow[]; github: GitHubConnection; spaces: {spaceId: string; name: string}[]};
/** A feed a page names (`<link rel="alternate">`). */
export type FoundFeed = {url: string; title: string; type: 'rss' | 'atom' | 'json'};
/** What a source would list now (`liveFolders.preview`): the source as it resolves (a page's feed), its title, its first items,
 * and the other feeds the page names. */
export type LivePreview = {source: LiveSource; title: string; items: LiveItem[]; feeds: FoundFeed[]};
