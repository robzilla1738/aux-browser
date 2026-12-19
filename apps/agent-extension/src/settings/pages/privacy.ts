import {firstLists, type FilterList} from '../../platform/filter-lists.ts';
import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';
import {isPrivateHost} from '../../platform/private-host.ts';

export const ROWS = {
  delete: {title: t('Delete browsing history'), description: t('Delete history, cookies, cache, and more'), terms: ['clear browsing data', 'clear cache', 'clear cookies', 'delete browsing data', t('Download history'), t('Autofill form data')]},
  view: {title: t('View browsing history')},
  adblock: {title: t('Block ads and trackers')},
  filters: {title: t('Manage filters')},
  paused: {title: t('Paused sites'), description: t('Ads and trackers aren’t blocked on these sites. Pause one from the command bar while you’re on it.')},
  neuralFilter: {title: t('Mute topics on device'), description: t('Collapse matching posts. Runs on this Mac.')},
  cookies: {title: t('Allow third-party cookies'), description: t('Used for embedded content, ads, and tracking by websites.')},
  crash: {title: t('Send crash reports'), description: t('When Aux quits unexpectedly, send a technical report of the crash. Never your pages, passwords or files.')},
  site: {title: t('Site settings'), description: t('Manage site permissions (location, camera, pop-ups, and more)')},
  advanced: {title: t('Advanced'), description: t('Manage DNS, SSL certificates and Safe Browsing settings')},
} as const;

export const PRIVACY: PageDefinition = {page: 'privacy', title: t('Privacy & Security'), terms: ['security'], sections: [{title: t('Browsing history'), fields: [ROWS.delete, ROWS.view]}, {title: t('Ad blocker'), terms: ['adblock', 'adblocker', 'tracker blocking'], fields: [ROWS.adblock, ROWS.filters, ROWS.paused]}, {title: t('Content filters'), fields: [ROWS.neuralFilter]}, {title: t('Privacy'), fields: [ROWS.cookies, ROWS.crash, ROWS.site, ROWS.advanced]}]};

// ---- The Delete browsing data dialog (3)

/** The periods, in minutes; All time has none. */
export const PERIODS = [
  {value: 'all', label: t('All time'), minutes: undefined},
  {value: '15m', label: t('Last 15 min'), minutes: 15},
  {value: '30m', label: t('Last 30 min'), minutes: 30},
  {value: '24h', label: t('Last 24 hours'), minutes: 1_440},
  {value: '7d', label: t('Last 7 days'), minutes: 10_080},
  {value: '4w', label: t('Last 4 weeks'), minutes: 40_320},
] as const;
export type Period = (typeof PERIODS)[number]['value'];

export const ITEMS = [
  {id: 'history', label: t('Browsing history'), removes: ['history']},
  {id: 'cookies', label: t('Cookies and other site data'), removes: ['cookies']},
  {id: 'cache', label: t('Cached images and files'), removes: ['cache']},
  {id: 'downloads', label: t('Download history'), removes: ['downloads']},
  {id: 'formData', label: t('Autofill form data'), removes: ['formData']},
  {id: 'storage', label: t('Site storage'), removes: ['cacheStorage', 'fileSystems', 'indexedDB', 'localStorage', 'serviceWorkers', 'webSQL']},
] as const;
export type ItemId = (typeof ITEMS)[number]['id'];

/** `since` is now less the period, and is left out for All time. */
export const sinceOf = (period: Period, now: number): number | undefined => {
  const minutes = PERIODS.find(each => each.value === period)!.minutes;
  return minutes === undefined ? undefined : now - minutes * 60_000;
};

/** What `chrome.browsingData.remove` is asked: its options and the kinds to remove. */
export function removal(period: Period, chosen: readonly ItemId[], now: number): [options: {since?: number}, kinds: Record<string, true>] {
  const since = sinceOf(period, now);
  return [since === undefined ? {} : {since}, Object.fromEntries(ITEMS.filter(item => chosen.includes(item.id)).flatMap(item => item.removes.map(kind => [kind, true as const])))];
}

export const canDelete = (period: Period | undefined, chosen: readonly ItemId[], isDeleting: boolean, hasApi: boolean): boolean => hasApi && period !== undefined && chosen.length > 0 && !isDeleting;

const hostOf = (url: string) => (URL.canParse(url) ? new URL(url).host.replace(/^www\./, '') : undefined);
/** "From <site>", "From N sites" or "No browsing history": the distinct hosts among the period's entries. */
export function historyDetail(urls: readonly string[]): string {
  const hosts = [...new Set(urls.map(hostOf).filter(host => host !== undefined && host !== ''))];
  return hosts.length === 0 ? t('No browsing history') : hosts.length === 1 ? t('From {1}', hosts[0]) : t('From {1} sites', hosts.length);
}
export const cookieDetail = (domains: readonly string[]): string => {
  const sites = new Set(domains.map(domain => domain.replace(/^\./, ''))).size;
  return sites === 0 ? t('No site data') : t('From {1} sites', sites);
};
export const downloadDetail = (count: number): string => (count === 1 ? t('1 item') : t('{1} items', count));
export const HISTORY_ENTRIES_READ = 10_000;

// ---- The ad blocker (4)

export type AdblockState = {available: boolean; stateLoaded: boolean; enabled: boolean; compiling: boolean; activeUpdateJobIds: string[]; overLimitCount: number};
export type Subscription = {id: string; url: string; name?: string; enabled: boolean; status?: string; lastSuccessfulCheckMs?: number};
/** A list on its way: waiting its turn, downloading, or being put into the engine. */
export const isListBusy = (list: Subscription): boolean => list.status === 'queued' || list.status === 'downloading' || list.status === 'compiling';
/** A list with nothing to block with, or whose last update did not arrive: it is asked for again. */
export const hasListFailed = (list: Subscription): boolean => !isListBusy(list) && (list.status === 'error' || !list.lastSuccessfulCheckMs);

export const isReady = (state: AdblockState | undefined, hasFailed: boolean): boolean => !hasFailed && state !== undefined && state.available && state.stateLoaded;
export const isBusy = (state: AdblockState | undefined, isChanging: boolean): boolean => isChanging || state?.compiling === true || (state?.activeUpdateJobIds.length ?? 0) > 0;

/** The switch row's description: the first state that holds, in this order. `since` words a time relative to now. */
export function adblockStatus(state: AdblockState | undefined, subscriptions: readonly Subscription[] | undefined, since: (time: number) => string): string {
  if (!state) return t('Loading…');
  if (!state.available) return t('The ad blocker needs a newer version of Aux.');
  if (!state.stateLoaded) return t('Starting…');
  if (state.compiling) return t('Applying filters…');
  if (state.activeUpdateJobIds.length) return t('Updating filters…');
  if (!state.enabled) return t('Browse with more privacy and fewer distractions.');
  if (!subscriptions?.length) return t('No filter lists yet');
  const newest = Math.max(0, ...subscriptions.map(each => each.lastSuccessfulCheckMs ?? 0));
  return newest ? t('Last updated {1}', since(newest)) : t('Not updated yet');
}

const CUSTOM_TITLE = /^! Title: (.*)$/;
export type CustomFilter = {name: string; rules: string};
export const CUSTOM_RULES_LIMIT_BYTES = 4 * 1024 * 1024;

/** The custom filters in the one rules text: each begins with its "! Title: <name>" line. */
export function customFilters(text: string): CustomFilter[] {
  const filters: CustomFilter[] = [];
  for (const line of text.split('\n')) {
    const title = CUSTOM_TITLE.exec(line)?.[1];
    if (title !== undefined) filters.push({name: title, rules: ''});
    else if (filters.length) filters.at(-1)!.rules += `${filters.at(-1)!.rules ? '\n' : ''}${line}`;
  }
  return filters.map(filter => ({...filter, rules: filter.rules.replace(/\n+$/, '')}));
}

const written = (filters: readonly CustomFilter[]) => filters.map(filter => `! Title: ${filter.name}\n${filter.rules}`).join('\n\n');

/** The whole text with this filter replaced in place (the one at `replaces`, its place in the text) or appended. A name
 * another filter has is refused, so the list never names two the same; so is more than 4 MiB. */
export function withCustomFilter(text: string, filter: CustomFilter, replaces?: number): string {
  const filters = customFilters(text);
  if (filters.some((each, index) => index !== replaces && each.name === filter.name)) throw new Error(t('A filter named “{1}” already exists.', filter.name));
  const at = replaces ?? -1;
  const next = written(at < 0 || at >= filters.length ? [...filters, filter] : filters.map((each, index) => (index === at ? filter : each)));
  if (new TextEncoder().encode(next).length > CUSTOM_RULES_LIMIT_BYTES) throw new Error(t('Your rules exceed the 4 MiB limit.'));
  return next;
}
/** The whole text without the one filter at `at` (its place in the text): a name two saved filters share removes only that one. */
export const withoutCustomFilter = (text: string, at: number): string => written(customFilters(text).filter((_, index) => index !== at));

/** "1 filter configured" / "N filters configured", or how far along the lists still downloading are; and the line for rules the engine left out. */
export function filterLines(subscriptions: readonly Subscription[] | undefined, customCount: number | undefined, overLimit: number): string[] {
  if (subscriptions === undefined || customCount === undefined) return [t('Loading…')];
  const count = subscriptions.length + customCount;
  const coming = subscriptions.filter(list => list.status === 'queued' || list.status === 'downloading').length;
  const over = overLimit === 1 ? t('One rule isn’t applied: it’s past the ad blocker’s limit.') : t('{1} rules aren’t applied: they’re past the ad blocker’s limit.', overLimit);
  return [coming ? t('Downloaded {1} of {2} lists…', subscriptions.length - coming, subscriptions.length) : count === 1 ? t('1 filter configured') : t('{1} filters configured', count), ...(overLimit > 0 ? [over] : [])];
}

export type FilterOffer = {action: 'add' | 'retry'; label: string; failure?: string};
/** What the Manage filters row offers beside its lines: the first lists to a blocker that is on with nothing to block with,
 * or another try where they could not be added or lists did not download (`failure` says which). Nothing while lists are on their way. */
export function filterOffer(subscriptions: readonly Subscription[] | undefined, rules: string | undefined, couldNotAdd: boolean): FilterOffer | undefined {
  if (subscriptions === undefined || rules === undefined || subscriptions.some(isListBusy)) return undefined;
  if (couldNotAdd) return {action: 'add', label: t('Retry'), failure: t('Couldn’t add the recommended lists.')};
  const failed = subscriptions.filter(hasListFailed).length;
  if (failed) return {action: 'retry', label: t('Retry'), failure: failed === 1 ? t('One list couldn’t download.') : t('{1} lists couldn’t download.', failed)};
  return firstLists({enabled: true, subscriptions, rules}).length ? {action: 'add', label: t('Add recommended lists')} : undefined;
}

/** The catalogue's lists not yet in use, matching the search. */
export const offered = (lists: readonly FilterList[], inUse: readonly Subscription[] | undefined, matches: (list: FilterList) => boolean): FilterList[] => lists.filter(list => !inUse?.some(used => used.url === list.url) && matches(list));

export type ListCall = ['add', {url: string; name: string}] | ['remove', string];
/** Saving an edited list: nothing when unchanged; renamed, the old goes before the new; a new address is added before the old goes. */
export function listEdit(before: Subscription, next: {url: string; name: string}): ListCall[] {
  if (before.url === next.url && (before.name ?? '') === next.name) return [];
  return before.url === next.url ? [['remove', before.id], ['add', next]] : [['add', next], ['remove', before.id]];
}

/** A filter list's address: HTTPS anywhere, or plain HTTP on the person's own Mac, LAN or tailnet (a list being written and
 * served locally). Plain HTTP across the internet is refused: anyone on the path could rewrite the rules. */
export const isFilterUrl = (url: string): boolean => {
  if (!URL.canParse(url)) return false;
  const {protocol, hostname} = new URL(url);
  return protocol === 'https:' || (protocol === 'http:' && isPrivateHost(hostname));
};

/** The one toast for a finished update job. Its status ends as `succeeded`, `partiallyFailed` or `failed`. */
export function updateToast(progress: {status?: string; error?: string}): {kind: 'success' | 'warning' | 'error'; title: string} {
  if (progress.status === 'succeeded') return {kind: 'success', title: t('Updated')};
  if (progress.status === 'partiallyFailed') return {kind: 'error', title: t('Some filter lists couldn’t update')};
  if (progress.status === 'failed' && !progress.error) return {kind: 'error', title: t('Filter update failed')};
  return {kind: 'error', title: progress.error || t('Couldn’t update the ad blocker')};
}

// ---- Privacy (5)

export const COOKIE_OPTIONS = [
  {value: true, label: t('Allow')},
  {value: false, label: t('Block all')},
] as const;
/** assumed values: the extension controls the setting when the browser says it does or may. */
export const controlsCookies = (levelOfControl: string | undefined): boolean => levelOfControl === 'controlled_by_this_extension' || levelOfControl === 'controllable_by_this_extension';
