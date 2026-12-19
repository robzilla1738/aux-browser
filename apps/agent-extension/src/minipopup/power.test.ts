// Hermetic: Mini's own commands (power.ts, library.ts) and how search ranks them (launcher.ts).
import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Daemon} from '../platform/daemon.ts';
import {createLauncher, launcherResults, primaryResultPriority, secondaryActions, type LauncherData} from './launcher.ts';
import {translator} from '../tab-search/strings.ts';
import {aiPrompt, builtInAiCommands, copiedAgo, defaultQuicklinks, emojiIcon, miniLibraryKeys, expandSnippet, parseQuicklinks, parseSnippets, quicklinkAddress, takesArgument, type Clip} from './library.ts';
import {clipRow, emptyRow, quicklinkCandidates, viewCommands, type PowerData} from './power.ts';

const text = translator(() => '');
const power: PowerData = {
  library: {
    quicklinks: defaultQuicklinks(),
    snippets: [{id: 'sig', name: 'Email signature', keyword: 'sig', text: 'Best,\nRob'}],
    aiCommands: builtInAiCommands(),
  },
  scripts: [{path: '/s/deploy.sh', title: 'Deploy Staging', mode: 'compact', packageName: 'Work', needsConfirmation: true, arguments: []}],
  system: true,
  clipboard: true,
};
const data: LauncherData = {power};
const ids = (query: string, given = data) => launcherResults(query, given, 'ext', text).map(row => row.id);

test('a quicklink keyword and words lead the list and open the link with them', () => {
  const rows = launcherResults('gh react hooks', data, 'ext', text);
  assert.equal(rows[0]?.id, 'quicklink:github');
  assert.equal(rows[0]?.title, 'Search GitHub for “react hooks”');
  assert.equal(primaryResultPriority(rows[0]), 1);
  assert.deepEqual(secondaryActions(rows[0]!), ['copy-url']);
  const choice = rows[0]!.choice;
  assert.ok(choice.kind === 'quicklink');
  assert.equal(quicklinkAddress(choice.link, choice.argument!), 'https://github.com/search?q=react%20hooks');
  // A keyword alone finds the link, as an ordinary row that asks for its words; one the person never set finds nothing.
  const alone = launcherResults('gh', data, 'ext', text).find(row => row.id === 'quicklink:github');
  assert.equal(alone?.title, 'GitHub');
  assert.equal(primaryResultPriority(alone), 0);
  assert.ok(!ids('zz react').includes('quicklink:github'));
});

test('a quicklink found by name asks for its words; one without {query} opens as written', () => {
  const [found] = quicklinkCandidates('youtube', defaultQuicklinks()).filter(each => each.row.title === 'YouTube');
  assert.equal(found?.row.choice.kind === 'quicklink' && found.row.choice.argument, undefined);
  assert.ok(takesArgument(defaultQuicklinks()[0]!));
  assert.ok(!takesArgument({id: 'x', name: 'Calendar', keyword: 'cal', url: 'https://calendar.example/'}));
});

test('snippets, AI, system and script commands and the lists are found by name with the rest', () => {
  assert.ok(ids('signature').includes('snippet:sig'));
  assert.ok(ids('sig').includes('snippet:sig'));
  assert.ok(ids('clipboard').includes('view:clipboard'));
  assert.ok(ids('summarize').includes('ai:summarize'));
  assert.ok(ids('lock screen').includes('system:lock'));
  assert.ok(ids('empty trash').includes('system:emptyTrash'));
  assert.ok(ids('deploy').includes('script:/s/deploy.sh'));
  // No system commands where the daemon can't run them; no script list without scripts.
  assert.ok(!ids('lock screen', {power: {...power, system: false}}).includes('system:lock'));
  assert.ok(!viewCommands({...power, scripts: []}).some(each => each.row.id === 'view:scripts'));
  assert.ok(!viewCommands({...power, clipboard: false}).some(each => each.row.id === 'view:clipboard'));
});

test('a snippet fills its placeholders and keeps ones it doesn’t know', () => {
  const now = new Date(2026, 11, 16, 9, 5);
  assert.equal(expandSnippet('Hi {clipboard}, {DAY} {nope}', {clipboard: 'Sam', now, locale: 'en-US'}), 'Hi Sam, Wednesday {nope}');
  assert.match(expandSnippet('{uuid}'), /^[0-9a-f-]{36}$/);
});

test('stored lists are read tolerantly; no stored quicklinks means the defaults, an emptied list stays empty', () => {
  assert.equal(parseQuicklinks(undefined).length, 5);
  assert.deepEqual(parseQuicklinks([]), []);
  assert.deepEqual(parseQuicklinks([{name: 'Docs', url: 'https://docs.example/?q={query}', keyword: 'd', id: 'a'}, {name: '', url: 'x'}, 7]).map(each => each.name), ['Docs']);
  assert.deepEqual(parseSnippets([{id: 'a', name: 'Addr', text: ''}, {id: 'b', name: 'Hi', text: 'Hello'}]).map(each => each.id), ['b']);
  assert.match(aiPrompt(builtInAiCommands()[0]!, '  teh cat  '), /"""\nteh cat\n"""$/);
});

test('a copied entry reads as its first line, where it came from and when', () => {
  const now = Date.UTC(2026, 11, 16, 12);
  const clip = (patch: Partial<Clip>): Clip => ({id: 'c', kind: 'text', text: '', preview: '', lines: 1, chars: 0, at: now - 5 * 60_000, firstAt: now, copies: 1, ...patch});
  const row = clipRow(clip({text: '\n  first\nsecond', preview: '\n  first\nsecond', lines: 3, appName: 'Notes'}), now);
  assert.equal(row.title, 'first');
  assert.equal(row.detail, 'Notes · 5 min ago · 3 lines');
  assert.equal(row.kind, 'Text');
  assert.equal(clipRow(clip({kind: 'image', width: 800, height: 600}), now).title, 'Image (800×600)');
  assert.equal(clipRow(clip({kind: 'files', files: ['/a/b.pdf']}), now).title, 'b.pdf');
  assert.equal(clipRow(clip({kind: 'files', files: ['/a', '/b']}), now).title, '2 files');
  assert.match(clipRow(clip({kind: 'color', text: '#f80'}), now).icon!, /^data:image\/svg\+xml,/);
  assert.equal(clipRow(clip({pinned: true}), now).kind, 'Pinned');
  assert.deepEqual(secondaryActions(clipRow(clip({pinned: true}), now)), ['copy', 'ask-about', 'unpin', 'delete', 'clear']);
  assert.equal(copiedAgo(now - 30 * 60 * 60_000, now), 'Yesterday');
  assert.equal(emptyRow('clipboard', true).verb, '');
});

test('a script’s emoji becomes its icon; anything else keeps the script symbol', () => {
  assert.match(emojiIcon('🚀')!, /^data:image\/svg\+xml,/);
  assert.equal(emojiIcon('/path/icon.png'), undefined);
  assert.equal(emojiIcon(undefined), undefined);
});

test('Mini and Settings keep notes, snippets, quicklinks and custom prompts in the opening Space', async () => {
  const stored: Record<string, unknown> = {
    'aux.mini.note': 'Personal note',
    'aux.mini.quicklinks': [{id: 'home', name: 'Personal', url: 'https://home.example/'}],
    'aux.mini.snippets': [{id: 'home', name: 'Personal', text: 'Personal'}],
    'aux.mini.aiCommands': [{id: 'home', name: 'Personal', prompt: 'Personal'}],
  };
  const local = {
    async get(keys: string | string[]) {
      return Object.fromEntries([keys].flat().map(key => [key, stored[key]]));
    },
    async set(items: Record<string, unknown>) { Object.assign(stored, items); },
  };
  const browser = {i18n: {getMessage: () => ''}, storage: {local}} as unknown as Parameters<typeof createLauncher>[0];
  const scope = (spaceId: string) => ({spaceId, firstSpaceId: 'work', homeSpaceId: 'personal', profileId: 'shared'});
  let active = 'work';
  const daemon = {
    binding: async () => ({accountId: 1, browserProfile: null, chatSpace: scope(active)}),
    query: async () => undefined,
  } as unknown as Daemon;
  const mini = () => createLauncher(browser, daemon).power;
  const work = mini();
  assert.equal(await work.readNote(), '');
  const keys = miniLibraryKeys(scope('work'));
  await local.set({
    [keys.snippets]: [{id: 's', name: 'Work', text: 'Work'}],
    [keys.quicklinks]: [{id: 'q', name: 'Work', url: 'https://work.example/'}],
    [keys.aiCommands]: [{id: 'a', name: 'Work', prompt: 'Work'}],
  });
  const names = async (power: typeof work) => {
    const {library} = await power.load(new AbortController().signal);
    return [library?.quicklinks[0]?.name, library?.snippets[0]?.name, library?.aiCommands.at(-1)?.name];
  };
  active = 'personal';
  await work.writeNote('Work note');
  assert.equal(await work.readNote(), 'Work note');
  assert.deepEqual(await names(work), ['Work', 'Work', 'Work']);
  const personal = mini();
  assert.equal(await personal.readNote(), 'Personal note');
  assert.deepEqual(await names(personal), ['Personal', 'Personal', 'Personal']);
});
