import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import {standInEnv, type StandInOptions} from '../stand-in.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'matchMedia'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class {observe() {} disconnect() {}}});
// happy-dom has no modal dialogs' top layer; the dialog element itself is enough for these tests.
Object.assign(browser.HTMLDialogElement.prototype, {showModal(this: {open: boolean}) { this.open = true; }, close(this: {open: boolean}) { this.open = false; }});

let vite: ViteDevServer;
let act: typeof import('react').act;
let page: (options?: StandInOptions) => Promise<ReturnType<typeof standInEnv>>;
let unmount = () => {};

// Set up as the file loads: node:test counts a top-level before() against the first test's timeout.
{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const {ArchivedChats} = (await vite.ssrLoadModule('/src/settings/pages/ArchivedChats.tsx')) as typeof import('./ArchivedChats.tsx');
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;
  let root: ReturnType<typeof createRoot> | undefined;
  page = async options => {
    const env = standInEnv(options);
    if (root) act(() => root!.unmount());
    browser.document.body.innerHTML = '';
    root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
    await act(async () => root!.render(react.createElement(ArchivedChats, {env})));
    unmount = () => act(() => root!.unmount());
    await settled();
    return env;
  };
}
after(() => (unmount(), vite.close()));

const settled = (ms = 5) => act(async () => void (await new Promise(resolve => setTimeout(resolve, ms))));
const all = <Kind extends Element = HTMLElement>(selector: string) => [...browser.document.querySelectorAll(selector)] as unknown as Kind[];
const texts = (selector: string) => all(selector).map(element => element.textContent?.trim());
const named = (label: string) => all<HTMLButtonElement>('button').find(each => each.textContent?.trim() === label || each.getAttribute('aria-label') === label)!;
const click = async (label: string) => (await act(async () => named(label).click()), settled());
const link = (id: string) => all<HTMLAnchorElement>(`.settings-chat[data-row="${id}"] a`)[0]!;
const press = (element: Element, keys: {shiftKey?: boolean; metaKey?: boolean} = {}) => act(async () => void element.dispatchEvent(new browser.MouseEvent('click', {bubbles: true, cancelable: true, ...keys}) as unknown as Event));
const chosen = () => all('.settings-chat[data-selected]').map(row => row.dataset.row);
const count = () => texts('.kit-selection-bar__count')[0];

test('Archived chats: Select starts the mode; a ⇧-press ranges; Restore unarchives the chosen chats, says how many, and the focus lands after them', async t => {
  const env = await page();
  const flush = () => act(async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)); });
  const {LEAVE_MS} = (await vite.ssrLoadModule('/src/kit/use-selection.ts')) as typeof import('../../kit/use-selection.ts');
  assert.deepEqual([all<HTMLInputElement>('.settings-chat input').every(each => each.disabled), all('.kit-selection-bar').length], [true, 0]);
  await click('Select chats');
  assert.deepEqual([all<HTMLInputElement>('.settings-chat input')[0]!.getAttribute('aria-label'), all<HTMLInputElement>('.settings-chat input')[0]!.disabled, count(), texts('.kit-selection-bar button')], ['Select Archived chat 1', false, '0 selected', ['Select all', 'Restore', 'Delete', 'Cancel']]);
  await press(link('c1'));
  await press(link('c6'), {shiftKey: true});
  assert.deepEqual([chosen(), count()], [['c1', 'c2', 'c3', 'c4', 'c5', 'c6'], '6 selected']);
  // The rows' leave lasts LEAVE_MS of real time, shorter than a busy CI runner's step: step through it on a mock clock.
  t.mock.timers.enable({apis: ['setTimeout']});
  await act(async () => named('Restore').click());
  await flush();
  assert.deepEqual([env.calls, all('.settings-chat[data-leaving]').length], [['c1', 'c2', 'c3', 'c4', 'c5', 'c6'].map(sessionId => ['sessions.unarchive', {accountId: 4, sessionId}]), 6]);
  await act(async () => t.mock.timers.tick(LEAVE_MS));
  await flush();
  t.mock.timers.reset();
  assert.deepEqual([all('.settings-chat').length, all('.kit-selection-bar').length, env.toaster.toasts.get().map(toast => [toast.kind, toast.title]), (browser.document.activeElement as unknown as HTMLElement).closest<HTMLElement>('[data-row]')?.dataset.row], [17, 0, [['success', 'Restored 6 chats']], 'c7']);
});

test('Archived chats: a ⌘-press chooses a row; ⌘A takes the page; Delete asks by number and deletes only once confirmed; a row’s own Delete still asks about that chat', async () => {
  const env = await page();
  await press(link('c3'), {metaKey: true});
  assert.deepEqual([chosen(), count()], [['c3'], '1 selected']);
  await act(async () => void browser.document.body.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'a', metaKey: true, bubbles: true, cancelable: true})));
  assert.equal(count(), '20 selected');
  await click('Cancel');
  await press(link('c0'), {metaKey: true});
  await press(link('c2'));
  await click('Delete');
  assert.deepEqual([texts('dialog h2'), texts('dialog p:not(.kit-why)'), env.calls], [['Delete 2 chats?'], ['This will permanently delete these chats and their messages.'], []]);
  await act(async () => all<HTMLButtonElement>('dialog [data-confirm]')[0]!.click());
  await settled(280);
  assert.deepEqual([env.calls, env.toaster.toasts.get().map(toast => toast.title), texts('.settings-chat .settings-row__title').slice(0, 2), all('.kit-selection-bar').length], [[['sessions.delete', {accountId: 4, sessionId: 'c0'}], ['sessions.delete', {accountId: 4, sessionId: 'c2'}]], ['Deleted 2 chats'], ['Archived chat 2', 'Archived chat 4'], 0]);
  await act(() => all('.kit-menu[popover]').forEach(menu => menu.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {newState: 'open'}) as unknown as Event)));
  const labelOf = (element: Element) => [...element.childNodes].filter(node => !(node as Element).classList?.contains('kit-menu__shortcut')).map(node => node.textContent).join('').trim();
  await act(async () => [...all('.settings-chat')[0]!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item => labelOf(item) === 'Delete')!.click());
  assert.deepEqual(texts('dialog h2'), ['Delete chat?']);
});
