import assert from 'node:assert/strict';
import {test} from 'node:test';
import {cachedMentions, captureMentionedTab, mentionItems, readyTabs, pageMentions, spaceItems, SPACE_ERRORS, type SpaceSnapshot} from './mentions.ts';
import {grouped} from './menus.ts';

test("@ lists this window's tabs, then the chat's own, each once by target id or address, under Open Tabs", () => {
  const items = mentionItems(
    [{targetId: 'T1', title: 'Trains', url: 'https://trains.example/lisbon', faviconUrl: 'https://trains.example/icon.png'}, {targetId: 'T2', title: '', url: 'https://maps.example/'}],
    [{targetId: 'T1', title: 'Trains again', url: 'https://trains.example/lisbon'}, {targetId: 'T3'}, {}],
  );
  assert.deepEqual(items.map(item => [item.group, item.name, item.detail, item.tab?.targetId]), [
    ['Open Tabs', 'Trains', 'trains.example', 'T1'],
    ['Open Tabs', 'https://maps.example/', 'maps.example', 'T2'],
    ['Open Tabs', 'about:blank', 'about:blank', 'T3'],
  ]);
  assert.equal(items[0]!.tab!.faviconUrl, 'https://trains.example/icon.png');
});

test('the tabs are asked again only after 5 seconds, and a failed ask is no tabs', async () => {
  let clock = 0, asked = 0;
  const source = cachedMentions(async () => (asked++, asked === 1 ? {items: []} : Promise.reject(new Error('no bridge'))), () => 'c1', () => clock);
  await source();
  clock = 4_999;
  await source();
  clock = 5_000;
  assert.deepEqual([await source(), asked], [{items: []}, 2]);
});

const SNAPSHOT: SpaceSnapshot = {
  success: true,
  ownerGeneration: 'g1',
  revision: '7',
  spaces: [{id: 's2', title: 'Work', order: 2, unloaded: 0}, {id: 's1', title: 'Main', order: 1, unloaded: 1}],
  tabs: [
    {targetId: 'T1', url: 'https://trains.example/', spaceId: 's1', spaceLabel: 'Main', title: 'Trains'},
    {targetId: 'T2', url: 'https://maps.example/', spaceId: 's1', spaceLabel: 'Main', title: 'Maps'},
    {targetId: 'T3', url: 'https://x.example/', spaceLabel: 'Pinned in every Space', title: 'X'},
  ],
};

test("Spaces by order, with their open tabs and what isn't loaded; tabs outside the Spaces before them, the Spaces' tabs after in the snapshot's order", () => {
  const spaces = spaceItems(SNAPSHOT, async () => ({success: true, references: []}));
  assert.deepEqual(spaces.map(item => [item.group, item.name, item.detail, item.keywords]), [
    ['Spaces', 'Main', 'Attach 2 open tabs · 1 unloaded', 'Trains Maps'],
    ['Spaces', 'Work', 'No web pages open', ''],
  ]);
  const tabs = [{targetId: 'T3', title: 'X', url: 'https://x.example/'}, {targetId: 'T9', title: 'Other', url: 'https://other.example/'}, {targetId: 'T1', title: 'Trains', url: 'https://trains.example/'}];
  assert.deepEqual(mentionItems(tabs, [], SNAPSHOT, spaces).map(item => [item.name, item.detail]), [
    ['Other', 'other.example'],
    ['Main', 'Attach 2 open tabs · 1 unloaded'],
    ['Work', 'No web pages open'],
    ['Trains', 'Main · trains.example'],
    ['X', 'Pinned in every Space · x.example'],
  ]);
  // Grouped as shown, Open Tabs leads when a tab lies outside the Spaces, else the Spaces do.
  assert.deepEqual(grouped(mentionItems(tabs, [], SNAPSHOT, spaces)).map(group => group.group), ['Open Tabs', 'Spaces']);
  assert.deepEqual(grouped(mentionItems(tabs.slice(0, 1), [], SNAPSHOT, spaces)).map(group => group.group), ['Spaces', 'Open Tabs']);
});

test("a Space whose only open tab is a New Tab has nothing to attach and nothing unloaded: its row never says 0 open tabs", () => {
  // The browser lists only web pages to attach and counts a New Tab's entry as open (aux_tab_mention_spaces.cc).
  const newTab: SpaceSnapshot = {success: true, spaces: [{id: 's1', title: 'Main', order: 1, unloaded: 0}, {id: 's2', title: 'Work', order: 2, unloaded: 2}], tabs: [
    {targetId: 'N1', url: 'chrome://newtab/', spaceId: 's1', title: 'New Tab'},
    {targetId: 'T1', url: 'https://trains.example/', spaceId: 's2', title: 'Trains'},
  ]};
  assert.deepEqual(spaceItems(newTab, async () => ({})).map(item => [item.name, item.detail]), [
    ['Main', 'No web pages open'],
    ['Work', 'Attach 1 open tab · 2 unloaded'],
  ]);
  assert.equal(spaceItems({...newTab, tabs: []}, async () => ({}))[1]!.detail, 'No web pages open · 2 unloaded');
});

test('choosing a Space captures exactly its open tabs against the snapshot; an empty Space and a refusal say why', async () => {
  const asked: unknown[] = [];
  const capture = async (request: Parameters<Parameters<typeof spaceItems>[1]>[0]) => (asked.push(request), {success: true, references: [{targetId: 'T1', url: 'https://trains.example/', documentCapability: 'c1'}, {targetId: 'T2', url: 'https://maps.example/', documentCapability: 'c2'}]});
  const [main, work] = spaceItems(SNAPSHOT, capture);
  assert.deepEqual(await main!.space!.attach(), {tabs: [{targetId: 'T1', url: 'https://trains.example/', documentCapability: 'c1', name: 'Trains'}, {targetId: 'T2', url: 'https://maps.example/', documentCapability: 'c2', name: 'Maps'}]});
  assert.deepEqual(asked, [{spaceId: 's1', ownerGeneration: 'g1', revision: '7', references: [{targetId: 'T1', url: 'https://trains.example/'}, {targetId: 'T2', url: 'https://maps.example/'}]}]);
  assert.deepEqual(await work!.space!.attach(), {error: SPACE_ERRORS.noOpenPages});
  const [refused] = spaceItems(SNAPSHOT, async () => ({success: false, error: 'Spaces changed; select the Space again.'}));
  assert.deepEqual(await refused!.space!.attach(), {error: 'Spaces changed; select the Space again.'});
});

test('Spaces that cannot be read keep open tabs, chat tabs, recent chats, and addressOf alongside their error', async () => {
  const daemon = {
    binding: async () => ({accountId: 4}),
    query: async (path: string) =>
      path === 'sessions.tabs.list'
        ? [{targetId: 'T2', url: 'https://chat.example/', data: {title: 'Agent Tab'}}]
        : path === 'sessions.references'
          ? [{id: 'c2', title: 'Prior chat', updatedAt: '2026-12-04T12:00:00Z'}]
          : [],
  } as never;
  const source = pageMentions(
    async () => ({items: [{targetId: 'T1', title: 'Trains', url: 'https://trains.example/'}]}),
    daemon,
    () => 'c1',
    {getTabMentionSpaces: async () => ({success: false, error: 'Spaces are still restoring or saving.'}), captureTabMentionSpace: async () => ({})},
  );
  const result = await source();
  assert.equal(result.error, 'Spaces are still restoring or saving.');
  assert.deepEqual(result.items.map(item => [item.group, item.name]), [
    ['Open Tabs', 'Trains'],
    ['Open Tabs', 'Agent Tab'],
    ['Chats', 'Prior chat'],
  ]);
  assert.equal(await result.addressOf?.('T1'), 'https://trains.example/');
});

test("a mentioned tab whose page moved on since it was listed is captured at its address now, and one the browser won't give is asked again a few times", async () => {
  const asked: string[] = [];
  const api = {captureTabReferences: async ({references: [one]}: {references: {targetId: string; url: string}[]}) => {
    asked.push(one!.url);
    return one!.url === 'https://github.com/pulls' ? {success: true, references: [{...one!, documentCapability: 'cap'}]} : {success: false};
  }};
  const now = async () => 'https://github.com/pulls';
  assert.deepEqual(await captureMentionedTab('T1', 'https://github.com/', now, api, async () => {}), {targetId: 'T1', url: 'https://github.com/pulls', documentCapability: 'cap'});
  assert.deepEqual(asked, ['https://github.com/', 'https://github.com/pulls']);
  asked.length = 0;
  assert.equal(await captureMentionedTab('T1', 'https://github.com/gone', async () => undefined, api, async () => {}), undefined);
  assert.equal(asked.length, 6);
  // A browser page has no reference to give: it is not asked for one.
  asked.length = 0;
  assert.equal(await captureMentionedTab('T1', 'chrome://settings', undefined, api, async () => {}), undefined);
  assert.equal(asked.length, 0);
  assert.equal(await captureMentionedTab('T1', 'https://github.com/', now, {}, async () => assert.fail('no browser, no retry')), undefined);
});

test("a message's tabs are made ready at send: one without a reference is captured again, one still refused goes as context only, the chat's own as it is", async () => {
  const capture = async (targetId: string, url: string) => (targetId === 'T1' ? {targetId, url: `${url}now`, documentCapability: 'cap'} : undefined);
  assert.deepEqual(await readyTabs([
    {id: 'a', type: 'tab', targetId: 'T1', url: 'https://a.example/', unreachable: true},
    {id: 'b', type: 'tab', targetId: 'T2', url: 'chrome://settings', name: 'Settings'},
    {id: 'c', type: 'tab', targetId: 'T3', url: 'https://c.example/', isChatTab: true},
    {id: 'd', type: 'tab', targetId: 'T4', url: 'https://d.example/', documentCapability: 'held'},
    {id: 'e', type: 'file', path: 'a.txt'},
  ], capture), [
    {id: 'a', type: 'tab', targetId: 'T1', url: 'https://a.example/now', documentCapability: 'cap'},
    {id: 'b', type: 'tab', url: 'chrome://settings', name: 'Settings', unreachable: true},
    {id: 'c', type: 'tab', targetId: 'T3', url: 'https://c.example/', isChatTab: true},
    {id: 'd', type: 'tab', targetId: 'T4', url: 'https://d.example/', documentCapability: 'held'},
    {id: 'e', type: 'file', path: 'a.txt'},
  ]);
});
