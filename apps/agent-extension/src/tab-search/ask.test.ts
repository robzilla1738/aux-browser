import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {AuxChrome, Tab} from '../platform/chrome.ts';
import type {Daemon} from '../platform/daemon.ts';
import {commit} from './commit.ts';
import type {CommandContext} from './context.ts';
import type {ClosingItem} from './items.ts';
import {translator} from './strings.ts';

const english = translator(() => '');
const context = {success: true, generation: 'g1', mode: 'new-tab', windowId: 9, incognito: false} as CommandContext;
const item = {id: 'aux-ask-query', title: 'Ask Aux', kind: 'aux-ask-query', text: ' plan a trip '} as ClosingItem;
const CHAT = 'chrome-extension://self/aux-app.html#/u/4/tasks/chat_1/';

/** The bar's tools over a window whose active tab is `beside`; the daemon makes `session`, the host is on opening `latest`. */
function asked({beside = {id: 3, windowId: 9, index: 2, url: 'https://a.example/'} as Tab, session = {id: 'chat_1'} as unknown, models = [{id: 'm1'}] as unknown[], latest = 'g1', incognito = false} = {}) {
  const calls: unknown[][] = [];
  const record = (name: string, value?: unknown) => async (...args: unknown[]) => (calls.push([name, ...args]), value);
  const chrome = {
    runtime: {id: 'self', getURL: (path: string) => `chrome-extension://self/${path}`},
    tabs: {query: record('tabs.query', [beside]), create: record('tabs.create'), update: record('tabs.update')},
    debugger: {getTargets: async () => [{id: 'T3', type: 'page', tabId: 3}]},
    storage: {local: {get: async () => ({})}},
    auxBrowserPreferences: {commitCommand: record('commitCommand', {success: true}), getCommandContext: async () => ({success: true, generation: latest})},
  } as unknown as AuxChrome;
  const daemon = {binding: async () => ({accountId: 4, browserProfile: {profileId: 'P1'}}), query: async () => models, mutate: async (path: string, input: object) => (calls.push([path, input]), session)} as unknown as Daemon;
  const done = commit(item, {...context, incognito}, {chrome, text: english, copy: async () => {}, loadDaemon: async () => daemon, now: () => 5_000});
  return {calls, done};
}

test('Enter on Ask Aux makes a chat with the question on the default model, no page attached, and opens it beside the current tab', async () => {
  const {calls, done} = asked();
  await done;
  assert.deepEqual(calls, [
    ['tabs.query', {active: true, windowId: 9}],
    ['sessions.createAndPrompt', {
      accountId: 4,
      trigger: {type: 'user', source: 'command-bar'},
      runtimeConfig: {finalConfirm: true},
      browserBinding: {profileId: 'P1', browserMode: 'default', windowId: 9, anchorTargetId: 'T3'},
      message: [{role: 'user', content: 'plan a trip', timestamp: 5_000}],
    }],
    ['tabs.create', {url: CHAT, windowId: 9, openerTabId: 3, index: 3}],
  ], 'nothing goes to the host: the bar does not hand the question to the panel');
});

test('over a New Tab the chat takes its place', async () => {
  for (const url of ['chrome://newtab/', 'chrome-extension://self/newtab.html']) {
    const {calls, done} = asked({beside: {id: 3, windowId: 9, index: 2, url}});
    await done;
    assert.deepEqual(calls.at(-1), ['tabs.update', 3, {url: CHAT}]);
  }
});

test('from a private window the chat opens in a regular window and the private tab is left alone', async () => {
  for (const url of ['https://a.example/', 'chrome://newtab/']) {
    const {calls, done} = asked({beside: {id: 3, windowId: 9, index: 2, url, incognito: true} as Tab, incognito: true});
    await done;
    assert.equal((calls[1]![1] as {incognito?: boolean}).incognito, true, 'the chat itself is private');
    assert.deepEqual(calls.at(-1), ['tabs.create', {url: CHAT}]);
    assert.ok(!calls.some(([name]) => name === 'tabs.update'));
  }
});

test('nothing is asked with no model, after the bar was dismissed, or when the chat is not made', async () => {
  const cases: [NonNullable<Parameters<typeof asked>[0]>, RegExp][] = [
    [{models: []}, /Connect your provider in Settings > Models\./],
    [{latest: 'g2'}, /Command context expired; reopen the command bar/],
    [{session: null}, /The session response was unavailable/],
  ];
  for (const [given, error] of cases) {
    const {calls, done} = asked(given);
    await assert.rejects(done, error);
    assert.ok(!calls.some(([name]) => name === 'tabs.create' || name === 'tabs.update'), 'no tab opens');
    if (!('session' in given)) assert.ok(!calls.some(([name]) => name === 'sessions.createAndPrompt'), 'no chat is made');
  }
});
