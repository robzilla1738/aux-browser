import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, beforeEach, describe, it} from 'node:test';
import {createCollections, COLLECTIONS_FILE} from '../src/sync/collections.ts';
import {sidebar} from './collection-sidebar.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'aux-collections-'));
after(() => rmSync(root, {recursive: true, force: true}));
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ORIGIN = 'https://share.example';
/** The Macs' names as they signed in; mac-c's isn't known. */
const NAMES = {'mac-a': 'MacBook Air', 'mac-b': 'Studio'};
/** A settled Spaces pass that read every file. */
const READ = new Set();

const refused = (status, code) => Object.assign(Error(code), {status, code});
/** The service's collections, as aux-cloud keeps them (one live collection per account and source): Share (POST) makes one,
 * kept or not, and is refused with the live one's id while the source has one; an update (PUT) goes by id and never makes one, and while the link is kept (or the update says it
 * is) only the installation that shared it may update it. `mac` is the installation asking. `refuseUpdates`: every update is
 * refused with that error until it is cleared. `staleNext`: the next list is read before another Mac's share landed.
 * `stopRaces`: that many shares find a link another Mac made and stopped before the next list read. */
function service() {
  // `followers`: each collection's followings' tokens, as they checked in; `down`: follower calls fail as offline; `slow`:
  // check-ins wait for it before they land.
  const rows = new Map(), calls = [], followers = new Map();
  let down = false, slow;
  let made = 0, refuse, refuseUpdates, stale = false, stoppedRaces = 0;
  const live = sourceKey => [...rows.values()].find(row => row.sourceKey === sourceKey && !row.revoked);
  return {
    rows, calls, followers, goDown: value => { down = value; }, slowCheckIns: until => { slow = until; }, refuseNext: error => { refuse = error; }, refuseUpdates: error => { refuseUpdates = error; }, staleNext: () => { stale = true; }, stopRaces: count => { stoppedRaces = count; },
    async request(accountId, method, route, body, mac = 'mac-a') {
      calls.push(`${method} ${route}`);
      if (refuse) { const error = refuse; refuse = undefined; throw error; }
      if (refuseUpdates && method === 'PUT') throw refuseUpdates;
      const write = (row, document) => {
        const text = JSON.stringify(document);
        if (row.text !== text) Object.assign(row, {document, text, revision: row.revision + 1, updatedAt: `u${row.revision + 1}`});
        return {id: row.id, revision: row.revision, created: false, createdAt: 'c', updatedAt: row.updatedAt};
      };
      if (method === 'POST' && route === '/collections') {
        const found = live(body.sourceKey);
        assert.equal(typeof body.kept, 'boolean', 'a share says whether its source is kept');
        if (found) throw Object.assign(refused(409, 'COLLECTION_EXISTS'), {details: {id: found.id, url: `${ORIGIN}/c/${found.id}`}});
        if (stoppedRaces) {
          // Another Mac shared it and then stopped it, both before this Mac's next list read.
          stoppedRaces--;
          const id = `collection${String(++made).padStart(14, '0')}`;
          rows.set(id, {id, sourceKey: body.sourceKey, document: body.document, text: '', revision: 1, updatedAt: 'u1', sharedBy: 'mac-b', kept: false, revoked: true});
          throw Object.assign(refused(409, 'COLLECTION_EXISTS'), {details: {id, url: `${ORIGIN}/c/${id}`}});
        }
        const row = {id: `collection${String(++made).padStart(14, '0')}`, sourceKey: body.sourceKey, document: body.document, text: JSON.stringify(body.document), revision: 1, updatedAt: 'u1', sharedBy: mac, kept: body.kept};
        rows.set(row.id, row);
        return {id: row.id, revision: 1, created: true, createdAt: 'c', updatedAt: 'u1'};
      }
      if (method === 'PUT') {
        const row = rows.get(decodeURIComponent(route.split('/').pop()));
        if (!row) throw refused(404, 'COLLECTION_NOT_FOUND');
        if (row.revoked) throw refused(410, 'COLLECTION_STOPPED');
        assert.equal(typeof body.kept, 'boolean', 'an update says whether its source is kept');
        if ((row.kept || body.kept) && row.sharedBy !== mac) throw refused(409, 'COLLECTION_SHARED_ELSEWHERE');
        row.kept = body.kept;
        return write(row, body.document);
      }
      if (method === 'GET' && route === '/collections' && stale) { stale = false; return {collections: []}; }
      if (method === 'GET' && route === '/collections') return {collections: [...rows.values()].filter(row => !row.revoked).map(row => ({id: row.id, sourceKey: row.sourceKey, kind: row.document.kind,
        title: row.document.title, icon: row.document.icon, itemCount: 1, revision: row.revision, createdAt: 'c', updatedAt: row.updatedAt, fromHere: row.sharedBy === mac, kept: row.kept, sharedByName: NAMES[row.sharedBy] ?? null,
        followers: followers.get(row.id)?.size ?? 0, opens: 12, recentOpens: 5}))};
      if (method === 'DELETE') {
        const row = rows.get(decodeURIComponent(route.split('/').pop()));
        if (!row) throw Object.assign(Error('not found'), {status: 404, code: 'COLLECTION_NOT_FOUND'});
        row.revoked = true;
        return {ok: true};
      }
      throw Error(`unexpected ${method} ${route}`);
    },
    async follower(collectionId, token, method) {
      calls.push(`${method} follower`);
      if (down) throw Error('offline');
      if (method === 'PUT' && slow) await slow;
      const row = rows.get(collectionId);
      if (!row) return 404;
      if (row.revoked) return 410;
      assert.match(token, /^[A-Za-z0-9_-]{43}$/, 'a following is told apart by its random token alone');
      const tokens = followers.get(collectionId) ?? new Set();
      followers.set(collectionId, tokens);
      if (method === 'PUT') tokens.add(token); else tokens.delete(token);
      return 204;
    },
    async document(collectionId, etag) {
      const row = rows.get(collectionId);
      if (!row) return {status: 404};
      if (row.revoked) return {status: 410};
      if (etag === `"r${row.revision}"`) return {status: 304};
      return {status: 200, etag: `"r${row.revision}"`, body: {id: row.id, revision: row.revision, updatedAt: row.updatedAt, document: row.document}};
    },
  };
}

let cloud, browser, owner, timers, changes, listChanges, clock, made, spaceSync;
/** This account on a Mac: its runtime, on the sidebar `view` answers, as installation `mac`, with its own timers. `sync()`
 * answers which Spaces are on the account, null when Spaces sync is off (as it is unless given). */
const onMac = ({view, mac, sync = () => null, due = []}) => {
  const folder = mkdtempSync(path.join(root, 'account-'));
  const runtime = createCollections({
    shareOrigin: ORIGIN,
    owner: () => owner,
    service: (accountId, method, route, body) => cloud.request(accountId, method, route, body, mac),
    fetchDocument: (collectionId, etag) => cloud.document(collectionId, etag),
    follower: (collectionId, token, method) => cloud.follower(collectionId, token, method),
    browser: () => ({export: async () => view().state(), apply: async params => view().call(params)}),
    lastSeen: async () => [],
    spaces: async () => sync(),
    exclusive: (accountId, work) => work(),
    changed: () => { changes++; },
    listChanged: () => { listChanges++; },
    controlRoot: () => folder,
    write: work => work(),
    schedule: (work, ms) => { const timer = {work, ms}; due.push(timer); return () => { due.splice(due.indexOf(timer), 1); }; },
    accounts: () => [0],
    now: () => clock,
    log() {},
  });
  return Object.assign(runtime, {folder, fire: async () => { for (const timer of due.splice(0)) await timer.work(); }});
};
const setup = () => {
  cloud = service();
  browser = sidebar([{spaceId: id(1), name: 'Work', tabs: ['Mail', 'Docs']}, {spaceId: id(2), name: 'Home'}]);
  owner = 'user-1';
  timers = [];
  changes = 0;
  listChanges = 0;
  clock = 1_000_000;
  spaceSync = null;
  made = onMac({view: () => browser, mac: 'mac-a', sync: () => spaceSync, due: timers});
};
beforeEach(setup);
/** Runs the timers due, as the clock moves on. */
const fire = async () => {
  const due = timers.splice(0);
  for (const timer of due) await timer.work();
};

describe('sharing', () => {
  it('needs an account, and something to share', async () => {
    owner = null;
    assert.deepEqual(await made.share(0, {kind: 'space', spaceId: id(1)}), {ok: false, reason: 'signed-out', message: 'Sign in to Aux to share.'});
    owner = 'user-1';
    assert.equal((await made.share(0, {kind: 'space', spaceId: id(2)})).reason, 'empty');
    assert.equal((await made.share(0, {kind: 'space', spaceId: id(9)})).reason, 'not-found');
    assert.equal((await made.share(0, {kind: 'tabs', title: 'x', tabs: [{title: 'Settings', url: 'chrome://settings'}]})).reason, 'empty');
    assert.deepEqual(cloud.calls.filter(call => !call.startsWith('GET ')), [], 'nothing was written');
  });

  it('shares a Space as a live link, the same link when shared again, and marks it', async () => {
    const shared = await made.share(0, {kind: 'space', spaceId: id(1)});
    assert.deepEqual(shared, {ok: true, id: shared.id, url: `${ORIGIN}/c/${shared.id}`, title: 'Work', kind: 'space', itemCount: 2, created: true});
    assert.equal((await made.share(0, {kind: 'space', spaceId: id(1)})).id, shared.id);
    assert.deepEqual((await made.marks(0)).shared, [{kind: 'space', sourceId: id(1), id: shared.id, url: shared.url}]);
    const saved = JSON.parse(readFileSync(path.join(made.folder, COLLECTIONS_FILE), 'utf8'));
    assert.deepEqual([saved.owner, saved.shared.length, Object.keys(saved.sent)], ['user-1', 1, [`space:${id(1)}`]]);
  });

  it('passes on the service’s limits in its words', async () => {
    cloud.refuseNext(Object.assign(Error('Too many new shared links this hour. Try again later.'), {status: 429, code: 'RATE_LIMITED'}));
    assert.deepEqual(await made.share(0, {kind: 'space', spaceId: id(1)}), {ok: false, reason: 'limit', message: 'Too many new shared links this hour. Try again later.'});
    cloud.refuseNext(Object.assign(Error('fetch failed'), {}));
    assert.equal((await made.share(0, {kind: 'space', spaceId: id(1)})).reason, 'unavailable');
  });

  it('republishes a shared Space after its changes settle, only when its document changed', async () => {
    const shared = await made.share(0, {kind: 'space', spaceId: id(1)});
    const tabs = (await browser.state()).spaces[0].entries;
    browser.apply([{op: 'upsertEntry', entryId: tabs[0].entryId, spaceId: id(1), pinned: true, parentId: null, afterId: null, kind: 'tab', title: 'Mail', titleMode: 'manual', launchUrl: 'https://mail.example/', keepInSpace: true}]);
    made.organizationChanged(0);
    made.organizationChanged(0);
    assert.deepEqual(timers.map(timer => timer.ms), [3000], 'one pass, after the changes settle');
    clock += 20_000;
    await fire();
    assert.deepEqual(cloud.rows.get(shared.id).document.pinned.map(item => item.title), ['Mail']);
    assert.equal(cloud.rows.get(shared.id).revision, 2);
    assert.deepEqual(cloud.calls, ['GET /collections', 'POST /collections', `PUT /collections/${shared.id}`], 'the list read fresh, shared once, then updated by id');
    made.organizationChanged(0);
    clock += 20_000;
    await fire();
    assert.equal(cloud.calls.length, 3, 'an unchanged document isn’t sent');
  });

  it('waits ten seconds between two updates of one collection', async () => {
    const shared = await made.share(0, {kind: 'space', spaceId: id(1)});
    browser.apply([{op: 'upsertSpace', spaceId: id(1), groupKey: 'default', name: 'Work 2', icon: '', afterSpaceId: null, theme: null, mode: 'system'}]);
    made.organizationChanged(0);
    await fire();
    assert.equal(cloud.rows.get(shared.id).document.title, 'Work', 'shared a moment ago: not yet');
    assert.equal(timers.length, 1);
    clock += 10_000;
    await fire();
    assert.equal(cloud.rows.get(shared.id).document.title, 'Work 2');
  });

  it('shares tabs as a snapshot, never republished', async () => {
    const shared = await made.share(0, {kind: 'tabs', title: 'Tabs from Work', tabs: [{title: 'A', url: 'https://a.example/'}, {title: 'B', url: 'https://b.example/'}]});
    assert.deepEqual([shared.kind, shared.itemCount], ['tabs', 2]);
    assert.deepEqual((await made.marks(0)).shared, []);
    made.organizationChanged(0);
    clock += 20_000;
    await fire();
    assert.equal(cloud.rows.get(shared.id).revision, 1);
  });

  it('stops sharing: the link stops working, and one already gone counts as stopped', async () => {
    const shared = await made.share(0, {kind: 'space', spaceId: id(1)});
    assert.deepEqual(await made.stop(0, shared.id), {ok: true});
    assert.equal((await cloud.document(shared.id)).status, 410);
    assert.deepEqual((await made.marks(0)).shared, []);
    assert.deepEqual(await made.stop(0, 'collection00000000000099'), {ok: true});
    const again = await made.share(0, {kind: 'space', spaceId: id(1)});
    assert.notEqual(again.id, shared.id, 'shared again after stopping: a new link');
  });

  it('lists what is shared, and whether each source is on this Mac', async () => {
    const shared = await made.share(0, {kind: 'space', spaceId: id(1)});
    cloud.rows.set('elsewhere000000000000001', {id: 'elsewhere000000000000001', sourceKey: `folder:${id(77)}`, document: {kind: 'folder', title: 'Elsewhere', icon: ''}, revision: 1, updatedAt: 'u1'});
    const listed = await made.list(0);
    assert.equal(listed.signedIn, true);
    assert.deepEqual(listed.shared.map(row => [row.id, row.live, row.sourceHere]), [[shared.id, true, true], ['elsewhere000000000000001', true, false]]);
    owner = null;
    assert.deepEqual([(await made.list(0)).shared, (await made.marks(0)).shared], [[], []], 'signed out: nothing of the account’s shows');
  });

  it('says when what Settings › Shared lists changed, and not when it is only read', async () => {
    await made.list(0);
    listChanges = 0;
    const shared = await made.share(0, {kind: 'space', spaceId: id(1)});
    assert.equal(listChanges, 1, 'a share from the sidebar reaches an open Settings › Shared');
    // The page reads the list again, and the service's row (its count, its Mac's name) replaces the one this Mac wrote.
    await made.list(0);
    listChanges = 0;
    clock += 60 * 60_000;
    await made.list(0);
    await made.list(0);
    await made.marks(0);
    assert.equal(listChanges, 0, 'reading the list asks the service again, which changes nothing it shows: no reading in a loop');
    cloud.rows.set('elsewhere000000000000001', {id: 'elsewhere000000000000001', sourceKey: `folder:${id(77)}`, document: {kind: 'folder', title: 'Elsewhere', icon: ''}, revision: 1, updatedAt: 'u1'});
    await made.list(0);
    assert.equal(listChanges, 1, 'a link another Mac made, once the service lists it');
    assert.equal((await made.share(0, {kind: 'space', spaceId: id(1)})).id, shared.id);
    assert.equal(listChanges, 1, 'sharing again copies the same link');
    await made.stop(0, shared.id);
    assert.equal(listChanges, 2);
  });
});

describe('keeping a link up to date across Macs', () => {
  const titles = collectionId => cloud.rows.get(collectionId).document.items.map(item => item.title);
  /** Renames the first tab of the side's first Space. */
  const rename = (side, title) => {
    const [tab] = side.state().spaces[0].entries;
    side.apply([{op: 'upsertEntry', entryId: tab.entryId, spaceId: tab.spaceId ?? side.state().spaces[0].spaceId, pinned: false, parentId: null, afterId: null, kind: 'tab', title, titleMode: 'manual', launchUrl: tab.launchUrl, keepInSpace: true}]);
  };
  /** A change on `mac`, its quiet pass, then (with `settle`) a settled Spaces sync pass. */
  const changed = async (mac, side, title, settle = true) => {
    rename(side, title);
    mac.organizationChanged(0);
    clock += 20_000;
    await mac.fire();
    if (settle) await mac.spacesSettled(0, READ);
  };

  it('Stop Sharing on one Mac is never undone by another, under the same link or a new one', async () => {
    spaceSync = () => true;
    const other = sidebar([{spaceId: id(1), name: 'Work', tabs: ['Mail', 'Docs']}]), b = onMac({view: () => other, mac: 'mac-b', sync: () => spaceSync});
    const shared = await made.share(0, {kind: 'space', spaceId: id(1)});
    await b.start();
    await changed(b, other, 'Mail 2');
    assert.deepEqual(titles(shared.id), ['Mail 2', 'Docs'], 'a Space on the account is kept up to date from either Mac');
    assert.deepEqual(await made.stop(0, shared.id), {ok: true});
    await changed(b, other, 'Mail 3');
    assert.deepEqual([cloud.rows.size, (await cloud.document(shared.id)).status], [1, 410], 'still stopped, and no new link');
    assert.equal(cloud.calls.filter(call => call === 'POST /collections').length, 1, 'only Share makes a link');
    assert.deepEqual((await b.marks(0)).shared, [], 'the other Mac drops it');
    const calls = cloud.calls.length;
    await changed(b, other, 'Mail 4');
    assert.equal(cloud.calls.length, calls, 'and sends nothing more');
  });

  it('a Space kept on each Mac: only the Mac that shared it keeps the link up to date', async () => {
    spaceSync = () => false;
    const other = sidebar([{spaceId: id(1), name: 'Work', tabs: ['Payroll', 'Medical']}]), b = onMac({view: () => other, mac: 'mac-b', sync: () => spaceSync});
    const shared = await made.share(0, {kind: 'space', spaceId: id(1)});
    await b.start();
    await changed(b, other, 'Payroll 2');
    assert.deepEqual(titles(shared.id), ['Mail', 'Docs'], 'the other Mac’s own copy is never sent');
    assert.ok(!cloud.calls.some(call => call.startsWith('PUT')));
    await changed(made, browser, 'Mail 2', false);
    assert.deepEqual(titles(shared.id), ['Mail 2', 'Docs'], 'the Mac that shared it sends its changes');
    // Share on the other Mac copies the live link and names the Mac that keeps it; it never takes the link over.
    const writes = cloud.calls.filter(call => !call.startsWith('GET ')).length;
    const copied = await b.share(0, {kind: 'space', spaceId: id(1)});
    assert.deepEqual(copied, {ok: true, id: shared.id, url: shared.url, title: 'Work', kind: 'space', itemCount: 1, created: false, keptBy: {name: 'MacBook Air'}});
    assert.equal(cloud.calls.filter(call => !call.startsWith('GET ')).length, writes, 'nothing written');
    assert.deepEqual((await b.list(0)).shared.map(row => [row.id, row.keptBy]), [[shared.id, {name: 'MacBook Air'}]]);
    await changed(b, other, 'Payroll 3');
    await changed(made, browser, 'Mail 3', false);
    assert.deepEqual(titles(shared.id), ['Mail 3', 'Docs'], 'the Mac that shared it still keeps it up to date');
  });

  it('Share reads the list first: one that can’t be read shares nothing, and Share can be tried again', async () => {
    cloud.refuseNext(Object.assign(Error('fetch failed'), {}));
    assert.deepEqual(await made.share(0, {kind: 'space', spaceId: id(1)}), {ok: false, reason: 'unavailable', message: 'Couldn’t reach Aux. Check your connection and try again.'});
    assert.deepEqual(cloud.calls, ['GET /collections'], 'never posted blind');
    assert.equal((await made.share(0, {kind: 'space', spaceId: id(1)})).created, true);
  });

  it('a link stopped between the service’s refusal and the list read is made anew, once', async () => {
    cloud.stopRaces(1);
    const shared = await made.share(0, {kind: 'space', spaceId: id(1)});
    assert.deepEqual([shared.ok, shared.created, cloud.rows.get(shared.id)?.revoked], [true, true, undefined], 'a live link, not the stopped one');
    assert.deepEqual(cloud.calls, ['GET /collections', 'POST /collections', 'GET /collections', 'POST /collections']);
    assert.deepEqual((await made.marks(0)).shared, [{kind: 'space', sourceId: id(1), id: shared.id, url: shared.url}]);
    assert.deepEqual(await made.stop(0, shared.id), {ok: true});
    cloud.stopRaces(2);
    assert.deepEqual(await made.share(0, {kind: 'space', spaceId: id(1)}), {ok: false, reason: 'unavailable', message: 'Couldn’t share right now. Try again in a moment.'}, 'raced twice: try again');
  });

  it('a link another Mac made after the list was read is copied, as the service answered it', async () => {
    spaceSync = () => false;
    const other = sidebar([{spaceId: id(1), name: 'Work', tabs: ['Payroll', 'Medical']}]), c = onMac({view: () => other, mac: 'mac-c', sync: () => spaceSync});
    const theirs = await c.share(0, {kind: 'space', spaceId: id(1)});
    cloud.staleNext();
    const copied = await made.share(0, {kind: 'space', spaceId: id(1)});
    assert.deepEqual(copied, {ok: true, id: theirs.id, url: theirs.url, title: 'Work', kind: 'space', itemCount: 1, created: false, keptBy: {name: null}}, 'a Mac whose name isn’t known');
    assert.deepEqual([cloud.rows.size, titles(theirs.id)], [1, ['Payroll', 'Medical']], 'nothing taken over');
    assert.deepEqual((await made.marks(0)).shared, [{kind: 'space', sourceId: id(1), id: theirs.id, url: theirs.url}]);
  });

  it('a Space on the account is sent only once Spaces sync has settled, with nothing changed since', async () => {
    spaceSync = () => true;
    const shared = await made.share(0, {kind: 'space', spaceId: id(1)});
    await changed(made, browser, 'Mail 2', false);
    assert.equal(cloud.rows.get(shared.id).revision, 1, 'not before this Mac has the account’s latest');
    await made.spacesSettled(0, READ);
    assert.deepEqual([cloud.rows.get(shared.id).revision, titles(shared.id)], [2, ['Mail 2', 'Docs']]);
    await changed(made, browser, 'Mail 3', false);
    assert.equal(cloud.rows.get(shared.id).revision, 2, 'changed since the last settled pass');
    await made.spacesSettled(0, READ);
    assert.deepEqual(titles(shared.id), ['Mail 3', 'Docs']);
  });

  it('a Mac whose Spaces pass hasn’t settled never sends its copy over another Mac’s change', async () => {
    spaceSync = () => true;
    const other = sidebar([{spaceId: id(1), name: 'Work', tabs: ['Mail', 'Docs']}]), b = onMac({view: () => other, mac: 'mac-b', sync: () => spaceSync});
    const shared = await made.share(0, {kind: 'space', spaceId: id(1)});
    await b.start();
    const docs = browser.state().spaces[0].entries.find(entry => entry.title === 'Docs');
    browser.apply([{op: 'removeEntry', entryId: docs.entryId, action: 'archive'}]);
    made.organizationChanged(0);
    clock += 20_000;
    await made.fire();
    await made.spacesSettled(0, READ);
    assert.deepEqual(titles(shared.id), ['Mail']);
    // B is offline and hasn't pulled the removal; its pass fails, which never counts as settled (sync-organization.test.mjs).
    await changed(b, other, 'Mail B', false);
    assert.deepEqual(titles(shared.id), ['Mail'], 'the removal holds');
  });

  it('a Space whose file a settled pass couldn’t read waits for one that does; the others go', async () => {
    spaceSync = () => true;
    browser = sidebar([{spaceId: id(1), name: 'Work', tabs: ['Mail', 'Docs']}, {spaceId: id(2), name: 'Home', tabs: ['News']}]);
    const work = await made.share(0, {kind: 'space', spaceId: id(1)}), home = await made.share(0, {kind: 'space', spaceId: id(2)});
    const renameIn = (spaceIndex, title) => {
      const space = browser.state().spaces[spaceIndex], [tab] = space.entries;
      browser.apply([{op: 'upsertEntry', entryId: tab.entryId, spaceId: space.spaceId, pinned: false, parentId: null, afterId: null, kind: 'tab', title, titleMode: 'manual', launchUrl: tab.launchUrl, keepInSpace: true}]);
    };
    renameIn(0, 'Mail 2');
    renameIn(1, 'News 2');
    made.organizationChanged(0);
    clock += 20_000;
    await made.fire();
    // Work's file failed to download (or is a newer build's): this Mac may not have the account's Work.
    await made.spacesSettled(0, new Set([id(1)]));
    assert.deepEqual([titles(work.id), titles(home.id)], [['Mail', 'Docs'], ['News 2']]);
    // The account file unread: no Space is known to be the account's.
    renameIn(1, 'News 3');
    await made.spacesSettled(0, 'all');
    assert.equal(titles(home.id)[0], 'News 2');
    clock += 20_000;
    await made.spacesSettled(0, READ);
    assert.deepEqual([titles(work.id), titles(home.id)], [['Mail 2', 'Docs'], ['News 3']], 'once a pass reads them');
  });

  it('the Mac that keeps a link lets it go only once a pass has read the Space’s file', async () => {
    let syncs = false;
    const other = sidebar([{spaceId: id(1), name: 'Work', tabs: ['Payroll']}]), b = onMac({view: () => other, mac: 'mac-b', sync: () => syncs ? () => true : null});
    const shared = await b.share(0, {kind: 'space', spaceId: id(1)});
    syncs = true;
    clock += 20_000;
    await b.spacesSettled(0, new Set([id(1)]));
    assert.equal(cloud.rows.get(shared.id).kept, true);
    await b.spacesSettled(0, READ);
    assert.equal(cloud.rows.get(shared.id).kept, false);
  });

  it('Macs that disagree on whether a Space is kept: the service holds a kept link for the Mac that shared it', async () => {
    spaceSync = () => true;
    let bSyncs = false;
    const other = sidebar([{spaceId: id(1), name: 'Work', tabs: ['Payroll', 'Medical']}]), b = onMac({view: () => other, mac: 'mac-b', sync: () => bSyncs ? () => true : null});
    const shared = await b.share(0, {kind: 'space', spaceId: id(1)});
    assert.equal(cloud.rows.get(shared.id).kept, true, 'B keeps its Spaces off the account, so its link is kept');
    // A syncs Spaces, so to A this is the account's Work, but A's list is behind: its update is refused, and it learns.
    await changed(made, browser, 'Mail 2');
    assert.deepEqual(titles(shared.id), ['Payroll', 'Medical']);
    const calls = cloud.calls.length;
    await changed(made, browser, 'Mail 3');
    assert.deepEqual([titles(shared.id), cloud.calls.length], [['Payroll', 'Medical'], calls], 'and sends nothing more');
    await changed(b, other, 'Payroll 2', false);
    assert.deepEqual(titles(shared.id), ['Payroll 2', 'Medical'], 'B keeps it up to date');
    // B turns Spaces sync on: once its pass settles, it lets the link go with the account's Work; then A's changes go too.
    bSyncs = true;
    await changed(b, other, 'Mail 3', false);
    assert.equal(cloud.rows.get(shared.id).kept, true, 'not before B has the account’s latest');
    await b.spacesSettled(0, READ);
    assert.deepEqual([cloud.rows.get(shared.id).kept, titles(shared.id)], [false, ['Mail 3', 'Medical']]);
    await made.list(0);
    await changed(made, browser, 'Mail 4');
    assert.deepEqual(titles(shared.id), ['Mail 4', 'Docs']);
  });

  it('an update refused for good waits for a change, and Settings › Shared says why', async () => {
    spaceSync = () => false;
    const shared = await made.share(0, {kind: 'space', spaceId: id(1)});
    cloud.refuseUpdates(Object.assign(Error('too large'), {status: 413, code: 'COLLECTION_TOO_LARGE', message: 'A collection is at most 2 MB.'}));
    await changed(made, browser, 'Mail 2', false);
    const puts = () => cloud.calls.filter(call => call.startsWith('PUT')).length;
    assert.equal(puts(), 1);
    clock += 5 * 60_000;
    await made.fire();
    await made.spacesSettled(0, READ);
    assert.equal(puts(), 1, 'not again while nothing changed');
    assert.equal((await made.list(0)).shared.find(row => row.id === shared.id).held, 'A collection is at most 2 MB.');
    // Storage full: held too, until storage may have been freed, then sent once: another link written here (a smaller one),
    // one written from another Mac (the list shows it), or one stopped.
    const tabs = await made.share(0, {kind: 'tabs', title: 'Reading', tabs: [{title: 'One', url: 'https://one.example/'}]});
    const full = Object.assign(Error('full'), {status: 409, code: 'COLLECTION_LIMIT_REACHED', message: 'Your shared collections are using all 200 MB.'});
    const held = async () => (await made.list(0)).shared.find(row => row.id === shared.id).held;
    // Republishing goes one pass at a time: a settle's pass runs after the one the release started.
    const drained = () => made.spacesSettled(0, READ);
    const fillUp = async title => {
      cloud.refuseUpdates(full);
      clock += 20_000;
      await changed(made, browser, title, false);
      await made.spacesSettled(0, READ);
      assert.equal(await held(), full.message);
      cloud.refuseUpdates(undefined);
    };
    await fillUp('Mail 3');
    assert.equal(puts(), 2, 'a change goes again, once');
    await made.share(0, {kind: 'tabs', title: 'More', tabs: [{title: 'Two', url: 'https://two.example/'}]});
    await drained();
    assert.deepEqual([titles(shared.id)[0], await held()], ['Mail 3', null], 'another link written here');
    await fillUp('Mail 4');
    const elsewhere = cloud.rows.get(tabs.id);
    Object.assign(elsewhere, {revision: elsewhere.revision + 1});
    await made.list(0);
    await drained();
    assert.deepEqual([titles(shared.id)[0], await held()], ['Mail 4', null], 'another link written on another Mac');
    await fillUp('Mail 5');
    assert.deepEqual(await made.stop(0, tabs.id), {ok: true});
    await drained();
    assert.deepEqual([titles(shared.id), await held()], [['Mail 5', 'Docs'], null], 'a link stopped');
  });

  it('with Spaces sync off, or its choices unreadable, every Space counts as kept', async () => {
    const other = sidebar([{spaceId: id(1), name: 'Work', tabs: ['Payroll']}]);
    const b = onMac({view: () => other, mac: 'mac-b', sync: () => { throw Error('space-sync.json can’t be read'); }});
    const shared = await made.share(0, {kind: 'space', spaceId: id(1)});
    await b.start();
    await changed(b, other, 'Payroll 2');
    assert.deepEqual(titles(shared.id), ['Mail', 'Docs']);
  });
});

describe('following', () => {
  /** The owner's side: a collection shared from another sidebar, changed with `change`. */
  const owned = async () => {
    const owner = sidebar([{spaceId: id(50), name: 'Reading', tabs: ['One', 'Two']}]);
    const saved = browser;
    browser = owner;
    const shared = await made.share(0, {kind: 'space', spaceId: id(50)});
    browser = saved;
    return {shared, owner, async change(ops) {
      owner.apply(ops);
      const before = browser;
      browser = owner;
      clock += 20_000;
      made.organizationChanged(0);
      await fire();
      browser = before;
    }};
  };

  it('adds a collection as a folder in a Space, and follows the owner’s changes', async () => {
    const {shared, owner, change} = await owned();
    const preview = await made.preview(0, `${ORIGIN}/c/${shared.id}?add=1`);
    assert.deepEqual([preview.document.title, preview.itemCount, preview.following], ['Reading', 2, null]);
    const added = await made.add(0, shared.id, {kind: 'folder', spaceId: id(1)}, true);
    assert.deepEqual(browser.view(id(1)).tabs, [['Reading', 'One', 'Two'], 'Mail', 'Docs']);
    assert.equal(changes, 1, 'Spaces sync is told');
    assert.deepEqual((await made.marks(0)).following.map(row => [row.kind, row.targetId, row.id]), [['folder', added.entryId, added.followingId]]);

    const [one] = owner.state().spaces[0].entries;
    await change([{op: 'upsertEntry', entryId: one.entryId, spaceId: id(50), pinned: false, parentId: null, afterId: null, kind: 'tab', title: 'One!', titleMode: 'manual', launchUrl: 'https://one.example/', keepInSpace: true},
      {op: 'upsertSpace', spaceId: id(50), groupKey: 'default', name: 'Reading list', icon: '', afterSpaceId: null, theme: null, mode: 'system'}]);
    assert.deepEqual(await made.refresh(0, {ids: [added.followingId]}), {updated: 1});
    assert.deepEqual(browser.view(id(1)).tabs, [['Reading list', 'One!', 'Two'], 'Mail', 'Docs']);
    assert.deepEqual(await made.refresh(0, {ids: [added.followingId]}), {updated: 0}, 'nothing new: the service answers 304');
  });

  for (const destination of ['space', 'folder']) it(`keeps the person’s own tab in a folder the owner removed, and the folder, as theirs (${destination})`, async () => {
    const SUB = '00000000-0000-4000-a000-000000000001', INNER = '00000000-0000-4000-a000-000000000002', MINE = '00000000-0000-4000-b000-000000000001';
    const tab = (entryId, spaceId, parentId, title) => ({op: 'upsertEntry', entryId, spaceId, pinned: false, parentId, afterId: null, kind: 'tab', title, titleMode: 'manual', launchUrl: `https://${title.toLowerCase()}.example/`, keepInSpace: true});
    const {shared, owner, change} = await owned();
    owner.apply([{op: 'upsertEntry', entryId: SUB, spaceId: id(50), pinned: false, parentId: null, afterId: null, kind: 'folder', title: 'Sub', titleMode: 'manual', keepInSpace: true}, tab(INNER, id(50), SUB, 'Inner')]);
    await change([]);
    const added = await made.add(0, shared.id, destination === 'space' ? {kind: 'space'} : {kind: 'folder', spaceId: id(1)}, true);
    const sub = browser.state().spaces.find(space => space.spaceId === added.spaceId).entries.find(entry => entry.title === 'Sub');
    browser.apply([tab(MINE, added.spaceId, sub.entryId, 'Mine')]);
    await change([{op: 'removeEntry', entryId: SUB, action: 'archive'}]);
    assert.deepEqual(await made.refresh(0, {ids: [added.followingId]}), {updated: 1});
    const tabs = browser.view(added.spaceId).tabs, collection = destination === 'space' ? tabs : tabs[0].slice(1);
    assert.deepEqual(collection, [['Sub', 'Mine'], 'One', 'Two'], 'the owner’s link in it goes; the folder stays with the person’s tab');
    assert.deepEqual(browser.archived(), ['Inner']);
    // The folder is the person's now: the owner's later changes leave it alone.
    const [one] = owner.state().spaces[0].entries;
    await change([{op: 'upsertEntry', entryId: one.entryId, spaceId: id(50), pinned: false, parentId: null, afterId: null, kind: 'tab', title: 'One!', titleMode: 'manual', launchUrl: 'https://one.example/', keepInSpace: true}]);
    await made.refresh(0, {ids: [added.followingId]});
    assert.deepEqual(destination === 'space' ? browser.view(added.spaceId).tabs : browser.view(added.spaceId).tabs[0].slice(1), [['Sub', 'Mine'], 'One!', 'Two']);
  });

  it('keeps the name the person gave the folder', async () => {
    const {shared, change} = await owned();
    const added = await made.add(0, shared.id, {kind: 'folder', spaceId: id(1)}, true);
    const folder = browser.state().spaces[0].entries.find(entry => entry.entryId === added.entryId);
    browser.apply([{op: 'upsertEntry', ...folder, spaceId: id(1), title: 'Mine now'}]);
    await change([{op: 'upsertSpace', spaceId: id(50), groupKey: 'default', name: 'Renamed', icon: '', afterSpaceId: null, theme: null, mode: 'system'}]);
    await made.refresh(0, {ids: [added.followingId]});
    assert.equal(browser.view(id(1)).tabs[0][0], 'Mine now');
  });

  it('adds a copy as a new Space, following nothing', async () => {
    const {shared, change, owner} = await owned();
    const added = await made.add(0, shared.id, {kind: 'space'}, false);
    assert.deepEqual(browser.spaces().at(-1), added.spaceId, 'after the last Space');
    assert.deepEqual(browser.view(added.spaceId), {name: 'Reading', pinned: [], tabs: ['One', 'Two']});
    assert.equal(added.followingId, undefined);
    await change([{op: 'removeEntry', entryId: owner.state().spaces[0].entries[0].entryId, action: 'archive'}]);
    assert.deepEqual(await made.refresh(0), {updated: 0});
    assert.deepEqual(browser.view(added.spaceId).tabs, ['One', 'Two']);
  });

  it('stops following a stopped collection, leaving its items', async () => {
    const {shared} = await owned();
    const added = await made.add(0, shared.id, {kind: 'space'}, true);
    await made.stop(0, shared.id);
    clock += 60 * 60_000;
    await made.refresh(0);
    const listed = await made.list(0);
    assert.deepEqual(listed.following.map(row => [row.id, row.state, row.target.kind]), [[added.followingId, 'stopped', 'space']]);
    assert.deepEqual((await made.marks(0)).following, []);
    assert.deepEqual(browser.view(added.spaceId).tabs, ['One', 'Two']);
    await assert.rejects(made.preview(0, shared.id), error => error.code === 'STOPPED');
  });

  it('forgets a following whose Space the person removed, and stops one on request', async () => {
    const {shared} = await owned();
    const first = await made.add(0, shared.id, {kind: 'folder', spaceId: id(2)}, true);
    const second = await made.add(0, shared.id, {kind: 'folder', spaceId: id(1)}, true);
    browser.apply([{op: 'removeEntry', entryId: first.entryId, action: 'archive'}]);
    await made.refresh(0);
    assert.deepEqual((await made.list(0)).following.map(row => row.id), [second.followingId]);
    const before = listChanges;
    await made.unfollow(0, second.followingId);
    assert.equal(listChanges, before + 1, 'Settings › Shared hears of it');
    assert.deepEqual((await made.list(0)).following, []);
    assert.deepEqual(browser.view(id(1)).tabs, [['Reading', 'One', 'Two'], 'Mail', 'Docs'], 'its items stay, as the person’s own');
  });

  it('checks in once a day for the owner’s count of followers, and leaves it on Stop Following', async () => {
    const {shared} = await owned();
    const checkIns = () => cloud.calls.filter(call => call.endsWith(' follower'));
    const counted = async () => (await made.list(0)).shared.find(row => row.id === shared.id);
    const added = await made.add(0, shared.id, {kind: 'folder', spaceId: id(1)}, true);
    assert.deepEqual([(await counted()).followers, checkIns()], [1, ['PUT follower']]);
    assert.deepEqual([(await counted()).opens, (await counted()).recentOpens], [12, 5], 'the service’s counts, for the owner');
    await made.add(0, shared.id, {kind: 'space'}, false);
    assert.equal(checkIns().length, 1, 'a copy follows nothing, so it isn’t counted');

    // Checked again the same day: not told again. The next day: told once. Offline: told at the next check.
    clock += 60 * 60_000;
    await made.refresh(0, {ids: [added.followingId]});
    assert.equal(checkIns().length, 1);
    clock += 24 * 60 * 60_000;
    cloud.goDown(true);
    await made.refresh(0, {ids: [added.followingId]});
    cloud.goDown(false);
    await made.refresh(0, {ids: [added.followingId]});
    await made.refresh(0, {ids: [added.followingId]});
    assert.deepEqual(checkIns(), ['PUT follower', 'PUT follower', 'PUT follower']);
    assert.equal(cloud.followers.get(shared.id).size, 1, 'the same following, by the same token');
    const saved = JSON.parse(readFileSync(path.join(made.folder, COLLECTIONS_FILE), 'utf8')).following[0];
    assert.deepEqual(Object.keys(saved).filter(key => ['token', 'checkedInOn'].includes(key)).sort(), ['checkedInOn', 'token']);

    await made.unfollow(0, added.followingId);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([checkIns().at(-1), (await counted()).followers], ['DELETE follower', 0]);
  });

  it('a Stop Following during the day’s check-in goes after it, so the service is left without the following', async () => {
    const {shared} = await owned();
    const added = await made.add(0, shared.id, {kind: 'space'}, true);
    clock += 24 * 60 * 60_000;
    let land;
    cloud.slowCheckIns(new Promise(resolve => { land = resolve; }));
    const checking = made.refresh(0, {ids: [added.followingId]});
    while (cloud.calls.at(-1) !== 'PUT follower') await new Promise(resolve => setImmediate(resolve));
    await made.unfollow(0, added.followingId);
    land();
    await checking;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(cloud.calls.filter(call => call.endsWith(' follower')), ['PUT follower', 'PUT follower', 'DELETE follower']);
    assert.equal(cloud.followers.get(shared.id).size, 0, 'no follower left behind');
  });

  it('a stopped collection is never checked in for, and its following doesn’t tell the service it left', async () => {
    const {shared} = await owned();
    const added = await made.add(0, shared.id, {kind: 'space'}, true);
    await made.stop(0, shared.id);
    clock += 2 * 24 * 60 * 60_000;
    await made.refresh(0);
    await made.unfollow(0, added.followingId);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(cloud.calls.filter(call => call.endsWith(' follower')), ['PUT follower']);
  });

  it('refuses a link that isn’t one, or is gone', async () => {
    await assert.rejects(made.preview(0, 'https://example.com/'), error => error.code === 'NOT_FOUND');
    await assert.rejects(made.preview(0, 'nothing00000000000000000'), error => error.code === 'NOT_FOUND');
  });
});
