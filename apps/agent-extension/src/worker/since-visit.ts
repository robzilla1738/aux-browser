import {comparePages, decode, encode, printPage, type PageBlock, type PageDiff} from './since-visit-diff.ts';
import type {Sender} from './chrome.ts';
import type {Snapshots} from './since-visit-store.ts';

/** What the address field shows: how many stops there are, whether they are shown, and which one is current. */
export type SinceVisitState = {changes: number; active: boolean; current: number; url: string};
export type SinceVisitCommand = 'toggle' | 'next' | 'previous';
/**
 * From the browser: the pill was used on a tab, the Site panel switched a site on or off, or the person deleted history
 * from `begin` up to `end` (of only `urls` when given; `history.onVisitRemoved` names only pages with no visit left).
 */
export type SinceVisitRequest =
  | {tabId: number; kind: SinceVisitCommand; accent?: string}
  | {kind: 'site-on' | 'site-off'; host: string}
  | {kind: 'history-deleted'; begin: number; end: number; urls?: string[]};

/** The browser's `onSinceVisitRequested` as the worker acts on it; times left out are open-ended. */
export function sinceVisitRequest({tabId, kind, accent, host, begin, end, urls}: {tabId?: number; kind: string; accent?: string; host?: string; begin?: number; end?: number; urls?: string[]}): SinceVisitRequest | undefined {
  if ((kind === 'toggle' || kind === 'next' || kind === 'previous') && typeof tabId === 'number') return {tabId, kind, ...(accent ? {accent} : {})};
  if ((kind === 'site-on' || kind === 'site-off') && host) return {kind, host};
  if (kind === 'history-deleted') return {kind, begin: begin ?? -Infinity, end: end ?? Infinity, ...(urls ? {urls} : {})};
  return undefined;
}

/** The tab a page's message speaks for: a web page's top frame, never Aux's own pages or a private window. */
export function readingTab(sender: Sender, ownPage: boolean): number | undefined {
  const tab = sender.tab;
  return tab?.id !== undefined && sender.frameId === 0 && !ownPage && tab.incognito !== true ? tab.id : undefined;
}

export type SinceVisitDeps = {
  snapshots: Snapshots;
  /** Whether the browser keeps a reading of this tab: its site is switched on; never off the record. */
  tracked(tabId: number): Promise<boolean>;
  /** The hosts switched on. */
  sites(): Promise<string[]>;
  /** Tells the address field. */
  report(tabId: number, state: SinceVisitState): Promise<void>;
  /** Sends the tab's content script a message and resolves with its answer. */
  send(tabId: number, message: object): Promise<unknown>;
  tabs(): Promise<Array<{id?: number; url?: string}>>;
  tabUrl(tabId: number): Promise<string | undefined>;
  /** Waits before retrying `since-visit:track` on a tracked tab whose content script was not ready at `tabs.onUpdated(complete)`. */
  wait?(ms: number): Promise<void>;
};

export type SinceVisit = {
  /** The tab finished loading: a tracked page starts reading itself. Passing `url` lets non-tracked hosts skip the native tab check. */
  consider(tabId: number, url?: string): Promise<void>;
  /** The page's reading at the start of a visit: what changed since the last one. The page tells the pill itself. */
  visit(tabId: number, url: string, blocks: PageBlock[]): Promise<PageDiff | {tracked: false}>;
  /** The person has looked: this reading is the new "last visit". */
  seen(tabId: number, url: string, blocks: PageBlock[]): Promise<void>;
  /** The page's highlight changed (shown, hidden, stepped). */
  state(tabId: number, state: SinceVisitState): Promise<void>;
  request(request: SinceVisitRequest): Promise<void>;
  historyRemoved(removed: {allHistory: boolean; urls?: string[]}): Promise<void>;
  /** Forgets the readings of every site not switched on. */
  sweep(): Promise<void>;
  /** Settings › Experiments switched Since last visit (`tracked` already answers by it): off, the pages of the sites switched
   * on stop reading themselves and their pills go, their readings kept for when it is back; on, those pages start again. */
  switched(isOn: boolean): Promise<void>;
};

const NOTHING = (url: string): SinceVisitState => ({changes: 0, active: false, current: 0, url});
const TRACK_RETRY_MS = [50, 150, 500, 1_500];

export function createSinceVisit({snapshots, tracked, sites, report, send, tabs, tabUrl, wait}: SinceVisitDeps): SinceVisit {
  const pending = new Map<number, number>();
  let sequence = 0;
  // Exact opted-in hosts mirrored from `sites()` + `site-on`/`site-off` events so ordinary page loads skip the native
  // `getSinceVisitTab` IPC when no sites are tracked or the page's host is not opted in.
  let knownHosts: Set<string> | undefined;
  let hostsRead: Promise<Set<string>> | undefined;
  let hostsGen = 0;

  function loadHosts(): Promise<Set<string>> {
    if (knownHosts) return Promise.resolve(knownHosts);
    if (!hostsRead) {
      const gen = hostsGen;
      hostsRead = sites().then(list => {
        hostsRead = undefined;
        if (gen !== hostsGen) return loadHosts();
        return (knownHosts = new Set(list));
      }, failure => {
        hostsRead = undefined;
        throw failure;
      });
    }
    return hostsRead;
  }

  const cancelRetry = (tabId: number) => void pending.delete(tabId);
  const onHosts = async (hosts: ReadonlySet<string>) => (await tabs()).filter((tab): tab is {id: number; url: string} => tab.id !== undefined && tab.url !== undefined && hosts.has(URL.parse(tab.url)?.hostname ?? ''));
  /** The page stops reading itself and its pill goes. */
  const stopReading = async (tab: {id: number; url: string}) => {
    cancelRetry(tab.id);
    await send(tab.id, {type: 'since-visit:untrack'}).catch(() => {});
    await report(tab.id, NOTHING(tab.url));
  };

  const consider: SinceVisit['consider'] = async (tabId, url) => {
    if (url !== undefined) {
      const parsed = URL.parse(url);
      if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return;
      const hosts = await loadHosts().catch(() => undefined);
      if (hosts && !hosts.has(parsed.hostname)) return;
    } else if (knownHosts && knownHosts.size === 0) {
      return;
    }
    if (!(await tracked(tabId))) return;
    const mine = ++sequence;
    pending.set(tabId, mine);
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          await send(tabId, {type: 'since-visit:track'});
          return;
        } catch (failure) {
          const delay = TRACK_RETRY_MS[attempt];
          if (!wait || delay === undefined) throw failure;
          await wait(delay);
          if (pending.get(tabId) !== mine || !(await tracked(tabId).catch(() => false))) return;
        }
      }
    } finally {
      if (pending.get(tabId) === mine) pending.delete(tabId);
    }
  };

  return {
    consider,
    async visit(tabId, url, blocks) {
      cancelRetry(tabId);
      if (!(await tracked(tabId))) return {tracked: false};
      const now = printPage(blocks, true);
      const stored = await snapshots.read(url);
      const old = stored && decode(stored);
      // A first visit (or a reading this version cannot read) becomes the baseline straight away.
      if (!old) {
        if (now.length > 0) await snapshots.write(url, encode(now));
        return {changes: [], groups: 0, removed: 0, replaced: false};
      }
      return comparePages(old, now);
    },
    async seen(tabId, url, blocks) {
      // An empty reading (a page that failed to load) would make the next visit all new: keep the last one.
      if (blocks.length === 0 || !(await tracked(tabId))) return;
      await snapshots.write(url, encode(printPage(blocks)));
    },
    async state(tabId, state) {
      await report(tabId, state);
    },
    async request(request) {
      if ('tabId' in request) {
        const {tabId, kind, accent} = request;
        const answer = (await send(tabId, {type: 'since-visit:command', command: kind, accent}).catch(() => undefined)) as {ok?: boolean} | undefined;
        // The page is gone or never read: the pill must not promise changes it cannot show.
        if (answer?.ok !== true) await report(tabId, NOTHING((await tabUrl(tabId)) ?? ''));
        return;
      }
      if (request.kind === 'history-deleted') return snapshots.forgetTaken(request);
      const {kind, host} = request;
      hostsGen++;
      if (kind === 'site-on') knownHosts?.add(host);
      else knownHosts?.delete(host);
      const onSite = await onHosts(new Set([host]));
      if (kind === 'site-on') {
        await Promise.all(onSite.map(tab => consider(tab.id).catch(() => {})));
        return;
      }
      // Switched off: its open pages stop reading themselves, their pills go, and so do all the site's readings.
      await Promise.all(onSite.map(stopReading));
      await snapshots.forgetHost(host);
    },
    async historyRemoved({allHistory, urls}) {
      if (allHistory) await snapshots.clear();
      else await snapshots.forget(urls ?? []);
    },
    async sweep() {
      await snapshots.keepHosts([...(await loadHosts())]);
    },
    async switched(isOn) {
      const onSites = await onHosts(await loadHosts().catch((): Set<string> => new Set()));
      await Promise.all(onSites.map(tab => (isOn ? consider(tab.id, tab.url) : stopReading(tab)).catch(() => {})));
    },
  };
}
