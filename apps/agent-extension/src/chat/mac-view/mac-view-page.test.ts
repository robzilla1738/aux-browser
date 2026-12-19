import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import {standInChat} from '../session/stand-in.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

let vite: ViteDevServer;
let act: typeof import('react').act;
let draw: (chat: unknown) => Promise<void>;
let unmount = () => {};

// Set up as the file loads: node:test counts a top-level before() against the first test's timeout.
{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const {MacView} = (await vite.ssrLoadModule('/src/chat/mac-view/MacView.tsx')) as typeof import('./MacView.tsx');
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;
  const root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
  draw = chat => act(async () => root.render(react.createElement(MacView, {chat} as Parameters<typeof MacView>[0])));
  unmount = () => act(() => root.unmount());
}
after(() => (unmount(), vite.close()));

const card = () => browser.document.querySelector('.mac-view');
const press = (label: string) => act(async () => (browser.document.querySelector(`[aria-label="${label}"]`) as unknown as HTMLButtonElement).click());

test('working in an app: the label and picture; minimize keeps the place; close hides it; pressing the picture brings the app forward', async () => {
  const shown: unknown[] = [];
  const view = {app: 'Notes', windowId: 4, live: true, at: 1, image: 'data:image/png;base64,AA', width: 1440, height: 900, corner: 0};
  const {chat} = await standInChat({session: {status: 'running'}, replies: {'chats.macView': () => view, 'chats.macShow': () => void shown.push('show')}});
  await draw(chat);
  await act(async () => {});
  assert.equal(card()?.getAttribute('aria-label'), 'Working in Notes');
  assert.match(card()?.getAttribute('style') ?? '', /--aux-preview-aspect: 1\.6;/);
  assert.equal(card()?.querySelector('.live-view__dot'), null);
  await press('Show Notes');
  assert.deepEqual(shown, ['show']);
  await press('Minimize the live view');
  assert.deepEqual([card()?.hasAttribute('data-minimized'), card()?.querySelector('.live-view__body')?.hasAttribute('hidden'), JSON.parse(browser.localStorage.getItem('aux.agent.macView.v1')!).minimized], [true, true, true]);
  await press('Show the live view');
  await press('Close the live view');
  assert.equal(card(), null);
});

test('without Screen Recording: the hint and Allow', async () => {
  browser.localStorage.clear();
  const allowed: unknown[] = [];
  const {chat} = await standInChat({session: {status: 'running'}, replies: {'chats.macView': () => ({app: 'Mail', windowId: 2, live: true, at: 0, needs: 'screen-recording'}), 'chats.macAllow': (input: unknown) => void allowed.push(input)}});
  await draw(chat);
  await act(async () => {});
  assert.equal(browser.document.querySelector('.mac-view__hint span')?.textContent, 'Turn on Aux in the Screen Recording list to watch it here');
  await act(async () => (browser.document.querySelector('.mac-view__hint button') as unknown as HTMLButtonElement).click());
  assert.deepEqual(allowed, [{accountId: 1}]);
});


test('the Mac view retains its last image after a run when the capture is released', async () => {
  browser.localStorage.clear();
  let view: object | null = {app: 'Notes', windowId: 1, live: true, at: 1, image: 'data:image/png;base64,AA', width: 768, height: 512};
  const running = await standInChat({session: {status: 'running'}, replies: {'chats.macView': () => view}});
  await draw(running.chat);
  assert.equal(card()?.getAttribute('aria-label'), 'Working in Notes');
  view = null;
  running.setRecord({status: 'idle'});
  await act(async () => running.chat.refresh());
  assert.equal(card()?.getAttribute('aria-label'), 'Worked in Notes');
  assert.equal(browser.document.querySelector('.mac-view img')?.getAttribute('src'), 'data:image/png;base64,AA');
  await press('Close the live view');
  assert.equal(card(), null);
});
