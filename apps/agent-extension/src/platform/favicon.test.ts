// Icons come from the browser's own favicon store, never from a site's address: the pages' policy loads no host's pictures.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {faviconOf, tabIconOf} from './favicon.ts';

const BASE = 'chrome-extension://aux/_favicon/';

test('a web page’s icon is the extension’s favicon route for its address; anything else has none', () => {
  assert.equal(faviconOf('https://trains.example/lisbon?a=1&b=2', 16, BASE), `${BASE}?pageUrl=https%3A%2F%2Ftrains.example%2Flisbon%3Fa%3D1%26b%3D2&size=16`);
  assert.equal(faviconOf('http://plain.example/', undefined, BASE), `${BASE}?pageUrl=http%3A%2F%2Fplain.example%2F&size=32`);
  for (const address of [undefined, '', 'about:blank', 'chrome://settings', 'chrome-extension://aux/main.html', 'file:///tmp/a.html', 'javascript:alert(1)']) assert.equal(faviconOf(address, 32, BASE), undefined);
  assert.equal(faviconOf('https://trains.example/'), undefined, 'outside the extension there is no route');
});

test('a tab’s own icon is drawn only when it is bytes or a browser file; a site’s address gives way to the store', () => {
  const store = `${BASE}?pageUrl=https%3A%2F%2Ftrains.example%2F&size=32`;
  for (const remote of ['https://trains.example/icon.png', 'http://tracker.example/p.gif?u=1', '//trains.example/icon.png', 'HTTPS://trains.example/i.ico', ''])
    assert.equal(tabIconOf({url: 'https://trains.example/', faviconUrl: remote}, 32, BASE), store);
  for (const held of ['data:image/png;base64,AAAA', 'chrome://theme/IDR_X', 'chrome-extension://aux/icons/favicon-light.png', 'blob:chrome-extension://aux/1'])
    assert.equal(tabIconOf({url: 'https://trains.example/', faviconUrl: held}, 32, BASE), held);
  assert.equal(tabIconOf({url: 'about:blank', faviconUrl: 'https://trains.example/icon.png'}, 32, BASE), undefined);
});
