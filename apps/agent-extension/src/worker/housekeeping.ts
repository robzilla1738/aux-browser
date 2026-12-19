import type {Alarm} from './chrome.ts';
import type {Lease} from './lease.ts';

export const ALARMS = {
  keepalive: {name: 'extension-bridge:keepalive', periodInMinutes: 0.5},
  profileMetadata: {name: 'profile-metadata:daily', delayInMinutes: 1, periodInMinutes: 1440},
  historyCleanup: {name: 'extension-history-cleanup:daily', delayInMinutes: 1, periodInMinutes: 1440},
} as const;

type AlarmsApi = {get(name: string): Promise<Alarm | undefined>; create(name: string, info: {delayInMinutes?: number; periodInMinutes?: number}): Promise<void>};

/** Creates each alarm only if it is absent: a restarted worker must not reset a daily alarm's clock. */
export async function ensureAlarms(alarms: AlarmsApi, lease: Lease) {
  for (const {name, ...info} of Object.values(ALARMS)) if (!(await alarms.get(name))) await lease.physical('chrome-alarm', () => alarms.create(name, info));
}

// ---- History clean-up

export const HISTORY_LIMIT = 10_000;
export const BURST = {visits: 30, withinMs: 60_000, restMs: 5 * 60_000};

export type HistoryDeps = {
  extensionOrigin: string;
  search(query: {text: string; maxResults: number; startTime: number}): Promise<{url?: string}[]>;
  deleteUrl(details: {url: string}): Promise<void>;
  lease: Lease;
  now(): number;
};

export function createHistoryCleanup({extensionOrigin, search, deleteUrl, lease, now}: HistoryDeps) {
  // Per address: when it was lately visited, and when it last set off a clean-up. Counters only; a restart
  // starts the count again, which at worst delays a burst clean-up by a minute.
  const visits = new Map<string, number[]>();
  const cleanedAt = new Map<string, number>();

  /** Deletes the extension's own pages from browsing history; resolves with how many. */
  async function clean(): Promise<number> {
    const own = (await search({text: extensionOrigin, maxResults: HISTORY_LIMIT, startTime: 0})).map(entry => entry.url).filter(url => url?.startsWith(extensionOrigin));
    for (const url of own) await lease.physical('chrome-history-delete', () => deleteUrl({url: url!}));
    return own.length;
  }

  return {
    clean,
    /** chrome.history.onVisited: an address of the extension visited 30 times in a minute is cleaned at once. */
    async visited(url: string | undefined): Promise<number | undefined> {
      if (!url?.startsWith(extensionOrigin)) return undefined;
      const recent = [...(visits.get(url) ?? []), now()].filter(at => at > now() - BURST.withinMs);
      visits.set(url, recent);
      if (recent.length < BURST.visits || (cleanedAt.get(url) ?? -Infinity) > now() - BURST.restMs) return undefined;
      cleanedAt.set(url, now());
      visits.delete(url);
      return clean();
    },
  };
}

// ---- Profile metadata

export const METADATA_EVERY_MS = 7 * 24 * 3_600_000;
/** `{identity, lastSucceededAt}`; a value of any other shape is removed. */
export const METADATA_KEY = 'aux.profileMetadataSync.v2';

type Account = {id: number; mode?: string; authStatus?: string; userId?: string};

export type MetadataDeps = {
  ids(): Promise<{accountId: number; profileId: string}>;
  query(path: string, input: object): Promise<unknown>;
  mutate(path: string, input: object): Promise<unknown>;
  local: {get(key: string): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void>; remove(key: string): Promise<void>};
  lease: Lease;
  now(): number;
};

/** The daily alarm's work: sync at most once a week per profile, account and user; forget when the account is not a signed-in cloud one. */
export async function syncProfileMetadata({ids, query, mutate, local, lease, now}: MetadataDeps): Promise<'synced' | 'fresh' | 'not-cloud'> {
  const {accountId, profileId} = await ids();
  const account = (await query('accounts.get', {accountId})) as Account;
  if (account.mode !== 'cloud' || account.authStatus !== 'active' || !account.userId) {
    await lease.physical('chrome-local-remove', () => local.remove(METADATA_KEY));
    return 'not-cloud';
  }
  const identity = `${profileId}:${accountId}:${account.userId}`;
  const last = (await local.get(METADATA_KEY))[METADATA_KEY] as {identity?: unknown; lastSucceededAt?: unknown} | undefined;
  const isRecord = typeof last?.identity === 'string' && typeof last.lastSucceededAt === 'number';
  if (last !== undefined && !isRecord) await lease.physical('chrome-local-remove', () => local.remove(METADATA_KEY));
  if (isRecord && last.identity === identity && (last.lastSucceededAt as number) > now() - METADATA_EVERY_MS) return 'fresh';
  await lease.producer('profile-metadata-sync', {accountId}, input => mutate('accounts.syncProfileMetadata', input));
  await lease.physical('chrome-local-set', () => local.set({[METADATA_KEY]: {identity, lastSucceededAt: now()}}));
  return 'synced';
}
