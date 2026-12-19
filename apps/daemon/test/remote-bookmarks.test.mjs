// Paired-phone Space bookmarks sync (`remoteControl.bookmarks`): unit coverage of tree building, stale retries, unloaded
// isolated Spaces, idempotency and recursive folder deletion, plus end-to-end `callProcedure` over the real extension bridge.
import assert from 'node:assert/strict';
import {after, before, beforeEach, test} from 'node:test';
import {createRemoteBookmarks, BOOKMARKS_PROCEDURE} from '../src/remote/bookmarks.ts';
import {startTestDaemon} from './helpers.mjs';

const HOME = '00000000-0000-4000-8000-000000000001';
const WORK = '00000000-0000-4000-8000-000000000002';
const ISOLATED = '00000000-0000-4000-8000-000000000003';
const F1 = '10000000-0000-4000-8000-000000000001';
const F2 = '10000000-0000-4000-8000-000000000002';
const B1 = '20000000-0000-4000-8000-000000000001';
const B2 = '20000000-0000-4000-8000-000000000002';
const B3 = '20000000-0000-4000-8000-000000000003';
const B4 = '20000000-0000-4000-8000-000000000004';

function mockBrowser(initial) {
  const state = structuredClone(initial);
  const appliedOps = [];
  let failStaleCount = 0;

  const apply = async (_accountId, {baseExportRevision, ops}) => {
    if (failStaleCount > 0) {
      failStaleCount--;
      state.exportRevision++;
      throw Object.assign(new Error('STALE_BASE: revision changed'), {code: 'STALE_BASE'});
    }
    if (baseExportRevision !== state.exportRevision) {
      throw Object.assign(new Error('STALE_BASE: revision mismatch'), {code: 'STALE_BASE'});
    }
    const results = ops.map((op, index) => {
      appliedOps.push(op);
      if (op.op === 'upsertBookmark') {
        const space = state.spaces.find(candidate => candidate.spaceId === op.spaceId);
        if (!space) return {index, status: 'rejected', code: 'INVALID_SPACE'};
        space.bookmarks ??= [];
        const existingIndex = space.bookmarks.findIndex(row => row.uuid === op.uuid);
        const row = {
          uuid: op.uuid,
          kind: op.kind,
          root: op.root,
          parentId: op.parentId ?? null,
          afterId: op.afterId ?? null,
          title: op.title,
          ...(op.kind === 'url' ? {url: op.url} : {}),
        };
        if (existingIndex >= 0) space.bookmarks[existingIndex] = row;
        else space.bookmarks.push(row);
        return {index, status: 'applied'};
      }
      if (op.op === 'removeBookmark') {
        const space = state.spaces.find(candidate => (candidate.bookmarks ?? []).some(row => row.uuid === op.uuid));
        if (!space) return {index, status: 'unchanged'};
        const hasChild = space.bookmarks.some(row => row.parentId === op.uuid);
        if (hasChild) return {index, status: 'rejected', code: 'BOOKMARK_NOT_EMPTY'};
        const idx = space.bookmarks.findIndex(row => row.uuid === op.uuid);
        const removed = space.bookmarks.splice(idx, 1)[0];
        // Re-link any sibling that pointed after the removed row.
        for (const sibling of space.bookmarks) {
          if (sibling.root === removed.root && sibling.parentId === removed.parentId && sibling.afterId === removed.uuid) {
            sibling.afterId = removed.afterId;
          }
        }
        return {index, status: 'applied'};
      }
      return {index, status: 'rejected', code: 'INVALID_OPERATION'};
    });
    return {exportRevision: ++state.exportRevision, results};
  };

  return {
    state,
    appliedOps,
    failNextStale(count) { failStaleCount = count; },
    apply,
  };
}

test('list builds ordered per-Space bookmark trees, merges unloaded isolated Spaces from settled state, and recovers orphans', async () => {
  const browser = mockBrowser({
    exportRevision: 7,
    groups: [
      {groupKey: 'default', isolated: false, contentLoaded: true},
      {groupKey: 'iso-1', isolated: true, contentLoaded: false},
    ],
    spaces: [
      {spaceId: WORK, groupKey: 'default', afterSpaceId: HOME, name: 'Work', icon: '💼', bookmarkHome: false, bookmarks: [
        {uuid: B2, kind: 'url', root: 'space', parentId: F1, afterId: B1, title: 'Docs', url: 'https://docs.example/'},
        {uuid: B1, kind: 'url', root: 'space', parentId: F1, afterId: null, title: 'Dashboard', url: 'https://dash.example/'},
        {uuid: F1, kind: 'folder', root: 'space', parentId: null, afterId: null, title: 'Engineering'},
        // Orphan referencing a non-existent folder still surfaces at root rather than disappearing.
        {uuid: B3, kind: 'url', root: 'space', parentId: '99999999-0000-4000-8000-000000000000', afterId: F1, title: 'Orphan', url: 'https://orphan.example/'},
      ]},
      {spaceId: HOME, groupKey: 'default', afterSpaceId: null, name: 'Personal', icon: '🏠', bookmarkHome: true, bookmarks: [
        {uuid: B4, kind: 'url', root: 'bar', parentId: null, afterId: null, title: 'News', url: 'https://news.example/'},
      ]},
      {spaceId: ISOLATED, groupKey: 'iso-1', afterSpaceId: WORK, name: 'Bank', icon: '🏦'},
    ],
  });

  const settled = {
    registers: {[ISOLATED]: {v: false, t: 100}},
    exported: {},
    lastExport: {
      spaces: [{
        spaceId: ISOLATED, groupKey: 'iso-1', afterSpaceId: WORK, name: 'Bank', icon: '🏦', bookmarkHome: false,
        bookmarks: [{uuid: B1, kind: 'url', root: 'space', parentId: null, afterId: null, title: 'Portal', url: 'https://bank.example/'}],
      }],
    },
  };

  const service = createRemoteBookmarks({
    exportState: async () => structuredClone(browser.state),
    apply: browser.apply,
    exclusive: async (_accountId, action) => action(),
    settled: async () => settled,
    readChoices: async () => ({}),
    changed: () => {},
  });

  const result = await service.call(0, {action: 'list', accountId: 99});
  assert.equal(result.exportRevision, 7);
  assert.deepEqual(result.spaces.map(s => [s.id, s.name, s.bookmarkHome, s.isolated, s.sync, s.complete]), [
    [HOME, 'Personal', true, false, true, true],
    [WORK, 'Work', false, false, true, true],
    [ISOLATED, 'Bank', false, true, false, true],
  ]);
  assert.deepEqual(result.spaces[0].bookmarks.bar, [
    {id: B4, kind: 'url', root: 'bar', parentId: null, title: 'News', url: 'https://news.example/'},
  ]);
  assert.deepEqual(result.spaces[1].bookmarks.space, [
    {
      id: F1, kind: 'folder', root: 'space', parentId: null, title: 'Engineering',
      children: [
        {id: B1, kind: 'url', root: 'space', parentId: F1, title: 'Dashboard', url: 'https://dash.example/'},
        {id: B2, kind: 'url', root: 'space', parentId: F1, title: 'Docs', url: 'https://docs.example/'},
      ],
    },
    {id: B3, kind: 'url', root: 'space', parentId: null, title: 'Orphan', url: 'https://orphan.example/'},
  ]);
  assert.deepEqual(result.spaces[2].bookmarks.space, [
    {id: B1, kind: 'url', root: 'space', parentId: null, title: 'Portal', url: 'https://bank.example/'},
  ]);
});

test('list falls back to settled lastExport when the browser is not connected yet', async () => {
  const service = createRemoteBookmarks({
    exportState: async () => { throw Object.assign(new Error('Organization browser profile is not connected'), {code: 'BROWSER_NOT_READY'}); },
    apply: async () => { throw new Error('unexpected apply'); },
    exclusive: async (_id, action) => action(),
    settled: async () => ({
      registers: {},
      exported: {},
      lastExport: {
        groups: [{groupKey: 'default', isolated: false, contentLoaded: true}],
        spaces: [{spaceId: HOME, groupKey: 'default', afterSpaceId: null, name: 'Personal', icon: '', bookmarkHome: true,
          bookmarks: [{uuid: B1, kind: 'url', root: 'bar', parentId: null, afterId: null, title: 'Aux', url: 'https://withaux.com/'}]}],
      },
    }),
    readChoices: async () => ({}),
    changed: () => {},
  });

  const listed = await service.call(0, {action: 'list'});
  assert.equal(listed.exportRevision, 0);
  assert.equal(listed.spaces.length, 1);
  assert.equal(listed.spaces[0].bookmarks.bar[0].url, 'https://withaux.com/');
});

test('add, update and remove handle defaults, sibling order, idempotency, STALE_BASE retries, bottom-up folder removal, and sync notification', async () => {
  const browser = mockBrowser({
    exportRevision: 1,
    groups: [{groupKey: 'default', isolated: false, contentLoaded: true}],
    spaces: [
      {spaceId: HOME, groupKey: 'default', afterSpaceId: null, name: 'Personal', icon: '', bookmarkHome: true, bookmarks: [
        {uuid: B1, kind: 'url', root: 'bar', parentId: null, afterId: null, title: 'First', url: 'https://first.example/'},
      ]},
      {spaceId: WORK, groupKey: 'default', afterSpaceId: HOME, name: 'Work', icon: '', bookmarkHome: false, bookmarks: []},
    ],
  });
  const changes = [];
  const service = createRemoteBookmarks({
    exportState: async () => structuredClone(browser.state),
    apply: browser.apply,
    exclusive: async (_id, action) => action(),
    settled: async () => null,
    readChoices: async () => ({}),
    changed: (accountId, event) => changes.push({accountId, event}),
  });

  // Home Space defaults to `bar` and appends after B1; also retries once on STALE_BASE.
  browser.failNextStale(1);
  const addedHome = await service.call(0, {action: 'add', spaceId: HOME, id: B2.toUpperCase(), title: 'Second', url: 'https://second.example/'});
  assert.deepEqual(addedHome, {exportRevision: 3, id: B2, spaceId: HOME, root: 'bar', parentId: null, deferred: false});
  assert.equal(browser.appliedOps.at(-1).afterId, B1);
  assert.equal(changes.length, 1);

  // Idempotent retry with the same UUID returns without applying or notifying again.
  const retry = await service.call(0, {action: 'add', spaceId: HOME, id: B2, title: 'Second', url: 'https://second.example/'});
  assert.equal(retry.id, B2);
  assert.equal(changes.length, 1);

  // Non-home Space rejects `bar`, defaults to `space`, supports nested folders + items.
  await assert.rejects(service.call(0, {action: 'add', spaceId: WORK, root: 'bar', title: 'Bad', url: 'https://bad.example/'}), /Only the home Space/);
  const folder = await service.call(0, {action: 'add', spaceId: WORK, kind: 'folder', id: F1, title: 'Specs'});
  assert.equal(folder.root, 'space');
  const nestedFolder = await service.call(0, {action: 'add', spaceId: WORK, kind: 'folder', parentId: F1, id: F2, title: 'API'});
  assert.equal(nestedFolder.root, 'space');
  const nestedLink = await service.call(0, {action: 'add', spaceId: WORK, parentId: F2, id: B3, title: 'OpenAPI', url: 'https://api.example/'});
  assert.equal(nestedLink.parentId, F2);

  // Update preserves sibling order (`afterId: B1` stays intact for B2).
  await service.call(0, {action: 'update', id: B2, title: 'Second Renamed'});
  const updatedOp = browser.appliedOps.at(-1);
  assert.equal(updatedOp.title, 'Second Renamed');
  assert.equal(updatedOp.url, 'https://second.example/');
  assert.equal(updatedOp.afterId, B1);

  // Recursive folder removal emits bottom-up ops (B3 -> F2 -> F1) so Chromium never hits BOOKMARK_NOT_EMPTY.
  const removed = await service.call(0, {action: 'remove', id: F1});
  assert.deepEqual(removed, {exportRevision: browser.state.exportRevision, id: F1, removed: true, removedCount: 3, deferred: false});
  assert.deepEqual(browser.appliedOps.slice(-3).map(op => [op.op, op.uuid]), [
    ['removeBookmark', B3],
    ['removeBookmark', F2],
    ['removeBookmark', F1],
  ]);

  // Removing a missing bookmark is idempotent.
  const missing = await service.call(0, {action: 'remove', id: F1});
  assert.equal(missing.removed, false);
  assert.equal(missing.removedCount, 0);
});

// End-to-end verification through `callProcedure` and a live extension bridge socket.
const server = await startTestDaemon();
const {daemon} = server.running;
const {callProcedure} = await server.bundle.loadSync();

let socket;
let bridgeBrowser;

before(async () => {
  bridgeBrowser = mockBrowser({
    exportRevision: 1,
    groups: [{groupKey: 'default', isolated: false, contentLoaded: true}],
    spaces: [
      {spaceId: HOME, groupKey: 'default', afterSpaceId: null, name: 'Personal', icon: '★', bookmarkHome: true, bookmarks: [
        {uuid: B1, kind: 'url', root: 'bar', parentId: null, afterId: null, title: 'Aux', url: 'https://withaux.com/'},
      ]},
    ],
  });
  socket = new WebSocket(`ws://127.0.0.1:${server.port}/extension-bridge/extension`, `aux.daemon.auth.${await server.token()}`);
  socket.onmessage = async event => {
    const message = JSON.parse(event.data);
    if (message.method === 'ping') return socket.send(JSON.stringify({method: 'pong'}));
    if (message.method !== 'runCommand') return;
    const {method, params} = message.command;
    try {
      const result = method === 'Aux.getOrganizationSyncState'
        ? structuredClone(bridgeBrowser.state)
        : method === 'Aux.applyRemoteOrganization'
          ? await bridgeBrowser.apply(0, params)
          : null;
      socket.send(JSON.stringify({id: message.id, result}));
    } catch (error) {
      socket.send(JSON.stringify({id: message.id, result: null, error: error.message}));
    }
  };
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error('bridge socket failed')); });
  socket.send(JSON.stringify({method: 'register', connectionId: 'bm-1', route: {accountId: 0, profileId: 'Default', browserMode: 'default'}}));
  const bridge = await daemon.bridge.instance();
  for (const deadline = Date.now() + 10_000; !bridge.listConnectedProfiles(0).length && Date.now() < deadline;) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
});

beforeEach(() => {
  bridgeBrowser.state.exportRevision = 1;
  bridgeBrowser.state.spaces[0].bookmarks = [
    {uuid: B1, kind: 'url', root: 'bar', parentId: null, afterId: null, title: 'Aux', url: 'https://withaux.com/'},
  ];
});

after(async () => {
  socket?.close();
  await server.close();
});

test('remoteControl.bookmarks runs end to end through callProcedure over the extension bridge', async () => {
  const initial = await callProcedure(daemon, 0, BOOKMARKS_PROCEDURE, {action: 'list', accountId: 42});
  assert.equal(initial.spaces.length, 1);
  assert.equal(initial.spaces[0].bookmarks.bar[0].title, 'Aux');

  const added = await callProcedure(daemon, 0, BOOKMARKS_PROCEDURE, {
    action: 'add',
    spaceId: HOME,
    id: B2,
    title: 'Docs',
    url: 'https://docs.withaux.com/',
  });
  assert.equal(added.id, B2);

  await callProcedure(daemon, 0, BOOKMARKS_PROCEDURE, {action: 'update', id: B2, title: 'Aux Docs'});
  const afterUpdate = await callProcedure(daemon, 0, BOOKMARKS_PROCEDURE, {action: 'list'});
  assert.deepEqual(afterUpdate.spaces[0].bookmarks.bar.map(b => b.title), ['Aux', 'Aux Docs']);

  const removed = await callProcedure(daemon, 0, BOOKMARKS_PROCEDURE, {action: 'remove', id: B2});
  assert.equal(removed.removed, true);
  const afterRemove = await callProcedure(daemon, 0, BOOKMARKS_PROCEDURE, {action: 'list'});
  assert.deepEqual(afterRemove.spaces[0].bookmarks.bar.map(b => b.title), ['Aux']);
});
