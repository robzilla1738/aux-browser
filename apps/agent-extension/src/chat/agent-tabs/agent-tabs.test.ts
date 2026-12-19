import assert from 'node:assert/strict';
import {test} from 'node:test';
import {bringForward, cardTitle, isOnScreenOf, closeTab, newestTab, openTab, playerAddress, renderState, shownTabs, tabTitle, type BrowserTabs, type ChatTab} from './agent-tabs.ts';

const tab = (id: string, more: Partial<ChatTab> = {}): ChatTab => ({id, sessionId: 'c1', ownership: 'owned', targetId: `T${id}`, url: `https://${id}.example/page#top`, createdAt: 1, ...more});

test('shown: owned tabs with a target and a real address, newest first', () => {
  const list = [tab('a', {createdAt: 1}), tab('b', {ownership: 'borrowed', createdAt: 5}), tab('c', {url: 'about:blank', createdAt: 6}), tab('d', {targetId: undefined, createdAt: 7}), tab('e', {url: ':', createdAt: 8}), tab('f', {createdAt: '2026-11-13T10:00:00Z'}), tab('g', {url: 'chrome://newtab/', createdAt: 3})];
  assert.deepEqual(shownTabs(list).map(each => each.id), ['f', 'g', 'a']);
  assert.equal(newestTab([tab('first'), tab('last')], 'c1')?.tab.id, 'last');
});

test("titles: the tab's own trimmed, else its full address, else Loading tab; the card's falls back to the host", () => {
  assert.deepEqual(
    [tabTitle(tab('a', {data: {title: '  Trains  '}})), tabTitle(tab('b', {url: 'chrome-extension://aux/main.html'})), tabTitle(tab('c')), tabTitle(tab('d', {url: 'not an address'})), tabTitle(tab('e', {url: ''}))],
    ['Trains', 'chrome-extension://aux/main.html', 'https://c.example/page#top', 'not an address', 'Loading tab'],
  );
  assert.deepEqual([cardTitle(tab('a', {data: {title: ' Fares '}})), cardTitle(tab('b'))], ['Fares', 'b.example']);
});

test("the card's tab: the chat's newest and how many more", () => {
  const list = [tab('a', {createdAt: 1}), tab('b', {createdAt: 2}), tab('x', {sessionId: 'other', createdAt: 9})];
  assert.deepEqual(newestTab(list, 'c1'), {tab: list[1], more: 1});
  assert.equal(newestTab([], 'c1'), undefined);
});

test("the player's address is Aux's own page with the parent origin, target and title, and the tone only when asked", () => {
  const getURL = (path: string) => `chrome-extension://aux${path}`;
  assert.equal(playerAddress(getURL, {parentOrigin: 'chrome-extension://aux', targetId: 'T1', title: 'A & B', wantsTone: true}), 'chrome-extension://aux/aux-tab-preview-player.html?parentOrigin=chrome-extension%3A%2F%2Faux&targetId=T1&title=A+%26+B&analyzeTopTone=1');
  assert.ok(!playerAddress(getURL, {parentOrigin: 'o', targetId: 'T1', title: 't', wantsTone: false}).includes('analyzeTopTone'));
  assert.deepEqual([renderState({type: 'aux.tab-preview.render-state', visible: true, topTone: 'dark'}), renderState({type: 'aux.tab-preview.render-state', visible: 1, topTone: 'blue'}), renderState({type: 'other'})], [{visible: true, topTone: 'dark'}, {visible: false, topTone: null}, undefined]);
});

function fakeTabs(state: {targets: Record<string, {tabId: number; windowId: number}>; windows: Record<number, {id: number; url?: string}[]>}, done: unknown[][], fails = false): BrowserTabs {
  return {
    tabOf: async targetId => (fails ? Promise.reject(new Error('no debugger')) : state.targets[targetId]),
    allTabs: async () => Object.entries(state.windows).flatMap(([windowId, tabs]) => tabs.map(each => ({...each, windowId: Number(windowId)}))),
    activate: async (tabId, windowId) => void done.push(['activate', tabId, windowId]),
    create: async (windowId, url) => void done.push(['create', windowId, url]),
    remove: async tabId => void done.push(['remove', tabId]),
  };
}

test("opening: the target's tab, else a tab at the address in any window (the chat's own first) ignoring the hash, else a new one in the chat's window; else the bridge; else a window", async () => {
  const done: unknown[][] = [];
  const state = {targets: {Ta: {tabId: 11, windowId: 3}}, windows: {3: [{id: 12, url: 'https://b.example/page#other'}], 5: [{id: 21, url: 'https://b.example/page'}, {id: 22, url: 'https://d.example/page'}]}};
  const actions = {tabs: fakeTabs(state, done), bridge: async (...call: unknown[]) => void done.push(call), open: (url: string) => void done.push(['window', url])};
  await openTab(actions, tab('a'), 3);
  await openTab(actions, tab('b'), 3);
  await openTab(actions, tab('c'), 3);
  await openTab(actions, tab('d'), 3);
  assert.deepEqual(done.splice(0), [['activate', 11, 3], ['activate', 12, 3], ['create', 3, 'https://c.example/page#top'], ['activate', 22, 5]]);
  await openTab({...actions, tabs: fakeTabs(state, done, true)}, tab('a'), 3);
  await openTab({open: actions.open, bridge: async () => Promise.reject(new Error('no bridge'))}, tab('a'), 3);
  assert.deepEqual(done, [['Aux.controlTab', {action: 'open', targetId: 'Ta', url: 'https://a.example/page#top'}], ['window', 'https://a.example/page#top']]);
});

test('closing: a borrowed tab only leaves the list; an owned one is closed by the tabs API, else the bridge; pressing the card brings a live tab forward', async () => {
  const done: unknown[][] = [];
  const state = {targets: {Ta: {tabId: 11, windowId: 3}}, windows: {}};
  const actions = {tabs: fakeTabs(state, done), bridge: async (...call: unknown[]) => void done.push(call), open() {}, removeFromList: async (each: ChatTab) => void done.push(['unlist', each.id])};
  await closeTab(actions, tab('b', {ownership: 'borrowed'}));
  await closeTab(actions, tab('a'));
  await closeTab(actions, tab('c'));
  assert.deepEqual(done.splice(0), [['unlist', 'b'], ['remove', 11], ['Aux.controlTab', {action: 'close', targetId: 'Tc', url: 'https://c.example/page#top'}]]);
  await bringForward(fakeTabs(state, done), tab('a'));
  await bringForward(fakeTabs(state, done), tab('gone'));
  assert.deepEqual(done, [['activate', 11, 3]]);
});

test('a preview streams only with a tenth of its box on screen, not on a sliver', () => {
  assert.deepEqual([isOnScreenOf([{intersectionRatio: 0.02}]), isOnScreenOf([{intersectionRatio: 0.1}]), isOnScreenOf([{intersectionRatio: 0.6}]), isOnScreenOf([])], [false, true, true, false]);
});
