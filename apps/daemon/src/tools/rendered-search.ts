import {normalizeNavUrl} from '../browser/search-url.ts';
import type {SearchResult} from './websearch.ts';

/** The bound task's calls this needs (browser/bound-actions.ts). */
export interface RenderHost {
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown>;
  createAgentTab(url: string): Promise<{targetId: string}>;
  controlTab(params: Record<string, unknown>): Promise<unknown>;
  /** Keep the final page of a successful batch with its chat, without taking focus. */
  keepResearchTab?(targetId: string, url: string): boolean;
  /** Fallback close when the bound task already ended before cleanup ran. */
  closeAfterOver?(targetId: string): Promise<boolean>;
  /** A browser extension call by name (`Aux.callExtensionMV3Api`): here `chrome.history.*`. */
  extensionApi?(method: string, args: unknown[]): Promise<unknown>;
}
/** How long one history call may take, so a stop isn't held up by it. */
const HISTORY_MS = 3000;
/** When the addresses are looked at again, for a visit the browser recorded after the tab closed. */
export const HISTORY_AGAIN_MS = 1500;
/** How long the results may take to render, and how often the page is read meanwhile. */
export const RENDER_WAIT_MS = 10_000, RENDER_POLL_MS = 250;
/** Maximum simultaneous transient background search/fetch tabs per browser host; additional queries queue and reuse these tabs via Page.navigate. */
export const TRANSIENT_TAB_POOL_SIZE = 2;

/** Read in the page: each organic result (a link around a heading in the results), its address (Google's /url?q= or
 * /url?url= taken apart), title and snippet, at most `limit`; whether the page is the bot challenge; whether it has finished
 * loading. */
const READ = `(limit) => {
  const out = [], seen = new Set();
  const unwrap = href => { try { const at = new URL(href, location.href); const inner = at.pathname === '/url' ? at.searchParams.get('q') ?? at.searchParams.get('url') : null; return inner ?? at.href; } catch { return ''; } };
  for (const heading of document.querySelectorAll('#search a h3, #rso a h3, [data-rpos] a h3')) {
    const link = heading.closest('a'), url = unwrap(link?.getAttribute('href') ?? '');
    if (!/^https?:/.test(url) || seen.has(url) || /^https?:\\/\\/(www\\.)?google\\.[^/]+\\/(search|imgres|maps)\\b/.test(url)) continue;
    const block = link.closest('[data-hveid], [data-rpos], .g') ?? link.parentElement, title = (heading.textContent ?? '').trim();
    const marked = block?.querySelector('[data-sncf], .VwiC3b, [style*="line-clamp"]')?.textContent?.trim();
    const lines = (block?.innerText ?? block?.textContent ?? '').split('\\n').map(line => line.trim()).filter(line => line && line !== title && !line.startsWith('http') && !/›/.test(line));
    seen.add(url);
    const ping = link.getAttribute('ping');
    out.push({url, title, snippet: (marked || lines.sort((a, b) => b.length - a.length)[0] || '').slice(0, 400), ...ping ? {ping: new URL(ping, location.href).href} : {}});
    if (out.length >= limit) break;
  }
  return {results: out, challenge: location.pathname.startsWith('/sorry/'), consent: location.hostname === 'consent.google.com', loaded: document.readyState === 'complete', url: location.href};
}`;

/** The reads in flight, so the daemon's stop can end them and close their tabs (namespaces/agent-server.ts). */
const reading = new Set<{stop(): void; done: Promise<unknown>}>();
/** The history rechecks still waiting their 1.5 s (when each is due), so the daemon's stop runs them rather than losing them. */
const rechecks = new Map<ReturnType<typeof setTimeout>, {due: number; recheck: () => Promise<void>}>();

/** A live pooled transient tab that can be navigated cleanly to the next queued query instead of spawning a fresh tab. */
interface PooledTab {
  targetId: string;
  session: string;
  lastUrl: string;
  lastLoaderId?: string | undefined;
}
interface SlotWaiter {
  signal: AbortSignal;
  resolve(reused: PooledTab | undefined): void;
  reject(error: unknown): void;
}
interface InFlightSearch {
  promise: Promise<Read>;
  own: AbortController;
  unsignaledCount: number;
  signaled: Set<symbol>;
}

interface HostTabPool {
  active: number;
  maxSlots: number;
  waiters: SlotWaiter[];
  inFlightSearches: Map<string, InFlightSearch>;
}
const hostPools = new WeakMap<RenderHost, HostTabPool>();

function poolFor(host: RenderHost, maxSlots = TRANSIENT_TAB_POOL_SIZE): HostTabPool {
  let pool = hostPools.get(host);
  if (!pool) {
    pool = {active: 0, maxSlots: Math.max(1, maxSlots), waiters: [], inFlightSearches: new Map()};
    hostPools.set(host, pool);
  }
  return pool;
}

function acquireSlot(pool: HostTabPool, signal: AbortSignal): Promise<PooledTab | undefined> {
  if (signal.aborted) return Promise.reject(signal.reason);
  if (pool.active < pool.maxSlots) {
    pool.active++;
    return Promise.resolve(undefined);
  }
  return new Promise<PooledTab | undefined>((resolve, reject) => {
    const waiter: SlotWaiter = {
      signal,
      resolve(reused) {
        signal.removeEventListener('abort', onAbort);
        resolve(reused);
      },
      reject(error) {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    };
    const onAbort = () => {
      const idx = pool.waiters.indexOf(waiter);
      if (idx >= 0) pool.waiters.splice(idx, 1);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, {once: true});
    pool.waiters.push(waiter);
  });
}

/** Hands a reusable tab to the next non-aborted queued waiter, or returns false if no waiter needs it (caller closes the tab). */
function releaseSlot(pool: HostTabPool, reusable: PooledTab | undefined): boolean {
  while (pool.waiters.length > 0) {
    const next = pool.waiters.shift()!;
    if (next.signal.aborted) continue;
    next.resolve(reusable);
    return reusable !== undefined;
  }
  pool.active = Math.max(0, pool.active - 1);
  return false;
}

/** Ends every rendered read: each stops waiting and closes its tab. Then each waiting history recheck runs when it is due
 * (at most 1.5 s on), not cut short: a visit the browser records late is still taken. */
export async function closeRenderedSearches() {
  const all = [...reading];
  for (const read of all) read.stop();
  await Promise.allSettled(all.map(read => read.done));
  const waiting = [...rechecks];
  rechecks.clear();
  for (const [timer] of waiting) clearTimeout(timer);
  await Promise.allSettled(waiting.map(async ([, {due, recheck}]) => {
    await new Promise(resolve => setTimeout(resolve, Math.max(0, due - Date.now())));
    await recheck();
  }));
}

/** Waits `ms`, or less when `signal` stops it. */
const pause = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const done = () => {
    clearTimeout(timer);
    signal.removeEventListener('abort', done);
    resolve();
  };
  const timer = setTimeout(done, ms);
  signal.addEventListener('abort', done, {once: true});
});

async function closeTransientTab(host: RenderHost, targetId: string, session: string | undefined, shown: Set<string>, forgetRead: (shown: ReadonlySet<string>) => Promise<void>) {
  if (session) {
    const navigated = await host.send('Page.getNavigationHistory', {}, session).catch(() => undefined) as {entries?: {url?: string}[]} | undefined;
    for (const entry of navigated?.entries ?? []) if (entry.url) shown.add(entry.url);
    await host.send('Target.detachFromTarget', {sessionId: session}).catch(() => undefined);
  }
  await host.controlTab({action: 'close', targetId}).catch(() => host.closeAfterOver?.(targetId).catch(() => false));
  await forgetRead(shown);
}

type Read = {url: string; results: SearchResult[]; challenge: boolean; consent: boolean; shown?: boolean};

/** Loads `url` in a pooled background agent tab, waits for its results (or the challenge, the consent page, or the time), reads
 * them, and either hands the tab to the next queued search on the same host or closes it immediately. A bot challenge is brought
 * to the front for the person when `showChallenge` says this one is to be shown (once a search), and that tab is left open as
 * theirs; either way the read returns at once. A stop (the chat's, the daemon's) ends the wait at once, and the tab is closed. */
export function readRenderedSearch(host: RenderHost, url: string, limit: number, {waitMs = RENDER_WAIT_MS, pollMs = RENDER_POLL_MS, showChallenge, signal, maxConcurrentTabs}: {
  waitMs?: number; pollMs?: number; showChallenge?: (() => boolean) | undefined; signal?: AbortSignal | undefined; maxConcurrentTabs?: number | undefined;
} = {}): Promise<Read> {
  signal?.throwIfAborted();
  const pool = poolFor(host, maxConcurrentTabs);
  const dedupeKey = `${normalizeNavUrl(url)}\0${limit}`;
  let inflight = pool.inFlightSearches.get(dedupeKey);
  if (!inflight) {
    const own = new AbortController();
    const forceStop = () => own.abort(new DOMException('The search was stopped.', 'AbortError'));
    const readingEntry = {stop: forceStop, done: Promise.resolve() as Promise<unknown>};
    const promise = readSearchWithPool(host, pool, url, limit, waitMs, pollMs, showChallenge, own.signal).finally(() => {
      reading.delete(readingEntry);
      if (pool.inFlightSearches.get(dedupeKey)?.promise === promise) pool.inFlightSearches.delete(dedupeKey);
    });
    readingEntry.done = promise;
    reading.add(readingEntry);
    inflight = {promise, own, unsignaledCount: 0, signaled: new Set()};
    pool.inFlightSearches.set(dedupeKey, inflight);
  }
  if (!signal) {
    inflight.unsignaledCount += 1;
    return inflight.promise;
  }
  const active = inflight;
  const token = Symbol('search-subscriber');
  active.signaled.add(token);
  return new Promise<Read>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      active.signaled.delete(token);
      const isLast = active.unsignaledCount === 0 && active.signaled.size === 0;
      if (isLast) {
        if (!active.own.signal.aborted) {
          active.own.abort(signal.reason ?? new DOMException('The search was stopped.', 'AbortError'));
        }
        // Last subscriber waits for the underlying tab close / history cleanup before rejecting.
        return;
      }
      if (!settled) {
        settled = true;
        reject(signal.reason);
      }
    };
    signal.addEventListener('abort', onAbort, {once: true});
    void active.promise.then(value => {
      signal.removeEventListener('abort', onAbort);
      active.signaled.delete(token);
      if (!settled) {
        settled = true;
        resolve(value);
      }
    }, error => {
      signal.removeEventListener('abort', onAbort);
      active.signaled.delete(token);
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
  });
}

async function openOrReuseTab(host: RenderHost, reused: PooledTab | undefined, url: string, signal: AbortSignal): Promise<{
  targetId: string; session: string; previousUrl?: string; previousLoaderId?: string;
}> {
  if (reused) {
    try {
      const nav = await host.send('Page.navigate', {url}, reused.session) as {frameId?: string; loaderId?: string; errorText?: string} | undefined;
      if (nav && (typeof nav.frameId === 'string' || typeof nav.loaderId === 'string') && !nav.errorText) {
        return {
          targetId: reused.targetId,
          session: reused.session,
          previousUrl: reused.lastUrl,
          ...(reused.lastLoaderId !== undefined ? {previousLoaderId: reused.lastLoaderId} : {}),
        };
      }
    } catch {
      // Fall through: close stale pooled tab and open a clean replacement once.
    }
    await host.send('Target.detachFromTarget', {sessionId: reused.session}).catch(() => undefined);
    await host.controlTab({action: 'close', targetId: reused.targetId}).catch(() => host.closeAfterOver?.(reused.targetId).catch(() => false));
  }
  signal.throwIfAborted();
  const {targetId} = await host.createAgentTab(url);
  if (signal.aborted) {
    await host.controlTab({action: 'close', targetId}).catch(() => host.closeAfterOver?.(targetId).catch(() => false));
    signal.throwIfAborted();
  }
  try {
    const attached = await host.send('Target.attachToTarget', {targetId, flatten: true}) as {sessionId: string};
    return {targetId, session: attached.sessionId};
  } catch (error) {
    await host.controlTab({action: 'close', targetId}).catch(() => host.closeAfterOver?.(targetId).catch(() => false));
    throw error;
  }
}

async function readSearchWithPool(host: RenderHost, pool: HostTabPool, url: string, limit: number, waitMs: number, pollMs: number, showChallenge: (() => boolean) | undefined, signal: AbortSignal): Promise<Read> {
  const reused = await acquireSlot(pool, signal);
  const shown = new Set<string>([url]);
  let forgetRead: (shown: ReadonlySet<string>) => Promise<void> = async () => {};
  let unusedReused: PooledTab | undefined = reused;
  let targetId: string | undefined, session: string | undefined, handedOver = false, lastUrl = url, lastLoaderId: string | undefined;
  let tabHealthy = false;
  try {
    signal.throwIfAborted();
    forgetRead = await trackBackgroundRead(host, url);
    signal.throwIfAborted();
    const tabToReuse = unusedReused;
    unusedReused = undefined;
    const opened = await openOrReuseTab(host, tabToReuse, url, signal);
    targetId = opened.targetId;
    session = opened.session;
    const prevNorm = opened.previousUrl ? normalizeNavUrl(opened.previousUrl) : undefined;
    const wantNorm = normalizeNavUrl(url);
    const expectMove = prevNorm !== undefined && prevNorm !== wantNorm;
    let world: number | undefined, last: (Read & {loaded: boolean}) | undefined;
    for (const until = Date.now() + waitMs; ;) {
      signal.throwIfAborted();
      try {
        if (world === undefined) {
          const {frameTree} = await host.send('Page.getFrameTree', {}, session) as {frameTree: {frame: {id: string; loaderId?: string}}};
          lastLoaderId = frameTree.frame.loaderId;
          if (expectMove && opened.previousLoaderId && lastLoaderId === opened.previousLoaderId && Date.now() < until) {
            await pause(pollMs, signal);
            continue;
          }
          world = ((await host.send('Page.createIsolatedWorld', {frameId: frameTree.frame.id, worldName: 'aux-search'}, session)) as {executionContextId: number}).executionContextId;
        }
        const reply = await host.send('Runtime.evaluate', {expression: `(${READ})(${limit})`, contextId: world, returnByValue: true}, session) as {result?: {value?: typeof last}};
        const candidate = reply.result?.value;
        if (candidate?.url && expectMove && normalizeNavUrl(candidate.url) === prevNorm) {
          // Document from the previous pooled query has not committed the new navigation yet.
          world = undefined;
        } else {
          last = candidate;
          if (last?.url) {
            lastUrl = last.url;
            shown.add(last.url);
          }
        }
      } catch {
        // A navigation (Google's redirect, the challenge) replaced the document: a new world next time.
        world = undefined;
      }
      if (last && (last.results.length || last.challenge || last.consent || (last.loaded && Date.now() > until - waitMs / 2)) || Date.now() > until) break;
      await pause(pollMs, signal);
    }
    signal.throwIfAborted();
    // The challenge, for the person to solve where they can see it: the tab is theirs from now on.
    if (last?.challenge && showChallenge?.()) handedOver = await host.controlTab({action: 'open', url: last.url, targetId}).then(() => true, () => false);
    tabHealthy = !handedOver && !last?.challenge && !last?.consent;
    return {url: last?.url ?? url, results: last?.results ?? [], challenge: !!last?.challenge, consent: !!last?.consent, ...handedOver ? {shown: true} : {}};
  } finally {
    const canReuse = tabHealthy && !signal.aborted && targetId !== undefined && session !== undefined;
    const reusableTab = canReuse ? {targetId: targetId!, session: session!, lastUrl, lastLoaderId} : unusedReused;
    const passedToWaiter = releaseSlot(pool, reusableTab);
    if (passedToWaiter) {
      // Tab continues serving the next queued query; still clean this query's history visits.
      await forgetRead(shown);
    } else if (handedOver) {
      // A tab handed to the person stays open, and its history is theirs; only detach our CDP session.
      if (session) await host.send('Target.detachFromTarget', {sessionId: session}).catch(() => undefined);
    } else if (unusedReused) {
      await closeTransientTab(host, unusedReused.targetId, unusedReused.session, shown, forgetRead);
    } else if (canReuse && host.keepResearchTab?.(targetId!, lastUrl)) {
      await host.send('Target.detachFromTarget', {sessionId: session}).catch(() => undefined);
      await forgetRead(shown);
    } else if (targetId) {
      await closeTransientTab(host, targetId, session, shown, forgetRead);
    } else {
      await forgetRead(shown);
    }
  }
}

/** Remove only this background read's visits after its tab closes, including a delayed history write. */
export async function trackBackgroundRead(host: Pick<RenderHost, 'extensionApi'>, url: string) {
  // Without the browser's history there is nothing to forget, now or later: no recheck for the daemon's stop to wait on.
  if (!host.extensionApi) return async (_shown: ReadonlySet<string>) => {};
  const started = Date.now(), visitedBefore = await visits(host, url).then(found => found.length > 0, () => true);
  return async (shown: ReadonlySet<string>) => {
    await forget(host, shown, url, started, visitedBefore).catch(() => undefined);
    // The browser may record a visit after the tab has gone: the same addresses are looked at once more, a little later (at
    // once if the daemon stops first).
    const recheck = () => forget(host, shown, url, started, visitedBefore).catch(() => undefined);
    const timer = setTimeout(() => {
      rechecks.delete(timer);
      void recheck();
    }, HISTORY_AGAIN_MS);
    timer.unref?.();
    rechecks.set(timer, {due: Date.now() + HISTORY_AGAIN_MS, recheck});
  };
}

/** Within HISTORY_MS, or a failure. */
const bounded = <T>(work: Promise<T>) => Promise.race([work, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('history timed out')), HISTORY_MS).unref?.())]);
/** The visit times of an exact address in the browser's history. */
const visits = async (host: Pick<RenderHost, 'extensionApi'>, url: string): Promise<number[]> => {
  if (!host.extensionApi) return [];
  const found = await bounded(host.extensionApi('chrome.history.getVisits', [{url}])) as {visitTime?: number}[] | undefined;
  return (Array.isArray(found) ? found : []).map(visit => Number(visit.visitTime ?? 0));
};
/** A background search the person never saw leaves no history (with Sync on, it would reach their other devices). After the
 * tab closes, whatever the read ended in, only the addresses this tab showed (its own navigations, a challenge or consent
 * page only when it went there): the search address, unless the person had visited it before; any other, when every visit
 * to it is from this read. A search the person runs themselves meanwhile, even with the same words, is another address and
 * is untouched. */
async function forget(host: Pick<RenderHost, 'extensionApi'>, shown: ReadonlySet<string>, url: string, started: number, visitedBefore: boolean) {
  if (!host.extensionApi) return;
  const since = started - 1000;
  for (const address of shown) {
    if (address === url && visitedBefore) continue;
    const times = await visits(host, address);
    if (times.length === 1 && times[0]! >= since) await bounded(host.extensionApi('chrome.history.deleteUrl', [{url: address}]));
  }
}

/** How long a page read in the browser may take, a bot check's automatic pass included (Cloudflare's runs a few seconds). */
export const PAGE_WAIT_MS = 20_000;
const PAGE = `() => {
  const loaded = document.readyState === 'complete';
  const challenge = /^\\s*Just a moment/i.test(document.title) || !!document.querySelector('#challenge-form, #cf-challenge-running, script[src*="/cdn-cgi/challenge-platform/"]');
  return {url: location.href, loaded, challenge, ...loaded && !challenge ? {html: document.documentElement.outerHTML} : {}};
}`;
export type PageRead = {url: string; html: string; challenge: boolean; shown?: boolean};

/** webfetch's read of a page a plain fetch can't pass (a Cloudflare check): loaded where it renders, in a pooled background
 * agent tab of the chat's own browser, opened and closed for the read as a rendered search is. The browser usually passes the
 * check on its own; one that still needs a person is brought to the front for them when `showChallenge` says so, and that
 * tab is left open as theirs. */
export function readRenderedPage(host: RenderHost, url: string, {waitMs = PAGE_WAIT_MS, pollMs = RENDER_POLL_MS, showChallenge, permit, signal, maxConcurrentTabs}: {waitMs?: number; pollMs?: number;
  showChallenge?: (() => boolean) | undefined; permit?: ((url: string) => void) | undefined; signal?: AbortSignal | undefined; maxConcurrentTabs?: number | undefined} = {}): Promise<PageRead> {
  signal?.throwIfAborted();
  const pool = poolFor(host, maxConcurrentTabs);
  const own = new AbortController(), stop = () => own.abort(signal?.reason ?? new DOMException('The read was stopped.', 'AbortError'));
  signal?.addEventListener('abort', stop, {once: true});
  const entry = {stop, done: Promise.resolve() as Promise<unknown>};
  entry.done = readPageWithPool(host, pool, url, waitMs, pollMs, showChallenge, permit, own.signal).finally(() => {
    reading.delete(entry);
    signal?.removeEventListener('abort', stop);
  });
  reading.add(entry);
  return entry.done as Promise<PageRead>;
}

async function readPageWithPool(host: RenderHost, pool: HostTabPool, url: string, waitMs: number, pollMs: number, showChallenge: (() => boolean) | undefined, permit: ((url: string) => void) | undefined, signal: AbortSignal): Promise<PageRead> {
  const reused = await acquireSlot(pool, signal);
  const shown = new Set<string>([url]);
  let forgetRead: (shown: ReadonlySet<string>) => Promise<void> = async () => {};
  let unusedReused: PooledTab | undefined = reused;
  let targetId: string | undefined, session: string | undefined, handedOver = false, lastUrl = url, lastLoaderId: string | undefined;
  let tabHealthy = false;
  try {
    signal.throwIfAborted();
    forgetRead = await trackBackgroundRead(host, url);
    signal.throwIfAborted();
    const tabToReuse = unusedReused;
    unusedReused = undefined;
    const opened = await openOrReuseTab(host, tabToReuse, url, signal);
    targetId = opened.targetId;
    session = opened.session;
    const prevNorm = opened.previousUrl ? normalizeNavUrl(opened.previousUrl) : undefined;
    const wantNorm = normalizeNavUrl(url);
    const expectMove = prevNorm !== undefined && prevNorm !== wantNorm;
    let world: number | undefined, last: {url: string; loaded: boolean; challenge: boolean; html?: string} | undefined;
    for (const until = Date.now() + waitMs; ;) {
      signal.throwIfAborted();
      try {
        if (world === undefined) {
          const {frameTree} = await host.send('Page.getFrameTree', {}, session) as {frameTree: {frame: {id: string; loaderId?: string}}};
          lastLoaderId = frameTree.frame.loaderId;
          if (expectMove && opened.previousLoaderId && lastLoaderId === opened.previousLoaderId && Date.now() < until) {
            await pause(pollMs, signal);
            continue;
          }
          world = ((await host.send('Page.createIsolatedWorld', {frameId: frameTree.frame.id, worldName: 'aux-fetch'}, session)) as {executionContextId: number}).executionContextId;
        }
        const candidate = ((await host.send('Runtime.evaluate', {expression: `(${PAGE})()`, contextId: world, returnByValue: true}, session)) as {result?: {value?: typeof last}}).result?.value;
        if (candidate?.url && expectMove && normalizeNavUrl(candidate.url) === prevNorm) {
          world = undefined;
        } else {
          last = candidate;
          if (last?.url) {
            lastUrl = last.url;
            shown.add(last.url);
          }
        }
      } catch {
        // The check passing replaces the document: a new world next time.
        world = undefined;
      }
      if (last?.html !== undefined || Date.now() > until) break;
      await pause(pollMs, signal);
    }
    signal.throwIfAborted();
    if (last?.challenge && showChallenge?.()) handedOver = await host.controlTab({action: 'open', url: last.url, targetId}).then(() => true, () => false);
    if (last?.challenge) return {url: last.url, html: '', challenge: true, ...handedOver ? {shown: true} : {}};
    // Every address the page went through is one the chat may read, as each hop of a plain fetch is: a redirect to a
    // site the chat's rules keep it from reading never reaches it.
    const visited = await host.send('Page.getNavigationHistory', {}, session).catch(() => undefined) as {entries?: {url?: string}[]} | undefined;
    for (const entry of visited?.entries ?? []) if (entry.url) shown.add(entry.url);
    for (const address of shown) if (/^https?:/i.test(address)) permit?.(address);
    if (!last?.html) throw new Error(`${new URL(url).host} did not finish loading in the browser within ${Math.round(waitMs / 1000)} s.`);
    tabHealthy = true;
    return {url: last.url, html: last.html, challenge: false};
  } finally {
    const canReuse = tabHealthy && !handedOver && !signal.aborted && targetId !== undefined && session !== undefined;
    const reusableTab = canReuse ? {targetId: targetId!, session: session!, lastUrl, lastLoaderId} : unusedReused;
    const passedToWaiter = releaseSlot(pool, reusableTab);
    if (passedToWaiter) {
      await forgetRead(shown);
    } else if (handedOver) {
      if (session) await host.send('Target.detachFromTarget', {sessionId: session}).catch(() => undefined);
    } else if (unusedReused) {
      await closeTransientTab(host, unusedReused.targetId, unusedReused.session, shown, forgetRead);
    } else if (canReuse && host.keepResearchTab?.(targetId!, lastUrl)) {
      await host.send('Target.detachFromTarget', {sessionId: session}).catch(() => undefined);
      await forgetRead(shown);
    } else if (targetId) {
      await closeTransientTab(host, targetId, session, shown, forgetRead);
    } else {
      await forgetRead(shown);
    }
  }
}
