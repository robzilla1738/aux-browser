import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, describe, it} from 'node:test';
import {createLiveFolders, isItemOf, itemEntryId, LIVE_TIMING, mergeDefinitions} from '../src/live-folders/runtime.ts';
import {FetchError} from '../src/live-folders/source.ts';
import {sidebar} from './collection-sidebar.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'aux-live-folders-'));
after(() => rmSync(root, {recursive: true, force: true}));
const SPACE = '00000000-0000-4000-8000-000000000001';
const FEED = 'https://blog.example/feed.xml';
const item = (n, version) => ({key: `post-${n}`, title: `Post ${n}`, url: `https://blog.example/${n}`, ...version ? {version} : {}});

/** The account's copy on Drive, written only where it was last read (412 otherwise), as Drive does. */
function drive() {
  let held = null;
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  return {
    sha,
    read: async () => held && {sha: sha(held), bytes: held},
    write: async (_accountId, bytes, expected) => {
      if ((held ? sha(held) : undefined) !== expected) return false;
      held = bytes;
      return true;
    },
    folders: () => held ? JSON.parse(Buffer.from(held).toString('utf8')).folders : [],
    /** Puts these bytes there, as another Mac (or a broken one) might have. */
    put: text => { held = new TextEncoder().encode(text); },
  };
}

/** A Mac: its own folder, the browser's sidebar, a clock and a source that answers what `answers` says for its address. */
function mac({name, view = sidebar([{spaceId: SPACE, name: 'Home', tabs: ['Mine']}]), cloud = null, shouldFailApply = () => false}) {
  let clock = 1_000_000;
  const source = {answers: new Map(), seen: []};
  const driver = {kind: 'feed', everyMs: 15 * 60_000, async fetch(given, context) {
    source.seen.push({url: given.url, validators: context.validators, interactive: context.interactive});
    const answer = source.answers.get(given.url);
    if (!answer) throw new FetchError('not-found', 'blog.example has nothing at this address (404).');
    if (answer instanceof FetchError) throw answer;
    return typeof answer === 'function' ? answer(context) : answer;
  }};
  const timers = [], changes = [], closed = new Set();
  const runtime = createLiveFolders({
    // `closed`: the folders archived in the sidebar, which the export names apart.
    browser: () => ({export: async () => {
      const state = view.state();
      return {...state, spaces: state.spaces.map(space => ({...space, archivedFolders: [...closed]}))};
    }, apply: async params => {
      if (shouldFailApply()) throw Error('simulated apply failure');
      return view.call(params);
    }}),
    exclusive: (_accountId, work) => work(),
    organizationChanged: () => changes.push('organization'),
    listChanged: () => changes.push('list'),
    controlRoot: () => path.join(root, name),
    write: work => work(),
    schedule: (work, ms) => { const timer = {work, ms}; timers.push(timer); return () => timers.splice(timers.indexOf(timer), 1); },
    accounts: () => [0],
    fetch: () => { throw Error('no network in tests'); },
    githubToken: async () => null,
    cloud: cloud ? {enabled: () => true, read: () => cloud.read(), write: (accountId, bytes, expected) => cloud.write(accountId, bytes, expected), sha: cloud.sha}
      : {enabled: () => false, read: async () => null, write: async () => false, sha: () => ''},
    drivers: {feed: driver},
    now: () => clock,
    random: () => 0.5,
    log: () => {},
  });
  return {runtime, view, source, timers, changes, closed,
    later: ms => { clock += ms; },
    /** Runs the timers set so far (the quiet syncs and settles). */
    async flush() { for (const timer of timers.splice(0)) await timer.work(); },
    /** Waits for the account's pass under way. */
    idle: () => runtime.refresh(0, {due: true}).then(() => {}),
    tabs: () => view.view(SPACE)};
}

describe('a live folder on one Mac', () => {
  it('is made at the end of the Space’s pins, named by its source, and filled with what it lists, all read', async () => {
    const a = mac({name: 'one'});
    a.source.answers.set(FEED, {status: 'ok', title: 'The Blog', items: [item(3), item(2), item(1)], etag: '"v1"'});
    const {id, entryId} = await a.runtime.create(0, {spaceId: SPACE, source: {kind: 'feed', url: FEED}});
    await a.idle();
    assert.deepEqual(a.tabs(), {name: 'Home', pinned: [['The Blog', 'Post 3', 'Post 2', 'Post 1']], tabs: ['Mine']});
    assert.deepEqual(await a.runtime.marks(0), {folders: [{id, entryId, kind: 'feed', state: 'ready', checkedAt: 1_000_000, unread: 0}], unread: []});
    assert.ok(a.changes.includes('organization'));
  });

  it('checks again only when due, sending back the validators; what is new is unread until opened', async () => {
    const a = mac({name: 'two'});
    a.source.answers.set(FEED, {status: 'ok', title: 'The Blog', items: [item(1)], etag: '"v1"', lastModified: 'Tue, 01 Dec 2026 10:00:00 GMT'});
    const {id, entryId} = await a.runtime.create(0, {spaceId: SPACE, source: {kind: 'feed', url: FEED}, title: 'Reading'});
    await a.idle();
    a.later(60_000);
    await a.runtime.refresh(0, {due: true});
    assert.equal(a.source.seen.length, 1, 'not due a minute later');
    a.source.answers.set(FEED, {status: 'ok', items: [item(2), item(1)], etag: '"v2"'});
    a.later(15 * 60_000);
    await a.runtime.refresh(0, {due: true});
    assert.deepEqual(a.source.seen[1], {url: FEED, validators: {etag: '"v1"', lastModified: 'Tue, 01 Dec 2026 10:00:00 GMT'}, interactive: false});
    assert.deepEqual(a.tabs().pinned, [['Reading', 'Post 2', 'Post 1']], 'a given name stays');
    const fresh = itemEntryId(entryId, 'post-2');
    assert.deepEqual((await a.runtime.marks(0)).unread, [fresh]);
    assert.equal((await a.runtime.list(0, {via: 'none', tokenSaved: false})).folders[0].unread, 1);
    await a.runtime.markRead(0, {entryIds: [fresh]});
    assert.deepEqual((await a.runtime.marks(0)).unread, []);
    // Unchanged (304): the folder stays as it is.
    a.source.answers.set(FEED, {status: 'not-modified', etag: '"v2"'});
    await a.runtime.refresh(0, {id});
    assert.deepEqual(a.tabs().pinned, [['Reading', 'Post 2', 'Post 1']]);
  });

  it('marks a changed item unread again, and Mark All as Read clears the folder', async () => {
    const a = mac({name: 'three'});
    a.source.answers.set(FEED, {status: 'ok', items: [item(1, 100), item(2, 100)]});
    const {id} = await a.runtime.create(0, {spaceId: SPACE, source: {kind: 'feed', url: FEED}});
    await a.idle();
    a.source.answers.set(FEED, {status: 'ok', items: [item(1, 200), item(2, 100)]});
    await a.runtime.refresh(0, {id});
    assert.equal((await a.runtime.marks(0)).folders[0].unread, 1);
    await a.runtime.markRead(0, {id});
    assert.equal((await a.runtime.marks(0)).folders[0].unread, 0);
  });

  it('archives what the source no longer lists, moves an open one out to the Space’s tabs, and leaves the person’s own tabs', async () => {
    const a = mac({name: 'four'});
    a.source.answers.set(FEED, {status: 'ok', title: 'Blog', items: [item(3), item(2), item(1)]});
    const {id, entryId} = await a.runtime.create(0, {spaceId: SPACE, source: {kind: 'feed', url: FEED}});
    await a.idle();
    // The person's own tab, dropped into the folder.
    a.view.apply([{op: 'upsertEntry', entryId: '00000000-0000-4000-8000-0000000000aa', spaceId: SPACE, pinned: true, parentId: entryId, afterId: itemEntryId(entryId, 'post-1'),
      kind: 'tab', title: 'Notes', titleMode: 'manual', launchUrl: 'https://notes.example/', keepInSpace: true}]);
    a.view.open(itemEntryId(entryId, 'post-2'));
    a.source.answers.set(FEED, {status: 'ok', items: [item(4), item(3)]});
    await a.runtime.refresh(0, {id});
    assert.deepEqual(a.tabs(), {name: 'Home', pinned: [['Blog', 'Post 4', 'Post 3', 'Notes']], tabs: ['Post 2', 'Mine']});
    assert.deepEqual(a.view.archived(), ['Post 1']);
  });

  it('never puts back an item the person moved out of the folder or removed', async () => {
    const a = mac({name: 'five'});
    a.source.answers.set(FEED, {status: 'ok', title: 'Blog', items: [item(3), item(2), item(1)]});
    const {id, entryId} = await a.runtime.create(0, {spaceId: SPACE, source: {kind: 'feed', url: FEED}});
    await a.idle();
    const [moved, removed] = [itemEntryId(entryId, 'post-3'), itemEntryId(entryId, 'post-1')];
    a.view.apply([{op: 'upsertEntry', entryId: moved, spaceId: SPACE, pinned: false, parentId: null, afterId: null, kind: 'tab', title: 'Post 3', titleMode: 'manual', launchUrl: 'https://blog.example/3', keepInSpace: true},
      {op: 'removeEntry', entryId: removed, action: 'archive'}]);
    await a.runtime.settle(0);
    await a.runtime.refresh(0, {id});
    assert.deepEqual(a.tabs(), {name: 'Home', pinned: [['Blog', 'Post 2']], tabs: ['Post 3', 'Mine']});
  });

  it('waits longer after each failure, as long as the source asks, and stops for a source gone for good', async () => {
    const a = mac({name: 'six'});
    a.source.answers.set(FEED, {status: 'ok', items: [item(1)]});
    const {id} = await a.runtime.create(0, {spaceId: SPACE, source: {kind: 'feed', url: FEED}});
    await a.idle();
    a.source.answers.set(FEED, new FetchError('server', 'blog.example had a problem (502).'));
    await a.runtime.refresh(0, {id});
    let [row] = (await a.runtime.list(0, {via: 'none', tokenSaved: false})).folders;
    assert.deepEqual([row.state, row.message, row.nextAt - 1_000_000], ['error', 'blog.example had a problem (502).', LIVE_TIMING.backoffMs]);
    assert.deepEqual(a.tabs().pinned, [['blog.example', 'Post 1']], 'the folder keeps its items');
    await a.runtime.refresh(0, {id});
    [row] = (await a.runtime.list(0, {via: 'none', tokenSaved: false})).folders;
    assert.equal(row.nextAt - 1_000_000, 2 * LIVE_TIMING.backoffMs);
    a.source.answers.set(FEED, new FetchError('rate-limited', 'blog.example asked Aux to check less often.', 3 * 3_600_000));
    await a.runtime.refresh(0, {id});
    [row] = (await a.runtime.list(0, {via: 'none', tokenSaved: false})).folders;
    assert.equal(row.nextAt - 1_000_000, 3 * 3_600_000);
    a.source.answers.set(FEED, new FetchError('gone', 'blog.example says this address is gone for good (410).'));
    await a.runtime.refresh(0, {id});
    a.later(365 * 24 * 3_600_000);
    const before = a.source.seen.length;
    await a.runtime.refresh(0, {due: true});
    await a.runtime.refresh(0, {stale: true});
    assert.equal(a.source.seen.length, before, 'a gone source isn’t checked on its own');
    a.source.answers.set(FEED, {status: 'ok', items: [item(2)]});
    await a.runtime.refresh(0, {id});
    assert.equal((await a.runtime.marks(0)).folders[0].state, 'ready', 'Refresh checks it all the same');
  });

  it('follows a source that moved for good', async () => {
    const a = mac({name: 'seven'});
    a.source.answers.set('https://old.example/feed', {status: 'ok', items: [item(1)], movedTo: FEED});
    await a.runtime.create(0, {spaceId: SPACE, source: {kind: 'feed', url: 'https://old.example/feed'}});
    await a.idle();
    assert.deepEqual((await a.runtime.list(0, {via: 'none', tokenSaved: false})).folders[0].source, {kind: 'feed', url: FEED});
  });

  it('Stop Updating keeps the folder and its links; a new source replaces its items', async () => {
    const a = mac({name: 'eight'});
    a.source.answers.set(FEED, {status: 'ok', title: 'Blog', items: [item(2), item(1)]});
    a.source.answers.set('https://news.example/rss', {status: 'ok', title: 'News', items: [{key: 'n1', title: 'Headline', url: 'https://news.example/1'}]});
    const {id} = await a.runtime.create(0, {spaceId: SPACE, source: {kind: 'feed', url: FEED}});
    await a.idle();
    await a.runtime.edit(0, id, {kind: 'feed', url: 'https://news.example/rss'});
    assert.deepEqual(a.tabs().pinned, [['Blog', 'Headline']]);
    assert.deepEqual((await a.runtime.marks(0)).unread, [], 'a new source’s first list is read');
    await a.runtime.remove(0, id);
    assert.deepEqual(await a.runtime.marks(0), {folders: [], unread: []});
    a.source.answers.set('https://news.example/rss', {status: 'ok', items: []});
    await a.runtime.refresh(0);
    assert.deepEqual(a.tabs().pinned, [['Blog', 'Headline']]);
    await assert.rejects(a.runtime.refresh(0, {id}), error => error.code === 'NOT_FOUND');
  });

  it('ends with its folder: removed from the sidebar, it is no longer updated', async () => {
    const a = mac({name: 'nine'});
    a.source.answers.set(FEED, {status: 'ok', items: [item(1)]});
    const {entryId} = await a.runtime.create(0, {spaceId: SPACE, source: {kind: 'feed', url: FEED}});
    await a.idle();
    a.view.apply([{op: 'removeEntry', entryId, action: 'archive'}]);
    await a.runtime.settle(0);
    assert.deepEqual(await a.runtime.marks(0), {folders: [], unread: []});
  });

  it('waits out being offline at its usual pace, rechecks on a window coming forward, and at once when the network is back', async () => {
    const a = mac({name: 'offline'}), NEWS = 'https://news.example/rss';
    a.source.answers.set(FEED, {status: 'ok', items: [item(1)]});
    a.source.answers.set(NEWS, {status: 'ok', items: [{key: 'n1', title: 'Headline', url: 'https://news.example/1'}]});
    const {id} = await a.runtime.create(0, {spaceId: SPACE, source: {kind: 'feed', url: FEED}});
    const {id: news} = await a.runtime.create(0, {spaceId: SPACE, source: {kind: 'feed', url: NEWS}});
    await a.idle();
    a.source.answers.set(FEED, new FetchError('offline', 'Aux couldn’t reach blog.example.'));
    const rowOf = async () => (await a.runtime.list(0, {via: 'none', tokenSaved: false})).folders.find(row => row.id === id);
    for (let time = 0; time < 3; time++) {
      await a.runtime.refresh(0, {id});
      const row = await rowOf();
      assert.deepEqual([row.state, row.nextAt - 1_000_000], ['error', 15 * 60_000], 'never past the usual wait');
    }
    a.later(LIVE_TIMING.staleMs);
    const before = a.source.seen.length;
    await a.runtime.refresh(0, {stale: true});
    assert.ok(a.source.seen.slice(before).some(seen => seen.url === FEED), 'a window coming forward checks it again');
    // Another source answers: the network is back, and the folder is due now.
    await a.runtime.refresh(0, {id: news});
    assert.equal((await rowOf()).nextAt, 1_000_000 + LIVE_TIMING.staleMs);
    a.source.answers.set(FEED, {status: 'ok', items: [item(2), item(1)]});
    await a.runtime.refresh(0, {due: true});
    assert.equal((await rowOf()).state, 'ready');
  });

  it('archived in the sidebar, it waits; Undo brings it back live', async () => {
    const a = mac({name: 'archived'});
    a.source.answers.set(FEED, {status: 'ok', title: 'Blog', items: [item(1)]});
    const {id, entryId} = await a.runtime.create(0, {spaceId: SPACE, source: {kind: 'feed', url: FEED}});
    await a.idle();
    const held = a.view.state().spaces[0].entries.filter(entry => entry.pinned);
    a.view.apply([{op: 'removeEntry', entryId, action: 'archive'}]);
    a.closed.add(entryId);
    await a.runtime.settle(0);
    a.later(LIVE_TIMING.longestEveryMs);
    const before = a.source.seen.length;
    await a.runtime.refresh(0, {due: true});
    assert.deepEqual([(await a.runtime.marks(0)).folders.map(row => row.id), a.source.seen.length], [[id], before], 'kept, and not checked while archived');
    // Undo.
    a.closed.delete(entryId);
    a.view.apply(held.map(entry => ({op: 'upsertEntry', spaceId: SPACE, ...entry})));
    a.source.answers.set(FEED, {status: 'ok', items: [item(2), item(1)]});
    await a.runtime.refresh(0, {id});
    assert.deepEqual(a.tabs().pinned, [['Blog', 'Post 2', 'Post 1']]);
  });

  it('a folder the sidebar refuses is no live folder: the create fails in the browser’s words and nothing is kept', async () => {
    const a = mac({name: 'refused'});
    a.source.answers.set(FEED, {status: 'ok', title: 'Blog', items: [item(1)]});
    const call = a.view.call;
    a.view.call = ({ops}) => ({exportRevision: a.view.state().exportRevision, results: ops.map((_op, index) => ({index, status: 'rejected', code: 'MODEL_COMMIT_FAILED', modelError: 'invalid'}))});
    await assert.rejects(a.runtime.create(0, {spaceId: SPACE, source: {kind: 'feed', url: FEED}}),
      error => error.code === 'REFUSED' && /didn’t take/.test(error.message) && /invalid/.test(error.message));
    a.view.call = call;
    assert.deepEqual([(await a.runtime.list(0, {via: 'none', tokenSaved: false})).folders, a.tabs().pinned], [[], []]);
  });

  it('a folder the sidebar defers waits, not here; Add to Sidebar puts it in a Space by its own entry and it fills', async () => {
    const a = mac({name: 'deferred'});
    a.source.answers.set(FEED, {status: 'ok', title: 'Blog', items: [item(2), item(1)]});
    const call = a.view.call;
    a.view.call = ({ops}) => ({exportRevision: a.view.state().exportRevision, results: ops.map((_op, index) => ({index, status: 'deferred'}))});
    const {id, entryId, waiting} = await a.runtime.create(0, {spaceId: SPACE, source: {kind: 'feed', url: FEED}});
    a.view.call = call;
    await a.idle();
    const rowOf = async () => (await a.runtime.list(0, {via: 'none', tokenSaved: false})).folders.find(row => row.id === id);
    assert.deepEqual([waiting, (await rowOf()).present, (await rowOf()).state, a.tabs().pinned], [true, false, 'waiting', []], 'kept, and said to wait');
    assert.deepEqual(await a.runtime.place(0, id, SPACE), {waiting: false});
    await a.idle();
    assert.deepEqual(a.tabs().pinned, [['Blog', 'Post 2', 'Post 1']]);
    assert.deepEqual([(await rowOf()).entryId, (await rowOf()).present, (await rowOf()).state], [entryId, true, 'ready']);
  });

  it('a folder never placed here stays when the Spaces have loaded without it, to be put in one; a removed one ends', async () => {
    const a = mac({name: 'never-placed'});
    a.source.answers.set(FEED, {status: 'ok', title: 'Blog', items: [item(1)]});
    const ids = {orphan: '3b0f7a52-6a8e-4c3e-9b3c-2f1d8e5a7c41', kept: '6f1c2a10-1b2c-4d3e-8f40-0123456789ab'};
    // As a daemon before `placed` saved them: a create the browser refused (only `here`, then its source edited) and a
    // folder that was in the sidebar (checked, filled) and has since been removed.
    const row = (id, entryId) => ({id, entryId, source: {kind: 'feed', url: FEED}, stamp: {t: 1, d: 'mac'}, primed: id === ids.kept, named: true, read: {}, released: []});
    mkdirSync(path.join(root, 'never-placed'), {recursive: true});
    writeFileSync(path.join(root, 'never-placed', 'live-folders.json'), JSON.stringify({version: 1, device: 'mac',
      folders: [row(ids.orphan, '9648e764-2536-45be-8c79-5b0c40802819'), row(ids.kept, '00000000-0000-4000-8000-0000000000ab')],
      local: {[ids.orphan]: {here: true, seen: []}, [ids.kept]: {here: true, checkedAt: 5, seen: []}}}));
    // And one made now that the browser defers.
    const call = a.view.call;
    a.view.call = ({ops}) => ({exportRevision: a.view.state().exportRevision, results: ops.map((_op, index) => ({index, status: 'deferred'}))});
    const {id: deferred} = await a.runtime.create(0, {spaceId: SPACE, source: {kind: 'feed', url: FEED}});
    a.view.call = call;
    // Every Space has loaded, and none of the three is in the sidebar.
    for (const id of [ids.orphan, ids.kept, deferred]) await a.runtime.refresh(0, {id});
    await a.runtime.settle(0);
    const rows = (await a.runtime.list(0, {via: 'none', tokenSaved: false})).folders;
    assert.deepEqual(rows.map(each => [each.id, each.present]).sort(), [[ids.orphan, false], [deferred, false]].sort(), 'the never placed stay; the removed one ends');
    assert.deepEqual(await a.runtime.place(0, ids.orphan, SPACE), {waiting: false});
    await a.idle();
    assert.deepEqual(a.tabs().pinned, [['blog.example', 'Post 1']], 'named by its source until it has a name');
    // Placed now, its removal ends it as any other.
    a.view.apply([{op: 'removeEntry', entryId: '9648e764-2536-45be-8c79-5b0c40802819', action: 'delete'}]);
    await a.runtime.refresh(0, {id: ids.orphan});
    assert.deepEqual((await a.runtime.list(0, {via: 'none', tokenSaved: false})).folders.map(each => each.id), [deferred]);
  });

  it('archived, Settings is told so (it is restored from the archive, with its items)', async () => {
    const a = mac({name: 'placed'});
    a.source.answers.set(FEED, {status: 'ok', title: 'Blog', items: [item(1)]});
    const {id, entryId} = await a.runtime.create(0, {spaceId: SPACE, source: {kind: 'feed', url: FEED}});
    await a.idle();
    a.view.apply([{op: 'removeEntry', entryId, action: 'archive'}]);
    a.closed.add(entryId);
    await a.runtime.settle(0);
    const row = (await a.runtime.list(0, {via: 'none', tokenSaved: false})).folders.find(other => other.id === id);
    assert.deepEqual([row.present, row.archived, row.spaceName], [false, true, '']);
  });

  it('counts an item keyed `__proto__` as read like any other', async () => {
    const a = mac({name: 'proto'});
    a.source.answers.set(FEED, {status: 'ok', items: [{key: '__proto__', title: 'Odd', url: 'https://blog.example/odd'}, item(1)]});
    await a.runtime.create(0, {spaceId: SPACE, source: {kind: 'feed', url: FEED}});
    await a.idle();
    assert.deepEqual((await a.runtime.marks(0)).unread, []);
  });

  it('refuses a source it can’t use, in words Settings shows', async () => {
    const a = mac({name: 'ten'});
    await assert.rejects(a.runtime.create(0, {spaceId: SPACE, source: {kind: 'feed', url: 'ftp://x'}}), /Enter a web address/);
    await assert.rejects(a.runtime.preview(0, {kind: 'feed', url: 'https://nothing.example/'}), error => error.code === 'INVALID' && /404/.test(error.message));
    a.source.answers.set('https://blog.example/', {status: 'ok', title: 'The Blog', items: [item(1)], movedTo: FEED, feeds: [{url: FEED, title: 'Posts', type: 'rss'}]});
    assert.deepEqual(await a.runtime.preview(0, {kind: 'feed', url: 'blog.example'}),
      {source: {kind: 'feed', url: FEED}, title: 'The Blog', items: [item(1)], feeds: [{url: FEED, title: 'Posts', type: 'rss'}]});
  });
});

describe('Settings › Experiments’ Live folders switch', () => {
  it('off, nothing is checked, filled or marked and the folders stay as they are; on again (kept across a restart), they update', async () => {
    const a = mac({name: 'switched'});
    a.source.answers.set(FEED, {status: 'ok', title: 'The Blog', items: [item(1)]});
    const {id} = await a.runtime.create(0, {spaceId: SPACE, source: {kind: 'feed', url: FEED}});
    await a.idle();
    await a.runtime.setSwitchedOn(0, false);
    a.source.answers.set(FEED, {status: 'ok', items: [item(2), item(1)]});
    a.later(60 * 60_000);
    await a.runtime.tick();
    await a.runtime.start();
    assert.deepEqual(await a.runtime.refresh(0, {id}), {checked: 0});
    await a.runtime.settle(0);
    assert.equal(a.source.seen.length, 1, 'no source asked while off');
    assert.deepEqual(a.tabs().pinned, [['The Blog', 'Post 1']], 'the folder stays, an ordinary folder');
    assert.deepEqual(await a.runtime.marks(0), {folders: [], unread: []});
    assert.equal((await a.runtime.list(0, {via: 'none', tokenSaved: false})).folders.length, 1, 'nothing is deleted');

    // The daemon starts again: the switch is still off.
    const again = mac({name: 'switched', view: a.view});
    again.source.answers.set(FEED, {status: 'ok', items: [item(2), item(1)]});
    again.later(60 * 60_000);
    await again.runtime.tick();
    assert.equal(again.source.seen.length, 0);

    await again.runtime.setSwitchedOn(0, true);
    await again.runtime.setSwitchedOn(0, true);
    assert.equal(again.timers.length, 1, 'switched on once: the folders settle once');
    await again.runtime.tick();
    assert.equal(again.source.seen.length, 1, 'the folder due is checked');
    assert.deepEqual(again.tabs().pinned, [['The Blog', 'Post 2', 'Post 1']]);
    assert.equal((await again.runtime.marks(0)).folders.length, 1);
  });
});

describe('one account’s live folders on two Macs', () => {
  it('give each item the same entry everywhere, and tell a folder’s items from the person’s', () => {
    const folder = '6f1c2a10-1b2c-4d3e-8f40-0123456789ab', entry = itemEntryId(folder, 'post-1');
    assert.match(entry, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(entry, itemEntryId(folder, 'post-1'));
    assert.ok(isItemOf(folder, entry));
    assert.ok(!isItemOf(folder, '00000000-0000-4000-8000-0000000000aa'));
    assert.ok(!isItemOf('7f1c2a10-1b2c-4d3e-8f40-0123456789ab', entry));
  });

  it('merge: the later source or removal wins, reads go to their highest, taken-over items add up', () => {
    const base = {id: 'f', entryId: 'e', primed: true, named: true, released: []}, a = {kind: 'feed', url: 'https://a.example/'};
    const ours = [{...base, source: a, stamp: {t: 2, d: 'a'}, read: {x: 1, y: 5}, released: ['p']}];
    const theirs = [{...base, source: a, stamp: {t: 3, d: 'b'}, read: {x: 4}, released: ['q']},
      {...base, id: 'g', source: {kind: 'feed', url: 'https://c.example/'}, stamp: {t: 1, d: 'b'}, read: {}}];
    const merged = mergeDefinitions(ours, theirs);
    assert.deepEqual(merged.map(row => [row.id, row.source.url, {...row.read}, row.released]),
      [['f', 'https://a.example/', {x: 4, y: 5}, ['p', 'q']], ['g', 'https://c.example/', {}, []]]);
    assert.ok(mergeDefinitions(merged, [{...merged[0], deleted: true, stamp: {t: 9, d: 'a'}}])[0].deleted);
  });

  it('merge: a source replaced on another Mac takes what was read of it, taken over and filled with it', () => {
    const base = {id: 'f', entryId: 'e', named: true};
    const ours = [{...base, source: {kind: 'feed', url: 'https://a.example/'}, stamp: {t: 2, d: 'a'}, primed: true, read: {x: 1}, released: ['p']}];
    const theirs = [{...base, source: {kind: 'feed', url: 'https://b.example/'}, stamp: {t: 3, d: 'b'}, primed: false, read: {}, released: []}];
    const [row] = mergeDefinitions(ours, theirs);
    assert.deepEqual([row.source.url, row.primed, {...row.read}, row.released], ['https://b.example/', false, {}, []]);
  });

  it('a folder made on one Mac fills on the other when Spaces sync brings it, with the same entries and what was read', async () => {
    const cloud = drive();
    const a = mac({name: 'mac-a', cloud}), b = mac({name: 'mac-b', cloud});
    for (const one of [a, b]) one.source.answers.set(FEED, {status: 'ok', title: 'Blog', items: [item(2), item(1)]});
    const {id, entryId} = await a.runtime.create(0, {spaceId: SPACE, source: {kind: 'feed', url: FEED}});
    await a.idle();
    await a.flush();
    assert.deepEqual(cloud.folders().map(row => [row.id, row.entryId, row.primed]), [[id, entryId, true]]);
    // B has the definition before Spaces sync brings the folder: it waits, and checks nothing.
    await b.runtime.sync(0);
    await b.runtime.settle(0);
    assert.deepEqual([(await b.runtime.marks(0)).folders[0].state, b.source.seen.length], ['waiting', 0]);
    // Spaces sync brings the folder and A's items, as A has them.
    b.view.apply(a.view.state().spaces[0].entries.filter(entry => entry.pinned).map(entry => ({op: 'upsertEntry', spaceId: SPACE, ...entry})));
    await b.runtime.settle(0);
    assert.deepEqual(b.tabs().pinned, a.tabs().pinned);
    assert.deepEqual((await b.runtime.marks(0)).unread, [], 'what A read is read on B');
    // A new item on B, opened there: read on A once the copies merge.
    b.source.answers.set(FEED, {status: 'ok', items: [item(3), item(2), item(1)]});
    await b.runtime.refresh(0, {id});
    b.view.open(itemEntryId(entryId, 'post-3'));
    await b.runtime.markRead(0, {entryIds: [itemEntryId(entryId, 'post-3')]});
    await b.flush();
    a.source.answers.set(FEED, {status: 'ok', items: [item(3), item(2), item(1)]});
    await a.runtime.sync(0);
    await a.runtime.refresh(0, {id});
    assert.deepEqual((await a.runtime.marks(0)).unread, []);
    // Stop Updating on A ends it on B.
    await a.runtime.remove(0, id);
    await a.flush();
    await b.runtime.sync(0);
    assert.deepEqual((await b.runtime.marks(0)).folders, []);
  });

  /** Two Macs with one folder of FEED, filled on A and brought to B by Spaces sync. */
  async function shared(name) {
    const cloud = drive();
    const a = mac({name: `${name}-a`, cloud}), b = mac({name: `${name}-b`, cloud});
    for (const one of [a, b]) one.source.answers.set(FEED, {status: 'ok', title: 'Blog', items: [item(2), item(1)], etag: '"x1"'});
    const {id, entryId} = await a.runtime.create(0, {spaceId: SPACE, source: {kind: 'feed', url: FEED}});
    await a.idle();
    await a.flush();
    await b.runtime.sync(0);
    b.view.apply(a.view.state().spaces[0].entries.filter(entry => entry.pinned).map(entry => ({op: 'upsertEntry', spaceId: SPACE, ...entry})));
    await b.runtime.settle(0);
    assert.deepEqual(b.tabs().pinned, a.tabs().pinned);
    return {cloud, a, b, id, entryId};
  }

  it('a new item another Mac fetched first stays, and this Mac checks its source for it', async () => {
    const {a, b, id, entryId} = await shared('newer');
    b.source.answers.set(FEED, {status: 'ok', items: [item(3), item(2), item(1)]});
    await b.runtime.refresh(0, {id});
    // Spaces sync brings B's new item to A, whose own list is older.
    const fresh = b.view.state().spaces[0].entries.find(entry => entry.entryId === itemEntryId(entryId, 'post-3'));
    a.view.apply([{op: 'upsertEntry', spaceId: SPACE, ...fresh}]);
    const before = a.source.seen.length;
    await a.runtime.settle(0);
    assert.deepEqual([a.tabs().pinned, a.view.archived(), a.source.seen.length - before], [[['Blog', 'Post 3', 'Post 2', 'Post 1']], [], 1], 'kept, and checked for');
    // The source still says nothing of it on A: it stays, and isn't checked for again.
    await a.runtime.settle(0);
    assert.deepEqual([a.tabs().pinned, a.source.seen.length - before], [[['Blog', 'Post 3', 'Post 2', 'Post 1']], 1]);
    a.source.answers.set(FEED, {status: 'ok', items: [item(3), item(2), item(1)]});
    await a.runtime.refresh(0, {id});
    assert.deepEqual(a.tabs().pinned, [['Blog', 'Post 3', 'Post 2', 'Post 1']]);
    // Nothing was taken over: B keeps it too.
    await a.flush();
    await b.runtime.sync(0);
    await b.runtime.refresh(0, {id});
    assert.deepEqual(b.tabs().pinned, [['Blog', 'Post 3', 'Post 2', 'Post 1']]);
  });

  it('a source changed on another Mac starts over here: nothing of the old one is filled, sent or read', async () => {
    const {a, b, id} = await shared('changed');
    const NEWS = 'https://news.example/rss', headline = {status: 'ok', title: 'News', items: [{key: 'n1', title: 'Headline', url: 'https://news.example/1'}], etag: '"y1"'};
    for (const one of [a, b]) one.source.answers.set(NEWS, headline);
    await a.runtime.edit(0, id, {kind: 'feed', url: NEWS});
    await a.flush();
    await b.runtime.sync(0);
    await b.flush();
    assert.deepEqual(b.source.seen.at(-1), {url: NEWS, validators: {}, interactive: false});
    assert.deepEqual(b.tabs().pinned, [['Blog', 'Headline']]);
    assert.deepEqual((await b.runtime.marks(0)).unread, [], 'the new source’s first list is read');
  });

  it('a copy on Drive that can’t be read is written again from this Mac’s', async () => {
    const cloud = drive(), a = mac({name: 'unreadable', cloud});
    a.source.answers.set(FEED, {status: 'ok', items: [item(1)]});
    const {id} = await a.runtime.create(0, {spaceId: SPACE, source: {kind: 'feed', url: FEED}});
    await a.idle();
    cloud.put('{not json');
    await a.runtime.sync(0);
    assert.deepEqual(cloud.folders().map(row => row.id), [id]);
  });

  it('remapSpace leaves seen empty when apply fails so the next fill does not release items', async () => {
    let failApply = false;
    const NEW_SPACE = '00000000-0000-4000-8000-000000000002';
    const NEW_FOLDER = '00000000-0000-4000-8000-000000000099';
    const COPIED_ITEM = '00000000-0000-4000-8000-000000000101';
    const view = sidebar([{spaceId: SPACE, name: 'Home', tabs: ['Mine']}, {spaceId: NEW_SPACE, name: 'Work', tabs: []}]);
    const a = mac({name: 'remap-apply-fail', view, shouldFailApply: () => failApply});
    a.source.answers.set(FEED, {status: 'ok', title: 'The Blog', items: [item(2), item(1)]});
    const {id, entryId: oldFolder} = await a.runtime.create(0, {spaceId: SPACE, source: {kind: 'feed', url: FEED}});
    await a.idle();
    // Simulate CopySpaceEntries placing a new folder + copied non-canonical child in the destination Space.
    view.apply([
      {op: 'upsertEntry', spaceId: NEW_SPACE, entryId: NEW_FOLDER, kind: 'folder', pinned: true, parentId: null, afterId: null, title: 'The Blog'},
      {op: 'upsertEntry', spaceId: NEW_SPACE, entryId: COPIED_ITEM, kind: 'tab', pinned: true, parentId: NEW_FOLDER, afterId: null, title: 'Post 1', launchUrl: 'https://blog.example/1'},
    ]);
    const oldItem1 = itemEntryId(oldFolder, 'post-1');
    failApply = true;
    assert.equal(await a.runtime.remapSpace(0, {[oldFolder]: NEW_FOLDER, [oldItem1]: COPIED_ITEM}), 1);
    const afterFail = await a.runtime.read(0);
    assert.equal(afterFail.folders.find(row => row.id === id)?.entryId, NEW_FOLDER);
    assert.deepEqual(afterFail.local[id]?.seen ?? [], [], 'seen stays empty when apply rejects');
    assert.deepEqual(afterFail.folders.find(row => row.id === id)?.released ?? [], [], 'nothing marked released');
    // Once browser apply recovers, refresh fills canonical items without releasing any key.
    failApply = false;
    await a.runtime.refresh(0, {id});
    const afterRecovery = await a.runtime.read(0);
    assert.deepEqual(afterRecovery.folders.find(row => row.id === id)?.released ?? [], [], 'no items released after recovery fill');
    const newEntries = view.state().spaces.find(space => space.spaceId === NEW_SPACE).entries.filter(entry => entry.parentId === NEW_FOLDER).map(entry => entry.entryId);
    assert.ok(newEntries.includes(itemEntryId(NEW_FOLDER, 'post-1')) && newEntries.includes(itemEntryId(NEW_FOLDER, 'post-2')));
  });
});
