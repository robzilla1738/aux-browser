import assert from 'node:assert/strict';
import {test} from 'node:test';
import {FIRST_LISTS} from '../platform/filter-lists.ts';
import {FIRST_FILTERS_KEY, giveFirstLists, type FilterApi} from './first-filters.ts';
import {createLease} from './lease.ts';
import {counter, fakeBrowser, fakeClock} from './testing/fakes.ts';
import {world} from './testing/world.ts';

const URLS = FIRST_LISTS.map(list => list.url);

type Listed = {id: string; url: string; name: string; status: string; lastSuccessfulCheckMs: number};

/** The browser's blocker, as filter_service.cc keeps it: one list of each address; a new one is queued for its download. */
function blocker(given: {enabled?: boolean; rules?: string; loadsAfter?: number; isOffline?: boolean} = {}) {
  const kept = {enabled: given.enabled ?? true, rules: given.rules ?? '', isOffline: given.isOffline ?? false, stateReads: 0, lists: [] as Listed[], updates: [] as string[][], refusing: undefined as string | undefined};
  const api: FilterApi = {
    getState: async () => ({stateLoaded: ++kept.stateReads > (given.loadsAfter ?? 0), enabled: kept.enabled, networkAvailable: !kept.isOffline}),
    getSubscriptions: async () => kept.lists.map(list => ({...list})),
    getCustomRules: async () => ({rules: kept.rules}),
    addSubscription: async ({url, name}) => {
      if (url === kept.refusing) throw new Error('Too many active update jobs');
      if (kept.lists.some(list => list.url === url)) throw new Error('Subscription already exists');
      kept.lists.push({id: `l${kept.lists.length + 1}`, url, name, status: 'queued', lastSuccessfulCheckMs: 0});
      return {updateJobId: 'job'};
    },
    startSubscriptionUpdate: async ({ids}) => {
      kept.updates.push(ids);
      for (const list of kept.lists) if (ids.includes(list.id)) list.status = 'queued';
      return {jobId: 'job'};
    },
  };
  return Object.assign(kept, {
    api,
    /** Every download under way ends: arrived, or failed where offline. */
    finish() {
      for (const list of kept.lists) if (list.status === 'queued') Object.assign(list, kept.isOffline ? {status: 'error'} : {status: 'idle', lastSuccessfulCheckMs: 1});
    },
  });
}

function profile(native = blocker()) {
  const browser = fakeBrowser();
  const clock = fakeClock();
  const {local} = browser.wake().chrome.storage;
  const lease = createLease({uuid: counter(), isServiceWorker: true});
  /** One start of the worker. */
  const start = async () => {
    const looking = giveFirstLists({adblock: native.api, local, lease, wait: ms => new Promise<void>(resolve => clock.timer(resolve, ms))});
    // A start that fails is the test's to look at, once the clock has run.
    looking.catch(() => {});
    await clock.advance(20_000);
    return looking;
  };
  return {native, browser, start, kept: () => browser.local[FIRST_FILTERS_KEY]};
}

test('a blocker that is on with no lists and no rules is given the first lists, in order, once: a later start does nothing more', async () => {
  const {native, start, kept} = profile();
  assert.equal(await start(), 'added');
  assert.deepEqual([native.lists.map(list => [list.url, list.name]), kept()], [FIRST_LISTS.map(list => [list.url, list.title]), {added: URLS, done: false}]);
  native.finish();
  assert.deepEqual([await start(), kept(), await start(), native.lists.length, native.updates], ['done', {added: URLS, done: true}, 'done', FIRST_LISTS.length, []]);
});

test('lists a person removes are never given again, whether before or after the worker has seen them arrive', async () => {
  const early = profile();
  await early.start();
  early.native.lists.length = 0;
  assert.deepEqual([await early.start(), await early.start(), early.native.lists], ['done', 'done', []]);

  const late = profile();
  await late.start();
  late.native.finish();
  await late.start();
  late.native.lists.splice(1);
  assert.deepEqual([await late.start(), late.native.lists.length], ['done', 1]);
});

test('a blocker its person already set up, or turned off, is left alone for good', async () => {
  for (const native of [blocker({rules: '||ads.example^'}), blocker({enabled: false}), Object.assign(blocker(), {lists: [{id: 'own', url: 'https://lists.example/own.txt', name: 'Own', status: 'idle', lastSuccessfulCheckMs: 1}]})]) {
    const {start, kept} = profile(native);
    const before = native.lists.length;
    assert.deepEqual([await start(), kept(), native.lists.length], ['done', {added: [], done: true}, before]);
    // Emptied and turned on later, it is still the person's own: the page's turn-on rule is what adds lists then.
    Object.assign(native, {enabled: true, rules: '', lists: []});
    assert.deepEqual([await start(), native.lists], ['done', []]);
  }
});

test('offline, the lists are added but do not arrive: not done, and the next start with a network asks for them again', async () => {
  const {native, start, kept} = profile(blocker({isOffline: true}));
  assert.equal(await start(), 'added');
  native.finish();
  assert.deepEqual([native.lists.map(list => list.status), await start(), native.updates, kept()], [URLS.map(() => 'error'), 'waiting', [], {added: URLS, done: false}], 'still offline: nothing is asked');
  native.isOffline = false;
  assert.deepEqual([await start(), native.updates], ['retried', [native.lists.map(list => list.id)]]);
  assert.equal(await start(), 'waiting', 'the downloads are under way');
  native.finish();
  assert.deepEqual([await start(), kept(), native.updates.length], ['done', {added: URLS, done: true}, 1]);
});

test('a start that stops part way keeps what it gave; the next gives the rest, and not again one removed meanwhile', async () => {
  const {native, start, kept} = profile();
  native.refusing = URLS[2];
  await assert.rejects(start(), /Too many active update jobs/);
  assert.deepEqual([native.lists.map(list => list.url), kept()], [URLS.slice(0, 2), {added: URLS.slice(0, 2), done: false}]);
  native.refusing = undefined;
  native.lists.shift();
  assert.deepEqual([await start(), native.lists.map(list => list.url), kept()], ['added', URLS.slice(1), {added: URLS, done: false}]);
});

test('lists the page is adding at the same moment are not doubled: the browser keeps one of each address', async () => {
  const {native, start} = profile();
  // Settings' own turn-on rule got the first two in between the worker's look and its adds.
  const read = native.api.getCustomRules;
  native.api.getCustomRules = async () => {
    for (const list of FIRST_LISTS.slice(0, 2)) await native.api.addSubscription({url: list.url, name: list.title});
    return read();
  };
  assert.deepEqual([await start(), native.lists.map(list => list.url)], ['added', URLS]);
});

test('the blocker’s state is waited for as the profile starts; one that never loads is not remembered as done', async () => {
  const slow = profile(blocker({loadsAfter: 3}));
  assert.deepEqual([await slow.start(), slow.native.lists.length], ['added', FIRST_LISTS.length]);
  const stuck = profile(blocker({loadsAfter: Infinity}));
  await assert.rejects(stuck.start(), /did not load/);
  assert.deepEqual([stuck.kept(), stuck.native.stateReads], [undefined, 40]);
});

test('the worker gives them as it starts, in a profile’s own worker only, and each lifetime looks once', async () => {
  const {browser, boot, warnings} = world();
  const native = blocker();
  browser.adblock = native.api;
  const first = boot();
  await first.worker.started;
  assert.deepEqual([native.lists.map(list => list.url), browser.local[FIRST_FILTERS_KEY], warnings], [URLS, {added: URLS, done: false}, []]);
  native.finish();
  first.kill();
  await boot().worker.started;
  assert.deepEqual([browser.local[FIRST_FILTERS_KEY], native.lists.length], [{added: URLS, done: true}, FIRST_LISTS.length]);

  const hidden = world();
  const untouched = blocker();
  Object.assign(hidden.browser, {adblock: untouched.api, isIncognito: true});
  await hidden.boot().worker.started;
  assert.deepEqual([untouched.lists, untouched.stateReads, hidden.browser.local[FIRST_FILTERS_KEY]], [[], 0, undefined]);
});
