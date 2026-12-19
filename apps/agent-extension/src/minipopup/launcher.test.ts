import assert from 'node:assert/strict';
import {test} from 'node:test';
import {asksAux, launcherResults, matchingSnapshot, matchScore, openingResults, secondaryActions, steadyResults, type LauncherData} from './launcher.ts';
import {translator} from '../tab-search/strings.ts';
import type {CommandContext} from '../tab-search/context.ts';
import {neutralLedger} from '../search/ledger.ts';

const text = translator(() => '');
const context: CommandContext = {
  success: true,
  paletteDocumentId: 'mini',
  mode: 'commands',
  generation: 'one',
  nativeInput: {active: false},
  windowId: 2,
  activeTabId: 7,
  windowTabIds: [7, 11],
  incognito: false,
  commands: [{id: 'new-tab', commandId: 34, title: 'New Tab', enabled: true}],
  organization: {
    activeSpaceId: 'alpha',
    ownerGeneration: 'mine',
    revision: '1',
    spaces: [],
    tabs: [
      {id: 'first', title: 'Ballot', url: 'https://example.test/vote', spaceId: 'alpha', pinned: false, nativeTabId: 11},
      {id: 'other', title: 'Ballot secret', url: 'https://example.test/private', spaceId: 'beta', pinned: false, nativeTabId: 12},
    ],
  },
};

test('a Mini result retains its window and Space identity and its own actions', () => {
  const tabs = launcherResults('Ballot', {context}, 'ext', text);
  assert.equal(tabs[0]?.id, 'aux-logical-tab:first');
  assert.deepEqual(secondaryActions(tabs[0]!), ['copy-url']);
  assert.ok(!tabs.some(row => row.title === 'Ballot secret'));
  assert.equal(tabs.at(-1)?.id, 'ask');
});

test('local calculation, URL and Ask work without a browser window or model', () => {
  assert.equal(launcherResults('18 × 24', {}, 'ext', text)[0]?.title, '432');
  const url = launcherResults('example.com/page', {}, 'ext', text)[0];
  assert.equal(url?.id, 'aux-navigate');
  assert.equal(launcherResults('Summarize my draft', {}, 'ext', text)[0]?.id, 'ask');
  assert.deepEqual(launcherResults('', {}, 'ext', text), []);
});

test('before anything is typed, Mini lists the window\'s most recently used tabs, the one in front left out', () => {
  const context = {success: true, paletteDocumentId: 'd', mode: 'commands', generation: 'g', nativeInput: {active: false}, windowId: 1, activeTabId: 1, windowTabIds: [1, 2, 3, 4, 5, 6], incognito: false, commands: []} as unknown as LauncherData['context'];
  const tab = (id: number, ago: number, active = false) => ({id, windowId: 1, index: id, title: `Tab ${id}`, url: `https://site${id}.example/`, active, lastAccessed: 1_000_000 - ago});
  const tabs = [tab(1, 0, true), tab(2, 50), tab(3, 10), tab(4, 40), tab(5, 20), tab(6, 30)];
  assert.deepEqual(openingResults({context, tabs}, 'ext', text).map(row => row.title), ['Tab 3', 'Tab 5', 'Tab 6', 'Tab 4']);
  assert.deepEqual(openingResults({tabs}, 'ext', text), []);
});

test('explicit addresses and calculations stay ahead of exact app titles', () => {
  const apps = [
    {kind: 'app' as const, key: 'address', path: '/Applications/git.example.app', title: 'git.example'},
    {kind: 'app' as const, key: 'math', path: '/Applications/2+2.app', title: '2+2'},
  ];
  assert.equal(launcherResults('git.example', {apps}, 'ext', text)[0]?.id, 'aux-navigate');
  assert.equal(launcherResults('2+2', {apps}, 'ext', text)[0]?.id, 'aux-answer');
});

test('Slipstream is an opt-in Mini command, including when an app has the same name', () => {
  const apps = [{kind: 'app' as const, key: 'same', path: '/Applications/Slipstream.app', title: 'Slipstream'}];
  const rows = (query: string, slipstream = true) => launcherResults(query, {context, apps, slipstream}, 'ext', text);
  assert.equal(rows('Slipstream', false).some(row => row.choice.kind === 'slipstream'), false);
  assert.ok(rows('slips').some(row => row.choice.kind === 'slipstream'));
  const results = rows('  SLIPSTREAM  ');
  assert.equal(results[0]?.choice.kind, 'slipstream');
  assert.ok(results.some(row => row.choice.kind === 'local'));
  assert.equal(results.at(-1)?.id, 'ask');
  assert.equal(steadyResults(rows('Slipstream', false), results)[0]?.id, 'slipstream');
  assert.equal(rows('Slipstream by Aux')[0]?.id, 'slipstream');
  for (const query of ['Slipstream login', 'What is Slipstream?', 'slipstream.com']) {
    assert.equal(rows(query).some(row => row.choice.kind === 'slipstream'), false);
  }
});

test('Mini recalls used apps still installed in this Space, never in a private context', () => {
  const ledger = neutralLedger();
  ledger.items['app:/Applications/Editor.app'] = {score: 4, count: 4, updatedAt: Date.now()};
  ledger.items['app:/Applications/Removed.app'] = {score: 6, count: 6, updatedAt: Date.now()};
  const data: LauncherData = {context, ledger, apps: [
    {kind: 'app', title: 'Editor', path: '/Applications/Editor.app', key: 'a'},
    {kind: 'app', title: 'Unused', path: '/Applications/Unused.app', key: 'b'},
  ]};
  assert.deepEqual(openingResults(data, 'ext', text).map(row => row.title), ['Editor']);
  assert.deepEqual(openingResults({...data, context: {...context, incognito: true}}, 'ext', text), []);
});

test('installed apps support abbreviations and expose different actions from files', () => {
  assert.ok(matchScore('Google Chrome', 'gc') > 0);
  assert.ok(matchScore('Chrome', 'chrome') > matchScore('Google Chrome', 'chrome'));
  const results = launcherResults(
    'finder',
    {
      apps: [{kind: 'app', key: 'a', path: '/Applications/Finder.app', title: 'Finder'}],
      files: [{kind: 'file', key: 'b', path: '/Documents/Finder notes.txt', title: 'Finder notes.txt'}],
    },
    'ext',
    text,
  );
  assert.deepEqual(
    results.slice(0, 2).map(row => [row.title, secondaryActions(row)]),
    [
      ['Finder', ['reveal', 'copy-path']],
      ['Finder notes.txt', ['reveal', 'attach', 'copy-path']],
    ],
  );
});

test('an address typed while Mini is opening uses the resolved window, and creates one when none exists', async () => {
  const calls: object[] = [];
  let hasWindow = true;
  const chrome = {
    i18n: {getMessage: () => ''},
    runtime: {id: 'ext'},
    windows: {
      create: async (args: object) => {
        calls.push(args);
      },
      update: async (windowId: number) => {
        calls.push({windowId});
      },
    },
    auxBrowserPreferences: {
      getCommandContext: async () => (hasWindow ? context : {success: false, error: 'No eligible browser'}),
      commitCommand: async (args: object) => {
        calls.push(args);
        return {success: true};
      },
    },
  };
  const {createLauncher} = await import('./launcher.ts');
  const launcher = createLauncher(chrome as unknown as Parameters<typeof createLauncher>[0], {} as Parameters<typeof createLauncher>[1]);
  const [row] = launcher.rows('example.com', {});
  await launcher.run(row!, 'primary');
  hasWindow = false;
  await launcher.run(row!, 'primary');
  assert.deepEqual(calls, [
    {generation: 'one', kind: 'navigate', text: 'https://example.com/'},
    {windowId: 2},
    {url: 'https://example.com/'},
  ]);
});

test('refining or backspacing retains matching provider rows only within the invoking window', () => {
  const snapshot = {
    query: 'ph', context: 'one', complete: true, data: {
      history: [
        {id: 'photo', title: 'My album', url: 'https://photos.example.test/'},
        {id: 'other', title: 'Pharmacy', url: 'https://drugstore.test/'},
      ],
      chats: {accountId: 1, recent: [], found: [{id: 'draft', title: 'Photo draft', updatedAt: 0}]},
    },
  };
  const retained = matchingSnapshot(snapshot, 'phot', 'one');
  assert.deepEqual(retained.history?.map(row => row.id), ['photo']);
  assert.equal(retained.chats?.found[0]?.id, 'draft');
  assert.deepEqual(matchingSnapshot(snapshot, 'p', 'one').history, snapshot.data.history);
  assert.deepEqual(matchingSnapshot(snapshot, 'phot', 'different'), {});
  assert.deepEqual(matchingSnapshot(snapshot, '', 'one'), {});
  const ranked = launcherResults('phot', {...retained, context}, 'ext', text);
  assert.ok(ranked.some(row => row.id === 'history:photo'));
  assert.ok(ranked.some(row => row.id === 'chat:draft'));
  assert.ok(!ranked.some(row => row.id === 'history:other'));
});

test('a broad app search keeps its entire ranking for scrolling and keyboard wrap', () => {
  const apps = Array.from({length: 725}, (_, index) => ({
    kind: 'app' as const, title: 'Photo editor ' + index, path: '/Applications/Photo' + index + '.app', key: 'a' + index,
  }));
  const rows = launcherResults('pho', {apps}, 'ext', text);
  assert.equal(rows.length, apps.length + 1);
  assert.equal(rows.at(-1)?.id, 'ask');
  assert.equal(rows.at(-1)?.verb, 'Send');
  assert.equal(rows[0], launcherResults('phot', {apps}, 'ext', text)[0]);
});

test('text that asks leads with Ask Aux; a name, an address or a sum leads with what it finds', () => {
  assert.deepEqual(['how do I', 'what is a monad', 'can you check this', 'is it down?', 'plan a weekend in Nashville', 'summarize my draft', '这是什么？', '¿qué hora es', 'wie spät ist es heute'].map(asksAux), [true, true, true, true, true, true, true, true, true]);
  assert.deepEqual(['github', 'how', 'photo editor', 'google chrome', 'example.com/page'].map(asksAux), [false, false, false, false, false]);
  const history = [{id: 'flight', title: 'How Do I Book a Flight', url: 'https://travel.test/how-do-i'}];
  assert.deepEqual(launcherResults('how do I', {history, context}, 'ext', text).map(row => row.id), ['history:flight', 'ask']);
  assert.equal(launcherResults('how do I', {history, context}, 'ext', text)[0]?.kind, 'History');
  assert.equal(launcherResults('what is 18 × 24', {}, 'ext', text)[0]?.id, 'ask');
  assert.equal(launcherResults('18 × 24', {}, 'ext', text)[0]?.title, '432');
});

test('each row says what it is', () => {
  const rows = launcherResults('finder', {
    apps: [{kind: 'app', key: 'a', path: '/Applications/Finder.app', title: 'Finder'}],
    files: [{kind: 'file', key: 'b', path: '/Documents/Finder notes.txt', title: 'Finder notes.txt'}],
  }, 'ext', text);
  assert.deepEqual(rows.map(row => row.kind), ['Application', 'File', undefined]);
  assert.equal(launcherResults('Ballot', {context}, 'ext', text)[0]?.kind, 'Tab');
});

test('a source answering late adds its rows after the ones showing, and Ask Aux keeps its place', () => {
  const apps = [{kind: 'app' as const, key: 'a', path: '/Applications/Photos.app', title: 'Photos'}];
  const files = [{kind: 'file' as const, key: 'b', path: '/Documents/photo.png', title: 'photo'}];
  const before = launcherResults('photo', {apps}, 'ext', text);
  const after = launcherResults('photo', {apps, files}, 'ext', text);
  assert.deepEqual(after.map(row => row.id), ['file:/Documents/photo.png', 'app:/Applications/Photos.app', 'ask'], 'ranked afresh, the exact file goes first');
  assert.deepEqual(steadyResults(before, after).map(row => row.id), ['app:/Applications/Photos.app', 'file:/Documents/photo.png', 'ask']);
  const question = launcherResults('how do I edit photos', {apps}, 'ext', text);
  assert.equal(steadyResults(question, launcherResults('how do I edit photos', {apps, files}, 'ext', text))[0]?.id, 'ask');
});

test('app icons pass through, intent promotes Ask, strong local matches shield it, and learning orders rows', async () => {
  const {neutralLedger} = await import('../search/ledger.ts');
  const apps = [
    {kind: 'app' as const, key: 'a', path: '/Applications/Photos.app', title: 'Photos', icon: 'data:image/png;base64,AAAA'},
    {kind: 'app' as const, key: 'b', path: '/Applications/PhotoBooth.app', title: 'Photo Booth'},
  ];
  const rows = launcherResults('photo', {apps}, 'ext', text);
  assert.equal(rows.find(row => row.id === 'app:/Applications/Photos.app')?.icon, 'data:image/png;base64,AAAA');

  const asking: [number, number, number, number, number, number] = [0.02, 0.02, 0.8, 0.1, 0.03, 0.03];
  const signals = {available: true as const, intentProbs: asking, vectorSq8: '', scale: 0};
  assert.equal(launcherResults('edit images', {apps, signals}, 'ext', text)[0]?.id, 'ask');
  assert.equal(launcherResults('how do I edit images', {apps, signals: {available: false as const}}, 'ext', text)[0]?.id, 'ask', 'unavailable Stage-1 signals keep the heuristic Ask ordering');
  assert.equal(launcherResults('Photos', {apps, signals}, 'ext', text)[0]?.id, 'app:/Applications/Photos.app', 'an exact local row shields Ask');

  const ledger = neutralLedger();
  ledger.items['app:/Applications/PhotoBooth.app'] = {score: 20, updatedAt: Date.now(), count: 4};
  const learned = launcherResults('photo', {apps, ledger}, 'ext', text);
  assert.equal(learned[0]?.id, 'app:/Applications/PhotoBooth.app');
});

test('the invoking app category adds affinity to matching local work', () => {
  const files = [
    {kind: 'file' as const, key: 'a', path: '/Documents/notes.txt', title: 'notes'},
    {kind: 'file' as const, key: 'b', path: '/Documents/notes copy.txt', title: 'notes copy'},
  ];
  const finderContext = {...context, invokingApp: {bundleId: 'com.apple.finder', name: 'Finder'}};
  const rows = launcherResults('notes', {files, context: finderContext}, 'ext', text);
  assert.equal(rows[0]?.id, 'file:/Documents/notes.txt');
});

test('unmatched apps do not leak into Mini, while semantic matches may surface', () => {
  const apps = [{kind: 'app' as const, key: 'spotify', path: '/Applications/Spotify.app', title: 'Spotify'}];
  assert.deepEqual(launcherResults('xcode', {apps}, 'ext', text).map(row => row.id), ['ask']);
  const semanticScores = new Map([['app:/Applications/Spotify.app', 0.7]]);
  assert.deepEqual(launcherResults('xcode', {apps, semanticScores}, 'ext', text).map(row => row.id), ['app:/Applications/Spotify.app', 'ask']);
});

test('a four-word exact local title is not hijacked by the Ask heuristic before Stage-1', () => {
  const title = 'Photo Library Cleanup Tool';
  const apps = [{kind: 'app' as const, key: 'cleanup', path: '/Applications/Photo Library Cleanup Tool.app', title}];
  assert.equal(asksAux(title), true, 'the heuristic alone would treat four words as a request');
  assert.equal(launcherResults(title, {apps}, 'ext', text)[0]?.id, 'app:/Applications/Photo Library Cleanup Tool.app');
});
