import {lookup} from 'node:dns/promises';
import {isIP} from 'node:net';
import type {fetchCoordinator, FetchPolicy} from '../agent/ask-first/machines.ts';

type Coordinator = ReturnType<typeof fetchCoordinator>;
export interface LimitedPage {targetId: string; sessionId: string; ensureAttached?(): Promise<void>; url(): string; goto(url: string): Promise<unknown>}
export const NO_COORDINATOR = 'Site limits need the agent browser’s request coordinator.';

/** Host names as a URL reads them (punycode), lowercased, without scheme or path, once each. */
export function normaliseSites(list: readonly unknown[]): string[] {
  const sites = list.map(entry => {
    const raw = String(entry).trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?#].*$/, '').replace(/^\[|\]$/g, '');
    if (!raw) throw new Error('allowSites takes a list of sites, such as ["example.com"].');
    if (isIP(raw)) return raw;
    try {
      return new URL(`http://${raw.replace(/:\d+$/, '')}`).hostname;
    } catch {
      throw new Error(`"${String(entry)}" is not a site.`);
    }
  });
  return [...new Set(sites)];
}

const v4 = (address: string) => address.split('.').map(Number);
/** 10/8, 172.16/12, 192.168/16, 127/8, 169.254/16, 100.64/10, 0/8; IPv6 loopback, unspecified, unique local, link-local, and mapped IPv4. */
export function isPrivateAddress(address: string): boolean {
  const plain = address.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(plain) === 4) {
    const [a = 0, b = 0] = v4(plain);
    return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  if (isIP(plain) !== 6) return false;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(plain);
  if (mapped) return isPrivateAddress(mapped[1]!);
  return plain === '::1' || plain === '::' || /^f[cd]/.test(plain) || /^fe[89ab]/.test(plain);
}
const isLocalName = (host: string) => host === 'localhost' || host.endsWith('.localhost');

export type Resolve = (host: string) => Promise<string[]>;
const resolveHost: Resolve = async host => (await lookup(host, {all: true})).map(entry => entry.address);

/** Why a document is refused under `sites`, or undefined when it may load (8, "A document is refused"). */
export async function refusal(address: string, sites: readonly string[], resolve: Resolve = resolveHost): Promise<string | undefined> {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  const listed = `(${sites.join(', ')})`;
  if (url.protocol === 'file:') return `files on this Mac aren't one of this task's sites ${listed}`;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!sites.some(site => host === site || host.endsWith(`.${site}`))) return `${host} isn't one of this task's sites ${listed}`;
  // A named loopback, localhost or private address is allowed; a public name may not lead to one.
  if (sites.includes(host) && (isIP(host) || isLocalName(host))) return undefined;
  const addresses = isIP(host) ? [host] : isLocalName(host) ? ['127.0.0.1'] : await resolve(host).catch(() => []);
  if (addresses.some(isPrivateAddress) && !addresses.every(item => sites.includes(item))) return `${host} resolves to a private address`;
  return undefined;
}

export interface SiteHost {
  /** The task's tabs now. */
  tabs(): LimitedPage[];
  coordinator(): Coordinator | undefined;
  /** Whether the chat has Ask first on, and its card for the current page. */
  asksFirst?(): boolean;
  confirm?(request: {reason: string; sites: string[] | null}): Promise<boolean>;
  resolve?: Resolve;
}

/** The task's site limits: `allowSites`, the check before a tab opens, and putting a new tab under the limits. */
export function createSiteLimits(host: SiteHost) {
  let sites: string[] | null = null;
  const holds = new Map<string, {sessionId: string; free: () => Promise<void>}>();
  const policy: FetchPolicy = {name: 'sites', types: new Set(['Document']),
    judge: async event => sites && await refusal(event.request.url, sites, host.resolve) ? 'fail' : 'continue'};
  async function forget(targetId: string) {
    const previous = holds.get(targetId);
    holds.delete(targetId);
    await previous?.free().catch(() => undefined);
  }
  async function limit(page: LimitedPage, forbidden: 'blank' | 'refuse' = 'blank') {
    if (!sites) return;
    await page.ensureAttached?.();
    const sessionId = page.sessionId;
    const previous = holds.get(page.targetId);
    if (previous?.sessionId === sessionId) return;
    const coordinator = host.coordinator();
    if (!coordinator) throw new Error(NO_COORDINATOR);
    if (previous) await forget(page.targetId);
    holds.set(page.targetId, {sessionId, free: await coordinator.hold(sessionId, policy)});
    const why = await refusal(page.url(), sites, host.resolve);
    if (!why) return;
    if (forbidden === 'refuse') throw new Error(`Not attached: ${why}.`);
    await page.goto('about:blank').catch(() => undefined);
  }
  async function release() {
    const all = [...holds.values()];
    holds.clear();
    await Promise.all(all.map(({free}) => free().catch(() => undefined)));
  }
  return {
    get sites() {
      return sites;
    },
    /** `allowSites(list)`: limits, widened or narrowed, or lifted with null. */
    async allowSites(list: readonly unknown[] | null) {
      const next = list === null || list === undefined ? null : normaliseSites(Array.isArray(list) ? list : [list]);
      if (next && !next.length) throw new Error('allowSites takes a list of sites, such as ["example.com"]; allowSites(null) lifts the limit.');
      if (!host.coordinator()) throw new Error(NO_COORDINATOR);
      // Widening or lifting asks under Ask first; narrowing and the first limits don't.
      const added = sites && next ? next.filter(site => !sites!.includes(site)) : [];
      if (sites && host.asksFirst?.() && (!next || added.length)) {
        const reason = next ? `This lets this task reach ${added.join(', ')}.` : 'This lifts the sites this task is limited to.';
        if (!await host.confirm?.({reason, sites: next})) throw new Error('The site change was not allowed.');
      }
      sites = next;
      if (!sites) {
        await release();
        return {sites: null};
      }
      for (const page of host.tabs()) await limit(page);
      return {sites: [...sites]};
    },
    /** Before a tab opens: refused under limits. */
    async checkOpen(url: string) {
      if (!sites) return;
      const why = await refusal(String(url || 'about:blank'), sites, host.resolve);
      if (why) throw new Error(`Not opened: ${why}. allowSites() sets this task's sites.`);
    },
    /** A tab opened under limits is put under them. */
    limitOpened: limit,
    /** Whether a Fetch site-limit hold is active on `targetId`. */
    hasHold: (targetId: string) => holds.has(targetId),
    /** A closed tab's hold is let go. */
    forget,
    release,
  };
}
