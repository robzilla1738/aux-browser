import assert from 'node:assert/strict';
import {existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, before, beforeEach, test} from 'node:test';
import {countsOf, countsOfExport, orderedSpaces, spacesFile} from '../../shared/spaces-file.ts';
import {itemEntryId} from '../src/live-folders/runtime.ts';
import {memoryProjection, readMemorySpaces} from '../src/sync/memory-files.ts';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon(), api = await server.running.api();
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
const A = {accountId: 0};
const HOME = '00000000-0000-4000-8000-000000000001';
const choicesFile = path.join(server.running.daemon.data.paths.accountRoot(0), 'space-sync.json');
const choices = () => existsSync(choicesFile) ? JSON.parse(readFileSync(choicesFile, 'utf8')).spaces : {};

/** The browser behind the bridge: its Spaces, and what each apply call does (`behave(call, ops)` may throw or refuse).
 * With `unloaded`, a new isolated group's profile isn't loaded: its operations are queued (`deferred`), and its Spaces are
 * listed at once from the directory, as aux_organization_sync_api.cc RemoteApply::Queued writes their rows. */
let browser, calls, behave, unloaded;
const reset = () => {
  browser = {exportRevision: 1, groups: [{groupKey: 'default', isolated: false, contentLoaded: true}],
    spaces: [{spaceId: HOME, groupKey: 'default', afterSpaceId: null, name: 'Personal', icon: '', theme: null, mode: 'system', bookmarkHome: true, entries: [], bookmarks: []}],
    deletedSpaces: [], windowStyle: 'standard', popupShortcut: null, shortcuts: {overrides: {}, alwaysForAux: []}};
  calls = [];
  behave = () => {};
  unloaded = false;
};
const apply = ({baseExportRevision, ops}) => {
  calls.push({baseExportRevision, ops: ops.map(op => op.op), choicesBefore: choices()});
  const refused = behave(calls.length, ops) ?? new Set();
  if (baseExportRevision !== browser.exportRevision) throw Error('STALE_BASE: the browser\'s Spaces changed');
  const results = ops.map((op, index) => {
    if (refused.has(index)) return {index, status: 'rejected', code: 'INVALID_URL'};
    const group = op.groupKey ?? browser.spaces.find(space => space.spaceId === op.spaceId)?.groupKey;
    if (unloaded && group && group !== 'default') {
      if (op.op === 'upsertSpace') browser.spaces.push({spaceId: op.spaceId, groupKey: op.groupKey, afterSpaceId: op.afterSpaceId, name: op.name, icon: op.icon});
      if (op.op === 'ensureGroup') browser.groups.push({groupKey: op.groupKey, isolated: true, contentLoaded: false});
      return {index, status: 'deferred'};
    }
    if (op.op === 'upsertSpace') browser.spaces.push({spaceId: op.spaceId, groupKey: op.groupKey, afterSpaceId: op.afterSpaceId, name: op.name, icon: op.icon, entries: [], bookmarks: []});
    if (op.op === 'ensureGroup') browser.groups.push({groupKey: op.groupKey, isolated: true, contentLoaded: true});
    if (op.op === 'upsertEntry') {
      const space = browser.spaces.find(space => space.spaceId === op.spaceId);
      space.entries = space.entries.filter(entry => entry.entryId !== op.entryId);
      space.entries.push({entryId: op.entryId, kind: op.kind, pinned: op.pinned, parentId: op.parentId, afterId: op.afterId, title: op.title, titleMode: op.titleMode, launchUrl: op.launchUrl, keepInSpace: op.keepInSpace});
    }
    if (op.op === 'removeEntry') {
      for (const space of browser.spaces) if (space.entries) space.entries = space.entries.filter(entry => entry.entryId !== op.entryId);
    }
    if (op.op === 'upsertBookmark') browser.spaces.find(space => space.spaceId === op.spaceId).bookmarks.push({uuid: op.uuid, kind: op.kind, root: op.root, parentId: op.parentId, afterId: op.afterId, title: op.title, url: op.url});
    return {index, status: 'applied'};
  });
  return {exportRevision: ++browser.exportRevision, results};
};

let socket;
before(async () => {
  socket = new WebSocket(`ws://127.0.0.1:${server.port}/extension-bridge/extension`, `aux.daemon.auth.${await server.token()}`);
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.method === 'ping') return socket.send(JSON.stringify({method: 'pong'}));
    if (message.method !== 'runCommand') return;
    const {method, params} = message.command;
    try {
      const result = method === 'Aux.getOrganizationSyncState' ? structuredClone(browser) : method === 'Aux.applyRemoteOrganization' ? apply(params) : null;
      socket.send(JSON.stringify({id: message.id, result}));
    } catch (error) {
      socket.send(JSON.stringify({id: message.id, result: null, error: error.message})); // The extension's error reply.
    }
  };
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(Error('the bridge socket did not open')); });
  socket.send(JSON.stringify({method: 'register', connectionId: 'c1', route: {accountId: 0, profileId: 'Default', browserMode: 'default'}}));
  const bridge = await server.running.daemon.bridge.instance();
  for (const deadline = Date.now() + 10_000; !bridge.listConnectedProfiles(0).length && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 20));
});
beforeEach(reset);
after(async () => { socket.close(); await server.close(); });

const tab = title => ({type: 'tab', title, titleMode: 'manual', url: `https://example.org/${title}`, keep: true});
const fileOf = spaces => JSON.stringify({format: 'aux.spaces', version: 1, exportedAt: '2026-12-02T12:00:00.000Z', app: {name: 'Aux', version: '1'},
  spaces: spaces.map(space => ({id: space.id ?? crypto.randomUUID(), icon: '', isolated: false, theme: null, mode: 'system', sync: true, complete: true, pinned: [], tabs: [], bookmarks: {}, ...space}))});

test('a file imports as new Spaces after the ones here, with its pins, tabs and bookmarks; a kept one is kept here, recorded once the browser has it', async () => {
  const text = fileOf([
    {name: 'Work', pinned: [{type: 'folder', title: 'Inbox', keep: true, children: [tab('mail')]}], tabs: [tab('docs')], bookmarks: {space: [{type: 'url', title: 'Wiki', url: 'https://wiki.example/'}]}},
    {name: 'Private', isolated: true, sync: false, pinned: [tab('bank')]},
    {name: 'Skipped'},
  ]);
  const result = await caller.spaces.import({...A, text, indexes: [0, 1]});
  assert.deepEqual(result.spaces.map(space => [space.name, space.sync]), [['Work', true], ['Private', false]]);
  assert.deepEqual([result.refused, result.deferred, result.linksLeftOut], [0, 0, 0]);
  const [, work, kept] = browser.spaces;
  assert.deepEqual(browser.spaces.map(space => space.name), ['Personal', 'Work', 'Private']);
  assert.deepEqual([work.afterSpaceId, kept.afterSpaceId], [HOME, work.spaceId]);
  assert.deepEqual(work.entries.map(entry => entry.title), ['Inbox', 'mail', 'docs']);
  assert.deepEqual(work.bookmarks.map(row => [row.root, row.title]), [['space', 'Wiki']]);
  assert.notEqual(kept.groupKey, 'default', 'an isolated Space gets a group of its own');
  assert.deepEqual(Object.keys(choices()), [kept.spaceId]);
  assert.equal(choices()[kept.spaceId].sync, false);
  assert.deepEqual(calls[0].choicesBefore, {}, 'the choice is recorded after the browser applied the import');
  const listed = await caller.spaces.list(A);
  assert.deepEqual(listed.spaces.map(space => [space.name, space.sync]), [['Personal', true], ['Work', true], ['Private', false]]);
});

test('list counts exactly what the Spaces-file trees count, in browser order', async () => {
  const x = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const [home] = browser.spaces, work = x(2), later = x(3);
  browser.spaces = [
    {spaceId: work, groupKey: 'default', afterSpaceId: HOME, name: 'Work', icon: '💼', entries: [
      {entryId: x(10), kind: 'folder', pinned: true, parentId: null, afterId: null, title: 'Pinned folder', titleMode: 'manual', keepInSpace: true},
      {entryId: x(11), kind: 'tab', pinned: true, parentId: x(10), afterId: null, title: 'Nested pin', titleMode: 'manual', launchUrl: 'https://pin.example/', keepInSpace: true},
      {entryId: x(12), kind: 'tab', pinned: true, parentId: null, afterId: x(10), title: 'Root pin', titleMode: 'manual', launchUrl: 'https://root.example/', keepInSpace: true},
      {entryId: x(13), kind: 'folder', pinned: true, parentId: null, afterId: x(12), title: 'Empty pin folder', titleMode: 'manual', keepInSpace: true},
      {entryId: x(14), kind: 'folder', pinned: false, parentId: null, afterId: null, title: 'Tab folder', titleMode: 'manual', keepInSpace: true},
      {entryId: x(15), kind: 'tab', pinned: false, parentId: x(14), afterId: null, title: 'Nested tab', titleMode: 'manual', launchUrl: 'https://tab.example/', keepInSpace: true},
    ], bookmarks: [
      {uuid: x(20), kind: 'folder', root: 'bar', parentId: null, afterId: null, title: 'Bar folder'},
      {uuid: x(21), kind: 'url', root: 'bar', parentId: x(20), afterId: null, title: 'Bar link', url: 'https://bar.example/'},
      {uuid: x(22), kind: 'folder', root: 'bar', parentId: null, afterId: x(20), title: 'Empty bar folder'},
      {uuid: x(23), kind: 'url', root: 'space', parentId: null, afterId: null, title: 'Space link', url: 'https://space.example/'},
      {uuid: x(24), kind: 'folder', root: 'mobile', parentId: null, afterId: null, title: 'Mobile folder'},
      {uuid: x(25), kind: 'url', root: 'mobile', parentId: x(24), afterId: null, title: 'Mobile link', url: 'https://mobile.example/'},
      {uuid: x(26), kind: 'url', root: 'legacy', parentId: null, afterId: null, title: 'Unknown root', url: 'https://legacy.example/'},
    ]},
    home,
    {spaceId: later, groupKey: 'default', afterSpaceId: work, name: 'Later', icon: ''},
  ];
  const file = spacesFile(browser, {spaceIds: [], sync: () => true, now: new Date('2026-12-03T12:00:00Z'), appVersion: 'test'});
  const groupBySpace = new Map(browser.spaces.map(space => [space.spaceId, space.groupKey]));
  const expected = file.spaces.map(space => ({spaceId: space.id, groupKey: groupBySpace.get(space.id), name: space.name, icon: space.icon, isolated: space.isolated, sync: space.sync, complete: space.complete, ...countsOf(space)}));
  const listed = await caller.spaces.list(A);
  assert.deepEqual(listed.spaces, expected);
  assert.deepEqual(listed.spaces.map(space => [space.name, space.pins, space.tabs, space.bookmarks, space.complete]), [['Personal', 0, 0, 0, true], ['Work', 2, 1, 3, true], ['Later', 0, 0, 0, false]]);
});

test('spaces.list reports accurate groupKey across single-Space, shared-group, and isolated-group states', async () => {
  const solo = await caller.spaces.list(A);
  assert.deepEqual(solo.spaces.map(space => [space.name, space.groupKey, space.isolated]), [['Personal', 'default', false]]);

  const workId = '00000000-0000-4000-8000-000000000002';
  const bankId = '00000000-0000-4000-8000-000000000003';
  const bankGroup = '00000000-0000-4000-8000-000000000099';
  browser.groups.push({groupKey: bankGroup, isolated: true, contentLoaded: true});
  browser.spaces.push(
    {spaceId: workId, groupKey: 'default', afterSpaceId: HOME, name: 'Work', icon: '', entries: [], bookmarks: []},
    {spaceId: bankId, groupKey: bankGroup, afterSpaceId: workId, name: 'Bank', icon: '', entries: [], bookmarks: []},
  );
  const listed = await caller.spaces.list(A);
  assert.deepEqual(listed.spaces.map(space => [space.name, space.groupKey, space.isolated]), [
    ['Personal', 'default', false],
    ['Work', 'default', false],
    ['Bank', bankGroup, true],
  ]);
});

test('Space ordering preserves the browser’s duplicate and broken-chain behavior', () => {
  const a = {spaceId: 'a', afterSpaceId: null};
  const b = {spaceId: 'b', afterSpaceId: 'a'};
  const duplicate = {spaceId: 'a', afterSpaceId: 'b'};
  const sibling = {spaceId: 'c', afterSpaceId: 'a'};
  assert.deepEqual(orderedSpaces([a, b, duplicate]), [a, b]);
  assert.deepEqual(orderedSpaces([a, b, sibling]), [a, sibling, b]);
  const original = [a, b];
  orderedSpaces(original).reverse();
  assert.deepEqual(original, [a, b]);
});

test('list and export agree when sibling IDs repeat in a reachable or broken chain', async () => {
  const [space] = browser.spaces;
  const rows = [['a', null], ['b', 'a'], ['a', 'b'], ['c', 'missing'], ['c', 'missing']];
  space.bookmarks = rows.map(([uuid, afterId]) => ({uuid, afterId, parentId: null, root: 'space', kind: 'url', title: uuid, url: 'https://example.org/'}));
  space.entries = rows.map(([entryId, afterId]) => ({entryId, afterId, parentId: null, kind: 'tab', pinned: true, title: entryId, titleMode: 'manual', keepInSpace: true}));
  const [exported] = spacesFile(browser, {spaceIds: [], sync: () => true, now: new Date(0), appVersion: 'test'}).spaces;
  const [listed] = (await caller.spaces.list(A)).spaces;
  assert.deepEqual(countsOf(exported), {tabs: 0, pins: 4, bookmarks: 4});
  assert.deepEqual({tabs: listed.tabs, pins: listed.pins, bookmarks: listed.bookmarks}, countsOf(exported));
});

test('the spaces.list row pass counts 10,000 bookmarks in under 5 ms', () => {
  const x = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  browser.spaces[0].bookmarks = Array.from({length: 10_000}, (_, index) => ({uuid: x(index + 100), kind: 'url', root: 'bar', parentId: null, afterId: null, title: `Link ${index}`, url: `https://example.org/${index}`}));
  const times = [];
  for (let run = 0; run < 7; run++) {
    const started = performance.now();
    const rows = orderedSpaces(browser.spaces).map(space => ({spaceId: space.spaceId, ...countsOfExport(space)}));
    times.push(performance.now() - started);
    assert.equal(rows[0].bookmarks, 10_000);
  }
  const median = times.sort((a, b) => a - b)[3];
  assert.ok(median < 5, `the spaces.list row pass counted 10,000 bookmarks in a median ${median.toFixed(3)} ms (${times.map(time => time.toFixed(3)).join(', ')})`);
});

test('a call the browser refuses for a stale base is sent again, and what it refuses for good is counted', async () => {
  behave = call => {
    if (call === 1) browser.exportRevision++; // Something else changed the browser's Spaces first.
    if (call === 2) return new Set([2]);
  };
  const result = await caller.spaces.import({...A, text: fileOf([{name: 'Work', pinned: [tab('a'), tab('b')]}]), indexes: [0]});
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].ops, calls[0].ops, 'the same operations, sent again');
  assert.equal(result.refused, 1);
  assert.deepEqual(browser.spaces.at(-1).entries.map(entry => entry.title), ['a']);
});

test('an import that stops part way keeps what the browser took, and the Spaces of it kept where they came from stay kept', async () => {
  const pins = Array.from({length: 600}, (_, index) => tab(`p${index}`));
  behave = call => { if (call === 2) throw Error('the browser went away'); };
  await assert.rejects(caller.spaces.import({...A, text: fileOf([{name: 'Private', sync: false, pinned: pins}, {name: 'Later', sync: false}]), indexes: [0, 1]}), /went away/);
  const taken = browser.spaces.at(-1);
  assert.equal(taken.name, 'Private');
  assert.equal(taken.entries.length, 511);
  assert.deepEqual(Object.entries(choices()).filter(([, choice]) => !choice.sync).map(([spaceId]) => spaceId).includes(taken.spaceId), true);
  assert.equal(browser.spaces.some(space => space.name === 'Later'), false);
  assert.equal(Object.keys(choices()).length, 2, 'the Space that never came has no choice (the first test\'s one stays)');
});

test('a kept Space in a new isolated group the browser queues is kept here from the same import', async () => {
  unloaded = true;
  const result = await caller.spaces.import({...A, text: fileOf([{name: 'Bank', isolated: true, sync: false, pinned: [tab('bank')]}]), indexes: [0]});
  assert.ok(result.deferred > 0, 'the browser queued the Space and its pin');
  const queued = browser.spaces.at(-1);
  assert.equal(queued.name, 'Bank');
  assert.equal(choices()[queued.spaceId]?.sync, false);
});

test('a file that is not a Spaces file is refused with words', async () => {
  await assert.rejects(caller.spaces.import({...A, text: '{"format":"other"}', indexes: [0]}), {message: /isn’t a Spaces file/});
  assert.equal(calls.length, 0);
});

test('spaces.remapSpace preserves sync choice, remaps non-home & home memory + chat toolState, live folders, and shared collections', async () => {
  const fromSpace = '00000000-0000-4000-8000-000000000101';
  const toSpace = '00000000-0000-4000-8000-000000000202';
  const otherSpace = '00000000-0000-4000-8000-000000000303';
  const oldLiveFolder = '00000000-0000-4000-8000-000000000401';
  const newLiveFolder = '00000000-0000-4000-8000-000000000402';
  const oldSharedFolder = '00000000-0000-4000-8000-000000000501';
  const newSharedFolder = '00000000-0000-4000-8000-000000000502';
  const oldFollowedItem = '00000000-0000-4000-8000-000000000601';
  const newFollowedItem = '00000000-0000-4000-8000-000000000602';
  const userTab = '00000000-0000-4000-8000-000000000701';
  const copiedLiveA = '00000000-0000-4000-8000-000000000801';
  const copiedLiveB = '00000000-0000-4000-8000-000000000802';
  const oldLiveItemA = itemEntryId(oldLiveFolder, 'item-a');
  const oldLiveItemB = itemEntryId(oldLiveFolder, 'item-b');

  const daemon = server.running.daemon;
  const controlRoot = daemon.data.paths.accountRoot(0);
  const taskRoot = daemon.data.paths.accountTaskRoot(0);

  // 1. Sync choice: keep `fromSpace` local-only ("On this Mac only").
  await caller.spaces.setSync({...A, spaceId: fromSpace, sync: false});

  // 2. Agent memory: `.dream-state.json` has `HOME` as home and `fromSpace` mapped to `spaces/work-00000101` with a real file on disk.
  const workFolder = 'spaces/work-00000101';
  const workDir = path.join(taskRoot, 'memory', workFolder);
  mkdirSync(workDir, {recursive: true});
  writeFileSync(path.join(workDir, 'notes.md'), '# Work notes\n');
  mkdirSync(path.join(controlRoot, 'memory-private'), {recursive: true});
  writeFileSync(path.join(controlRoot, 'memory-private', '.dream-state.json'), JSON.stringify({
    aux: {
      spaces: {
        home: HOME,
        folders: {[fromSpace]: workFolder},
        names: {[HOME]: 'Personal', [fromSpace]: 'Work'},
        profiles: {Default: fromSpace},
      },
    },
  }));

  // 3. Chats: one chat in `fromSpace`, one in `otherSpace`.
  const bindings = await api.bindings();
  const movedChat = await caller.sessions.create({...A, title: 'Work chat'});
  const otherChat = await caller.sessions.create({...A, title: 'Other chat'});
  const db = daemon.data.stateSqlite(0);
  db.prepare('UPDATE sessions SET tool_state = ? WHERE id = ?').run(JSON.stringify({memory: {space: fromSpace}}), movedChat.id);
  db.prepare('UPDATE sessions SET tool_state = ? WHERE id = ?').run(JSON.stringify({memory: {space: otherSpace}}), otherChat.id);

  // 4. Live folder: `oldLiveFolder` has 1 unread (`item-a`), 1 read (`item-b`), 1 released (`item-c`), and copied non-canonical items in `toSpace`.
  const liveId = '00000000-0000-4000-8000-000000000901';
  writeFileSync(path.join(controlRoot, 'live-folders.json'), JSON.stringify({
    version: 1,
    device: 'dev-1',
    folders: [{
      id: liveId,
      entryId: oldLiveFolder,
      source: {kind: 'feed', url: 'https://example.org/feed.xml'},
      stamp: {t: 100, d: 'dev-1'},
      primed: true,
      named: true,
      read: {'item-b': 2},
      released: ['item-c'],
    }],
    local: {
      [liveId]: {
        placed: true,
        checkedAt: 100,
        items: [
          {key: 'item-a', title: 'Item A', url: 'https://example.org/a', version: 1},
          {key: 'item-b', title: 'Item B', url: 'https://example.org/b', version: 2},
          {key: 'item-c', title: 'Item C', url: 'https://example.org/c', version: 1},
        ],
        seen: [oldLiveItemA, oldLiveItemB],
      },
    },
  }));

  // 5. Shared collections: shared Space, shared folder, followed Space, and followed folder.
  writeFileSync(path.join(controlRoot, 'collections.json'), JSON.stringify({
    version: 1,
    owner: 'user-1',
    listedAt: Date.now(),
    shared: [
      {id: 'aaaaaaaaaaaaaaaaaaaaaaaa', sourceKey: `space:${fromSpace}`, kind: 'space', title: 'Work', icon: '', itemCount: 1, revision: 1, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', fromHere: true, kept: false, sharedByName: null},
      {id: 'bbbbbbbbbbbbbbbbbbbbbbbb', sourceKey: `folder:${oldSharedFolder}`, kind: 'folder', title: 'Docs', icon: '', itemCount: 1, revision: 1, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', fromHere: true, kept: false, sharedByName: null},
    ],
    sent: {[`space:${fromSpace}`]: 'hash-space', [`folder:${oldSharedFolder}`]: 'hash-folder'},
    held: {[`space:${fromSpace}`]: {hash: 'h1', kept: false, storage: false, message: 'held'}},
    following: [
      {id: '00000000-0000-4000-8000-000000001001', collectionId: 'cccccccccccccccccccccccc', kind: 'space', title: 'Followed Space', icon: '', target: {kind: 'space', spaceId: fromSpace}, map: {k1: oldFollowedItem}, released: [], revision: 1, updatedAt: '2026-12-01T00:00:00Z', checkedAt: 100},
      {id: '00000000-0000-4000-8000-000000001002', collectionId: 'dddddddddddddddddddddddd', kind: 'folder', title: 'Followed Folder', icon: '', target: {kind: 'folder', spaceId: fromSpace, entryId: oldSharedFolder}, map: {k2: oldFollowedItem}, released: [], revision: 1, updatedAt: '2026-12-01T00:00:00Z', checkedAt: 100},
    ],
  }));

  // Destination Space already committed in browser with copied entries (including copied non-canonical live items + a user tab).
  const targetGroup = '00000000-0000-4000-8000-000000000088';
  browser.groups.push({groupKey: targetGroup, isolated: true, contentLoaded: true});
  browser.spaces.push({
    spaceId: toSpace,
    groupKey: targetGroup,
    afterSpaceId: HOME,
    name: 'Work',
    icon: '',
    entries: [
      {entryId: newLiveFolder, kind: 'folder', pinned: true, parentId: null, afterId: null, title: 'Feed', titleMode: 'manual', keepInSpace: true},
      {entryId: copiedLiveA, kind: 'tab', pinned: true, parentId: newLiveFolder, afterId: null, title: 'Item A', titleMode: 'manual', launchUrl: 'https://example.org/a', keepInSpace: true},
      {entryId: copiedLiveB, kind: 'tab', pinned: true, parentId: newLiveFolder, afterId: copiedLiveA, title: 'Item B', titleMode: 'manual', launchUrl: 'https://example.org/b', keepInSpace: true},
      {entryId: userTab, kind: 'tab', pinned: true, parentId: newLiveFolder, afterId: copiedLiveB, title: 'My note', titleMode: 'manual', launchUrl: 'https://mine.example/', keepInSpace: true},
      {entryId: newSharedFolder, kind: 'folder', pinned: false, parentId: null, afterId: null, title: 'Docs', titleMode: 'manual', keepInSpace: true},
    ],
    bookmarks: [],
  });

  const notifications = [];
  const offNotify = bindings.onAgentFileChange((accountId, change) => notifications.push([accountId, change]));

  const entryMap = {
    [oldLiveFolder]: newLiveFolder,
    [oldLiveItemA]: copiedLiveA,
    [oldLiveItemB]: copiedLiveB,
    [oldSharedFolder]: newSharedFolder,
    [oldFollowedItem]: newFollowedItem,
  };
  const reply = await caller.spaces.remapSpace({...A, fromSpaceId: fromSpace, toSpaceId: toSpace, entryMap});
  offNotify();

  assert.equal(reply.ok, true);
  assert.equal(reply.remappedMemory, true);
  assert.equal(reply.remappedChats, 1);
  assert.equal(reply.remappedLiveFolders, 1);
  assert.equal(reply.remappedCollections, 4);

  // Sync choice carried over to `toSpace`.
  assert.equal(choices()[toSpace]?.sync, false);

  // Memory ownership remapped to exact same folder on disk, profile binding cleared, agent sync notified.
  const mem = readMemorySpaces(controlRoot);
  assert.equal(mem.home, HOME);
  assert.equal(mem.folders[toSpace], workFolder);
  assert.equal(mem.folders[fromSpace], undefined);
  assert.ok(existsSync(path.join(workDir, 'notes.md')), 'original folder on disk stays intact with zero files copied');
  const dreamState = JSON.parse(readFileSync(path.join(controlRoot, 'memory-private', '.dream-state.json'), 'utf8'));
  assert.equal(dreamState.aux.spaces.names[toSpace], 'Work');
  assert.equal(dreamState.aux.spaces.names[fromSpace], undefined);
  assert.equal(dreamState.aux.spaces.profiles.Default, undefined);
  assert.ok(notifications.some(([accountId]) => accountId === 0), 'agent file sync notified');
  const projection = memoryProjection(taskRoot, mem);
  assert.equal(projection.wirePath(`memory/${workFolder}/notes.md`), `browser/agent-files/v1/memory/${toSpace}/notes.md`);

  // Chat `toolState.memory.space` remapped only for chats in `fromSpace`.
  const readSpace = id => JSON.parse(db.prepare('SELECT tool_state FROM sessions WHERE id = ?').get(id).tool_state).memory?.space;
  assert.equal(readSpace(movedChat.id), toSpace);
  assert.equal(readSpace(otherChat.id), otherSpace);

  // Live folders remapped with canonical entries, user tab preserved, read/released/unread preserved.
  const liveMarks = await caller.liveFolders.marks(A);
  const liveFolderMark = liveMarks.folders.find(row => row.id === liveId);
  assert.equal(liveFolderMark?.entryId, newLiveFolder);
  assert.equal(liveFolderMark?.unread, 1);
  assert.deepEqual(liveMarks.unread, [itemEntryId(newLiveFolder, 'item-a')]);
  const targetEntries = browser.spaces.find(space => space.spaceId === toSpace).entries.filter(entry => entry.parentId === newLiveFolder).map(entry => entry.entryId);
  assert.ok(targetEntries.includes(userTab), 'user-added tab in live folder preserved');
  assert.ok(targetEntries.includes(itemEntryId(newLiveFolder, 'item-a')));
  assert.ok(targetEntries.includes(itemEntryId(newLiveFolder, 'item-b')));
  assert.ok(!targetEntries.includes(copiedLiveA) && !targetEntries.includes(copiedLiveB), 'copied non-canonical live items replaced');

  // Shared collections remapped (shared sourceKey + sent + held + remapped map, and followed targets + maps).
  const savedCollections = JSON.parse(readFileSync(path.join(controlRoot, 'collections.json'), 'utf8'));
  assert.deepEqual(savedCollections.shared.map(row => row.sourceKey), [`space:${toSpace}`, `folder:${newSharedFolder}`]);
  assert.equal(savedCollections.sent[`space:${toSpace}`], 'hash-space');
  assert.equal(savedCollections.sent[`space:${fromSpace}`], undefined);
  assert.equal(savedCollections.held[`space:${toSpace}`]?.message, 'held');
  assert.equal(savedCollections.remapped[`space:${fromSpace}`], `space:${toSpace}`);
  assert.deepEqual(savedCollections.following.map(row => row.target), [
    {kind: 'space', spaceId: toSpace},
    {kind: 'folder', spaceId: toSpace, entryId: newSharedFolder},
  ]);
  assert.equal(savedCollections.following[0].map.k1, newFollowedItem);
  assert.equal(savedCollections.following[1].map.k2, newFollowedItem);

  // Also test remapping the HOME Space itself (`home: HOME -> newHome`).
  const newHome = '00000000-0000-4000-8000-000000000999';
  const homeReply = await caller.spaces.remapSpace({...A, fromSpaceId: HOME, toSpaceId: newHome, entryMap: {}});
  assert.equal(homeReply.remappedMemory, true);
  const afterHome = readMemorySpaces(controlRoot);
  assert.equal(afterHome.home, newHome);
  assert.equal(afterHome.folders[toSpace], workFolder);

  // Also test portable folder claim: a synced Space folder `spaces/space-<id>` not yet in `.dream-state.json`
  // is claimed by `toSpaceId` on remap with zero files copied.
  const syncedFrom = '00000000-0000-4000-8000-000000000771';
  const syncedTo = '00000000-0000-4000-8000-000000000772';
  const portableDir = path.join(taskRoot, 'memory', 'spaces', `space-${syncedFrom}`);
  mkdirSync(portableDir, {recursive: true});
  writeFileSync(path.join(portableDir, 'facts.md'), '# Synced facts\n');
  const portableReply = await caller.spaces.remapSpace({...A, fromSpaceId: syncedFrom, toSpaceId: syncedTo, entryMap: {}});
  assert.equal(portableReply.remappedMemory, true);
  const afterPortable = readMemorySpaces(controlRoot);
  assert.equal(afterPortable.folders[syncedTo], `spaces/space-${syncedFrom}`);
  assert.equal(memoryProjection(taskRoot, afterPortable).wirePath(`memory/spaces/space-${syncedFrom}/facts.md`), `browser/agent-files/v1/memory/${syncedTo}/facts.md`);
});

test('spaces.list fills unloaded isolated groups from settled state and reflects updates to organization-sync.json', async () => {
  const controlRoot = server.running.daemon.data.paths.accountRoot(0);
  const orgFile = path.join(controlRoot, 'organization-sync.json');
  const bankId = '00000000-0000-4000-8000-000000000333';
  const bankGroup = '00000000-0000-4000-8000-000000000334';
  browser.groups.push({groupKey: bankGroup, isolated: true, contentLoaded: false});
  browser.spaces.push({spaceId: bankId, groupKey: bankGroup, afterSpaceId: HOME, name: 'Bank', icon: ''});
  try {
    writeFileSync(orgFile, JSON.stringify({
      base: {account: {spaceSync: {[bankId]: {v: false, t: 100}}}},
      lastExport: {
        spaceSync: {},
        spaces: [{
          spaceId: bankId, groupKey: bankGroup, afterSpaceId: HOME, name: 'Bank', icon: '',
          entries: [{entryId: '00000000-0000-4000-8000-000000000335', kind: 'tab', pinned: true, parentId: null, afterId: null, title: 'Login', titleMode: 'manual', launchUrl: 'https://bank.example/', keepInSpace: true}],
          bookmarks: [],
        }],
      },
    }));
    const listed = await caller.spaces.list(A);
    const bank = listed.spaces.find(space => space.spaceId === bankId);
    assert.deepEqual({pins: bank.pins, tabs: bank.tabs, bookmarks: bank.bookmarks, complete: bank.complete, sync: bank.sync}, {pins: 1, tabs: 0, bookmarks: 0, complete: true, sync: false});

    // Update organization-sync.json and confirm the stat-validated cache refreshes immediately.
    writeFileSync(`${orgFile}.tmp`, JSON.stringify({
      base: {account: {spaceSync: {[bankId]: {v: true, t: 200}}}},
      lastExport: {spaceSync: {}, spaces: [{spaceId: bankId, groupKey: bankGroup, afterSpaceId: HOME, name: 'Bank', icon: '', entries: [], bookmarks: []}]},
    }));
    renameSync(`${orgFile}.tmp`, orgFile);
    const refreshed = await caller.spaces.list(A);
    const bankAfter = refreshed.spaces.find(space => space.spaceId === bankId);
    assert.deepEqual({pins: bankAfter.pins, complete: bankAfter.complete, sync: bankAfter.sync}, {pins: 0, complete: true, sync: true});
  } finally {
    rmSync(orgFile, {force: true});
  }
});
