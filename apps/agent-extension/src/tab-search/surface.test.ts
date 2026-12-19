import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {Window} from 'happy-dom';
import type {AuxChrome} from '../platform/chrome.ts';
import {applyColorScheme} from './scheme.ts';

test('the command bar leaves its native material visible even when the shared page theme loads last', () => {
  const window = new Window();
  try {
    const {document} = window;
    document.write(readFileSync(new URL('../../aux-tab-search.html', import.meta.url), 'utf8').replace(/<script[^>]*><\/script>/g, ''));
    const bar = document.createElement('style');
    bar.textContent = readFileSync(new URL('./tab-search.css', import.meta.url), 'utf8');
    const shared = document.createElement('style');
    shared.textContent = 'body { background: #0d0d0d; }';
    document.head.append(bar, shared);
    assert.equal(window.getComputedStyle(document.body).backgroundColor, 'transparent');
  } finally {
    void window.happyDOM.close();
  }
});

test('applyColorScheme forces dark scheme and marks data-aux-incognito for spanning-mode incognito contexts', async () => {
  const window = new Window();
  const previousGetComputedStyle = globalThis.getComputedStyle;
  try {
    Object.defineProperty(globalThis, 'getComputedStyle', {value: window.getComputedStyle.bind(window), configurable: true, writable: true});
    const root = window.document.documentElement as unknown as HTMLElement;
    let schemeQueries = 0;
    const chrome = {
      extension: {inIncognitoContext: false},
      auxBrowserPreferences: {
        getBrowserColorScheme: async () => (++schemeQueries, 'light'),
      },
    } as unknown as AuxChrome;

    await applyColorScheme(chrome, root, true);
    assert.equal(root.dataset.auxScheme, 'dark');
    assert.equal(root.dataset.auxIncognito, '');
    assert.equal(schemeQueries, 0);

    await applyColorScheme(chrome, root, false);
    assert.equal(root.dataset.auxScheme, 'light');
    assert.equal('auxIncognito' in root.dataset, false);
    assert.equal(schemeQueries, 1);
  } finally {
    Object.defineProperty(globalThis, 'getComputedStyle', {value: previousGetComputedStyle, configurable: true, writable: true});
    void window.happyDOM.close();
  }
});
