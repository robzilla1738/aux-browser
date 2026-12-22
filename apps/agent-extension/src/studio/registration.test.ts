import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fakeBrowser} from '../worker/testing/fakes.ts';
import {initial, keyFor} from './model.ts';
import {hideScript, injection, restoreSites, siteId} from './registration.ts';

const fail = (error: unknown) => {throw error;};

test('restoring 100 saved sites uses four reads on both first and warm starts', async t => {
  const browser = fakeBrowser();
  const {chrome} = browser.wake();
  for (let n = 0; n < 100; n++) browser.local[keyFor(`https://site${n}.example`)] = {...initial, size: 110};
  const reads = [
    t.mock.method(chrome.storage.local, 'getKeys'),
    t.mock.method(chrome.storage.local, 'get'),
    t.mock.method(chrome.scripting, 'getRegisteredContentScripts'),
    t.mock.method(chrome.userScripts!, 'getScripts'),
  ];
  await restoreSites(chrome, fail);
  assert.deepEqual(reads.map(call => call.mock.callCount()), [1, 1, 1, 1]);
  assert.equal(browser.registeredScripts.length, 100);
  const writes = t.mock.method(chrome.scripting, 'registerContentScripts');
  await restoreSites(chrome, fail);
  assert.deepEqual(reads.map(call => call.mock.callCount()), [2, 2, 2, 2]);
  assert.equal(writes.mock.callCount(), 0);
});

test('a busy site is read after the edit without holding up another site', async () => {
  const browser = fakeBrowser();
  const {chrome} = browser.wake();
  const busy = new URL('https://busy.example');
  const free = new URL('https://free.example');
  browser.local[keyFor(busy.origin)] = {...initial, size: 110};
  browser.local[keyFor(free.origin)] = {...initial, size: 120};
  const restored = Promise.withResolvers<void>();
  const register = chrome.scripting.registerContentScripts;
  chrome.scripting.registerContentScripts = async items => {
    await register(items);
    if (items.some(item => item.id === siteId(free))) restored.resolve();
  };
  let done: Promise<void> | undefined;
  await navigator.locks.request(siteId(busy), async () => {
    done = restoreSites(chrome, fail);
    await restored.promise;
    await chrome.storage.local.remove(keyFor(busy.origin));
  });
  await done;
  assert.deepEqual(browser.registeredScripts.map(script => script.id), [siteId(free)]);
});

test('ports share one appearance registration but each restore their own code, frames and active pages', async () => {
  const browser = fakeBrowser();
  const {chrome} = browser.wake();
  const sites = ['https://example.com', 'https://example.com:8080'];
  for (const [id, origin] of sites.entries()) {
    browser.local[keyFor(origin)] = {...initial, javascript: `init(${id})`, hidden: [{selector: '.promo', label: 'Block', count: 1}]};
    browser.addTab({id: id + 1, url: origin + '/'});
  }
  // Chromium's host match ignores ports. The page must still match the record's exact origin.
  chrome.tabs.query = async () => sites.map((origin, i) => ({id: i + 1, url: origin + '/', windowId: 1}));
  await restoreSites(chrome, fail);
  assert.equal(browser.registeredScripts.filter(script => script.js[0] === injection).length, 1);
  assert.equal(browser.registeredScripts.filter(script => script.js[0] === hideScript).length, 2);
  assert.equal(browser.userScripts.length, 2);
  for (const id of [1, 2]) {
    assert.deepEqual(browser.injected.filter(item => item.tabId === id).map(item => item.files?.[0]), [injection, hideScript]);
  }
});

test('one failed site or a denied code permission leaves other appearance rules usable', async () => {
  const browser = fakeBrowser();
  const {chrome} = browser.wake();
  const failed = new URL('https://broken.example');
  const ok = new URL('https://working.example');
  for (const {origin} of [failed, ok]) browser.local[keyFor(origin)] = {...initial, javascript: 'init()'};
  const register = chrome.scripting.registerContentScripts;
  chrome.scripting.registerContentScripts = async items => {
    if (items.some(item => item.id === siteId(failed))) throw new Error('unavailable');
    await register(items);
  };
  chrome.userScripts!.getScripts = () => {throw new Error('disabled');};
  const errors: unknown[] = [];
  await restoreSites(chrome, error => errors.push(error));
  assert.deepEqual(browser.registeredScripts.map(script => script.id), [siteId(ok)]);
  assert.deepEqual(errors.map(String).sort(), ['Error: disabled', 'Error: unavailable']);
});

test('a changed record repairs its scripts without touching a different site', async () => {
  const browser = fakeBrowser();
  const {chrome} = browser.wake();
  const left = 'https://left.example';
  const right = 'https://right.example';
  const style = {...initial, javascript: 'init()', hidden: [{selector: '.promo', label: 'Block', count: 1}]};
  for (const origin of [left, right]) browser.local[keyFor(origin)] = style;
  await restoreSites(chrome, fail);
  browser.local[keyFor(left)] = {...initial, size: 120};
  browser.registeredScripts.reverse();
  browser.userScripts.reverse();
  await restoreSites(chrome, fail);
  assert.equal(browser.registeredScripts.length, 3);
  assert.deepEqual(browser.registeredScripts.filter(item => item.js[0] === hideScript).map(item => item.matches), [[right + '/*']]);
  assert.deepEqual((browser.userScripts as {matches: string[]}[]).map(item => item.matches), [[right + '/*']]);
});
