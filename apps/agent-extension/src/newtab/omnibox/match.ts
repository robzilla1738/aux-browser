import {t} from '../../strings/t.ts';

export type Match = {
  contents?: string;
  description?: string;
  fillIntoEdit?: string;
  destinationUrl?: string;
  type?: string;
  isSearchType?: boolean;
  hasInstantKeyword?: boolean;
  iconUrl?: string;
  /** The browser's own picture for the match's kind: a bookmarked page's names the bookmark icon. */
  iconPath?: string;
  imageUrl?: string;
  allowedToBeDefaultMatch?: boolean;
  inlineAutocompletion?: string;
  actions?: {hint?: string}[];
  supportsDeletion?: boolean;
  keywordChipHint?: string;
  a11yLabel?: string;
};

export const OPTIMISTIC = 'aux-optimistic-search';
export const TOP_SITE = 'top-site-url';

/** What makes two rows the same row to look at. */
export const rowKey = (match: Match): string => `${match.type ?? ''}\n${match.destinationUrl ?? ''}\n${match.contents ?? ''}\n${match.description ?? ''}`;

/** A row's words: what it is (a page's title, the words searched for), then what the browser says of it (the page's
 * address, the search engine, an entity's kind), or the one it has. The browser sends "" for a line a suggestion does
 * not have (a plain search suggestion has no description), so an empty string is no text. */
export function rowWords(match: Match): [first: string, second: string | undefined] {
  const [contents, description] = [match.contents?.trim() ?? '', match.description?.trim() ?? ''];
  return contents && description ? [contents, description] : [contents || description, undefined];
}

/** The browser's own row for searching the typed text. */
export const WHAT_YOU_TYPED = 'search-what-you-typed';

/** The row for the typed text itself, shown before the browser answers; `description` is the engine's name as the browser
 * last gave it, so the row reads the same before and after the answer. */
export const optimisticRow = (text: string, description = t('Search')): Match => ({type: OPTIMISTIC, contents: text, description, fillIntoEdit: text, isSearchType: true});

export type TopSite = {title?: string; url: string};
const TOP_SITES_SHOWN = 5;

export const topSiteRows = (sites: readonly TopSite[], canDelete: boolean): Match[] =>
  sites.slice(0, TOP_SITES_SHOWN).map(site => ({type: TOP_SITE, contents: site.title || site.url.replace(/^[a-z]+:\/\//i, ''), description: site.url, destinationUrl: site.url, fillIntoEdit: site.url, supportsDeletion: canDelete}));

/** The one action the list shows a button for. */
export const SWITCH_TO_TAB = t('Switch to this tab');
export const switchAction = (match: Match): number => (match.actions ?? []).findIndex(action => action.hint === SWITCH_TO_TAB);
