import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import {CHATS, standInApp, type AppOptions} from './stand-in.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class {observe() {} disconnect() {}}});

let vite: ViteDevServer;
let act: typeof import('react').act;
let draw: (hash: string, options?: AppOptions) => Promise<Awaited<ReturnType<typeof standInApp>>>;
let unmount = () => {};

// Set up as the file loads: node:test counts a top-level before() against the first test's timeout.
{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const {App} = (await vite.ssrLoadModule('/src/app/App.tsx')) as typeof import('./App.tsx');
  await Promise.all([vite.ssrLoadModule('/src/app/ChatsPage.tsx'), vite.ssrLoadModule('/src/app/ChatsSelection.tsx')]);
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;
  let root: ReturnType<typeof createRoot> | undefined;
  draw = async (hash, options) => {
    const made = await standInApp(options);
    if (root) act(() => root!.unmount());
    browser.document.body.innerHTML = '';
    root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
    await act(async () => root!.render(react.createElement(App, {env: made.env, hash})));
    unmount = () => act(() => root!.unmount());
    await settled();
    return made;
  };
}
after(() => (unmount(), vite.close()));

const settled = (ms = 5) => act(async () => void (await new Promise(resolve => setTimeout(resolve, ms))));
/** Long enough for removed rows to close up (use-selection.ts's LEAVE_MS) and the list to be read again. */
const closedUp = () => settled(260);
const all = <Kind extends Element = HTMLElement>(selector: string) => [...browser.document.querySelectorAll(selector)] as unknown as Kind[];
const texts = (selector: string) => all(selector).map(element => element.textContent?.trim());
const named = (label: string, within = 'main.app') => all<HTMLButtonElement>(`${within} button`).find(each => each.textContent?.trim() === label || each.getAttribute('aria-label') === label)!;
const click = async (label: string, within?: string) => (await act(async () => named(label, within).click()), settled());
const link = (id: string) => all<HTMLAnchorElement>(`.app-chat[data-row="${id}"] a`)[0]!;
const box = (id: string) => all<HTMLInputElement>(`.app-chat[data-row="${id}"] input`)[0]!;
const press = (element: Element, keys: {shiftKey?: boolean; metaKey?: boolean} = {}) => act(async () => void element.dispatchEvent(new browser.MouseEvent('click', {bubbles: true, cancelable: true, ...keys}) as unknown as Event));
const key = (target: {dispatchEvent(event: Event): boolean}, which: string, more: {metaKey?: boolean} = {}) => act(async () => void target.dispatchEvent(new browser.KeyboardEvent('keydown', {key: which, bubbles: true, cancelable: true, ...more}) as unknown as Event));
const chosen = () => all('.app-chat[data-selected]').map(row => row.dataset.row);
const count = () => texts('.kit-selection-bar__count')[0];
const focused = () => (browser.document.activeElement as unknown as HTMLElement | null)?.closest<HTMLElement>('[data-row]')?.dataset.row ?? browser.document.activeElement?.getAttribute('aria-label');
const openMenus = () => act(async () => {
  all('.kit-menu[popover]').forEach(menu => menu.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {newState: 'open'}) as unknown as Event));
  await settled();
});
const archived = (calls: [string, unknown][], path = 'sessions.archive') => calls.filter(([name]) => name === path).map(([, input]) => (input as {sessionId: string}).sessionId);

test('Select starts the mode: a press chooses a row instead of opening it, ⇧ ranges, ⌘A takes every row on show, a day’s box its day, Escape leaves', async () => {
  const {went} = await draw('#/u/4/tasks/');
  assert.deepEqual([all('.app-list[data-selecting]').length, all<HTMLInputElement>('.app-chat input').every(each => each.disabled), all('.kit-selection-bar').length], [0, true, 0], 'outside the mode nothing reaches a checkbox');
  await click('Select chats');
  assert.deepEqual([all('.app-list[data-selecting]').length, named('Select chats').getAttribute('aria-pressed'), box('c2').getAttribute('aria-label'), box('c2').disabled, count()], [1, 'true', 'Select Renew the domain', false, '0 selected']);
  assert.deepEqual([all('.kit-selection-bar')[0]!.getAttribute('role'), all('.kit-selection-bar')[0]!.getAttribute('aria-label'), all('.kit-selection-bar__count')[0]!.getAttribute('aria-live'), named('Archive').disabled, named('Delete').disabled], ['toolbar', 'Selected chats', 'polite', true, true]);
  await press(link('c2'));
  assert.deepEqual([went, chosen(), box('c2').checked, count(), named('Archive').disabled], [[], ['c2'], true, '1 selected', false]);
  await press(link('c4'), {shiftKey: true});
  assert.deepEqual([chosen(), count()], [['c2', 'c7', 'c3', 'c4'], '4 selected']);
  await press(box('c7'));
  assert.deepEqual(chosen(), ['c2', 'c3', 'c4']);
  // A day's box: half-set with some of its rows, then all of them, then none.
  const day = (heading: string) => all<HTMLInputElement>(`section[aria-label="${heading}"] .app-day input`)[0]!;
  assert.deepEqual([day('Today').getAttribute('aria-label'), day('Today').indeterminate, day('Today').checked, day('Yesterday').checked, day('Older')?.checked], ['Select all in Today', true, false, true, undefined]);
  await press(day('Today'));
  assert.deepEqual([chosen(), day('Today').checked, day('Today').indeterminate], [['c2', 'c7', 'c3', 'c4'], true, false]);
  await press(day('Today'));
  assert.deepEqual(chosen(), ['c3', 'c4']);
  await key(all('body')[0]!, 'a', {metaKey: true});
  assert.deepEqual([chosen().length, count()], [7, '7 selected']);
  await key(all('body')[0]!, 'Escape');
  assert.deepEqual([all('.app-list[data-selecting]').length, all('.kit-selection-bar').length, chosen()], [0, 0, []]);
  await press(link('c1'));
  assert.deepEqual(went, [['openChat', 'c1']], 'out of the mode a row opens again');
});

test('a ⌘-press starts the mode with its row; a ⇧-press ranges from the row the focus was on; a row’s menu has Select; Select all and Cancel', async () => {
  const {went} = await draw('#/u/4/tasks/');
  await press(link('c7'), {metaKey: true});
  assert.deepEqual([chosen(), count(), went], [['c7'], '1 selected', []]);
  await click('Cancel');
  await act(async () => link('c2').focus());
  await act(async () => link('c4').focus());
  await press(link('c4'), {shiftKey: true});
  assert.deepEqual(chosen(), ['c2', 'c7', 'c3', 'c4'], 'from the row that had the focus before the press took it');
  await click('Select all');
  assert.equal(chosen().length, 7);
  await click('Cancel');
  await openMenus();
  const items = [...all('.app-chat[data-row="c5"]')[0]!.querySelectorAll<HTMLButtonElement>('.kit-menu__item')];
  const labelOf = (element: Element) => [...element.childNodes].filter(node => !(node as Element).classList?.contains('kit-menu__shortcut')).map(node => node.textContent).join('').trim();
  assert.deepEqual(items.map(labelOf).slice(-3), ['Select', 'Archive', 'Delete']);
  await act(async () => items.at(-3)!.click());
  assert.deepEqual([chosen(), count()], [['c5'], '1 selected']);
});

test('the keys: ↑ and ↓ move from row to row and box to box, Space chooses the row with the focus; a field keeps its own ⌘A', async () => {
  await draw('#/u/4/tasks/');
  await act(async () => link('c1').focus());
  await key(link('c1'), 'ArrowDown');
  assert.equal(focused(), 'c2');
  await key(link('c2'), ' ');
  assert.deepEqual(chosen(), [], 'Space is the row’s own outside the mode');
  await click('Select chats');
  await act(async () => link('c2').focus());
  await key(link('c2'), ' ');
  await key(link('c2'), 'ArrowDown');
  await key(link('c7'), 'ArrowDown');
  await key(link('c3'), ' ');
  assert.deepEqual([chosen(), focused()], [['c2', 'c3'], 'c3']);
  await act(async () => box('c3').focus());
  await key(box('c3'), 'ArrowUp');
  assert.equal(browser.document.activeElement, box('c7'));
  await key(link('c1'), 'ArrowUp');
  assert.equal(browser.document.activeElement, box('c7'), 'nothing above the first row');
  await click('Search chats');
  await key(all('input[aria-label="Search chats"]')[0]!, 'a', {metaKey: true});
  assert.deepEqual(chosen(), ['c2', 'c3']);
});

test('Archive asks about a running chat and one from Remote Control; the others go, the toast names the skipped and offers Undo, and the focus lands after them', async t => {
  const {env, calls} = await draw('#/u/4/tasks/?select=c1,c2,c7,c6');
  const {LEAVE_MS} = (await vite.ssrLoadModule('/src/kit/use-selection.ts')) as typeof import('../kit/use-selection.ts');
  const flush = () => act(async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)); });
  assert.deepEqual([chosen(), count()], [['c1', 'c2', 'c7', 'c6'], '4 selected'], 'the address can start the page with chats chosen');
  await click('Archive');
  assert.deepEqual([texts('dialog[open] h2'), texts('dialog[open] p:not(.kit-why)'), texts('dialog[open] button'), archived(calls)], [['Archive 4 chats?'], ['1 selected chat is still running. 1 selected chat was started from Remote Control.'], ['Cancel', 'Archive all', 'Archive the other 2'], []]);
  // The rows' leave lasts LEAVE_MS of real time, shorter than a busy CI runner's step: step through it on a mock clock.
  t.mock.timers.enable({apis: ['setTimeout']});
  await act(async () => named('Archive the other 2', 'dialog[open]').click());
  await flush();
  assert.deepEqual([archived(calls), all('.app-chat[data-leaving]').map(row => row.dataset.row), named('Archive').disabled], [['c2', 'c7'], ['c2', 'c7'], true], 'the rows close up before the list is read again');
  await act(async () => t.mock.timers.tick(LEAVE_MS));
  await flush();
  t.mock.timers.reset();
  await closedUp();
  const [toast] = env.toaster.toasts.get();
  assert.deepEqual([texts('main.app .app-chat__title > span:first-child'), all('.kit-selection-bar').length, focused(), toast?.title, toast?.description, toast?.action?.label], [['Plan the Lisbon trip', 'Morning brief', 'Fix the build', 'Notes from the call', 'Reply in #general'], 0, 'c3', 'Archived 2 chats', 'Skipped “Plan the Lisbon trip” and “Reply in #general”.', 'Undo']);
  await act(async () => toast!.action!.run());
  await settled(20);
  assert.deepEqual([archived(calls, 'sessions.unarchive'), texts('main.app .app-chat__title > span:first-child').slice(0, 3)], [['c2', 'c7'], ['Plan the Lisbon trip', 'Renew the domain', 'Pick the venue']]);
});

test('Archive all takes the held chats too; chats with nothing to ask about go at once; with no row left the focus goes to Select', async () => {
  const {env, calls} = await draw('#/u/4/tasks/?select=c1,c5');
  await click('Archive');
  assert.deepEqual(texts('dialog[open] button'), ['Cancel', 'Archive all', 'Archive the other 1']);
  await click('Archive all', 'dialog[open]');
  await closedUp();
  assert.deepEqual([archived(calls), env.toaster.toasts.get().map(toast => [toast.title, toast.description])], [['c1', 'c5'], [['Archived 2 chats', undefined]]]);
  const all5 = await draw('#/u/4/tasks/?select=c2,c7,c3,c4,c5', {chats: CHATS.filter(chat => chat.id !== 'c1' && chat.id !== 'c6')});
  await click('Archive');
  assert.deepEqual([texts('dialog[open] h2'), archived(all5.calls).length], [[], 5], 'no question');
  await closedUp();
  assert.deepEqual([all('.app-chat').length, browser.document.activeElement?.getAttribute('aria-label')], [0, 'Select chats']);
});

test('some fail: the toast says how many, and they stay chosen; Delete asks first, by number', async () => {
  const {env, calls} = await draw('#/u/4/tasks/?select=c3,c4,c5', {stuckChats: ['c4', 'c5']});
  await click('Archive');
  await closedUp();
  assert.deepEqual([archived(calls), all('.app-chat').map(row => row.dataset.row).slice(3), chosen(), count(), env.toaster.toasts.get().map(toast => [toast.kind, toast.title])], [['c3', 'c4', 'c5'], ['c4', 'c5', 'c6'], ['c4', 'c5'], '2 selected', [['success', 'Archived 1 chat'], ['error', 'Could not archive 2 chats.']]]);
  const next = await draw('#/u/4/tasks/?select=c1,c5');
  await click('Delete');
  assert.deepEqual([texts('dialog[open] h2'), texts('dialog[open] p:not(.kit-why)'), archived(next.calls, 'sessions.delete')], [['Delete 2 chats?'], ['This will permanently delete these chats and their messages. 1 selected chat is still running.'], []]);
  await act(async () => all<HTMLButtonElement>('dialog[open] .kit-button--secondary')[0]!.click());
  assert.deepEqual([archived(next.calls, 'sessions.delete'), chosen()], [[], ['c1', 'c5']], 'Cancel changes nothing');
  await click('Delete');
  await act(async () => all<HTMLButtonElement>('dialog[open] [data-confirm]')[0]!.click());
  await closedUp();
  assert.deepEqual([archived(next.calls, 'sessions.delete'), next.env.toaster.toasts.get().map(toast => [toast.title, toast.action]), all('.app-chat').length, focused()], [['c1', 'c5'], [['Deleted 2 chats', undefined]], 5, 'c6']);
});

test('the selection is the rows on show: it survives the list reading itself and more rows loading, and loses a chat that left the list or a filter hides', async () => {
  const many = Array.from({length: 40}, (_, at) => ({id: `m${at}`, title: `Chat ${at}`, updatedAt: new Date(Date.now() - at * 60_000).toISOString(), status: 'idle'}));
  const {env} = await draw('#/u/4/tasks/?select=m1,m2,m29', {chats: many});
  assert.deepEqual([all('.app-chat').length, chosen()], [30, ['m1', 'm2', 'm29']]);
  await click('Show more');
  assert.deepEqual([all('.app-chat').length, chosen()], [40, ['m1', 'm2', 'm29']]);
  await key(all('body')[0]!, 'a', {metaKey: true});
  assert.equal(count(), '40 selected');
  // Archived from somewhere else, then the window comes back and the list reads itself.
  await key(all('body')[0]!, 'Escape');
  await press(link('m1'), {metaKey: true});
  await press(link('m2'));
  await env.daemon.mutate('sessions.archive', {accountId: 4, sessionId: 'm2'});
  await act(async () => void browser.dispatchEvent(new browser.Event('focus')));
  await settled(300);
  assert.deepEqual([all('.app-chat').length, chosen(), count()], [39, ['m1'], '1 selected']);
  await draw('#/u/4/tasks/?select=c3,c5');
  await click('Routines');
  assert.deepEqual([chosen(), count()], [['c3'], '1 selected'], 'a filter narrows the selection with the rows');
});
