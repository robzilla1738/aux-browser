import {FIRST_LISTS, firstLists, isAlreadyAdded} from '../platform/filter-lists.ts';
import type {Lease} from './lease.ts';

/** `{added, done}`: the addresses given so far, and whether nothing is left for the worker to do in this profile. */
export const FIRST_FILTERS_KEY = 'aux.adblock.firstLists.v1';
type Kept = {added: string[]; done: boolean};

/** The blocker's stored state is read as the profile starts; until then it answers nothing else. */
const LOAD = {tries: 40, everyMs: 250};
const BUSY: readonly (string | undefined)[] = ['queued', 'downloading', 'compiling'];

export type FilterApi = {
  getState(): Promise<{stateLoaded: boolean; enabled: boolean; networkAvailable?: boolean}>;
  getSubscriptions(): Promise<{id: string; url: string; status?: string; lastSuccessfulCheckMs?: number}[]>;
  getCustomRules(): Promise<{rules: string}>;
  addSubscription(options: {url: string; name: string}): Promise<unknown>;
  startSubscriptionUpdate(options: {ids: string[]}): Promise<unknown>;
};

export type FirstFiltersDeps = {
  adblock: FilterApi;
  local: {get(key: string): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void>};
  lease: Lease;
  wait(ms: number): Promise<void>;
};

/** One look at a start: `added` lists now, `retried` ones that never downloaded, `waiting` for those, `off`, or `done`. */
export async function giveFirstLists({adblock, local, lease, wait}: FirstFiltersDeps): Promise<'added' | 'retried' | 'waiting' | 'off' | 'done'> {
  const kept = (await local.get(FIRST_FILTERS_KEY))[FIRST_FILTERS_KEY] as Kept | undefined;
  if (kept?.done) return 'done';
  const remember = (next: Kept) => lease.physical('chrome-local-set', () => local.set({[FIRST_FILTERS_KEY]: next}));
  let state = await adblock.getState();
  for (let tries = 1; !state.stateLoaded && tries < LOAD.tries; tries++) {
    await wait(LOAD.everyMs);
    state = await adblock.getState();
  }
  if (!state.stateLoaded) throw new Error('The ad blocker’s state did not load.');
  const [subscriptions, {rules}] = await Promise.all([adblock.getSubscriptions(), adblock.getCustomRules()]);
  const given = kept?.added ?? [];
  // The first look: a blocker that is off, or that already has lists or rules, is its person's own, for good.
  if (!given.length && !firstLists({enabled: state.enabled, subscriptions, rules}).length) {
    await remember({added: [], done: true});
    return 'done';
  }
  if (!state.enabled) return 'off';
  const added = [...given];
  try {
    for (const list of FIRST_LISTS.filter(each => !given.includes(each.url))) {
      // The page may be adding the same lists (its turn-on rule); the browser keeps one of each address.
      await lease.physical('native-filter-list', () => adblock.addSubscription({url: list.url, name: list.title})).catch(failure => (isAlreadyAdded(failure) ? undefined : Promise.reject(failure)));
      added.push(list.url);
    }
  } finally {
    if (added.length > given.length) await remember({added, done: false});
  }
  if (added.length > given.length) return 'added';
  // Given at an earlier start: done once each one still in use has downloaded; one that has not is asked for again.
  const waiting = subscriptions.filter(list => given.includes(list.url) && !list.lastSuccessfulCheckMs);
  if (!waiting.length) {
    await remember({added, done: true});
    return 'done';
  }
  const idle = waiting.filter(list => !BUSY.includes(list.status));
  if (!idle.length || state.networkAvailable === false) return 'waiting';
  await lease.physical('native-filter-list', () => adblock.startSubscriptionUpdate({ids: idle.map(list => list.id)}));
  return 'retried';
}
