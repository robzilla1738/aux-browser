import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import type {AuxChrome} from '../platform/chrome.ts';
import type {Daemon} from '../platform/daemon.ts';
import {createBar} from './bar.ts';
import {focusField} from './focus.ts';
import type {CommandContext} from './context.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class {observe() {} disconnect() {}}});

let vite: ViteDevServer;
let act: typeof import('react').act;
let draw: (context: CommandContext, loadDaemon?: () => Promise<Daemon>) => Promise<ReturnType<typeof createBar>>;
/** What the drawn bar asked the host to commit. */
const commits: unknown[] = [];
let unmount = () => {};

// Set up as the file loads: node:test counts a top-level before() against the first test's timeout.
{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const {TabSearch} = (await vite.ssrLoadModule('/src/tab-search/TabSearch.tsx')) as typeof import('./TabSearch.tsx');
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;
  let root: ReturnType<typeof createRoot> | undefined;
  draw = async (context, loadDaemon = () => new Promise<Daemon>(() => {})) => {
    const event = {addListener() {}, removeListener() {}};
    const nothing = async () => [];
    const chrome = {
      runtime: {id: 'self', getURL: (file: string) => `chrome-extension://self/${file}`},
      extension: {inIncognitoContext: false},
      i18n: {getMessage: () => ''},
      tabs: {query: nothing},
      sessions: {getRecentlyClosed: nothing},
      bookmarks: {search: nothing, getRecent: nothing},
      history: {search: nothing},
      management: {getAll: nothing},
      storage: {local: {get: async () => ({}), onChanged: event}},
      auxBrowserPreferences: {getCommandContext: async () => context, commitCommand: async (command: unknown) => (commits.push(command), {success: true}), onCommandInvocation: event, getBrowserColorScheme: async () => 'light'},
    } as unknown as AuxChrome;
    const bar = createBar({
      chrome,
      // By default the daemon never answers here: the toggle does not wait on it.
      loadDaemon,
      isHidden: () => false,
      nextFrame: run => void run(),
      focusField() { return true; },
      applyScheme() {},
      close() {},
      copy: async () => {},
      newId: () => 'id',
      now: () => Date.UTC(2026, 11, 4),
    });
    if (root) act(() => root!.unmount());
    commits.length = 0;
    browser.document.body.innerHTML = '';
    root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
    await act(async () => root!.render(react.createElement(TabSearch, {bar})));
    unmount = () => act(() => root!.unmount());
    await settled();
    return bar;
  };
}
after(() => (unmount(), vite.close()));

const settled = () => act(async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)); });
const field = () => browser.document.querySelector('#bar-field') as unknown as HTMLInputElement;
const toggle = () => browser.document.querySelector('.bar__ghost') as unknown as HTMLButtonElement | null;
const focused = () => browser.document.activeElement as unknown as Element | null;
const press = (element: Element, key: string, keys: {shiftKey?: boolean} = {}) => act(async () => void element.dispatchEvent(new browser.KeyboardEvent('keydown', {key, bubbles: true, cancelable: true, ...keys}) as unknown as Event));
const context = (more: Partial<CommandContext> = {}): CommandContext => ({
  success: true,
  paletteDocumentId: 'doc',
  mode: 'new-tab',
  generation: 'g1',
  nativeInput: {active: false},
  windowId: 1,
  incognito: false,
  activeUrl: 'https://active.example/',
  commands: [{id: 'ask-aux', commandId: 1, title: 'Ask Aux', enabled: true}],
  ghostAvailable: true,
  ...more,
});

test('the first visible New blank tab accepts Return without a click or another frame', async () => {
  const bar = await draw(context());
  assert.equal(bar.present().selectedItem?.kind, 'aux-new-blank-tab');
  assert.equal(focused(), field());
  await press(focused()!, 'Enter');
  assert.deepEqual(commits, [{generation: 'g1', kind: 'new-blank-tab'}]);
});

test('the native handoff restores a range before the first controlled input render', async () => {
  await draw(context());
  const selection = {text: 'Aux pace', start: 4, end: 7, direction: 'backward'} as const;
  browser.document.documentElement.hidden = true;
  assert.equal(focusField(selection), false);
  browser.document.documentElement.hidden = false;
  assert.equal(focusField(selection), true);
  assert.equal(focused(), field());
  assert.deepEqual([field().value, field().selectionStart, field().selectionEnd, field().selectionDirection], ['Aux pace', 4, 7, 'backward']);
});

test('pressing the magnifier or panel padding keeps the input selection ready for native paste', async () => {
  const bar = await draw(context());
  await act(async () => bar.typed('abcdef', false));
  field().focus();
  field().setSelectionRange(1, 4);
  const down = (selector: string) => {
    const event = new browser.MouseEvent('mousedown', {bubbles: true, cancelable: true});
    browser.document.querySelector(selector)!.dispatchEvent(event);
    return event.defaultPrevented;
  };
  assert.ok(down('.bar__lead'));
  assert.deepEqual([focused(), field().selectionStart, field().selectionEnd], [field(), 1, 4]);
  toggle()!.focus();
  assert.ok(down('.bar__panel'));
  assert.equal(focused(), field());
  assert.equal(down('#bar-field'), false, 'direct clicks still position the caret');
  assert.equal(down('.bar__feedback'), false, 'buttons retain their own interaction');
});

test('the Ghost toggle comes in once something is typed, names ⌥⇧↩, and Shift-Tab reaches it while Tab still asks', async () => {
  const bar = await draw(context());
  assert.equal(toggle(), null, 'an empty field shows no toggle');
  await act(async () => bar.typed('example.com', false));

  const button = toggle()!;
  assert.deepEqual(
    [button.tagName, button.type, button.tabIndex, button.getAttribute('aria-keyshortcuts'), button.getAttribute('aria-pressed'), button.title.split('\n')[1]],
    ['BUTTON', 'button', 0, 'Alt+Shift+Enter', 'false', '⌥⇧↩ opens the selected row in a Ghost'],
  );
  // After the field in the order, so Shift-Tab from the toggle goes back to it and Tab goes on to the footer.
  assert.equal(field().compareDocumentPosition(button as unknown as Node) & browser.Node.DOCUMENT_POSITION_FOLLOWING, browser.Node.DOCUMENT_POSITION_FOLLOWING);

  field().focus();
  await press(field(), 'Tab', {shiftKey: true});
  assert.equal(focused(), button, 'Shift-Tab from the field reaches the toggle');
  await act(async () => button.click());
  assert.deepEqual([toggle()?.getAttribute('aria-pressed'), bar.present().ghost], ['true', true]);

  // Tab from the field is still the ask key: it turns the bar to asking, which hides the toggle, and the focus stays.
  field().focus();
  await press(field(), 'Tab');
  assert.deepEqual([bar.present().isAsking, toggle(), focused()], [true, null, field()]);
});

test('the toggle stays while it is on with the field empty, and turning it off there hands the focus back to the field', async () => {
  const bar = await draw(context());
  await act(async () => bar.typed('example.com', false));
  await act(async () => toggle()!.click());
  await act(async () => bar.typed('', false));
  assert.equal(toggle()?.getAttribute('aria-pressed'), 'true');
  toggle()!.focus();
  await act(async () => toggle()!.click());
  assert.deepEqual([toggle(), focused()], [null, field()]);
});

test('Shift-Tab, Space, Return opens the selected row in a Ghost: the toggle hands the keys back to the field', async () => {
  // A daemon that is not there, so the search settles without chats.
  const bar = await draw(context(), () => Promise.reject(new Error('offline')));
  await act(async () => bar.typed('example.com', false));
  field().focus();
  await press(field(), 'Tab', {shiftKey: true});
  assert.equal(focused(), toggle());
  // Space on a focused button is its click.
  await act(async () => toggle()!.click());
  assert.deepEqual([bar.present().ghost, focused()], [true, field()]);
  // Return waits for the search under way, then opens the row.
  await press(focused()!, 'Enter');
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 180))));
  await settled();
  assert.deepEqual([toggle()?.getAttribute('aria-pressed'), commits.filter(command => (command as {kind: string}).kind === 'navigate')], ['true', [{generation: 'g1', kind: 'navigate', text: 'example.com', ghost: true}]]);
});

test('⌘L\'s own address is not typed: no Tab hint or Ghost toggle until the person types', async () => {
  const bar = await draw(context({mode: 'navigate'}));
  assert.equal(field().value, 'https://active.example/');
  assert.deepEqual([browser.document.querySelector('.bar__tab-hint'), toggle()], [null, null]);
  await act(async () => bar.typed('https://active.example/x', false));
  assert.deepEqual([!!browser.document.querySelector('.bar__tab-hint'), !!toggle()], [true, true]);
});

test('without a Ghost on offer the toggle never shows, and Shift-Tab turns the bar to asking as before', async () => {
  const bar = await draw(context({ghostAvailable: false}));
  await act(async () => bar.typed('example.com', false));
  field().focus();
  await press(field(), 'Tab', {shiftKey: true});
  assert.deepEqual([toggle(), focused(), bar.present().isAsking], [null, field(), true]);
});

test('recalled memories render under a dedicated Memory section heading with the Brain icon', async () => {
  const daemon = {
    binding: async () => ({accountId: 4}),
    get: async (route: string) =>
      route.endsWith('/recents')
        ? []
        : [{id: 'c1', title: 'Launch plan discussion', updatedAt: '2026-12-04T12:00:00Z'}],
    query: async (procedure: string) => {
      if (procedure === 'models.listAvailable') return [{id: 'm1'}];
      if (procedure === 'launcher.querySignals') return {available: true, intentProbs: [0.01, 0.01, 0.01, 0.01, 0.01, 0.95], vectorSq8: '', scale: 0};
      if (procedure === 'launcher.recall') return [{path: '/Tasks/memory/projects/launch.md', title: 'Launch plan', excerpt: 'Rollout notes', chunkId: 'mem-1', similarity: 0.85}];
      return [];
    },
    mutate: async () => ({}),
  } as unknown as Daemon;
  const bar = await draw(
    context({organization: {ownerGeneration: 'o1', revision: '1', activeSpaceId: 'main', spaces: [], tabs: []}}),
    async () => daemon,
  );
  await act(async () => bar.typed('launch plan', false));
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 180))));
  await settled();
  const headings = [...browser.document.querySelectorAll('.bar__heading')].map(el => el.textContent?.trim());
  assert.ok(headings.includes('Memory'), `expected Memory heading in ${JSON.stringify(headings)}`);
  assert.equal(headings.filter(title => title === 'Chat').length, 1, 'Chat heading is not duplicated for memories');
  const memoryRow = [...browser.document.querySelectorAll('.bar__row')].find(row => row.textContent?.includes('Rollout notes'))!;
  assert.ok(memoryRow, 'memory row is drawn');
  assert.ok(memoryRow.querySelector('svg.lucide-brain'), 'memory row uses Brain icon');
  assert.equal(memoryRow.querySelector('svg.lucide-arrow-up-right'), null, 'memory row does not fall back to ArrowUpRight');
});

test('incognito ⌘T and ⌘L render the Ghost leading icon, placeholder, and private scopes without the Ghost toggle', async () => {
  const bar = await draw(context({incognito: true, ghostAvailable: false, mode: 'new-tab', activeUrl: 'https://vercel.com/login'}));
  assert.ok(browser.document.querySelector('.bar__capsule svg.lucide-ghost'), 'capsule leads with Ghost icon in incognito');
  assert.equal(browser.document.querySelector('.bar__capsule svg.lucide-search'), null);
  assert.equal(field().placeholder.length > 0, true, 'placeholder text is rendered');
  const rows = [...browser.document.querySelectorAll('.bar__row')].map(row => row.textContent?.trim());
  assert.equal(rows.length, 4, `expected blank tab + 3 private scopes, got ${JSON.stringify(rows)}`);
  assert.equal(toggle(), null, 'no redundant Ghost toggle in an already-incognito window');

  // Typing a URL still shows no Ghost toggle and commits cleanly.
  await act(async () => bar.typed('example.com', false));
  assert.equal(toggle(), null);
  await press(field(), 'Enter');
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 180))));
  await settled();
  assert.deepEqual(commits.filter(command => (command as {kind: string}).kind === 'navigate'), [{generation: 'g1', kind: 'navigate', text: 'example.com'}]);

  // ⌘L pre-fills active Incognito URL and keeps the Ghost leading icon.
  await draw(context({incognito: true, ghostAvailable: false, mode: 'navigate', activeUrl: 'https://vercel.com/login'}));
  assert.equal(field().value, 'https://vercel.com/login');
  assert.ok(browser.document.querySelector('.bar__capsule svg.lucide-ghost'));
});
