// Organization sync's runtime around Aux's engine: which scopes run, waiting for the browser, the profile it asks, one head
// read for both scopes, and the combined status sync.overview shows. The engine itself is tested with Aux's module.
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {createOrganizationRuntime} = await import(new URL('../src/sync/organization.ts', import.meta.url).href);
const root = mkdtempSync(path.join(os.tmpdir(), 'aux-org-sync-'));
after(() => rmSync(root, {recursive: true, force: true}));
const EMPTY = {exportRevision: 1, groups: [], spaces: [], deletedSpaces: [], windowStyle: 'standard', popupShortcut: null, shortcuts: {overrides: {}, alwaysForAux: []}};

function runtime({on = {spaces: true, settings: true}, profiles = [], slowHead = 0, offline = () => false, files = []} = {}) {
  const seen = {heads: 0, uploads: [], commands: [], settled: 0, writes: 0};
  const deps = {
    drive: {
      head: async () => {
        seen.heads++;
        await new Promise(resolve => setTimeout(resolve, slowHead));
        if (offline()) throw Object.assign(Error('fetch failed'), {code: 'ECONNRESET'});
        return {etag: '"1"', files: files.map(file => ({path: file, sha256: 'a'.repeat(64)}))};
      },
      // Every file the account has fails to download here.
      download: async () => { throw Object.assign(Error('fetch failed'), {code: 'ECONNRESET'}); },
      upload: async (_accountId, file) => (seen.uploads.push(file), true),
      remove: async () => true,
    },
    identity: (_accountId, scope) => ({userId: 'u1', createdAt: '2026-01-01T00:00:00.000Z', generation: 1, enabled: on[scope]}),
    profiles: () => profiles,
    profilePath: profileId => ({p1: '/x/Profile 1', p2: '/x/Default'})[profileId],
    command: async (method, params, route) => (seen.commands.push([method, params, route.profileId]), method === 'Aux.getOrganizationSyncState' ? structuredClone(EMPTY) : {}),
    controlRoot: accountId => path.join(root, String(Math.random()), `u/${accountId}`),
    spaceChoices: async () => ({}), forgetSpaceChoices: async () => {},
    onSettled: () => seen.settled++,
    // The daemon passes its write boundary: every write of a scope's state file goes through it.
    write: action => (seen.writes++, action()),
    log: () => {},
  };
  return {seen, runtime: createOrganizationRuntime(deps)};
}

test('off: nothing runs and the status is off', async () => {
  const {runtime: r, seen} = runtime({on: {spaces: false, settings: false}});
  r.reconcile(0);
  await r.trigger(0);
  assert.deepEqual([r.status(0).status, seen.heads], ['off', 0]);
});

test('before the browser connects, a pass waits; then it asks the Default profile, once per scope, on one head read', async () => {
  const profiles = [];
  const {runtime: r, seen} = runtime({profiles, slowHead: 20});
  await r.trigger(0);
  assert.equal(r.status(0).status, 'syncing', 'waiting for the browser');
  profiles.push({profileId: 'p1', browserMode: 'default'}, {profileId: 'p2', browserMode: 'default'}, {profileId: 'p3', browserMode: 'incognito'});
  seen.heads = 0;
  await r.trigger(0);
  assert.ok(seen.commands.length >= 2 && seen.commands.every(([, , profileId]) => profileId === 'p2'), 'the Default profile');
  const exports = seen.commands.filter(([method]) => method === 'Aux.getOrganizationSyncState').map(([, params]) => JSON.stringify(params));
  assert.deepEqual([exports.includes('{}'), exports.includes('{"spaceIds":[]}')], [true, true], 'the settings scope reads no Spaces');
  assert.equal(seen.heads, 1, 'both scopes shared one head read');
  assert.ok(seen.uploads.some(file => file.startsWith('browser/organization/v1/')));
  assert.ok(seen.writes >= 3, 'the state file (folder, temporary file, rename) is written through the host\'s write hook');
  const status = r.status(0);
  assert.deepEqual([Object.keys(status.categories), ['pending', 'synced'].includes(status.status), status.error], [['spaces', 'settings'], true, null]);
  assert.ok(seen.settled >= 1);
});

test('one scope switched off reads as off while the other runs', async () => {
  const {runtime: r} = runtime({on: {spaces: false, settings: true}, profiles: [{profileId: 'p2', browserMode: 'default'}]});
  await r.trigger(0);
  assert.equal(r.status(0).categories.spaces.status, 'off');
  assert.notEqual(r.status(0).categories.settings.status, 'off');
  r.stop(0);
});

test('only a Spaces pass that finished cleanly counts as settled; a failed one never does', async () => {
  let down = true, settled = 0;
  const {runtime: r, seen} = runtime({profiles: [{profileId: 'p2', browserMode: 'default'}], offline: () => down});
  r.onSpacesSettled(() => settled++);
  await r.trigger(0).catch(() => {});
  assert.equal(r.status(0).categories.spaces.status, 'error');
  assert.ok(seen.settled >= 1, 'the engine settled the failed pass');
  assert.equal(settled, 0, 'a failed pass is not a settled one: this Mac may not hold the account’s Spaces');
  down = false;
  await r.trigger(0);
  assert.ok(['synced', 'pending'].includes(r.status(0).categories.spaces.status));
  assert.equal(settled, 1, 'the clean pass is');
  r.stop(0);
});

test('a settled pass names the Spaces whose file it couldn’t read; the account file’s, all of them', async () => {
  const SPACE = '00000000-0000-4000-8000-000000000001', ROOT = 'browser/organization/v1/';
  for (const [files, unread] of [[[`${ROOT}spaces/${SPACE}.json.gz`], [SPACE]], [[`${ROOT}account.json.gz`, `${ROOT}spaces/${SPACE}.json.gz`], 'all']]) {
    const {runtime: r} = runtime({profiles: [{profileId: 'p2', browserMode: 'default'}], files});
    const seen = [];
    r.onSpacesSettled(settled => seen.push(settled));
    await r.trigger(0).catch(() => {});
    assert.equal(r.status(0).categories.spaces.status, 'pending', 'the pass settles, its unread files protected');
    assert.deepEqual(seen.map(({accountId, unread}) => [accountId, unread === 'all' ? 'all' : [...unread]]), [[0, unread]],
      'the Space this Mac never got the account’s copy of is not settled');
    r.stop(0);
  }
});

test('a Space renamed and one added on another Mac arrive here through applyRemoteOrganization, on the Default profile, in a four-Space home', async t => {
  const {createHash} = await import('node:crypto');
  t.mock.timers.enable({apis: ['Date'], now: 100_000});
  // The account's Drive, shared by both Macs.
  const files = new Map();
  let puts = 0;
  const drive = {
    head: async () => (puts ? {etag: `"${puts}"`, files: [...files].map(([file, bytes]) => ({path: file, sha256: createHash('sha256').update(bytes).digest('hex')}))} : null),
    download: async (_accountId, file) => files.get(file),
    upload: async (_accountId, file, bytes) => (puts++, files.set(file, Buffer.from(bytes)), true),
    remove: async (_accountId, file) => (puts++, files.delete(file), true),
  };
  const id = n => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
  const home = () => ({...structuredClone(EMPTY), groups: [{groupKey: 'default', isolated: false, contentLoaded: true}],
    spaces: ['Work', 'Home', 'Study', 'Travel'].map((name, at) => ({spaceId: id(at + 1), groupKey: 'default', afterSpaceId: at ? id(at) : null, name, icon: '', theme: null, mode: 'system', entries: [], bookmarks: []}))});
  /** One Mac: its browser's organization (the native model) and the profiles connected for the account. */
  const mac = name => {
    const browser = home(), applied = [], control = path.join(root, name);
    const deps = {
      drive, identity: () => ({userId: 'u1', createdAt: '2026-01-01T00:00:00.000Z', generation: 1, enabled: true}),
      profiles: () => [{profileId: 'p1', browserMode: 'default'}, {profileId: 'p2', browserMode: 'default'}, {profileId: 'p3', browserMode: 'incognito'}],
      profilePath: profileId => ({p1: '/x/Profile 1', p2: '/x/Default', p3: '/x/Default'})[profileId],
      async command(method, params, route) {
        if (method === 'Aux.getOrganizationSyncState') return structuredClone(browser);
        applied.push({route, ops: params.ops});
        for (const op of params.ops) {
          assert.equal(op.op, 'upsertSpace', JSON.stringify(op));
          const existing = browser.spaces.find(space => space.spaceId === op.spaceId);
          const {op: _op, ...fields} = op;
          if (existing) Object.assign(existing, fields);
          else browser.spaces.push({entries: [], bookmarks: [], ...fields});
        }
        return {exportRevision: ++browser.exportRevision, results: params.ops.map((_, index) => ({index, status: 'applied'}))};
      },
      controlRoot: () => control, spaceChoices: async () => ({}), forgetSpaceChoices: async () => {}, onSettled() {}, log() {},
    };
    return {browser, applied, runtime: createOrganizationRuntime(deps)};
  };
  const a = mac('two-a'), b = mac('two-b');
  await a.runtime.trigger(0);
  t.mock.timers.tick(20_000);
  await b.runtime.trigger(0);
  assert.deepEqual(b.applied, [], 'the same four Spaces: nothing to apply');
  assert.equal(b.runtime.status(0).categories.spaces.status, 'synced');

  // On the other Mac: Study renamed, and a fifth Space added after Travel.
  a.browser.spaces.find(space => space.name === 'Study').name = 'Study 2026';
  a.browser.spaces.push({spaceId: id(5), groupKey: 'default', afterSpaceId: id(4), name: 'Garden', icon: '', theme: null, mode: 'system', entries: [], bookmarks: []});
  a.browser.exportRevision++;
  t.mock.timers.tick(20_000);
  await a.runtime.trigger(0);
  t.mock.timers.tick(20_000);
  await b.runtime.trigger(0);
  assert.ok(b.applied.length >= 1);
  assert.ok(b.applied.every(({route}) => route.accountId === 0 && route.profileId === 'p2' && route.browserMode === 'default'), 'the Default profile, never another or incognito');
  assert.deepEqual(b.browser.spaces.map(space => space.name).sort(), ['Garden', 'Home', 'Study 2026', 'Travel', 'Work']);
  assert.equal(b.browser.spaces.find(space => space.spaceId === id(5)).afterSpaceId, id(4));
  assert.equal(b.runtime.status(0).categories.spaces.status, 'synced');
  a.runtime.stop(0);
  b.runtime.stop(0);
});

test('browser().apply sends scope: local only for local accounts, never for cloud accounts or sync passes, and catches mid-apply mode changes', async () => {
  let isLocal = true;
  const sent = [];
  let flipDuringApply = false;
  const r = createOrganizationRuntime({
    drive: {head: async () => null, download: async () => new Uint8Array(), upload: async () => true, remove: async () => true},
    identity: () => isLocal ? {enabled: false} : {userId: 'u1', createdAt: '2026-01-01T00:00:00.000Z', generation: 1, enabled: true},
    localAccount: () => isLocal,
    profiles: () => [{profileId: 'p2', browserMode: 'default'}],
    profilePath: () => '/x/Default',
    command: async (method, params) => {
      sent.push([method, params]);
      if (flipDuringApply && method === 'Aux.applyRemoteOrganization') isLocal = false;
      return method === 'Aux.getOrganizationSyncState' ? structuredClone(EMPTY) : {exportRevision: 2, results: []};
    },
    controlRoot: () => path.join(root, String(Math.random())),
    spaceChoices: async () => ({}),
    forgetSpaceChoices: async () => {},
    onSettled: () => {},
    log: () => {},
  });
  await r.browser(0).apply({baseExportRevision: 1, operationId: 'local-1', ops: []});
  assert.deepEqual(sent.at(-1), ['Aux.applyRemoteOrganization', {baseExportRevision: 1, operationId: 'local-1', ops: [], scope: 'local'}]);

  isLocal = false;
  await r.browser(0).apply({baseExportRevision: 2, operationId: 'cloud-1', ops: []});
  assert.deepEqual(sent.at(-1), ['Aux.applyRemoteOrganization', {baseExportRevision: 2, operationId: 'cloud-1', ops: []}]);

  isLocal = true;
  flipDuringApply = true;
  await assert.rejects(r.browser(0).apply({baseExportRevision: 2, operationId: 'race-1', ops: []}), /Organization profile binding changed/);
});

test('settled caches unchanged organization-sync.json by stat, coalesces concurrent reads, and refreshes on replace or removal', async () => {
  const dir = path.join(root, 'settled-cache');
  mkdirSync(dir, {recursive: true});
  const file = path.join(dir, 'organization-sync.json');
  const r = createOrganizationRuntime({
    drive: {head: async () => null, download: async () => new Uint8Array(), upload: async () => true, remove: async () => true},
    identity: () => ({enabled: false}),
    profiles: () => [],
    profilePath: () => undefined,
    command: async () => ({}),
    controlRoot: () => dir,
    spaceChoices: async () => ({}),
    forgetSpaceChoices: async () => {},
    onSettled: () => {},
    log: () => {},
  });

  assert.equal(await r.settled(0), null, 'missing file returns null');

  const v1 = {base: {account: {spaceSync: {s1: {v: false, t: 10}}}}, lastExport: {spaceSync: {s1: {sync: false, setAt: 10}}, spaces: [{spaceId: 's1', entries: []}]}};
  writeFileSync(file, JSON.stringify(v1));
  const [first, concurrent] = await Promise.all([r.settled(0), r.settled(0)]);
  assert.equal(first, concurrent, 'concurrent calls share one read/parse');
  assert.equal(first?.registers.s1?.v, false);
  const cached = await r.settled(0);
  assert.equal(cached, first, 'unchanged file reuses cached parsed state');

  const v2 = {base: {account: {spaceSync: {s1: {v: true, t: 20}}}}, lastExport: {spaceSync: {}, spaces: [{spaceId: 's1', entries: [{entryId: 'e1'}]}]}};
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(v2));
  renameSync(tmp, file);
  const refreshed = await r.settled(0);
  assert.notEqual(refreshed, first, 'atomic replace invalidates cached state');
  assert.equal(refreshed?.registers.s1?.v, true);
  assert.equal(refreshed?.lastExport?.spaces?.length, 1);

  rmSync(file);
  assert.equal(await r.settled(0), null, 'deleted file invalidates cached state');
});
