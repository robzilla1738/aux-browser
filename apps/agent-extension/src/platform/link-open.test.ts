import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import {isWebAddress, linkTarget, openLink} from './link-open.ts';

const press = (button: number, keys: {metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean} = {}) => linkTarget({button, metaKey: false, ctrlKey: false, shiftKey: false, ...keys});
const settled = () => new Promise(resolve => setTimeout(resolve, 0));
const world = globalThis as {chrome?: unknown; window?: unknown};
afterEach(() => (delete world.chrome, delete world.window));

/** A page whose windows and, where given, tabs and Little Aux record what they were asked. */
function page(chrome?: {mini?: 'works' | 'fails'; tabs?: 'works' | 'fails'; current?: {id?: number; windowId: number; index?: number}}) {
  const asked: unknown[] = [];
  world.window = {open: (...call: unknown[]) => asked.push(['window', ...call])};
  if (chrome)
    world.chrome = {
      ...(chrome.mini ? {auxBrowserPreferences: {openInLittleAux: async (url: string) => (chrome.mini === 'fails' ? Promise.reject(new Error('no')) : asked.push(['mini', url]))}} : {}),
      ...(chrome.tabs ? {tabs: {query: async () => (chrome.current ? [chrome.current] : []), create: async (tab: object) => (chrome.tabs === 'fails' ? Promise.reject(new Error('no')) : asked.push(['tab', tab]))}} : {}),
    };
  return asked;
}

test('a plain press opens Little Aux; ⌘ or the middle button a tab behind; ⇧ a tab in front; no other button opens anything', () => {
  assert.deepEqual([press(0), press(0, {metaKey: true}), press(0, {ctrlKey: true}), press(1)], ['mini', 'background-tab', 'background-tab', 'background-tab']);
  assert.deepEqual([press(0, {metaKey: true, shiftKey: true}), press(0, {shiftKey: true}), press(1, {shiftKey: true})], ['foreground-tab', 'foreground-tab', 'foreground-tab']);
  assert.deepEqual([press(2), press(2, {metaKey: true}), press(3)], [undefined, undefined, undefined]);
});

test('only a web address is opened this way', () => {
  assert.deepEqual(['https://example.com/a', 'HTTP://example.com', ' https://example.com '].map(isWebAddress), [true, true, true]);
  assert.deepEqual(['mailto:a@example.com', 'main.html#/u/1/settings', '/Users/me/notes.md', 'file:///tmp/a', 'javascript:alert(1)', 'streamdown:incomplete-link', '', undefined].map(isWebAddress), [false, false, false, false, false, false, false, false]);
});

test('a tab opens beside the window’s current one, in front only when asked', async () => {
  const asked = page({tabs: 'works', current: {id: 7, windowId: 3, index: 4}});
  openLink('https://example.com/a', 'background-tab');
  openLink('https://example.com/b', 'foreground-tab');
  await settled();
  assert.deepEqual(asked, [['tab', {url: 'https://example.com/a', active: false, openerTabId: 7, windowId: 3, index: 5}], ['tab', {url: 'https://example.com/b', active: true, openerTabId: 7, windowId: 3, index: 5}]]);
});

test('with no current tab the browser places the new one', async () => {
  const asked = page({tabs: 'works'});
  openLink('https://example.com/a', 'background-tab');
  await settled();
  assert.deepEqual(asked, [['tab', {url: 'https://example.com/a', active: false}]]);
});

test('Little Aux takes a plain press where the browser has it', async () => {
  const asked = page({mini: 'works', tabs: 'works'});
  openLink('https://example.com/a', 'mini');
  await settled();
  assert.deepEqual(asked, [['mini', 'https://example.com/a']]);
});

test('a page without Little Aux or the browser’s tabs, or a browser that refuses, opens a window', async () => {
  for (const chrome of [undefined, {mini: 'fails', tabs: 'fails'}] as const) {
    const asked = page(chrome);
    openLink('https://example.com/a', 'mini');
    openLink('https://example.com/b', 'background-tab');
    await settled();
    assert.deepEqual(asked, [['window', 'https://example.com/a', '_blank', 'noopener'], ['window', 'https://example.com/b', '_blank', 'noopener']]);
  }
});
