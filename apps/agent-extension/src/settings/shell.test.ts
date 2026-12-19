import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Daemon} from '../platform/daemon.ts';
import {createDaemonSettings} from './daemon-settings.ts';
import type {Subscribe} from '../platform/event-bus.ts';
import {PAGES} from './pages/definitions.ts';
import {PAGE_TITLES} from './pages/page-titles.ts';
import {currentSection, showsRail} from './rail.ts';
import {ALL_ON} from '../platform/experiments.ts';
import {addressOf, currentItem, fillsPanel, hashOf, hiddenPages, hiddenSections, isMemoryOpen, menuFor, movesAccount, type Capabilities} from './routes.ts';
import {entryScore, indexOf, search, searchKey, wordScore, type Entry} from './search.ts';
import {createToaster} from './toasts.ts';
import {createSetting} from './value.ts';
import {settingsTitle} from './tab-title.ts';

const everything: Capabilities = {isEligible: true, hasMiniPopup: true, experiments: ALL_ON};
const labels = (capabilities: Capabilities) => menuFor(capabilities).map(section => [section.heading, section.items.map(item => item.label)]);

test('an address names its page; the short forms redirect under the account, and no page is General', () => {
  assert.deepEqual(addressOf('#/settings/notifications', '9'), {redirect: '#/u/9/settings/notifications'});
  assert.deepEqual(addressOf('#/u/4/settings/notifications', '9'), {page: 'notifications', query: new URLSearchParams()});
  assert.deepEqual(addressOf('#/u/4/settings/appearance', '9'), {page: 'appearance', query: new URLSearchParams()});
  assert.deepEqual(addressOf('#/u/4/settings/plugins/skills/abc', '9'), {page: 'plugins/skills/abc', query: new URLSearchParams()});
  assert.deepEqual(addressOf('#/settings', '9'), {redirect: '#/u/9/settings/general'});
  assert.deepEqual(addressOf('#/settings/shortcuts?focusField=New+tab', '9'), {redirect: '#/u/9/settings/shortcuts?focusField=New+tab'});
  assert.deepEqual(addressOf('#/u/4/settings', '9'), {redirect: '#/u/4/settings/general'});
  assert.deepEqual(addressOf('', '9'), {redirect: '#/u/9/settings/general'});
  const archived = addressOf('#/u/4/settings/archived-chats?page=3', '9');
  assert.equal('page' in archived && archived.query.get('page'), '3');
  assert.equal(hashOf('4', 'archived-chats', {page: '2'}), '#/u/4/settings/archived-chats?page=2');
});

test("a move to another account's address is a new page, not a redraw: Delete account lands on the next account", () => {
  assert.deepEqual(
    [movesAccount('#/u/5/settings/account', '4'), movesAccount('#/u/4/settings/general', '4'), movesAccount('#/u/4', '4'), movesAccount('#/settings/model', '4'), movesAccount('', '4')],
    [true, false, false, false, false],
  );
});

test('the menu lists its items in order, and hides the gated ones', () => {
  assert.deepEqual(labels(everything), [
    [undefined, ['General', 'Account']],
    ['Browser', ['Privacy & Security', 'Notifications', 'Browser engine', 'Extensions']],
    ['Customize', ['Appearance', 'Widgets', 'Shortcuts', 'Mini popup', 'Lasso']],
    ['Workspace', ['Spaces', 'Shared', 'Live folders', 'Projects']],
    ['Agent', ['Your agent', 'Models', 'Voice', 'Memory', 'Skills & MCPs', 'Permissions', 'Computer Use', 'Context Awareness']],
    ['Automations', ['Routines', 'Playbooks', 'Channels']],
    ['Activity', ['Recordings', 'Archived chats', 'Statistics']],
    ['Advanced', ['Developers', 'Experiments']],
    ['Help', ['Docs', 'Community']],
  ]);
  const plain = labels({isEligible: false, hasMiniPopup: false}).flatMap(([, items]) => items);
  assert.deepEqual(['Mini popup'].filter(label => plain.includes(label)), []);
  const olderBrowser = {...everything, hasSiteEngine: false};
  assert.equal(labels(olderBrowser).flat().flat().includes('Browser engine'), false);
  assert.ok(hiddenPages(olderBrowser).includes('experiments/webkit'));
  assert.equal(plain.includes('Experiments'), true, 'Experiments is always shown in the sidebar');
  assert.deepEqual(hiddenPages({isEligible: false, hasMiniPopup: true, experiments: ALL_ON}), ['communication', 'experiments/detect-tools', 'experiments/live-tab']);
  assert.deepEqual([...hiddenSections({isEligible: false, hasMiniPopup: true, experiments: ALL_ON}).entries()], [['experiments', ['Internal']]]);
  assert.deepEqual([...hiddenSections({isEligible: false, hasMiniPopup: false, experiments: undefined}).entries()], [['experiments', ['Slipstream by Aux', 'Browser', 'Internal']]]);
});

test('moved routes and moved focusField deep links redirect permanently while preserving query parameters', () => {
  // Moved pages
  assert.deepEqual(addressOf('#/u/4/settings/experimental', '9'), {redirect: '#/u/4/settings/experiments'});
  assert.deepEqual(addressOf('#/settings/experimental?foo=1', '9'), {redirect: '#/u/9/settings/experiments?foo=1'});
  assert.deepEqual(addressOf('#/u/4/settings/experimental/detect-tools', '9'), {redirect: '#/u/4/settings/experiments/detect-tools'});
  assert.deepEqual(addressOf('#/u/4/settings/memories/context-awareness?from=menu', '9'), {redirect: '#/u/4/settings/experiments/context-awareness?from=menu'});
  assert.deepEqual(addressOf('#/u/4/privacy', '9'), {redirect: '#/u/4/settings/privacy'});
  // Moved fields / renamed sections
  assert.deepEqual(addressOf('#/u/4/settings/general?focusField=Preferences', '9'), {redirect: '#/u/4/settings/general?focusField=Search+%26+tabs'});
  assert.deepEqual(addressOf('#/u/4/settings/general?focusField=Developer+mode', '9'), {redirect: '#/u/4/settings/developers?focusField=Developer+mode'});
  assert.deepEqual(addressOf('#/u/4/settings/general?focusField=Extensions', '9'), {redirect: '#/u/4/settings/developers?focusField=Extensions'});
  assert.deepEqual(addressOf('#/u/4/settings/agents?focusField=Permissions', '9'), {redirect: '#/u/4/settings/permissions?focusField=Access'});
  for (const field of ['Access', 'Actions', 'Remember last choice', 'Sandbox', 'Enable sandbox', 'File permissions', 'Can view', 'Can edit', 'Tool permissions', 'Allow', 'Ask', 'Deny', 'Don’t ask again', "Don't ask again", 'Allowed in a chat', 'Actions a chat repeats without asking']) {
    const encoded = encodeURIComponent(field);
    assert.deepEqual(addressOf(`#/u/4/settings/agents?focusField=${encoded}`, '9'), {redirect: `#/u/4/settings/permissions?focusField=${encoded}`}, field);
  }
  for (const field of ['Computer Use', 'Background browsing', 'Clean up agent tabs', 'Work in Mac apps', 'macOS permissions', 'Allowed apps', 'When an agent needs you', 'Animate clicks', 'Messages access']) {
    const encoded = encodeURIComponent(field);
    assert.deepEqual(addressOf(`#/u/4/settings/agents?focusField=${encoded}`, '9'), {redirect: `#/u/4/settings/computer-use?focusField=${encoded}`}, field);
  }
  assert.deepEqual(addressOf('#/u/4/settings/agents?focusField=Agent+runtime', '9'), {redirect: '#/u/4/settings/developers?focusField=Agent+runtime'});
  assert.deepEqual(addressOf('#/u/4/settings/agents?focusField=Current+version', '9'), {redirect: '#/u/4/settings/developers?focusField=Current+version'});
  assert.deepEqual(addressOf('#/u/4/settings/memories/settings?focusField=Playbooks', '9'), {redirect: '#/u/4/settings/experiments/playbooks?focusField=Playbooks'});
  assert.deepEqual(addressOf('#/u/4/settings/memories/settings?focusField=Teach+a+fast+action', '9'), {redirect: '#/u/4/settings/experiments/playbooks?focusField=Teach+a+fast+action'});
  assert.deepEqual(addressOf('#/u/4/settings/developers?focusField=Skill+%26+MCP', '9'), {redirect: '#/u/4/settings/developers?focusField=Aux+for+other+agents'});
  // Short form also redirects cleanly in one step
  assert.deepEqual(addressOf('#/settings/agents?focusField=Sandbox&extra=1', '9'), {redirect: '#/u/9/settings/permissions?focusField=Sandbox&extra=1'});
});

test('Settings preserves links to moved project tools, including focus and filters', () => {
  assert.deepEqual(addressOf('#/settings/developers?focusField=Trust+project+tools&project=a', '9'), {redirect: '#/u/9/settings/plugins/skills?focusField=Trust+project+tools&project=a'});
  assert.deepEqual(addressOf('#/u/4/settings/developers?focusField=Coding+CLI+MCP+servers', '9'), {redirect: '#/u/4/settings/plugins/mcps?focusField=Coding+CLI+MCP+servers'});
});

test('WebKit management accepts a warning link and is directly searchable by browser engine', () => {
  const path = 'experiments/webkit?site=http%3A%2F%2Flocalhost%3A8080';
  assert.deepEqual(addressOf('#/settings/' + path, '9'), {redirect: '#/u/9/settings/' + path});
  assert.deepEqual(addressOf('#/u/9/settings/' + path, '9'), {page: 'experiments/webkit', query: new URLSearchParams({site: 'http://localhost:8080'})});
  assert.equal(currentItem('experiments/webkit'), 'webkit');
  assert.equal(search(indexOf(PAGES), 'browser engine')[0]?.page, 'experiments/webkit');
});

test('Experiments is always in the menu; its gated sections and subpages follow capabilities in search', () => {
  assert.deepEqual(hiddenPages({...everything, experiments: undefined}), []);
  const noBrowserSwitches = indexOf(PAGES, hiddenPages({...everything, experiments: undefined}), hiddenSections({...everything, experiments: undefined}));
  assert.equal(search(noBrowserSwitches, 'slipstream')[0]?.page, 'experiments');
  const withoutMini = {...everything, hasMiniPopup: false};
  assert.equal(search(indexOf(PAGES, hiddenPages(withoutMini), hiddenSections(withoutMini)), 'slipstream').length, 0);
  assert.equal(search(noBrowserSwitches, 'ghost tabs').length, 0, 'Browser section hidden from search when browser has no switches');
  assert.ok(search(noBrowserSwitches, 'context awareness').some(entry => entry.page === 'experiments/context-awareness'), 'Agent experiments remain searchable');
  const notEligible = {isEligible: false, hasMiniPopup: true, experiments: ALL_ON};
  const plainIndex = indexOf(PAGES, hiddenPages(notEligible), hiddenSections(notEligible));
  assert.equal(search(plainIndex, 'kakaotalk').length, 0, 'Internal section omitted for non-eligible accounts');
  assert.equal(search(plainIndex, 'communications').length, 0, 'Communications page omitted for non-eligible accounts');
  const liveFoldersOff = {...everything, experiments: {...ALL_ON, liveFolders: false}};
  assert.deepEqual(hiddenPages(liveFoldersOff), ['live-folders']);
  const found = search(indexOf(PAGES, hiddenPages(liveFoldersOff), hiddenSections(liveFoldersOff)), 'github token');
  assert.deepEqual([found.some(entry => entry.page === 'live-folders'), search(indexOf(PAGES), 'github token').some(entry => entry.page === 'live-folders')], [false, true]);
  // The Experiments page is found by what each switch does.
  assert.deepEqual(search(indexOf(PAGES), 'smart copy').filter(entry => entry.page === 'experiments').map(entry => entry.title), ['Pop Out and Smart Copy']);
});

test('the current item: the child under Memory and never the parent, Skills & MCPs on its tabs, Experiments on its subpages', () => {
  assert.deepEqual(
    ['general', 'memories/files', 'memories/files/notes.md', 'memories/settings', 'plugins/skills', 'plugins/mcps/x', 'routines/r1', 'experiments/context-awareness', 'experiments/playbooks', 'experiments/live-tab', 'live-folders', 'communication', 'nowhere'].map(currentItem),
    ['general', 'memories/files', 'memories/files', 'memories/settings', 'plugins', 'plugins', 'routines', 'context-awareness', 'playbooks', 'experiments', 'live-folders', 'experiments', undefined],
  );
  assert.deepEqual(['appearance/advanced', 'agents/x', 'routines/r1/edit'].map(currentItem), [undefined, undefined, 'routines']);
  assert.deepEqual(['memories/histories', 'memories', 'experiments/context-awareness', 'general', 'memories-x'].map(isMemoryOpen), [true, true, false, false, false]);
  assert.deepEqual(['experiments', 'experiments/live-tab', 'experiments/detect-tools', 'memories/files', 'memories/histories/a', 'memories/settings', 'routines', 'routines/r1', 'plugins/skills', 'plugins/skills/s1', 'general'].map(fillsPanel), [false, true, true, true, true, false, false, true, false, true, false]);
});

test('a word’s score against a text follows the table', () => {
  assert.deepEqual(
    [wordScore('theme', 'Theme'), wordScore('tab', 'New tab mode'), wordScore('the', 'Theme'), wordScore('the', 'Themes are many and long words here'), wordScore('mo', 'New tab mode'), wordScore('ab', 'New tab mode'), wordScore('zzz', 'Theme'), wordScore('cafe', 'Café')],
    [120, 105, 90 - 0.25 * 2, 90 - 0.25 * 20, 80, 65 - 0.5 * 5, 0, 120],
  );
});

test('an entry takes each word’s best weighted text, and needs every word', () => {
  const field: Entry = {kind: 'field', page: 'general', pageTitle: 'General', section: 'Browser', title: 'Browser', terms: ['update', 'check for updates']};
  assert.equal(entryScore(field, ['browser']), 360);
  assert.equal(entryScore(field, ['update']), 240, 'a search term counts double');
  assert.equal(entryScore(field, ['general']), 180, 'the page’s title counts one and a half');
  assert.equal(entryScore(field, ['browser', 'update']), 600);
  assert.equal(entryScore(field, ['browser', 'nothing']), 0);
  assert.equal(entryScore({kind: 'page', page: 'general', title: 'General'}, ['general']), 360);
});

test('search orders by score with ties in index order, shows twelve, and leaves gated pages out', () => {
  const index = indexOf(PAGES);
  assert.deepEqual(search(index, '   '), []);
  assert.equal(search(index, 'appearance')[0]?.page, 'appearance');
  assert.equal(search(index, 'check for updates')[0]?.title, 'Browser');
  assert.equal(search(index, 'e').length, 12, 'more than twelve match; twelve are shown');
  assert.equal(search(index, 'ZOOM level')[0]?.title, 'Zoom level');
  assert.deepEqual(search(indexOf(PAGES, ['mini-popup']), 'mini popup').filter(entry => entry.page === 'mini-popup'), []);
  assert.ok(search(index, 'mini popup').some(entry => entry.page === 'mini-popup'));
});

test('an exact menu label wins over aliases and the previous category of a moved page', () => {
  const index = indexOf(PAGES);
  for (const item of menuFor(everything).flatMap(section => section.items).flatMap(item => [item, ...(item.children ?? [])])) {
    if (item.page) assert.equal(search(index, item.label)[0]?.page, item.page, item.label);
  }
});

test('Settings finds tasks, fields with section names and distinct plugin destinations', () => {
  const index = indexOf(PAGES);
  for (const query of ['transcribe', 'transcribe and record']) assert.equal(search(index, query)[0]?.page, 'recordings');
  assert.deepEqual(search(index, 'terminal font size').slice(0, 1).map(entry => [entry.page, entry.title]), [['developers', 'Font size']]);
  assert.deepEqual(search(index, 'plugins').filter(entry => entry.kind === 'page').map(entry => entry.title), ['Skills', 'Agents & Commands', 'MCPs']);
  assert.equal(search(index, 'extensions').filter(entry => entry.page === 'developers' && entry.title === 'Extensions').length, 1);
  for (const query of ['extensions', 'Firefox XPI', 'Safari extension', 'import extension', 'chrome web store']) {
    const match = search(index, query)[0];
    assert.equal(match?.kind === 'page' && match.href, 'chrome://extensions', query);
  }
  assert.equal(search(index, 'widgets')[0]?.page, 'experiments/widgets');
  assert.equal(search(index, 'WebKit')[0]?.page, 'experiments/webkit');
  assert.equal(search(index, 'MCPs')[0]?.page, 'plugins/mcps');
  assert.ok(search(index, 'Work').some(entry => entry.page === 'projects'));
  assert.ok(search(index, 'Tools').some(entry => entry.page === 'lasso'));
  assert.equal(search(index, 'automations').some(entry => entry.page === 'routines'), true);
});

test('the rows 758 added are found, and a section of per-item rows by what is done in it', () => {
  const index = indexOf(PAGES);
  const first = (query: string) => {
    const [entry] = search(index, query);
    return entry && [entry.page, entry.title];
  };
  assert.deepEqual(first('web app previews'), ['appearance', 'Web app previews']);
  assert.deepEqual(first('calendars by address'), ['appearance', 'Calendars by Address']);
  assert.deepEqual(first('install as app'), ['general', 'Apps']);
  assert.deepEqual(first('stop sharing'), ['shared', 'Shared by you']);
  assert.deepEqual(first('stop following'), ['shared', 'Following']);
  assert.deepEqual(first('rss'), ['live-folders', 'Folders']);
  assert.deepEqual(first('github token'), ['live-folders', 'GitHub']);
  assert.deepEqual(first('sync this space'), ['spaces', 'Sync']);
  assert.deepEqual(first('export spaces'), ['spaces', 'Export Spaces']);
  assert.deepEqual(first('openmono'), ['developers', 'Font']);
  // New & renamed pages, previously unindexed rows, and synonym terms
  assert.ok(search(index, 'plugins').some(entry => entry.page === 'plugins/skills'), 'old term plugins finds Skills & MCPs');
  assert.ok(search(index, 'security').some(entry => entry.page === 'privacy'), 'security finds Privacy & Security');
  assert.ok(search(index, 'sandbox').some(entry => entry.page === 'permissions'), 'sandbox finds Permissions');
  assert.ok(search(index, 'ocr').some(entry => entry.page === 'experiments/context-awareness'), 'ocr finds Context Awareness');
  assert.deepEqual(first('suggest next prompt'), ['agents', 'Suggest next prompt']);
  assert.deepEqual(first('screen reader announcements'), ['agents', 'Screen reader announcements']);
  assert.deepEqual(first('allowed apps'), ['computer-use', 'Allowed apps']);
  assert.deepEqual(first('animate clicks'), ['computer-use', 'Animate clicks']);
  assert.deepEqual(first('don’t ask again'), ['permissions', 'Don’t ask again']);
  assert.deepEqual(first('allowed in a chat'), ['permissions', 'Allowed in a chat']);
  assert.deepEqual(first('teach a fast action'), ['experiments/playbooks', 'Record a new fast action']);
  assert.deepEqual(first('ssh hosts'), ['projects', 'SSH hosts']);
  assert.deepEqual(first('daemon & renderer diagnostics'), ['developers', 'Daemon & renderer diagnostics']);
  assert.deepEqual(first('developer mode'), ['developers', 'Developer mode']);
  assert.deepEqual(first('agent runtime'), ['developers', 'Agent runtime']);
});

test('keys in the search field: arrows wrap, Enter opens, Escape clears and then leaves, nothing while composing', () => {
  const state = {query: 'ta', count: 3, selected: 2};
  const press = (key: string, more: Partial<typeof state> = {}, isComposing = false) => searchKey({key, isComposing}, {...state, ...more});
  assert.deepEqual([press('ArrowDown'), press('ArrowUp', {selected: 0}), press('Enter'), press('Escape'), press('Escape', {query: ''}), press('Enter', {}, true), press('ArrowDown', {count: 0}), press('a')], [{kind: 'select', index: 0}, {kind: 'select', index: 2}, {kind: 'open'}, {kind: 'clear'}, {kind: 'leave'}, undefined, undefined, undefined]);
});

test('the rail shows from two sections at 1000, and follows the scroll by the 41 px rule', () => {
  assert.deepEqual([showsRail(2, 1000), showsRail(1, 1200), showsRail(3, 999)], [true, false, false]);
  assert.deepEqual([currentSection([120, 600, 900], false), currentSection([-300, 41, 500], false), currentSection([-300, 42, 500], false), currentSection([-900, -200, 300], true), currentSection([-300, 41, 500], false, 2)], [0, 1, 0, 2, 2]);
});

const settle = () => new Promise(resolve => setImmediate(resolve));

test('a daemon setting is written whole; the reply replaces the cache, warnings are toasts, and the key is pending meanwhile', async () => {
  const calls: unknown[] = [];
  let answer!: (reply: unknown) => void;
  const daemon = {binding: async () => ({accountId: 4}), query: async () => ({memory: {enabled: true}, timezone: 'UTC'}), mutate: (path: string, input: object) => (calls.push([path, input]), new Promise(resolve => (answer = resolve)))} as unknown as Daemon;
  const toaster = createToaster();
  const store = createDaemonSettings(daemon, toaster);
  await store.load();
  const saving = store.set('memory', {enabled: false});
  await settle();
  assert.deepEqual([[...store.pending.get()], store.settings.get()?.memory], [['memory'], {enabled: true}], 'the cached value shows until the reply');
  answer({settings: {memory: {enabled: false}, timezone: 'UTC'}, warnings: ['Index will rebuild.']});
  await saving;
  assert.deepEqual([calls, store.settings.get(), [...store.pending.get()], toaster.toasts.get().map(toast => [toast.kind, toast.title])], [[['settings.set', {accountId: 4, key: 'memory', value: {enabled: false}}]], {memory: {enabled: false}, timezone: 'UTC'}, [], [['warning', 'Index will rebuild.']]]);
});

test('a key stays pending until its last write answers, not its first (SET-403)', async () => {
  const answers: ((reply: unknown) => void)[] = [];
  const daemon = {binding: async () => ({accountId: 4}), query: async () => ({}), mutate: () => new Promise(resolve => answers.push(resolve))} as unknown as Daemon;
  const store = createDaemonSettings(daemon, createToaster());
  const writes = [store.patch('lasso', {hotkey: 'a'}), store.patch('lasso', {hotkey: 'b'})];
  await settle();
  answers.shift()!({settings: {lasso: {hotkey: 'a'}}});
  await writes[0];
  assert.deepEqual([...store.pending.get()], ['lasso']);
  answers.shift()!({settings: {lasso: {hotkey: 'b'}}});
  await writes[1];
  assert.equal(store.pending.get().size, 0);
});

test('a failed daemon write changes nothing and shows the daemon’s message', async () => {
  const daemon = {binding: async () => ({accountId: 4}), query: async () => ({timezone: 'UTC'}), mutate: async () => Promise.reject(new Error('Not allowed.'))} as unknown as Daemon;
  const toaster = createToaster();
  const store = createDaemonSettings(daemon, toaster);
  await store.load();
  await store.set('timezone', 'CET');
  assert.deepEqual([store.settings.get(), toaster.toasts.get().map(toast => [toast.kind, toast.title]), store.pending.get().size], [{timezone: 'UTC'}, [['error', 'Not allowed.']], 0]);
});

test('an object setting is written as its changed fields; a read that began before a write’s reply is not shown, and is read again (SET-1)', async () => {
  const calls: unknown[] = [];
  let stored: Record<string, unknown> = {experimental: {sync: true}};
  const reads: ((value: unknown) => void)[] = [];
  const daemon = {
    binding: async () => ({accountId: 4}),
    // Each read answers with what is stored when the test lets it answer, which may be before a write that came first.
    query: () => new Promise(resolve => reads.push(resolve)),
    mutate: async (path: string, input: {patch: object}) => (calls.push([path, input]), {settings: (stored = {experimental: {...stored.experimental as object, ...input.patch}})}),
  } as unknown as Daemon;
  const store = createDaemonSettings(daemon, createToaster());
  const first = store.load();
  await settle();
  reads.shift()!({experimental: {sync: true}});
  await first;
  const stale = store.load();
  await settle();
  await store.patch('experimental', {promptSuggestions: true});
  reads.shift()!({experimental: {sync: true}});
  await stale;
  await settle();
  assert.deepEqual([calls, store.settings.get()], [[['settings.patch', {accountId: 4, key: 'experimental', patch: {promptSuggestions: true}}]], {experimental: {sync: true, promptSuggestions: true}}], 'the older read is not shown');
  assert.equal(reads.length, 1, 'and is asked again');
  reads.shift()!(stored);
  await settle();
  assert.deepEqual(store.settings.get(), {experimental: {sync: true, promptSuggestions: true}});
});

test('settings:changed for this account reads the settings again, as does each confirmed connection (the first covers a change before it); another account’s does not', async () => {
  let listener: ((event: {name: string; data: Record<string, unknown>}) => void) | undefined, connected: (() => void) | undefined, patterns: readonly string[] = [];
  const subscribe = ((names, onEvent, _onReconnected, onConnected) => ((patterns = names), (listener = onEvent), (connected = onConnected), () => {})) as Subscribe;
  let reads = 0;
  const daemon = {binding: async () => ({accountId: 4}), query: async () => ({memory: {enabled: ++reads > 1}})} as unknown as Daemon;
  const store = createDaemonSettings(daemon, createToaster(), undefined, subscribe);
  assert.equal(listener, undefined, 'nothing is watched before the settings are read');
  await store.load();
  assert.deepEqual(patterns, ['settings:changed']);
  // A change made after that read but before the stream confirmed the subscription sent no event this page heard.
  connected!();
  await settle();
  assert.equal(reads, 2, 'the first confirmation reads again');
  listener!({name: 'settings:changed', data: {accountId: 9, key: 'memory'}});
  await settle();
  assert.equal(reads, 2);
  listener!({name: 'settings:changed', data: {accountId: 4, key: 'memory'}});
  await settle();
  connected!();
  await settle();
  assert.deepEqual([reads, store.settings.get()], [4, {memory: {enabled: true}}]);
});

test('Lasso settings publish the daemon-confirmed value for the bound account', async () => {
  const cached: unknown[] = [];
  const daemon = {
    binding: async () => ({accountId: 7}),
    query: async () => ({lasso: {hotkey: 'Alt'}}),
    mutate: async () => ({settings: {lasso: {hotkey: 'Shift'}}}),
  } as unknown as Daemon;
  const store = createDaemonSettings(daemon, createToaster(), async (accountId, settings) => void cached.push([accountId, settings]));
  await store.load();
  await store.set('lasso', {hotkey: 'Shift'});
  await store.set('other', 'value');
  assert.deepEqual(cached, [[7, {hotkey: 'Alt'}], [7, {hotkey: 'Shift'}]]);
});

test('a browser setting shows its new value once saved, is saving meanwhile, and keeps the old one on failure', async () => {
  let stored = false;
  let fail: Error | undefined;
  const toaster = createToaster();
  const setting = createSetting({read: async () => stored, write: async (next: boolean) => (fail ? Promise.reject(fail) : void (stored = next)), toaster, failure: 'Could not update spell check.'});
  assert.deepEqual(setting.state.get(), {value: undefined, isLoaded: false, isSaving: false});
  await setting.load();
  const saving = setting.set(true);
  assert.deepEqual(setting.state.get(), {value: false, isLoaded: true, isSaving: true});
  await saving;
  assert.deepEqual(setting.state.get(), {value: true, isLoaded: true, isSaving: false});
  fail = new Error('');
  await setting.set(false);
  assert.deepEqual([setting.state.get().value, toaster.toasts.get().map(toast => toast.title)], [true, ['Could not update spell check.']]);
});

test('an older settings read cannot overwrite a newer read or a completed save', async () => {
  const reads: ((value: string) => void)[] = [];
  const setting = createSetting({read: () => new Promise<string>(resolve => reads.push(resolve)), write: async () => {}, toaster: createToaster()});
  const first = setting.load();
  const second = setting.load();
  reads[1]!('glass');
  await second;
  reads[0]!('standard');
  await first;
  assert.equal(setting.state.get().value, 'glass');
  const old = setting.load();
  await setting.set('capsule');
  reads[2]!('glass');
  await old;
  assert.equal(setting.state.get().value, 'capsule');
});

test('a setting that moves at once goes back on failure, with the error', async () => {
  const toaster = createToaster();
  const setting = createSetting({read: async () => false, write: async () => Promise.reject(new Error('Quit confirmation is managed.')), toaster, failure: 'Could not update this setting.', movesAtOnce: true});
  await setting.load();
  const saving = setting.set(true);
  assert.equal(setting.state.get().value, true);
  await saving;
  assert.deepEqual([setting.state.get(), toaster.toasts.get().map(toast => toast.title)], [{value: false, isLoaded: true, isSaving: false}, ['Quit confirmation is managed.']]);
});

test("the tab title includes the page name, the › set wide apart", () => {
  const wide = (...segments: string[]) => segments.join('  ›  ');
  assert.deepEqual(
    [settingsTitle('general', 'General'), settingsTitle('memories/histories', 'History'), settingsTitle('plugins/skills', 'Skills & MCPs'), settingsTitle('plugins/skills/x', undefined, 'Brand voice'), settingsTitle('experiments/detect-tools', 'Detect tools'), settingsTitle('experiments/live-tab', 'Live tab'), settingsTitle('experiments/playbooks', 'Playbooks'), settingsTitle('unknown', undefined)],
    [wide('Settings', 'General'), wide('Settings', 'Memory'), wide('Settings', 'Skills & MCPs', 'Skills'), wide('Settings', 'Skills & MCPs', 'Brand voice'), wide('Settings', 'Experiments', 'Detect tools'), wide('Settings', 'Experiments', 'Live tab'), wide('Settings', 'Playbooks'), 'Settings'],
  );
});

test('PAGE_TITLES matches every page and title in definitions.ts', () => {
  assert.deepEqual(
    PAGE_TITLES,
    Object.fromEntries(PAGES.map(page => [page.page, page.title])),
  );
});
