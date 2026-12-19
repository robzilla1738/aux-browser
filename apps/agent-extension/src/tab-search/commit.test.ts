import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {AuxChrome} from '../platform/chrome.ts';
import {commit, opensInGhost} from './commit.ts';
import type {CommandContext} from './context.ts';
import type {ClosingItem} from './items.ts';
import {translator} from './strings.ts';

const english = translator(() => '');
const context = {success: true, generation: 'g1', organization: {ownerGeneration: 'o1', revision: '7'}} as CommandContext;

/** A chrome that records every call and answers host calls with `reply`. */
function recorder(reply: object = {success: true}, latestGeneration = 'g1', openTabs: object[] = []) {
  const calls: unknown[][] = [];
  const answer = (name: string, value: unknown = reply) => async (...args: unknown[]) => (calls.push([name, ...args]), value);
  const chrome = {
    runtime: {getURL: (path: string) => `chrome-extension://self/${path}`},
    tabs: {create: answer('tabs.create'), sendMessage: answer('tabs.sendMessage'), update: answer('tabs.update'), query: async () => openTabs},
    windows: {update: answer('windows.update')},
    sessions: {restore: answer('sessions.restore')},
    management: {launchApp: answer('management.launchApp'), launchExtension: answer('management.launchExtension')},
    auxBrowserPreferences: {
      commitCommand: answer('commitCommand'),
      getCommandContext: async () => ({success: true, generation: latestGeneration}),
      togglePictureInPicture: answer('togglePictureInPicture'),
      openDeveloperTools: answer('openDeveloperTools'),
      openExtensionManager: answer('openExtensionManager'),
    },
  } as unknown as AuxChrome;
  return {chrome, calls};
}

const item = (fields: object) => ({id: 'i', title: 't', ...fields}) as ClosingItem;
const tools = (given: ReturnType<typeof recorder>) => ({chrome: given.chrome, text: english, copy: async (text: string) => void given.calls.push(['copy', text]), loadDaemon: async () => assert.fail('no daemon needed'), now: () => 1_000});
const sent = async (fields: object, given = recorder()) => (await commit(item(fields), context, tools(given)), given.calls);

test('each kind sends the host its request with the generation', async () => {
  assert.deepEqual(await sent({kind: 'aux-navigate', text: 'example.com'}), [['commitCommand', {generation: 'g1', kind: 'navigate', text: 'example.com'}]]);
  assert.deepEqual(await sent({kind: 'history', url: 'https://a.example/'}), [['commitCommand', {generation: 'g1', kind: 'navigate', text: 'https://a.example/'}]]);
  // The text goes as typed: the host classifies it as the address field does, an extension's page included.
  assert.deepEqual(await sent({kind: 'aux-navigate', text: 'chrome-extension://x/popup.html'}), [['commitCommand', {generation: 'g1', kind: 'navigate', text: 'chrome-extension://x/popup.html'}]]);
  assert.deepEqual(await sent({kind: 'open-tab', tabId: 4}), [['commitCommand', {generation: 'g1', kind: 'activate-tab', tabId: 4}]]);
  assert.deepEqual(await sent({kind: 'aux-command', commandId: 34132}), [['commitCommand', {generation: 'g1', kind: 'command', commandId: 34132}]]);
  assert.deepEqual(await sent({kind: 'aux-new-blank-tab'}), [['commitCommand', {generation: 'g1', kind: 'new-blank-tab'}]]);
  assert.deepEqual(await sent({kind: 'aux-logical-tab', logicalId: 'L1'}), [['commitCommand', {generation: 'g1', kind: 'activate-logical-tab', id: 'L1', organizationOwner: 'o1', organizationRevision: '7'}]]);
  assert.deepEqual(await sent({kind: 'aux-space', spaceId: 'work'}), [['commitCommand', {generation: 'g1', kind: 'select-space', id: 'work', organizationOwner: 'o1', organizationRevision: '7'}]]);
  assert.deepEqual(await sent({kind: 'aux-pip'}), [['togglePictureInPicture', {generation: 'g1'}]]);
  assert.deepEqual(await sent({kind: 'aux-developer-tools'}), [['openDeveloperTools', {generation: 'g1'}]]);
  assert.deepEqual(await sent({kind: 'aux-developer-extensions'}), [['openExtensionManager', {generation: 'g1'}]]);
  assert.deepEqual(await sent({kind: 'aux-settings', url: 'main.html#/settings/general'}), [['tabs.create', {url: 'chrome-extension://self/main.html#/settings/general'}]]);
});

test('a Ghost goes with an address, search or page the host may open in one, and with nothing else', async () => {
  const ghostly = {...context, ghostAvailable: true} as CommandContext;
  const asGhost = async (fields: object, at = ghostly) => {
    const given = recorder();
    await commit(item(fields), at, tools(given), true);
    return given.calls;
  };
  assert.deepEqual(await asGhost({kind: 'aux-navigate', text: 'example.com'}), [['commitCommand', {generation: 'g1', kind: 'navigate', text: 'example.com', ghost: true}]]);
  for (const kind of ['bookmark', 'history', 'memory'] as const)
    assert.deepEqual(await asGhost({kind, url: 'https://a.example/'}), [['commitCommand', {generation: 'g1', kind: 'navigate', text: 'https://a.example/', ghost: true}]]);
  assert.deepEqual(await asGhost({kind: 'open-tab', tabId: 4}), [['commitCommand', {generation: 'g1', kind: 'activate-tab', tabId: 4}]]);
  // A host that offers no Ghost here gets a plain open.
  assert.deepEqual(await asGhost({kind: 'aux-navigate', text: 'example.com'}, context), [['commitCommand', {generation: 'g1', kind: 'navigate', text: 'example.com'}]]);
  assert.deepEqual([opensInGhost(item({kind: 'history'})), opensInGhost(item({kind: 'open-tab'})), opensInGhost(undefined)], [true, false, false]);
});

test("a host refusal throws the host's words, or the fallback", async () => {
  await assert.rejects(sent({kind: 'open-tab', tabId: 4}, recorder({success: false, error: 'Not in this window'})), /^Error: Not in this window$/);
  await assert.rejects(sent({kind: 'open-tab', tabId: 4}, recorder({success: false})), /Command was not completed/);
  await assert.rejects(commit(item({kind: 'aux-space', spaceId: 'work'}), {...context, organization: undefined}, tools(recorder())), /Organization context expired/);
});

test('reopening a tab or opening an extension first checks the opening is still the same', async () => {
  assert.deepEqual(await sent({kind: 'recently-closed', restoreSessionId: 's1'}), [['sessions.restore', 's1']]);
  assert.deepEqual(await sent({kind: 'extension', extensionId: 'x', isApp: true}), [['management.launchApp', 'x']]);
  assert.deepEqual(await sent({kind: 'extension', extensionId: 'x', isApp: false}), [['management.launchExtension', 'x']]);
  const reopened = recorder({success: true}, 'g2');
  await assert.rejects(sent({kind: 'recently-closed', restoreSessionId: 's1'}, reopened), /Command context expired; reopen the command bar/);
  assert.deepEqual(reopened.calls, []);
});

test('an extension opens by its popup page where the browser cannot launch it', async () => {
  const given = recorder();
  delete given.chrome.management.launchExtension;
  assert.deepEqual(await sent({kind: 'extension', extensionId: 'x', isApp: false}, given), [['tabs.create', {url: 'chrome-extension://x/popup.html'}]]);
});

test('an answer is copied', async () => {
  assert.deepEqual(await sent({kind: 'aux-answer', text: '42'}), [['copy', '42']]);
});

test('a chat opens in the tab already showing it, else in a new tab, and only in the same opening', async () => {
  const url = 'chrome-extension://self/main.html#/u/4/tasks/a';
  const showing = recorder({success: true}, 'g1', [{id: 3, windowId: 2, url: `${url}x`}, {id: 5, windowId: 8, url: `${url}?panel=1`}]);
  assert.deepEqual(await sent({kind: 'chat', url}, showing), [['tabs.update', 5, {active: true}], ['windows.update', 8, {focused: true}]]);
  assert.deepEqual(await sent({kind: 'chat', url}), [['tabs.create', {url}]]);
  await assert.rejects(sent({kind: 'chat', url}, recorder({success: true}, 'g2')), /Command context expired/);
});

test('a loaded logical tab uses its native identity only in its originating window', async () => {
  const given = recorder();
  const tab = item({kind: 'aux-logical-tab', logicalId: 'L1', nativeTabId: 7});
  await commit(tab, {...context, windowTabIds: [7]}, tools(given));
  await commit(tab, {...context, windowTabIds: [8]}, tools(given));
  assert.deepEqual(given.calls.map(call => call[1]), [
    {generation: 'g1', kind: 'activate-tab', tabId: 7},
    {generation: 'g1', kind: 'activate-logical-tab', id: 'L1', organizationOwner: 'o1', organizationRevision: '7'},
  ]);
});

test('opening tabs via chrome.tabs.create targets the originating window when non-incognito and omits windowId in incognito', async () => {
  const inWindow = {...context, windowId: 42, incognito: false} as CommandContext;
  const incognito = {...context, windowId: 42, incognito: true} as CommandContext;
  const givenA = recorder();
  await commit(item({kind: 'aux-settings', url: 'main.html#/settings/general'}), inWindow, tools(givenA));
  await commit(item({kind: 'chat', url: 'chrome-extension://self/main.html#/u/4/tasks/a'}), inWindow, tools(givenA));
  assert.deepEqual(givenA.calls, [
    ['tabs.create', {windowId: 42, url: 'chrome-extension://self/main.html#/settings/general'}],
    ['tabs.create', {windowId: 42, url: 'chrome-extension://self/main.html#/u/4/tasks/a'}],
  ]);

  const givenB = recorder();
  await commit(item({kind: 'aux-settings', url: 'main.html#/settings/general'}), incognito, tools(givenB));
  assert.deepEqual(givenB.calls, [
    ['tabs.create', {url: 'chrome-extension://self/main.html#/settings/general'}],
  ]);
});
