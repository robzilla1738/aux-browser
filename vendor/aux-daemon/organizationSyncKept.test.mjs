import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash, randomBytes} from 'node:crypto';
import {createOrganizationSync} from './stores/organizationSync.mjs';
import {decodeOrganizationFile, KEPT_FORMAT, MAX_PLAINTEXT_BYTES, ROOTS_FORMAT, rootsSpaceId} from './stores/organizationSyncMerge.mjs';

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const HOME = id(1), WORK = id(2), WORK_PIN = id(4);
const ACCOUNT = 'browser/organization/v1/account.json.gz';
const spaceFile = spaceId => `browser/organization/v1/spaces/${spaceId}.json.gz`;
/** The default group's roots file: its bar, Other and Mobile while none of its Spaces syncs. */
const ROOTS_FILE = `browser/organization/v1/roots/${rootsSpaceId('default')}.json.gz`;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
/** The Drive's cap on a file as these Macs have it (createOrganizationSync's `maxFileBytes`): 1/64 of the real one, so a Space
 * goes over it with 1/64 of the bookmarks that take it over the real one (`huge(OVER_CAP)`). */
const MAX_FILE_BYTES = MAX_PLAINTEXT_BYTES / 64, OVER_CAP = Math.ceil(14000 / 64);

/** One Drive with compare-and-swap writes, and a clock both Macs read. */
function account() {
  const files = new Map();
  let time = 1_000_000, revision = 0;
  const drive = {
    head: async () => ({revision: String(revision), files: [...files].map(([path, bytes]) => ({path, sha256: sha(bytes)}))}),
    download: async path => files.get(path),
    put: async (path, bytes, expected) => {
      if ((files.has(path) ? sha(files.get(path)) : undefined) !== expected) throw Object.assign(Error('conflict'), {status: 412});
      files.set(path, bytes); revision++;
    },
    delete: async (path, expected) => {
      if (files.has(path) && sha(files.get(path)) !== expected) throw Object.assign(Error('conflict'), {status: 412});
      files.delete(path); revision++;
    },
  };
  const read = path => files.has(path) ? decodeOrganizationFile(files.get(path), {nowMs: time}).doc : undefined;
  return {files, drive, read, now: () => time, advance: ms => { time += ms; }};
}

const space = (spaceId, name, afterSpaceId, groupKey = 'default') => ({spaceId, groupKey, afterSpaceId, name, icon: '', theme: null, mode: 'system', entries: [], bookmarks: []});
const pin = (entryId, title) => ({entryId, kind: 'tab', pinned: true, parentId: null, afterId: null, title, titleMode: 'manual',
  launchUrl: `https://example.org/${title}`, keepInSpace: true, hasLiveTab: false});
const mark = (uuid, title, root = 'bar') => ({uuid, kind: 'url', root, parentId: null, afterId: null, title, url: `https://example.org/${title}`});
const PLAIN = new Set(['bar', 'other', 'mobile']);

/** A Mac: its browser (Spaces, their pins and bookmarks, applied as aux_organization_sync_api.cc applies them: a plain-root
 * bookmark only into the group's home, a new home adopting the roots as AdoptSpaceBookmarksHome does), its per-Space sync
 * choices file, and its Spaces engine. `exported(count)` runs before each export the engine asks for. */
async function mac(t, cloud, name, spaces, {exported = () => {}, groups = [{groupKey: 'default', isolated: false, contentLoaded: true}]} = {}) {
  const dir = await mkdtemp(join(tmpdir(), `aux-kept-${name}-`));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const browser = {exportRevision: 1, groups, spaces,
    deletedSpaces: [], windowStyle: 'standard', popupShortcut: null, shortcuts: {overrides: {}, alwaysForAux: []}};
  for (const {groupKey} of groups) if (!spaces.some(each => each.groupKey === groupKey && each.bookmarkHome)) {
    const first = spaces.find(each => each.groupKey === groupKey);
    if (first) first.bookmarkHome = true;
  }
  const choices = {};
  const applied = [];
  let exports = 0;
  const find = spaceId => browser.spaces.find(each => each.spaceId === spaceId);
  const home = groupKey => browser.spaces.find(each => each.groupKey === groupKey && each.bookmarkHome);
  const apply = async ({ops}) => {
    applied.push(...ops);
    const results = ops.map((op, index) => {
      if (op.op === 'upsertSpace') {
        const {op: _, ...fields} = op;
        if (find(op.spaceId)) Object.assign(find(op.spaceId), fields);
        else browser.spaces.push({...fields, entries: [], bookmarks: [], bookmarkHome: !browser.spaces.some(each => each.groupKey === op.groupKey)});
      } else if (op.op === 'removeSpace') {
        const gone = find(op.spaceId);
        browser.spaces = browser.spaces.filter(each => each.spaceId !== op.spaceId);
        if (gone?.bookmarkHome && find(op.successorSpaceId)) Object.assign(find(op.successorSpaceId), {bookmarkHome: true, bookmarks: [...find(op.successorSpaceId).bookmarks, ...gone.bookmarks]});
      } else if (op.op === 'upsertEntry') {
        for (const each of browser.spaces) each.entries = each.entries.filter(entry => entry.entryId !== op.entryId);
        const {op: _, spaceId, ...entry} = op;
        find(spaceId).entries.push({...entry, hasLiveTab: false});
      } else if (op.op === 'removeEntry') for (const each of browser.spaces) each.entries = each.entries.filter(entry => entry.entryId !== op.entryId);
      else if (op.op === 'upsertBookmark') {
        if (PLAIN.has(op.root) && !find(op.spaceId)?.bookmarkHome) return {index, status: 'rejected', code: 'BOOKMARK_HOME_MISMATCH'};
        for (const each of browser.spaces) each.bookmarks = each.bookmarks.filter(row => row.uuid !== op.uuid);
        const {op: _, spaceId, ...row} = op;
        find(spaceId).bookmarks.push(row);
      } else if (op.op === 'removeBookmark') for (const each of browser.spaces) each.bookmarks = each.bookmarks.filter(row => row.uuid !== op.uuid);
      else if (op.op === 'setBookmarkHome') {
        const before = home(op.groupKey), after = find(op.spaceId);
        if (before && before !== after) {
          before.bookmarkHome = false;
          after.bookmarkHome = true;
          for (const row of before.bookmarks) if (PLAIN.has(row.root)) row.root = 'space';
          for (const row of after.bookmarks) if (row.root === 'space') row.root = 'bar';
        }
      } else if (op.op !== 'ensureGroup') assert.fail(`unexpected operation ${op.op}`);
      return {index, status: 'applied'};
    });
    return {exportRevision: ++browser.exportRevision, results};
  };
  const start = () => createOrganizationSync({statePath: join(dir, 'organization-sync.json'), scope: 'spaces', now: cloud.now, drive: cloud.drive, maxFileBytes: MAX_FILE_BYTES,
    identity: () => ({userId: 'user', createdAt: 1, generation: 1, enabled: true}),
    native: {
      export: async () => (exported(++exports), {...structuredClone(browser), spaceSync: structuredClone(choices)}),
      apply,
      forgetChoices: async spent => { for (const [spaceId, choice] of Object.entries(spent)) if (JSON.stringify(choices[spaceId]) === JSON.stringify(choice)) delete choices[spaceId]; },
    }});
  let engine = start();
  return {
    /** Aux quit and started again: a new engine on the same state file. */
    restart() { engine = start(); },
    statePath: join(dir, 'organization-sync.json'),
    browser, applied, find, choices, home,
    /** The person's choice for a Space, as the Settings page records it. */
    choose(spaceId, sync) { choices[spaceId] = {sync, setAt: cloud.now()}; },
    edit(change) { change(browser); browser.exportRevision++; },
    sync: async () => { cloud.advance(11_000); await engine.trigger('change'); return engine.status(); },
  };
}
const DAY = 24 * 60 * 60 * 1000;
/** Everything in the account, as text: what a test looks for in it never reached the account when it isn't there. */
const everything = cloud => JSON.stringify([...cloud.files.keys()].map(cloud.read));

test('a Space kept before it ever synced never reaches the account or another Mac', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [space(HOME, 'Personal', null), {...space(WORK, 'Work', HOME), entries: [pin(WORK_PIN, 'jira')]}]);
  a.choose(WORK, false);
  assert.equal((await a.sync()).status, 'synced');
  assert.equal(cloud.files.has(spaceFile(WORK)), false);
  assert.equal(cloud.files.has(spaceFile(HOME)), true);
  const shared = cloud.read(ACCOUNT);
  assert.equal(shared.spaceSync[WORK].v, false);
  assert.equal(shared.spaces[WORK], undefined);
  assert.ok(!JSON.stringify([...cloud.files.keys()].map(cloud.read)).includes('jira'), 'nothing of the kept Space is uploaded');

  const b = await mac(t, cloud, 'b', [space(id(9), 'Personal', null)]);
  await b.sync();
  assert.deepEqual(b.browser.spaces.map(each => each.spaceId).sort(), [HOME]);
  assert.ok(!b.applied.some(op => op.spaceId === WORK));
});

test('keeping a synced Space empties its account copy; the other Mac keeps its own and stops syncing it', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [space(HOME, 'Personal', null), {...space(WORK, 'Work', HOME), entries: [pin(WORK_PIN, 'jira')]}]);
  await a.sync();
  const b = await mac(t, cloud, 'b', [space(id(9), 'Personal', null)]);
  await b.sync();
  assert.ok(b.find(WORK), 'the second Mac has the Work Space while it syncs');

  a.choose(WORK, false);
  await a.sync();
  assert.equal(cloud.read(spaceFile(WORK)).format, KEPT_FORMAT);
  assert.deepEqual(Object.keys(cloud.read(spaceFile(WORK))).sort(), ['format', 'spaceId']);

  const before = b.applied.length;
  assert.equal((await b.sync()).status, 'synced');
  assert.deepEqual(b.find(WORK).entries.map(entry => entry.entryId), [WORK_PIN], 'the second Mac keeps its copy and its pins');
  assert.deepEqual(b.applied.slice(before), []);

  // Edits on either Mac now stay on that Mac.
  b.edit(browser => browser.spaces.find(each => each.spaceId === WORK).entries.push(pin(id(20), 'b-only')));
  a.edit(browser => { browser.spaces.find(each => each.spaceId === WORK).name = 'Work (A)'; });
  await b.sync(); await a.sync(); await b.sync();
  assert.equal(cloud.read(spaceFile(WORK)).format, KEPT_FORMAT);
  assert.ok(!a.find(WORK).entries.some(entry => entry.entryId === id(20)));
  assert.equal(b.find(WORK).name, 'Work');
  assert.ok(!JSON.stringify([...cloud.files.keys()].map(cloud.read)).includes('b-only'));
});

test('a kept Space deleted on one Mac stays on the other', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [space(HOME, 'Personal', null), space(WORK, 'Work', HOME)]);
  await a.sync();
  const b = await mac(t, cloud, 'b', [space(id(9), 'Personal', null)]);
  await b.sync();
  a.choose(WORK, false);
  await a.sync();
  await b.sync();
  a.edit(browser => {
    browser.spaces = browser.spaces.filter(each => each.spaceId !== WORK);
    browser.deletedSpaces = [{spaceId: WORK, successorSpaceId: HOME}];
  });
  await a.sync();
  assert.equal(cloud.read(ACCOUNT).spaces[WORK], undefined, 'no deletion of a kept Space reaches the account');
  assert.equal(cloud.read(spaceFile(WORK)).format, KEPT_FORMAT, 'the stub stays, so no Mac reads the Space as gone');
  await b.sync();
  assert.ok(b.find(WORK));
});

test('syncing a kept Space again uploads it, and both Macs merge what each did meanwhile', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [space(HOME, 'Personal', null), {...space(WORK, 'Work', HOME), entries: [pin(WORK_PIN, 'jira')]}]);
  await a.sync();
  const b = await mac(t, cloud, 'b', [space(id(9), 'Personal', null)]);
  await b.sync();
  a.choose(WORK, false);
  await a.sync(); await b.sync();
  b.edit(browser => browser.spaces.find(each => each.spaceId === WORK).entries.push(pin(id(21), 'from-b')));
  a.edit(browser => browser.spaces.find(each => each.spaceId === WORK).entries.push(pin(id(22), 'from-a')));
  await b.sync();

  b.choose(WORK, true);
  await b.sync();
  assert.equal(cloud.read(ACCOUNT).spaceSync[WORK].v, true);
  assert.equal(cloud.read(spaceFile(WORK)).format, 'aux.organization-sync.space.v1');
  await a.sync(); await b.sync();
  const pins = mac => mac.find(WORK).entries.map(entry => entry.entryId).sort();
  assert.deepEqual(pins(a), [WORK_PIN, id(21), id(22)].sort());
  assert.deepEqual(pins(b), pins(a));
});

test('a deletion another Mac made while the Space was kept does not remove it when it syncs again', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [space(HOME, 'Personal', null), space(WORK, 'Work', HOME)]);
  await a.sync();
  const b = await mac(t, cloud, 'b', [space(id(9), 'Personal', null)]);
  await b.sync();
  a.choose(WORK, false);
  await a.sync(); await b.sync();
  // A Mac that deleted it while kept: the account says nothing (the deletion is that Mac's own).
  b.edit(browser => {
    browser.spaces = browser.spaces.filter(each => each.spaceId !== WORK);
    browser.deletedSpaces = [{spaceId: WORK, successorSpaceId: HOME}];
  });
  await b.sync();
  a.choose(WORK, true);
  await a.sync();
  assert.ok(a.find(WORK));
  await b.sync();
  assert.ok(b.find(WORK), 'the Space syncs to the Mac again, as a Space the person asked to sync');
});

test('the stub waits until the account file says the Space is kept', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [space(HOME, 'Personal', null), space(WORK, 'Work', HOME)]);
  await a.sync();
  // The account was written moments ago: its next write waits out the ten seconds, and so does the stub.
  a.choose(WORK, false);
  cloud.advance(-10_000);
  await a.sync();
  assert.deepEqual(cloud.read(ACCOUNT).spaceSync, {});
  assert.equal(cloud.read(spaceFile(WORK)).format, 'aux.organization-sync.space.v1');
  await a.sync();
  assert.equal(cloud.read(ACCOUNT).spaceSync[WORK].v, false);
  assert.equal(cloud.read(spaceFile(WORK)).format, KEPT_FORMAT);
});

test('a deletion an older build uploads for a kept Space removes nothing here, and syncing it again brings it back to life', async t => {
  const {encodeOrganizationFile, register} = await import('./stores/organizationSyncMerge.mjs');
  const cloud = account();
  const a = await mac(t, cloud, 'a', [space(HOME, 'Personal', null), space(WORK, 'Work', HOME)]);
  await a.sync();
  a.choose(WORK, false);
  await a.sync();
  // Builds before per-Space sync know nothing of the choice, and may delete their copy of the Space.
  const shared = cloud.read(ACCOUNT);
  shared.spaces[WORK] = {alive: {...register(false, {t: cloud.now(), d: 'older-build'}), deletedAtMs: cloud.now(), successorSpaceId: HOME}};
  cloud.files.set(ACCOUNT, encodeOrganizationFile(shared));
  await a.sync();
  assert.ok(a.find(WORK));
  a.choose(WORK, true);
  await a.sync();
  assert.ok(a.find(WORK));
  assert.equal(cloud.read(ACCOUNT).spaces[WORK].alive.v, true);
  assert.equal(cloud.read(spaceFile(WORK)).format, 'aux.organization-sync.space.v1');
});

test('a choice made while a pass runs is stamped by the next pass, not lost to it', async t => {
  const cloud = account();
  let chooseAt = Infinity;
  const a = await mac(t, cloud, 'a', [space(HOME, 'Personal', null), {...space(WORK, 'Work', HOME), entries: [pin(WORK_PIN, 'jira')]}],
    {exported: count => { if (count === chooseAt) a.choose(WORK, true); }});
  a.choose(WORK, false);
  await a.sync(); await a.sync();
  assert.equal(cloud.read(ACCOUNT).spaceSync[WORK].v, false);
  // The pass reads the choices with its first export; the person syncs Work again before its last one (the export after
  // the pass applied), which the pass's own record of what it stamped must not take in.
  chooseAt = 6;
  await a.sync();
  assert.equal(cloud.read(ACCOUNT).spaceSync[WORK].v, false, 'the pass that began before the choice does not stamp it');
  await a.sync();
  assert.equal(cloud.read(ACCOUNT).spaceSync[WORK].v, true);
  assert.equal(cloud.read(spaceFile(WORK)).entries[WORK_PIN].alive.v, true);
});

test('two Macs choosing at once end with the same choice, the one stamped last', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [space(HOME, 'Personal', null), {...space(WORK, 'Work', HOME), entries: [pin(WORK_PIN, 'jira')]}]);
  await a.sync();
  const b = await mac(t, cloud, 'b', [space(id(9), 'Personal', null)]);
  await b.sync();
  a.choose(WORK, false);
  b.choose(WORK, true);
  await a.sync(); await b.sync(); await a.sync(); await b.sync();
  assert.equal(cloud.read(ACCOUNT).spaceSync[WORK].v, true);
  assert.equal(cloud.read(spaceFile(WORK)).format, 'aux.organization-sync.space.v1');
  assert.deepEqual([a.find(WORK).entries.length, b.find(WORK).entries.length], [1, 1]);
  assert.deepEqual([a.choices[WORK], b.choices[WORK]?.sync], [undefined, true], 'the choice another Mac changed after leaves the choices file');

  // And the other way round: keeping wins when it is stamped last, and nothing of the Space stays in the account.
  b.choose(WORK, true); a.choose(WORK, false);
  await b.sync(); await a.sync(); await b.sync(); await a.sync();
  assert.equal(cloud.read(ACCOUNT).spaceSync[WORK].v, false);
  assert.equal(cloud.read(spaceFile(WORK)).format, KEPT_FORMAT);
  assert.ok(a.find(WORK) && b.find(WORK));
});

test('a pin moved out of a kept Space into one that syncs is moved on the Mac that keeps it too, and deleted nowhere', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [space(HOME, 'Personal', null), {...space(WORK, 'Work', HOME), entries: [pin(WORK_PIN, 'jira')]}]);
  await a.sync();
  const b = await mac(t, cloud, 'b', [space(id(9), 'Personal', null)]);
  await b.sync();
  a.choose(WORK, false);
  await a.sync(); await b.sync();
  a.edit(browser => {
    const moved = browser.spaces.find(each => each.spaceId === WORK).entries.pop();
    browser.spaces.find(each => each.spaceId === HOME).entries.push(moved);
  });
  await a.sync(); await b.sync(); await a.sync(); await b.sync();
  const where = mac => mac.browser.spaces.filter(each => each.entries.some(entry => entry.entryId === WORK_PIN)).map(each => each.spaceId);
  assert.deepEqual([where(a), where(b)], [[HOME], [HOME]]);
  assert.equal(cloud.read(spaceFile(HOME)).entries[WORK_PIN].alive.v, true);
  assert.ok(!a.applied.some(op => op.op === 'removeEntry'));
});

test('a kept Space of a group that started again is restored from this Mac\'s own record, and still never uploaded', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [space(HOME, 'Personal', null), {...space(WORK, 'Work', HOME), entries: [pin(WORK_PIN, 'jira')]}]);
  a.choose(WORK, false);
  await a.sync(); await a.sync();
  const fresh = id(30);
  a.edit(browser => {
    browser.groups = [{groupKey: 'default', isolated: false, contentLoaded: true, resetId: id(31)}];
    browser.spaces = [{...space(fresh, 'Main', null), bookmarkHome: true}];
  });
  await a.sync();
  assert.deepEqual(a.browser.spaces.map(each => each.spaceId).sort(), [HOME, WORK].sort());
  assert.deepEqual(a.find(WORK).entries.map(entry => entry.entryId), [WORK_PIN]);
  await a.sync();
  assert.ok(!everything(cloud).includes('jira'));
  assert.equal(cloud.files.has(spaceFile(WORK)), false, 'kept before it ever synced: it has no file, not even a stub');
});

test('what an older build wrote of a kept Space goes back unchanged, so neither rewrites it', async t => {
  const {encodeOrganizationFile, register} = await import('./stores/organizationSyncMerge.mjs');
  const cloud = account();
  const a = await mac(t, cloud, 'a', [space(HOME, 'Personal', null), space(WORK, 'Work', HOME)]);
  await a.sync();
  a.choose(WORK, false);
  await a.sync(); await a.sync();
  const shared = cloud.read(ACCOUNT);
  const older = {alive: {...register(false, {t: cloud.now(), d: 'older-build'}), deletedAtMs: cloud.now(), successorSpaceId: HOME}};
  shared.spaces[WORK] = older;
  cloud.files.set(ACCOUNT, encodeOrganizationFile(shared));
  a.edit(browser => { browser.spaces.find(each => each.spaceId === HOME).name = 'Home'; });
  await a.sync();
  assert.deepEqual(cloud.read(ACCOUNT).spaces[WORK], older);
  assert.equal(cloud.read(spaceFile(HOME)).space.name.v, 'Home');
  const bytes = cloud.files.get(ACCOUNT);
  await a.sync(); await a.sync();
  assert.equal(cloud.files.get(ACCOUNT), bytes, 'the account file is not written again');
  assert.ok(a.find(WORK));
});

test('a choice to keep never lapses and its stub stays for good; a choice to sync lapses', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [space(HOME, 'Personal', null), space(WORK, 'Work', HOME), space(id(3), 'Side', WORK)]);
  await a.sync();
  a.choose(WORK, false); a.choose(id(3), false);
  await a.sync(); await a.sync();
  assert.equal(cloud.read(spaceFile(id(3))).format, KEPT_FORMAT);
  // Side is deleted here, and Work syncs again.
  a.edit(browser => {
    browser.spaces = browser.spaces.filter(each => each.spaceId !== id(3));
    browser.deletedSpaces = [{spaceId: id(3), successorSpaceId: WORK}];
  });
  a.choose(WORK, true);
  await a.sync(); await a.sync();
  assert.deepEqual(Object.keys(a.choices), [WORK], 'the choice for a Space this Mac no longer has leaves the choices file');
  assert.equal(cloud.read(ACCOUNT).spaceSync[WORK].v, true);
  for (let day = 0; day < 240; day += 30) { cloud.advance(30 * DAY); await a.sync(); }
  const shared = cloud.read(ACCOUNT);
  assert.equal(shared.spaceSync[id(3)].v, false, 'Side stays kept: a Mac on an older build may still have it');
  assert.equal(cloud.read(spaceFile(id(3))).format, KEPT_FORMAT, 'and its stub stays, which keeps that build from uploading it');
  assert.equal(shared.spaceSync[WORK], undefined, 'the choice to sync Work lapsed: a Space without a choice syncs');
  assert.equal(cloud.read(spaceFile(WORK)).format, 'aux.organization-sync.space.v1');
  assert.deepEqual(a.choices, {}, 'and the choice made here went with it');
});

test('a stub stays even when its Space syncs again and is deleted before its file is written', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [space(HOME, 'Personal', null), space(WORK, 'Work', HOME)]);
  await a.sync();
  a.choose(WORK, false);
  await a.sync(); await a.sync();
  a.choose(WORK, true);
  a.edit(browser => {
    browser.spaces = browser.spaces.filter(each => each.spaceId !== WORK);
    browser.deletedSpaces = [{spaceId: WORK, successorSpaceId: HOME}];
  });
  await a.sync(); await a.sync();
  assert.equal(cloud.read(spaceFile(WORK)).format, KEPT_FORMAT, 'a Mac on an older build may still have Work, and only the stub keeps it there');
});

test('the last choice to lapse leaves the account with none', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [space(HOME, 'Personal', null), space(WORK, 'Work', HOME)]);
  await a.sync();
  a.choose(WORK, false);
  await a.sync(); await a.sync();
  a.choose(WORK, true);
  await a.sync(); await a.sync();
  for (let day = 0; day < 210; day += 30) { cloud.advance(30 * DAY); await a.sync(); }
  assert.deepEqual(cloud.read(ACCOUNT).spaceSync, {});
});

test('a Mac back after more than 180 days away does not bring back a choice to keep that was undone meanwhile', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [space(HOME, 'Personal', null), {...space(WORK, 'Work', HOME), entries: [pin(WORK_PIN, 'jira')]}]);
  await a.sync();
  const c = await mac(t, cloud, 'c', [space(id(9), 'Personal', null)]);
  await c.sync();
  a.choose(WORK, false);
  await a.sync(); await a.sync(); await c.sync();
  // C goes away; Work syncs again, and that choice lapses.
  a.choose(WORK, true);
  await a.sync(); await a.sync();
  for (let day = 0; day < 210; day += 30) { cloud.advance(30 * DAY); await a.sync(); }
  assert.equal(cloud.read(ACCOUNT).spaceSync[WORK], undefined);
  await c.sync(); await a.sync(); await c.sync();
  assert.equal(cloud.read(ACCOUNT).spaceSync[WORK], undefined, 'C\'s record of the old choice is not a choice');
  assert.equal(cloud.read(spaceFile(WORK)).format, 'aux.organization-sync.space.v1');
  assert.ok(everything(cloud).includes('jira'));
});

test('a choice to keep made on a Mac that was away while it was undone and the undoing lapsed is spent, not made again', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [space(HOME, 'Personal', null), space(WORK, 'Work', HOME)]);
  await a.sync();
  const c = await mac(t, cloud, 'c', [space(id(9), 'Personal', null)]);
  await c.sync();
  c.choose(WORK, false);
  await c.sync(); await c.sync(); await a.sync();
  assert.equal(cloud.read(ACCOUNT).spaceSync[WORK].v, false);
  a.choose(WORK, true);
  await a.sync(); await a.sync();
  for (let day = 0; day < 210; day += 30) { cloud.advance(30 * DAY); await a.sync(); }
  await c.sync(); await a.sync(); await c.sync();
  assert.equal(cloud.read(ACCOUNT).spaceSync[WORK], undefined);
  assert.equal(cloud.read(spaceFile(WORK)).format, 'aux.organization-sync.space.v1');
  assert.deepEqual(c.choices, {}, 'the choice made on C is spent');
});

test('keeping the Space that holds the bookmarks bar keeps the bar, Other and Mobile syncing, once each, on every Mac', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [{...space(HOME, 'Personal', null), bookmarkHome: true, entries: [pin(id(40), 'private-pin')],
    bookmarks: [mark(id(41), 'bar-one'), mark(id(42), 'other-one', 'other')]}, space(WORK, 'Work', HOME)]);
  await a.sync();
  const b = await mac(t, cloud, 'b', [space(id(9), 'Personal', null)]);
  await b.sync();
  assert.equal(b.home('default').spaceId, HOME);

  a.choose(HOME, false);
  await a.sync(); await a.sync();
  const shared = cloud.read(ACCOUNT);
  assert.equal(shared.bookmarkHome.default.v, WORK, 'the account\'s roots are Work\'s now');
  assert.deepEqual(Object.keys(cloud.read(spaceFile(WORK)).bookmarks).sort(), [id(41), id(42)].sort());
  assert.equal(cloud.read(spaceFile(HOME)).format, KEPT_FORMAT);
  assert.ok(!everything(cloud).includes('private-pin'));
  assert.equal(a.home('default').spaceId, HOME, 'the bar stays where it is on this Mac');
  assert.ok(!a.applied.some(op => op.op === 'setBookmarkHome'));

  // The bar edited on the Mac that keeps its home reaches the others, and theirs reaches it.
  a.edit(browser => browser.spaces.find(each => each.spaceId === HOME).bookmarks.push(mark(id(43), 'bar-two')));
  await a.sync(); await b.sync();
  b.edit(browser => browser.spaces.find(each => each.bookmarkHome).bookmarks.push(mark(id(44), 'bar-three')));
  await b.sync(); await a.sync();
  const roots = mac => mac.home('default').bookmarks.filter(row => PLAIN.has(row.root)).map(row => row.uuid).sort();
  assert.deepEqual(roots(a), [id(41), id(42), id(43), id(44)].sort());
  assert.deepEqual(roots(b), roots(a));

  // A Mac that never had the kept Space gets the bar in its own home.
  const c = await mac(t, cloud, 'c', [space(id(50), 'Personal', null)]);
  await c.sync(); await c.sync();
  assert.deepEqual(roots(c), roots(a));
  assert.equal(c.find(HOME), undefined);
  const uuids = mac => mac.browser.spaces.flatMap(each => each.bookmarks.map(row => row.uuid));
  for (const each of [a, b, c]) assert.equal(new Set(uuids(each)).size, uuids(each).length, 'no bookmark twice');

  // Syncing the Space again gives it its roots back, everywhere.
  a.choose(HOME, true);
  await a.sync(); await a.sync(); await b.sync(); await c.sync(); await c.sync();
  assert.equal(cloud.read(ACCOUNT).bookmarkHome.default.v, HOME);
  assert.deepEqual(Object.keys(cloud.read(spaceFile(HOME)).bookmarks).sort(), [id(41), id(42), id(43), id(44)].sort());
  for (const each of [a, b, c]) assert.deepEqual(roots(each), [id(41), id(42), id(43), id(44)].sort());
});

test('deleting the Space that carries the bar beside a kept home moves the bar to the next Space that syncs', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [{...space(HOME, 'Personal', null), bookmarkHome: true, bookmarks: [mark(id(41), 'bar-one'), mark(id(42), 'other-one', 'other')]},
    space(WORK, 'Work', HOME), space(id(60), 'Next', WORK)]);
  await a.sync();
  const b = await mac(t, cloud, 'b', [space(id(9), 'Personal', null)]);
  await b.sync();
  a.choose(HOME, false);
  await a.sync(); await a.sync(); await b.sync(); await b.sync();
  assert.equal(cloud.read(ACCOUNT).bookmarkHome.default.v, WORK);
  a.edit(browser => {
    browser.spaces = browser.spaces.filter(each => each.spaceId !== WORK);
    browser.deletedSpaces = [{spaceId: WORK, successorSpaceId: HOME}];
  });
  await a.sync(); await a.sync(); await b.sync(); await b.sync(); await a.sync();
  assert.equal(cloud.read(ACCOUNT).bookmarkHome.default.v, id(60));
  assert.deepEqual(Object.keys(cloud.read(spaceFile(id(60))).bookmarks).sort(), [id(41), id(42)].sort());
  const roots = mac => mac.browser.spaces.flatMap(each => each.bookmarks.filter(row => PLAIN.has(row.root)).map(row => row.uuid)).sort();
  for (const each of [a, b]) assert.deepEqual(roots(each), [id(41), id(42)].sort());
  assert.ok(!b.applied.some(op => op.op === 'removeBookmark'));
});

test('deleting the last Space that syncs beside a kept home leaves every Mac its bar, and the next Space that syncs carries it', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [{...space(HOME, 'Personal', null), bookmarkHome: true, bookmarks: [mark(id(41), 'bar-one'), mark(id(42), 'other-one', 'other')]},
    space(WORK, 'Work', HOME)]);
  await a.sync();
  const b = await mac(t, cloud, 'b', [space(id(9), 'Personal', null)]);
  await b.sync();
  a.choose(HOME, false);
  await a.sync(); await a.sync(); await b.sync(); await b.sync();
  const roots = mac => mac.browser.spaces.flatMap(each => each.bookmarks.filter(row => PLAIN.has(row.root)).map(row => row.uuid)).sort();
  assert.deepEqual(roots(b), [id(41), id(42)].sort());
  // Work was the only Space of the group that synced: the bar has nowhere in the account to be, and no Mac reads that as
  // its bookmarks being deleted.
  a.edit(browser => {
    browser.spaces = browser.spaces.filter(each => each.spaceId !== WORK);
    browser.deletedSpaces = [{spaceId: WORK, successorSpaceId: HOME}];
  });
  await a.sync(); await a.sync(); await b.sync(); await b.sync(); await b.sync(); await a.sync();
  for (const each of [a, b]) assert.deepEqual(roots(each), [id(41), id(42)].sort());
  assert.ok(!b.applied.some(op => op.op === 'removeBookmark'));
  assert.ok(!a.applied.some(op => op.op === 'removeBookmark'));
  assert.equal(cloud.read(ROOTS_FILE).format, ROOTS_FORMAT, 'the account holds them in the group\'s roots file');
  assert.deepEqual(Object.keys(cloud.read(ROOTS_FILE).bookmarks).sort(), [id(41), id(42)].sort());
  // A new Space that syncs carries the bar again, once, on both Macs.
  a.edit(browser => browser.spaces.push(space(id(60), 'Next', HOME)));
  await a.sync(); await a.sync(); await b.sync(); await b.sync(); await a.sync(); await b.sync();
  assert.equal(cloud.read(ACCOUNT).bookmarkHome.default.v, id(60));
  assert.deepEqual(Object.keys(cloud.read(spaceFile(id(60))).bookmarks).sort(), [id(41), id(42)].sort());
  assert.equal(cloud.files.has(ROOTS_FILE), false, 'and the roots file goes');
  const uuids = mac => mac.browser.spaces.flatMap(each => each.bookmarks.map(row => row.uuid));
  for (const each of [a, b]) {
    assert.deepEqual(roots(each), [id(41), id(42)].sort());
    assert.equal(new Set(uuids(each)).size, uuids(each).length, 'no bookmark twice');
  }
});

/** Two Macs that keep every Space of the default group: A made the bar, B came in before the Spaces were kept. */
async function everythingKept(t, cloud) {
  const a = await mac(t, cloud, 'a', [{...space(HOME, 'Personal', null), bookmarkHome: true, entries: [pin(id(40), 'private-pin')],
    bookmarks: [mark(id(41), 'bar-one'), mark(id(42), 'other-one', 'other')]}, {...space(WORK, 'Work', HOME), entries: [pin(WORK_PIN, 'work-pin')]}]);
  await a.sync();
  const b = await mac(t, cloud, 'b', [space(id(9), 'Personal', null)]);
  await b.sync();
  a.choose(HOME, false); a.choose(WORK, false);
  await a.sync(); await a.sync(); await b.sync(); await b.sync();
  return {a, b};
}
const rootRows = mac => mac.browser.spaces.flatMap(each => each.bookmarks.filter(row => PLAIN.has(row.root)));
const rootIds = mac => rootRows(mac).map(row => row.uuid).sort();
const allIds = mac => mac.browser.spaces.flatMap(each => each.bookmarks.map(row => row.uuid));

test('with every Space kept, the bar, Other and Mobile stay in the account, and a new Mac gets them', async t => {
  const cloud = account();
  const {a, b} = await everythingKept(t, cloud);
  assert.deepEqual(Object.keys(cloud.read(ROOTS_FILE).bookmarks).sort(), [id(41), id(42)].sort());
  assert.ok(!everything(cloud).includes('private-pin') && !everything(cloud).includes('work-pin'), 'nothing else of the kept Spaces');
  assert.equal(cloud.files.has(spaceFile(WORK)) && cloud.read(spaceFile(WORK)).format, KEPT_FORMAT);
  for (const each of [a, b]) assert.deepEqual(rootIds(each), [id(41), id(42)].sort());

  // A Mac signing in for the first time has none of the Spaces, and gets the bar in its own Space, which syncs.
  const c = await mac(t, cloud, 'c', [space(id(50), 'Personal', null)]);
  await c.sync(); await c.sync();
  assert.deepEqual(rootIds(c), [id(41), id(42)].sort());
  assert.equal(c.home('default').spaceId, id(50));
  // C's Space syncs, so the bar moves into it, by the same ids, and the roots file goes.
  await a.sync(); await b.sync(); await a.sync(); await b.sync(); await c.sync();
  assert.equal(cloud.read(ACCOUNT).bookmarkHome.default.v, id(50));
  assert.deepEqual(Object.keys(cloud.read(spaceFile(id(50))).bookmarks).sort(), [id(41), id(42)].sort());
  assert.equal(cloud.files.has(ROOTS_FILE), false);
  for (const each of [a, b, c]) {
    assert.deepEqual(rootIds(each), [id(41), id(42)].sort());
    assert.equal(new Set(allIds(each)).size, allIds(each).length, 'no bookmark twice');
  }
  assert.equal(a.home('default').spaceId, HOME, 'the bar stays in the kept home on the Macs that keep it');
});

test('with every Space kept, both Macs edit the bar and each gets the other\'s edits', async t => {
  const cloud = account();
  const {a, b} = await everythingKept(t, cloud);
  a.edit(browser => browser.spaces.find(each => each.spaceId === HOME).bookmarks.push(mark(id(43), 'bar-two')));
  b.edit(browser => {
    const bar = browser.spaces.find(each => each.bookmarkHome).bookmarks;
    bar.find(row => row.uuid === id(41)).title = 'bar-one renamed';
    bar.push(mark(id(44), 'mobile-one', 'mobile'));
  });
  await a.sync(); await b.sync(); await a.sync(); await b.sync();
  assert.deepEqual(Object.keys(cloud.read(ROOTS_FILE).bookmarks).sort(), [id(41), id(42), id(43), id(44)].sort());
  for (const each of [a, b]) {
    assert.deepEqual(rootIds(each), [id(41), id(42), id(43), id(44)].sort());
    assert.equal(rootRows(each).find(row => row.uuid === id(41)).title, 'bar-one renamed');
    assert.equal(new Set(allIds(each)).size, allIds(each).length, 'no bookmark twice');
  }
  // A deletion on one reaches the other.
  b.edit(browser => { const home = browser.spaces.find(each => each.bookmarkHome); home.bookmarks = home.bookmarks.filter(row => row.uuid !== id(43)); });
  await b.sync(); await a.sync();
  for (const each of [a, b]) assert.deepEqual(rootIds(each), [id(41), id(42), id(44)].sort());
});

test('with every Space kept, syncing one again moves the bar back into it, by the same ids, once', async t => {
  const cloud = account();
  const {a, b} = await everythingKept(t, cloud);
  a.choose(WORK, true);
  await a.sync(); await a.sync(); await b.sync(); await b.sync(); await a.sync();
  assert.equal(cloud.read(ACCOUNT).bookmarkHome.default.v, WORK);
  assert.deepEqual(Object.keys(cloud.read(spaceFile(WORK)).bookmarks).sort(), [id(41), id(42)].sort());
  assert.equal(cloud.files.has(ROOTS_FILE), false, 'the roots file goes once a Space carries the bar');
  for (const each of [a, b]) {
    assert.deepEqual(rootIds(each), [id(41), id(42)].sort());
    assert.equal(new Set(allIds(each)).size, allIds(each).length, 'no bookmark twice');
    assert.equal(each.home('default').spaceId, HOME, 'the bar stays in the kept home');
  }
  assert.ok(!a.applied.some(op => op.op === 'removeBookmark') && !b.applied.some(op => op.op === 'removeBookmark'));
});

const G2 = id(500), SECRET = id(3), SECRET_TWO = id(5);
const twoGroups = [{groupKey: 'default', isolated: false, contentLoaded: true}, {groupKey: G2, isolated: true, contentLoaded: true}];
const rootsFileOf = groupKey => `browser/organization/v1/roots/${rootsSpaceId(groupKey)}.json.gz`;

test('an isolated group whose every Space was kept before it ever synced keeps its bar on this Mac, out of the account', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [{...space(HOME, 'Personal', null), bookmarks: [mark(id(41), 'default-bar')]}, space(WORK, 'Work', HOME),
    {...space(SECRET, 'Secret', null, G2), bookmarks: [mark(id(61), 'secret-bar'), mark(id(62), 'secret-other', 'other')]},
    space(SECRET_TWO, 'Secret two', SECRET, G2)], {groups: twoGroups});
  a.choose(SECRET, false); a.choose(SECRET_TWO, false);
  await a.sync();
  const b = await mac(t, cloud, 'b', [space(id(9), 'Personal', null)]);
  for (let round = 0; round < 3; round++) { await a.sync(); await b.sync(); }
  assert.equal(cloud.read(ACCOUNT).groups[G2], undefined, 'the account never learns the group');
  assert.equal(cloud.files.has(rootsFileOf(G2)), false, 'no roots file for a group the account doesn\'t register');
  assert.ok(!everything(cloud).includes('secret-'), 'nothing of the group reaches the account');
  assert.ok(!b.browser.spaces.some(each => each.bookmarks.some(row => row.uuid === id(61) || row.uuid === id(62))), 'and nothing reaches another Mac');
  const secret = a.find(SECRET);
  assert.deepEqual(secret.bookmarks.map(row => [row.uuid, row.root]), [[id(61), 'bar'], [id(62), 'other']], 'this Mac keeps them where they were');
  assert.ok(b.browser.spaces.some(each => each.bookmarks.some(row => row.uuid === id(41))), 'the default group\'s bar still syncs');
  assert.ok(!a.applied.some(op => op.op === 'removeBookmark') && !b.applied.some(op => op.op === 'removeBookmark'));
});

/** Bookmarks enough to take a file past the 2 MiB cap: long random URLs that don't compress. */
const huge = (count, root) => Array.from({length: count}, (_, i) => ({...mark(id(100000 + i), `h${i}`, root),
  url: `https://example.org/${randomBytes(150).toString('base64url')}`}));
const holds = (mac, uuid) => mac.browser.spaces.some(each => each.bookmarks.some(row => row.uuid === uuid));

test('a roots file too large to upload stays as it was, and a Space that takes the bar but goes up without its bookmarks deletes none', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [{...space(HOME, 'Personal', null), bookmarkHome: true, bookmarks: [mark(id(41), 'one'), mark(id(42), 'two', 'other')]},
    space(WORK, 'Work', HOME)]);
  await a.sync();
  const b = await mac(t, cloud, 'b', [space(id(9), 'Personal', null)]);
  for (let round = 0; round < 2; round++) { await b.sync(); await a.sync(); }
  a.choose(HOME, false); a.choose(WORK, false);
  for (let round = 0; round < 2; round++) { await a.sync(); await b.sync(); }
  a.edit(browser => browser.spaces.find(each => each.bookmarkHome).bookmarks.push(...huge(OVER_CAP, 'bar')));
  const status = await a.sync();
  assert.equal(status.pending[ROOTS_FILE].reason, 'too-large');
  await b.sync();
  assert.deepEqual(Object.keys(cloud.read(ROOTS_FILE).bookmarks).sort(), [id(41), id(42)].sort(), 'the roots file keeps what it had');
  b.choose(WORK, true);
  for (let round = 0; round < 4; round++) {
    await b.sync(); await a.sync();
    for (const each of [a, b]) assert.ok(holds(each, id(41)) && holds(each, id(42)), `round ${round}: both Macs keep the bar`);
  }
  assert.equal(cloud.read(spaceFile(WORK)).bookmarksOmitted, true, 'the Space that carries the bar went up without its bookmarks');
  assert.ok(!a.applied.some(op => op.op === 'removeBookmark') && !b.applied.some(op => op.op === 'removeBookmark'));
});

test('a Space file that went up without its bookmarks deletes none of them on another Mac', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [{...space(HOME, 'Personal', null), bookmarks: [mark(id(41), 'one')]},
    {...space(WORK, 'Work', HOME), bookmarks: [mark(id(51), 'work-one', 'space')]}]);
  await a.sync();
  const b = await mac(t, cloud, 'b', [space(id(9), 'Personal', null)]);
  for (let round = 0; round < 2; round++) { await b.sync(); await a.sync(); }
  a.edit(browser => browser.spaces.find(each => each.spaceId === WORK).bookmarks.push(...huge(OVER_CAP, 'space')));
  for (const [step, each] of [a, b, a, b, a].entries()) {
    await each.sync();
    const file = cloud.read(spaceFile(WORK));
    assert.notEqual(file.bookmarks[id(51)]?.alive?.v, false, `step ${step}: never a tombstone`);
    for (const other of [a, b]) assert.ok(holds(other, id(51)), `step ${step}: both Macs keep it`);
  }
  assert.ok(!a.applied.some(op => op.op === 'removeBookmark') && !b.applied.some(op => op.op === 'removeBookmark'));
});

test('the roots file stays until the Space that takes the bar goes up with its bookmarks, so a new Mac still gets the bar', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [{...space(HOME, 'Personal', null), bookmarkHome: true, bookmarks: [mark(id(41), 'one'), mark(id(42), 'two', 'other')]},
    space(WORK, 'Work', HOME)]);
  await a.sync();
  a.choose(HOME, false); a.choose(WORK, false);
  await a.sync(); await a.sync();
  a.edit(browser => browser.spaces.find(each => each.bookmarkHome).bookmarks.push(...huge(OVER_CAP, 'bar')));
  a.choose(WORK, true);
  await a.sync(); await a.sync();
  assert.equal(cloud.read(spaceFile(WORK)).bookmarksOmitted, true);
  assert.deepEqual(Object.keys(cloud.read(ROOTS_FILE).bookmarks).sort(), [id(41), id(42)].sort(), 'the roots file is what the account has of the bar');
  const c = await mac(t, cloud, 'c', [space(id(29), 'Personal', null)]);
  await c.sync(); await c.sync();
  assert.ok(holds(c, id(41)) && holds(c, id(42)), 'a new Mac gets the bar');
  assert.ok(holds(a, id(41)) && holds(a, id(42)));
});

/** Every write to the Drive from now on: the path, shortened. */
const writesTo = cloud => {
  const writes = [], put = cloud.drive.put;
  cloud.drive.put = async (path, ...rest) => { writes.push(path); return put(path, ...rest); };
  return writes;
};

test('a Space file over the cap settles: no Mac writes it while nobody edits, an edit still goes up, and it fits again once small', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [{...space(HOME, 'Personal', null), bookmarks: [mark(id(41), 'one')]},
    {...space(WORK, 'Work', HOME), bookmarks: [mark(id(51), 'work-one', 'space')]}]);
  await a.sync();
  const b = await mac(t, cloud, 'b', [space(id(9), 'Personal', null)]);
  for (let round = 0; round < 2; round++) { await b.sync(); await a.sync(); }
  a.edit(browser => browser.spaces.find(each => each.spaceId === WORK).bookmarks.push(...huge(OVER_CAP, 'space')));
  for (let round = 0; round < 3; round++) { await a.sync(); await b.sync(); }
  assert.equal(cloud.read(spaceFile(WORK)).bookmarksOmitted, true);
  const writes = writesTo(cloud);
  for (let round = 0; round < 6; round++) { await a.sync(); await b.sync(); }
  assert.deepEqual(writes, [], 'nothing changed, nothing written');

  // An edit on the Mac whose copy fits goes up, reaches the other, and the file settles again.
  b.edit(browser => browser.spaces.find(each => each.spaceId === WORK).bookmarks.push(mark(id(52), 'work-two', 'space')));
  await b.sync();
  assert.ok(cloud.read(spaceFile(WORK)).bookmarks[id(52)], 'the edit is in the account');
  await a.sync();
  assert.ok(holds(a, id(52)), 'and on the other Mac');
  writes.length = 0;
  for (let round = 0; round < 4; round++) { await a.sync(); await b.sync(); }
  assert.deepEqual(writes, [], 'settled again');
  for (const each of [a, b]) assert.ok(holds(each, id(51)) && holds(each, id(52)));

  // Once the Space is small again, its bookmarks go up with it.
  a.edit(browser => { const work = browser.spaces.find(each => each.spaceId === WORK); work.bookmarks = work.bookmarks.filter(row => !row.title.startsWith('h')); });
  await a.sync(); await b.sync();
  const file = cloud.read(spaceFile(WORK));
  assert.equal(file.bookmarksOmitted, false);
  assert.ok(file.bookmarks[id(51)]?.alive.v && file.bookmarks[id(52)]?.alive.v);
});

test('a bookmark edit in a Space over the cap still goes up after its upload was refused and Aux restarted, and both Macs end the same', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [{...space(HOME, 'Personal', null), bookmarks: [mark(id(41), 'one')]},
    {...space(WORK, 'Work', HOME), bookmarks: [mark(id(51), 'work-one', 'space'), mark(id(52), 'work-two', 'space')]}]);
  await a.sync();
  const b = await mac(t, cloud, 'b', [space(id(9), 'Personal', null)]);
  for (let round = 0; round < 2; round++) { await b.sync(); await a.sync(); }
  a.edit(browser => browser.spaces.find(each => each.spaceId === WORK).bookmarks.push(...huge(OVER_CAP, 'space')));
  for (let round = 0; round < 2; round++) { await a.sync(); await b.sync(); }
  assert.equal(cloud.read(spaceFile(WORK)).bookmarksOmitted, true);
  // B renames one, deletes one and adds one; the Drive refuses the Space's first upload (429).
  b.edit(browser => {
    const work = browser.spaces.find(each => each.spaceId === WORK);
    work.bookmarks = work.bookmarks.filter(row => row.uuid !== id(52));
    work.bookmarks.find(row => row.uuid === id(51)).title = 'work-one renamed';
    work.bookmarks.push(mark(id(53), 'work-three', 'space'));
  });
  const put = cloud.drive.put;
  let refused = 0;
  cloud.drive.put = async (path, ...rest) => {
    if (path === spaceFile(WORK) && !refused++) throw Object.assign(Error('rate limited'), {status: 429});
    return put(path, ...rest);
  };
  assert.equal((await b.sync()).pending[spaceFile(WORK)].reason, 'quota');
  assert.equal(refused, 1);
  b.restart();
  cloud.advance(2 * 60 * 60 * 1000);
  for (let round = 0; round < 3; round++) { await b.sync(); await a.sync(); }
  const titleOf = (mac, uuid) => mac.browser.spaces.flatMap(each => each.bookmarks).find(row => row.uuid === uuid)?.title;
  for (const each of [a, b]) {
    assert.equal(titleOf(each, id(51)), 'work-one renamed');
    assert.ok(!holds(each, id(52)) && holds(each, id(53)));
  }
  const writes = writesTo(cloud);
  for (let round = 0; round < 4; round++) { await a.sync(); await b.sync(); }
  assert.deepEqual(writes, [], 'and then nothing is rewritten');
});

test('an edit whose upload failed on 757 still goes up after the update, though the Space has gone over the cap since', async t => {
  const cloud = account();
  const a = await mac(t, cloud, 'a', [{...space(HOME, 'Personal', null), bookmarks: [mark(id(41), 'one')]},
    {...space(WORK, 'Work', HOME), bookmarks: [mark(id(51), 'work-one', 'space')]}]);
  await a.sync();
  const b = await mac(t, cloud, 'b', [space(id(9), 'Personal', null)]);
  for (let round = 0; round < 2; round++) { await b.sync(); await a.sync(); }
  // B renames and adds; the Drive refuses the Space's upload.
  b.edit(browser => {
    const work = browser.spaces.find(each => each.spaceId === WORK);
    work.bookmarks.find(row => row.uuid === id(51)).title = 'work-one renamed';
    work.bookmarks.push(mark(id(53), 'work-three', 'space'));
  });
  const put = cloud.drive.put;
  cloud.drive.put = async (path, ...rest) => {
    if (path === spaceFile(WORK)) throw Object.assign(Error('rate limited'), {status: 429});
    return put(path, ...rest);
  };
  assert.equal((await b.sync()).pending[spaceFile(WORK)].reason, 'quota');
  cloud.drive.put = put;
  // Meanwhile A takes the Space over the cap, so the account's file goes up without its bookmarks.
  a.edit(browser => browser.spaces.find(each => each.spaceId === WORK).bookmarks.push(...huge(OVER_CAP, 'space')));
  await a.sync();
  assert.equal(cloud.read(spaceFile(WORK)).bookmarksOmitted, true);
  // B's state file as 757 saved it (no `unsentBookmarks`), read by the updated build.
  const saved = JSON.parse(await readFile(b.statePath, 'utf8'));
  delete saved.unsentBookmarks;
  await writeFile(b.statePath, JSON.stringify(saved));
  b.restart();
  cloud.advance(2 * 60 * 60 * 1000);
  for (let round = 0; round < 3; round++) { await b.sync(); await a.sync(); }
  const titleOf = (mac, uuid) => mac.browser.spaces.flatMap(each => each.bookmarks).find(row => row.uuid === uuid)?.title;
  for (const each of [a, b]) {
    assert.equal(titleOf(each, id(51)), 'work-one renamed');
    assert.ok(holds(each, id(53)));
  }
});

test('a deletion\'s tombstone leaves the account once it expires, with two Macs: a roots file of tombstones goes with it', async t => {
  for (const where of ['roots file', 'Space file']) {
    const cloud = account();
    const a = await mac(t, cloud, 'a', [{...space(HOME, 'Personal', null), bookmarkHome: true, bookmarks: [mark(id(41), 'one'), mark(id(42), 'other-one', 'other')]},
      space(WORK, 'Work', HOME)]);
    await a.sync();
    const b = await mac(t, cloud, 'b', [space(id(9), 'Personal', null)]);
    for (let round = 0; round < 2; round++) { await b.sync(); await a.sync(); }
    // With every Space kept the roots are in the roots file; else in the home's Space file.
    if (where === 'roots file') { a.choose(HOME, false); a.choose(WORK, false); }
    for (let round = 0; round < 2; round++) { await a.sync(); await b.sync(); }
    const path = where === 'roots file' ? ROOTS_FILE : spaceFile(HOME);
    a.edit(browser => { browser.spaces.find(each => each.spaceId === HOME).bookmarks = []; });
    await a.sync(); await b.sync();
    assert.equal(cloud.read(path).bookmarks[id(41)].alive.v, false, `${where}: the deletion is a tombstone`);
    for (let day = 4; day <= 100; day += 4) {
      cloud.advance(4 * DAY);
      await a.sync(); await b.sync();
      if (day <= 32) continue;
      if (where === 'roots file') assert.equal(cloud.read(path), undefined, `day ${day}: the roots file of tombstones is gone`);
      else assert.deepEqual(cloud.read(path).bookmarks, {}, `day ${day}: the expired tombstones aren't stamped again`);
    }
    for (const each of [a, b]) assert.ok(!holds(each, id(41)) && !holds(each, id(42)), `${where}: deleted on both Macs`);
  }
});
