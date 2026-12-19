import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Window} from 'happy-dom';
import {browserTabs} from '../tab-search/chats.ts';
import {rememberedPrompts, rememberPrompt} from '../chat/composer/prompt-history.ts';
import {takeOpenedChat} from '../chat/session/handoff.ts';
import {documentChatSpace} from './document-space.ts';
import {browserBindingOf} from './binding.ts';
import type {AuxChrome} from './chrome.ts';

test('a shared profile keeps Work titles, prompt history and first-frame handoffs separate from Personal', async t => {
  const page = new Window({url: 'https://aux.test/aux-tab-search.html'});
  t.after(() => page.close());
  Object.assign(globalThis, {location: page.location, document: page.document, addEventListener: page.addEventListener.bind(page)});
  const work = {profileId: 'shared', spaceId: 'work', firstSpaceId: 'personal', homeSpaceId: 'personal'};
  const tabs = [
    {id: 1, windowId: 9, url: 'chrome-extension://aux/aux-app.html#/u/7/tasks/one', title: 'Weekend trip'},
    {id: 2, windowId: 5, url: 'chrome-extension://aux/aux-app.html#/u/7/tasks/two', title: 'Budget'},
    {id: 3, windowId: 9, url: 'https://example.test', title: 'Web example'},
    {id: 4, windowId: 5, pendingUrl: 'chrome-extension://aux/main.html#/u/7/tasks/four', title: 'Closing tab'},
  ];
  const browser = {
    runtime: {id: 'aux'},
    tabs: {query: async () => tabs},
    auxAccount: {setProfileAccount() {}},
    auxBrowserPreferences: {commitCommand: async ({kind, tabId, windowId}: {kind: string; tabId?: number; windowId?: number}) => {
      assert.equal(kind, 'chatSpace');
      // Window 9 became frontmost after the command sheet opened in 5.
      if (tabId === undefined && windowId !== 5) return {...work, spaceId: 'personal'};
      if (tabId === 4) throw new Error('Closed');
      return tabId === 1 ? {...work, spaceId: 'personal'} : work;
    }},
  } as unknown as AuxChrome;
  const {localStorage, sessionStorage} = page;
  localStorage.setItem('aux.prompt-history.v1', JSON.stringify([{text: 'Personal prompt', at: 1}]));
  sessionStorage.setItem('aux.chat-handoff.v1', JSON.stringify({accountId: '7', session: {id: 'one'}, messages: [], at: 2}));
  assert.deepEqual(await documentChatSpace(browser, 5), work);
  const visible = await browserTabs(browser, {});
  assert.deepEqual(visible.map(tab => tab.title), ['Budget', 'Web example']);
  assert.equal(browserBindingOf({accountId: 7, browserProfile: work, chatSpace: work}, false, tabs[1], [{tabId: 2, id: 'T2', type: 'page'}])?.spaceId, 'work');
  assert.deepEqual(rememberedPrompts(localStorage), []);
  rememberPrompt({text: 'Work prompt', at: 3}, localStorage);
  assert.deepEqual(rememberedPrompts(localStorage), [{text: 'Work prompt', at: 3}]);
  assert.equal(takeOpenedChat(sessionStorage, 'one', '7', 3), undefined);
  assert.ok(sessionStorage.getItem('aux.chat-handoff.v1'));
});
