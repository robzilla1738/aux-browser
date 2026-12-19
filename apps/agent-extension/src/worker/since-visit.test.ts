import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {PageBlock} from './since-visit-diff.ts';
import {createSinceVisit, readingTab, sinceVisitRequest, type SinceVisitState} from './since-visit.ts';
import {createSnapshots, snapshotKey, type SnapshotBackend, type SnapshotEntry} from './since-visit-store.ts';

function memoryBackend() {
  const entries = new Map<string, SnapshotEntry>();
  const pages = new Map<string, Uint32Array>();
  const backend: SnapshotBackend = {
    entries: async () => [...entries.values()],
    read: async key => pages.get(key),
    write: async (entry, data) => void (entries.set(entry.key, entry), pages.set(entry.key, data)),
    remove: async keys => keys.forEach(key => (entries.delete(key), pages.delete(key))),
  };
  return {backend, pages};
}

const URL_A = 'https://news.example/front';
const blocks = (...texts: string[]): PageBlock[] => texts.map(text => ({kind: 'text', text}));
const FRONT = blocks('Rust 2.0 is out with a new borrow checker', 'Local bakery wins the regional bread prize', 'City council approves the new bike lanes');

function setup({on = new Set([1]), hosts = ['news.example'], urls = {1: URL_A, 2: URL_A} as Record<number, string>} = {}) {
  const {backend, pages} = memoryBackend();
  let time = 0;
  const snapshots = createSnapshots(backend, {now: () => ++time});
  const reported: Array<[number, SinceVisitState]> = [];
  const sent: Array<[number, object]> = [];
  let answer: unknown = {ok: true};
  const sinceVisit = createSinceVisit({
    snapshots,
    tracked: async tabId => on.has(tabId),
    sites: async () => hosts,
    report: async (tabId, state) => void reported.push([tabId, state]),
    send: async (tabId, message) => (sent.push([tabId, message]), answer),
    tabs: async () => Object.keys(urls).map(id => ({id: Number(id), url: urls[Number(id)]})),
    tabUrl: async tabId => urls[tabId],
  });
  return {sinceVisit, pages, reported, sent, on, snapshots, answers: (next: unknown) => void (answer = next)};
}

test('the first visit is the baseline; the next shows only what changed', async () => {
  const {sinceVisit, pages, reported} = setup();
  assert.deepEqual(await sinceVisit.visit(1, URL_A, FRONT), {changes: [], groups: 0, removed: 0, replaced: false});
  assert.equal(pages.size, 1);
  const later = [{kind: 'heading' as const, text: 'Storm warning for the coast tonight'}, ...FRONT];
  const diff = await sinceVisit.visit(1, URL_A, later);
  assert.ok('changes' in diff);
  assert.deepEqual(diff.changes.map(change => [change.index, change.kind]), [[0, 'added']]);
  // The pill hears of them from the page once it holds them, never before it could show them.
  assert.deepEqual(reported, []);
});

test('looking moves the baseline, so the same changes do not show twice', async () => {
  const {sinceVisit} = setup();
  await sinceVisit.visit(1, URL_A, FRONT);
  const later = blocks('Storm warning for the coast tonight', ...FRONT.map(block => block.text));
  await sinceVisit.seen(1, URL_A, later);
  const again = await sinceVisit.visit(1, URL_A, later);
  assert.ok('changes' in again && again.changes.length === 0);
});

test('a page that read as nothing does not replace the last reading', async () => {
  const {sinceVisit} = setup();
  await sinceVisit.visit(1, URL_A, FRONT);
  await sinceVisit.seen(1, URL_A, []);
  const again = await sinceVisit.visit(1, URL_A, FRONT);
  assert.ok('changes' in again && again.changes.length === 0 && !again.replaced);
});

test('an untracked tab neither reads nor keeps anything', async () => {
  const {sinceVisit, pages} = setup();
  assert.deepEqual(await sinceVisit.visit(2, URL_A, FRONT), {tracked: false});
  await sinceVisit.seen(2, URL_A, FRONT);
  assert.equal(pages.size, 0);
});

test('loads of tracked tabs start tracking; untracked loads send nothing', async () => {
  const {sinceVisit, sent} = setup();
  await sinceVisit.consider(1);
  await sinceVisit.consider(2);
  assert.deepEqual(sent, [[1, {type: 'since-visit:track'}]]);
});

test('consider with a url skips native tracked() IPC for non-http URLs and non-opted-in hosts, and follows site-on/site-off live', async () => {
  let trackedCalls = 0;
  let sitesCalls = 0;
  const optedIn = new Set<string>();
  const sent: Array<[number, object]> = [];
  const sinceVisit = createSinceVisit({
    snapshots: createSnapshots(memoryBackend().backend),
    tracked: async () => (trackedCalls++, true),
    sites: async () => (sitesCalls++, [...optedIn]),
    report: async () => {},
    send: async (tabId, message) => (sent.push([tabId, message]), {ok: true}),
    tabs: async () => [{id: 1, url: 'https://news.example/front'}],
    tabUrl: async () => 'https://news.example/front',
  });
  await sinceVisit.sweep();
  assert.equal(sitesCalls, 1);

  // Ordinary pages and browser/extension URLs skip tracked() completely when no sites are opted in.
  await sinceVisit.consider(1, 'chrome://settings/');
  await sinceVisit.consider(1, 'about:blank');
  await sinceVisit.consider(1, 'https://news.example/front');
  await sinceVisit.consider(2, 'https://other.example/page');
  assert.equal(trackedCalls, 0);
  assert.equal(sitesCalls, 1, 'cached host set avoids repeated getSinceVisitSites() calls');
  assert.deepEqual(sent, []);

  // Switching a site on updates the cached host set immediately.
  optedIn.add('news.example');
  await sinceVisit.request({kind: 'site-on', host: 'news.example'});
  assert.equal(sent.length, 1);
  const callsAfterOn = trackedCalls;
  await sinceVisit.consider(1, 'https://news.example/article');
  assert.equal(trackedCalls, callsAfterOn + 1, 'opted-in host checks tracked() and tracks');
  await sinceVisit.consider(2, 'https://other.example/page');
  assert.equal(trackedCalls, callsAfterOn + 1, 'other hosts still skip tracked()');

  // Switching the site off stops tracked() calls again immediately.
  optedIn.delete('news.example');
  await sinceVisit.request({kind: 'site-off', host: 'news.example'});
  await sinceVisit.consider(1, 'https://news.example/article');
  assert.equal(trackedCalls, callsAfterOn + 1);
});

test('a tracked tab whose content script is not ready yet retries delivery until core.js attaches, without untracked pages messaging the worker', async () => {
  const {backend} = memoryBackend();
  const snapshots = createSnapshots(backend);
  const delays: number[] = [];
  let ready = false;
  let attempts = 0;
  const sinceVisit = createSinceVisit({
    snapshots,
    tracked: async tabId => tabId === 1,
    sites: async () => ['news.example'],
    report: async () => {},
    send: async () => {
      attempts++;
      if (!ready) throw new Error('Receiving end does not exist.');
      return {ok: true};
    },
    tabs: async () => [{id: 1, url: URL_A}],
    tabUrl: async () => URL_A,
    wait: async ms => {
      delays.push(ms);
      if (delays.length === 2) ready = true;
    },
  });
  await sinceVisit.consider(1);
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [50, 150]);

  // Turning the site off cancels any in-flight retry immediately.
  let releaseWait!: () => void;
  let trackedTab = true;
  let cancelledAttempts = 0;
  const cancelling = createSinceVisit({
    snapshots: createSnapshots(memoryBackend().backend),
    tracked: async () => trackedTab,
    sites: async () => [],
    report: async () => {},
    send: async (_tabId, message) => {
      if ((message as {type: string}).type === 'since-visit:track') {
        cancelledAttempts++;
        throw new Error('Receiving end does not exist.');
      }
      return {ok: true};
    },
    tabs: async () => [{id: 1, url: URL_A}],
    tabUrl: async () => URL_A,
    wait: () => new Promise<void>(resolve => { releaseWait = resolve; }),
  });
  const pending = cancelling.consider(1);
  await new Promise(resolve => setImmediate(resolve));
  trackedTab = false;
  await cancelling.request({kind: 'site-off', host: 'news.example'});
  releaseWait();
  await pending;
  assert.equal(cancelledAttempts, 1, 'site-off stops pending fast-reload retries');
});

test('a site switched on starts its open tabs; switched off, they stop, their pills go, and so do all its readings', async () => {
  const urls = {1: URL_A, 2: 'https://news.example/world', 3: 'https://other.example/'};
  const {sinceVisit, pages, on, sent, reported, snapshots} = setup({on: new Set([1, 2, 3]), urls});
  await sinceVisit.visit(1, URL_A, FRONT);
  await sinceVisit.visit(2, urls[2], FRONT);
  await sinceVisit.visit(3, urls[3], FRONT);
  await snapshots.write('https://news.example/closed-page', Uint32Array.of(1, 0));
  sent.length = 0;
  await sinceVisit.request({kind: 'site-on', host: 'news.example'});
  assert.deepEqual(sent, [[1, {type: 'since-visit:track'}], [2, {type: 'since-visit:track'}]]);
  sent.length = 0;
  on.delete(1);
  on.delete(2);
  await sinceVisit.request({kind: 'site-off', host: 'news.example'});
  assert.deepEqual(sent, [[1, {type: 'since-visit:untrack'}], [2, {type: 'since-visit:untrack'}]]);
  assert.deepEqual(reported, [[1, {changes: 0, active: false, current: 0, url: URL_A}], [2, {changes: 0, active: false, current: 0, url: urls[2]}]]);
  assert.deepEqual([...pages.keys()], ['https://other.example/']);
});

test('Since last visit switched off in Settings › Experiments stops the pages of sites switched on and takes their pills away, keeping their readings; back on, they start again', async () => {
  const urls = {1: URL_A, 2: 'https://other.example/'};
  const {sinceVisit, pages, on, sent, reported} = setup({on: new Set([1, 2]), urls});
  await sinceVisit.visit(1, URL_A, FRONT);
  sent.length = 0;
  // `tracked` answers by the switch too (worker/main.ts), so a page switched off reads as not tracked.
  on.clear();
  await sinceVisit.switched(false);
  assert.deepEqual([sent, reported], [[[1, {type: 'since-visit:untrack'}]], [[1, {changes: 0, active: false, current: 0, url: URL_A}]]]);
  assert.deepEqual([...pages.keys()], [URL_A]);
  assert.deepEqual(await sinceVisit.visit(1, URL_A, FRONT), {tracked: false});
  sent.length = 0;
  on.add(1).add(2);
  await sinceVisit.switched(true);
  assert.deepEqual(sent, [[1, {type: 'since-visit:track'}]]);
});

test('readings of sites not switched on are swept, such as pinned tabs\' from before tracking was opt-in', async () => {
  const {sinceVisit, pages, snapshots} = setup({hosts: ['news.example']});
  await snapshots.write('https://x.com/home', Uint32Array.of(1, 0));
  await snapshots.write('https://mail.google.com/mail/u/0/', Uint32Array.of(1, 0));
  await snapshots.write(URL_A, Uint32Array.of(1, 0));
  await sinceVisit.sweep();
  assert.deepEqual([...pages.keys()], [URL_A]);
});

test('commands from the pill reach the page; a page that cannot answer clears the pill', async () => {
  const {sinceVisit, sent, reported, answers} = setup();
  await sinceVisit.request({tabId: 1, kind: 'toggle', accent: '#3b82f6'});
  assert.deepEqual(sent.at(-1), [1, {type: 'since-visit:command', command: 'toggle', accent: '#3b82f6'}]);
  assert.equal(reported.length, 0);
  answers({ok: false});
  await sinceVisit.request({tabId: 1, kind: 'next'});
  assert.deepEqual(reported.at(-1), [1, {changes: 0, active: false, current: 0, url: URL_A}]);
});

test('clearing history clears what it names, or everything', async () => {
  const {sinceVisit, pages} = setup({on: new Set([1, 2]), urls: {1: URL_A, 2: 'https://b.example/'}});
  await sinceVisit.visit(1, URL_A, FRONT);
  await sinceVisit.visit(2, 'https://b.example/', FRONT);
  await sinceVisit.historyRemoved({allHistory: false, urls: [`${URL_A}#top`]});
  assert.deepEqual([...pages.keys()], ['https://b.example/']);
  await sinceVisit.historyRemoved({allHistory: true});
  assert.equal(pages.size, 0);
});

test('one page is one key: fragments and tracking parameters do not split it; other schemes are not kept', () => {
  assert.equal(snapshotKey('https://a.example/p?b=2&utm_source=x&a=1#c'), 'https://a.example/p?a=1&b=2');
  assert.equal(snapshotKey('https://a.example/p?fbclid=1'), 'https://a.example/p');
  assert.equal(snapshotKey('chrome://settings/'), null);
  assert.equal(snapshotKey('file:///Users/me/a.html'), null);
});

test('deleting history by time forgets the readings taken then, even of pages also visited before', async () => {
  const urls = {1: URL_A, 2: 'https://b.example/', 3: 'https://c.example/'};
  const {sinceVisit, pages} = setup({on: new Set([1, 2, 3]), urls});
  // The clock ticks once per write: A is read at 1, B at 2, C at 3, then A again at 4.
  for (const tabId of [1, 2, 3]) await sinceVisit.visit(tabId, urls[tabId as 1 | 2 | 3], FRONT);
  await sinceVisit.seen(1, URL_A, FRONT);
  await sinceVisit.request({kind: 'history-deleted', begin: 3, end: 5});
  assert.deepEqual([...pages.keys()], ['https://b.example/']);
});

test('deleting one page\'s visits by time forgets only that page\'s reading, by its page key', async () => {
  const urls = {1: URL_A, 2: 'https://b.example/'};
  const {sinceVisit, pages} = setup({on: new Set([1, 2]), urls});
  await sinceVisit.visit(1, URL_A, FRONT);
  await sinceVisit.visit(2, urls[2], FRONT);
  await sinceVisit.request({kind: 'history-deleted', begin: 0, end: 10, urls: [`${URL_A}?utm_source=mail`]});
  assert.deepEqual([...pages.keys()], ['https://b.example/']);
  await sinceVisit.request({kind: 'history-deleted', begin: 10, end: 20});
  assert.deepEqual([...pages.keys()], ['https://b.example/']);
});

test('the browser\'s requests: a deletion without a start or end is open on that side', () => {
  assert.deepEqual(sinceVisitRequest({kind: 'history-deleted', begin: 5}), {kind: 'history-deleted', begin: 5, end: Infinity});
  assert.deepEqual(sinceVisitRequest({kind: 'history-deleted', urls: ['https://a.example/']}), {kind: 'history-deleted', begin: -Infinity, end: Infinity, urls: ['https://a.example/']});
  assert.deepEqual(sinceVisitRequest({kind: 'next', tabId: 4}), {kind: 'next', tabId: 4});
  assert.deepEqual(sinceVisitRequest({kind: 'site-off', host: 'a.example'}), {kind: 'site-off', host: 'a.example'});
  assert.equal(sinceVisitRequest({kind: 'toggle'}), undefined);
  assert.equal(sinceVisitRequest({kind: 'unknown'}), undefined);
});

test('the store keeps every reading: nothing is dropped for its count or size', async () => {
  const {backend, pages} = memoryBackend();
  const store = createSnapshots(backend);
  const big = new Uint32Array(1 << 20);
  for (let page = 0; page < 6000; page++) await store.write(`https://a.example/${page}`, page < 80 ? big : Uint32Array.of(1, 0));
  assert.equal(pages.size, 6000);
  assert.ok(await store.read('https://a.example/0'));
});

test('only a web page\'s top frame speaks for its tab: never a private window, a subframe or Aux\'s own page', () => {
  const tab = {id: 7, windowId: 1};
  assert.equal(readingTab({tab, frameId: 0}, false), 7);
  assert.equal(readingTab({tab: {...tab, incognito: true}, frameId: 0}, false), undefined);
  assert.equal(readingTab({tab, frameId: 3}, false), undefined);
  assert.equal(readingTab({tab, frameId: 0}, true), undefined);
  assert.equal(readingTab({frameId: 0}, false), undefined);
});
