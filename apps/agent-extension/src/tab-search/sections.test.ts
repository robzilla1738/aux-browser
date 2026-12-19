import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {CommandContext, Mode} from './context.ts';
import {buildSections, opensAddress, type Sources} from './sections.ts';
import {siteIndex} from './sites.ts';
import {neutralLedger} from '../search/ledger.ts';
import {translator} from './strings.ts';
import type {Item} from './items.ts';
import type {NativeSession} from '../continue/native-sessions.ts';

const english = translator(() => '');
const SELF = 'auxextensionid';
const NOW = Date.UTC(2026, 10, 12, 15);

const context = (mode: Mode, more: Partial<CommandContext> = {}): CommandContext => ({
  success: true,
  paletteDocumentId: 'doc',
  mode,
  generation: 'g1',
  nativeInput: {active: false},
  windowId: 1,
  incognito: false,
  activeTabId: 10,
  activeUrl: 'https://active.example/',
  pictureInPicture: {active: false, available: true},
  developer: {success: true, developerMode: false, devToolsAvailable: true},
  commands: [
    {id: 'ask-aux', commandId: 1, title: 'Ask Aux', enabled: true, shortcut: '⌘J'},
    {id: 'split', commandId: 34132, title: 'Split view', enabled: true},
    {id: 'off', commandId: 3, title: 'Disabled', enabled: false},
  ],
  windowTabIds: [10, 11, 12],
  ...more,
});

const organization = {
  ownerGeneration: 'o1',
  revision: '7',
  activeSpaceId: 'home',
  spaces: [
    {id: 'home', title: 'Home', order: '1'},
    {id: 'work', title: 'Work', order: '10', icon: '💼'},
    {id: 'play', title: 'Play', order: '9'},
  ],
  tabs: [
    {id: 'L10', title: 'Active', url: 'https://active.example/', spaceId: 'home', pinned: false, nativeTabId: 10},
    {id: 'L11', title: 'https://www.docs.example/a', url: 'https://www.docs.example/a', spaceId: 'home', pinned: false, nativeTabId: 11},
    {id: 'L20', title: 'Settings', url: 'chrome://settings/', spaceId: 'home', pinned: true},
  ],
};

const sources = (more: Partial<Sources> = {}): Sources => ({
  context: undefined,
  tabs: [
    {id: 10, windowId: 1, title: 'Active', url: 'https://active.example/'},
    {id: 11, windowId: 1, title: 'Docs', url: 'https://www.docs.example/a'},
    {id: 12, windowId: 1, title: '', url: 'https://plain.example/'},
    {id: 30, windowId: 2, title: 'Other window', url: 'https://other.example/'},
    {id: 31, windowId: 1, title: 'Internal', url: 'chrome://settings/'},
    {id: 32, windowId: 1, title: 'Chat', url: `chrome-extension://${SELF}/main.html#/u/1/tasks/a`},
  ],
  closed: [
    {lastModified: NOW / 1000 - 180, tab: {windowId: 1, sessionId: 's1', title: 'Closed', url: 'https://closed.example/'}},
    {lastModified: NOW / 1000 - 600, tab: {windowId: 1, sessionId: 's2', title: 'Closed again', url: 'https://closed.example/'}},
    {lastModified: NOW / 1000 - 900, window: {tabs: [{windowId: 3, sessionId: 's3', url: 'chrome://newtab/'}, {windowId: 3, sessionId: 's4', title: 'From a window', url: 'https://window.example/'}]}},
  ],
  extensions: [
    {id: 'b', name: 'Beta blocker', shortName: 'Beta', description: 'Blocks', enabled: true, mayDisable: true, type: 'extension', icons: [{size: 16, url: 'b16'}, {size: 48, url: 'b48'}]},
    {id: 'a', name: 'Alpha app', shortName: 'Alpha', description: 'An app that blocks', enabled: true, mayDisable: true, type: 'hosted_app'},
    {id: 't', name: 'Block theme', shortName: 'Theme', description: '', enabled: true, mayDisable: true, type: 'theme'},
    {id: 'p', name: 'Policy block', shortName: 'Policy', description: '', enabled: true, mayDisable: false, type: 'extension'},
    {id: 'd', name: 'Disabled block', shortName: 'Off', description: '', enabled: false, mayDisable: true, type: 'extension'},
    {id: SELF, name: 'Aux block', shortName: 'Aux', description: '', enabled: true, mayDisable: true, type: 'extension'},
  ],
  bookmarks: [],
  history: [],
  chats: undefined,
  extensionId: SELF,
  now: NOW,
  ...more,
});

const ids = (query: string, given: Sources) => buildSections(query, given, english).map(section => section.id);
const section = (id: string, query: string, given: Sources) => buildSections(query, given, english).find(found => found.id === id)?.items ?? [];

test('without a context only the browser sections show, unfiltered by window', () => {
  assert.deepEqual(ids('', sources()), ['open-tabs', 'recently-closed']);
  assert.deepEqual(section('open-tabs', 'e', sources()).map(item => item.title), ['Active', 'Docs', 'https://plain.example/', 'Other window', 'Chat']);
});

test('an open tab’s icon is the browser’s own for its page, or bytes the tab carries; never a site’s address', () => {
  const store = (url: string) => `chrome-extension://${SELF}/_favicon/?pageUrl=${encodeURIComponent(url)}&size=32`;
  const tabs = [
    {id: 10, windowId: 1, title: 'Remote', url: 'https://active.example/', favIconUrl: 'https://tracker.example/icon.png?who=me'},
    {id: 11, windowId: 1, title: 'Held', url: 'https://www.docs.example/a', favIconUrl: 'data:image/png;base64,AAAA'},
    {id: 12, windowId: 1, title: 'Own page', url: `chrome-extension://${SELF}/main.html#/u/1/tasks/a`, favIconUrl: `chrome-extension://${SELF}/icons/favicon-light.png`},
    {id: 13, windowId: 1, title: 'Own page, no icon', url: `chrome-extension://${SELF}/main.html#/u/1/tasks/b`},
  ];
  assert.deepEqual(section('open-tabs', 'e', sources({tabs})).map(item => item.faviconUrl), [store('https://active.example/'), 'data:image/png;base64,AAAA', `chrome-extension://${SELF}/icons/favicon-light.png`, undefined]);
});

test('each mode shows its sections in order, with and without a query', () => {
  const given = (mode: Mode) => sources({context: context(mode, {organization})});
  const browser = ['open-tabs', 'recently-closed'];
  assert.deepEqual(ids('', given('tabs')), ['aux-logical-tabs', 'aux-spaces', ...browser]);
  // Nothing typed in a new tab or the address: Spotlight's short list.
  assert.deepEqual(ids('', given('navigate')), ['aux-scopes']);
  // One untitled section, the blank tab leading the scopes, so the rows sit evenly spaced.
  assert.deepEqual(ids('', given('new-tab')), ['aux-scopes']);
  assert.deepEqual(section('aux-scopes', '', given('new-tab')).map(item => item.id), ['aux-new-blank-tab', 'aux-scope:tabs', 'aux-scope:history', 'aux-scope:bookmarks', 'aux-scope:chats', 'aux-scope:actions', 'aux-scope:sessions']);
  assert.deepEqual(section('aux-scopes', '', given('navigate')).map(item => item.kind), Array(6).fill('aux-scope'));
  assert.deepEqual(ids('', given('commands')), ['aux-file-entry', 'aux-developer', 'aux-media', 'aux-audio-brain', 'aux-commands', 'aux-new-blank-tab', 'aux-logical-tabs', 'aux-spaces', ...browser, 'aux-settings']);
  assert.deepEqual(ids('set', given('tabs')), ['aux-logical-tabs']);
  assert.deepEqual(ids('set', given('navigate')), ['aux-navigation', 'aux-logical-tabs', 'aux-ask-query']);
  assert.deepEqual(ids('set', given('new-tab')), ['aux-navigation', 'aux-logical-tabs', 'aux-ask-query']);
  assert.deepEqual(ids('set', given('commands')), ['aux-navigation', 'aux-logical-tabs', 'aux-ask-query', 'aux-settings']);
  assert.deepEqual(ids('ask', given('new-tab')), ['aux-navigation', 'aux-ask-query', 'aux-commands']);
});

test('the empty list offers the scopes in ⌘1 to ⌘6 order, untitled', () => {
  const [scopes] = buildSections('', sources({context: context('navigate', {organization})}), english);
  assert.equal(scopes?.title, undefined);
  assert.deepEqual(
    scopes?.items.map(item => [item.title, item.hint]),
    [['Tabs', '⌘1'], ['History', '⌘2'], ['Bookmarks', '⌘3'], ['Chats', '⌘4'], ['Actions', '⌘5'], ['Other tools', '⌘6']],
  );
});

test('a scope lists the whole of its category and nothing else, with or without a query', () => {
  const given = (scope: Sources['scope'], mode: Mode = 'new-tab') =>
    sources({context: context(mode, {organization}), scope, history: [{id: 'h', title: 'Visited', url: 'https://visited.example/'}], bookmarks: [{id: 'b', title: 'Kept', url: 'https://kept.example/'}], chats: {accountId: 1, recent: ['a', 'b', 'c'].map(id => ({id, title: `Chat ${id}`, updatedAt: NOW})), found: []}});
  assert.deepEqual(ids('', given('tabs')), ['aux-logical-tabs', 'aux-spaces', 'open-tabs', 'recently-closed']);
  assert.deepEqual(ids('', given('history')), ['history']);
  assert.deepEqual(ids('', given('bookmarks')), ['bookmarks']);
  assert.deepEqual(ids('', given('chats')), ['chat']);
  // All of them, where the unscoped list shows two.
  assert.equal(section('chat', '', given('chats')).length, 3);
  assert.deepEqual(ids('', given('actions')), ['aux-file-entry', 'aux-developer', 'aux-media', 'aux-audio-brain', 'aux-commands', 'aux-settings']);
  assert.deepEqual(ids('set', given('tabs')), ['aux-logical-tabs']);
  assert.deepEqual(ids('ask', given('actions', 'tabs')), ['aux-commands']);
});

test('Other tools lists the sessions found, under Continue in Aux; Return continues one and ⌘Return opens the sheet on it', () => {
  const session = (key: string, more: Partial<NativeSession> = {}): NativeSession => ({key, tool: 'claude', nativeId: key, title: `Session ${key}`, cwd: '/Users/someone/code/atlas', folderKey: 'atlas', created: NOW - 60_000, lastActive: NOW - 60_000, turns: 4, state: 'none', ...more});
  const given = (scope: Sources['scope'], found: NativeSession[]) =>
    sources({context: context('commands', {organization}), scope, chats: {accountId: 4, recent: [], found: []}, sessions: {accountId: 4, found}});
  const found = [session('a', {branch: 'main'}), session('b', {tool: 'codex', state: 'openElsewhere', holder: 'Codex'}), session('c', {state: 'inAux', chatId: 'chat-c'})];
  assert.deepEqual(ids('', given('sessions', found)), ['aux-continue', 'native-sessions']);
  const [first, held, inAux] = section('native-sessions', '', given('sessions', found)) as Extract<Item, {kind: 'native-session'}>[];
  assert.deepEqual([first?.title, first?.subtitle, first?.actionLabel, first?.held], ['Session a', 'Claude Code · atlas · main', 'Continue', false]);
  assert.match(first!.previewUrl, /#\/u\/4\/tasks\/\?continue=1&folder=atlas&session=a$/);
  assert.deepEqual([held?.timeLabel, held?.held], ['Open in Codex', true]);
  assert.deepEqual([inAux?.timeLabel, inAux?.actionLabel, inAux?.chatUrl?.endsWith('#/u/4/tasks/chat-c')], ['In Aux', 'Open', true]);
  // Typed text narrows to the sessions found; the sheet's row stays for an empty field only.
  assert.deepEqual(ids('session', given('sessions', found)), ['native-sessions']);
  // Outside the scope, the sheet is one of the commands, offered once "continue" is typed; sessions aren't listed.
  const kinds = (query: string) => buildSections(query, given(undefined, found), english).flatMap(each => each.items.map(item => item.kind));
  assert.ok(kinds('continue').includes('aux-continue'));
  assert.ok(!kinds('continue').includes('native-session'));
  assert.ok(!kinds('tabs').includes('aux-continue'));
});

test('the Navigate row opens an address and searches for anything else', () => {
  const rule = Object.fromEntries(['example.com', 'localhost', 'localhost:3000', 'a b.com', 'what is 2+2', 'foo'].map(query => [query, opensAddress(query)]));
  assert.deepEqual(rule, {'example.com': true, localhost: true, 'localhost:3000': true, 'a b.com': false, 'what is 2+2': false, foo: false});
  const row = (mode: Mode, query: string) => section('aux-navigation', query, sources({context: context(mode)})).map(item => [item.subtitle, item.actionLabel]);
  assert.deepEqual(row('navigate', ' example.com '), [['Open in current tab', 'Open']]);
  assert.deepEqual(row('commands', 'example.com'), [['Open in new tab', 'Open']]);
  assert.deepEqual(row('commands', 'foo'), [['Search the web', 'Search']]);
  // An extension's page opens as it does from the address field (762: the host refused it before).
  assert.deepEqual(row('navigate', 'chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/popup.html'), [['Open in current tab', 'Open']]);
});

test('a familiar site leads navigation for a bare word and keeps the web search available', () => {
  const history = [{id: 'docs', title: 'GitHub Docs', url: 'https://github.com/docs'}, {id: 'site', title: 'GitHub', url: 'https://github.com/'}];
  const visited = sources({context: context('new-tab'), history});
  assert.deepEqual(section('aux-navigation', 'github', visited).map(item => [item.id, item.title]), [['history:site', 'GitHub'], ['aux-navigate', 'github']]);
  assert.deepEqual(section('history', 'github', visited).map(item => item.id), ['history:docs']);
  assert.deepEqual(section('aux-navigation', 'github.com', visited).map(item => item.id), ['aux-navigate']);
  assert.deepEqual(section('aux-navigation', 'git', {...visited, history: history.slice(0, 1)}).map(item => item.id), ['aux-navigate']);
});


test('repeated prefix choices promote a matching destination while explicit navigation and stale preferences win back the default', () => {
  const ledger = neutralLedger();
  const data = sources({context: context('new-tab'), tabs: [], bookmarks: [{id: 'picked', title: 'Expense reports', url: 'https://tools.example/expenses'}], ranking: {ledger}});
  const first = (query: string) => buildSections(query, data, english)[0]?.items[0]?.id;
  assert.equal(first('expe'), 'aux-navigate');
  ledger.items['bookmark:picked'] = {score: 3, updatedAt: NOW, count: 3};
  ledger.prefixes.expe = {'bookmark:picked': 3};
  assert.equal(first('expe'), 'bookmark:picked');
  assert.equal(first('example.com'), 'aux-navigate');
  data.now += 120 * 86_400_000;
  assert.equal(first('expe'), 'aux-navigate');
});

test('the site a typed prefix names leads Navigate with its address, the web search after it, even once ranking runs (4.2b)', () => {
  const sites = siteIndex([
    {url: 'https://github.com/', title: 'GitHub', visits: 30, typed: 8, lastVisit: NOW - 3_600_000},
    {url: 'https://github.com/omacom/omarchy/issues', title: 'Issues · omacom/omarchy', visits: 4, lastVisit: NOW},
  ]);
  const history = [{id: 'front', title: 'GitHub', url: 'https://github.com/', visitCount: 30, typedCount: 8}, {id: 'issues', title: 'Issues · omacom/omarchy', url: 'https://github.com/omacom/omarchy/issues', visitCount: 4}];
  const given = sources({context: context('new-tab', {commands: []}), sites, history, ranking: {ledger: undefined}});
  const listed = buildSections('gith', given, english);
  assert.equal(listed[0]?.id, 'aux-navigation');
  assert.deepEqual(listed[0]?.items.map(item => [item.kind, item.title, item.subtitle]), [['aux-site', 'GitHub', 'github.com'], ['aux-navigate', 'gith', 'Search the web']]);
  assert.deepEqual(listed[0]?.items[0], {...listed[0]?.items[0], url: 'https://github.com/', completion: 'github.com', actionLabel: 'Open'});
  assert.deepEqual(section('history', 'gith', given).map(item => item.id), ['history:issues'], 'the site is not listed again under History');
  // Part of the way into the domain is still the site, ahead of opening what was typed as an address.
  assert.deepEqual(section('aux-navigation', 'github.c', given).map(item => item.kind), ['aux-site', 'aux-navigate']);
  // Once Backspace takes the completion away, what was typed is searched first.
  assert.deepEqual(section('aux-navigation', 'gith', {...given, completionPrevented: true}).map(item => item.kind), ['aux-navigate', 'aux-site']);
  // ⌘K and a scope keep their own order.
  assert.equal(section('aux-navigation', 'gith', {...given, context: context('commands')}).some(item => item.kind === 'aux-site'), false);
});

test('a page is listed once: a closed page open again is a tab, and history gives way to tabs and bookmarks', () => {
  const tabs = [{id: 10, windowId: 1, title: 'Issues', url: 'https://github.com/omacom/omarchy/issues'}];
  const closed = [
    {lastModified: NOW / 1000 - 60, tab: {windowId: 1, sessionId: 'open', title: 'Issues', url: 'https://github.com/omacom/omarchy/issues'}},
    {lastModified: NOW / 1000 - 90, tab: {windowId: 1, sessionId: 'gone', title: 'Gone', url: 'https://gone.example/'}},
  ];
  const given = sources({
    context: context('new-tab', {windowTabIds: [10]}),
    tabs,
    closed,
    bookmarks: [{id: 'b', title: 'Kept page', url: 'https://kept.example/page'}],
    history: [
      {id: 'tab', title: 'Issues', url: 'https://github.com/omacom/omarchy/issues#top'},
      {id: 'kept', title: 'Kept page', url: 'https://kept.example/page/'},
      {id: 'other', title: 'Other page', url: 'https://other.example/page'},
    ],
  });
  assert.deepEqual(section('recently-closed', 'e', given).map(item => item.id), ['recently-closed:gone']);
  assert.deepEqual(section('history', 'page', given).map(item => item.id), ['history:other']);
  assert.deepEqual(section('bookmarks', 'page', given).map(item => item.id), ['bookmark:b']);
  // A scope lists the whole of its category.
  assert.deepEqual(section('history', 'page', {...given, scope: 'history'}).map(item => item.id), ['history:tab', 'history:kept', 'history:other']);
});

test('history found for a query leads with the sites the text begins, then the pages used most', () => {
  const history = [
    {id: 'once', title: 'Rust once', url: 'https://blog.example/rust', visitCount: 1, lastVisitTime: NOW},
    {id: 'often', title: 'Rust often', url: 'https://blog.example/rust-often', visitCount: 9, typedCount: 2, lastVisitTime: NOW},
    {id: 'site', title: 'The Rust language', url: 'https://www.rust-lang.org/learn', visitCount: 2, lastVisitTime: NOW},
  ];
  const given = sources({context: context('commands'), history});
  assert.deepEqual(section('history', 'rust', given).map(item => item.id), ['history:site', 'history:often', 'history:once']);
  assert.deepEqual(section('history', '', {...given, scope: 'history'}).map(item => item.id), ['history:once', 'history:often', 'history:site'], 'the History scope stays latest first');
});

test('with no model connected the Ask row opens Models, and the page questions that need one are left out', () => {
  const given = sources({context: context('new-tab', {contextActions: {pageAvailable: true, selectedAvailable: false, selectedCount: 0}}), hasModel: false});
  assert.deepEqual(section('aux-ask-query', 'plan a trip', given).map(item => [item.kind, item.title, item.subtitle, item.actionLabel, 'url' in item && item.url]), [
    ['aux-settings', 'Connect a model to ask Aux', 'Opens Settings › Models', 'Connect', 'aux-settings.html#/settings/model'],
  ]);
  assert.deepEqual(section('aux-context-actions', 'plan a trip', given), []);
  assert.equal(section('aux-ask-query', 'plan a trip', {...given, hasModel: undefined})[0]?.kind, 'aux-ask-query', 'until the daemon says, Ask stays');
});

test('multi-token queries match across a title and its address together', () => {
  const tabs = [{id: 40, windowId: 1, title: 'Pull requests', url: 'https://github.com/acme/web-app/pulls'}];
  const rows = section('open-tabs', 'github pulls', sources({tabs}));
  assert.deepEqual(rows.map(item => [item.id, item.title]), [['open-tab:40', 'Pull requests']]);
});

test('commands are the enabled ones, matched by title or id, with the split titles', () => {
  const given = sources({context: context('commands')});
  assert.deepEqual(section('aux-commands', '', given).map(item => [item.id, item.title, item.hint]), [['aux-command:ask-aux', 'Ask Aux', '⌘J'], ['aux-command:split', 'Split side by side', undefined]]);
  assert.deepEqual(section('aux-commands', 'ASK-', given).map(item => item.id), ['aux-command:ask-aux']);
});

test('page tools follow what the page allows and say when developer mode is on', () => {
  const developer = {success: true, developerMode: true, devToolsAvailable: false};
  assert.deepEqual(section('aux-developer', '', sources({context: context('commands', {developer})})).map(item => [item.kind, item.subtitle]), [
    ['aux-developer-extensions', 'Developer mode is on — load only extensions you trust'],
  ]);
  assert.deepEqual(ids('pip', sources({context: context('commands', {developer})})).includes('aux-media'), true);
  assert.deepEqual(section('aux-media', '', sources({context: context('commands', {pictureInPicture: {active: true, available: true}})})).map(item => item.title), ['Return video to tab']);
});

test('a tab is listed once: by its Space when it has a logical tab, else under Open Tabs, and never the active one', () => {
  const given = sources({context: context('tabs', {organization})});
  assert.deepEqual(section('aux-logical-tabs', '', given).map(item => [item.title, item.subtitle, item.faviconUrl !== undefined]), [
    ['https://www.docs.example/a', 'docs.example', true],
    ['Settings', 'aux://settings/', false],
  ]);
  assert.deepEqual(section('open-tabs', 'e', given).map(item => item.id), ['open-tab:12']);
});

test("another Space's tabs are not listed, so neither a row nor the named site can switch Space", () => {
  const elsewhere = {id: 'L50', title: 'GitHub', url: 'https://github.com/', spaceId: 'work', pinned: false, nativeTabId: 50};
  const global = {id: 'L51', title: 'Mail', url: 'https://mail.example/', spaceId: '', pinned: true};
  const given = (mode: Mode) => sources({context: context(mode, {organization: {...organization, tabs: [...organization.tabs, elsewhere, global]}})});
  assert.deepEqual(section('aux-logical-tabs', '', given('tabs')).map(item => item.id), ['aux-logical-tab:L11', 'aux-logical-tab:L20', 'aux-logical-tab:L51']);
  assert.equal(section('aux-navigation', 'github', given('new-tab')).some(item => item.id === 'aux-logical-tab:L50'), false);
});

test('without Spaces, Open Tabs is this window only', () => {
  const given = sources({context: context('tabs')});
  assert.deepEqual(section('open-tabs', 'e', given).map(item => item.id), ['open-tab:10', 'open-tab:11', 'open-tab:12']);
  assert.deepEqual(section('open-tabs', '', given).length, 2);
});

test('other Spaces are listed in their order, except in navigate mode', () => {
  const given = sources({context: context('tabs', {organization})});
  assert.deepEqual(section('aux-spaces', '', given).map(item => item.title), ['Play', 'Work']);
  assert.deepEqual(section('aux-spaces', 'wor', given).map(item => item.title), ['Work']);
});

test('recently closed keeps one row a URL, takes a closed window by its first web tab, and says when', () => {
  assert.deepEqual(section('recently-closed', 'e', sources()).map(item => [item.id, item.title, item.subtitle, item.timeLabel]), [
    ['recently-closed:s1', 'Closed', 'closed.example', '3 minutes ago'],
    ['recently-closed:s4', 'From a window', 'window.example', '15 minutes ago'],
  ]);
});

test('extensions show while searching: enabled, removable, not themes, not Aux, by name', () => {
  assert.deepEqual(section('extensions', 'block', sources()).map(item => [item.title, item.kind === 'extension' && item.isApp, item.faviconUrl]), [['Alpha app', true, undefined], ['Beta blocker', false, 'b48']]);
  assert.deepEqual(ids('', sources()).includes('extensions'), false);
});

test('bookmarks and history show web pages only, while searching, up to fifty', () => {
  const history = Array.from({length: 60}, (_, index) => ({id: `h${index}`, title: `Visit ${index}`, url: `https://visited.example/${index}/`, lastVisitTime: NOW - 3_600_000}));
  const bookmarks = [{id: 'b1', title: 'Folder'}, {id: 'b2', title: '', url: 'http://saved.example/x/'}, {id: 'b3', title: 'Flags', url: 'chrome://flags'}];
  const given = sources({bookmarks, history});
  assert.deepEqual(section('bookmarks', 'x', given).map(item => [item.title, item.subtitle]), [['http://saved.example/x/', 'saved.example/x']]);
  assert.deepEqual([section('history', 'x', given).length, section('history', 'x', given)[0]?.timeLabel], [50, 'an hour ago']);
  assert.deepEqual(ids('', given), ['open-tabs', 'recently-closed']);
});

test('Ask your agent carries the query as typed and needs the ask command', () => {
  assert.deepEqual(section('aux-ask-query', ' why ', sources({context: context('commands')})).map(item => item.kind === 'aux-ask-query' && item.text), [' why ']);
  assert.deepEqual(section('aux-ask-query', 'why', sources({context: context('commands', {commands: []})})), []);
  assert.deepEqual(section('aux-ask-query', 'why', sources({context: context('tabs')})), []);
});

test('settings rows match on their unseen search terms', () => {
  const given = sources({context: context('commands')});
  assert.deepEqual(section('aux-settings', '', given).length, 7);
  assert.deepEqual(section('aux-settings', 'hotkeys', given).map(item => [item.title, item.kind === 'aux-settings' && item.url]), [['Settings: Shortcuts', 'aux-settings.html#/settings/shortcuts']]);
  assert.deepEqual(section('aux-settings', 'safari', given).map(item => item.title), ['Import from another browser']);
});

test('Recent files is offered in commands mode, also for a query that names it', () => {
  const given = sources({context: context('commands')});
  assert.deepEqual(section('aux-file-entry', 'downl', given).map(item => [item.kind, item.title, item.actionLabel]), [['aux-files-open', 'Recent files', 'Open']]);
  assert.deepEqual([ids('files x', given).includes('aux-file-entry'), ids('', sources({context: context('tabs')})).includes('aux-file-entry')], [false, false]);
});

test('a sum or a conversion is answered, after the page tools and before the commands', () => {
  const given = sources({context: context('commands')});
  assert.deepEqual(section('aux-answer', ' 6 * 7 ', given).map(item => [item.title, item.subtitle, item.actionLabel, item.kind === 'aux-answer' && item.text]), [['42', '6 * 7', 'Copy', '42']]);
  assert.deepEqual(section('aux-answer', '5 km to mi', given).map(item => [item.title, item.subtitle]), [['3.106856 mi', '5 km']]);
  assert.deepEqual(ids('6 * 7', given), ['aux-answer', 'aux-navigation', 'aux-ask-query']);
  assert.deepEqual(ids('6 * 7', sources()), ['aux-answer', 'recently-closed'].slice(0, 1));
  assert.deepEqual(section('open-tabs', '', given).map(item => item.subtitle), ['active.example', 'docs.example']);
});

test('chats are the recent ones, or those the daemon found, and open in the account’s own page', () => {
  const chats = {accountId: 4, recent: [1, 2, 3].map(n => ({id: `r${n}`, title: `Recent ${n}`, updatedAt: NOW - 120_000})), found: [{id: 'a/b', title: ' ', updatedAt: NOW - 7_200_000}]};
  const recent = buildSections('', sources({chats}), english).find(found => found.id === 'chat');
  assert.deepEqual([recent?.title, recent?.items.map(item => [item.title, item.timeLabel, item.actionLabel])], ['Recent Chat', [['Recent 1', '2 minutes ago', undefined], ['Recent 2', '2 minutes ago', undefined]]]);
  const found = buildSections('anything', sources({chats}), english).find(section => section.id === 'chat');
  assert.deepEqual([found?.title, found?.items.map(item => [item.title, item.kind === 'chat' && item.url])], ['Chat', [['Untitled', `chrome-extension://${SELF}/aux-app.html#/u/4/tasks/a%2Fb`]]]);
  assert.deepEqual(ids('', sources({chats})), ['open-tabs', 'recently-closed', 'chat']);
});


test('open tabs include every Aux page that serves main.html’s routes, and no other extension page', () => {
  const tabs = ['main.html#/u/0/tasks/a', 'aux-app.html#/u/0/tasks/b', 'aux-settings.html#/u/0/settings/general', 'aux-setup.html#/onboarding/glance', 'aux-feedback.html#/feedback', 'aux-tab-search.html'].map((page, index) => ({id: 41 + index, windowId: 1, title: page, url: `chrome-extension://${SELF}/${page}`}));
  assert.deepEqual(section('open-tabs', 'html', sources({tabs})).map(item => item.id), ['open-tab:41', 'open-tab:42', 'open-tab:43', 'open-tab:44', 'open-tab:45']);
});

test('page context rows follow what the page and the selection allow', () => {
  const contextActions = {pageAvailable: true, selectedAvailable: true, selectedCount: 3};
  const given = (more: Partial<CommandContext> = {}) => sources({context: context('commands', {contextActions, ...more})});
  assert.deepEqual(section('aux-context-actions', '', given()).map(item => [item.title, item.subtitle, item.actionLabel]), [['Summarize current page', 'Start a chat with this page attached', 'Summarize']]);
  assert.deepEqual(section('aux-context-actions', 'why', given()).map(item => [item.title, item.subtitle, item.actionLabel, item.kind === 'aux-context-action' && item.action]), [
    ['Ask current page', 'why', 'Ask', 'ask-page'],
    ['Ask selected tabs (3)', 'why', 'Ask', 'ask-selected-tabs'],
  ]);
  assert.deepEqual(section('aux-context-actions', 'this page', given()).map(item => item.title), ['Ask current page', 'Ask selected tabs (3)', 'Summarize current page']);
  assert.deepEqual(section('aux-context-actions', 'why', given({contextActions: {pageAvailable: false, selectedAvailable: true, selectedCount: 0}})), []);
  assert.deepEqual(section('aux-context-actions', 'why', given({commands: []})), []);
  assert.deepEqual(section('aux-context-actions', 'why', sources({context: context('tabs', {contextActions})})), []);
  assert.deepEqual(ids('why', given()), ['aux-navigation', 'aux-ask-query', 'aux-context-actions']);
  // A new tab's empty field lists the blank tab and the scopes; a typed query offers the same page rows without
  // choosing the Actions scope.
  const newTab = sources({context: context('new-tab', {contextActions})});
  assert.deepEqual(ids('', newTab), ['aux-scopes']);
  assert.deepEqual(section('aux-context-actions', 'summarize this page', newTab).map(item => item.kind === 'aux-context-action' && item.action), ['ask-page', 'ask-selected-tabs', 'summarize-page']);
});

test('a title is shown exactly as the tab reports it, the dot operator of Aux\'s own pages included', () => {
  const title = 'Test message \u22C5 Chats';
  const tabs = [{id: 40, windowId: 1, title, url: `chrome-extension://${SELF}/main.html#/u/0/tasks/a`}];
  const inSpace = sources({context: context('tabs', {organization: {...organization, tabs: [{id: 'L40', title, url: 'https://x.example/', spaceId: 'home', pinned: false}]}})});
  assert.deepEqual([section('open-tabs', '', sources({tabs}))[0]?.title, section('aux-logical-tabs', '', inSpace)[0]?.title], [title, title]);
  assert.equal(title.codePointAt(13), 0x22c5);
});

test('an exact tab title leads the web search, while an explicit URL leads its matching tab', () => {
  const given = sources({context: context('new-tab'), tabs: [{id: 11, title: 'Stage Manager', url: 'https://qa.example/stage', windowId: 1}]});
  assert.deepEqual(section('aux-navigation', 'stage manager', given).map(item => item.kind), ['open-tab', 'aux-navigate']);
  assert.equal(buildSections('https://qa.example/stage', given, english)[0]?.items[0]?.kind, 'aux-navigate');
});

test('stage-one intent routes page questions and agent requests ahead of web search, while strong local rows shield it', () => {
  const base = sources({context: context('new-tab', {contextActions: {pageAvailable: true, selectedAvailable: false, selectedCount: 0}})});
  const routed = (probs: [number, number, number, number, number, number]) => ({
    ...base,
    ranking: {signals: {available: true as const, intentProbs: probs, vectorSq8: '', scale: 0}},
  });
  assert.deepEqual(buildSections('what does this page mean', routed([0.01, 0.02, 0.02, 0.9, 0.02, 0.03]), english).flatMap(section => section.items).slice(0, 2).map(item => item.id), ['aux-context:ask-page', 'aux-navigate']);
  assert.deepEqual(buildSections('draft a release note', routed([0.01, 0.02, 0.9, 0.02, 0.02, 0.03]), english).flatMap(section => section.items).slice(0, 2).map(item => item.id), ['aux-ask-query', 'aux-navigate']);

  const shielded = sources({
    context: context('new-tab', {contextActions: {pageAvailable: true, selectedAvailable: false, selectedCount: 0}}),
    history: [{id: 'exact', title: 'Release notes', url: 'https://example.test/release'}],
    ranking: {signals: {available: true as const, intentProbs: [0.01, 0.02, 0.9, 0.02, 0.02, 0.03], vectorSq8: '', scale: 0}},
  });
  assert.equal(buildSections('Release notes', shielded, english)[0]?.id, 'aux-navigation', 'browser order stays first below the exact shield');
  assert.equal(buildSections('Release notes', shielded, english).flatMap(section => section.items)[0]?.id, 'aux-navigate');
});

test('incognito command bar scopes omit history/chats and strictly isolate open tabs and private data', () => {
  const mixedTabs = [
    {id: 10, windowId: 1, title: 'Normal Secret', url: 'https://normal.example/', incognito: false},
    {id: 20, windowId: 2, title: 'Private Active', url: 'https://vercel.com/', incognito: true},
    {id: 21, windowId: 2, title: 'Private Docs', url: 'https://docs.private.example/', incognito: true},
    {id: 22, windowId: 3, title: 'Other Private Window', url: 'https://other-private.example/', incognito: true},
  ];
  const incognitoContext = (mode: Mode) =>
    context(mode, {
      windowId: 2,
      incognito: true,
      activeTabId: 20,
      activeUrl: 'https://vercel.com/',
      windowTabIds: [20, 21],
      organization,
    });
  const baseIncognito = (mode: Mode, more: Partial<Sources> = {}) =>
    sources({
      context: incognitoContext(mode),
      tabs: mixedTabs,
      history: [{id: 'h1', title: 'Private Docs Visit', url: 'https://normal-history.example/docs'}],
      bookmarks: [{id: 'b1', title: 'Private Bookmark', url: 'https://bookmark.example/docs'}],
      chats: {accountId: 4, recent: [{id: 'c1', title: 'Private Chat', updatedAt: NOW}], found: [{id: 'c2', title: 'Docs Chat', updatedAt: NOW}]},
      ranking: {memories: [{id: 'm1', title: 'Memory Docs', subtitle: 'Private note', url: 'chrome-extension://auxextensionid/aux-app.html'}]},
      ...more,
    });

  // Empty ⌘T / ⌘L lists only private-safe scopes numbered ⌘1–⌘3.
  assert.deepEqual(
    section('aux-scopes', '', baseIncognito('new-tab')).map(item => [item.id, item.hint]),
    [['aux-new-blank-tab', undefined], ['aux-scope:tabs', '⌘1'], ['aux-scope:bookmarks', '⌘2'], ['aux-scope:actions', '⌘3']],
  );
  assert.deepEqual(
    section('aux-scopes', '', baseIncognito('navigate')).map(item => [item.id, item.hint]),
    [['aux-scope:tabs', '⌘1'], ['aux-scope:bookmarks', '⌘2'], ['aux-scope:actions', '⌘3']],
  );

  // Searching in Incognito shows only this Incognito window's tabs + bookmarks + navigation; never history, chats, memories, Spaces, or normal tabs.
  const searchIds = ids('docs', baseIncognito('new-tab'));
  assert.deepEqual(searchIds, ['aux-navigation', 'bookmarks', 'aux-ask-query']);
  assert.deepEqual(section('aux-navigation', 'docs', baseIncognito('new-tab')).map(item => item.id), ['open-tab:21', 'aux-navigate']);
  assert.deepEqual(section('open-tabs', 'private', baseIncognito('new-tab')).map(item => item.id), ['open-tab:21', 'open-tab:20']);

  // Commands / Actions mode in Incognito keeps DevTools and PiP, hides Recent Files and Manage Extensions.
  const commandIds = ids('', baseIncognito('commands'));
  assert.equal(commandIds.includes('aux-file-entry'), false);
  assert.equal(commandIds.includes('aux-logical-tabs'), false);
  assert.equal(commandIds.includes('aux-spaces'), false);
  assert.equal(commandIds.includes('recently-closed'), false);
  assert.equal(commandIds.includes('chat'), false);
  assert.deepEqual(section('aux-developer', '', baseIncognito('commands')).map(item => item.kind), ['aux-developer-tools']);

  // Regular window NEVER lists Incognito tabs even when tabs.query includes them.
  const regular = sources({context: context('tabs', {windowId: 1, windowTabIds: [10]}), tabs: mixedTabs});
  assert.deepEqual(section('open-tabs', 'private', regular), []);
  assert.deepEqual(section('open-tabs', 'normal', regular).map(item => item.id), ['open-tab:10']);
});

test('Swarms is found by name only once the account has a swarm (swarm.md 2)', () => {
  const given = (hasSwarms: boolean) => sources({context: context('navigate'), hasSwarms});
  assert.ok(!ids('swarm', given(false)).includes('aux-swarms'));
  assert.ok(ids('swarm', given(true)).includes('aux-swarms'));
  assert.ok(!ids('', given(true)).includes('aux-swarms'));
});
