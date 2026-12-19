// Settings › Live folders, the rules without a screen: what a live folder's row says, which dialog the address opens, and
// the dialog's source as typed, checked by the shared contract (apps/shared/live-folder.ts).
import {cut, GITHUB_FILTERS, LIVE_LIMITS, LiveSourceError, parseSource, webUrl, type GitHubConnection, type GitHubFilter, type LiveFolderRow, type LiveItem, type LivePreview, type LiveSource, type LiveSourceErrorCode, type LiveSourceKind} from '../../../../shared/live-folder.ts';
import {ago, links} from './shared.ts';
import {t} from '../../strings/t.ts';

/** The dialog an address opens: `?new=1&space=<id>&url=<page>` (the sidebar's + menu) or `?edit=<id>`. A `url` that isn't a
 * web page (a new tab, Settings) is left out, so the field starts empty rather than wrong. */
export type DialogAsked = {mode: 'new'; spaceId?: string; url?: string} | {mode: 'edit'; id: string};
export function dialogOf(query: URLSearchParams): DialogAsked | undefined {
  const edit = query.get('edit');
  if (edit) return {mode: 'edit', id: edit};
  if (!query.has('new')) return undefined;
  const spaceId = query.get('space') || undefined, url = webUrl(query.get('url'));
  return {mode: 'new', ...spaceId ? {spaceId} : {}, ...url ? {url} : {}};
}

/** The dialog's fields as typed: every kind's at once, so switching Feed and GitHub keeps what was typed in each. */
export type Draft = {kind: LiveSourceKind; url: string; filter: GitHubFilter; repo: string; search: string};
export function draftOf(source: LiveSource | undefined, url = ''): Draft {
  const draft: Draft = {kind: 'feed', url, filter: GITHUB_FILTERS[0], repo: '', search: ''};
  if (source?.kind === 'feed') return {...draft, url: source.url};
  return source ? {...draft, kind: 'github', filter: source.filter, repo: source.repo ?? '', search: source.search ?? ''} : draft;
}

/** Localized name of a GitHub live-folder filter. */
export function githubFilterName(filter: GitHubFilter): string {
  switch (filter) {
    case 'review-requested': return t('Review requests');
    case 'authored': return t('My pull requests');
    case 'assigned': return t('Pull requests assigned to me');
    case 'issues-assigned': return t('Issues assigned to me');
    case 'mentioned': return t('Mentions');
    case 'search': return t('GitHub search');
  }
}

/** Localized validation message for a LiveSourceError code. */
export function liveSourceErrorText(code: LiveSourceErrorCode): string {
  switch (code) {
    case 'invalid-feed-url': return t('Enter a web address, such as https://example.com/feed.');
    case 'invalid-github-filter': return t('Choose what this folder lists from GitHub.');
    case 'invalid-github-repo': return t('Enter a repository as owner/name.');
    case 'missing-github-search': return t('Enter a GitHub search, such as is:pr is:open label:bug.');
    case 'search-too-long': return t('A search is at most {1} characters.', LIVE_LIMITS.search);
    case 'invalid-source-kind': return t('Choose a feed or GitHub.');
  }
}

/** A new folder's localized default title before the source supplies its own. */
export function localizedDefaultTitle(source: LiveSource): string {
  if (source.kind === 'feed') return new URL(source.url).hostname.replace(/^www\./, '');
  if (source.filter === 'search') return cut(source.search!, 60);
  const name = githubFilterName(source.filter);
  return source.repo ? `${name} · ${source.repo.split('/')[1]}` : name;
}

/** What the source is, in one localized line: "Feed · example.com", "GitHub · Review requests in aux/aux". */
export function localizedSourceLabel(source: LiveSource): string {
  if (source.kind === 'feed') return t('Feed · {1}', new URL(source.url).hostname.replace(/^www\./, ''));
  const what = source.filter === 'search' ? source.search! : githubFilterName(source.filter);
  return source.repo ? t('GitHub · {1} in {2}', what, source.repo) : t('GitHub · {1}', what);
}

/** The draft as a source, or the localized words for what is wrong with it. */
export function checked(draft: Draft): {source: LiveSource} | {problem: string; code: LiveSourceErrorCode} {
  try {
    return {source: parseSource(draft.kind === 'feed' ? {kind: 'feed', url: draft.url} : {kind: 'github', filter: draft.filter, repo: draft.repo, search: draft.search})};
  } catch (error) {
    if (error instanceof LiveSourceError) return {problem: liveSourceErrorText(error.code), code: error.code};
    throw error;
  }
}

/** Whether the person has typed into what the draft needs, so a problem is worth saying before they press Create. */
export const isTyped = (draft: Draft) => !!(draft.kind === 'feed' ? draft.url : draft.repo || draft.search).trim();

/** The Space a choice of Space starts from: the first of `wanted` that is listed (the Space the dialog was opened for, then
 * the one the person's window is in), else the first listed. */
export const startingSpace = (spaces: readonly {spaceId: string}[], ...wanted: (string | undefined)[]) =>
  wanted.find(spaceId => spaceId && spaces.some(space => space.spaceId === spaceId)) ?? spaces[0]?.spaceId;

/** The line under a folder's name: its source and, when it is in this Mac's sidebar, its Space. */
export const describeRow = (row: LiveFolderRow) => {
  const label = localizedSourceLabel(row.source);
  return row.present ? `${label} · ${row.spaceName || t('Untitled Space')}` : label;
};

/** Its state: "12 links · 3 unread · Checked 3 minutes ago", "Couldn’t check: …", not filled yet, or why it isn't updating:
 * archived, or not in this Mac's sidebar at all (it never landed, or its Space isn't here). */
export function stateLine(row: LiveFolderRow, now: number): string {
  if (row.archived) return t('Archived · Restore it from the archive to keep it updated');
  if (!row.present) return t('Not in the sidebar on this Mac, so it isn’t updating');
  if (row.state === 'waiting') return t('Not checked yet');
  const counts = [links(row.items), ...row.unread ? [t('{1} unread', row.unread)] : []];
  if (row.state === 'checking') return [...counts, t('Checking…')].join(' · ');
  if (row.state === 'error') return row.message ? t('Couldn’t check: {1}', row.message) : t('Couldn’t check this source.');
  return [...counts, ...row.checkedAt ? [t('Checked {1}', ago(new Date(row.checkedAt).toISOString(), now))] : []].join(' · ');
}

/** How the daemon reaches GitHub, in a line. */
export function githubStatus(github: GitHubConnection): string {
  if (github.via === 'cli') return github.login ? t('Using the GitHub CLI’s sign-in as {1}', github.login) : t('Using the GitHub CLI’s sign-in');
  if (github.via === 'token') return github.login ? t('Using a saved token as {1}', github.login) : t('Using a saved token');
  return t('Not connected: run gh auth login in Terminal, or save a token');
}

/** A preview's first items, each with the words to show: its title, else its address's host. */
export const previewItems = (items: readonly LiveItem[], limit = 5) =>
  items.slice(0, limit).map(item => ({key: item.key, url: item.url, title: item.title || new URL(item.url).hostname.replace(/^www\./, '')}));

/** The feeds a page names, to choose from: the one the preview resolved to first when the page's list leaves it out. Each by
 * its title, else its address. */
export type FeedChoice = {url: string; title: string};
export function feedChoices({source, title, feeds}: LivePreview): FeedChoice[] {
  const named = feeds.map(feed => ({url: feed.url, title: feed.title || feed.url}));
  return source.kind === 'feed' && !named.some(feed => feed.url === source.url) ? [{url: source.url, title: title || source.url}, ...named] : named;
}
