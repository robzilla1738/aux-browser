import assert from 'node:assert/strict';
import {test} from 'node:test';
import {panelTabOf, sourceTabOf, type PanelTabBrowser} from './panel-tab.ts';

/** The browser as its handler answers a page (native-apis.md, "Tab references"): the origin form is the worker's alone. */
const browser = (tab: object, capture = true): PanelTabBrowser & {asked: object[]} => {
  const asked: object[] = [];
  return {
    asked,
    tabs: {query: async () => [tab]},
    debugger: {getTargets: async () => [{id: 'W', type: 'worker'}, {id: 'OTHER', type: 'page', tabId: 8}, {id: 'T7', type: 'page', tabId: 7}]},
    auxBrowserPreferences: {
      captureTabReferences: async request => {
        asked.push(request);
        if ('origin' in request) throw new Error('The installed Aux worker and original page are required');
        return capture ? {success: true, references: request.references.map(reference => ({...reference, documentCapability: 'cap-1'}))} : {success: false};
      },
    },
  };
};

test('the tab beside the panel is attached with the reference the agent needs to work in it', async () => {
  const fake = browser({id: 7, windowId: 3, url: 'http://127.0.0.1:8641/', title: 'Order form'});
  const {attachment} = await panelTabOf(fake);
  assert.deepEqual(fake.asked, [{references: [{targetId: 'T7', url: 'http://127.0.0.1:8641/'}]}]);
  assert.deepEqual(attachment, {id: 'followed-tab', type: 'tab', targetId: 'T7', name: 'Order form', url: 'http://127.0.0.1:8641/', documentCapability: 'cap-1'});
});

test('a page of the browser, or one it gives no reference for, is followed but not attached', async () => {
  const own = browser({id: 7, url: 'chrome-extension://x/main.html'});
  assert.deepEqual(await panelTabOf(own), {tab: {id: 7, url: 'chrome-extension://x/main.html'}});
  assert.deepEqual(own.asked, []);
  assert.equal((await panelTabOf(browser({id: 7, url: 'https://a.example/'}, false))).attachment, undefined);
});

test('a selection carries the page it was made on: its tab id, title, address and reference', () => {
  assert.deepEqual(sourceTabOf({id: 'followed-tab', type: 'tab', targetId: 'T1', name: 'Docs', url: 'https://docs.example/', documentCapability: 'cap'}, 7),
    {tabId: 7, targetId: 'T1', name: 'Docs', url: 'https://docs.example/', documentCapability: 'cap'});
});
