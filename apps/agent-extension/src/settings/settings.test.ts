// Settings drawn in a document: typing in search draws no page, the menu follows the address, and a row
// follows its setting (settings-shell.md acceptance 1 to 3 and 9; the pages' enabling rules).
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ComponentType} from 'react';
import type {ViteDevServer} from 'vite';
import {call, type Env} from './env.ts';
import {siteAddress} from './pages/site-engine.ts';
import {PAGES} from './pages/definitions.ts';
import {indexOf} from './search.ts';
import type {ShellProps} from './shell/Shell.tsx';
import {standInEnv, type StandInOptions} from './stand-in.ts';
import type {Tokens} from './pages/theme.ts';
import {CATALOGUE, FIRST_LISTS} from '../platform/filter-lists.ts';
import {CODING_KEYS} from '../chat/keys/keymap.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'matchMedia'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class {observe() {} disconnect() {}}});
// happy-dom has no idle callbacks; Chrome runs them once the page is idle, which a test's next timer stands in for.
Object.assign(globalThis, {requestIdleCallback: (run: () => void) => setTimeout(run), cancelIdleCallback: (id: ReturnType<typeof setTimeout>) => clearTimeout(id)});
// happy-dom has no modal dialogs' top layer; the dialog element itself is enough for these tests.
Object.assign(browser.HTMLDialogElement.prototype, {showModal(this: {open: boolean}) { this.open = true; }, close(this: {open: boolean}) { this.open = false; }});

let vite: ViteDevServer;
let act: typeof import('react').act;
let createElement: typeof import('react').createElement;
let Shell: ComponentType<ShellProps>;
let SettingsApp: typeof import('./SettingsApp.tsx').SettingsApp;
let views: Record<string, ComponentType<{env: Env}>>;
let mount: (element: ReturnType<typeof createElement>) => Promise<void>;

// Set up as the file loads: node:test counts a top-level before() against the first test's timeout.
{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const load = async <Module>(file: string) => (await vite.ssrLoadModule(file)) as Module;
  Shell = (await load<typeof import('./shell/Shell.tsx')>('/src/settings/shell/Shell.tsx')).Shell;
  SettingsApp = (await load<typeof import('./SettingsApp.tsx')>('/src/settings/SettingsApp.tsx')).SettingsApp;
  await load('/src/settings/pages/GeneralDialogs.tsx');
  views = {
    general: (await load<typeof import('./pages/General.tsx')>('/src/settings/pages/General.tsx')).General,
    appearance: (await load<typeof import('./pages/Appearance.tsx')>('/src/settings/pages/Appearance.tsx')).Appearance,
    notifications: (await load<typeof import('./pages/Notifications.tsx')>('/src/settings/pages/Notifications.tsx')).Notifications,
    shortcuts: (await load<typeof import('./pages/Shortcuts.tsx')>('/src/settings/pages/Shortcuts.tsx')).Shortcuts,
    memory: (await load<typeof import('./pages/MemoryConfigure.tsx')>('/src/settings/pages/MemoryConfigure.tsx')).MemoryConfigure,
    contextAwareness: (await load<typeof import('./pages/ContextAwareness.tsx')>('/src/settings/pages/ContextAwareness.tsx')).ContextAwareness,
    miniPopup: (await load<typeof import('./pages/MiniPopup.tsx')>('/src/settings/pages/MiniPopup.tsx')).MiniPopup,
    projects: (await load<typeof import('./pages/Projects.tsx')>('/src/settings/pages/Projects.tsx')).Projects,
    archived: (await load<typeof import('./pages/ArchivedChats.tsx')>('/src/settings/pages/ArchivedChats.tsx')).ArchivedChats,
    statistics: (await load<typeof import('./pages/Statistics.tsx')>('/src/settings/pages/Statistics.tsx')).Statistics,
    inbox: (await load<typeof import('./pages/Inbox.tsx')>('/src/settings/pages/Inbox.tsx')).Inbox,
    communications: (await load<typeof import('./pages/Communications.tsx')>('/src/settings/pages/Communications.tsx')).Communications,
    liveTab: (await load<typeof import('./pages/Experimental.tsx')>('/src/settings/pages/Experimental.tsx')).LiveTab,
    playbooks: (await load<typeof import('./pages/PlaybooksPage.tsx')>('/src/settings/pages/PlaybooksPage.tsx')).PlaybooksPage,
    widgets: (await load<typeof import('./pages/Widgets.tsx')>('/src/settings/pages/Widgets.tsx')).Widgets,
    recordings: (await load<typeof import('./pages/Recordings.tsx')>('/src/settings/pages/Recordings.tsx')).Recordings,
    routines: (await load<typeof import('./pages/Routines.tsx')>('/src/settings/pages/Routines.tsx')).Routines,
    lasso: (await load<typeof import('./pages/Lasso.tsx')>('/src/settings/pages/Lasso.tsx')).Lasso,
    webkit: (await load<typeof import('./pages/WebKit.tsx')>('/src/settings/pages/WebKit.tsx')).WebKit,
    experiments: (await load<typeof import('./pages/Experiments.tsx')>('/src/settings/pages/Experiments.tsx')).Experiments,
    developers: (await load<typeof import('./pages/Developers.tsx')>('/src/settings/pages/Developers.tsx')).Developers,
    privacy: (await load<typeof import('./pages/Privacy.tsx')>('/src/settings/pages/Privacy.tsx')).Privacy,
    skills: (await load<typeof import('./pages/Skills.tsx')>('/src/settings/pages/Skills.tsx')).Skills,
    mcps: (await load<typeof import('./pages/Mcps.tsx')>('/src/settings/pages/Mcps.tsx')).Mcps,
    detect: (await load<typeof import('./pages/Experimental.tsx')>('/src/settings/pages/Experimental.tsx')).DetectTools,
    memoryFiles: (await load<typeof import('./pages/MemoryPages.tsx')>('/src/settings/pages/MemoryPages.tsx')).MemoryFiles,
    memoryHistory: (await load<typeof import('./pages/MemoryPages.tsx')>('/src/settings/pages/MemoryPages.tsx')).MemoryHistory,
    agent: (await load<typeof import('./pages/Agent.tsx')>('/src/settings/pages/Agent.tsx')).Agent,
    permissions: (await load<typeof import('./pages/Permissions.tsx')>('/src/settings/pages/Permissions.tsx')).Permissions,
    computerUse: (await load<typeof import('./pages/ComputerUse.tsx')>('/src/settings/pages/ComputerUse.tsx')).ComputerUse,
    account: (await load<typeof import('./pages/Account.tsx')>('/src/settings/pages/Account.tsx')).Account,
    models: (await load<typeof import('./pages/Models.tsx')>('/src/settings/pages/Models.tsx')).Models,
    channels: (await load<typeof import('./pages/Channels.tsx')>('/src/settings/pages/Channels.tsx')).Channels,
    shared: (await load<typeof import('./pages/Shared.tsx')>('/src/settings/pages/Shared.tsx')).Shared,
    spaces: (await load<typeof import('./pages/Spaces.tsx')>('/src/settings/pages/Spaces.tsx')).Spaces,
    liveFolders: (await load<typeof import('./pages/LiveFolders.tsx')>('/src/settings/pages/LiveFolders.tsx')).LiveFolders,
  };
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  ({act, createElement} = react);
  let root: ReturnType<typeof createRoot> | undefined;
  mount = async element => {
    if (root) act(() => root!.unmount());
    browser.document.body.innerHTML = '';
    root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
    await act(async () => root!.render(element));
    unmount = () => act(() => root!.unmount());
    await settled();
  };
}
let unmount = () => {};
// The last page is taken down too: one that polls would otherwise keep the run alive.
after(() => (unmount(), vite.close()));

/** Lets the page's reads and writes land and be drawn. */
const settled = () => act(async () => void (await new Promise(resolve => setTimeout(resolve, 5))));
const all = <Kind extends Element = HTMLElement>(selector: string) => [...browser.document.querySelectorAll(selector)] as unknown as Kind[];
/** Settles until something is drawn: for code the page loads after its first paint, such as General's import dialog. */
async function drawn(selector: string) {
  for (let tries = 0; tries < 400 && !browser.document.querySelector(selector); tries++) await settled();
  assert.ok(browser.document.querySelector(selector), `${selector} was never drawn`);
}
/** A row menu mounts its items as it opens (Kit's RowMenu): this opens every menu on the page, as the browser would. */
const openMenus = () => act(() => all('.kit-menu[popover]').forEach(menu => menu.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {newState: 'open'}) as unknown as Event)));
const labelOf = (element: Element) => [...element.childNodes].filter(node => !(node as Element).classList?.contains('kit-menu__shortcut')).map(node => node.textContent).join('').trim();
const texts = (selector: string) => all(selector).map(element => labelOf(element));
/** A row's control, whichever element it is. */
type Control = HTMLElement & {checked: boolean; disabled: boolean; value: string; selectedIndex: number; options: ArrayLike<{textContent: string | null}>};
/** The row with this title: its description and its control. */
function row(title: string) {
  const found = all('.settings-row').find(each => each.querySelector('.settings-row__title')?.textContent === title);
  return found && {description: found.querySelector('.settings-row__description')?.textContent ?? undefined, control: (found.querySelector('input, select, .settings-row__control button') as Control | null) ?? undefined, element: found};
}
/** A row's keys as drawn: one keycap each. */
const caps = (title: string) => [...row(title)!.element.querySelectorAll('.kit-keycap')].map(cap => cap.textContent).join(' ');
const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const proto = field.tagName === 'TEXTAREA' ? browser.HTMLTextAreaElement.prototype : browser.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, value);
  field.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
};
/** Picks the option with this label, as a person does, and tells the page. */
const choose = (select: HTMLElement & {value: string}, label: string) => {
  select.value = [...(select as unknown as HTMLSelectElement).options].find(option => option.textContent === label)!.value;
  select.dispatchEvent(new browser.Event('change', {bubbles: true}) as unknown as Event);
};
const press = (element: Element, key: string) => element.dispatchEvent(new browser.KeyboardEvent('keydown', {key, bubbles: true, cancelable: true}) as unknown as Event);
const page = async (name: string, options: StandInOptions = {}, capabilities?: {isEligible: boolean; hasMiniPopup: boolean}) => {
  const env = standInEnv(options);
  if (['memory', 'contextAwareness', 'communications', 'experiments', 'lasso', 'mcps', 'agent', 'permissions', 'computerUse', 'notifications', 'account', 'models'].includes(name) && options.health !== null) await env.settings.load();
  await mount(createElement(views[name]!, {env, ...(capabilities ? {capabilities} : {})}));
  return env;
};

test('General: Aux made the default elsewhere (macOS\'s own dialog, System Settings) takes the banner away when the window is back', async () => {
  const env = await page('general');
  assert.equal(all('.settings-banner').length, 1);
  await (env.prefs as unknown as {setAsDefaultBrowser(): Promise<unknown>}).setAsDefaultBrowser();
  await act(async () => void browser.dispatchEvent(new browser.Event('focus')));
  await settled();
  assert.equal(all('.settings-banner').length, 0);
});

test('Shared, signed out: its row offers Sign In, which starts signing in as Account does (shared-collections.md 4.3)', async () => {
  const env = await page('shared', {account: 'local'});
  const signIn = row('Sign in to share')!.control!;
  assert.equal(signIn.textContent, 'Sign In');
  await act(async () => signIn.click());
  assert.deepEqual(env.calls.at(-1), ['open', 'aux-setup.html#/auth/sign-in']);
});

test('Shared: a link shared from the sidebar while the page is open is listed at once, with no reload (762)', async () => {
  const env = await page('shared');
  const titles = () => texts('.settings-shared__row .settings-row__title');
  assert.equal(titles().includes('Tabs from Work'), false);
  // The sidebar shares through the daemon, which then says the list changed.
  await env.daemon.mutate('collections.share', {accountId: 4, source: {kind: 'tabs', title: 'Tabs from Work', tabs: [{title: 'A', url: 'https://a.example/'}]}});
  await act(async () => env.emit('collections:changed', {accountId: 4}));
  await settled();
  assert.equal(titles()[0], 'Tabs from Work');
});

test('Live folders: the sidebar’s + menu opens New on the page and Space, previews the page’s feed and creates it there', async () => {
  const env = await page('liveFolders', {query: new URLSearchParams({new: '1', space: '00000000-0000-4000-8000-000000000002', url: 'https://news.example/'})});
  await settled();
  const field = (label: string) => all<HTMLInputElement>('dialog[open] .settings-field').find(each => each.querySelector('span')?.textContent === label)?.querySelector('input, select') as unknown as Control;
  assert.equal(field('Address').value, 'https://news.example/');
  assert.deepEqual(texts('dialog[open] .settings-live-folders__items li').slice(0, 1), ['Story 1']);
  assert.equal(field('Name (optional)').getAttribute('placeholder'), 'Example News');
  assert.deepEqual(Array.from(field('Feed').options).map(option => option.textContent), ['Example News', 'Comments']);
  await act(async () => all('dialog[open] .kit-dialog__buttons button').find(button => button.textContent === 'Create')!.click());
  await settled();
  assert.deepEqual(env.calls.find(([path]) => path === 'liveFolders.create'), ['liveFolders.create', {accountId: 4, spaceId: '00000000-0000-4000-8000-000000000002', source: {kind: 'feed', url: 'https://news.example/feed.xml'}}]);
  assert.deepEqual(env.toaster.toasts.get().map(toast => toast.title), ['Added “Example News” to Work.']);
});

test('Live folders: a folder changed elsewhere is shown at once without asking GitHub again, and Stop Updating asks nothing', async () => {
  const env = await page('liveFolders');
  const titles = () => texts('.settings-live-folders__row .settings-row__title');
  assert.equal(titles().length, 4);
  await env.daemon.mutate('liveFolders.remove', {accountId: 4, id: 'l1'});
  await act(async () => env.emit('live-folders:changed', {accountId: 4}));
  await settled();
  assert.equal(titles().length, 3);
  // Only opening the page asks afresh how GitHub is reached: a change read again never raises 1Password or starts gh.
  const lists = env.calls.filter(([path]) => path === 'liveFolders.list').map(([, input]) => input);
  assert.deepEqual([lists[0], lists.at(-1)], [{accountId: 4, checkGithub: true}, {accountId: 4}]);
  openMenus();
  await act(async () => all('.kit-menu [role="menuitem"]').find(item => item.textContent === 'Stop Updating')!.click());
  await settled();
  assert.equal(all('dialog[open]').length, 0);
  assert.equal(titles().length, 2);
  assert.deepEqual(env.toaster.toasts.get().map(toast => toast.title), ['“Review requests” is now an ordinary folder.']);
});

test('Live folders: one not in this Mac’s sidebar says so, names no Space, and Add to Sidebar puts it in the Space chosen', async () => {
  const env = await page('liveFolders');
  const bugs = () => all('.settings-live-folders__row').find(each => each.querySelector('.settings-row__title')?.textContent === 'Bugs in aux')!;
  const lines = () => Array.from(bugs().querySelectorAll('.settings-row__description')).map(line => line.textContent);
  assert.deepEqual(lines(), ['GitHub · is:issue label:bug in octocat/Aux', 'Not in the sidebar on this Mac, so it isn’t updating']);
  // Refresh can do nothing for it; Add to Sidebar is what it needs.
  assert.deepEqual(Array.from(bugs().querySelectorAll('.settings-buttons > button')).map(button => button.textContent).filter(Boolean), ['Add to Sidebar…']);
  await act(async () => (bugs().querySelector('.settings-buttons > button') as HTMLButtonElement).click());
  await settled();
  assert.deepEqual(texts('dialog[open] h2'), ['Add to Sidebar']);
  // It starts from the Space the window is in (Work), not the first listed.
  const select = all<HTMLSelectElement>('dialog[open] select')[0]!;
  assert.equal(select.options[select.selectedIndex]?.textContent, 'Work');
  await act(async () => all('dialog[open] .kit-dialog__buttons button').find(button => button.textContent === 'Add')!.click());
  await settled();
  assert.deepEqual(env.calls.find(([path]) => path === 'liveFolders.place'), ['liveFolders.place', {accountId: 4, id: 'l4', spaceId: '00000000-0000-4000-8000-000000000002'}]);
  assert.equal(all('dialog[open]').length, 0);
  assert.deepEqual(env.toaster.toasts.get().map(toast => toast.title), ['Added “Bugs in aux” to Work.']);
  assert.equal(lines()[0], 'GitHub · is:issue label:bug in octocat/Aux · Work');
});

test('Live folders: New Live Folder opened without a Space starts from the Space the window is in', async () => {
  const env = await page('liveFolders', {query: new URLSearchParams({new: '1', url: 'https://news.example/'})});
  await settled();
  const space = all<HTMLSelectElement>('dialog[open] select[aria-label="Space"]')[0]!;
  assert.equal(space.options[space.selectedIndex]?.textContent, 'Work');
  await act(async () => all('dialog[open] .kit-dialog__buttons button').find(button => button.textContent === 'Create')!.click());
  await settled();
  assert.equal((env.calls.find(([path]) => path === 'liveFolders.create')![1] as {spaceId: string}).spaceId, '00000000-0000-4000-8000-000000000002');
});

test('Live folders: a folder that waits for the browser’s other Spaces is never said to be added', async () => {
  const env = await page('liveFolders', {liveFolders: 'deferring', query: new URLSearchParams({new: '1', space: '00000000-0000-4000-8000-000000000001', url: 'https://news.example/'})});
  await settled();
  await act(async () => all('dialog[open] .kit-dialog__buttons button').find(button => button.textContent === 'Create')!.click());
  await settled();
  assert.deepEqual(env.toaster.toasts.get().map(toast => toast.title), ['“Example News” goes into Home once Aux has loaded your Spaces.']);
});

test('Live folders: none yet is one calm line and New Live Folder; a token is saved and never shown back', async () => {
  const env = await page('liveFolders', {liveFolders: 'empty'});
  assert.equal(row('No live folders yet')!.control!.textContent, 'New Live Folder');
  assert.equal(row('Connection')!.description, 'Not connected: run gh auth login in Terminal, or save a token');
  const token = row('Token')!.control as unknown as HTMLInputElement;
  assert.equal(token.type, 'password');
  await act(async () => type(token, ' ghp_abc '));
  await act(async () => all('.settings-live-folders__token button').find(button => button.textContent === 'Save')!.click());
  await settled();
  assert.deepEqual(env.calls.find(([path]) => path === 'liveFolders.setGithubToken'), ['liveFolders.setGithubToken', {accountId: 4, token: 'ghp_abc'}]);
  assert.equal(token.value, '');
  assert.equal(row('Connection')!.description, 'Using a saved token as octocat');
});

test('Spaces: an export is saved as a download, never through the save panel that asks about edits (758)', async () => {
  let asked = 0;
  Object.assign(browser, {showSaveFilePicker: async () => void asked++});
  try {
    const env = await page('spaces');
    await act(async () => row('Export Spaces')!.control!.click());
    await settled();
    assert.deepEqual([asked, env.calls.filter(([name]) => name === 'saveFile'), env.toaster.toasts.get().map(toast => toast.title)], [0, [['saveFile', 'Aux Spaces.auxspaces', 24]], ['Exported.']]);
  } finally {
    delete (browser as unknown as {showSaveFilePicker?: unknown}).showSaveFilePicker;
  }
});

test('Spaces: an import sends the chosen file text once, not a serialization of its review object', async () => {
  const env = await page('spaces');
  const rawText = `{
  "format": "aux.spaces",
  "version": 1,
  "exportedAt": "2026-12-03T12:00:00.000Z",
  "app": {"name": "Aux", "version": "test"},
  "spaces": [{
    "id": "00000000-0000-4000-8000-000000000009",
    "name": "Imported",
    "icon": "",
    "isolated": false,
    "theme": null,
    "mode": "system",
    "sync": true,
    "pinned": [],
    "tabs": [],
    "bookmarks": {},
    "complete": true,
    "extra": "only the original text keeps this"
  }],
  "extra": true
}
`;
  const field = all<HTMLInputElement>('input[aria-label="Spaces file"]')[0]!;
  Object.defineProperty(field, 'files', {value: [new browser.File([rawText], 'Imported.auxspaces', {type: 'application/json'})], configurable: true});
  await act(async () => void field.dispatchEvent(new browser.Event('change', {bubbles: true}) as unknown as Event));
  await settled();
  assert.deepEqual(texts('dialog[open] .settings-spaces__name'), ['Imported']);
  await act(async () => button('Import', 'dialog[open]').click());
  await settled();
  const imported = env.calls.find(([path]) => path === 'spaces.import')![1] as {text: string; indexes: number[]};
  assert.deepEqual([imported.text, imported.indexes], [rawText, [0]]);
  assert.equal(env.toaster.toasts.get().map(toast => toast.title).includes('Imported 1 Space.'), true);
});

test('Spaces: a file of Spaces all already here, as one this Mac just exported, is ready to import as copies, and the dialog says why Import is off when nothing is ticked', async () => {
  const env = await page('spaces');
  const space = (n: number, name: string) => ({id: `00000000-0000-4000-8000-00000000000${n}`, name, icon: '', isolated: false, theme: null, mode: 'system', sync: true, pinned: [], tabs: [], bookmarks: {}, complete: true});
  const rawText = JSON.stringify({format: 'aux.spaces', version: 1, exportedAt: '2026-12-04T12:00:00.000Z', app: {name: 'Aux', version: 'test'}, spaces: [space(1, 'Home'), space(2, 'Work')]});
  const field = all<HTMLInputElement>('input[aria-label="Spaces file"]')[0]!;
  Object.defineProperty(field, 'files', {value: [new browser.File([rawText], 'Aux Spaces.auxspaces', {type: 'application/json'})], configurable: true});
  await act(async () => void field.dispatchEvent(new browser.Event('change', {bubbles: true}) as unknown as Event));
  await settled();
  const boxes = () => all<HTMLInputElement>('dialog[open] input[type="checkbox"]');
  const note = () => all('dialog[open] p').map(each => each.textContent)[0];
  assert.deepEqual([boxes().map(box => box.checked), note(), button('Import', 'dialog[open]').disabled], [[true, true], 'These Spaces are already here. Importing them adds copies, after the Spaces here.', false]);
  for (const box of boxes()) await act(async () => box.click());
  assert.deepEqual([note(), button('Import', 'dialog[open]').disabled], ['Tick the Spaces to import.', true]);
  await act(async () => boxes()[1]!.click());
  await act(async () => button('Import', 'dialog[open]').click());
  await settled();
  assert.deepEqual((env.calls.find(([path]) => path === 'spaces.import')![1] as {indexes: number[]}).indexes, [1]);
});

test('Spaces: sign-in status, separating a shared Space, sharing with another group, cancellation, and errors', async () => {
  const shared = [
    {spaceId: 's1', groupKey: 'default', name: 'Personal', icon: '', isolated: false, sync: true, complete: true, pins: 0, tabs: 0, bookmarks: 734},
    {spaceId: 's2', groupKey: 'default', name: 'Work', icon: '', isolated: false, sync: false, complete: true, pins: 0, tabs: 0, bookmarks: 0},
  ];
  const env = await page('spaces', {spaces: shared});
  assert.deepEqual([row('Personal')!.description, row('Work')!.description], ['734 bookmarks · Shares sign-ins with Work', 'Empty · Shares sign-ins with Personal · On this Mac only']);
  await openMenus();
  const workMenu = row('Work')!.element.querySelector('.kit-menu')!;
  assert.deepEqual([...workMenu.querySelectorAll('[role="menuitem"]')].map(item => item.textContent?.trim()), ['Use separate sign-ins…', 'Export this Space…', 'Export as bookmarks…']);
  assert.equal(workMenu.querySelectorAll('hr.kit-menu__separator').length, 1, 'hairline divider separates sign-in items from export items');
  await act(async () => ([...workMenu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')][0]!).click());
  await settled();
  assert.deepEqual(env.calls.find(([name]) => name === 'moveSpaceSignIns'), ['moveSpaceSignIns', {spaceId: 's2'}]);
  assert.deepEqual([row('Personal')!.description, row('Work')!.description], ['734 bookmarks · Own sign-ins', 'Empty · Own sign-ins · On this Mac only'], 'list refreshes after move');

  // Now share Work back into Personal's group.
  await openMenus();
  const workMenuAfter = row('Work')!.element.querySelector('.kit-menu')!;
  assert.deepEqual([...workMenuAfter.querySelectorAll('[role="menuitem"]')].map(item => item.textContent?.trim()), ['Share sign-ins with Personal…', 'Export this Space…', 'Export as bookmarks…']);
  await act(async () => ([...workMenuAfter.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')][0]!).click());
  await settled();
  assert.deepEqual(env.calls.filter(([name]) => name === 'moveSpaceSignIns').at(-1), ['moveSpaceSignIns', {spaceId: 's2-moved', targetGroupKey: 'default'}]);
  assert.deepEqual([row('Personal')!.description, row('Work')!.description], ['734 bookmarks · Shares sign-ins with Work', 'Empty · Shares sign-ins with Personal · On this Mac only']);

  // Cancelling the native confirmation sheet keeps the page quiet (no error toast).
  const cancelled = await page('spaces', {spaces: shared, moveSpaceSignInsResult: {moved: false}});
  await openMenus();
  await act(async () => (row('Work')!.element.querySelector<HTMLButtonElement>('[role="menuitem"]')!).click());
  await settled();
  assert.deepEqual(cancelled.toaster.toasts.get(), []);

  // A rejection from moveSpaceSignIns surfaces an error toast with the message.
  const failed = await page('spaces', {spaces: shared, failing: {moveSpaceSignIns: 'Another move is already running.'}});
  await openMenus();
  await act(async () => (row('Work')!.element.querySelector<HTMLButtonElement>('[role="menuitem"]')!).click());
  await settled();
  assert.deepEqual(failed.toaster.toasts.get().map(toast => [toast.kind, toast.title, toast.description]), [['error', 'Couldn’t change sign-ins for this Space.', 'Another move is already running.']]);
});

test('Spaces: with 3+ other groups, Change sign-ins… opens a target picker dialog; a lone Space or missing API hides sign-in items', async () => {
  const four = [
    {spaceId: 's1', groupKey: 'default', name: 'Personal', icon: '', isolated: false, sync: true, complete: true, pins: 1, tabs: 0, bookmarks: 0},
    {spaceId: 's2', groupKey: 'g-work', name: 'Work', icon: '', isolated: true, sync: true, complete: true, pins: 0, tabs: 0, bookmarks: 0},
    {spaceId: 's3', groupKey: 'g-work', name: 'Client', icon: '', isolated: true, sync: true, complete: true, pins: 0, tabs: 0, bookmarks: 0},
    {spaceId: 's4', groupKey: 'g-school', name: 'School', icon: '', isolated: true, sync: true, complete: true, pins: 0, tabs: 0, bookmarks: 0},
    {spaceId: 's5', groupKey: 'g-play', name: 'Play', icon: '', isolated: true, sync: true, complete: true, pins: 0, tabs: 0, bookmarks: 0},
  ];
  const env = await page('spaces', {spaces: four});
  await openMenus();
  const personalMenu = row('Personal')!.element.querySelector('.kit-menu')!;
  assert.deepEqual([...personalMenu.querySelectorAll('[role="menuitem"]')].map(item => item.textContent?.trim()), ['Change sign-ins…', 'Export this Space…', 'Export as bookmarks…']);
  await act(async () => ([...personalMenu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')][0]!).click());
  await settled();
  assert.equal(texts('dialog[open] h2')[0], 'Change sign-ins');
  const options = () => all<HTMLButtonElement>('dialog[open] [role="radio"]');
  assert.deepEqual(options().map(option => [option.textContent?.trim(), option.getAttribute('aria-checked')]), [
    ['WorkShares sign-ins with Client', 'true'],
    ['School', 'false'],
    ['Play', 'false'],
  ]);
  await act(async () => void press(options()[0]!, 'ArrowDown'));
  assert.equal(options()[1]!.getAttribute('aria-checked'), 'true', 'ArrowDown moves selection inside the radiogroup');
  await click('Continue');
  await settled();
  assert.equal(all('dialog[open]').length, 0);
  assert.deepEqual(env.calls.find(([name]) => name === 'moveSpaceSignIns'), ['moveSpaceSignIns', {spaceId: 's1', targetGroupKey: 'g-school'}]);
  assert.equal(row('Personal')!.description, '1 pin · Shares sign-ins with School');

  // Lone Space: no sign-in text, no sign-in actions, no divider.
  await page('spaces', {spaces: [four[0]!]});
  assert.equal(row('Personal')!.description, '1 pin');
  await openMenus();
  assert.deepEqual([texts('.kit-menu [role="menuitem"]'), all('.kit-menu hr').length], [['Export this Space…', 'Export as bookmarks…'], 0]);

  // Missing moveSpaceSignIns API: hides sign-in items with no divider.
  await page('spaces', {spaces: four.slice(0, 2), missingPrefs: ['moveSpaceSignIns']});
  await openMenus();
  assert.deepEqual([all('.kit-menu hr').length, [...row('Personal')!.element.querySelectorAll('.kit-menu [role="menuitem"]')].map(item => item.textContent?.trim())], [0, ['Export this Space…', 'Export as bookmarks…']]);
});

// ---- The shell

test('a direct Settings route loads its own page and focuses the requested row when it is drawn', async () => {
  const env = standInEnv({query: new URLSearchParams({focusField: 'Zoom level'})});
  await mount(createElement(SettingsApp, {env, page: 'appearance', capabilities: {isEligible: false, hasMiniPopup: true}}));
  await act(async () => { await vite.ssrLoadModule('/src/settings/pages/Appearance.tsx'); });
  assert.equal(all('[data-settings-field="Zoom level"]')[0]?.classList.contains('settings-flash'), true);
  assert.equal(all('[aria-current="page"]').some(item => item.textContent?.trim() === 'Appearance'), true);
});

async function shell(pageName: string, more: Partial<ShellProps> = {}) {
  const went: string[] = [];
  let draws = 0;
  const Probe = () => (draws++, createElement('p', {'data-settings-field': 'Zoom level'}, 'the page'));
  const props: ShellProps = {page: pageName, capabilities: {isEligible: false, hasMiniPopup: true}, index: indexOf(PAGES), toaster: standInEnv().toaster, navigate: to => void went.push(to), open: to => void went.push(to), children: createElement(Probe), ...more};
  await mount(createElement(Shell, props));
  return {went, draws: () => draws};
}

test('a widget editor opens at the top even after scrolling Discover, and refreshes preserve the reading position', async () => {
  const {createRoot} = await import('react-dom/client');
  const container = browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement;
  const root = createRoot(container);
  const props: ShellProps = {page: 'experiments/widgets', capabilities: {isEligible: false, hasMiniPopup: true},
    index: [], toaster: standInEnv().toaster, navigate() {}, open() {}, children: null};
  const draw = (subpage: string) => act(async () => root.render(createElement(Shell, {...props, subpage})));
  try {
    await draw('discover=1');
    const area = container.querySelector<HTMLElement>('.settings__scroll')!;
    const scrolls: number[] = [];
    Object.assign(area, {scrollTo: ({top}: ScrollToOptions) => scrolls.push(top!)});
    await draw('template=1');
    await draw('template=1');
    assert.deepEqual(scrolls, [0]);
    await draw('');
    assert.deepEqual(scrolls, [0, 0]);
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

test('a field the page has not drawn brings its section into view after 2 s, and nothing is watched after that (SET-5)', async () => {
  // Appearance's Browsing section, drawn without the row (a row some states leave out).
  const Page = () => createElement('div', {'data-settings-section': 'Browsing'}, createElement('h2', null, 'Browsing'));
  await mount(createElement(Shell, {page: 'appearance', capabilities: {isEligible: false, hasMiniPopup: true}, index: indexOf(PAGES), toaster: standInEnv().toaster, focus: 'Zoom level', navigate: () => {}, open: () => {}, children: createElement(Page)}));
  const heading = () => all('.settings__content [data-settings-section="Browsing"] h2')[0]!;
  assert.equal(heading().classList.contains('settings-flash'), false, 'it waits for the field first');
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 2_100))));
  assert.equal(heading().classList.contains('settings-flash'), true);
  const late = Object.assign(browser.document.createElement('p'), {textContent: 'Zoom level'});
  late.setAttribute('data-settings-field', 'Zoom level');
  await act(async () => void heading().after(late as never));
  await settled();
  assert.equal(late.classList.contains('settings-flash'), false, 'a row drawn later does not move the page');
});

test('a row search brought into view stays in the middle while the page above it is still drawing, until the person scrolls (758)', async () => {
  const observers: {sizes: (() => void)[]; watched: number} = {sizes: [], watched: 0};
  const before = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(changed: () => void) {
      observers.sizes.push(changed);
    }
    observe() {
      observers.watched++;
    }
    disconnect() {
      observers.sizes = [];
    }
  } as unknown as typeof ResizeObserver;
  const centred: number[] = [];
  let top = 900;
  const Page = () => createElement('p', {'data-settings-field': 'Zoom level', ref: (row: HTMLElement | null) => void (row && Object.assign(row, {scrollIntoView: () => void centred.push(top), getBoundingClientRect: () => ({top})}))}, 'Zoom level');
  try {
    await mount(createElement(Shell, {page: 'appearance', capabilities: {isEligible: false, hasMiniPopup: true}, index: indexOf(PAGES), toaster: standInEnv().toaster, focus: 'Zoom level', navigate: () => {}, open: () => {}, children: createElement(Page)}));
    assert.deepEqual([centred, observers.watched > 0], [[900], true]);
    // A section above it arrives: the row is further down the page, and is brought back to the middle.
    top = 1500;
    observers.sizes.forEach(changed => changed());
    // A size that leaves the row where it was asks for nothing.
    observers.sizes.forEach(changed => changed());
    assert.deepEqual(centred, [900, 1500]);
    // The person scrolls: the page is theirs, and nothing moves it after.
    all('.settings__scroll')[0]!.dispatchEvent(new browser.Event('wheel') as unknown as Event);
    top = 2100;
    observers.sizes.forEach(changed => changed());
    assert.deepEqual([centred, observers.sizes.length], [[900, 1500], 0]);
  } finally {
    globalThis.ResizeObserver = before;
  }
});

test('typing in Settings search draws its results and never the page', async () => {
  const {draws, went} = await shell('general');
  const field = all<HTMLInputElement>('.settings-search__field')[0]!;
  const before = draws();
  await act(async () => field.focus());
  for (const typed of ['z', 'zo', 'zoo', 'zoom']) await act(async () => type(field, typed));
  assert.deepEqual([draws() - before, texts('.settings-search__title')[0], field.getAttribute('aria-expanded')], [0, 'Zoom level', 'true']);
  // Enter opens the selected result, clears the query and goes to its page.
  await act(async () => void press(field, 'Enter'));
  assert.deepEqual([went, field.value, all('.settings-search__results').length], [['appearance'], '', 0]);
});

test('search: arrows move the selection, Escape clears, and nothing found says so', async () => {
  await shell('general');
  const field = all<HTMLInputElement>('.settings-search__field')[0]!;
  await act(async () => (field.focus(), type(field, 'tab')));
  const selected = () => all('.settings-search__result').findIndex(result => result.getAttribute('aria-selected') === 'true');
  await act(async () => void press(field, 'ArrowDown'));
  await act(async () => void press(field, 'ArrowDown'));
  assert.equal(selected(), 2);
  await act(async () => void press(field, 'ArrowUp'));
  assert.deepEqual([selected(), field.getAttribute('aria-activedescendant')?.endsWith('-1')], [1, true]);
  await act(async () => type(field, 'qqqq'));
  assert.deepEqual(texts('.settings-search__none'), ['No settings found']);
  await act(async () => void press(field, 'Escape'));
  assert.equal(field.value, '');
});

test('the menu marks the current page and Memory opens and closes like a folder', async () => {
  await shell('memories/settings');
  const current = () => texts('.settings-menu__item[aria-current="page"]');
  const submenu = () => all('.settings-menu__children')[0]!;
  assert.deepEqual([current(), submenu().dataset.open, submenu().hasAttribute('inert')], [['Memory settings'], 'true', false]);
  assert.deepEqual(['Communications', 'Experimental'].filter(label => texts('.settings-menu__label').includes(label)), []);
  const folder = all<HTMLButtonElement>('.settings-menu__folder > button')[0]!;
  await act(async () => folder.click());
  assert.deepEqual([folder.getAttribute('aria-expanded'), submenu().hasAttribute('inert')], ['false', true]);
  await act(async () => folder.click());
  assert.deepEqual([current(), folder.getAttribute('aria-expanded'), submenu().hasAttribute('inert')], [['Memory settings'], 'true', false]);
  await shell('plugins/mcps');
  assert.deepEqual([current(), submenu().dataset.open, submenu().hasAttribute('inert')], [['Skills & MCPs'], 'false', true]);
});

test('Settings categories collapse and keyboard navigation skips hidden destinations', async () => {
  await shell('general');
  const button = (name: string) => all<HTMLButtonElement>('.settings-menu button').find(item => item.textContent === name)!;
  const browserGroup = button('Browser');
  await act(async () => browserGroup.click());
  assert.equal(browserGroup.getAttribute('aria-expanded'), 'false');
  assert.ok(button('Browser engine').closest('[hidden]'));
  await act(async () => void press(browserGroup, 'ArrowDown'));
  assert.equal(document.activeElement, button('Customize'));
  await act(async () => browserGroup.click());
  await act(async () => void press(browserGroup, 'ArrowDown'));
  assert.equal(document.activeElement, button('Privacy & Security'));
});

test('embedded, the menu column is absent; a full-page page gets no page column', async () => {
  await shell('general', {isEmbedded: true});
  assert.deepEqual([all('.settings__menu').length, all('.settings__column').length], [0, 1]);
  await shell('experiments/live-tab');
  assert.deepEqual([all('.settings__column').length, all('.settings__full').length], [0, 1]);
});


test('Context Awareness: a capture setting saves only itself, privacy rules are added, and clearing is confirmed', async () => {
  const env = await page('contextAwareness');
  assert.equal(row('Capture activity')?.control?.checked, true);
  assert.equal(row('Screen Recording')?.description, 'Not allowed');
  assert.equal(row('Captured activity')?.description, '18 MB stored · 42 summaries');
  await act(async () => row('Screen OCR')!.control!.click());
  await settled();
  // Only the field: a pause the daemon wrote meanwhile stays.
  assert.deepEqual(env.calls.findLast(([path]) => path === 'settings.patch'), ['settings.patch', {accountId: 4, key: 'contextAwareness', patch: {screenOcr: false}}]);
  await act(async () => all<HTMLButtonElement>('button.settings-row--pressable').find(each => each.textContent?.includes('Block a website'))!.click());
  await settled();
  const field = all<HTMLInputElement>('dialog[open] input[aria-label="Website domain"]')[0]!;
  await act(async () => type(field, 'https://social.example/path'));
  await settled();
  await act(async () => all<HTMLButtonElement>('dialog[open] button').find(button => button.textContent === 'Block website')!.click());
  await settled();
  const ruleWrite = env.calls.findLast(([path]) => path === 'settings.patch') as [string, {patch: {rules: {scope: string; urlDomain?: string}[]}}];
  assert.deepEqual([Object.keys(ruleWrite[1].patch), ruleWrite[1].patch.rules.at(-1)?.urlDomain], [['rules'], 'social.example']);
  await act(async () => all<HTMLButtonElement>('button.settings-row--pressable').find(each => each.textContent?.includes('Clear all activity'))!.click());
  await settled();
  await act(async () => all<HTMLButtonElement>('dialog[open] [data-confirm]')[0]!.click());
  await settled();
  assert.deepEqual(env.calls.findLast(([path]) => path === 'contextAwareness.clear')?.[1], {accountId: 4, target: {kind: 'all'}});
});

test('Context Awareness: the block list waits while a rule saves, so a second edit builds on the saved list (SET-3)', async () => {
  const saved = Promise.withResolvers<void>();
  await page('contextAwareness', {writeGate: saved.promise});
  const blockSite = () => all<HTMLButtonElement>('button.settings-row--pressable').find(each => each.textContent?.includes('Block a website'))!;
  await act(async () => row('Screen OCR')!.control!.click());
  assert.equal(blockSite().disabled, true, 'while contextAwareness saves');
  saved.resolve();
  await settled();
  assert.equal(blockSite().disabled, false);
});

// ---- General

test('General: a switch waits for the browser, is disabled while saving, and shows its failure', async () => {
  const browserAnswers = Promise.withResolvers<void>();
  const env = await page('general', {writeGate: browserAnswers.promise, failing: {setSpellCheckEnabled: ''}});
  const pip = () => row('Auto Picture-in-Picture')!.control!;
  assert.deepEqual([pip().checked, pip().disabled], [true, false]);
  await act(async () => pip().click());
  assert.deepEqual([pip().checked, pip().disabled], [true, true], 'the old value shows until the browser confirms');
  await act(async () => browserAnswers.resolve());
  await settled();
  assert.deepEqual([pip().checked, pip().disabled, env.calls.at(-1)], [false, false, ['setAutoPipEnabled', false]]);
  await act(async () => row('Spell check')!.control!.click());
  await settled();
  assert.deepEqual([row('Spell check')!.control!.checked, env.toaster.toasts.get().map(toast => toast.title)], [true, ['Could not update spell check.']]);
});

test('General: Ask before quitting moves at once and goes back on failure', async () => {
  const browserAnswers = Promise.withResolvers<void>();
  const env = await page('general', {writeGate: browserAnswers.promise, failing: {setConfirmToQuitEnabled: 'Managed by policy.'}});
  const quit = () => row('Ask before quitting')!.control!;
  await act(async () => quit().click());
  assert.equal(quit().checked, false);
  await act(async () => browserAnswers.resolve());
  await settled();
  assert.deepEqual([quit().checked, env.toaster.toasts.get().map(toast => toast.title)], [true, ['Managed by policy.']]);
});

test('General: Show Aux in the menu bar writes the browser’s switch, at once', async () => {
  const env = await page('general');
  const shown = () => row('Show Aux in the menu bar')!.control!;
  assert.equal(shown().checked, true);
  await act(async () => shown().click());
  await settled();
  assert.deepEqual([shown().checked, env.calls.at(-1)], [false, ['setMenuBarItemShown', false]]);
});

test('General: rows follow what the browser has; without the API the page still draws', async () => {
  await page('general', {missingPrefs: ['getConfirmToQuitEnabled', 'getAutoPipEnabled']});
  assert.deepEqual([row('Ask before quitting'), row('Auto Picture-in-Picture'), row('Live Caption')], [undefined, undefined, undefined]);
  assert.equal(row('Preferred languages')?.description, 'English (United States), Portuguese (Portugal) +1 more');
  await page('general', {missingPrefs: 'all', health: null});
  assert.deepEqual([row('Default search engine')?.description, row('Default search engine')?.control?.disabled, row('Browser')?.description, row('Background service')?.description, row('Spell check')?.description, all('.settings-banner').length], ['Search engine settings are unavailable', true, 'Browser update controls unavailable', 'Background service is not responding. Restart Aux.', 'Spell check settings are unavailable', 0]);
  assert.deepEqual(texts('.settings-section__heading'), ['Search & tabs', 'Browsing & media', 'Language', 'Screenshots', 'Import', 'About Aux']);
  await page('developers', {missingPrefs: 'all'});
  assert.equal(row('Developer mode')!.control!.disabled, true);
});

test('General: the banner sets Aux as the default and is gone; New tab mode is stored with no request', async () => {
  const env = await page('general');
  assert.deepEqual(texts('.settings-banner__text'), ['Aux works best as your default browser']);
  await act(async () => all<HTMLButtonElement>('.settings-banner button')[0]!.click());
  await settled();
  assert.equal(all('.settings-banner').length, 0);
  const mode = row('New tab mode')!.control!;
  await act(async () => choose(mode, 'Aux'));
  assert.equal(env.localStorage.getItem('aux.new-tab.omnibox-mode.v2'), 'ask');
  assert.deepEqual(env.calls, [['checkForUpdates', false], ['updates.status', {accountId: 4, refresh: false}], ['setAsDefaultBrowser']]);
});

test('General scopes CLI status, individual and bulk updates, and both refreshes to the bound account', async () => {
  const env = await page('general');
  await settled();
  assert.equal(row('Codex')!.description, 'v1.2.3 · Update recommended');
  await act(async () => row('Codex')!.control!.click());
  await settled();
  await act(async () => row('Agent CLIs')!.control!.click());
  await settled();
  assert.deepEqual(env.calls.filter(([path]) => String(path).startsWith('updates.')), [
    ['updates.status', {accountId: 4, refresh: false}],
    ['updates.updateCli', {accountId: 4, id: 'codex'}],
    ['updates.status', {accountId: 4, refresh: true}],
    ['updates.updateAllClis', {accountId: 4, onlyOutdated: false}],
    ['updates.status', {accountId: 4, refresh: true}],
  ]);
});

test('General discards CLI success and errors from a previous binding, including a return to the same account', async () => {
  const env = standInEnv();
  let accountId = 4;
  let changed: () => void;
  env.daemon.binding = async () => ({accountId, browserProfile: null});
  env.daemon.onBindingChanged = listener => {
    changed = listener;
    return () => {};
  };
  const first = Promise.withResolvers<unknown>();
  const second = Promise.withResolvers<unknown>();
  const requests: object[] = [];
  env.daemon.mutate = async (path, input) => {
    requests.push(input);
    return path === 'updates.updateCli' ? first.promise : second.promise;
  };
  await mount(createElement(views.general!, {env}));
  await act(async () => row('Codex')!.control!.click());
  await act(async () => { accountId = 17; changed(); });
  await act(async () => row('Agent CLIs')!.control!.click());
  assert.deepEqual(requests, [{accountId: 4, id: 'codex'}, {accountId: 17, onlyOutdated: false}]);
  await act(async () => first.resolve({ok: true, newVersion: '9.9.9'}));
  assert.equal(row('Agent CLIs')!.control!.disabled, true);
  await act(async () => { accountId = 4; changed(); accountId = 17; changed(); });
  await act(async () => second.reject(new Error('Old account failure.')));
  assert.deepEqual(env.toaster.toasts.get(), []);
  assert.equal(row('Agent CLIs')!.control!.disabled, false);
  assert.equal(env.calls.some(([path, input]) => path === 'updates.status' && (input as {refresh: boolean}).refresh), false);
});

test('General rechecks the displayed CLI account before dispatch and after a delayed failure', async () => {
  const env = await page('general');
  let accountId = 17;
  env.daemon.binding = async () => ({accountId, browserProfile: null});
  await act(async () => row('Codex')!.control!.click());
  assert.deepEqual(env.calls.filter(([path]) => String(path).startsWith('updates.')), [
    ['updates.status', {accountId: 4, refresh: false}],
    ['updates.status', {accountId: 17, refresh: false}],
  ]);
  const pending = Promise.withResolvers<unknown>();
  env.daemon.mutate = () => pending.promise;
  await act(async () => row('Codex')!.control!.click());
  assert.equal(row('Codex')!.control!.disabled, true);
  accountId = 4;
  await act(async () => pending.resolve({ok: false, error: 'Previous account failure.'}));
  assert.deepEqual(env.toaster.toasts.get(), []);
  assert.deepEqual(env.calls.at(-1), ['updates.status', {accountId: 4, refresh: false}]);
  env.daemon.mutate = async () => { throw new Error('The update failed.'); };
  await act(async () => row('Codex')!.control!.click());
  assert.deepEqual(env.toaster.toasts.get().map(toast => toast.title), ['The update failed.']);
});

test('General ignores older CLI refreshes, unrelated events and completions after leaving the page', async () => {
  const env = await page('general');
  const first = Promise.withResolvers<unknown>();
  const second = Promise.withResolvers<unknown>();
  const reads = [first, second];
  env.daemon.query = () => reads.shift()!.promise;
  const refresh = (accountId: number) => act(async () => env.emit('updates:changed', {accountId}));
  await refresh(17);
  assert.equal(reads.length, 2);
  await refresh(4);
  await refresh(4);
  assert.equal(reads.length, 0);
  const status = (version: string) => ({clis: [{id: 'codex', product: 'Codex', version, updateCommand: 'fixture'}], summary: {updatableCliCount: 1}});
  await act(async () => second.resolve(status('2')));
  await act(async () => first.resolve(status('1')));
  assert.equal(row('Codex')!.description, 'v2 · Up to date');
  const pending = Promise.withResolvers<unknown>();
  env.daemon.mutate = () => pending.promise;
  await act(async () => row('Agent CLIs')!.control!.click());
  assert.equal(row('Agent CLIs')!.control!.disabled, true);
  await mount(createElement('div'));
  await act(async () => pending.reject(new Error('Previous page failure.')));
  assert.deepEqual(env.toaster.toasts.get(), []);
});

test('General: an agent CLI’s newer upstream release shows as an upgrade, with its source on hover', async () => {
  const env = await page('general');
  env.daemon.query = async () => ({clis: [
    {id: 'codex', product: 'Codex', version: '1.2.3', needsUpdate: false, latestVersion: '1.4.0', latestSource: 'npm', latestCheckedAt: 1, updateAvailable: true, updateCommand: 'fixture'},
    {id: 'claude', product: 'Claude Code', version: 'v2.0.0', needsUpdate: false, latestVersion: '2.0.0', latestSource: null, updateAvailable: true, updateCommand: 'fixture'},
  ], summary: {updatableCliCount: 2, outdatedCliCount: 1}});
  await act(async () => env.emit('updates:changed', {accountId: 4}));
  await settled();
  const hint = row('Codex')!.element.querySelector('.settings-row__description')!.getAttribute('title');
  assert.deepEqual([row('Codex')!.description, hint, row('Claude Code')!.description], ['v1.2.3 → v1.4.0 · Update available', 'Latest version from npm', 'v2.0.0 · Up to date']);
});

test('Developers links to the CLI server sync controls on the MCPs tab', async () => {
  const went: unknown[][] = [];
  const env = standInEnv({navigate: (...to) => void went.push(to)});
  const query = env.daemon.query;
  env.daemon.query = async (procedure, input) => procedure === 'mcp.discoverCliServers'
    ? {clis: [], auxServers: [], summary: {installedCliCount: 0, discoveredCount: 0, newCount: 0, syncedCount: 0, conflictCount: 0, duplicateCount: 0}}
    : query(procedure, input);
  await mount(createElement(views.developers!, {env}));
  await settled();
  assert.equal(row('Sync MCP servers across coding CLIs'), undefined);
  await act(async () => row('Coding CLI MCP servers')!.element.click());
  assert.deepEqual(went, [['plugins/mcps', {focusField: 'Coding CLI MCP servers'}]]);
  await env.settings.load();
  await mount(createElement(views.mcps!, {env}));
  await settled();
  assert.ok(row('Sync MCP servers across coding CLIs'));
});

test('Developers only links available tools, recycles a CLI and opens project trust in Skills', async () => {
  await page('developers');
  assert.equal(texts('.settings-section__heading').includes('CLI process pool'), false);
  assert.equal(row('Custom project tools'), undefined);
  assert.equal(row('Coding CLI MCP servers'), undefined);
  const went: unknown[][] = [];
  const process = (pid: number, state: string) => ({pid, provider: 'claude-code', cliId: 'claude', driver: 'claude-code', kind: 'warm', sessionId: null, cwd: null, model: null, effort: null, state, startedAt: 0, uptimeMs: 60_000, mcpStatus: 'connected', rssBytes: 1_048_576});
  const env = await page('developers', {
    navigate: (...to) => void went.push(to),
    projects: [{id: 'p1', name: 'Atlas', workspacePath: '/w/atlas'}],
    cliPool: {processes: [process(11, 'busy'), process(12, 'idle')], summary: {total: 2, busy: 1, idle: 1, totalRssBytes: 2_097_152}},
    customTools: {cwd: null, trustStatus: 'untrusted', fingerprint: 'f', tools: [
      {name: 'deploy', filePath: '/w/atlas/.aux/tools/deploy.ts', source: 'project', description: 'Deploys a preview.', trusted: false, error: 'SyntaxError'},
      {name: 'jira', filePath: '/u/.aux/tools/jira.ts', source: 'global', description: 'Looks up an issue.', trusted: true},
    ]},
  });
  await settled();
  assert.equal(row('Warm agent CLIs')!.description, '2 running · 1 idle · 2 MB');
  await act(async () => all<HTMLButtonElement>('.settings-pool__process button')[0]!.click());
  await settled();
  assert.deepEqual([env.calls.find(([path]) => path === 'models.providerCliRecycleWarm'), all('.settings-pool__process').length, row('Warm agent CLIs')!.description], [['models.providerCliRecycleWarm', {accountId: 4, pid: 11}], 1, '1 running · 1 idle · 1 MB']);

  assert.equal(row('Workspace'), undefined);
  await act(async () => row('Custom project tools')!.element.click());
  assert.deepEqual(went, [['plugins/skills', {focusField: 'Custom project tools'}]]);
  await mount(createElement(views.skills!, {env}));
  await settled();
  assert.deepEqual([texts('.settings-tools__tool .settings-tools__path'), row('Trust project tools')], [['/u/.aux/tools/jira.ts'], undefined]);
  await act(async () => choose(row('Workspace')!.control!, 'Atlas'));
  await settled();
  assert.deepEqual([texts('.settings-tools__source'), texts('.settings-tools__error'), row('Trust project tools')!.control!.checked], [['Project', 'Global'], ['SyntaxError'], false]);
  await act(async () => row('Trust project tools')!.control!.click());
  await settled();
  assert.deepEqual([env.calls.find(([path]) => path === 'code.setCustomToolsTrust'), row('Trust project tools')!.control!.checked], [['code.setCustomToolsTrust', {accountId: 4, cwd: '/w/atlas', trusted: true}], true]);
});

/** Another page of the extension, or the agent's settings tool through the offscreen page, saving a value this page keeps. */
/** What a row's select shows. */
const chosen = (title: string) => {
  const {control} = row(title)!;
  return control!.options[control!.selectedIndex]!.textContent;
};
const savedElsewhere = (env: Env, key: string, value: string) => act(async () => {
  env.localStorage.setItem(key, value);
  browser.dispatchEvent(new browser.StorageEvent('storage', {key, newValue: value}));
});

test('General: New tab mode follows a change saved by a New Tab page or the agent', async () => {
  const env = await page('general');
  const mode = () => chosen('New tab mode');
  assert.equal(mode(), 'Search');
  await savedElsewhere(env, 'aux.new-tab.omnibox-mode.v2', 'ask');
  assert.equal(mode(), 'Aux');
});

test('General: About checks quietly on open and requests a manual update when clicked', async () => {
  const env = await page('general');
  await act(async () => row('Browser')!.control!.click());
  assert.deepEqual(env.calls.filter(([name]) => name === 'checkForUpdates'), [
    ['checkForUpdates', false],
    ['checkForUpdates', true],
  ]);
});

test('General: About installs updates automatically unless switched off, through the browser\'s own setting; a build without the updater has no row', async () => {
  const env = await page('general');
  const automatic = () => row('Install updates automatically');
  assert.deepEqual([automatic()!.control!.checked, automatic()!.element.textContent?.includes('install them when you quit Aux')], [true, true]);
  await act(async () => automatic()!.control!.click());
  await settled();
  assert.deepEqual([env.calls.find(([name]) => name === 'setAutomaticUpdates'), automatic()!.control!.checked], [['setAutomaticUpdates', false], false]);
  await page('general', {hasUpdater: false});
  assert.equal(automatic(), undefined);
});

test('General: Apps lists the installed apps by name with their sites, opens one, and uninstalls through the browser\'s confirmation; with none, one quiet row', async () => {
  const env = await page('general');
  const apps = () => texts('[data-settings-section="Apps"] .settings-row__title');
  assert.deepEqual([apps(), texts('[data-settings-section="Apps"] .settings-row__description')], [['Board', 'Notes'], ['board.example', 'notes.example']]);
  await act(async () => row('Notes')!.control!.click());
  openMenus();
  await act(async () => [...all<HTMLButtonElement>('[data-settings-section="Apps"] .kit-menu__item')].find(item => item.textContent === 'Uninstall…')!.click());
  await settled();
  assert.deepEqual([env.calls.filter(([name]) => name === 'openWebApp' || name === 'uninstallWebApp'), apps()], [[['openWebApp', {id: 'app-notes'}], ['uninstallWebApp', {id: 'app-board'}]], ['Notes']]);
  await page('general', {webApps: []});
  assert.equal(row('No apps yet')?.description, undefined);
  await page('general', {missingPrefs: ['listWebApps']});
  assert.equal(all('[data-settings-section="Apps"]').length, 0);
});

// ---- Appearance

test('Appearance: the second group follows the tab style, and Blur shows only with Frosted', async () => {
  const env = await page('appearance');
  assert.deepEqual([row('New tab position') !== undefined, row('Shrink tabs to fit'), row('Blur') !== undefined], [true, undefined, true]);
  const pressed = (label: string) => all<HTMLButtonElement>('.settings-pictures__option').find(option => option.textContent === label)!;
  assert.deepEqual([pressed('Vertical').getAttribute('aria-pressed'), pressed('Frosted').getAttribute('aria-pressed'), pressed('Standard').getAttribute('aria-pressed')], ['true', 'true', 'true']);
  await act(async () => pressed('Horizontal').click());
  await settled();
  assert.deepEqual([row('New tab position'), row('Shrink tabs to fit') !== undefined, env.calls.at(-1)], [undefined, true, ['setTabStyle', 'horizontal']]);
  await act(async () => pressed('Solid').click());
  await settled();
  assert.equal(row('Blur'), undefined);
});

test('Appearance keeps Capsule when changing the frame style, and keeps Glass when toggling Capsule', async () => {
  const env = await page('appearance');
  const capsule = all<HTMLInputElement>('[role="switch"]').find(button => button.getAttribute('aria-label') === 'Capsule')!;
  const style = (label: string) => all<HTMLButtonElement>('.settings-pictures__option').find(option => option.textContent === label)!;
  await act(async () => capsule.click());
  await settled();
  assert.equal(style('Standard').getAttribute('aria-pressed'), 'true');
  assert.equal(capsule.checked, true);
  await act(async () => style('Glass').click());
  await settled();
  assert.equal(style('Glass').getAttribute('aria-pressed'), 'true');
  assert.equal(capsule.checked, true);
  await act(async () => capsule.click());
  await settled();
  assert.equal(style('Glass').getAttribute('aria-pressed'), 'true');
  assert.equal(capsule.checked, false);
  assert.deepEqual(env.calls.filter(([name]) => name === 'setWindowStyle'), [
    ['setWindowStyle', 'standard-capsule'], ['setWindowStyle', 'glass-capsule'], ['setWindowStyle', 'glass'],
  ]);
});

test('Appearance follows native picker previews, cancellation and changes from another window', async context => {
  const before = browser.document.documentElement.getAttribute('data-aux-glass');
  context.after(async () => {
    await act(async () => {
      if (before === null) browser.document.documentElement.removeAttribute('data-aux-glass');
      else browser.document.documentElement.setAttribute('data-aux-glass', before);
      await new Promise(resolve => setTimeout(resolve, 10));
    });
  });
  const env = await page('appearance');
  const selected = (label: string) => all<HTMLButtonElement>('.settings-pictures__option').find(option => option.textContent === label)!.getAttribute('aria-pressed');
  await act(async () => {
    await (env.prefs!.setBrowserColorScheme as (value: string) => Promise<void>)('light');
    // Done after a native preview need not change the root's class again.
    browser.document.documentElement.setAttribute('data-aux-glass', 'theme-committed');
    await new Promise(resolve => setTimeout(resolve, 10));
  });
  await settled();
  const theme = row('Mode')!.control!;
  assert.equal(theme.options[theme.selectedIndex]?.textContent, 'Light');
  for (const [style, material, styleLabel, materialLabel] of [
    ['glass', true, 'Glass', 'Transparent'],
    ['standard', 'frosted', 'Standard', 'Frosted'],
  ] as const) {
    await act(async () => {
      await (env.prefs!.setWindowStyle as (value: string) => Promise<void>)(style);
      await (env.prefs!.setWindowBackgroundVibrancyEnabled as (value: boolean | string) => Promise<void>)(material);
      // Native page tint updates the root when the picker previews or rolls back.
      browser.document.documentElement.setAttribute('data-aux-glass', material === true ? 'glass' : 'frosted');
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    await settled();
    assert.deepEqual([selected(styleLabel), selected(materialLabel)], ['true', 'true']);
  }
});

test('Appearance saves sidebar opacity only for the Transparent vertical sidebar', async () => {
  const env = await page('appearance');
  const choice = (label: string) => all<HTMLButtonElement>('.settings-pictures__option').find(option => option.textContent === label)!;
  assert.equal(row('Sidebar opacity'), undefined);
  await act(async () => choice('Transparent').click());
  await settled();
  const slider = row('Sidebar opacity')!.control! as unknown as HTMLInputElement;
  assert.equal(slider.getAttribute('aria-valuetext'), '60%');

  const saveOpacity = env.prefs!.setFrostedSidebarOpacity!;
  const pending = Promise.withResolvers<void>();
  env.prefs!.setFrostedSidebarOpacity = async (...args) => {
    await pending.promise;
    return saveOpacity(...args);
  };
  await act(async () => type(slider, '50'));
  await act(async () => type(slider, '35'));
  assert.equal(slider.getAttribute('aria-valuetext'), '35%');
  await act(pending.resolve);
  await settled();
  assert.deepEqual(env.calls.filter(([method]) => method === 'setFrostedSidebarOpacity'), [
    ['setFrostedSidebarOpacity', 50],
    ['setFrostedSidebarOpacity', 35],
  ]);

  await act(async () => choice('Horizontal').click());
  await settled();
  assert.equal(row('Sidebar opacity'), undefined);
  await act(async () => choice('Vertical').click());
  await settled();
  assert.equal(row('Sidebar opacity')?.control?.getAttribute('aria-valuetext'), '35%');
  await act(async () => choice('Solid').click());
  await settled();
  assert.equal(row('Sidebar opacity'), undefined);
});

const TIDE: Tokens = {version: 1, tint: '#1F62FF', tintStrength: 1, modes: {for: '#1F62FF', light: {colors: ['#E1EDFB', '#8CCBF5', '#4C86FF'], accent: '#1F55D6'}, dark: {colors: ['#070E24', '#1C7DC0', '#2A5EF0'], accent: '#6FB2FF'}}};
const tile = (name: string) => all<HTMLButtonElement>('.settings-theme-tile').find(each => each.textContent === name)!;
const writes = (env: {calls: unknown[][]}, name: string) => env.calls.filter(([method]) => method === name).map(([, input]) => input as {tokens?: Record<string, unknown>; revision?: number});

test('Appearance: the gallery is the default, the Aura themes and saved presets; a tile applies its colors and keeps the mode, grain, effect and aura', async () => {
  const look = {version: 1 as const, scheme: 'dark' as const, grain: 0.3, material: 'soft' as const, effect: 'flat' as const, aura: {height: 0.8, spread: 0.6, glow: 1, origin: 'center' as const, rim: false}};
  const env = await page('appearance', {themeTokens: {...look, tint: '#2E6F95', tintStrength: 0.6}});
  assert.deepEqual(texts('.settings-theme-tile__name'), ['Default', 'Graphite', 'Orchid', 'Tide', 'Fern', 'Ember', 'Iris', 'Amber', 'Glacier', 'Harbour', 'Custom']);
  assert.equal(tile('Custom').getAttribute('aria-pressed'), 'true');
  await act(async () => tile('Tide').click());
  await settled();
  assert.deepEqual(writes(env, 'applyTheme'), [{tokens: {...look, ...TIDE}, revision: 1}]);
  assert.deepEqual([tile('Tide').getAttribute('aria-pressed'), texts('.settings-theme-tile__name').includes('Custom')], ['true', false]);
  await act(async () => tile('Default').click());
  await settled();
  assert.deepEqual(writes(env, 'applyTheme')[1], {tokens: look, revision: 2});
});

test('Appearance: in a Space with its own theme the page edits that theme, and Use default theme gives it up', async () => {
  const titles = () => texts('.settings-row__title');
  await page('appearance');
  assert.deepEqual([titles().includes('This Space’s theme'), titles().includes('Default theme')], [false, true]);
  const own = await page('appearance', {spaceHasTheme: true});
  const space = row('This Space’s theme')!;
  assert.deepEqual([space.description, space.control?.textContent?.trim()], ['The colors below change this Space only. Other Spaces keep the default theme.', 'Use default theme']);
  assert.deepEqual([titles().includes('Colors for this Space'), titles().includes('Default theme'), titles().includes('Reset theme')], [true, false, false]);
  await act(async () => tile('Tide').click());
  await settled();
  assert.equal((writes(own, 'applyTheme')[0] as {scope?: string}).scope, 'space');
  await act(async () => space.control!.click());
  await settled();
  assert.deepEqual(own.calls.filter(([method]) => method === 'resetTheme').map(([, input]) => (input as {scope?: string}).scope), ['space']);
  assert.deepEqual([titles().includes('This Space’s theme'), titles().includes('Default theme'), titles().includes('Reset theme')], [false, true, true]);
});

test('Customize theme: a color edited on a built-in makes it custom; a dragged slider previews, its release applies with the revision the preview returned, and leaving cancels a preview never applied', async () => {
  const env = await page('appearance', {themeTokens: TIDE});
  assert.deepEqual([texts('.settings-theme-color__role'), all<HTMLInputElement>('.settings-theme-color__hex').map(field => field.value)], [['Ground', 'Halo', 'Core'], ['#E1EDFB', '#8CCBF5', '#4C86FF']]);
  const core = all<HTMLInputElement>('.settings-theme-color__hex')[2]!;
  await act(async () => (type(core, 'f05'), core.dispatchEvent(new browser.Event('focusout', {bubbles: true}) as unknown as Event)));
  await settled();
  assert.deepEqual(writes(env, 'applyTheme')[0], {tokens: {version: 1, tint: '#E1EDFB', tintStrength: 1, colors: ['#E1EDFB', '#8CCBF5', '#FF0055']}, revision: 1});
  assert.equal(tile('Custom').getAttribute('aria-pressed'), 'true');

  const height = row('Height')!.control! as unknown as HTMLInputElement;
  await act(async () => type(height, '0.8'));
  assert.deepEqual(writes(env, 'previewTheme'), [], 'a preview waits for the slider to rest');
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 200))));
  const [preview] = writes(env, 'previewTheme');
  assert.deepEqual([preview?.tokens?.aura, preview?.revision], [{height: 0.8, spread: 1, glow: 0.36, origin: 'center', rim: true}, 2]);
  await act(async () => void height.dispatchEvent(new browser.Event('change') as unknown as Event));
  await settled();
  assert.deepEqual([writes(env, 'applyTheme')[1]?.revision, writes(env, 'applyTheme')[1]?.tokens?.aura], [3, preview?.tokens?.aura]);

  await act(async () => choose(row('Effect')!.control!, 'Flat'));
  await settled();
  assert.deepEqual([writes(env, 'applyTheme')[2]?.tokens?.effect, row('Height'), row('Rim light')], ['flat', undefined, undefined]);

  const grain = row('Grain')!.control! as unknown as HTMLInputElement;
  await act(async () => type(grain, '0.4'));
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 200))));
  assert.equal(env.calls.some(([method]) => method === 'cancelTheme'), false);
  unmount();
  await settled();
  assert.deepEqual(env.calls.slice(-2).map(([method]) => method), ['previewTheme', 'cancelTheme']);
});

test('Appearance: My Themes Undo restores original ID and gallery position, Escape rename never commits on blur, and Save as new dedupes before creating localized Theme N', async () => {
  const env = await page('appearance');
  // Add a second saved theme after Harbour so Harbour sits at saved index 0.
  const nameInput = document.querySelector<HTMLInputElement>('.settings-theme-name')!;
  await act(async () => type(nameInput, 'Dusk'));
  await act(async () => all<HTMLButtonElement>('button').find(b => b.textContent?.trim() === 'Add to My Themes')!.click());
  await settled();
  assert.deepEqual(texts('.settings-theme-tile__name').slice(-2), ['Harbour', 'Dusk']);

  // Rename Harbour, type a draft, then press Escape and fire blur -> must not save.
  const savesBeforeEscape = env.calls.filter(([method]) => method === 'saveThemePreset').length;
  openMenus();
  const renameWrap = all<HTMLElement>('.settings-theme-tile-wrap').find(w => w.textContent?.includes('Harbour'))!;
  await act(async () => [...renameWrap.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(i => i.textContent === 'Rename')!.click());
  await settled();
  const renameInput = document.querySelector<HTMLInputElement>('.settings-theme-tile__rename')!;
  await act(async () => type(renameInput, 'Cancelled Name'));
  await act(async () => {
    renameInput.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Escape', bubbles: true}) as unknown as Event);
    renameInput.dispatchEvent(new browser.Event('focusout', {bubbles: true}) as unknown as Event);
  });
  await settled();
  assert.equal(env.calls.filter(([method]) => method === 'saveThemePreset').length, savesBeforeEscape);
  assert.deepEqual(texts('.settings-theme-tile__name').slice(-2), ['Harbour', 'Dusk']);

  // Select Harbour, then delete it from its tile menu and click Undo.
  await act(async () => tile('Harbour').click());
  await settled();
  assert.equal(tile('Harbour').getAttribute('aria-pressed'), 'true');
  openMenus();
  const harbourWrap = all<HTMLElement>('.settings-theme-tile-wrap').find(w => w.textContent?.includes('Harbour'))!;
  await act(async () => [...harbourWrap.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(i => i.textContent === 'Delete')!.click());
  await settled();
  assert.equal(texts('.settings-theme-tile__name').includes('Harbour'), false);
  const undoBtn = document.querySelector<HTMLButtonElement>('.settings-theme-undo button')!;
  await act(async () => undoBtn.click());
  await settled();
  const restoreCall = env.calls.findLast(([method]) => method === 'saveThemePreset')?.[1] as {id?: string; index?: number; name?: string};
  assert.deepEqual([restoreCall?.id, restoreCall?.index, restoreCall?.name], ['p1', 0, 'Harbour']);
  assert.deepEqual(texts('.settings-theme-tile__name').slice(-2), ['Harbour', 'Dusk']);
  assert.equal(tile('Harbour').getAttribute('aria-pressed'), 'true');

  // Edit Harbour without changes -> Save as new dedupes (selects Harbour, no new preset saved).
  const savesBeforeDedupe = env.calls.filter(([method]) => method === 'saveThemePreset').length;
  openMenus();
  const restoredWrap = all<HTMLElement>('.settings-theme-tile-wrap').find(w => w.textContent?.includes('Harbour'))!;
  await act(async () => [...restoredWrap.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(i => i.textContent === 'Edit')!.click());
  await settled();
  await act(async () => all<HTMLButtonElement>('button').find(b => b.textContent?.trim() === 'Save as new')!.click());
  await settled();
  assert.equal(env.calls.filter(([method]) => method === 'saveThemePreset').length, savesBeforeDedupe);
  assert.deepEqual(texts('.settings-theme-tile__name').slice(-2), ['Harbour', 'Dusk']);
  assert.equal(tile('Harbour').getAttribute('aria-pressed'), 'true');

  // Edit Harbour, tweak Grain so look is genuinely new -> Save as new creates localized "Theme 1".
  openMenus();
  const editAgainWrap = all<HTMLElement>('.settings-theme-tile-wrap').find(w => w.textContent?.includes('Harbour'))!;
  await act(async () => [...editAgainWrap.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(i => i.textContent === 'Edit')!.click());
  await settled();
  const grain = row('Grain')!.control! as unknown as HTMLInputElement;
  await act(async () => (type(grain, '0.45'), grain.dispatchEvent(new browser.Event('change') as unknown as Event)));
  await settled();
  await act(async () => all<HTMLButtonElement>('button').find(b => b.textContent?.trim() === 'Save as new')!.click());
  await settled();
  assert.equal(texts('.settings-theme-tile__name').at(-1), 'Theme 1');
});

test('Customize theme: a code that is not a color stays as typed, marked and explained, and nothing is applied; Escape puts the color’s own code back', async () => {
  const env = await page('appearance', {themeTokens: TIDE});
  const core = all<HTMLInputElement>('.settings-theme-color__hex')[2]!;
  // The problem line is a live region that is there before it has anything to say, so its words are announced.
  const line = () => core.closest('.settings-theme-color')!.querySelector('[role="alert"]')!;
  const region = line();
  assert.equal(region.textContent, '');
  await act(async () => (type(core, '#12'), core.dispatchEvent(new browser.Event('focusout', {bubbles: true}) as unknown as Event)));
  await settled();
  assert.deepEqual([core.value, core.getAttribute('aria-invalid'), line() === region, region.textContent, writes(env, 'applyTheme')], ['#12', 'true', true, 'Use a hex code such as #3A7BFF.', []]);
  await act(async () => void core.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Escape', bubbles: true}) as unknown as Event));
  assert.deepEqual([core.value, core.getAttribute('aria-invalid'), line() === region, region.textContent], ['#4C86FF', 'false', true, '']);
});

test('Appearance: zoom shows the nearest percentage; the theme is the browser’s and a failed write puts it back; the frame switches save one key and re-read', async () => {
  const env = await page('appearance', {failing: {setBrowserColorScheme: 'Managed.'}});
  const zoom = row('Zoom level')!.control!;
  assert.equal(zoom.options[zoom.selectedIndex]?.textContent, '100%');
  const theme = row('Mode')!.control!;
  await act(async () => choose(theme, 'Dark'));
  await settled();
  assert.deepEqual([row('Mode')!.control!.value, env.toaster.toasts.get().map(toast => toast.title), env.localStorage.getItem('theme')], ['string:system', ['Managed.'], null]);
  await act(async () => row('Minimal browser UI')!.control!.click());
  await settled();
  assert.deepEqual([env.calls.at(-1), row('Minimal browser UI')!.control!.checked, row('App icon')], [['setFramePresentation', {minimal: true}], true, undefined]);
});

test('Appearance: Peek has its own section, as Dia\'s: Shift-click and links to other sites on, every link off, each saved alone', async () => {
  const env = await page('appearance');
  const peek = all('.settings-section').find(section => section.getAttribute('aria-label') === 'Peek')!;
  assert.deepEqual([...peek.querySelectorAll('.settings-row__title')].map(title => title.textContent), ['Open Peek when clicking links with Shift held', 'Open Peek for links to other sites', 'Open every link in Peek']);
  assert.deepEqual(['Open Peek when clicking links with Shift held', 'Open Peek for links to other sites', 'Open every link in Peek'].map(title => row(title)!.control!.checked), [true, true, false]);
  await act(async () => row('Open Peek for links to other sites')!.control!.click());
  await settled();
  assert.deepEqual([env.calls.at(-1), row('Open Peek for links to other sites')!.control!.checked], [['setFramePresentation', {peekOtherSites: false}], false]);
  // Browsing keeps Little Aux; Peek's rows are only in Peek's section.
  const browsing = all('.settings-section').find(section => section.getAttribute('aria-label') === 'Browsing')!;
  assert.equal(browsing.textContent!.includes('Peek'), false);
});

test('Appearance: New Tab hints is on by default in Tabs; turning it off keeps "0" where New Tab reads it, and on again "1"', async () => {
  // The row keeps its choice in the extension's own storage, as New Tab's hints read it (newtab/hints.ts).
  Object.defineProperty(globalThis, 'localStorage', {value: browser.localStorage, configurable: true, writable: true});
  try {
    await page('appearance');
    const titles = (name: string) => [...all('.settings-section').find(section => section.getAttribute('aria-label') === name)!.querySelectorAll('.settings-row__title')].map(title => title.textContent);
    assert.ok(titles('Tabs').includes('New Tab hints'));
    assert.ok(titles('Sidebar and window').includes('Spaces at the bottom'));
    assert.deepEqual(titles('Chat'), ['Chat width', 'Line height']);
    assert.equal(row('New Tab hints')!.control!.checked, true);
    await act(async () => row('New Tab hints')!.control!.click());
    assert.deepEqual([row('New Tab hints')!.control!.checked, browser.localStorage.getItem('aux.new-tab.hints.v1')], [false, '0']);
    await act(async () => row('New Tab hints')!.control!.click());
    assert.deepEqual([row('New Tab hints')!.control!.checked, browser.localStorage.getItem('aux.new-tab.hints.v1')], [true, '1']);
  } finally {
    browser.localStorage.removeItem('aux.new-tab.hints.v1');
    delete (globalThis as {localStorage?: unknown}).localStorage;
  }
});

test('General: Link routing edits a draft, saves it with the loaded revision, and tests only saved rules', async () => {
  const env = await page('general');
  await act(async () => (row('Link routing')!.control! as unknown as HTMLButtonElement).click());
  await settled();
  const save = () => all<HTMLButtonElement>('dialog[open] .kit-button--default')[0]!;
  assert.deepEqual([texts('dialog[open] h2'), texts('.settings-rule__site'), save().disabled], [['Link routing'], ['figma.com', 'github.com'], true]);
  await act(async () => all<HTMLInputElement>('.settings-rule input')[1]!.click());
  assert.deepEqual([save().disabled, texts('dialog[open] .settings-muted--small')], [false, ['Save your changes before testing.']]);
  await act(async () => save().click());
  await settled();
  const [name, input] = env.calls.at(-1) as unknown as [string, {revision: number; configuration: {rules: {enabled: boolean}[]}}];
  assert.deepEqual([name, input.revision, input.configuration.rules.map(rule => rule.enabled), save().disabled], ['setRoutingRules', 3, [true, true], true]);
});

test('General: Tab cleanup refuses a bad number of hours, saves with the owner and revision, and shows what the browser holds', async () => {
  const env = await page('general');
  await act(async () => (row('Tab cleanup')!.control! as unknown as HTMLButtonElement).click());
  await settled();
  const save = () => all<HTMLButtonElement>('dialog[open] .kit-button--default')[0]!;
  const days = all<HTMLInputElement>('dialog[open] input[type="number"]')[0]!;
  const type = async (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(days, value);
    days.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await type('0');
  assert.deepEqual([texts('dialog[open] [role="alert"]'), save().disabled], [['Enter a whole number from 1 to 87,600.'], true]);
  await type('14');
  await act(async () => all<HTMLInputElement>('dialog[open] .kit-switch')[0]!.click());
  await act(async () => save().click());
  await settled();
  assert.deepEqual([env.calls.at(-1), texts('dialog[open] [role="status"]').filter(Boolean)], [['setOrganizationCleanupPolicy', {ownerGeneration: 1, expectedRevision: 5, enabled: true, inactivityHours: 14, spaceIds: null}], ['Saved.']]);
});

// ---- Shortcuts, Mini popup

test('Shortcuts: groups in order with unknown ones under Developer; Reset only for a customized row; no browser API is a read-only table', async () => {
  await page('shortcuts');
  assert.deepEqual(texts('.settings-section__heading'), ['Tabs and windows', 'Browsing', 'Page', 'Spaces', 'Agent', 'Developer', 'Chat', 'Coding', 'Manage']);
  const reset = (title: string) => row(title)!.element.querySelector<HTMLButtonElement>(`button[aria-label="Reset ${title} shortcut"]`)!;
  assert.deepEqual([reset('New tab').disabled, reset('Reopen closed tab').disabled, row('Take screenshot')!.element.querySelector('.kit-keycap')?.textContent, row('Split (older)'), row('A command from a newer browser') !== undefined], [true, false, 'Not set', undefined, true]);
  assert.equal(row('Mini popup')!.element.querySelector('[aria-label="Always use Mini popup for Aux"]'), null, 'no lock for the Mini popup');
  await page('shortcuts', {missingPrefs: ['setKeyboardShortcut']});
  assert.deepEqual([all('.settings-keys__input').map(input => input.getAttribute('aria-label')), all('.settings-keys__fixed')[0]?.getAttribute('title')], [['Mini popup shortcut', ...CODING_KEYS.map(key => `${key.title} shortcut`)], 'Update Aux to customize this shortcut.']);
});

test('Shortcuts: keys are shown the platform’s way with the page’s descriptions; without the list the page’s own table shows and only the Mini popup and the chat’s own keys can be set', async () => {
  await page('shortcuts');
  assert.deepEqual([caps('Reopen closed tab'), row('Reopen closed tab')!.description, row('A command from a newer browser')!.description], ['⇧ ⌘ Y', 'Restore the last closed tab.', undefined]);
  // One keycap per key, which a screen reader hears by name (the recorder's value) and the tooltip spells out with the default.
  const reopen = row('Reopen closed tab')!.element;
  assert.deepEqual([(reopen.querySelector('.settings-keys__input') as HTMLInputElement).value, reopen.querySelector('.settings-keys__caps')?.getAttribute('aria-hidden'), reopen.querySelector('.kit-tooltip[role="tooltip"]')?.textContent], ['Shift Command Y', 'true', 'Shift + Command + YDefault: Shift + Command + T']);
  assert.deepEqual([caps('Mini popup'), row('Mini popup')!.element.querySelector('.kit-tooltip')?.textContent], ['⌥ Space', 'Option + Space']);
  await page('shortcuts', {missingPrefs: ['getKeyboardShortcuts', 'setKeyboardShortcut', 'getShortcutProfile']});
  assert.deepEqual([caps('New tab'), row('New tab')!.element.querySelector('.settings-keys__fixed .kit-visually-hidden')?.textContent, all('.settings-keys__input').map(input => input.getAttribute('aria-label')), row('Browser shortcuts')], ['⌘ T', 'Command T', ['Mini popup shortcut', ...CODING_KEYS.map(key => `${key.title} shortcut`)], undefined]);
});

test('Shortcuts: Reset all changes nothing until its review is applied; the review lists only what would change', async () => {
  const env = await page('shortcuts');
  const press = (label: string) => act(async () => all<HTMLButtonElement>('.settings-buttons button').find(button => button.textContent === label)!.click());
  await press('Reset all');
  assert.deepEqual([row('Reset browser shortcuts?') !== undefined, row('Reopen closed tab') !== undefined, row('1 shortcut will change') !== undefined, env.calls.some(([name]) => name === 'resetShortcutProfile')], [true, true, true, false]);
  await press('Apply');
  await settled();
  assert.deepEqual([env.calls.at(-1), row('Reset browser shortcuts?'), caps('Reopen closed tab')], [['resetShortcutProfile', {ownerGeneration: 1, revision: 1}], undefined, '⇧ ⌘ T']);
});

test('Mini popup: the shortcut row shows only while enabled, its keys one keycap each; a failed switch stays where it was', async () => {
  const env = await page('miniPopup', {failing: {'popup.setEnabled': 'No.'}});
  assert.deepEqual([caps('Keyboard shortcut'), (row('Keyboard shortcut')!.element.querySelector('.settings-keys__input') as HTMLInputElement).value], ['⌥ Space', 'Option Space']);
  await act(async () => row('Enable Mini popup')!.control!.click());
  await settled();
  assert.deepEqual([row('Enable Mini popup')!.control!.checked, env.toaster.toasts.get().map(toast => toast.title)], [true, ['No.']]);
  const off = await page('miniPopup');
  await act(async () => row('Enable Mini popup')!.control!.click());
  await settled();
  assert.deepEqual([row('Keyboard shortcut'), off.calls.at(-1)], [undefined, ['popup.setEnabled', false]]);
});

test('Mini popup: clipboard history, quicklinks, snippets, AI commands and script folders are set beside the shortcut', async () => {
  const env = await page('miniPopup');
  await settled();
  const pressNamed = (label: string) => act(async () => all<HTMLButtonElement>('button').find(each => each.textContent?.trim() === label)!.click());
  assert.deepEqual([row('Keep clipboard history')!.control!.checked, row('Clear history')!.description, row('Google')!.description, row('No snippets yet') !== undefined],
    [true, '42 entries kept. Pinned entries stay.', 'g  ·  https://www.google.com/search?q={query}', true]);
  // The retention is the daemon's.
  await act(async () => choose(row('Keep entries for')!.element.querySelector('select')!, '1 week'));
  await settled();
  assert.deepEqual(env.calls.findLast(call => call[0] === 'mini.clipboardConfigure'), ['mini.clipboardConfigure', {retentionDays: 7}]);
  // A snippet is added through its dialog and kept in the profile, where Mini reads it.
  await pressNamed('Add Snippet');
  await settled();
  const fields = all<HTMLInputElement | HTMLTextAreaElement>('dialog .settings-form input, dialog .settings-form textarea');
  await act(async () => (type(fields[0]!, 'Signature'), type(fields[1]!, 'Best,\nRobin'), type(fields[2]!, 'sig')));
  await pressNamed('Add');
  await settled();
  const saved = env.calls.findLast(call => call[0] === 'profile.set');
  assert.ok(saved);
  assert.equal(saved[1], 'aux.mini.snippets');
  const snippets = saved[2] as {name: string; keyword: string; text: string}[];
  assert.deepEqual(snippets.map(({name, keyword, text}) => [name, keyword, text]), [['Signature', 'sig', 'Best,\nRobin']]);
  assert.equal(row('Signature')!.description, 'sig  ·  Best,');
  // Clearing asks first and keeps what is pinned.
  await pressNamed('Clear…');
  await settled();
  await pressNamed('Clear');
  await settled();
  assert.deepEqual([env.calls.findLast(call => call[0] === 'mini.clipboardClear'), row('Clear history')!.description], [['mini.clipboardClear', {keepPinned: true}], '2 entries kept. Pinned entries stay.']);
});

// ---- Memory, Projects, Archived chats

test('Memory: every row the daemon reads; a write sends only its field, the daemon keeping the rest; rows hide with their switch; the index row reads its phase', async () => {
  const env = await page('memory', {indexStatus: {phase: 'downloading', downloadedBytes: 1, totalDownloadBytes: 4}});
  const titles = () => all('.settings-section[data-settings-section="Settings"] .settings-row__title').map(title => title.textContent);
  assert.deepEqual([texts('.settings-index .settings-row__title'), all<HTMLProgressElement>('.settings-progress')[0]?.getAttribute('aria-label'), titles()],
    [['Downloading engines (25%)'], 'Memory engine download progress', ['Save memories from chats', 'Keep daily notes', 'Tidy memory overnight', 'Overnight time', 'Memory model']]);
  await act(async () => row('Tidy memory overnight')!.control!.click());
  await settled();
  assert.deepEqual([env.calls.at(-1), titles()], [['settings.patch', {accountId: 4, key: 'memory', patch: {nightly: false}}], ['Save memories from chats', 'Keep daily notes', 'Tidy memory overnight', 'Memory model']], 'the time goes with overnight tidying');
  await act(async () => row('Save memories from chats')!.control!.click());
  await settled();
  assert.deepEqual(env.calls.at(-1), ['settings.patch', {accountId: 4, key: 'memory', patch: {enabled: false}}]);
  assert.deepEqual(all('.settings-section[data-settings-section="Settings"] .settings-row__title').map(title => title.textContent), ['Save memories from chats']);
});

test('Projects: active and archived are split; Archive and Delete ask first and act only on confirmation; Restore acts at once', async () => {
  const env = await page('projects');
  assert.deepEqual([texts('.settings-section[data-settings-section="Projects"] .settings-row__title'), texts('.settings-section[data-settings-section="Archived"] .settings-row__title')], [['Atlas', 'Harbour notes', 'Create'], ['Old site']]);
  const item = () => (openMenus(), all<HTMLButtonElement>('.settings-project [role="menuitem"]'));
  assert.deepEqual(item().map(each => labelOf(each)), ['Verify on stop', 'Archive', 'Delete', 'Verify on stop', 'Archive', 'Delete', 'Restore', 'Delete'], 'an active Project can be deleted without archiving it first');
  await act(async () => item().find(each => labelOf(each) === 'Archive')!.click());
  assert.deepEqual([texts('dialog h2'), env.calls], [['Archive Atlas?'], []]);
  await act(async () => all<HTMLButtonElement>('dialog .kit-button--secondary')[0]!.click());
  assert.deepEqual(env.calls, [], 'Cancel changes nothing');
  await act(async () => item().find(each => labelOf(each) === 'Archive')!.click());
  await act(async () => all<HTMLButtonElement>('dialog .kit-button--destructive')[0]!.click());
  await settled();
  assert.deepEqual([env.calls, texts('.settings-section[data-settings-section="Archived"] .settings-row__title')], [[['projects.archive', {accountId: 4, projectId: 'p1'}]], ['Atlas', 'Old site']]);
  item();
  const atlas = all<HTMLElement>('.settings-project').find(each => each.querySelector('.settings-row__title')?.textContent === 'Atlas')!;
  await act(async () => atlas.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click());
  await settled();
  assert.deepEqual([env.calls.at(-1), texts('.settings-section[data-settings-section="Projects"] .settings-row__title')], [['projects.unarchive', {accountId: 4, projectId: 'p1'}], ['Atlas', 'Harbour notes', 'Create']]);
  item();
  const active = all<HTMLElement>('.settings-project').find(each => each.querySelector('.settings-row__title')?.textContent === 'Atlas')!;
  await act(async () => [...active.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(each => labelOf(each) === 'Delete')!.click());
  assert.deepEqual(texts('dialog h2'), ['Delete Atlas?']);
  await act(async () => all<HTMLButtonElement>('dialog .kit-button--destructive')[0]!.click());
  await settled();
  assert.deepEqual(env.calls.at(-1), ['projects.delete', {accountId: 4, projectId: 'p1'}]);
});

test('Archived chats: twenty to a page with a next page; Unarchive acts at once and Delete asks; an emptied later page goes to the first', async () => {
  const env = await page('archived');
  assert.deepEqual([all('.settings-chat').length, texts('.settings-pager__page'), all<HTMLButtonElement>('[aria-label="Previous page"]')[0]?.disabled, all<HTMLButtonElement>('[aria-label="Next page"]')[0]?.disabled], [20, ['Page 1'], true, false]);
  assert.equal(all('.settings-chat .settings-row__description')[0]?.textContent, 'Summary of chat 1: the plan, the links and what was decided.');
  openMenus();
  assert.deepEqual(texts('.settings-chat:first-child [role="menuitem"]'), ['Select', 'Unarchive', 'Delete']);
  await act(async () => all<HTMLButtonElement>('.settings-chat [role="menuitem"]')[1]!.click());
  await settled();
  assert.deepEqual(env.calls, [['sessions.unarchive', {accountId: 4, sessionId: 'c0'}]]);
  openMenus();
  await act(async () => all<HTMLButtonElement>('.settings-chat [role="menuitem"]')[2]!.click());
  assert.deepEqual([texts('dialog h2'), env.calls.length], [['Delete chat?'], 1]);
  const went: unknown[][] = [];
  await page('archived', {archivedChats: 20, query: new URLSearchParams('page=2'), navigate: (...to) => void went.push(to)});
  assert.deepEqual(went, [['archived-chats', {}, 'replace']]);
  await page('archived', {archivedChats: 0});
  assert.deepEqual(texts('.settings-empty__title'), ['No archived chats']);
  await page('archived', {failing: {'sessions.listPreviewItems': 'down'}});
  assert.deepEqual(texts('.settings-empty__title'), ['Couldn’t load archived chats']);
});

// ---- Statistics, Notification Use, Communications, Experimental

test('Statistics: three tiles and a grid of thirteen weeks with no future squares', async () => {
  await page('statistics');
  assert.deepEqual([texts('.settings-stats__tile dt'), texts('.settings-stats__tile dd')[0], all('.settings-heatmap__grid > div').length], [['Total Sessions', 'Last Active', 'Avg Sessions / Week'], '60', 13]);
  assert.ok(all('.settings-heatmap__grid .settings-heatmap__day').length <= 91);
  assert.match(all('.settings-heatmap__grid .settings-heatmap__day')[0]!.getAttribute('title')!, /^\d+ sessions on \d{4}-\d\d-\d\d$/);
});

test('Notification Use: sites and the recent messages without Aux’s own; Revoke asks, then revokes in the browser before the daemon', async () => {
  const env = await page('inbox');
  assert.deepEqual([texts('.settings-site .settings-row__title'), all('.settings-message__text').length, texts('.settings-message__state')], [['shop.example', 'mail.example'], 3, ['Delivered', 'Pending', 'Failed']]);
  openMenus();
  await act(async () => all<HTMLButtonElement>('.settings-site [role="menuitem"]')[0]!.click());
  assert.deepEqual([texts('dialog h2'), env.calls], [['Revoke notification grant for shop.example?'], []]);
  await act(async () => all<HTMLButtonElement>('dialog .kit-button--destructive')[0]!.click());
  await settled();
  assert.deepEqual([env.calls, texts('.settings-site .settings-row__title')], [[['Aux.revokeNotificationPermission', {origin: 'https://www.shop.example'}], ['inbox.revokeNotificationGrant', {accountId: 4, origin: 'https://www.shop.example'}]], ['mail.example']]);
  const refused = await page('inbox', {failing: {'Aux.revokeNotificationPermission': 'The browser refused.'}});
  openMenus();
  await act(async () => all<HTMLButtonElement>('.settings-site [role="menuitem"]')[0]!.click());
  await act(async () => all<HTMLButtonElement>('dialog .kit-button--destructive')[0]!.click());
  await settled();
  assert.deepEqual([refused.calls.map(([name]) => name), refused.toaster.toasts.get().map(toast => toast.title)], [['Aux.revokeNotificationPermission'], ['The browser refused.']]);
  await page('inbox', {notificationSites: []});
  assert.equal(row('No sites with AI notification permission') !== undefined, true);
});

test('Communications: with Allow sending off everything below is disabled and kept; a write sends only what changed; instructions save on blur', async () => {
  const env = await page('communications');
  assert.deepEqual([row('Follow up for') !== undefined, row('Custom instructions') !== undefined, all('.settings-apps__tile').map(tile => tile.getAttribute('aria-pressed')).join(' ')], [true, true, 'true false false true true false true true'], 'iMessage on a Mac without access reads as off');
  const area = all<HTMLTextAreaElement>('.settings-textarea')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLTextAreaElement.prototype, 'value')!.set!.call(area, '  Shorter.  ');
    area.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  assert.deepEqual(env.calls, [], 'typing saves nothing');
  await act(async () => void area.dispatchEvent(new browser.FocusEvent('focusout', {bubbles: true}) as unknown as Event));
  await settled();
  assert.deepEqual(env.calls.at(-1), ['settings.patch', {accountId: 4, key: 'communication', patch: {matchTone: {enabled: true, customInstructions: 'Shorter.'}}}]);
  await act(async () => row('Allow sending')!.control!.click());
  await settled();
  assert.deepEqual([row('Ask before sending')!.control!.disabled, row('Follow up after sending')!.control!.disabled, row('Follow up after sending')!.control!.checked, all<HTMLButtonElement>('.settings-apps__tile').every(tile => tile.disabled)], [true, true, true, true]);
});

test('Experiments › Internal: a switch sends only its flag; Detect tools lists what was found', async () => {
  const env = await page('experiments', {}, {isEligible: true, hasMiniPopup: true});
  assert.equal(row('Start onboarding')!.control!.disabled, true);
  assert.equal(row('Sync'), undefined, 'duplicate Sync switch is dropped from Internal');
  await act(async () => row('Aux Code')!.control!.click());
  await settled();
  assert.deepEqual(env.calls.at(-1), ['settings.patch', {accountId: 4, key: 'experimental', patch: {auxCode: true}}]);
  await page('detect');
  assert.deepEqual([all('.settings-detect li').length, all('.settings-detect li')[0]?.getAttribute('title')], [7, 'github.com · score 90 · 28 active days']);
  await page('detect', {failing: {'onboarding.analyzeUserApps': 'History is not readable.'}});
  assert.deepEqual(texts('.settings-alert'), ['History is not readable.']);
});

test('Experiments › Live tab: lists only other web tabs, attaches one beside the page and detaches it; a failed attach says why', async () => {
  const open = [{id: 1, url: 'https://a.example', title: 'A'}, {id: 2, url: 'https://b.example', active: true}, {id: 3, url: 'https://c.example', discarded: true}, {id: 4, url: 'chrome://settings'}, {id: 6, url: 'http://plain.example'}, {id: 9, url: 'http://self.example'}];
  await page('liveTab');
  assert.equal(all('[aria-label="Tab to attach"]').length, 0, 'no tabs API, no picker');
  const env = await page('liveTab', {liveTabs: open});
  const select = all<HTMLSelectElement>('[aria-label="Tab to attach"]')[0]!;
  assert.deepEqual([...select.options].filter(option => !option.hidden).map(option => option.textContent), ['A', 'http://plain.example']);
  const attach = () => all<HTMLButtonElement>('button').find(button => button.textContent === 'Attach')!;
  assert.equal(attach().disabled, true);
  await act(async () => choose(select, 'http://plain.example'));
  await act(async () => attach().click());
  await settled();
  const pane = all('[aria-label="Attached tab"]')[0]!;
  assert.deepEqual([pane.querySelector('.settings-live__title')?.textContent, pane.querySelector('[aria-label="Live tab content"]') !== null, env.calls.at(-1), attach().disabled, all<HTMLSelectElement>('[aria-label="Tab to attach"]')[0]!.disabled], ['http://plain.example', true, ['webview.attachTab', 6], true, true]);
  await act(async () => all<HTMLButtonElement>('button').find(button => button.textContent === 'Detach')!.click());
  assert.equal(all('[aria-label="Attached tab"]').length, 0);
  await page('liveTab', {liveTabs: open, attachFails: 'Tab closed'});
  const again = all<HTMLSelectElement>('[aria-label="Tab to attach"]')[0]!;
  await act(async () => choose(again, 'A'));
  await act(async () => attach().click());
  await settled();
  assert.deepEqual([all('[aria-label="Attached tab"]').length, texts('.settings-live__error')], [0, ['Tab closed']]);
});

test('General: the credit line is one sentence with the Chromium and open source software links in place', async () => {
  await page('general');
  const credit = all('.settings-credit')[0]!;
  assert.deepEqual([credit.textContent?.includes('Aux is made possible by the Chromium open source project and other open source software.'), [...credit.querySelectorAll('a')].map(link => link.textContent)], [true, ['Chromium', 'open source software']]);
});

test('a switch on any page sends only its flag, so what another writer put in experimental since the page read it stays (SET-1)', async () => {
  const unknown = {promptSet: {id: 'aux-own', version: 4}, notYetInvented: {deep: [1, 2]}};
  const patchOf = (env: Awaited<ReturnType<typeof page>>) => (env.calls.findLast(([name, input]) => name === 'settings.patch' && (input as {key: string}).key === 'experimental')![1] as {patch: Record<string, unknown>}).patch;
  let env = await page('experiments', {experimental: unknown}, {isEligible: true, hasMiniPopup: true});
  await act(async () => row('Aux Code')!.control!.click());
  await settled();
  assert.deepEqual(patchOf(env), {auxCode: true}, 'Experiments Internal');
  env = await page('computerUse', {experimental: unknown});
  await act(async () => row('Background browsing')!.control!.click());
  await settled();
  assert.deepEqual(patchOf(env), {computerUse: false}, 'Computer Use: on by default, so its click turns it off');
  env = await page('account', {experimental: unknown});
  await act(async () => row('Sync')!.control!.click());
  await settled();
  assert.deepEqual(patchOf(env), {sync: false, syncPreferencesVersion: 1}, 'Account');
  const stored = (await env.daemon.query('settings.getAll', {accountId: 4}) as {experimental: Record<string, unknown>}).experimental;
  assert.deepEqual([stored.promptSet, stored.notYetInvented, stored.sync], [unknown.promptSet, unknown.notYetInvented, false]);
});

test('an open page follows settings:changed: a Mac app granted from a chat appears, and the next switch keeps it and sync (SET-1)', async () => {
  const env = await page('computerUse', {experimental: {sync: true, computerUseApps: true}});
  const notesListed = () => all('button[aria-label="Remove Notes"]').length === 1;
  assert.equal(notesListed(), false);
  // The daemon's own write (a grant in a chat), then its announcement.
  await env.daemon.mutate('settings.patch', {accountId: 4, key: 'experimental', patch: {computerUseAllowedApps: [{bundleId: 'com.apple.Notes', app: 'Notes', chat: 'c1'}]}});
  await act(async () => env.emit('settings:changed', {accountId: 4, key: 'experimental'}));
  await settled();
  assert.equal(notesListed(), true, 'the grant is listed without reopening the page');
  await act(async () => row('Animate clicks')!.control!.click());
  await settled();
  const stored = (await env.daemon.query('settings.getAll', {accountId: 4}) as {experimental: Record<string, unknown>}).experimental;
  assert.deepEqual([stored.sync, stored.computerUseAnimate, (stored.computerUseAllowedApps as unknown[]).length], [true, false, 1]);
  // Another account's change is not this page's.
  const reads = env.calls.length;
  await act(async () => env.emit('settings:changed', {accountId: 9, key: 'experimental'}));
  await settled();
  assert.equal(env.calls.length, reads);
});

// ---- Routines, Lasso

test('Recordings: opens the transcript from Settings and saves pending notes when leaving', async () => {
  const moves: unknown[][] = [];
  await page('recordings', {navigate: (...args) => void moves.push(args)});
  await settled();
  await act(async () => all('.ab-rec-row__main')[0]!.click());
  assert.deepEqual(moves, [['recordings', {session: 'rec-demo'}, 'replace']]);
  const env = await page('recordings', {query: new URLSearchParams({session: 'rec-demo'})});
  await settled();
  await click('Notes');
  await act(async () => type(all<HTMLTextAreaElement>('.ab-notes__editor')[0]!, 'Follow up on Monday'));
  unmount();
  await settled();
  assert.equal((env.calls.find(([path]) => path === 'audioBrain.updateSession')?.[1] as {notesMarkdown: string})?.notesMarkdown, 'Follow up on Monday');
});

test('Routines: conversational setup uses an ordinary editable chat with the account settings', async () => {
  const env = await page('routines');
  const route = {profileId: 'Work', browserMode: 'incognito' as const, windowId: 8, anchorTargetId: 'settings'};
  env.browserBinding = async () => route;
  await click('Set up in chat');
  await settled();
  const input = env.calls.find(([path]) => path === 'sessions.createAndPrompt')?.[1] as {browserBinding: unknown; message: {content: string}[]};
  assert.deepEqual(input.browserBinding, route);
  assert.match(input.message[0]!.content, /plain chat/);
});

test('Routines: mine and the other Macs’; the switch pauses with the revision; Remove asks and sends the revision; controls follow their rules', async () => {
  const env = await page('routines');
  assert.deepEqual([texts('.settings-routine .settings-row__title'), texts('[data-settings-section="On other Macs"] .settings-row__description'), texts('.settings-routine__parts')[1]], [['Morning brief', 'Check the build', 'Old cloud digest', 'One-time reminder'], ['Every Sunday 8PM · Runs on Studio · Active'], 'Every 30 minutesPending sync']);
  const switches = all<HTMLInputElement>('.settings-routine input');
  assert.deepEqual(switches.map(each => [each.checked, each.disabled]), [[true, false], [false, false], [true, true], [false, true]]);
  const items = (row: number) => (openMenus(), [...all('.settings-routine')[row]!.querySelectorAll('[role="menuitem"]')] as unknown as HTMLButtonElement[]);
  assert.deepEqual([items(1).map(item => [labelOf(item), item.disabled]), items(2).filter(item => !item.disabled).length], [[['Resume', false], ['Run now', true], ['Run history', false], ['Edit', false], ['Remove', false]], 0]);
  await act(async () => switches[0]!.click());
  await settled();
  assert.deepEqual(env.calls.at(-1), ['routines.update', {accountId: 4, routineId: 'r1', revision: 4, status: 'paused'}]);
  await act(async () => items(0).at(-1)!.click());
  assert.deepEqual(texts('dialog h2'), ['Remove “Morning brief”?']);
  await act(async () => all<HTMLButtonElement>('dialog .kit-button--destructive')[0]!.click());
  await settled();
  assert.deepEqual([env.calls.at(-1), texts('.settings-routine .settings-row__title').length], [['routines.delete', {accountId: 4, routineId: 'r1', revision: 4}], 3]);
});

test('Routines: one made in a chat links to it; a standalone one opens its own editor in place', async () => {
  const went: unknown[][] = [];
  await page('routines', {navigate: (...to) => void went.push(to)});
  const links = all('.settings-routine__link');
  assert.deepEqual(links.map(link => [link.tagName, link.getAttribute('href')?.replace(/^.*#\/u\/\d+\//, '') ?? null, (link as HTMLButtonElement).disabled === true]), [['A', 'tasks/c1', false], ['A', 'tasks/c2', false], ['BUTTON', null, true], ['BUTTON', null, false]]);
  await act(async () => (links[3] as HTMLButtonElement).click());
  assert.deepEqual(went, [['routines', {mode: 'edit', id: 'r4'}]]);
});

test('Lasso: the default shortcuts in two lists; the hotkey is off with lasso selection off; a new shortcut is validated and saved last in its kind', async () => {
  const env = await page('lasso');
  assert.deepEqual([texts('[data-settings-section="Text selection"] .settings-lasso__row .settings-row__title'), texts('[data-settings-section="Lasso selection"] .settings-lasso__row .settings-row__title'), row('Hotkey')?.description], [['Summarize', 'Translate'], ['Copy code', 'Search image'], 'Press ⌥ twice and draw a circle.']);
  await act(async () => all<HTMLButtonElement>('.settings-row--action[data-kind="text-selection"]')[0]!.click());
  const save = () => all<HTMLButtonElement>('dialog .kit-button--default')[0]!;
  const fill = async (selector: string, value: string) => {
    const field = all<HTMLInputElement>(selector)[0]!;
    await act(async () => {
      Object.getOwnPropertyDescriptor((field.tagName === 'TEXTAREA' ? browser.HTMLTextAreaElement : browser.HTMLInputElement).prototype, 'value')!.set!.call(field, value);
      field.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
    });
  };
  assert.deepEqual([texts('dialog h2'), save().disabled], [['Add shortcut'], true]);
  await fill('dialog [aria-label="Name"]', 'Explain');
  await fill('dialog [aria-label="Prompt"]', 'Explain {code}');
  assert.deepEqual([texts('.settings-form__error'), save().disabled], [['{code} is only available for lasso shortcuts.'], true]);
  await fill('dialog [aria-label="Prompt"]', 'Explain {text}');
  assert.equal(save().disabled, false);
  await act(async () => save().click());
  await settled();
  const sent = env.calls.at(-1) as unknown as [string, {key: string; patch: {shortcuts: {name: string; type: string}[]}}];
  assert.deepEqual([sent[0], sent[1].key, Object.keys(sent[1].patch), sent[1].patch.shortcuts.map(each => each.name), all('dialog[open]').length], ['settings.patch', 'lasso', ['shortcuts'], ['Summarize', 'Translate', 'Explain', 'Copy code', 'Search image'], 0]);
  await act(async () => row('Enable on lasso selection')!.control!.click());
  await settled();
  assert.equal(row('Hotkey')!.control!.disabled, true);
});

test('a dialog that refuses Escape gives the browser none to act on; one the browser closes itself tells its page, which can open it again (SET-401)', async () => {
  await page('lasso');
  await act(async () => all<HTMLButtonElement>('.settings-row--action[data-kind="text-selection"]')[0]!.click());
  assert.equal(all('dialog[open]')[0]!.getAttribute('closedby'), 'none', 'Add shortcut closes by Cancel, Save or outside');
  await page('developers');
  const help = () => all<HTMLButtonElement>('.settings-help').find(each => each.textContent?.includes('MCP'))!;
  await act(async () => help().click());
  const dialog = all<HTMLDialogElement>('dialog[open]')[0]!;
  assert.equal(dialog.getAttribute('closedby'), 'closerequest');
  // Chromium's second Escape: a cancel the page can't refuse, then the dialog closes on its own.
  await act(async () => (dialog.close(), void dialog.dispatchEvent(new browser.Event('close') as unknown as Event)));
  await act(async () => help().click());
  assert.deepEqual(texts('dialog[open] h2'), ['Set up Aux MCP server']);
});

test('a dialog the browser closes while its page keeps it open is shown again, with what the page then says (review D2)', async () => {
  await page('developers', {failing: {'remoteControl.closePairingInvitation': 'The relay did not answer.'}});
  await settled();
  await act(async () => button('Pair phone').click());
  await settled();
  const dialog = all<HTMLDialogElement>('dialog[open]')[0]!;
  await act(async () => (dialog.close(), void dialog.dispatchEvent(new browser.Event('close') as unknown as Event)));
  await settled();
  assert.deepEqual([texts('dialog[open] h2'), texts('dialog[open] .kit-dialog__error')], [['Pair a phone'], ['The relay did not answer.']]);
});

test('a handle moved from the keyboard takes the focus back after every answer that moves it, until a pointer is used (review D6)', async () => {
  const {useMovedHandleFocus} = (await vite.ssrLoadModule('/src/settings/kit/Kit.tsx')) as typeof import('./kit/Kit.tsx');
  const {useState} = await import('react');
  let reorder: (order: string[]) => void = () => {};
  function Handles() {
    const [order, setOrder] = useState(['a', 'b', 'c']);
    reorder = setOrder;
    const focus = useMovedHandleFocus(order);
    return createElement('div', null, order.map(id => createElement('button', {key: id, id, ref: focus.ref(id), onKeyDown: () => focus.moved(id)})));
  }
  await mount(createElement(Handles));
  const a = () => browser.document.getElementById('a') as unknown as HTMLElement;
  a().focus();
  // Two ↓ presses before the daemon answers the first, then the two answers, each moving the row. Chromium drops the focus
  // of a moved row (React takes it out and puts it back); happy-dom keeps it, so a blur stands in for that.
  await act(async () => void (press(a(), 'ArrowDown'), press(a(), 'ArrowDown')));
  for (const order of [['b', 'a', 'c'], ['b', 'c', 'a']]) {
    a().blur();
    await act(async () => reorder(order));
    assert.equal(browser.document.activeElement?.id, 'a', `after the answer ${order.join('')}`);
  }
  // A pointer used since: a later change of order (a drag) leaves the focus where it is.
  await act(async () => void browser.document.body.dispatchEvent(new browser.Event('pointerdown', {bubbles: true})));
  a().blur();
  await act(async () => reorder(['a', 'b', 'c']));
  assert.equal(browser.document.activeElement, browser.document.body);
});

// ---- Developers, Security & Privacy

test('Developers: compact replies keep only chosen details, reflecting storage changes from other windows', async () => {
  Object.defineProperty(globalThis, 'localStorage', {value: browser.localStorage, configurable: true, writable: true});
  try {
    await page('developers');
    assert.ok(row('Tool visibility'));
    await act(async () => row('Message details')!.control!.click());
    const boxes = () => all('.settings-chat-details .kit-checkbox') as HTMLInputElement[];
    const selected = () => boxes().filter(box => box.checked).map(box => box.parentElement!.textContent);
    assert.equal(boxes().length, 12);
    assert.deepEqual(selected(), []);
    await act(async () => boxes()[0]!.click());
    assert.equal(browser.localStorage.getItem('aux.chat.details.copy.v1'), '1');
    await act(async () => {
      browser.localStorage.setItem('aux.chat.details.cost.v1', '1');
      browser.dispatchEvent(new browser.Event('storage'));
    });
    assert.deepEqual(selected(), ['Copy', 'Cost']);
    await act(async () => button('Select all')!.click());
    assert.equal(selected().length, 12);
    await act(async () => button('Clear all')!.click());
    assert.deepEqual(selected(), []);
    await act(async () => button('Done')!.click());
    assert.equal(boxes().length, 0);
  } finally {
    delete (globalThis as {localStorage?: unknown}).localStorage;
  }
});

const button = (label: string, within = '') => all<HTMLButtonElement>(`${within} button`).find(each => each.textContent?.trim() === label)!;

const PHONE = {id: '22222222-2222-4222-8222-222222222222', name: 'Alex’s iPhone', pairedAt: '2026-11-19T12:00:00.000Z'};

test('Developers: a failed paired-device read exposes Retry and recovery shows the saved device', async () => {
  const env = standInEnv({pairedPhones: [PHONE]});
  const query = env.daemon.query;
  let reads = 0;
  env.daemon.query = async (procedure, input) => {
    if (procedure === 'remoteControl.pairedDevices' && reads++ === 0) throw new Error('List unavailable');
    return query(procedure, input);
  };
  await mount(createElement(views.developers!, {env}));
  assert.deepEqual(texts('.settings-remote [role="alert"]'), ['Could not load paired phones']);
  assert.deepEqual(texts('.settings-remote__box [role="status"]'), []);
  await act(async () => button('Retry', '.settings-remote').click());
  await settled();
  assert.deepEqual([reads, texts('.settings-remote [role="alert"]'), all(`[aria-label="Remove ${PHONE.name}"]`).length], [2, [], 1]);
});

test('Developers: a CLI check that failed says so in the tile with Retry, and the tile comes back (SET-404)', async () => {
  const env = standInEnv();
  const query = env.daemon.query;
  let checks = 0;
  env.daemon.query = async (procedure, input) => {
    if (procedure === 'developers.checkCliInstallation' && checks++ === 0) throw new Error('The CLI check did not finish.');
    return query(procedure, input);
  };
  await mount(createElement(views.developers!, {env}));
  assert.deepEqual(texts('.settings-tile [role="alert"]'), ['The CLI check did not finish.']);
  await act(async () => button('Retry', '.settings-tile').click());
  await settled();
  assert.deepEqual([checks, texts('.settings-tile [role="alert"]'), button('Retry', '.settings-tile')], [2, [], undefined]);
});

test('Developers: Update asks first, then installs; the MCP switch is off until turned on; Remote Control shows its command and turns off', async () => {
  const env = await page('developers', {pairedPhones: [PHONE]});
  assert.deepEqual([button('Update') !== undefined, texts('.settings-tile__note'), row('Enable Aux MCP server')!.control!.checked, row('Enable Aux MCP server')!.control!.disabled], [true, ['Aux CLI 1.3.0 is available.'], false, false]);
  await act(async () => button('Update').click());
  assert.deepEqual([texts('dialog[open] h2'), env.calls], [['Update Aux CLI?'], []]);
  await act(async () => all<HTMLButtonElement>('dialog[open] [data-confirm]')[0]!.click());
  await settled();
  assert.deepEqual([env.calls.at(-1)?.[0], env.toaster.toasts.get().map(toast => toast.title), button('Reinstall') !== undefined], ['developers.installCli', ['Aux CLI updated.'], true]);
  openMenus();
  const items = all<HTMLButtonElement>('.settings-row [role="menuitem"]').map(item => [item.textContent, item.disabled]);
  assert.deepEqual(items, [['Download', false], ['Install to all agents', false], ['Codex', false], ['Claude Code', false], ['Cursor', true], ['OpenCode', true]]);
  assert.deepEqual([texts('.settings-remote__box [role="status"]'), texts('.settings-remote__command')], [['Ready for remote sessions · Alexs-Mac'], [`aux exec --host 'Alexs-Mac' "Your task"`]]);
  const remote = () => all<HTMLInputElement>('.settings-remote input')[0]!;
  await act(async () => remote().click());
  await settled();
  assert.deepEqual([env.calls.at(-1)?.[0], remote().checked, all('.settings-remote__box').length], ['remoteControl.disable', false, 0]);
});

test('Developers: Enable Aux MCP server adds Aux to each installed tool and says where, takes it out again, installs the CLI first, shows its work and its failures', async () => {
  const mcp = () => row('Enable Aux MCP server')!, toggle = () => mcp().element.querySelector<HTMLInputElement>('input')!;
  const lines = () => [...mcp().element.querySelectorAll('.settings-row__description')].map(line => line.textContent);
  const env = await page('developers', {cli: {installed: false, updateAvailable: false}});
  await settled();
  assert.deepEqual([toggle().checked, toggle().disabled, lines()], [false, false, ['Claude Code · Not added', 'Codex · Not added', 'Cursor · Not added', 'OpenCode · Not added']]);
  await act(async () => toggle().click());
  await settled();
  assert.deepEqual([env.calls.at(-1), toggle().checked, lines(), button('Reinstall') !== undefined],
    [['developers.setAuxMcp', {enabled: true}], true, ['Claude Code · ~/.claude.json', 'Codex · ~/.codex/config.toml', 'Cursor · ~/.cursor/mcp.json', 'OpenCode · ~/.config/opencode/opencode.json'], true]);
  await act(async () => toggle().click());
  await settled();
  assert.deepEqual([env.calls.at(-1), toggle().checked, lines()[0]], [['developers.setAuxMcp', {enabled: false}], false, 'Claude Code · Not added']);

  // While it works, each tool says what is happening to it and the switch waits.
  await page('developers', {writeGate: new Promise<void>(() => {})});
  await settled();
  await act(async () => toggle().click());
  assert.deepEqual([toggle().checked, toggle().disabled, lines()[0], mcp().element.querySelectorAll('.kit-spinner').length], [true, true, 'Claude Code · Adding…', 1]);

  // A tool that couldn't be changed says why in its line, and Retry tries again; a failed call says so the same way.
  const codex = {id: 'codex', label: 'Codex', installed: true, registered: false, where: '~/.codex/config.toml', error: 'Error: config.toml is locked'};
  const partly = await page('developers', {auxMcp: [{id: 'claude-code', label: 'Claude Code', installed: true, registered: false, where: '~/.claude.json'}, codex]});
  await settled();
  await act(async () => toggle().click());
  await settled();
  assert.deepEqual([toggle().checked, lines(), button('Retry', '.settings-row')?.textContent], [false, ['Claude Code · ~/.claude.json', 'Codex · Error: config.toml is locked'], 'Retry']);
  await act(async () => button('Retry', '.settings-row').click());
  await settled();
  assert.deepEqual(partly.calls.filter(([path]) => path === 'developers.setAuxMcp'), [['developers.setAuxMcp', {enabled: true}], ['developers.setAuxMcp', {enabled: true}]]);
  await page('developers', {failing: {'developers.setAuxMcp': 'Aux CLI installation is not supported on linux x64.'}});
  await settled();
  await act(async () => toggle().click());
  await settled();
  assert.deepEqual([[...mcp().element.querySelectorAll('[role="alert"]')].map(alert => alert.textContent), toggle().checked, button('Retry', '.settings-row') !== undefined], [['Aux CLI installation is not supported on linux x64.'], false, true]);
});
// ----

test('Developers: Remote Control with no device paired says so and pairs from there; a paired device is listed and can be removed', async () => {
  const env = await page('developers');
  await settled();
  assert.deepEqual([all('.settings-remote input').length, texts('.settings-remote__box [role="status"]'), texts('.settings-remote__command'), button('Pair phone').disabled],
    [1, ['No device is paired with this Mac yet. Pair one to start remote sessions.'], [], false]);
  await act(async () => button('Pair phone').click());
  await settled();
  assert.deepEqual([env.calls.at(-1)?.[0], texts('dialog[open] h2'), all('dialog[open] .settings-pairing-qr svg').length, texts('dialog[open] code').slice(-1)], ['remoteControl.pairingInvitation', ['Pair a phone'], 1, ['aux pair']]);
  await act(async () => button('Done', 'dialog[open]').click());
  await settled();
  assert.equal(env.calls.at(-1)?.[0], 'remoteControl.closePairingInvitation');

  // The dialog no longer says both devices must share a network, and the question says which way the device came.
  for (const [pairingFrom, words] of [['network', 'Allow Alex’s iPhone to connect to this Mac? It is on your network.'], ['relay', 'Allow Alex’s iPhone to connect to this Mac? It is connecting through Aux’s relay, from another network. Allow it only if this is your device.']] as const) {
    const asking = await page('developers', {pairingFrom});
    await settled();
    await act(async () => button('Pair phone').click());
    await settled();
    assert.deepEqual([texts('dialog[open] > p').slice(0, 1), texts('dialog[open] .settings-pairing-approval p')], [['Open this pairing link on your phone. It connects directly on the same network, or through Aux’s relay from another one. It expires after 10 minutes.'], [words]]);
    await act(async () => button('Allow', 'dialog[open]').click());
    await settled();
    assert.deepEqual(asking.calls.find(([path]) => path === 'remoteControl.respondPairing'), ['remoteControl.respondPairing', {accountId: 4, deviceId: '11111111-1111-4111-8111-111111111111', allow: true}]);
  }

  // A phone that isn't signed in is asked about once, to sign in and connect; its sealed request is never offered for a
  // code. Allowed, the dialog waits until the phone is paired, then closes.
  const signingIn = await page('developers', {pairingFrom: 'account'});
  await settled();
  assert.deepEqual(texts('.settings-section .settings-row__title').filter(title => title === 'Alex’s iPhone'), []);
  await act(async () => button('Pair phone').click());
  await settled();
  assert.deepEqual(texts('dialog[open] .settings-pairing-approval p'), ['Allow Alex’s iPhone to sign in to your Aux account and connect to this Mac? It scanned this pairing code.']);
  await act(async () => button('Allow', 'dialog[open]').click());
  await settled();
  // Allow names the request the dialog showed.
  assert.deepEqual(signingIn.calls.find(([path]) => path === 'remoteControl.respondPairing'), ['remoteControl.respondPairing', {accountId: 4, deviceId: '11111111-1111-4111-8111-111111111111', requestId: '22222222-2222-4222-8222-222222222222', allow: true}]);
  assert.deepEqual([texts('dialog[open] .settings-row__description').slice(-1), signingIn.toaster.toasts.get().map(toast => toast.title)], [['Connecting Alex’s iPhone…'], []]);
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 1_100))));
  await settled();
  assert.deepEqual([all('dialog[open]').length, signingIn.toaster.toasts.get().map(toast => toast.title), signingIn.calls.some(([path]) => path === 'remoteControl.closePairingInvitation')], [0, ['Phone paired'], true]);

  // Two devices signed in with the code: neither is offered, and the dialog says to start again.
  await page('developers', {pairingFrom: 'conflict'});
  await settled();
  await act(async () => button('Pair phone').click());
  await settled();
  assert.deepEqual([texts('dialog[open] [role="alert"]').slice(-1), all('dialog[open] .settings-pairing-approval').length], [['This pairing code was used by more than one device, so neither was allowed. Generate a new code to start again.'], 0]);

  const paired = await page('developers', {pairedPhones: [PHONE]});
  await settled();
  assert.deepEqual(texts('.settings-remote__box .settings-remote__text p').filter(text => text === PHONE.name), [PHONE.name]);
  await act(async () => all<HTMLButtonElement>(`button[aria-label="Remove ${PHONE.name}"]`)[0]!.click());
  await act(async () => all<HTMLButtonElement>('dialog[open] [data-confirm]')[0]!.click());
  await settled();
  assert.deepEqual([paired.calls.at(-1), texts('.settings-remote__box [role="status"]')], [['remoteControl.revokeDevice', {accountId: 4, deviceId: PHONE.id}], ['No device is paired with this Mac yet. Pair one to start remote sessions.']]);
});

test('Developers: signed out, Sign in shows beside a switch that turns on and pairs with this Mac alone; without a platform Install is off', async () => {
  const env = await page('developers', {isSignedIn: false, cli: {installed: false, updateAvailable: false, platform: null}});
  const remote = () => all<HTMLInputElement>('.settings-remote input')[0]!;
  assert.deepEqual([button('Sign in') !== undefined, remote().checked, remote().disabled, button('Install').disabled, row('Enable Aux MCP server')!.control!.checked], [true, false, false, true, false]);
  await act(async () => remote().click());
  await settled();
  assert.deepEqual([env.calls.at(-1)?.[0], remote().checked, texts('.settings-remote__box [role="status"]'), button('Pair phone').disabled],
    ['remoteControl.enable', true, ['No device is paired with this Mac yet. Pair one on your network to start remote sessions.'], false]);
  await act(async () => button('Pair phone').click());
  await settled();
  assert.match(all('dialog[open]')[0]!.textContent!, /It pairs with this Mac only, with no Aux account/);
});

test('Developers: a local or paused account can turn Remote Control on, with Sign in beside it; signing in from another window hides Sign in (SET-2)', async () => {
  for (const account of ['local', 'paused'] as const) {
    await page('developers', {account});
    assert.deepEqual([all<HTMLInputElement>('.settings-remote input')[0]!.disabled, button('Sign in') !== undefined], [false, true], account);
  }
  // An account record that is not there reads as signed out, not as a failure.
  const missing = standInEnv();
  const ask = missing.daemon.query;
  missing.daemon.query = async (procedure, input) => (procedure === 'accounts.get' ? null : ask(procedure, input));
  await mount(createElement(views.developers!, {env: missing}));
  assert.deepEqual([all<HTMLInputElement>('.settings-remote input')[0]!.disabled, button('Sign in') !== undefined], [false, true]);
  const env = standInEnv({account: 'local'});
  await mount(createElement(views.developers!, {env}));
  const query = env.daemon.query;
  env.daemon.query = async (procedure, input) => (procedure === 'accounts.get' ? {mode: 'cloud', authStatus: 'active', userId: 'u1'} : query(procedure, input));
  await act(async () => void browser.dispatchEvent(new browser.Event('focus')));
  await settled();
  assert.deepEqual([all<HTMLInputElement>('.settings-remote input')[0]!.disabled, button('Sign in')], [false, undefined]);
});

test('Privacy: the delete dialog needs a period and an item, fills in its details, and removes the chosen kinds', async () => {
  const env = await page('privacy');
  await act(async () => button('Delete', '.settings-row').click());
  const confirm = () => all<HTMLButtonElement>('dialog[open] [data-confirm]')[0]!;
  assert.deepEqual([texts('dialog[open] h2'), confirm().disabled], [['Delete browsing data'], true]);
  const period = all<HTMLSelectElement>('dialog[open] select')[0]!;
  await act(async () => choose(period, 'Last 24 hours'));
  await settled();
  assert.deepEqual([texts('.settings-checks small'), confirm().disabled], [['From 2 sites', 'From 3 sites', '4 items'], true]);
  const boxes = all<HTMLInputElement>('.settings-checks input');
  await act(async () => (boxes[0]!.click(), boxes[5]!.click()));
  await act(async () => confirm().click());
  await settled();
  const [name, options, kinds] = env.calls.at(-1) as [string, {since: number}, object];
  assert.deepEqual([name, Math.round((Date.now() - options.since) / 3_600_000), Object.keys(kinds).length, env.toaster.toasts.get().map(toast => toast.title), all('dialog[open]').length], ['browsingData.remove', 24, 7, ['Browsing data deleted.'], 0]);
});

test('Privacy: the ad blocker’s status and filter count; turning off asks, turning on does not; a paused site resumes', async () => {
  const env = await page('privacy');
  assert.match(row('Block ads and trackers')!.description!, /^Last updated .* ago$/);
  assert.deepEqual([row('Manage filters')?.description, row('news.example') !== undefined], ['3 filters configured', true]);
  await act(async () => row('Block ads and trackers')!.control!.click());
  assert.deepEqual([texts('dialog[open] h2'), env.calls], [['Turn off the ad blocker?'], []]);
  await act(async () => all<HTMLButtonElement>('dialog[open] [data-confirm]')[0]!.click());
  await settled();
  assert.deepEqual([env.calls.at(-1), row('Manage filters'), row('Block ads and trackers')?.description], [['adblock.setEnabled', false], undefined, 'Browse with more privacy and fewer distractions.']);
  await act(async () => row('Block ads and trackers')!.control!.click());
  await settled();
  assert.deepEqual([env.calls.at(-1), all('dialog[open]').length], [['adblock.setEnabled', true], 0], 'lists already in use: none are added');
  await act(async () => button('Resume').click());
  await settled();
  assert.deepEqual([env.calls.at(-1), row('Paused sites')], [['adblock.resumeSite', 'news.example'], undefined]);
});

test('Privacy: a blocker that is on with no lists says so and offers the first ones; they are added in order with no toast', async () => {
  const env = await page('privacy', {filterLists: 'none'});
  assert.deepEqual([row('Block ads and trackers')!.description, row('Manage filters')!.description, button('Add recommended lists').disabled], ['No filter lists yet', '0 filters configured', false]);
  await act(async () => button('Add recommended lists').click());
  await settled();
  assert.deepEqual([env.calls, env.toaster.toasts.get(), row('Manage filters')!.description, button('Add recommended lists'), texts('.settings-row [role="alert"]')], [FIRST_LISTS.map(list => ['adblock.addSubscription', {url: list.url, name: list.title}]), [], '6 filters configured', undefined, []]);

  // Turning on a blocker with no lists and no rules gives it the same ones; the worker adding them at that moment doubles none.
  const off = await page('privacy', {filterLists: 'none', adblockState: {enabled: false}});
  await call(off.adblock!, 'addSubscription', {url: FIRST_LISTS[0]!.url, name: FIRST_LISTS[0]!.title});
  off.calls.length = 0;
  await act(async () => row('Block ads and trackers')!.control!.click());
  await settled();
  assert.deepEqual([off.calls.map(([name]) => name), row('Manage filters')!.description, off.toaster.toasts.get(), texts('.settings-row [role="alert"]')], [['adblock.setEnabled', ...FIRST_LISTS.map(() => 'adblock.addSubscription')], '6 filters configured', [], []]);
});

test('Privacy: lists that could not be added, or did not download, are said in the row with Retry and never in a toast; lists on their way show how far along', async () => {
  const refused = await page('privacy', {filterLists: 'none', failing: {'adblock.addSubscription': 'Offline.'}});
  for (const label of ['Add recommended lists', 'Retry', 'Retry']) {
    await act(async () => button(label).click());
    await settled();
    assert.deepEqual([texts('.settings-row [role="alert"]'), refused.toaster.toasts.get(), button('Retry').disabled], [['Couldn’t add the recommended lists.'], [], false], label);
  }

  const failed = await page('privacy', {filterLists: 'failed'});
  assert.deepEqual([row('Manage filters')!.description, texts('.settings-row [role="alert"]'), button('Add recommended lists')], ['6 filters configured', ['6 lists couldn’t download.'], undefined]);
  await act(async () => button('Retry').click());
  await settled();
  assert.deepEqual([failed.calls, texts('.settings-row [role="alert"]'), button('Retry'), failed.toaster.toasts.get()], [[['adblock.startSubscriptionUpdate', {ids: ['l1', 'l2', 'l3', 'l4', 'l5', 'l6']}]], [], undefined, []]);

  await page('privacy', {filterLists: 'downloading', adblockState: {activeUpdateJobIds: ['job3']}});
  assert.deepEqual([row('Block ads and trackers')!.description, row('Manage filters')!.description, button('Retry'), button('Add recommended lists'), button('Configure').disabled], ['Updating filters…', 'Downloaded 2 of 6 lists…', undefined, undefined, true]);
});

test('Privacy: Configure lists the catalogue’s lists not yet in use, a regional one with its language; ticking one adds it and waits for its download', async () => {
  const env = await page('privacy');
  const group = (name: string) => all(`.settings-filters [role="group"][aria-label="${name}"] .kit-menu__name`).map(each => each.textContent);
  assert.deepEqual([group('Recommended'), group('Regional').length, texts('.settings-filters [role="group"][aria-label="Regional"] label')[0]], [CATALOGUE.recommended.filter(list => !['EasyList', 'EasyPrivacy'].includes(list.title)).map(list => list.title), CATALOGUE.regional.length, 'Liste ARArabic']);
  await act(async () => type(all<HTMLInputElement>('.settings-filters .kit-menu__search')[0]!, 'japan'));
  assert.deepEqual([group('Recommended'), group('Regional'), texts('.settings-filters .kit-menu__label')], [[], ['AdGuard Japanese'], ['Regional']]);
  await act(async () => all<HTMLInputElement>('.settings-filters [role="group"] input')[0]!.click());
  // The page asks after the list's update job a second on.
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 1_100))));
  const japanese = CATALOGUE.regional.find(list => list.language === 'ja')!;
  assert.deepEqual([env.calls, env.toaster.toasts.get().map(toast => toast.title), group('Regional'), texts('.settings-filters .kit-menu__label')], [[['adblock.addSubscription', {url: japanese.url, name: japanese.title}]], ['Updated'], [], ['In use']]);
  await act(async () => type(all<HTMLInputElement>('.settings-filters .kit-menu__search')[0]!, 'nothing like this'));
  assert.deepEqual(texts('.settings-filters .kit-menu__empty'), ['No matching filters']);
});

test('Privacy: without the ad blocker its section is absent; cookies are disabled when the extension does not control them', async () => {
  await page('privacy', {hasAdblock: false, cookieControl: 'controlled_by_other_extensions', missingPrefs: ['getCrashReports']});
  assert.deepEqual([all('[data-settings-section="Ad blocker"]').length, row('Allow third-party cookies')!.control!.disabled, row('Send crash reports')], [0, true, undefined]);
  const env = await page('privacy');
  const cookies = row('Allow third-party cookies')!.control!;
  await act(async () => choose(cookies, 'Block all'));
  await settled();
  assert.deepEqual([env.calls.at(-1), env.toaster.toasts.get().map(toast => toast.title)], [['thirdPartyCookies.set', false], ['Third-party cookie setting updated.']]);
});

// ---- Skills, MCPs

test('Skills: the groups in order with hidden built-ins left out; only a user skill can be deleted, and it asks first', async () => {
  const went: unknown[][] = [];
  const env = await page('skills', {navigate: (...to) => void went.push(to)});
  assert.deepEqual(all('[data-settings-section]').map(section => [section.dataset.settingsSection, [...section.querySelectorAll('.settings-skill .settings-row__title')].map(title => title.textContent)]), [['My Skills', ['Weekly review']], ['Built-in Skills', ['Research']], ['System', ['Aux', 'Visualize']], ['Password Manager', ['Bitwarden']]]);
  openMenus();
  assert.equal(all('.settings-skill [role="menuitem"]').length, 1);
  await act(async () => all<HTMLButtonElement>('.settings-skill__link')[1]!.click());
  assert.deepEqual(went, [['plugins/skills/YnVpbHRpbi9yZXNlYXJjaA']]);
  openMenus();
  await act(async () => all<HTMLButtonElement>('.settings-skill [role="menuitem"]')[0]!.click());
  assert.deepEqual([texts('dialog[open] h2'), env.calls], [['Delete Weekly review?'], []]);
  await act(async () => all<HTMLButtonElement>('dialog[open] [data-confirm]')[0]!.click());
  await settled();
  assert.deepEqual([env.calls.at(-1), env.toaster.toasts.get().map(toast => toast.title), all('[data-settings-section="My Skills"]').length], [['projects.deleteSkill', {accountId: 4, projectId: null, skillPath: 'user/weekly'}], ['Deleted Weekly review.'], 0]);
});

test('Skills: Import without a folder picker says so', async () => {
  const env = await page('skills');
  await act(async () => button('Import').click());
  await settled();
  assert.deepEqual(env.toaster.toasts.get().map(toast => toast.title), ['Folder picker is not available on this device.']);
});

test('MCPs: a server’s row, its status mark and its menu by state; the switch retains loaded settings with the daemon’s raw reply', async () => {
  const env = await page('mcps');
  assert.deepEqual([texts('.settings-mcp .settings-row__title'), texts('.settings-mcp .settings-row__description'), all('.settings-mcp__mark').map(mark => mark.getAttribute('title'))], [['granola', 'linear', 'files'], ['2 tools cached · https://mcp.granola.example/mcp', '0 tools cached · https://mcp.linear.example/mcp', '0 tools cached · npx -y @example/files-mcp "/Users/me/My Documents"'], ['Connected', 'Connected · Auth required']]);
  const items = (row: number) => (openMenus(), ([...all('.settings-mcp')[row]!.querySelectorAll('[role="menuitem"]')] as unknown as HTMLButtonElement[]).map(item => [item.textContent, item.disabled]));
  assert.deepEqual([items(0).map(([label]) => label), items(1)[0], items(2).map(([label]) => label), items(2)[3]], [['Reconnect', 'Edit', 'Test connection', 'View tools', 'Refresh tools', 'Disconnect'], ['Authorize', false], ['Edit', 'Test connection', 'View tools', 'Refresh tools', 'Delete'], ['Refresh tools', true]]);
  await act(async () => all<HTMLInputElement>('.settings-mcp input')[2]!.click());
  await settled();
  assert.ok(env.settings.settings.get(), 'toggling must not replace the loaded settings with undefined');
  assert.deepEqual([env.calls.findLast(([name]) => name === 'mcp.setEnabled'), all<HTMLInputElement>('.settings-mcp input')[2]!.checked], [['mcp.setEnabled', {accountId: 4, name: 'files', enabled: true}], true]);
});

test('MCPs: a local server that couldn’t start says why on its row, with all it wrote on hover', async () => {
  const env = await page('mcps');
  const stderr = 'node:internal/modules/cjs/loader:1228\nError: Cannot find module \'/nowhere/server.mjs\'\n    at Module._resolveFilename';
  const query = env.daemon.query.bind(env.daemon), mutate = env.daemon.mutate.bind(env.daemon);
  let tried = false;
  env.daemon.query = async (procedure, input) => procedure === 'mcp.connectionStatus' && (input as {name?: string})?.name === 'files' && tried
    ? {status: 'invalid_server', message: 'Error: Cannot find module \'/nowhere/server.mjs\'', details: stderr} : query(procedure, input);
  env.daemon.mutate = async (procedure, input) => {
    if (procedure !== 'mcp.setEnabled') return mutate(procedure, input);
    tried = true;
    throw new Error('\'files\' didn’t connect: Error: Cannot find module \'/nowhere/server.mjs\'');
  };
  await act(async () => all<HTMLInputElement>('.settings-mcp input')[2]!.click());
  await settled();
  const row = all('.settings-mcp')[2]!, line = row.querySelector('.settings-row__description')!;
  assert.deepEqual([line.textContent, line.getAttribute('title'), row.querySelector('.settings-mcp__mark')?.getAttribute('title')],
    ['0 tools cached · Error: Cannot find module \'/nowhere/server.mjs\'', stderr, 'Invalid server']);
});

test('MCPs: adding a server needs a valid form, makes the name unique, saves it and starts its connection', async () => {
  const env = await page('mcps');
  await act(async () => all<HTMLButtonElement>('.settings-row--action')[0]!.click());
  const add = () => all<HTMLButtonElement>('dialog[open] .kit-button--default')[0]!;
  const fill = async (label: string, value: string) => {
    const field = all<HTMLInputElement>(`dialog[open] [aria-label="${label}"]`)[0]!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(field, value);
      field.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
    });
  };
  assert.deepEqual([texts('dialog[open] h2'), add().disabled], [['Create MCP server'], true]);
  await fill('Name', 'granola');
  await fill('URL', 'http://mcp.example.com/mcp');
  assert.equal(add().disabled, true, 'http is only for this machine');
  await fill('URL', 'https://mcp.example.com/mcp');
  await act(async () => add().click());
  await settled();
  assert.deepEqual([env.calls.slice(-2), texts('.settings-mcp .settings-row__title').at(-1), all('dialog[open]').length], [[['mcp.saveServer', {accountId: 4, name: 'granola_2', server: {enabled: true, transport: 'streamable-http', url: 'https://mcp.example.com/mcp', auth: {type: 'auto'}}}], ['mcp.connect', {accountId: 4, name: 'granola_2'}]], 'granola_2', 0]);
});

test('MCP OAuth opens the daemon response URL, polls while its popup is open, and reloads settings after authorization', async () => {
  const popup = Promise.withResolvers<void>(), opened: string[] = [];
  const env = await page('mcps');
  env.openPopup = async url => {opened.push(url); await popup.promise;};
  const query = env.daemon.query.bind(env.daemon), mutate = env.daemon.mutate.bind(env.daemon), load = env.settings.load.bind(env.settings);
  let authorized = false, reads = 0, loads = 0;
  env.daemon.query = async (procedure, input) => {
    if (procedure === 'mcp.connectionStatus' && (input as {name?: string})?.name === 'linear') {
      reads++;
      return {status: authorized ? 'connected' : 'connecting', authStatus: authorized ? 'authorized' : 'required'};
    }
    return query(procedure, input);
  };
  env.daemon.mutate = async (procedure, input) => procedure === 'mcp.connect'
    ? {connection: {status: 'connecting', authorizationUrl: 'https://auth.example/authorize'}, settings: env.settings.settings.get()}
    : mutate(procedure, input);
  env.settings.load = async () => {loads++; await load();};
  openMenus();
  await act(async () => (all('.settings-mcp')[1]!.querySelector('[role="menuitem"]') as HTMLButtonElement).click());
  await settled();
  assert.deepEqual(opened, ['https://auth.example/authorize']);
  const before = reads;
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 1100))));
  assert.ok(reads > before, 'a newly started connection is polled while the popup remains open');
  authorized = true;
  await act(async () => popup.resolve());
  await settled();
  assert.ok(loads > 0, 'the authorized tool inventory is loaded');
  assert.equal(all('.settings-mcp__mark')[1]!.getAttribute('title'), 'Connected');
});

// ---- Memory → Overview and History

const named = (label: string) => all<HTMLButtonElement>('button').find(each => each.textContent?.trim() === label || each.getAttribute('aria-label') === label)!;
const click = async (label: string) => (await act(async () => named(label).click()), settled());

test('Memory → Overview: a log links to its source and filters by the body of a closed entry', async () => {
  await page('memoryFiles', {memory: 'daily'});
  await drawn('.settings-memory-entry__body');
  assert.equal(all('.settings-memory-entry').length, 3);
  assert.match(all<HTMLAnchorElement>('.settings-memory-entry__body a')[0]!.href, /tasks\/trip/);
  await act(async () => type(all<HTMLInputElement>('.settings-memory-tools input')[0]!, 'diagrams'));
  assert.deepEqual(texts('.settings-memory-entry button span'), ['Design review']);
});

test('Memory → Overview: with no file named the first is chosen; a large file waits; a save keeps the hidden lines and refuses a file that changed', async () => {
  const went: unknown[] = [];
  await page('memoryFiles', {navigate: (...to) => void went.push(to)});
  assert.deepEqual([went, texts('.settings-panes__scroll > .settings-tree > li > * > span')], [[['memories/files', {path: 'people/jane.md'}, 'replace']], ['People', 'Projects', 'Daily notes', 'About you', 'Long-term memory']]);
  await page('memoryFiles', {query: new URLSearchParams({path: 'daily/2026-11-12.md'})});
  assert.deepEqual([texts('.settings-empty__description'), named('Open file') !== undefined], [['This file is 400 KB. Opening it may be slow.'], true]);
  const env = await page('memoryFiles', {query: new URLSearchParams({path: 'people/jane.md'})});
  await click('Edit');
  const editor = all<HTMLTextAreaElement>('.settings-panes__editor')[0]!;
  assert.equal(editor.value, '# Jane\n- Works at Globex\n- Likes tea');
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, '# Jane\n- Works at Initech\n- Likes tea');
    editor.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await click('Save');
  assert.deepEqual(env.calls.at(-1), ['memory.writeFile', {accountId: 4, filePath: 'people/jane.md', content: '# Jane\n<!-- id: 7 -->\n- Works at Initech\n- Likes tea\n'}]);
  assert.equal(all('.settings-panes__editor').length, 0, 'back to the preview');
  // The agent changes the file while it is being edited: nothing is written.
  await click('Edit');
  await env.daemon.mutate('memory.writeFile', {accountId: 4, filePath: 'people/jane.md', content: '# Jane\nchanged elsewhere\n'});
  const writes = env.calls.length;
  await click('Save');
  assert.deepEqual([env.calls.length, env.toaster.toasts.get().at(-1)?.title], [writes, 'This memory file changed since you opened it, so your edit wasn’t saved. Copy it, then open the file again.']);
});

test('Memory → History: runs under their days with a failed one badged, the newest open; Revert only for a successful run with changes, and it asks', async () => {
  await page('memoryHistory');
  assert.deepEqual([texts('.settings-history__list h3').length, texts('.settings-history__title'), texts('.settings-panes__note')], [2, ['Memory review', 'Planning the Lisbon tripFailed', 'A question about tea'], []]);
  const env = await page('memoryHistory', {query: new URLSearchParams({entry: 'h3'})});
  assert.deepEqual([texts('.settings-history__details dd'), texts('.settings-history__path > span:first-child'), texts('.settings-history__card > header'), texts('.settings-history__talk > div').length], [['Overnight curation', '83.4s', 'aux / aux-small', '18640 (5200 in · 640 out)', '64% (12000 read · 800 write)', '$0.0123'], ['Jane', 'Oct 1, 2026'], ['2 files changed +1-4'], 2]);
  await click('More history actions');
  openMenus();
  await click('Revert');
  assert.equal(env.calls.some(([name]) => name === 'memory.revertHistoryEntry'), false, 'nothing until confirmed');
  const titles = new Set<string>();
  const unsubscribe = env.toaster.toasts.subscribe(() => env.toaster.toasts.get().forEach(toast => titles.add(toast.title)));
  try {
    await act(async () => all<HTMLButtonElement>('[data-confirm]')[0]!.click());
    await settled();
    assert.deepEqual([env.calls.find(([name]) => name === 'memory.revertHistoryEntry'), [...titles]], [['memory.revertHistoryEntry', {accountId: 4, historyEntryId: 'h3'}], ['Reverted 1 file(s).']]);
  } finally {
    unsubscribe();
  }
  await page('memoryHistory', {query: new URLSearchParams({entry: 'h2'})});
  assert.deepEqual([texts('.settings-history__note'), texts('.settings-history__none')], [['The model did not answer in time.'], ['No memory files changed.']]);
});

// ---- Agent, Permissions, Computer Use

test('Agent, Permissions & Computer Use: focused sections in order; Replies and Cookie banners are dropdowns; Notifications navigates; turning the sandbox off asks', async () => {
  const navigated: Array<[string, Record<string, string> | undefined]> = [];
  const env = await page('agent', {navigate: (section, query) => void navigated.push([section, query])});
  assert.deepEqual(texts('.settings-section__heading'), ['Your agent', 'Chat']);
  assert.equal(row('Memory'), undefined, 'redundant Memory link row removed from Your agent');
  assert.equal(row('Routines'), undefined, 'redundant Routines link row removed from Your agent');
  assert.equal(row('Replies')!.control!.tagName, 'SELECT');
  assert.equal(row('Cookie banners')!.control!.tagName, 'SELECT');
  assert.equal(row('Cookie banners')!.description, 'What Aux picks on cookie banners while it browses.');
  assert.deepEqual([chosen('Replies'), chosen('Cookie banners')], ['Balanced', 'Reject']);
  await act(async () => choose(row('Replies')!.control!, 'Concise'));
  await settled();
  assert.deepEqual(env.calls.findLast(([name]) => name === 'settings.agentUpdate'), ['settings.agentUpdate', {accountId: 4, replyStyle: 'concise'}]);
  await act(async () => choose(row('Cookie banners')!.control!, 'Accept'));
  await settled();
  assert.deepEqual(env.calls.findLast(([name]) => name === 'settings.agentUpdate'), ['settings.agentUpdate', {accountId: 4, cookieBanners: 'accept'}]);
  await act(async () => row('Notifications')!.control!.click());
  assert.deepEqual(navigated, [['notifications', undefined]]);

  const permEnv = await page('permissions');
  assert.deepEqual(texts('.settings-section__heading'), ['Access', 'Sandbox', 'File permissions', 'Tool permissions', 'Don’t ask again', 'Commands in Projects', 'Allowed in a chat']);
  assert.deepEqual([row('Access')!.control!.options[row('Access')!.control!.selectedIndex]!.textContent, texts('.settings-rules__rule code'), texts('.settings-rules__none')], ['Auto', ['read', 'download https://example.com/*'], ['No deny rules']]);
  await act(async () => row('Enable sandbox')!.control!.click());
  assert.equal(texts('dialog[open] h2')[0], 'Disable sandbox?');
  await act(async () => all<HTMLButtonElement>('dialog[open] [data-confirm]')[0]!.click());
  await settled();
  assert.deepEqual(permEnv.calls.findLast(([name, input]) => name === 'settings.patch' && (input as {key: string}).key === 'permission'), ['settings.patch', {accountId: 4, key: 'permission', patch: {sandbox: {enabled: false}}}]);

  await page('computerUse');
  assert.deepEqual(texts('.settings-section__heading'), ['Browser', 'Mac apps']);
});

test('Notifications: task switches patch their own fields, completion sound toggles, site notifications opens browser page, and macOS status refreshes on focus', async () => {
  const env = standInEnv();
  let permission = 'notDetermined';
  env.prefs!.getSystemNotificationStatus = () => permission;
  env.prefs!.requestSystemNotifications = () => (permission = 'denied');
  await env.settings.load();
  await mount(createElement(views.notifications!, {env}));
  assert.deepEqual(texts('.settings-section__heading'), ['Task notifications', 'Sound', 'Websites']);
  assert.equal(row('Notifications are off for Aux in macOS')!.control!.textContent, 'Allow');
  await act(async () => row('Notifications are off for Aux in macOS')!.control!.click());
  await settled();
  assert.equal(row('Notifications are off for Aux in macOS')!.control!.textContent, 'Open System Settings');
  permission = 'granted';
  await act(async () => void browser.dispatchEvent(new browser.Event('focus')));
  await settled();
  assert.equal(row('Notifications are off for Aux in macOS'), undefined);

  assert.equal(row('Routine completions')!.control!.checked, false);
  await act(async () => row('Routine completions')!.control!.click());
  await settled();
  assert.deepEqual(env.calls.findLast(([name]) => name === 'settings.patch'), ['settings.patch', {accountId: 4, key: 'agentTaskNotifications', patch: {routineCompletions: true}}]);

  await act(async () => row('Completion sound')!.control!.click());
  await settled();
  assert.deepEqual(env.calls.findLast(([name]) => name === 'settings.patch'), ['settings.patch', {accountId: 4, key: 'completionSound', patch: {enabled: false}}]);

  await act(async () => row('Site notifications')!.element.click());
  assert.deepEqual(env.calls.findLast(([name]) => name === 'open'), ['open', 'aux://settings/content/notifications']);
});

test('Agent & Permissions: Actions, Remember last choice and Screen reader announcements follow a change made in another page or by the agent', async () => {
  const {browserSettingsChanged} = (await vite.ssrLoadModule('/src/settings/env.ts')) as typeof import('./env.ts');
  const agentEnv = await page('agent');
  assert.equal(chosen('Screen reader announcements'), 'Status only');
  await savedElsewhere(agentEnv, 'aux.chat-screen-reader.v1', 'steps');
  assert.equal(chosen('Screen reader announcements'), 'Status, messages and steps');

  const permEnv = await page('permissions');
  const values = () => [chosen('Actions'), row('Remember last choice')!.control!.checked];
  assert.deepEqual(values(), ['Ask before acting', false]);
  await savedElsewhere(permEnv, 'aux.remember-permission-mode.v1', 'true');
  // Actions is the profile's: the agent changes it there, and the page reads it again when the daemon says so.
  await permEnv.profile!.set('aux.last-final-confirm.v2', 'false');
  await act(async () => browserSettingsChanged());
  await settled();
  assert.deepEqual(values(), ['Act without asking', true]);
});

test('Permissions & Computer Use: a tool rule is added by Enter and a blank one is refused; an allowed app is removed by the daemon, by its bundle id', async () => {
  const permEnv = await page('permissions');
  const field = all<HTMLInputElement>('input[aria-label="New deny rule"]')[0]!;
  const sets = () => permEnv.calls.filter(([name]) => name === 'settings.patch').length;
  const before = sets();
  await act(async () => void press(field, 'Enter'));
  assert.equal(sets(), before, 'a blank rule adds nothing');
  await act(async () => type(field, ' mcp__* '));
  await act(async () => void press(field, 'Enter'));
  await settled();
  assert.deepEqual((permEnv.calls.findLast(([name]) => name === 'settings.patch')![1] as {patch: {rules: {deny: unknown[]}}}).patch.rules.deny, [{type: 'tool', tool: 'mcp__*'}]);

  const cuEnv = await page('computerUse', {experimental: {computerUseApps: true, computerUseAllowedApps: [{bundleId: 'com.apple.Notes', app: 'Notes', chat: 'first'}, {bundleId: 'com.apple.Notes', app: 'Notes', chat: 'second'}, {bundleId: 'com.apple.mail', app: 'Mail', chat: 'first'}]}});
  assert.deepEqual(texts('.settings-roots small'), ['Allowed in 2 chats. Agents in other chats still ask first.', 'Allowed in 1 chat. Agents in other chats still ask first.']);
  assert.equal(row('Animate clicks')!.control!.checked, true, 'unset follows the daemon default');
  await click('Remove Notes');
  assert.deepEqual(cuEnv.calls.at(-1), ['settings.removeMacApp', {accountId: 4, bundleId: 'com.apple.Notes'}]);
  assert.deepEqual(texts('.settings-roots small'), ['Allowed in 1 chat. Agents in other chats still ask first.'], 'the reply replaces the list');
});

// ---- Account

test('Account: the three forms follow the account; the name saves on blur only when changed', async () => {
  await page('account', {account: 'local'});
  assert.deepEqual(texts('.settings-row__title'), ['You’re using Aux in local mode', 'Sign in']);
  await page('account', {account: 'paused'});
  assert.deepEqual(texts('.settings-section__heading'), ['Sync', 'Profile']);
  const env = await page('account');
  assert.deepEqual(texts('.settings-section__heading'), ['Profile', 'Devices', 'Sync', 'What syncs', 'Danger zone']);
  const name = all<HTMLInputElement>('input[aria-label="Your name"]')[0]!;
  const blur = () => act(async () => void name.dispatchEvent(new browser.FocusEvent('focusout', {bubbles: true}) as unknown as Event));
  await blur();
  assert.equal(env.calls.some(([path]) => path === 'accounts.auth.updateProfile'), false);
  await act(async () => type(name, '  Sam Q. Person '));
  await blur();
  await settled();
  assert.deepEqual([env.calls.find(([path]) => path === 'accounts.auth.updateProfile'), env.toaster.toasts.get().at(-1)?.title], [['accounts.auth.updateProfile', {accountId: 4, name: 'Sam Q. Person'}], 'Profile updated']);
});

test('Account, signed in: Sign out is a Profile row; it asks first, then the page shows local mode', async () => {
  const env = await page('account');
  assert.equal(row('Sign out')!.description, 'Keep your data on this Mac in local mode');
  await act(async () => (row('Sign out')!.element as HTMLElement).click());
  await settled();
  assert.equal(texts('dialog[open] h2').includes('Sign out on this device?'), true);
  await act(async () => all<HTMLButtonElement>('dialog[open] button').find(each => each.textContent?.trim() === 'Sign out')!.click());
  await settled();
  assert.deepEqual([env.calls.some(([path]) => path === 'accounts.auth.signOut'), texts('.settings-row__title')], [true, ['You’re using Aux in local mode', 'Sign in']]);
});

test('Account: the page follows the account; signed out or deleted elsewhere, it shows local mode and offers nothing that no longer applies', async () => {
  const env = await page('account');
  assert.equal(texts('.settings-section__heading').includes('Danger zone'), true);
  // A change that keeps the user signed in (a new name) keeps the profile the page read: the member number stays.
  await act(async () => env.emit('account:updated', {accountId: 4}));
  await settled();
  assert.equal(texts('.settings-row__title').includes('Member number'), true);
  // Another window deletes the account; the daemon says this account changed.
  await env.daemon.mutate('accounts.auth.deleteAccount', {accountId: 4});
  await act(async () => env.emit('account:updated', {accountId: 7}));
  await settled();
  assert.equal(texts('.settings-section__heading').includes('Danger zone'), true, 'another account changing leaves this page as it is');
  await act(async () => env.emit('account:updated', {accountId: 4}));
  await settled();
  assert.deepEqual([texts('.settings-row__title'), texts('.settings-section__heading')], [['You’re using Aux in local mode', 'Sign in'], []]);
});

test('Account: deleting the account here shows local mode on this page at once', async () => {
  const env = await page('account');
  await act(async () => named('Delete').click());
  await settled();
  await act(async () => all<HTMLButtonElement>('dialog[open] button').find(each => each.textContent?.trim() === 'Delete account')!.click());
  await settled();
  assert.deepEqual(
    [env.toaster.toasts.get().at(-1)?.title, texts('.settings-row__title'), env.calls.some(([path]) => path === 'replaceWith')],
    ['Account deleted', ['You’re using Aux in local mode', 'Sign in'], false],
  );
});

test('Account: Next on a new recovery key says what is left and moves there, then goes on once the key is kept and the box ticked', async () => {
  await page('account');
  await click('Enable');
  const nextButton = () => all<HTMLButtonElement>('dialog[open] button').find(each => each.textContent?.trim() === 'Next')!;
  assert.equal(nextButton().disabled, false);
  await act(async () => nextButton().click());
  await settled();
  assert.deepEqual([texts('dialog[open] [role="alert"]'), browser.document.activeElement?.textContent?.trim()], [['Save the file or copy the key first, so you have it somewhere safe.'], 'Save file']);
  await act(async () => all<HTMLButtonElement>('dialog[open] button').find(each => each.textContent?.trim() === 'Copy')!.click());
  await settled();
  await act(async () => nextButton().click());
  await settled();
  const tick = all<HTMLInputElement>('dialog[open] input[type="checkbox"]')[0]!;
  assert.deepEqual([texts('dialog[open] [role="alert"]'), Object.is(browser.document.activeElement, tick)], [['Tick the box to confirm you’ve saved your recovery key.'], true]);
  await act(async () => tick.click());
  await settled();
  assert.deepEqual(texts('dialog[open] [role="alert"]'), []);
  await act(async () => nextButton().click());
  await settled();
  assert.equal(texts('dialog[open] h2').includes('Confirm your recovery key'), true);
});

test('Account: approving a sign-in needs the eight characters, refuses a code that does not match, and approves the one that does', async () => {
  const env = await page('account', {signInRequests: 1});
  await click('Confirm');
  const code = all<HTMLInputElement>('input[aria-label="Eight-character sign-in code"]')[0]!;
  await act(async () => type(code, 'wxyz-99'));
  assert.deepEqual([code.value, named('Approve sign-in').disabled], ['WXYZ99', true]);
  // A complete code is looked up at once; one that does not match says so, and Approve stays off.
  await act(async () => type(code, 'WXYZ9999'));
  await settled();
  assert.deepEqual([texts('dialog[open] [role="alert"]'), named('Approve sign-in').disabled, env.calls.some(([path]) => path === 'accounts.deviceCodeDecide')], [['This code does not match the selected request and account.'], true, false]);
  await act(async () => type(code, 'abcd1234'));
  await settled();
  await click('Approve sign-in');
  assert.deepEqual([env.calls.find(([path]) => path === 'accounts.deviceCodeDecide'), env.toaster.toasts.get().at(-1)?.title], [['accounts.deviceCodeDecide', {accountId: 4, userCode: 'ABCD1234', id: 'r1', expectedAccountId: 'u1', decision: 'approve'}], 'Sign-in approved. Continue on the device you’re signing in.']);
});

test('Account: a request that pairs says before its code that approving lets it control this Mac, shows the name from inside it, and approves what it found', async () => {
  const env = await page('account', {cliPairing: true});
  assert.match(row('Grok Bot')!.description!, /^Asks to control this Mac\. Requested Nov 1[23], 2026 /);
  await click('Confirm');
  assert.equal(texts('dialog[open] h2')[0], 'Sign in and control this Mac');
  assert.match(all('dialog[open]')[0]!.textContent!, /Enter the code Grok Bot shows\. Approving signs it in to your Aux account and lets it control this Mac through Remote Control/);
  const device = () => texts('dialog[open] .settings-facts dd')[1];
  assert.equal(device(), 'Grok Bot', 'the name the service lists, until the code opens the request');
  await act(async () => type(all<HTMLInputElement>('input[aria-label="Ten-character pairing code"]')[0]!, 'oabcd-12345'));
  await settled();
  assert.equal(all('dialog[open] .settings-user-code > span > span').length, 10);
  assert.equal(device(), 'Grok Bot (sandbox 7f3a)', 'the name from inside the request the code opened');
  await click('Approve and pair');
  assert.deepEqual([env.calls.find(([path]) => path === 'accounts.deviceCodeDecide'), env.calls.some(([path]) => path === 'remoteControl.enable'), env.toaster.toasts.get().at(-1)?.title],
    [['accounts.deviceCodeDecide', {accountId: 4, userCode: '0ABCD12345', id: 'cli', expectedAccountId: 'u1', decision: 'approve'}], false, 'Grok Bot (sandbox 7f3a) is signed in and pairs with this Mac now.']);
});

test('Account: with Remote Control off, approving a request that pairs turns it on first, in the same step', async () => {
  const env = await page('account', {cliPairing: true, remote: {status: 'disabled', deviceName: 'Alexs-Mac', direct: {available: true, enrolled: false, listening: false}}});
  await click('Confirm');
  await settled();
  assert.match(all('dialog[open]')[0]!.textContent!, /Remote Control is off on this Mac\. Approving turns it on/);
  await act(async () => type(all<HTMLInputElement>('input[aria-label="Ten-character pairing code"]')[0]!, '0abcd12345'));
  await settled();
  await click('Turn on Remote Control and pair');
  await settled();
  const paths = env.calls.map(([path]) => path);
  assert.ok(paths.indexOf('remoteControl.enable') >= 0 && paths.indexOf('remoteControl.enable') < paths.indexOf('accounts.deviceCodeDecide'), paths.join(', '));
  assert.equal(paths.includes('remoteControl.disable'), false);
  assert.equal(env.toaster.toasts.get().at(-1)?.title, 'Grok Bot (sandbox 7f3a) is signed in and pairs with this Mac now.');
});

test('Account: when the approval it turned Remote Control on for fails, Remote Control goes off again, and the dialog says so', async () => {
  const env = await page('account', {cliPairing: true, remote: {status: 'disabled', deviceName: 'Alexs-Mac', direct: {available: true, enrolled: false, listening: false}},
    refusing: {'accounts.deviceCodeDecide': 'Device code is invalid or expired.'}});
  await click('Confirm');
  await act(async () => type(all<HTMLInputElement>('input[aria-label="Ten-character pairing code"]')[0]!, '0abcd12345'));
  await settled();
  await click('Turn on Remote Control and pair');
  await settled();
  const paths = env.calls.map(([path]) => path);
  assert.ok(paths.lastIndexOf('remoteControl.disable') > paths.indexOf('remoteControl.enable'), paths.join(', '));
  assert.deepEqual(texts('dialog[open] [role="alert"]'), ['Device code is invalid or expired. Remote Control is off again, as it was before.']);
});

test('Account: a request that pairs looks up only a pairing code: eight characters without the zero are not looked up, and ten that don’t start with it say so', async () => {
  const env = await page('account', {cliPairing: true});
  await click('Confirm');
  const field = () => all<HTMLInputElement>('input[aria-label="Ten-character pairing code"]')[0]!;
  await act(async () => type(field(), 'W3XYZ9AB'));
  await settled();
  assert.equal(env.calls.some(([path]) => path === 'accounts.deviceCodeLookup'), false);
  await act(async () => type(field(), 'W3XYZ9ABCD'));
  await settled();
  assert.deepEqual([env.calls.some(([path]) => path === 'accounts.deviceCodeLookup'), texts('dialog[open] [role="alert"]')], [false, ['Enter the ten-character code it shows, starting with 0.']]);
});

test('Account: Remote Control is turned back off only when this approval turned it on and surely didn’t happen', async () => {
  // The service took the approval, but its answer was lost: the device needs Remote Control, so it stays on.
  const lost = await page('account', {cliPairing: true, remote: {status: 'disabled', deviceName: 'Alexs-Mac', direct: {available: true, enrolled: false, listening: false}}, decisionLost: true});
  await click('Confirm');
  await act(async () => type(all<HTMLInputElement>('input[aria-label="Ten-character pairing code"]')[0]!, '0abcd12345'));
  await settled();
  await click('Turn on Remote Control and pair');
  await settled();
  assert.deepEqual([lost.calls.some(([path]) => path === 'remoteControl.disable'), texts('dialog[open] [role="alert"]')], [false, ['The service didn’t answer.']]);
});

test('Account: Remote Control turned on elsewhere after the dialog opened is read at Approve, and left alone when the approval fails', async () => {
  const env = await page('account', {cliPairing: true, remote: {status: 'disabled', deviceName: 'Alexs-Mac', direct: {available: true, enrolled: false, listening: false}}, refusing: {'accounts.deviceCodeDecide': 'Device code is invalid or expired.'}});
  await click('Confirm');
  await act(async () => type(all<HTMLInputElement>('input[aria-label="Ten-character pairing code"]')[0]!, '0abcd12345'));
  await settled();
  await env.daemon.mutate('remoteControl.enable', {accountId: 4});
  const before = env.calls.filter(([path]) => path === 'remoteControl.enable').length;
  await click('Turn on Remote Control and pair');
  await settled();
  assert.deepEqual([env.calls.filter(([path]) => path === 'remoteControl.enable').length, env.calls.some(([path]) => path === 'remoteControl.disable'), texts('dialog[open] [role="alert"]')],
    [before, false, ['Device code is invalid or expired.']]);
});

test('Account: a pairing code typed for a request listed as a plain sign-in is never approved: the list and the lookup must agree', async () => {
  const env = await page('account', {signInRequests: 1});
  await click('Confirm');
  const code = all<HTMLInputElement>('input[aria-label="Eight-character sign-in code"]')[0]!;
  // Eight characters of a pairing code are not a code yet: nothing is looked up until its tenth.
  await act(async () => type(code, '0ABCD123'));
  await settled();
  assert.equal(env.calls.some(([path]) => path === 'accounts.deviceCodeLookup'), false);
  await act(async () => type(all<HTMLInputElement>('input[aria-label="Ten-character pairing code"]')[0]!, '0ABCD12345'));
  await settled();
  assert.deepEqual([texts('dialog[open] [role="alert"]'), named('Approve sign-in').disabled, env.calls.some(([path]) => path === 'accounts.deviceCodeDecide')],
    [['This request isn’t what the list showed. Close this dialog, look at the list again, and confirm the request there.'], true, false]);
});

test('Account: the Sync switch writes only sync and the preferences’ version; turning API keys off asks once', async () => {
  const env = await page('account', {experimental: {syncApiKeys: true}, oversizedAgentFiles: ['skills/user/reference.txt'], agentFileLimit: 1024 ** 3 - 8192});
  assert.match(row('Files kept on this Mac')!.description ?? '', /1024 MiB.*skills\/user\/reference\.txt/);
  assert.deepEqual([row('Sync status')!.description, row('Last synced') !== undefined, texts('.settings-device .settings-row__description')], ['Up to date', true, [texts('.settings-device .settings-row__description')[0], 'Aux CLI • ' + texts('.settings-device .settings-row__description')[1]!.split(' • ')[1]]]);
  await act(async () => row('Sync')!.control!.click());
  await settled();
  assert.deepEqual(env.calls.findLast(([path]) => path === 'settings.patch')![1], {accountId: 4, key: 'experimental', patch: {sync: false, syncPreferencesVersion: 1}});
  assert.equal(row('Files kept on this Mac'), undefined);
  await act(async () => row('API keys')!.control!.click());
  await settled();
  assert.equal(texts('dialog[open] h2')[0], 'Remove synced API keys?');
  await click('Keep');
  assert.equal(env.calls.some(([path]) => path === 'sync.removeSyncedApiKeys'), false);
});

// ---- Models

test('a dialog’s reason a button is off lives in one live region that is there before it has anything to say, so each reason is announced', async () => {
  const {Dialog} = (await vite.ssrLoadModule('/src/settings/kit/Kit.tsx')) as typeof import('./kit/Kit.tsx');
  const {createRoot} = await import('react-dom/client');
  const container = browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement;
  const root = createRoot(container);
  const draw = (why: string | undefined, error?: string) => act(async () => root.render(createElement(Dialog, {title: 'Name', isOpen: true, onClose() {}, why, error, footer: null})));
  await draw(undefined);
  const region = container.querySelector('.kit-why')!;
  assert.deepEqual([region.getAttribute('role'), region.textContent], ['status', '']);
  await draw('Add a name to continue.');
  assert.deepEqual([container.querySelector('.kit-why') === region, region.textContent], [true, 'Add a name to continue.']);
  // A failure is said instead, and the region stays, empty, for the reason that comes back after it.
  await draw('Add a name to continue.', 'The name is taken.');
  assert.deepEqual([container.querySelector('.kit-why') === region, region.textContent], [true, '']);
  await draw('Add a name to continue.');
  assert.deepEqual([container.querySelector('.kit-why') === region, region.textContent], [true, 'Add a name to continue.']);
  await act(async () => root.unmount());
  container.remove();
});

test('the kit select gives the chosen option a new element whenever what it shows changes, so the trigger never keeps a gone label (candidate 704)', async () => {
  const {Select} = (await vite.ssrLoadModule('/src/settings/kit/Kit.tsx')) as typeof import('./kit/Kit.tsx');
  type Shown = {value: string | undefined; options: {value: string; label: string}[]; placeholder?: string};
  // One root drawn again, as the page draws its row again when the list or the setting changes.
  const {createRoot} = await import('react-dom/client');
  const container = browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement;
  const root = createRoot(container);
  const draw = (shown: Shown) => act(async () => root.render(createElement(Select<string>, {label: 'Default model', onChange() {}, ...shown})));
  // The browser copies the chosen option into <selectedcontent> only when another option element is selected.
  const selected = () => {
    const select = container.querySelector('select')!;
    return select.options[select.selectedIndex]!;
  };
  const agents = [{value: 'local/stubagent', label: 'stubagent'}, {value: 'local/stubtwo', label: 'stubtwo'}];
  await draw({value: 'local/stubagent', options: agents});
  const before = selected();
  // The default is removed and the next agent takes its place at the top of the list.
  await draw({value: 'local/stubtwo', options: agents.slice(1)});
  assert.deepEqual([selected().textContent, selected() !== before, container.querySelector('select')!.value], ['stubtwo', true, 'string:local/stubtwo']);
  // The same value under a new name, and a placeholder whose words change, are new elements too.
  const renamed = selected();
  await draw({value: 'local/stubtwo', options: [{value: 'local/stubtwo', label: 'stub two'}]});
  assert.deepEqual([selected().textContent, selected() !== renamed], ['stub two', true]);
  await draw({value: undefined, options: [], placeholder: 'Loading tabs…'});
  const loading = selected();
  await draw({value: undefined, options: [], placeholder: 'Choose a tab'});
  assert.deepEqual([selected().textContent, selected() !== loading], ['Choose a tab', true]);
  act(() => root.unmount());
  container.remove();
});

test('Models: providers with their descriptions; a retired default shows as its replacement without a write; Disconnect asks; a limit commits on Enter', async () => {
  const env = await page('models');
  assert.deepEqual(texts('.settings-provider .settings-row__title').map((title, at) => [title, texts('.settings-provider')[at]!.includes('Reauthentication required')]), [['Claude', false], ['My server', true], ['OpenAI', false], ['OpenRouter', false]]);
  const model = row('Default model')!.control!;
  assert.deepEqual([model.options[model.selectedIndex]!.textContent, env.calls.some(([path]) => path === 'settings.set' || path === 'settings.patch'), row('Model unavailable — connect its provider to use this limit'), row('gone/old-model')?.description], ['Sonnet 5 · Claude', false, undefined, 'Model unavailable — connect its provider to use this limit']);
  const imagePicker = () => row('Image generation model')!;
  assert.equal(imagePicker().description, 'Model used to generate and edit images');
  assert.equal(imagePicker().control!.disabled, false);
  const percent = all<HTMLInputElement>('input[aria-label="Default auto-compaction limit"]')[0]!;
  await act(async () => type(percent, 'lots'));
  await act(async () => void press(percent, 'Enter'));
  assert.deepEqual([percent.getAttribute('aria-invalid'), env.calls.some(([path]) => path === 'settings.patch')], ['true', false]);
  await act(async () => type(percent, '70%'));
  await act(async () => void press(percent, 'Enter'));
  await settled();
  assert.deepEqual(env.calls.findLast(([path]) => path === 'settings.patch')![1], {accountId: 4, key: 'compaction', patch: {thresholdPercent: 70}});
  // No choice saved: the automatic one; a choice is saved as its provider and model.
  const imageOptions = () => Array.from(imagePicker().control!.options, option => option.textContent);
  assert.deepEqual([imageOptions(), imagePicker().control!.selectedIndex], [['Selected automatically', 'GPT Image 2 · OpenAI'], 0]);
  await act(async () => choose(imagePicker().control!, 'GPT Image 2 · OpenAI'));
  await settled();
  assert.deepEqual(env.calls.findLast(([path]) => path === 'settings.set')![1], {accountId: 4, key: 'imageGenerationModel', value: {provider: 'openai', modelId: 'gpt-image-2'}});
  assert.deepEqual(imageOptions(), ['GPT Image 2 · OpenAI'], 'the choice shows, and the automatic line is gone');
  openMenus();
  await act(async () => all<HTMLButtonElement>('.settings-provider')[2]!.querySelectorAll<HTMLButtonElement>('.kit-menu__item')[1]!.click());
  assert.deepEqual([texts('dialog[open] h2'), env.calls.some(([path]) => path === 'models.removeCredential')], [['Are you sure you want to disconnect OpenAI?'], false]);
  await act(async () => all<HTMLButtonElement>('dialog[open] [data-confirm]')[0]!.click());
  await settled();
  assert.deepEqual([env.calls.find(([path]) => path === 'models.removeCredential'), texts('.settings-provider .settings-row__title')], [['models.removeCredential', {accountId: 4, providerId: 'openai'}], ['Claude', 'My server', 'OpenRouter']]);
  const {control: image, description} = imagePicker();
  // With no image-capable provider left the row says which to connect, and the saved choice shows as nothing chosen.
  assert.deepEqual([description, image!.disabled, image!.options[0]?.textContent, image!.selectedIndex], ['Connect OpenAI, Google, xAI, Vercel AI Gateway or OpenRouter to generate and edit images', true, 'Unavailable', 0]);
});

test('Models: Default model and Git writing model expose dynamic effort dropdowns and persist fitted thinkingLevel', async () => {
  const env = await page('models');
  const effortSelect = (label: string) => all<HTMLSelectElement>(`select[aria-label="${label}"]`)[0];
  const labelsOf = (select: HTMLSelectElement) => Array.from(select.options, option => option.textContent);
  const selectedLabel = (select: HTMLSelectElement) => select.options[select.selectedIndex]?.textContent;
  // Default model starts on Sonnet 5 (Claude): effort options match Sonnet 5's levels.
  assert.deepEqual(labelsOf(effortSelect('Default effort')!), ['Off', 'Low', 'Medium', 'High']);
  assert.equal(selectedLabel(effortSelect('Default effort')!), 'High');
  await act(async () => choose(effortSelect('Default effort')!, 'Medium'));
  await settled();
  assert.deepEqual(env.calls.findLast(([path]) => path === 'settings.set')![1], {accountId: 4, key: 'defaultModel', value: {provider: 'claude-code', modelId: 'claude-sonnet-5', thinkingLevel: 'medium', fastMode: false}});

  // Switching Default model to Opus 5.5 adds Extra high; switching to non-reasoning GPT-6 Luna hides Default effort and fits to off.
  await act(async () => choose(row('Default model')!.control!, 'Opus 5.5 · Claude'));
  await settled();
  assert.deepEqual(labelsOf(effortSelect('Default effort')!), ['Off', 'Low', 'Medium', 'High', 'Extra high']);
  await act(async () => choose(effortSelect('Default effort')!, 'Extra high'));
  await settled();
  await act(async () => choose(row('Default model')!.control!, 'GPT-6 Luna · OpenAI'));
  await settled();
  assert.equal(effortSelect('Default effort'), undefined);
  assert.deepEqual(env.calls.findLast(([path]) => path === 'settings.set')![1], {accountId: 4, key: 'defaultModel', value: {provider: 'openai', modelId: 'gpt-6-luna', thinkingLevel: 'off', fastMode: false}});

  // Git writing model: unset hides effort; picking a reasoning model shows Git writing effort defaulting to lowest non-off level and saves chosen effort.
  assert.equal(effortSelect('Git writing effort'), undefined);
  await act(async () => choose(row('Git writing model')!.control!, 'GPT-6.1 Sol · OpenAI'));
  await settled();
  assert.deepEqual(env.calls.findLast(([path]) => path === 'settings.set')![1], {accountId: 4, key: 'codeWritingModel', value: {provider: 'openai', modelId: 'gpt-6.1-sol'}});
  assert.equal(selectedLabel(effortSelect('Git writing effort')!), 'Minimal');
  assert.deepEqual(labelsOf(effortSelect('Git writing effort')!), ['Minimal', 'Low', 'Medium', 'High']);
  await act(async () => choose(effortSelect('Git writing effort')!, 'High'));
  await settled();
  assert.deepEqual(env.calls.findLast(([path]) => path === 'settings.set')![1], {accountId: 4, key: 'codeWritingModel', value: {provider: 'openai', modelId: 'gpt-6.1-sol', thinkingLevel: 'high'}});
  await act(async () => choose(row('Git writing model')!.control!, 'GPT-6 Luna · OpenAI'));
  await settled();
  assert.equal(effortSelect('Git writing effort'), undefined);
  assert.deepEqual(env.calls.findLast(([path]) => path === 'settings.set')![1], {accountId: 4, key: 'codeWritingModel', value: {provider: 'openai', modelId: 'gpt-6-luna'}});
});

test('Models: Refresh all checks every refreshable provider at once, each row and the heading busy meanwhile, then reads again and says so once', async () => {
  const answered = Promise.withResolvers<void>();
  const env = await page('models', {writeGate: answered.promise});
  const refreshAll = named('Refresh all');
  const rowButtons = () => all<HTMLButtonElement>('.settings-provider button[aria-busy]');
  assert.deepEqual([refreshAll.closest('.settings-section')?.getAttribute('data-settings-section'), rowButtons().length], ['Providers', 3]);
  await act(async () => refreshAll.click());
  assert.deepEqual([refreshAll.disabled, rowButtons().map(button => button.getAttribute('aria-busy')), texts('.settings-provider [role="status"]').filter(line => line === 'Checking models…').length],
    [true, ['true', 'true', 'true'], 3]);
  assert.deepEqual(env.calls.filter(([path]) => path === 'models.refreshProvider').map(([, input]) => (input as {providerId: string}).providerId).sort(), ['claude-code', 'openai', 'openrouter']);
  answered.resolve();
  await settled();
  assert.deepEqual([refreshAll.disabled, rowButtons().map(button => button.getAttribute('aria-busy')), env.toaster.toasts.get().map(toast => toast.title)],
    [false, ['false', 'false', 'false'], ['Checked models for every provider']]);
});

test('Model usage: a view of its own at its own address; the totals, then a row per model with its tokens and cost; older chats say so, and their unpriced count is turns', async () => {
  const moves: unknown[][] = [];
  await page('models', {navigate: (...move) => void moves.push(move)});
  await click('View usage');
  await page('models', {query: new URLSearchParams({view: 'usage'}), navigate: (...move) => void moves.push(move)});
  await settled();
  const rows = () => all('.settings-usage__table tbody tr');
  const cells = (row: number) => [...rows()[row]!.querySelectorAll('th, td')].map(cell => cell.textContent);
  assert.deepEqual(texts('.settings-usage__summary > div'), ['Tokens51,617,082', 'Est. API cost$0.44', 'API-equivalent$4.22']);
  assert.deepEqual(rows().map(row => row.querySelector('.settings-usage__name')?.textContent), ['Model unknown (older chats)', 'Opus 5.5', 'GPT-6 Luna', 'muse-ember-1.0', 'opencode-go/beam-free']);
  assert.deepEqual([cells(0), cells(3).at(-1)], [['Model unknown (older chats)No Project', '45,987,65589.1%', '8,699,662', '427,100', '36,152,179', '708,714', '—413 turns without a price'], '$0.03Est. API cost2 replies without a price']);
  assert.deepEqual(cells(1).at(-1), '$4.22API-equivalent');
  await click('Models');
  assert.deepEqual(moves, [['model', {view: 'usage'}], ['model']]);
  await act(async () => choose(all<HTMLSelectElement>('select[aria-label="Provider"]')[0]!, 'OpenAI'));
  assert.deepEqual([texts('.settings-usage__summary > div'), rows().length], [['Tokens864,871', 'Est. API cost$0.41'], 1]);
});

test('Model usage lists native sessions and opens Aux chats directly', async () => {
  await page('models', {query: new URLSearchParams({view: 'usage'})});
  await click('Local sessions');
  await settled();
  assert.ok(all('.settings-local-session').length > 1);
  await act(async () => choose(all<HTMLSelectElement>('select[aria-label="Source"]')[0]!, 'Aux'));
  const rows = all<HTMLAnchorElement>('.settings-local-session');
  assert.equal(rows.length, 1);
  assert.match(rows[0]!.href, /tasks\/work/);
  assert.match(rows[0]!.textContent!, /12,500/);
  const search = all<HTMLInputElement>('input[aria-label="Search sessions"]')[0]!;
  await act(async () => type(search, 'an unmatched project'));
  assert.deepEqual(texts('.settings-usage [role="status"]'), ['No matching sessions']);
  await act(async () => type(search, ''));
  assert.equal(all('.settings-local-session').length, 1);
});

test('usage uses per-million token prices, estimates API cost for subscriptions and falls back to recorded costs', async () => {
  const {estimateOf} = (await vite.ssrLoadModule('/src/settings/pages/ModelUsage.tsx')) as typeof import('./pages/ModelUsage.tsx');
  const row = {provider: 'claude-code', modelId: 'claude-opus-5-5', projectId: null, projectName: null, input: 2_000_000, output: 100_000, cacheRead: 10_000_000, cacheWrite: 400_000, totalTokens: 12_500_000,
    reportedUsd: null, estimatedUsd: null, equivalentUsd: null, unknownPrices: 3};
  assert.deepEqual(estimateOf({...row, paidBy: 'subscription', price: {input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25}}), {usd: 10 + 2.5 + 5 + 2.5, kind: 'equivalent', isPartial: false});
  assert.deepEqual(estimateOf({...row, estimatedUsd: 1.5, reportedUsd: 0.5}), {usd: 2, kind: 'api', isPartial: true});
  assert.deepEqual(estimateOf({...row, equivalentUsd: 4, unknownPrices: 0}), {usd: 4, kind: 'equivalent', isPartial: false});
  assert.equal(estimateOf(row), undefined);
});

// ---- Channels

test('Channels: a connected messenger is not offered again; turning one off asks; Access to Everyone writes the whole policy and the Pairing tab leaves', async () => {
  const env = await page('channels');
  assert.deepEqual(texts('.settings-section[data-settings-section="Messengers"] .settings-row__title'), ['Team bot', 'Telegram', 'Discord']);
  await act(async () => all<HTMLInputElement>('input[aria-label="Disable Team bot"]')[0]!.click());
  assert.deepEqual([texts('dialog[open] h2'), env.calls.some(([path]) => path === 'channels.connections.update')], [['Disable Team bot?'], false]);
  await act(async () => all<HTMLButtonElement>('dialog[open] [data-confirm]')[0]!.click());
  await settled();
  assert.deepEqual(env.calls.find(([path]) => path === 'channels.connections.update'), ['channels.connections.update', {accountId: 4, connectionId: 'ch1', enabled: false}]);
  await click('Settings for Team bot');
  assert.deepEqual(texts('.settings-tabs nav button'), ['Options', 'Pairing', 'Credentials']);
  const access = all<HTMLSelectElement>('select[aria-label="Access permission"]')[0]!;
  await act(async () => {
    access.selectedIndex = 1;
    access.dispatchEvent(new browser.Event('change', {bubbles: true}) as unknown as Event);
  });
  await settled();
  assert.deepEqual([env.calls.findLast(([path]) => path === 'channels.policies.update')![1], texts('.settings-tabs nav button')], [{accountId: 4, connectionId: 'ch1', policy: {dm: {access: 'everyone'}, group: {access: 'everyone', requireMention: true}, delivery: {whileRunning: 'follow_up', interruptCommands: ['/stop'], debounceMs: 800}}}, ['Options', 'Credentials']]);
  await act(async () => all<HTMLButtonElement>('dialog[open] button').find(button => button.textContent?.trim() === 'Disconnect')!.click());
  assert.ok(texts('dialog[open] h2').includes('Disconnect Team bot?'));
});

test('Channels: a new connection needs valid tokens, then opens its settings on Pairing with a request waiting', async () => {
  const env = await page('channels');
  await click('Connect Discord');
  await act(async () => all<HTMLButtonElement>('.settings-option')[1]!.click());
  await click('Continue');
  await click('Submit');
  assert.deepEqual([texts('.settings-errors li').length, env.calls.some(([path]) => path === 'channels.connections.create')], [3, false]);
  const fields = all<HTMLInputElement>('dialog[open] .settings-field input');
  await act(async () => (type(fields[0]!, 'x'.repeat(24)), type(fields[1]!, '123456789012345678'), type(fields[2]!, 'ab'.repeat(32))));
  await click('Submit');
  assert.deepEqual([env.calls.find(([path]) => path === 'channels.connections.create')![1], env.toaster.toasts.get().at(-1)?.title], [{accountId: 4, platform: 'discord', projectId: null, botToken: 'x'.repeat(24), applicationId: '123456789012345678', publicKey: 'ab'.repeat(32)}, 'discord bot connected.']);
  await settled();
  assert.deepEqual([texts('.settings-tabs nav button[aria-current]'), texts('.settings-section[data-settings-section="Request"] .settings-row__title')], [['Pairing'], ['Jo Rivera']]);
});

test('Models and Agent: a read that fails says so with a way to ask again, a refused Remove says why, and the agent’s name is kept here only once saved', async () => {
  await page('models', {failing: {'models.providerCliClaudeLogins': 'The daemon is not answering.', 'models.providerCliAgents': 'down'}});
  const logins = all('.settings-section').find(section => section.querySelector('.settings-section__heading')?.textContent === 'Claude Code logins')!;
  const within = (label: string) => [...logins.querySelectorAll<HTMLButtonElement>('button')].find(each => each.textContent?.trim() === label)!;
  assert.deepEqual([logins.querySelector('[role=alert]')?.textContent, within('Check again').disabled, within('Add').disabled], ['The daemon is not answering.', false, false]);
  assert.deepEqual(texts('.settings-empty__title'), ['Could not load agents.']);

  await page('permissions', {failing: {'models.providerCliGrants': 'down'}});
  assert.deepEqual(texts('.settings-empty__title'), ['Could not load allowed actions.']);
  await page('permissions', {failing: {'models.providerCliRevokeGrant': 'The daemon refused.'}});
  const allowed = all('.settings-section').find(section => section.querySelector('.settings-section__heading')?.textContent === 'Allowed in a chat')!;
  await act(async () => [...allowed.querySelectorAll<HTMLButtonElement>('button')].find(each => each.textContent?.trim() === 'Remove')!.click());
  assert.deepEqual(texts('.settings-errors'), ['The daemon refused.']);
  await page('agent');
  assert.deepEqual(all('#aux-agent-name'), [], 'the agent is Aux, with no name to set');
});

test('Models: a custom agent is added with its advanced options and edited in place, a cleared option sent as null', async () => {
  const env = await page('models');
  const button = (label: string, within: ParentNode = browser.document as unknown as ParentNode) => [...within.querySelectorAll<HTMLButtonElement>('button')].find(each => each.textContent?.trim() === label)!;
  await act(async () => row('Add a custom agent…')!.control!.click());
  const form = () => browser.document.querySelector('input[placeholder="my-agent --acp"]')!.closest('.settings-row--column')! as unknown as Element;
  const field = (label: string, within: Element) => [...within.querySelectorAll('label')].find(each => each.querySelector('span')?.textContent === label)!.querySelector<HTMLInputElement>('input, textarea')!;
  for (const [label, value] of [['Command', 'goose acp'], ['Default model', 'gpt-6'], ['Environment variables', 'A=1']] as const) await act(async () => type(field(label, form()), value));
  await act(async () => button('Continue').click());
  await settled();
  await act(async () => button('Add agent').click());
  await settled();
  assert.deepEqual(env.calls.find(([path]) => path === 'models.providerCliAddAgent'), ['models.providerCliAddAgent', {accountId: 4, name: '', command: 'goose acp', model: 'gpt-6', env: {A: '1'}}]);
  assert.equal(row('Agent')!.description, 'goose acp · gpt-6');
  await act(async () => button('Edit', row('Agent')!.element).click());
  const dialog = all('dialog[open]')[0]!;
  await act(async () => type(field('Default model', dialog), ''));
  await act(async () => type(field('Name', dialog), 'Goose'));
  await act(async () => button('Save', dialog).click());
  await settled();
  assert.deepEqual(env.calls.find(([path]) => path === 'models.providerCliUpdateAgent'), ['models.providerCliUpdateAgent', {accountId: 4, id: 'a1', name: 'Goose', command: 'goose acp', model: null, env: {A: '1'}, fullAccessArgs: null, noToolsArgs: null, auth: null, updateCommand: null}]);
  assert.deepEqual([row('Goose')!.description, all('dialog[open]').length], ['goose acp', 0]);
});

test('Models: a key the provider refuses is said in the dialog, beside the key, which keeps its text and gets the focus back; nothing is toasted behind it', async () => {
  const refusal = 'Groq didn’t accept this API key. Check it and try again.';
  const options: StandInOptions = {refusing: {'models.setCredential': refusal}};
  const env = await page('models', options);
  openMenus();
  await act(async () => type(all<HTMLInputElement>('.settings-connect input')[0]!, 'Groq'));
  await act(async () => all<HTMLButtonElement>('.settings-connect__group button')[0]!.click());
  const key = () => all<HTMLInputElement>('dialog[open] input[type="password"]')[0]!;
  await act(async () => type(key(), 'gsk_wrong'));
  // Pressed with the pointer, Submit holds the focus and is disabled while the key is checked.
  await act(async () => named('Submit').focus());
  await click('Submit');
  assert.deepEqual([texts('dialog[open] .kit-dialog__error'), all('dialog[open] .kit-dialog__error')[0]?.getAttribute('role'), key().value, (browser.document.activeElement as unknown) === key(), env.toaster.toasts.get().length, texts('dialog[open] h2')],
    [[refusal], 'alert', 'gsk_wrong', true, 0, ['Connect with Groq']]);
  // The next try clears it; a key that is taken closes the dialog.
  delete options.refusing;
  await click('Submit');
  assert.deepEqual([all('dialog[open]').length, env.toaster.toasts.get().filter(toast => toast.kind === 'error').length], [0, 0]);
});

test('Models: Connect opens a provider’s own dialog; a blank key is refused and a typed one is saved; a gateway keeps its last model', async () => {
  const env = await page('models');
  openMenus();
  const search = all<HTMLInputElement>('.settings-connect input')[0]!;
  const choices = () => all<HTMLButtonElement>('.settings-connect__group button');
  await act(async () => type(search, 'no provider by this name'));
  assert.deepEqual([choices().length, texts('.settings-connect [role="status"]')], [0, ['No matching providers']]);
  await act(async () => type(search, 'Groq'));
  assert.deepEqual(choices().map(item => item.textContent), ['Groq']);
  await act(async () => press(search, 'ArrowDown'));
  assert.equal(browser.document.activeElement, choices()[0]);
  await act(async () => choices()[0]!.click());
  assert.equal(texts('dialog[open] h2')[0], 'Connect with Groq');
  await click('Submit');
  assert.deepEqual([texts('dialog[open] .kit-dialog__error'), env.calls.some(([path]) => path === 'models.setCredential')], [['Please enter your API key'], false]);
  await act(async () => type(all<HTMLInputElement>('dialog[open] input[type="password"]')[0]!, ' gsk_123 '));
  await click('Submit');
  assert.deepEqual([env.calls.find(([path]) => path === 'models.setCredential'), texts('.settings-provider .settings-row__title').includes('Groq')], [['models.setCredential', {accountId: 4, providerId: 'groq', credential: {type: 'api_key', key: 'gsk_123'}}], true]);
  openMenus();
  await act(async () => [...all<HTMLButtonElement>('.settings-provider .kit-menu__item')].find(item => item.textContent === 'Set models')!.click());
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 300))));
  const models = () => all<HTMLButtonElement>('dialog[open] .settings-gateway-list [role="menuitemcheckbox"]');
  assert.deepEqual([texts('dialog[open] .settings-gateway-list p'), models().map(model => model.getAttribute('aria-checked'))], [['Anthropic', 'Openai', 'Workers AI / Meta'], ['true', 'false', 'false']]);
  await act(async () => models()[0]!.click());
  assert.deepEqual([texts('dialog[open] .kit-dialog__error'), env.toaster.toasts.get().length, env.calls.some(([path]) => path === 'models.setOpenRouterModelIds')], [['Keep at least one model. Disconnect the provider to turn it off.'], 0, false]);
  await act(async () => models()[1]!.click());
  await settled();
  assert.deepEqual(env.calls.find(([path]) => path === 'models.setOpenRouterModelIds')![1], {accountId: 4, modelIds: ['anthropic/claude-sonnet-5', 'openai/gpt-6.1-sol']});
});

test('Models: custom providers do not overwrite each other, support Unicode names, refuse colliding IDs, and keep multi-provider JSON batches working', async () => {
  const env = await page('models');
  const openCustom = async () => {
    openMenus();
    await act(async () => type(all<HTMLInputElement>('.settings-connect input')[0]!, 'Custom provider'));
    await act(async () => all<HTMLButtonElement>('.settings-connect__group button')[0]!.click());
    await drawn('dialog[open] textarea');
  };
  const nameField = () => all<HTMLInputElement>('dialog[open] input.kit-input')[0]!;
  const jsonField = () => all<HTMLTextAreaElement>('dialog[open] textarea')[0]!;
  const providerTitles = () => texts('.settings-provider .settings-row__title');

  // 1st custom provider: uses default my-provider without overwriting existing my-server.
  await openCustom();
  assert.deepEqual([nameField().value, nameField().placeholder, Object.keys(JSON.parse(jsonField().value))], ['', 'my-provider', ['my-provider']]);
  await click('Save');
  await settled();
  assert.equal(providerTitles().includes('my-provider'), true);
  assert.equal(providerTitles().includes('My server'), true);

  // 2nd custom provider: defaults to my-provider-2, typing an ASCII Name auto-slugs its JSON key and sets display name.
  await openCustom();
  assert.deepEqual([nameField().placeholder, Object.keys(JSON.parse(jsonField().value))], ['my-provider-2', ['my-provider-2']]);
  await act(async () => type(nameField(), 'DeepSeek Relay'));
  assert.deepEqual([Object.keys(JSON.parse(jsonField().value)), JSON.parse(jsonField().value)['deepseek-relay'].name], [['deepseek-relay'], 'DeepSeek Relay']);
  await click('Save');
  await settled();
  assert.equal(providerTitles().includes('my-provider'), true);
  assert.equal(providerTitles().includes('DeepSeek Relay'), true);

  // 3rd custom provider: typing a Chinese Name keeps a unique ASCII ID while saving the Chinese display name.
  await openCustom();
  await act(async () => type(nameField(), '深度求索'));
  assert.deepEqual([Object.keys(JSON.parse(jsonField().value)), JSON.parse(jsonField().value)['my-provider-2'].name], [['my-provider-2'], '深度求索']);
  await click('Save');
  await settled();
  assert.equal(providerTitles().includes('深度求索'), true);
  assert.equal(providerTitles().includes('my-provider'), true);

  // Colliding ID is refused in the dialog; pasting a multi-provider JSON batch disables Name/API format and saves both.
  await openCustom();
  const callsBeforeCollision = env.calls.filter(([path]) => path === 'models.setCustomProvidersConfig').length;
  await act(async () => type(jsonField(), '{"my-provider": {"api": "openai-completions", "baseUrl": "https://other.example/v1", "models": [{"id": "m"}]}}'));
  await click('Save');
  assert.deepEqual(
    [texts('dialog[open] .kit-dialog__error'), env.calls.filter(([path]) => path === 'models.setCustomProvidersConfig').length],
    [['A provider with ID “my-provider” already exists. Use another ID or edit the existing one.'], callsBeforeCollision],
  );
  await act(async () => type(jsonField(), '{"batch-a": {"api": "openai-completions", "baseUrl": "https://a.example/v1", "models": [{"id": "a"}]}, "batch-b": {"name": "Batch B", "api": "openai-completions", "baseUrl": "https://b.example/v1", "models": [{"id": "b"}]}}'));
  assert.deepEqual([nameField().disabled, nameField().placeholder], [true, 'Set in JSON']);
  await click('Save');
  await settled();
  assert.equal(providerTitles().includes('batch-a'), true);
  assert.equal(providerTitles().includes('Batch B'), true);
  const saves = env.calls.filter(([path]) => path === 'models.setCustomProvidersConfig').map(([, input]) => input as {allowOverwrite?: boolean; replaceProviderId?: string});
  assert.equal(saves.every(save => save.allowOverwrite === false && save.replaceProviderId === undefined), true);
});

test('Models: editing a custom provider renames its display name or JSON key atomically without calling removeCustomProviderConfig', async () => {
  const env = await page('models');
  const openEditFor = async (title: string) => {
    openMenus();
    const rowEl = [...all<HTMLElement>('.settings-provider')].find(item => item.querySelector('.settings-row__title')?.textContent === title)!;
    const edit = [...rowEl.querySelectorAll<HTMLButtonElement>('.kit-menu__item')].find(item => item.textContent === 'Edit')!;
    await act(async () => edit.click());
    await drawn('dialog[open] textarea:not([disabled])');
  };
  const nameField = () => all<HTMLInputElement>('dialog[open] input.kit-input')[0]!;
  const jsonField = () => all<HTMLTextAreaElement>('dialog[open] textarea')[0]!;

  // Edit display name: keeps JSON key stable and sends a single atomic call with replaceProviderId.
  await openEditFor('My server');
  assert.deepEqual([texts('dialog[open] h2'), nameField().value, Object.keys(JSON.parse(jsonField().value))], [['Update My server'], 'My server', ['my-server']]);
  await act(async () => type(nameField(), 'Company LLM'));
  assert.deepEqual([texts('dialog[open] h2'), Object.keys(JSON.parse(jsonField().value)), JSON.parse(jsonField().value)['my-server'].name], [['Update Company LLM'], ['my-server'], 'Company LLM']);
  await click('Save');
  await settled();
  assert.equal(texts('.settings-provider .settings-row__title').includes('Company LLM'), true);
  assert.equal(texts('.settings-provider .settings-row__title').includes('My server'), false);
  assert.equal(env.calls.some(([path]) => path === 'models.removeCustomProviderConfig'), false);
  const firstEdit = env.calls.filter(([path]) => path === 'models.setCustomProvidersConfig').at(-1)![1] as {allowOverwrite?: boolean; replaceProviderId?: string; providers: Record<string, {name?: string}>};
  assert.deepEqual([firstEdit.allowOverwrite, firstEdit.replaceProviderId, Object.keys(firstEdit.providers), firstEdit.providers['my-server']?.name], [false, 'my-server', ['my-server'], 'Company LLM']);

  // Edit JSON key directly (even through an intermediate invalid JSON edit): clears Name when removed and renames atomically.
  await openEditFor('Company LLM');
  assert.deepEqual([texts('dialog[open] h2'), nameField().value], [['Update Company LLM'], 'Company LLM']);
  await act(async () => type(jsonField(), '{'));
  await act(async () => type(jsonField(), '{"company-llm": {"api": "openai-completions", "baseUrl": "http://localhost:8000/v1", "models": [{"id": "model-a"}]}}'));
  assert.deepEqual([nameField().value, nameField().placeholder], ['', 'company-llm']);
  await click('Save');
  await settled();
  assert.equal(texts('.settings-provider .settings-row__title').includes('company-llm'), true);
  assert.equal(texts('.settings-provider .settings-row__title').includes('Company LLM'), false);
  assert.equal(env.calls.some(([path]) => path === 'models.removeCustomProviderConfig'), false);
  const keyRename = env.calls.filter(([path]) => path === 'models.setCustomProvidersConfig').at(-1)![1] as {allowOverwrite?: boolean; replaceProviderId?: string; providers: Record<string, unknown>};
  assert.deepEqual([keyRename.allowOverwrite, keyRename.replaceProviderId, Object.keys(keyRename.providers)], [false, 'my-server', ['company-llm']]);
});

// ---- General: import

test('General: an import row opens the dialog on the first browser with each of its profiles ticked; a full import asks macOS first, then starts the browser\'s importer for each profile in turn with the kinds without tabs and follows each job to its end', async () => {
  const env = await page('general', {hasImporter: true});
  await act(async () => row('Import from another browser')!.element.click());
  await drawn('dialog[open]');
  const picker = all<HTMLSelectElement>('select[aria-label="Import from"]')[0]!;
  assert.deepEqual([texts('dialog[open] h2')[0], picker.options[picker.selectedIndex]!.textContent, [...(picker.options as unknown as HTMLOptionElement[])].map(option => option.textContent)], ['Import from another browser', 'Google Chrome', ['Google Chrome', 'Safari · needs an export file', 'Bookmarks file (HTML)']]);
  const profiles = () => all<HTMLInputElement>('dialog[open] input[role="switch"]').filter(each => each.getAttribute('aria-label')!.startsWith('Import ')).map(each => [each.getAttribute('aria-label'), each.checked]);
  assert.deepEqual(profiles(), [['Import Personal', true], ['Import Work', true]], 'several profiles come over in one import');
  await click('Import');
  assert.deepEqual([texts('dialog[open] h2').at(-1), env.calls.some(([name]) => name === 'startImport')], ['macOS will ask about Chrome Safe Storage', false]);
  await act(async () => all<HTMLButtonElement>('dialog[open] [data-confirm]').at(-1)!.click());
  await settled();
  // The stand-in refuses what the browser refuses (`categories`, an unknown kind or profile), so this is the importer's own contract.
  const kinds = ['bookmarks', 'history', 'cookies', 'extensions', 'passwords'];
  assert.deepEqual([env.calls.filter(([name]) => name === 'startImport').map(([, options]) => options), env.toaster.toasts.get().at(-1)?.title, texts('.settings-import span')], [[{sourceId: 'chrome', sourceProfileId: 'Default', dataKinds: kinds, destination: 'group'}, {sourceId: 'chrome', sourceProfileId: 'Profile 1', dataKinds: kinds, destination: 'group'}], 'Browser data imported.', ['Import complete.']]);
});

test('General: Import from another browser defaults profile imports to separate Space groups and lets the user switch to merge', async () => {
  const env = await page('general', {hasImporter: true});
  await act(async () => row('Import from another browser')!.element.click());
  await drawn('dialog[open]');
  const radios = () => all<HTMLButtonElement>('dialog[open] [role="radio"]').map(radio => [radio.textContent?.trim(), radio.getAttribute('aria-checked')]);
  assert.deepEqual(radios(), [
    ['Keep each as its own Space groupIts sign-ins and extensions stay separate.', 'true'],
    ['Merge into your SpacesAll imported profiles share the same sign-ins and cookies.', 'false'],
  ]);
  // Turning off one profile switches labels to singular while keeping the group default.
  const workSwitch = all<HTMLInputElement>('dialog[open] input[aria-label="Import Work"]')[0]!;
  await act(async () => workSwitch.click());
  assert.deepEqual(radios(), [
    ['Keep as its own Space groupIts sign-ins and extensions stay separate.', 'true'],
    ['Merge into your SpacesSign-ins join the ones you already have.', 'false'],
  ]);
  // Switching to Merge passes destination: 'merge' to startImport.
  await act(async () => all<HTMLButtonElement>('dialog[open] [role="radio"]')[1]!.click());
  assert.equal(all<HTMLButtonElement>('dialog[open] [role="radio"]')[1]!.getAttribute('aria-checked'), 'true');
  await click('Import');
  await act(async () => all<HTMLButtonElement>('dialog[open] [data-confirm]').at(-1)!.click());
  await settled();
  assert.deepEqual(env.calls.filter(([name]) => name === 'startImport').map(([, options]) => options), [
    {sourceId: 'chrome', sourceProfileId: 'Default', dataKinds: ['bookmarks', 'history', 'cookies', 'extensions', 'passwords'], destination: 'merge'},
  ]);
  // Bookmarks-only import hides the destination radiogroup and stays on merge.
  await click('Done');
  await act(async () => row('Import bookmarks')!.element.click());
  await drawn('dialog[open]');
  assert.equal(all('dialog[open] [role="radiogroup"]').length, 0);
});

test('General: importing bookmarks first keeps the full importer available and it only requests the rest', async () => {
  const env = await page('general', {hasImporter: true});
  await act(async () => row('Import bookmarks')!.element.click());
  await drawn('dialog[open]');
  await click('Import');
  await settled();
  await click('Done');
  await act(async () => row('Import from another browser')!.element.click());
  await drawn('dialog[open]');
  const picker = all<HTMLSelectElement>('select[aria-label="Import from"]')[0]!;
  assert.deepEqual([picker.options[picker.selectedIndex]!.textContent, picker.options[picker.selectedIndex]!.disabled], ['Google Chrome', false]);
  await click('Import');
  await act(async () => all<HTMLButtonElement>('dialog[open] [data-confirm]').at(-1)!.click());
  await settled();
  assert.deepEqual(env.calls.filter(([name]) => name === 'startImport').map(([, options]) => options), [
    {sourceId: 'chrome', sourceProfileId: 'Default', dataKinds: ['bookmarks'], destination: 'merge'},
    {sourceId: 'chrome', sourceProfileId: 'Default', dataKinds: ['history', 'cookies', 'extensions', 'passwords'], destination: 'group'},
    {sourceId: 'chrome', sourceProfileId: 'Profile 1', dataKinds: ['bookmarks', 'history', 'cookies', 'extensions', 'passwords'], destination: 'group'},
  ], 'Personal brings only what it has not; Work brings everything');
});

/** Chooses an export file in the open import dialog, as macOS's picker hands it over. */
const chooseFile = async (name: string, bytes: number[]) => {
  const field = all<HTMLInputElement>('dialog[open] input[type="file"]')[0]!;
  Object.defineProperty(field, 'files', {value: [new browser.File([new Uint8Array(bytes)], name)], configurable: true});
  await act(async () => void field.dispatchEvent(new browser.Event('change', {bubbles: true}) as unknown as Event));
  await settled();
};
const HTML = [...new TextEncoder().encode('<!DOCTYPE NETSCAPE-Bookmark-file-1>')];
const ZIP = [80, 75, 3, 4];
const sent = (env: {calls: unknown[][]}) => env.calls.filter(([name]) => name === 'startImport').map(([, options]) => {
  const {bookmarksFile, safariArchive, ...rest} = options as {bookmarksFile?: {fileName: string}; safariArchive?: {fileName: string}};
  return {...rest, ...(bookmarksFile ? {bookmarksFile: bookmarksFile.fileName} : {}), ...(safariArchive ? {safariArchive: safariArchive.fileName} : {})};
});

test('General: Bookmarks file (HTML) imports any browser\'s bookmarks export, chosen with the file picker', async () => {
  const env = await page('general', {hasImporter: true});
  await act(async () => row('Import bookmarks')!.element.click());
  await drawn('dialog[open]');
  await act(async () => choose(all<HTMLSelectElement>('select[aria-label="Import from"]')[0]!, 'Bookmarks file (HTML)'));
  await settled();
  assert.deepEqual([texts('dialog[open] h2')[0], texts('dialog[open] .settings-file-name'), named('Import').disabled], ['Choose a bookmarks file', ['No file chosen'], true], 'Import waits for the file');
  await chooseFile('bookmarks.html', HTML);
  assert.deepEqual([texts('dialog[open] .settings-file-name'), named('Import').disabled], [['bookmarks.html'], false]);
  await click('Import');
  assert.deepEqual([sent(env), env.toaster.toasts.get().at(-1)?.title], [[{sourceId: 'bookmarks-file', dataKinds: ['bookmarks'], destination: 'merge', bookmarksFile: 'bookmarks.html'}], 'Bookmarks imported.']);
});

test('General: Safari takes its bookmarks HTML or its browsing data ZIP; the HTML brings bookmarks alone and says how to bring the rest', async () => {
  const env = await page('general', {hasImporter: true});
  await act(async () => row('Import from another browser')!.element.click());
  await drawn('dialog[open]');
  await act(async () => choose(all<HTMLSelectElement>('select[aria-label="Import from"]')[0]!, 'Safari · needs an export file'));
  await settled();
  assert.deepEqual([texts('dialog[open] h2')[0], all<HTMLInputElement>('dialog[open] input[type="file"]')[0]!.accept, named('Import').disabled], ['Export your Safari data first', '.html,.htm,.zip', true]);
  await chooseFile('Safari Bookmarks.html', HTML);
  assert.deepEqual(texts('dialog[open] .settings-field small'), ['A bookmarks file brings bookmarks only. For history and passwords too, choose the ZIP from File › Export Browsing Data to File… in Safari.']);
  await chooseFile('Safari Export.zip', ZIP);
  assert.deepEqual(texts('dialog[open] .settings-field small'), [], 'a ZIP brings everything Safari exports');
  await click('Import');
  assert.deepEqual(sent(env), [{sourceId: 'safari', dataKinds: ['bookmarks', 'history', 'passwords'], destination: 'merge', safariArchive: 'Safari Export.zip'}], 'no macOS explainer: an export file asks nothing');
});

test('General: with Safari\'s bookmarks readable, Safari imports them with no file and says what a ZIP would add', async () => {
  const env = await page('general', {hasImporter: true, safariReadsBookmarks: true});
  await act(async () => row('Import from another browser')!.element.click());
  await drawn('dialog[open]');
  const picker = all<HTMLSelectElement>('select[aria-label="Import from"]')[0]!;
  assert.deepEqual([...(picker.options as unknown as HTMLOptionElement[])].map(option => option.textContent), ['Google Chrome', 'Safari', 'Bookmarks file (HTML)']);
  await act(async () => choose(picker, 'Safari'));
  await settled();
  assert.deepEqual([texts('dialog[open] h2')[0], texts('dialog[open] p')[0], texts('dialog[open] .settings-field small'), named('Import').disabled], ['Import from another browser', 'Aux reads your Safari bookmarks straight from Safari. To bring history and passwords too, choose the ZIP from File › Export Browsing Data to File… in Safari.', ['Without a file, only bookmarks come over. For history and passwords too, choose the ZIP from File › Export Browsing Data to File… in Safari.'], false]);
  await click('Import');
  assert.deepEqual(sent(env), [{sourceId: 'safari', dataKinds: ['bookmarks'], destination: 'merge'}]);
});

// ---- The routine dialog

test('Routines: Create opens the dialog with Save off until there is a title and a prompt; a create sends everything; closing with changes asks', async () => {
  const went: unknown[] = [];
  const env = await page('routines', {query: new URLSearchParams({mode: 'create'}), navigate: (...to) => void went.push(to)});
  assert.deepEqual([texts('dialog[open] h2')[0], named('Save').disabled], ['Create routine', true]);
  await act(async () => type(all<HTMLInputElement>('dialog[open] input[placeholder="Routine name"]')[0]!, 'Evening brief'));
  await openMenus();
  assert.deepEqual(all('.settings-model-menu [role="group"]').map(group => group.getAttribute('aria-label')), ['Claude', 'OpenAI']);
  const modelPicker = all('.settings-model-menu')[0]!;
  Object.assign(modelPicker, {hidePopover: () => modelPicker.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {newState: 'closed'}) as unknown as Event)});
  const modelSearch = all<HTMLInputElement>('.settings-model-menu [role="combobox"]')[0]!;
  await act(async () => type(modelSearch, 'openai'));
  assert.deepEqual(texts('.settings-model-menu [role="option"]'), ['GPT-6.1 Sol', 'GPT-6 Luna']);
  await act(async () => void press(modelSearch, 'ArrowDown'));
  await act(async () => void press(modelSearch, 'Enter'));
  assert.match(all('.settings-routine-model > button')[0]!.getAttribute('aria-label') ?? '', /GPT-6 Luna/);
  const prompt = all<HTMLTextAreaElement>('dialog[open] textarea')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLTextAreaElement.prototype, 'value')!.set!.call(prompt, 'Summarize the day.');
    prompt.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await click('Cancel');
  assert.equal(texts('dialog[open] h2').at(-1), 'Discard changes?');
  await act(async () => all<HTMLButtonElement>('dialog[open] .kit-button--secondary').at(-1)!.click());
  await click('Save');
  const created = env.calls.find(([path]) => path === 'routines.create')![1] as Record<string, unknown>;
  assert.deepEqual((created.sessionConfig as {model: unknown}).model, {provider: 'openai', modelId: 'gpt-6-luna', thinkingLevel: 'off', fastMode: false});
  assert.deepEqual([created.name, created.prompt, created.rrule, created.type, created.environment, (created.sessionConfig as {permissionMode: string}).permissionMode, went.at(-1)], ['Evening brief', 'Summarize the day.', 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0', 'standalone', 'device', 'guard', ['routines']]);
});

test('Routines: reasoning models offer Effort dropdown and persist chosen thinkingLevel', async () => {
  const env = await page('routines', {query: new URLSearchParams({mode: 'create'})});
  const effort = all<HTMLSelectElement>('dialog[open] select[aria-label="Effort"]')[0]!;
  assert.equal(effort.options[effort.selectedIndex]?.textContent, 'High');
  await act(async () => choose(effort as unknown as Control, 'Low'));
  await act(async () => type(all<HTMLInputElement>('dialog[open] input[placeholder="Routine name"]')[0]!, 'Quick check'));
  const prompt = all<HTMLTextAreaElement>('dialog[open] textarea')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLTextAreaElement.prototype, 'value')!.set!.call(prompt, 'Check inbox.');
    prompt.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await click('Save');
  const created = env.calls.find(([path]) => path === 'routines.create')![1] as Record<string, unknown>;
  assert.deepEqual((created.sessionConfig as {model: unknown}).model, {provider: 'claude-code', modelId: 'claude-sonnet-5', thinkingLevel: 'low', fastMode: false});
});

test('Settings dropdown audit: Developers Cursor, ThemeEditor Effect/Light origin, LiveFolders Source, and Privacy Kind of filter use native select dropdowns', async () => {
  await page('developers');
  // Code display's Cursor (Continue in Aux has a row for the Cursor agent too).
  assert.ok(all('.settings-row').some(each => each.querySelector('.settings-row__title')?.textContent === 'Cursor' && each.querySelector('.settings-row__control select')), 'Cursor is a dropdown');
  assert.equal(all('.settings-segmented, .settings-pills').length, 0);

  await page('appearance', {themeTokens: {...TIDE, effect: 'aura', aura: {height: 0.8, spread: 0.6, glow: 1, origin: 'center', rim: false}}});
  assert.equal(row('Effect')!.control!.tagName, 'SELECT');
  assert.equal(row('Origin')!.control!.tagName, 'SELECT');
  assert.equal(all('.settings-segmented, .settings-pills').length, 0);

  await page('liveFolders', {query: new URLSearchParams({new: '1'})});
  await settled();
  assert.ok(all<HTMLSelectElement>('dialog[open] select[aria-label="Source"]').length === 1, 'LiveFolders Source is a dropdown');

  await page('privacy');
  await act(async () => all<HTMLButtonElement>('button').find(each => each.textContent?.trim() === 'Add filter')!.click());
  assert.ok(all<HTMLSelectElement>('dialog[open] select[aria-label="Kind of filter"]').length === 1, 'Privacy filter kind is a dropdown');
});

test('Developers › Continue in Aux: a row per agent tool in its state; a failure says why until it succeeds', async () => {
  const env = await page('developers');
  await settled();
  const toolRow = (name: string) => all('.settings-row').find(each => each.querySelector('.settings-row__title')?.textContent === name && each.querySelector('.settings-row__control button'))!;
  const action = (name: string) => toolRow(name).querySelector('.settings-row__control button')!.textContent;
  assert.deepEqual(['Claude Code', 'Codex', 'OpenCode', 'Grok', 'Droid'].map(action), ['Remove', 'Update', 'Add', 'Add', 'Remove']);
  assert.match(toolRow('Codex').textContent!, /\$aux/);
  assert.match(toolRow('Grok').textContent!, /isn’t set up on this Mac yet/);
  assert.match(toolRow('Cursor').querySelector('[role="alert"]')!.textContent!, /isn’t valid JSON/);
  assert.equal(action('Cursor'), 'Try again');

  await act(async () => (toolRow('Cursor').querySelector('.settings-row__control button') as HTMLButtonElement).click());
  await settled();
  assert.deepEqual(env.calls.findLast(([path]) => path === 'developers.installContinueCommand'), ['developers.installContinueCommand', {id: 'cursor'}]);
  assert.equal(toolRow('Cursor').querySelector('[role="alert"]'), null);
  assert.equal(action('Cursor'), 'Remove');
  assert.deepEqual(env.toaster.toasts.get().map(toast => toast.title), ['/aux is ready in Cursor.']);

  await click('Add to all');
  assert.deepEqual(env.calls.findLast(([path]) => path === 'developers.installContinueCommand'), ['developers.installContinueCommand', {id: 'all'}]);
  assert.deepEqual(['Claude Code', 'Codex', 'OpenCode', 'Cursor', 'Droid'].map(action), ['Remove', 'Remove', 'Remove', 'Remove', 'Remove']);
  assert.equal(action('Grok'), 'Add', 'not found on this Mac, so not in Add to all');
});

test('Routines: an edit of this Mac’s routine sends only what changed', async () => {
  const env = await page('routines', {query: new URLSearchParams({mode: 'edit', id: 'r1'})});
  assert.equal(texts('dialog[open] h2')[0], 'Edit routine');
  await act(async () => type(all<HTMLInputElement>('dialog[open] input[placeholder="Routine name"]')[0]!, 'Renamed'));
  await click('Save');
  const sent = env.calls.findLast(([path]) => path === 'routines.update')![1] as Record<string, unknown>;
  assert.deepEqual([sent.name, 'rrule' in sent, 'sessionConfig' in sent, sent.routineId], ['Renamed', false, false, 'r1']);
});

// ---- The Project dialog

test('Projects: creation requires chosen folders, deduplicates paths and keeps the chosen order', async () => {
  const env = await page('projects');
  const picked = ['/Users/someone/Desktop/Site/', '/Users/someone/Desktop/Site/', '/Users/someone/Documents/Assets/'];
  env.bridge = async () => ({status: 'selected', path: picked.shift()});
  await act(async () => all<HTMLButtonElement>('.settings-row--action')[0]!.click());
  const create = () => all<HTMLButtonElement>('dialog[open] .kit-button--default')[0]!;
  assert.equal(create().disabled, true);
  await click('Add folder');
  assert.equal(all<HTMLInputElement>('input[aria-label="Project name"]')[0]!.value, 'Site');
  await click('Add folder');
  await click('Add folder');
  assert.deepEqual(texts('.project-sources li small'), ['/Users/someone/Desktop/Site', '/Users/someone/Documents/Assets']);
  await click('Colour');
  await click('Change color to sky');
  await act(async () => create().click());
  await settled();
  assert.deepEqual(env.calls.find(([path]) => path === 'projects.create')![1], {accountId: 4, id: 'site', name: 'Site', icon: 'folder', color: 'sky',
    workspacePath: '/Users/someone/Desktop/Site', sourceFolders: ['/Users/someone/Desktop/Site', '/Users/someone/Documents/Assets']});
});

test('Experiments › Internal: Start onboarding is off until Onboarding is on, then creates one chat titled Welcome to Aux and opens it', async () => {
  await page('experiments', {}, {isEligible: true, hasMiniPopup: true});
  assert.equal(row('Start onboarding')!.control!.disabled, true);
  const env = await page('experiments', {experimental: {onboarding: true}}, {isEligible: true, hasMiniPopup: true});
  await act(async () => row('Start onboarding')!.control!.click());
  await settled();
  const created = env.calls.filter(([path]) => path === 'sessions.createAndPrompt');
  assert.deepEqual([created.length, (created[0]![1] as {title: string}).title, (created[0]![1] as {runtimeConfig: object}).runtimeConfig, env.calls.at(-1)], [1, 'Welcome to Aux', {finalConfirm: true}, ['open', 'aux-app.html#/u/4/tasks/chat-new']]);
});

test('Account: the avatar is a button that uploads a new photo and says so', async () => {
  const env = await page('account');
  const button = all<HTMLButtonElement>('.settings-avatar-button')[0]!;
  // Without a photo, the sidebar's default picture: the initial over the halftone.
  assert.deepEqual([texts('.settings-avatar--monogram .settings-avatar__initial'), all('.settings-avatar__dots')[0]?.getAttribute('d')?.startsWith('M')], [['S'], true]);
  assert.match(button.getAttribute('aria-label') ?? '', /^Upload (profile picture|a new picture)$/);
  const input = button.parentElement!.querySelector('input[type="file"]') as unknown as HTMLInputElement;
  assert.equal(input.accept, 'image/jpeg,image/jpg,image/png,image/webp');
  const file = new browser.File(['x'], 'me.png', {type: 'image/png'});
  Object.defineProperty(input, 'files', {value: [file], configurable: true});
  await act(async () => void input.dispatchEvent(new browser.Event('change', {bubbles: true}) as unknown as Event));
  await settled();
  assert.deepEqual([env.calls.some(([name, path]) => name === 'daemon.upload' && path === '/auth/me/avatar'), env.toaster.toasts.get().map(toast => toast.title).includes('Profile photo updated')], [true, true]);
  assert.equal(all<HTMLImageElement>('.settings-avatar-button img.settings-avatar')[0]?.getAttribute('src'), 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==');
  // A photo that doesn't load shows the default picture, not a broken image.
  await act(async () => void all('.settings-avatar-button img')[0]!.dispatchEvent(new browser.Event('error') as unknown as Event));
  assert.deepEqual([all('.settings-avatar-button img').length, texts('.settings-avatar-button .settings-avatar__initial')], [0, ['S']]);
});

test('Account: the name and email are blurred until clicked', async () => {
  await page('account');
  // Each field carries a hidden copy of its text, which the page blurs over it.
  assert.deepEqual(all('.settings-private').map(field => [field.querySelector('input')!.getAttribute('aria-label'), field.querySelector('.settings-private__haze[aria-hidden]')!.textContent]), [['Your name', 'Sam Person'], ['Email', 'person@example.com']]);
});

test('an expired pairing code is hidden and can be replaced within its dialog', async () => {
  const env = await page('developers');
  await act(async () => button('Pair phone').click());
  await settled();
  const now = Date.now;
  Date.now = () => now() + 660_000;
  try {
    await act(async () => void browser.dispatchEvent(new browser.Event('focus')));
    assert.equal(all('dialog[open] .settings-pairing-qr').length, 0);
    assert.deepEqual(texts('dialog[open] [role="status"]').filter(Boolean), ['This pairing code has expired.']);
    await act(async () => button('Generate new code', 'dialog[open]').click());
    await settled();
    assert.equal(all('dialog[open] .settings-pairing-qr svg').length, 1);
    assert.equal(env.calls.filter(([path]) => path === 'remoteControl.pairingInvitation').length, 2);
  } finally {
    Date.now = now;
  }
});

test('Memory with nothing yet: Overview and History each say what will appear there and offer one next step', async () => {
  await page('memoryFiles', {memory: 'empty'});
  assert.deepEqual([texts('.settings-empty__title'), named('Open folder') !== undefined], [['No memories yet'], true]);
  const env = await page('memoryHistory', {memory: 'empty'});
  assert.deepEqual([texts('.settings-empty__title'), texts('.settings-panes__note')], [['No memory history yet'], []]);
  await click('Review memory');
  assert.ok(env.calls.some(([name]) => name === 'memory.runDreaming'));
});

test('Account Devices: isCurrent signs out via accounts.auth.signOut and list updates live on devices:updated', async () => {
  let onDevices: ((event: {name: string; data: Record<string, unknown>}) => void) | undefined;
  const env = standInEnv();
  await env.settings.load();
  const origSubscribe = env.subscribe;
  env.subscribe = (patterns, listener, onReconnected, onConnected) => {
    if (patterns.includes('devices:updated')) onDevices = listener;
    return origSubscribe?.(patterns, listener, onReconnected, onConnected) ?? (() => {});
  };
  await mount(createElement(views.account!, {env}));
  assert.ok(texts('.settings-device .kit-badge').includes('This device'));

  // Push a live devices:updated event adding a third device.
  await act(async () => {
    onDevices?.({
      name: 'devices:updated',
      data: {
        accountId: 4,
        devices: [
          {id: 'd1', deviceName: 'This Mac', platform: 'macos', isCurrent: true},
          {id: 'd2', deviceName: 'Work Mac', platform: 'macos', isCurrent: false},
          {id: 'd3', deviceName: 'iPhone', platform: 'ios', isCurrent: false},
        ],
      },
    });
  });
  await settled();
  assert.equal(all('.settings-device').length, 3);

  // Open row menu for current device and sign out: must call accounts.auth.signOut, NOT signOutDevice.
  const menuTrigger = all<HTMLButtonElement>('[aria-label="Actions for This Mac"]')[0]!;
  await act(async () => {
    menuTrigger.click();
    browser.document.getElementById(menuTrigger.getAttribute('popovertarget')!)?.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {newState: 'open'}));
  });
  await act(async () => button('Sign out this device').click());
  await act(async () => button('Sign out', 'dialog[open]').click());
  await settled();
  assert.ok(env.calls.some(([name]) => name === 'accounts.auth.signOut'));
  assert.equal(env.calls.some(([name]) => name === 'accounts.auth.signOutDevice'), false);
  assert.ok(texts('.settings-row__title').includes('You’re using Aux in local mode'));
});

test('Shell focuses a section by locale-independent data-settings-id even when its title is translated', async () => {
  const LocalizedGeneral = () => createElement('section', {'data-settings-section': 'Captures d’écran', 'data-settings-id': 'Screenshots'}, createElement('h2', null, 'Captures d’écran'));
  await mount(createElement(Shell, {page: 'general', capabilities: {isEligible: false, hasMiniPopup: true}, index: indexOf(PAGES), toaster: standInEnv().toaster, focus: 'Screenshots', navigate: () => {}, open: () => {}, children: createElement(LocalizedGeneral)}));
  const heading = all('.settings__content [data-settings-id="Screenshots"] h2')[0]!;
  assert.equal(heading.classList.contains('settings-flash'), true);
});

test('General survives corrupt SERVICE_LAG_KEY JSON in localStorage and ScreenshotStyle keeps mistyped hex with alert hint', async () => {
  const env = standInEnv();
  let screenshotStyle = {padding: 0, radius: 0, background: 'none', color: '#F5F5F7', backdrop: 'mist', shadow: true};
  env.prefs = {...env.prefs, getScreenshotStyle: async () => screenshotStyle, setScreenshotStyle: async (next: typeof screenshotStyle) => void (screenshotStyle = next)};
  env.localStorage.setItem('aux.service-lag.v1', '{not valid json');
  await mount(createElement(views.general!, {env}));
  assert.ok(all('[data-settings-id="Screenshots"]').length === 1);

  // Switch screenshot style to Color so ColorField mounts, then type invalid hex.
  await act(async () => button('Color').click());
  await settled();
  const hexInput = all<HTMLInputElement>('.settings-theme-color__hex')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(hexInput, '#ZZZZZZ');
    hexInput.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
    hexInput.dispatchEvent(new browser.FocusEvent('focusout', {bubbles: true}) as unknown as Event);
  });
  assert.equal(hexInput.value, '#ZZZZZZ', 'mistyped hex is preserved');
  assert.equal(hexInput.getAttribute('aria-invalid'), 'true');
  assert.equal(all('.settings-theme-color__problem')[0]?.textContent, 'Use a hex code such as #3A7BFF.');
  await act(async () => void hexInput.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}) as unknown as Event));
  assert.equal(hexInput.getAttribute('aria-invalid'), 'false');
});

test('SkillPage offers Open Anyway on RUNS_CODE and closes file picker popover after choosing a file', async () => {
  const {SkillPage} = (await vite.ssrLoadModule('/src/settings/pages/SkillPage.tsx')) as typeof import('./pages/SkillPage.tsx');
  const {skillId} = (await vite.ssrLoadModule('/src/settings/pages/skills.ts')) as typeof import('./pages/skills.ts');
  const openCalls: Record<string, unknown>[] = [];
  const navigated: unknown[][] = [];
  const env = standInEnv({
    query: new URLSearchParams({file: 'run.sh'}),
    navigate: (...args) => void navigated.push(args),
  });
  const origQuery = env.daemon.query.bind(env.daemon);
  const origMutate = env.daemon.mutate.bind(env.daemon);
  env.daemon.query = async (path, input) => {
    if (path === 'projects.listSkillsForSettings') return [{path: '/skills/demo', name: 'Demo', group: 'user', enabled: true, files: ['SKILL.md', 'run.sh']}];
    return origQuery(path, input);
  };
  env.daemon.mutate = async (path, input) => {
    if (path === 'meta.open') {
      const payload = input as Record<string, unknown>;
      openCalls.push(payload);
      if (!payload.confirmed) throw Object.assign(new Error('Runs code'), {appCode: 'RUNS_CODE'});
      return {ok: true};
    }
    return origMutate(path, input);
  };
  await mount(createElement(SkillPage, {env, page: `plugins/skills/${skillId('/skills/demo')}`}));
  await act(async () => button('Open').click());
  await settled();
  const warning = env.toaster.toasts.get().at(-1);
  assert.equal(warning?.title, 'This file runs code when opened.');
  assert.equal(warning?.action?.label, 'Open Anyway');
  await act(async () => warning?.action?.run());
  await settled();
  assert.equal(openCalls.length, 2);
  assert.equal(openCalls[1]?.confirmed, true);

  // Clicking a file item hides the open popover and navigates.
  const picker = all('.settings-skill-page .kit-menu')[0]!;
  let hid = false;
  (picker as unknown as {matches: (s: string) => boolean; hidePopover: () => void}).matches = (s: string) => s === ':popover-open';
  (picker as unknown as {hidePopover: () => void}).hidePopover = () => void (hid = true);
  await act(async () => button('SKILL.md', '.settings-skill-page .kit-menu').click());
  assert.equal(hid, true);
  assert.deepEqual(navigated.at(-1)?.[1], {file: 'SKILL.md'});
});

test('LiveFolders PlaceDialog shows why hint when no Spaces are available', async () => {
  const env = standInEnv();
  const origQuery = env.daemon.query.bind(env.daemon);
  env.daemon.query = async (path, input) => {
    const result = await origQuery(path, input);
    if (path === 'liveFolders.list') return {...(result as Record<string, unknown>), spaces: []};
    return result;
  };
  await mount(createElement(views.liveFolders!, {env}));
  await act(async () => button('Add to Sidebar…').click());
  await settled();
  assert.ok(all('dialog[open]').some(dialog => dialog.textContent?.includes('No Spaces are available on this Mac yet.')));
});

test('Shell with lazy loadIndex defers loading definitions until search focus without redrawing the page', async () => {
  let loads = 0;
  let draws = 0;
  const went: string[] = [];
  const Probe = () => (draws++, createElement('p', {'data-settings-field': 'Zoom level'}, 'the page'));
  await mount(createElement(Shell, {
    page: 'general',
    capabilities: {isEligible: false, hasMiniPopup: true},
    loadIndex: async () => (loads++, indexOf(PAGES)),
    toaster: standInEnv().toaster,
    navigate: to => void went.push(to),
    open: to => void went.push(to),
    children: createElement(Probe),
  }));
  assert.equal(loads, 0, 'search index stays unloaded until search is focused or focusField is requested');
  const before = draws;
  const field = all<HTMLInputElement>('.settings-search__field')[0]!;
  await act(async () => field.focus());
  await settled();
  assert.equal(loads, 1);
  await act(async () => type(field, 'zoom'));
  assert.deepEqual([draws - before, texts('.settings-search__title')[0], field.getAttribute('aria-expanded')], [0, 'Zoom level', 'true']);
  await act(async () => void press(field, 'Enter'));
  assert.deepEqual(went, ['appearance']);
});

// ---- Experiments (unified Browser + Agent + Internal)

const EXPERIMENT_ROWS = ['Ghost tabs', 'Live folders', 'Since last visit', 'Pop Out and Smart Copy'];
const switchOf = (title: string) => row(title)!.element.querySelector('input[role="switch"]') as unknown as Control;

test('WebKit accepts exact hosts and pasted URLs, keeping local sites and ports distinct', () => {
  assert.deepEqual(siteAddress(' HTTPS://BÜCHER.example.:443/private?token=1 '), {url: 'https://xn--bcher-kva.example.', site: 'xn--bcher-kva.example'});
  assert.deepEqual(siteAddress('Media.example.com/watch'), {url: 'https://media.example.com', site: 'media.example.com'});
  for (const url of ['http://localhost:8080', 'http://127.0.0.1', 'https://[::1]', 'http://build.local', 'https://test.localhost', 'https://intranet', 'https://example.org:444']) {
    assert.deepEqual(siteAddress(url + '/page?query#fragment'), {url, site: url});
  }
  for (const url of ['', '?', 'ftp://example.org', 'file:///x', 'https:/x', 'mail@example.org', 'user:pw@x', 'https://x:pw@y.com', '*.example.org', 'https://%2a.example.org', 'not a site']) {
    assert.equal(siteAddress(url), undefined, url);
  }
});

test('WebKit warning prefill makes no changes until submitted, scopes writes and keeps rules while paused', async () => {
  const site = 'media.example.com';
  const env = await page('webkit', {health: null, query: new URLSearchParams({site: 'https://' + site})});
  const commands = () => env.calls.filter(([method]) => method === 'commitCommand').map(([, request]) => request);
  const form = all<HTMLFormElement>('.settings-webkit-form')[0]!;
  const field = form.querySelector('input')!;
  const submit = () => act(async () => form.querySelector<HTMLButtonElement>('button[type=submit]')!.click());
  const streaming = () => switchOf('Automatically use WebKit for streaming sites');
  assert.deepEqual([field.value, switchOf('WebKit').checked, streaming().checked], ['https://' + site, false, false]);
  assert.deepEqual(commands(), [{kind: 'site-engine', operation: 'status'}]);
  await submit();
  assert.deepEqual(commands()[1], {kind: 'site-engine', operation: 'set-rule', spaceId: 'home', url: 'https://' + site, engine: 'webkit'});
  assert.deepEqual([switchOf('WebKit').checked, streaming().checked, field.value, chosen(site)], [true, false, '', 'WebKit']);
  await act(async () => choose(row(site)!.control!, 'Chromium'));
  await act(async () => switchOf('WebKit').click());
  assert.equal(switchOf('WebKit').checked, false);
  await act(async () => streaming().click());
  assert.deepEqual(commands().at(-2), {kind: 'site-engine', operation: 'set-streaming', spaceId: 'home', enabled: true});
  assert.deepEqual([switchOf('WebKit').checked, streaming().checked, chosen(site)], [true, true, 'Chromium']);
  await act(async () => type(field, 'http://MEDIA.example.com/watch?q=1'));
  assert.equal(form.querySelector('select')!.value, 'string:chromium');
  await act(async () => choose(form.querySelector('select')!, 'WebKit'));
  await submit();
  assert.deepEqual(commands().at(-2), {kind: 'site-engine', operation: 'set-rule', spaceId: 'home', url: 'http://' + site, engine: 'webkit'});
  assert.equal(texts('.settings-row__title').filter(text => text === site).length, 1);
  await act(async () => all<HTMLButtonElement>('[aria-label="Remove media.example.com"]')[0]!.click());
  assert.equal(row(site), undefined);
  assert.deepEqual(commands().at(-2), {kind: 'site-engine', operation: 'remove-rule', spaceId: 'home', url: 'https://' + site});
});

test('WebKit rejects invalid addresses locally and preserves edits if activation fails', async () => {
  const env = await page('webkit');
  const field = all<HTMLInputElement>('.settings-webkit-form input')[0]!;
  const submit = () => act(async () => all<HTMLButtonElement>('.settings-webkit-form button[type=submit]')[0]!.click());
  await act(async () => type(field, 'file:///doc'));
  await submit();
  assert.equal(field.getAttribute('aria-invalid'), 'true');
  assert.equal(env.calls.filter(([method]) => method === 'commitCommand').length, 1);
  await act(async () => type(field, 'www.example.org'));
  const original = env.prefs!.commitCommand!;
  env.prefs!.commitCommand = () => {
    env.prefs!.commitCommand = original;
    return {success: false};
  };
  await submit();
  assert.equal(field.value, 'www.example.org');
  assert.equal(row(field.value), undefined);
  assert.equal(env.toaster.toasts.get().at(-1)?.kind, 'error');
  await submit();
  assert.equal(chosen('www.example.org'), 'WebKit');
});

test('WebKit reads without enabling and can switch both ways with the daemon offline', async () => {
  const env = await page('experiments', {health: null});
  const command = (operation: string) => ['commitCommand', {kind: 'site-engine', operation}];
  const calls = () => env.calls.filter(([method]) => method === 'commitCommand');
  assert.equal(switchOf('WebKit').checked, false);
  assert.deepEqual(calls(), [command('status')]);
  assert.deepEqual(texts('.settings-webkit bdi'), ['Netflix, Disney+, Prime Video, HBO Max, Hulu, Peacock, Discovery+, Paramount+, Spotify, YouTube, Google Play']);
  for (const next of [true, false]) {
    await act(async () => switchOf('WebKit').click());
    await settled();
    assert.equal(switchOf('WebKit').checked, next);
  }
  assert.deepEqual(calls(), ['status', 'enable', 'status', 'disable', 'status'].map(command));
});

test('WebKit recovers after failed activation and reflects changes from Site Controls', async () => {
  const env = await page('experiments');
  const original = env.prefs!.commitCommand!;
  env.prefs!.commitCommand = () => {
    env.prefs!.commitCommand = original;
    return {success: false, enabled: false, enabling: false};
  };
  await act(async () => switchOf('WebKit').click());
  await settled();
  assert.equal(switchOf('WebKit').checked, false);
  assert.equal(switchOf('WebKit').disabled, false);
  assert.deepEqual(env.toaster.toasts.get().map(toast => toast.kind), ['error']);
  env.prefs!.commitCommand = () => ({success: true, enabled: true, enabling: false});
  await act(async () => { window.dispatchEvent(new window.Event('focus')); });
  await settled();
  assert.equal(switchOf('WebKit').checked, true);
  await page('experiments', {missingPrefs: ['commitCommand']});
  assert.equal(row('WebKit'), undefined);
});

test('Slipstream is opt-in, exposes Work in Mac apps and Voice & Dictation status, can enable Mini separately and links directly to Voice dictation', async () => {
  const navigated: unknown[][] = [];
  const env = await page('experiments', {navigate: (...args) => void navigated.push(args)});
  const title = 'Slipstream by Aux';
  assert.equal(switchOf(title).checked, false);
  assert.match(row(title)!.description!, /Keep speaking.*across tasks.*fast local actions.*selected model/);
  assert.equal(row('Start Slipstream by Aux'), undefined);
  await (env.popup as unknown as {setEnabled(next: boolean): Promise<void>}).setEnabled(false);
  await act(async () => switchOf(title).click());
  await settled();
  assert.deepEqual(env.calls.at(-1), ['popup.setSlipstreamEnabled', true]);
  assert.equal(caps('Keyboard shortcut'), '⌃ ⇧ S');
  assert.equal(env.localStorage.getItem('aux.slipstream.enabled.v1'), null);
  assert.equal(switchOf('Work in Mac apps').checked, true);
  assert.ok(row('Computer Use'));
  await act(async () => switchOf('Work in Mac apps').click());
  await settled();
  assert.deepEqual(env.calls.at(-1), ['settings.patch', {accountId: 4, key: 'experimental', patch: {computerUseApps: false}}]);
  assert.equal(switchOf('Work in Mac apps').checked, false);
  assert.equal(row('Computer Use'), undefined);
  assert.equal(switchOf('Enable Mini popup').checked, false);
  assert.match(row('Voice & Dictation')!.description!, /keep listening while Aux acts.*mute.*custom API.*audio/);
  assert.equal(row('Voice & Dictation')!.element.querySelector('.settings-row__state')?.textContent, 'Apple On-Device');
  await act(async () => row('Voice & Dictation')!.element.click());
  assert.deepEqual(navigated, [['voice', {focusField: 'Dictation'}]]);
  // Selecting an installed on-device STT model updates the Voice & Dictation status row on focus.
  await env.daemon.mutate('speech.downloadModel', {accountId: 4, modelId: 'parakeet-tdt-0.6b-v3', activateOnComplete: true});
  await act(async () => { window.dispatchEvent(new window.Event('focus')); });
  await settled();
  assert.equal(row('Voice & Dictation')!.element.querySelector('.settings-row__state')?.textContent, 'Parakeet v3');
  await act(async () => switchOf('Enable Mini popup').click());
  await settled();
  assert.deepEqual(env.calls.at(-1), ['popup.setEnabled', true]);
  assert.deepEqual([caps('Mini popup'), caps('Start Slipstream by Aux')], ['⌥ Space', '⇧ ⌘ L']);
  await act(async () => switchOf(title).click());
  assert.equal(row('Keyboard shortcut'), undefined);
  assert.equal(row('Work in Mac apps'), undefined);
  assert.equal(row('Voice & Dictation'), undefined);
  assert.equal(row('Start Slipstream by Aux'), undefined);
  assert.deepEqual(env.calls.at(-1), ['popup.setSlipstreamEnabled', false]);
  await page('experiments', {hasMiniPopup: false});
  assert.equal(row(title), undefined);
});

test('Slipstream keeps a custom or cleared global shortcut through toggles and can restore its default', async () => {
  const env = await page('experiments');
  const toggle = () => act(async () => switchOf('Slipstream by Aux').click());
  const shortcut = () => row('Keyboard shortcut')!;
  const press = (label: string) => act(async () => shortcut().element.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click());
  assert.equal(shortcut(), undefined);
  await toggle();
  const field = shortcut().control!;
  await act(async () => field.focus());
  await act(async () => {
    field.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'J', code: 'KeyJ', shiftKey: true, ctrlKey: true, bubbles: true}) as unknown as Event);
  });
  assert.equal(caps('Keyboard shortcut'), '⌃ ⇧ J');
  await toggle();
  await toggle();
  assert.equal(caps('Keyboard shortcut'), '⌃ ⇧ J');
  await press('Clear');
  await toggle();
  await toggle();
  assert.equal(shortcut().control!.value, 'Not set');
  await press('Reset Slipstream shortcut');
  assert.equal(caps('Keyboard shortcut'), '⌃ ⇧ S');
  assert.deepEqual(env.calls.filter(([name]) => name === 'popup.setSlipstreamShortcut').map(call => call[1]), ['Ctrl+Shift+J', '', 'Ctrl+Shift+S']);
});

test('when the global shortcut conflicts, Slipstream shows the reason and lets the user change it', async () => {
  const failure = 'A menu item already uses these keys. Choose other keys.';
  const env = await page('experiments', {failing: {'popup.setSlipstreamEnabled': failure}});
  await act(async () => switchOf('Slipstream by Aux').click());
  assert.equal(switchOf('Slipstream by Aux').checked, false);
  assert.equal(env.toaster.toasts.get().at(-1)?.title, failure);
  assert.equal(caps('Keyboard shortcut'), '⌃ ⇧ S');
  assert.equal(row('Voice & Dictation'), undefined);
});

test('Experiments: Browser switches, Live folders Manage button, Agent rows with Context Awareness status, and eligible Internal section', async () => {
  const went: string[] = [];
  await page('experiments', {navigate: to => void went.push(to)});
  assert.deepEqual([texts('.settings-title h1'), texts('.settings-title p')], [['Experiments'], ['Newer features that are still changing.']]);
  assert.deepEqual(texts('.settings-section__heading'), ['Slipstream by Aux', 'Browser', 'Agent']);
  assert.deepEqual(texts('.settings-row__title'), ['Slipstream by Aux', ...EXPERIMENT_ROWS, 'WebKit', 'Context Awareness', 'Playbooks', 'Widgets']);
  assert.equal(row('Ghost tabs')!.description, 'Open a clean tab from ⌘T or ⌘L with no cookies or history.');
  assert.deepEqual(EXPERIMENT_ROWS.map(title => [switchOf(title).checked, switchOf(title).disabled]), EXPERIMENT_ROWS.map(() => [true, false]));
  assert.equal(row('Context Awareness')!.element.querySelector('.settings-row__state')?.textContent, 'On');
  await act(async () => (row('Live folders')!.element.querySelector('button') as unknown as HTMLButtonElement).click());
  await act(async () => (row('Context Awareness')!.element as HTMLElement).click());
  await act(async () => (row('Playbooks')!.element as HTMLElement).click());
  await act(async () => (row('Widgets')!.element as HTMLElement).click());
  assert.deepEqual(went, ['live-folders', 'experiments/context-awareness', 'experiments/playbooks', 'experiments/widgets']);
  // Eligible accounts also see the Internal section (with KakaoTalk, Aux Code, Onboarding, Communications, Detect tools).
  await page('experiments', {}, {isEligible: true, hasMiniPopup: true});
  assert.deepEqual(texts('.settings-section__heading'), ['Slipstream by Aux', 'Browser', 'Agent', 'Internal']);
  assert.ok(texts('.settings-row__title').includes('Communications'));
});

test('Experiments: a switch writes the browser’s own setting, then tells the rest of Aux; a refused one goes back and says so', async () => {
  const env = await page('experiments', {experimentsOff: ['sinceLastVisit']});
  assert.equal(switchOf('Since last visit').checked, false);
  await act(async () => switchOf('Live folders').click());
  await settled();
  assert.deepEqual([switchOf('Live folders').checked, row('Live folders')!.element.querySelector('button'), env.calls.slice(-2)], [false, null, [['setExperimentLiveFolders', false], ['experimentChanged']]]);
  const refused = await page('experiments', {failing: {setExperimentGhostTabs: 'Managed by policy.'}});
  await act(async () => switchOf('Ghost tabs').click());
  await settled();
  assert.deepEqual([switchOf('Ghost tabs').checked, refused.toaster.toasts.get().map(toast => toast.title), refused.calls.some(([name]) => name === 'experimentChanged')], [true, ['Managed by policy.'], false]);
});

test('Experiments: a switch the browser lacks has no row, and a browser without browser switches hides Browser while keeping Agent experiments', async () => {
  await page('experiments', {missingPrefs: ['getExperimentSinceLastVisit', 'setExperimentSinceLastVisit']});
  assert.deepEqual(texts('.settings-row__title'), ['Slipstream by Aux', 'Ghost tabs', 'Live folders', 'Pop Out and Smart Copy', 'WebKit', 'Context Awareness', 'Playbooks', 'Widgets']);
  await page('experiments', {missingPrefs: 'all'});
  assert.deepEqual(texts('.settings-section__heading'), ['Slipstream by Aux', 'Agent']);
  assert.deepEqual(texts('.settings-row__title'), ['Slipstream by Aux', 'Context Awareness', 'Playbooks', 'Widgets']);
});

test('Experiments stays in the sidebar and the Live folders shortcut follows its switch', async () => {
  const menu = () => texts('.settings-menu__label');
  await shell('general', {capabilities: {isEligible: true, hasMiniPopup: true, experiments: {ghostTabs: true, liveFolders: true, sinceLastVisit: true, popOutSmartCopy: true}}});
  assert.deepEqual([menu().includes('Experiments'), menu().includes('Live folders'), menu().includes('Communications')], [true, true, false]);
  await shell('general', {capabilities: {isEligible: false, hasMiniPopup: false, experiments: {ghostTabs: true, liveFolders: false, sinceLastVisit: true, popOutSmartCopy: true}}});
  assert.equal(menu().includes('Live folders'), false);
  await shell('general');
  assert.equal(menu().includes('Experiments'), true);
});

test('Experiments: Live folders switched off leaves its page for General', async () => {
  const went: string[] = [];
  const env = standInEnv({navigate: to => void went.push(to)});
  await mount(createElement(SettingsApp, {env, page: 'live-folders', capabilities: {isEligible: false, hasMiniPopup: true, isKnown: true, experiments: {ghostTabs: true, liveFolders: false, sinceLastVisit: true, popOutSmartCopy: true}}}));
  assert.deepEqual([went, all('.settings-live-folders__row').length], [['general'], 0]);
});

test('Shell search shortcut: ⌘F and / focus search; a second ⌘F passes through to browser find; text inputs, dialogs and shortcut recording are never hijacked', async () => {
  await shell('general');
  const field = all<HTMLInputElement>('.settings-search__field')[0]!;
  const dispatch = (init: {key: string; metaKey?: boolean; ctrlKey?: boolean}) => {
    const event = new browser.KeyboardEvent('keydown', {bubbles: true, cancelable: true, ...init});
    browser.window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  assert.equal(dispatch({key: 'f', metaKey: true}), true, 'first ⌘F focuses Settings search');
  assert.equal(browser.document.activeElement, field as unknown as Element);
  assert.equal(dispatch({key: 'f', metaKey: true}), false, 'second ⌘F while search is focused passes through to browser find');
  field.blur();
  assert.equal(dispatch({key: '/'}), true, '/ outside inputs focuses Settings search');
  assert.equal(browser.document.activeElement, field as unknown as Element);
  // Text input keeps both ⌘F and /
  const textInput = browser.document.createElement('input');
  browser.document.body.appendChild(textInput);
  textInput.focus();
  assert.equal(dispatch({key: '/'}), false, '/ inside a text input is never hijacked');
  assert.equal(dispatch({key: 'f', metaKey: true}), false, '⌘F inside a text input is never hijacked');
  textInput.blur();
  // Shortcuts recorder keeps both ⌘F and /
  const recorder = browser.document.createElement('span');
  recorder.dataset.recording = 'true';
  browser.document.body.appendChild(recorder);
  assert.equal(dispatch({key: 'f', metaKey: true}), false, '⌘F while recording a shortcut is ignored');
  assert.equal(dispatch({key: '/'}), false, '/ while recording a shortcut is ignored');
  recorder.remove();
  // Open dialog keeps both ⌘F and /
  const dlg = browser.document.createElement('dialog');
  dlg.setAttribute('open', '');
  browser.document.body.appendChild(dlg);
  assert.equal(dispatch({key: 'f', metaKey: true}), false, '⌘F while a dialog is open is ignored');
  dlg.remove();
  textInput.remove();
});

test('Search index completeness: every rendered Settings section is declared in definitions.ts', async () => {
  const {PAGES} = (await vite.ssrLoadModule('/src/settings/pages/definitions.ts')) as typeof import('./pages/definitions.ts');
  const byPage = new Map(PAGES.map(def => [def.page, new Set(def.sections.map(section => section.title))]));
  const pagesToCheck: Array<[pageId: string, viewKey: string, options?: StandInOptions, capabilities?: {isEligible: boolean; hasMiniPopup: boolean}]> = [
    ['general', 'general'],
    ['appearance', 'appearance'],
    ['notifications', 'notifications'],
    ['shortcuts', 'shortcuts'],
    ['account', 'account'],
    ['spaces', 'spaces'],
    ['shared', 'shared'],
    ['live-folders', 'liveFolders'],
    ['privacy', 'privacy'],
    ['agents', 'agent'],
    ['permissions', 'permissions'],
    ['computer-use', 'computerUse'],
    ['projects', 'projects'],
    ['model', 'models'],
    ['plugins/skills', 'skills'],
    ['plugins/mcps', 'mcps'],
    ['memories/settings', 'memory'],
    ['experiments', 'experiments', {}, {isEligible: true, hasMiniPopup: true}],
    ['experiments/context-awareness', 'contextAwareness'],
    ['experiments/playbooks', 'playbooks'],
    ['experiments/widgets', 'widgets'],
    ['experiments/webkit', 'webkit'],
    ['experiments/live-tab', 'liveTab', {liveTabs: [{id: 1, url: 'https://a.example', title: 'A'}]}],
    ['communication', 'communications'],
    ['routines', 'routines'],
    ['channels', 'channels'],
    ['developers', 'developers'],
    ['mini-popup', 'miniPopup'],
    ['lasso', 'lasso'],
    ['inbox', 'inbox'],
  ];
  for (const [pageId, viewKey, options, caps] of pagesToCheck) {
    await page(viewKey, options, caps);
    const declared = byPage.get(pageId);
    assert.ok(declared, `missing PageDefinition for ${pageId}`);
    const rendered = all('[data-settings-section]').map(el => el.getAttribute('data-settings-section')!);
    const missing = rendered.filter(title => !declared.has(title));
    assert.deepEqual(missing, [], `rendered sections on ${pageId} missing from definitions.ts: ${missing.join(', ')}`);
  }
});

test('Shortcuts: Smart copy and Pop out element leave the list while their experiment is off', async () => {
  await page('shortcuts');
  assert.notEqual(row('Smart copy'), undefined);
  await page('shortcuts', {experimentsOff: ['popOutSmartCopy']});
  assert.deepEqual([row('Smart copy'), row('Take screenshot') !== undefined], [undefined, true]);
});

const widgetPage = async (query: Record<string, string>, options: StandInOptions = {}) => {
  const env = await page('widgets', {...options, query: new URLSearchParams(query)});
  await drawn('.wgt-settings');
  return env;
};
const widgetType = (label: string, text: string) => act(async () => type(all<HTMLInputElement>(`[aria-label="${label}"]`)[0]!, text));
const widgetChoice = (label: string, value: string) => act(async () => choose(all<HTMLSelectElement>(`select[aria-label="${label}"]`)[0]!, value));

test('Widgets: list and order are independent on New Tab and Mini', async () => {
  const went: unknown[] = [];
  const env = await widgetPage({}, {navigate: (...to) => void went.push(to)});
  assert.equal(row('Weather')!.description, 'Baton Rouge · New Tab + Mini');
  await act(async () => row('Site traffic')!.element.click());
  assert.deepEqual(went, [['experiments/widgets', {edit: 'traffic'}]]);
  await widgetChoice('Arrange widgets', 'Arrange Mini');
  await click('Move Site traffic up');
  assert.deepEqual(texts('.settings-row__title'), ['Site traffic', 'Weather', 'Show widgets']);
  const order = env.calls.find(([key]) => key === 'widgets.reorder')?.[1] as {surface: string; ids: string[]};
  assert.deepEqual([order.surface, order.ids], ['mini', ['traffic', 'weather']]);
  await widgetChoice('Arrange widgets', 'Arrange New Tab');
  assert.deepEqual(texts('.settings-row__title'), ['Weather', 'Up next', 'Site traffic', 'Show widgets']);
});

test('Widgets: the gallery labels previews and opens the matching editor even after a reorder', async () => {
  const went: unknown[] = [];
  const env = await widgetPage({discover: '1'}, {navigate: (...to) => void went.push(to)});
  for (const [name, caption, template] of [
    ['World clock', 'Local time', '1'], ['Calendar', 'Calendar', '11'], ['Site traffic', 'Connect an API', '2'],
    ['Node.js stars', 'Example data', '12'], ['Weather', 'Example data', '0'], ['Quick note', 'Manual data', '9'],
  ] as const) {
    const trigger = named('Use ' + name);
    const captionId = trigger.getAttribute('aria-describedby');
    assert.equal(browser.document.getElementById(captionId!)?.textContent, caption);
    await act(async () => trigger.click());
    assert.deepEqual(went.at(-1), ['experiments/widgets', {template}]);
  }
  assert.ok(!env.calls.some(([path]) => path === 'widgets.save' || path === 'widgets.refresh'));
});

test('Widgets: temperature units update the sample and saved weather contains only the chosen source', async () => {
  const env = await widgetPage({template: '0'});
  assert.equal(texts('.wgt-preview strong')[0], '68°');
  await widgetChoice('Temperature', 'Celsius');
  assert.equal(texts('.wgt-preview strong')[0], '20°');
  await widgetType('Location', 'London, GB');
  await click('Add widget');
  const input = env.calls.find(([path]) => path === 'widgets.save')?.[1] as {spec: import('../../../shared/widgets.ts').WidgetSpec};
  assert.deepEqual(input.spec.source, {kind: 'weather', city: 'London, GB', unit: 'c'});
});

test('Widgets: calendar access belongs to an explicit routine and never triggers a summary from an empty template', async () => {
  const env = await widgetPage({template: '3'});
  await click('Save & set up routine');
  const input = env.calls.find(([path]) => path === 'widgets.save')?.[1] as {spec: import('../../../shared/widgets.ts').WidgetSpec};
  assert.equal(input.spec.instruction, undefined);
  assert.equal(input.spec.model, undefined);
  assert.equal(input.spec.intervalMinutes, 0);
  await drawn('dialog[open] textarea');
  assert.match(all<HTMLTextAreaElement>('dialog[open] textarea')[0]!.value, /my next meetings/);
});

test('Widgets: create in chat starts in the Settings profile and window before opening the conversation', async () => {
  const env = await widgetPage({create: '1'});
  const binding = {accountId: 4, browserProfile: {profileId: 'Work'}};
  const route = {profileId: 'Work', browserMode: 'default' as const, windowId: 12, anchorTargetId: 'settings'};
  env.daemon.binding = async () => binding;
  env.browserBinding = async current => {
    assert.equal(current, binding);
    return route;
  };
  assert.ok(all('.wgt-example').length > 1);
  await widgetType('Describe your widget', 'Pull requests waiting for my review');
  await click('Create in chat');
  const chat = env.calls.find(([path]) => path === 'sessions.createAndPrompt')?.[1] as {browserBinding: unknown; message: {content: string}[]};
  assert.deepEqual(chat.browserBinding, route);
  assert.match(chat.message[0]!.content, /Pull requests waiting for my review/);
  assert.match(String(env.calls.find(([key]) => key === 'open')?.[1]), /tasks\/chat-new$/);
});

test('Widgets: changing pins, schedule, model and Space keeps the original revision; draft secrets never follow a URL change', async () => {
  const env = await widgetPage({edit: 'traffic'}, {providers: []});
  assert.equal(all('.wgt-preview .widget-card').length, 2);
  await act(async () => row('Show on New Tab')!.control!.click());
  await widgetChoice('Space', 'Work');
  await widgetChoice('Refresh', 'Every 15 minutes');
  await widgetChoice('Summarize changes', 'Off');
  await widgetType('Credential', 'draft only');
  await widgetType('API URL', 'https://example.org/api');
  assert.equal(all<HTMLInputElement>('[aria-label="Credential"]')[0]!.value, '');
  await click('Save & refresh');
  const input = env.calls.find(([path]) => path === 'widgets.save')?.[1] as {id: string; revision: number; spec: import('../../../shared/widgets.ts').WidgetSpec; secret?: string};
  assert.deepEqual([input.id, input.revision, input.secret], ['traffic', 2, undefined]);
  assert.deepEqual(input.spec.pins, {home: false, mini: true});
  assert.deepEqual([input.spec.spaceId, input.spec.intervalMinutes, input.spec.model, input.spec.instruction], ['00000000-0000-4000-8000-000000000002', 15, undefined, undefined]);
  assert.ok(env.calls.some(([path]) => path === 'widgets.refresh'));
});

test('Widgets: a new live source suggests a cadence and respects custom schedules', async () => {
  await widgetPage({manual: '1'});
  const interval = () => {
    const select = all<HTMLSelectElement>('select[aria-label="Refresh"]')[0]!;
    return [...select.options].find(option => option.value === select.value)?.textContent;
  };
  await widgetChoice('Source type', 'JSON API');
  assert.equal(interval(), 'Every 5 minutes');
  await widgetChoice('Source type', 'Weather');
  assert.equal(interval(), 'Every 30 minutes');
  await widgetChoice('Refresh', 'Hourly');
  await widgetChoice('Source type', 'GitHub');
  assert.equal(interval(), 'Hourly');
  await widgetChoice('Refresh', 'Manually');
  await widgetChoice('Source type', 'RSS or Atom');
  assert.equal(interval(), 'Manually');
});

test('Widgets: block editor previews manual data, saves actions and custom schedules', async () => {
  const env = await widgetPage({manual: '1'});
  await widgetType('Name', 'Visitors');
  await widgetChoice('Layout', 'Visual blocks');
  await widgetType('Content', '{"visits":271}');
  await widgetType('Field path', 'visits');
  assert.equal(texts('.wgt-preview strong')[0], '271');
  await click('Add action');
  await widgetChoice('On click', 'Open URL');
  await widgetType('URL', 'https://example.org/visitors');
  await widgetChoice('Refresh', 'Recurring schedule');
  await click('Add widget');
  const input = env.calls.find(([path]) => path === 'widgets.save')?.[1] as {spec: import('../../../shared/widgets.ts').WidgetSpec};
  assert.deepEqual(input.spec.actions, [{kind: 'url', label: 'Open URL', target: 'https://example.org/visitors'}]);
  assert.deepEqual(input.spec.blocks, [{kind: 'value', path: 'visits'}]);
  assert.match(input.spec.schedule!, /^RRULE:/);
});

test('Widgets: palette and fine settings are shared by both live previews and persist through save', async () => {
  const env = await widgetPage({manual: '1'});
  await widgetType('Name', 'Findings');
  assert.equal(all('.wgt-presets button').length, 8);
  await widgetChoice('Layout', 'Trend');
  await widgetChoice('Chart style', 'Bars');
  await widgetChoice('Spacing', 'Compact');
  await widgetChoice('Font', 'Serif');
  await widgetType('Corner radius', '23');
  await click('Orchid');
  await widgetChoice('Fill', 'Gradient');
  await widgetType('Angle', '320');
  await widgetType('Text color', '#88aa44');
  await widgetType('Accent color', '#00ffff');
  assert.deepEqual(all<HTMLElement>('.wgt-preview .widget-card').map(n => n.style.getPropertyValue('--aux-widget-ink').toLowerCase()), ['#88aa44','#88aa44']);
  await click('Glacier');
  await widgetType('Text color', '#11ff22');
  await widgetType('Background opacity', '57');
  await click('Add widget');
  const input = env.calls.find(([path]) => path === 'widgets.save')?.[1] as {spec: import('../../../shared/widgets.ts').WidgetSpec};
  assert.equal(input.spec.density, 'compact');
  assert.equal(input.spec.font, 'serif');
  assert.equal(input.spec.accent, undefined);
  assert.deepEqual(input.spec.appearance, {preset: 'glacier', foreground: '#11FF22', angle: 320, opacity: 57, chart: 'bars', radius: 23});
});

test('Widgets: custom colors enable a solid fill for Plain and reset leaves all content intact', async () => {
  const env = await widgetPage({manual: '1'});
  await widgetType('Name', 'Circles');
  await widgetChoice('Layout', 'Clock');
  await widgetChoice('Clock face', 'Analog');
  await widgetChoice('Layout', 'Calendar');
  assert.equal(all('select[aria-label="Clock face"]').length, 0);
  assert.equal(all<HTMLSelectElement>('select[aria-label="Layout"]')[0]!.selectedOptions[0]?.textContent, 'Calendar');
  await click('Plain');
  await widgetType('Background', '#110099');
  assert.equal(all<HTMLSelectElement>('select[aria-label="Fill"]')[0]!.selectedOptions[0]?.textContent, 'Solid');
  await widgetType('Background hex code', 'oops');
  await act(async () => all<HTMLInputElement>('[aria-label="Background hex code"]')[0]!.dispatchEvent(new browser.FocusEvent('focusout', {bubbles: true}) as unknown as Event));
  await click('Add widget');
  assert.equal(env.calls.some(([path]) => path === 'widgets.save'), false);
  await click('Reset style');
  assert.equal(named('Auto').getAttribute('aria-pressed'), 'true');
  await click('Add widget');
  const input = env.calls.find(([path]) => path === 'widgets.save')?.[1] as {spec: import('../../../shared/widgets.ts').WidgetSpec};
  assert.equal(input.spec.title, 'Circles');
  assert.deepEqual(input.spec.appearance, {clock: 'calendar'});
});

test('Widgets: share shows the exact portable copy and import holds custom code for review', async () => {
  const env = await widgetPage({edit: 'traffic'});
  await click('Share');
  const shown = all('dialog .wgt-payload')[0]!.textContent!;
  assert.doesNotMatch(shown, /withaux.com|12,408|claude-sonnet/);
  await click('Copy JSON');
  assert.deepEqual(env.calls.find(([path]) => path === 'copy'), ['copy', shown]);
  const copy = JSON.parse(shown);
  const imported = await widgetPage({import: JSON.stringify({...copy, widget: {...copy.widget, kind: 'custom', html: '<b>Hi</b>', paused: false}})});
  assert.equal(all('iframe').length, 0);
  await click('Run preview');
  assert.equal(all('iframe').length, 2);
  await click('Install paused');
  const data = imported.calls.find(([path]) => path === 'widgets.save')?.[1] as {spec: import('../../../shared/widgets.ts').WidgetSpec};
  assert.equal(data.spec.paused, true);
  assert.deepEqual(data.spec.pins, {home: false, mini: false});
  assert.equal(data.spec.source.url, undefined);
  assert.equal(imported.calls.some(([path]) => path === 'widgets.refresh'), false);
});

test('Widgets: restore updates the editor, failed saves keep the draft', async () => {
  const env = await widgetPage({edit: 'traffic'}, {failing: {'widgets.save': 'Try again later.'}});
  await click('Restore');
  assert.equal(texts('h1')[0], 'Visits');
  await widgetType('Name', 'Unique visits');
  await click('Done');
  assert.equal(texts('h1')[0], 'Unique visits');
  assert.match(texts('.wgt-error')[0]!, /Try again later/);
  assert.ok(env.calls.some(([key]) => key === 'widgets.restore'));
});

test('Widgets: the routine editor targets the saved widget and uses the selected schedule without copying live data', async () => {
  const env = await widgetPage({edit: 'next'});
  await click('Save & set up routine');
  await drawn('dialog[open] .settings-routine-form__prompt');
  const prompt = all<HTMLTextAreaElement>('dialog[open] .settings-routine-form__prompt')[0]!;
  await act(async () => type(prompt, 'Read my calendar for the next two events.'));
  await widgetChoice('Repeat', 'Weekdays');
  await click('Save');
  const created = env.calls.find(([path]) => path === 'routines.create')?.[1] as {name: string; prompt: string; rrule: string; sessionConfig: {permissionMode: string; model: {modelId: string}}};
  assert.equal(created.name, 'Update Up next');
  assert.match(created.prompt, /"id":"next"/);
  assert.match(created.prompt, /Read my calendar for the next two events/);
  assert.match(created.prompt, /action=publish/);
  assert.doesNotMatch(created.prompt, /Design review|Coffee with Sam/);
  assert.match(created.rrule, /BYDAY=MO,TU,WE,TH,FR/);
  assert.deepEqual([created.sessionConfig.permissionMode, created.sessionConfig.model.modelId], ['guard', 'claude-sonnet-5']);
});

test('Widgets: Remove names the updater before confirmation and Cancel leaves it alone', async () => {
  const env = await widgetPage({edit: 'next'});
  await click('Remove widget');
  assert.match(texts('dialog[open]')[0]!, /This also removes “Update Up next” from Routines/);
  await click('Cancel');
  assert.equal(env.calls.some(([path]) => path === 'widgets.remove'), false);
  await click('Remove widget');
  await act(async () => all<HTMLButtonElement>('dialog[open] [data-confirm]')[0]!.click());
  assert.equal(env.calls.filter(([path]) => path === 'widgets.remove').length, 1);
  const other = await widgetPage({edit: 'traffic'});
  await click('Remove widget');
  assert.doesNotMatch(texts('dialog[open]')[0]!, /from Routines/);
  assert.equal(other.calls.some(([path]) => path === 'widgets.remove'), false);
});
