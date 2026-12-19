import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createOrganizationSync, carryLoadedContent} from './stores/organizationSync.mjs';
const empty = {exportRevision: 1, groups: [], spaces: [], deletedSpaces: [],
  windowStyle: 'standard', popupShortcut: null, shortcuts: {overrides: {}, alwaysForAux: []}};
async function fixture(t, overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'aux-sync-test-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const writes = [];
  const options = {statePath: join(dir, 'state.json'),
    identity: () => ({userId: 'test-user', createdAt: 1, generation: 1, enabled: true}),
    drive: {head: async () => ({revision: 'r1', files: []}), download: async () => { throw Error('unexpected download'); },
      put: async (...args) => writes.push(args), delete: async () => { throw Error('unexpected delete'); }},
    native: {export: async () => structuredClone(empty), apply: async () => { throw Error('unexpected apply'); }},
    ...overrides};
  return {engine: createOrganizationSync(options), writes, options};
}
test('persists through actual filesystem and serializes concurrent triggers', async t => {
  const {engine, writes, options} = await fixture(t);
  await Promise.all([engine.trigger(), engine.trigger()]);
  const saved = JSON.parse(await readFile(options.statePath, 'utf8'));
  assert.equal(saved.version, 2);
  assert.equal(saved.userId, 'test-user');
  assert.equal(engine.status().status, 'pending');
  assert.equal(writes.length, 1); // the second trigger observes the per-path write interval
});
test('account incarnation change during head I/O prevents native and disk effects', async t => {
  let generation = 1, exports = 0;
  const f = await fixture(t, {identity: () => ({userId: 'test-user', createdAt: 1, generation, enabled: true}),
    drive: {head: async () => { generation++; return {files: []}; }},
    native: {export: async () => { exports++; return empty; }}});
  await assert.rejects(f.engine.trigger(), {code: 'ACCOUNT_CHANGED'});
  assert.equal(exports, 0);
  await assert.rejects(readFile(f.options.statePath), {code: 'ENOENT'});
});
test('CAS conflict rereads head and restarts bounded pass', async t => {
  let heads = 0, puts = 0;
  const f = await fixture(t, {drive: {head: async () => { heads++; return {revision: String(heads), files: []}; },
    put: async () => { if (++puts === 1) throw Object.assign(Error('conflict'), {status: 412}); }}});
  await f.engine.trigger();
  assert.equal(heads, 2); assert.equal(puts, 2);
});
test('quota persists pending and suppresses immediate retries with unchanged head', async t => {
  let puts = 0;
  const f = await fixture(t, {drive: {head: async () => ({revision: 'same', files: []}),
    put: async () => { puts++; throw Object.assign(Error('quota'), {status: 507}); }}});
  await f.engine.trigger(); await f.engine.trigger();
  assert.equal(puts, 1);
  assert.equal(f.engine.status().status, 'pending');
});
test('unloaded group preserves last accepted content', () => {
  const before = {spaces: [{spaceId: 'a', groupKey: 'g', entries: [{entryId: 'e'}], bookmarks: [], theme: null}]};
  const current = {groups: [{groupKey: 'g', contentLoaded: false}], spaces: [{spaceId: 'a', groupKey: 'g', name: 'renamed'}]};
  assert.deepEqual(carryLoadedContent(current, before).spaces[0].entries, before.spaces[0].entries);
  assert.equal(carryLoadedContent(current, before).spaces[0].name, 'renamed');
});
test('corrupt account download is protected from overwrite and deletion', async t => {
  let writes=0, deletes=0;
  const f=await fixture(t,{drive:{head:async()=>({revision:'r',files:[{path:'browser/organization/v1/account.json.gz',sha256:'bad'}]}),
    download:async()=>Buffer.from('corrupt'), put:async()=>writes++, delete:async()=>deletes++}});
  await f.engine.trigger();
  assert.equal(writes,0); assert.equal(deletes,0);
  assert.equal(f.engine.status().pending['browser/organization/v1/account.json.gz'].reason,'protected');
});
test('stopping while I/O is outstanding invalidates the pass', async t => {
  let engine;
  const f=await fixture(t,{drive:{head:async()=>{engine.stop();return{files:[]};}}});
  engine=f.engine;
  await assert.rejects(engine.trigger(),{code:'ACCOUNT_CHANGED'});
});
test('opaque fields in an accepted remote file survive rewrite', async t => {
  const {createAccountDoc, encodeOrganizationFile, decodeOrganizationFile} = await import('./stores/organizationSyncMerge.mjs');
  const doc={...createAccountDoc(),futureSetting:{opaque:true}};
  let uploaded;
  const f=await fixture(t,{drive:{head:async()=>({revision:'r',files:[{path:'browser/organization/v1/account.json.gz',sha256:'old'}]}),
    download:async()=>encodeOrganizationFile(doc),put:async(p,bytes)=>{uploaded=decodeOrganizationFile(bytes).doc;}}});
  await f.engine.trigger();
  assert.deepEqual(uploaded.futureSetting,{opaque:true});
});

const spaceId = '00000000-0000-4000-8000-000000000001';
const entryId = '00000000-0000-4000-8000-000000000002';
const organizationPath = `browser/organization/v1/spaces/${spaceId}.json.gz`;
async function populatedFixture(t, options = {}) {
  let time = 100000, quota = false, puts = 0;
  const files = new Map();
  const current = {...structuredClone(empty), groups: [{groupKey: 'default', isolated: false, contentLoaded: true}],
    spaces: [{spaceId, groupKey: 'default', afterSpaceId: null, name: 'Work', icon: '', theme: null,
      mode: 'system', entries: [], bookmarks: []}]};
  const f = await fixture(t, {now: () => time,
    drive: {
      head: async () => ({revision: String(puts), files: [...files].map(([path, bytes]) => ({path, sha256: createHash('sha256').update(bytes).digest('hex')}))}),
      download: async path => files.get(path),
      put: async (path, bytes) => {
        if (quota && path === organizationPath) throw Object.assign(Error('quota'), {status: 507});
        puts++; files.set(path, bytes);
      }, delete: async () => { throw Error('unexpected delete'); },
    },
    native: {export: async () => structuredClone(current),
      apply: async () => { throw Error('unexpected native mutation of unchanged local data'); }},
    ...options,
  });
  return {...f, current, files, advance: ms => { time += ms; }, quota: () => { quota = true; }, puts: () => puts};
}

test('an unuploaded local pin survives repeated quota failures instead of becoming an expired remote deletion', async t => {
  const f = await populatedFixture(t);
  await f.engine.trigger();
  f.advance(20000); f.quota();
  f.current.exportRevision++;
  f.current.spaces[0].entries.push({entryId, kind: 'tab', pinned: true, parentId: null, afterId: null,
    title: 'Unsynced pin', titleMode: 'manual', launchUrl: 'https://example.org/', keepInSpace: true, hasLiveTab: true});
  await f.engine.trigger();
  f.advance(60000);
  await f.engine.trigger();
  const saved = JSON.parse(await readFile(f.options.statePath, 'utf8'));
  assert.equal(saved.base.entries[entryId].alive.v, true);
  assert.equal(saved.pending[organizationPath].reason, 'quota');
  assert.equal(f.current.spaces[0].entries.length, 1);
});

test('an unchanged head does not erase the ten-second per-file write interval', async t => {
  const f = await populatedFixture(t);
  await f.engine.trigger();
  const writes = f.puts();
  f.advance(2000);
  await f.engine.trigger();
  f.advance(2000);
  f.current.exportRevision++;
  f.current.spaces[0].name = 'Renamed locally';
  await f.engine.trigger();
  assert.equal(f.puts(), writes);
  assert.equal(f.engine.status().pending[organizationPath].reason, 'rate');
});


test('durably queued native operations stay pending until replay applies them', async t => {
  const {decodeOrganizationFile, encodeOrganizationFile, register} = await import('./stores/organizationSyncMerge.mjs');
  const f = await populatedFixture(t);
  await f.engine.trigger();
  const syncedAt = f.engine.status().lastSynced;
  f.advance(20000);
  const accountPath = 'browser/organization/v1/account.json.gz';
  const doc = decodeOrganizationFile(f.files.get(accountPath), {nowMs: 120000}).doc;
  doc.windowStyle = register('glass', {t: 120000, d: entryId});
  f.files.set(accountPath, encodeOrganizationFile(doc));
  f.options.native.apply = async ({ops}) => ({exportRevision: f.current.exportRevision,
    results: ops.map((_, index) => ({index, status: 'deferred'}))});
  await f.engine.trigger();
  assert.equal(f.engine.status().status, 'pending');
  assert.deepEqual(f.engine.status().pending['native-inbox'], {reason: 'native-inbox', count: 1});
  assert.deepEqual(f.engine.status().restore, {completed: 0, total: 1});
  assert.equal(f.engine.status().lastSynced, syncedAt);
  f.current.windowStyle = 'glass';
  f.current.exportRevision++;
  f.current.pendingOperations = 1;
  f.options.native.apply = async () => { throw Error('No new model operation is needed'); };
  f.advance(20000);
  await f.engine.trigger();
  assert.equal(f.engine.status().status, 'pending', 'a later pass cannot hide an unloaded source removal');
  assert.deepEqual(f.engine.status().restore, {completed: 0, total: 1});
  assert.equal(f.engine.status().lastSynced, syncedAt);
  f.current.pendingOperations = 0;
  f.advance(20000);
  await f.engine.trigger();
  assert.equal(f.engine.status().status, 'synced');
  assert.deepEqual(f.engine.status().pending, {});
});

test('while the browser works through its inbox a poll waits instead of queueing the operations again, and syncs once it is empty', {timeout: 5000}, async t => {
  const {decodeOrganizationFile, encodeOrganizationFile, register} = await import('./stores/organizationSyncMerge.mjs');
  let settled;
  const f = await populatedFixture(t, {onSettled: () => settled?.()});
  await f.engine.trigger();
  f.advance(20000);
  const accountPath = 'browser/organization/v1/account.json.gz';
  const doc = decodeOrganizationFile(f.files.get(accountPath), {nowMs: 120000}).doc;
  doc.windowStyle = register('glass', {t: 120000, d: entryId});
  f.files.set(accountPath, encodeOrganizationFile(doc));
  let applies = 0;
  f.options.native.apply = async ({ops}) => {
    applies++;
    f.current.pendingOperations = 3;
    return {exportRevision: f.current.exportRevision, results: ops.map((_, index) => ({index, status: 'deferred'}))};
  };
  const shown = () => [f.engine.status().status, f.engine.status().pending['native-inbox']?.count, f.engine.status().restore];
  await f.engine.trigger();
  assert.deepEqual(shown(), ['pending', 3, {completed: 0, total: 3}]);
  f.advance(60000);
  f.current.pendingOperations = 2;
  await f.engine.trigger('poll');
  assert.equal(applies, 1, 'nothing is queued again while the browser applies what it holds');
  assert.deepEqual(shown(), ['pending', 2, {completed: 1, total: 3}], 'the count follows the inbox down');

  // The browser reports each operation it applies as a remote change: the engine looks again 2 s after the last.
  t.mock.timers.enable({apis: ['setTimeout']});
  const reportRemoteChange = () => {
    f.engine.changed({origin: 'remote'});
    t.mock.timers.tick(2000);
  };
  const exported = f.options.native.export;
  const inspected = Promise.withResolvers();
  f.options.native.export = async () => {
    const current = await exported();
    inspected.resolve();
    return current;
  };
  f.current.pendingOperations = 1;
  reportRemoteChange();
  await inspected.promise;
  await new Promise(resolve => setImmediate(resolve));
  f.options.native.export = exported;
  assert.deepEqual(shown(), ['pending', 1, {completed: 2, total: 3}]);
  Object.assign(f.current, {pendingOperations: 0, windowStyle: 'glass', exportRevision: f.current.exportRevision + 1});
  const complete = new Promise(resolve => { settled = resolve; });
  reportRemoteChange();
  await complete;
  settled = undefined;
  assert.deepEqual([f.engine.status().status, f.engine.status().pending, applies], ['synced', {}, 1]);
  let exports = 0;
  f.options.native.export = async () => { exports++; return exported(); };
  f.engine.changed({origin: 'remote'});
  t.mock.timers.tick(2000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(exports, 0, 'a remote change is nothing to look at once the inbox is empty');
});

test('polls on a fresh Mac follow an isolated group’s inbox to zero without requeueing hidden bookmarks', async t => {
  const source = await populatedFixture(t, {scope: 'spaces'});
  const groupKey = '00000000-0000-4000-8000-000000000003';
  const isolated = {groupKey, isolated: true, contentLoaded: true};
  const space = source.current.spaces[0];
  source.current.groups.push(isolated);
  space.groupKey = groupKey;
  space.bookmarkHome = true;
  space.entries.push({entryId, kind: 'tab', pinned: true, parentId: null, afterId: null,
    title: 'A pin', titleMode: 'manual', launchUrl: 'https://example.org/', keepInSpace: true, hasLiveTab: false});
  for (let i = 0; i < 4; i++) {
    space.bookmarks.push({uuid: `00000000-0000-4000-8000-00000000001${i}`, kind: 'url', title: `Link ${i}`,
      root: 'bar', parentId: null, afterId: space.bookmarks.at(-1)?.uuid ?? null, url: `https://example.org/${i}`});
  }
  await source.engine.trigger();

  const fresh = await populatedFixture(t, {scope: 'spaces', drive: source.options.drive});
  const {current, engine} = fresh;
  current.spaces = [];
  const queued = [];
  fresh.options.native.apply = async ({ops}) => {
    const results = ops.map((op, index) => {
      if (op.op === 'ensureGroup') {
        current.groups.push({...isolated, contentLoaded: false});
        return {index, status: 'applied'};
      }
      assert.equal(op.spaceId, spaceId);
      if (op.op === 'upsertSpace') {
        // Native publishes the directory row before the isolated profile has loaded.
        current.spaces.push({spaceId, groupKey, name: op.name, icon: op.icon, afterSpaceId: op.afterSpaceId});
      }
      queued.push(op.uuid ?? op.op);
      return {index, status: 'deferred'};
    });
    current.pendingOperations = queued.length;
    return {exportRevision: ++current.exportRevision, results};
  };
  await engine.trigger('start');
  const expected = ['upsertSpace', 'upsertEntry', 'setBookmarkHome', ...space.bookmarks.map(row => row.uuid)];
  assert.deepEqual(queued, expected);
  assert.deepEqual(engine.status().pending['native-inbox'], {reason: 'native-inbox', count: 7});
  for (const count of [4, 3, 1]) {
    current.pendingOperations = count;
    current.exportRevision++;
    fresh.advance(60000);
    await engine.trigger('poll');
    assert.equal(engine.status().status, 'pending');
    assert.equal(engine.status().pending['native-inbox'].count, count);
    assert.deepEqual(engine.status().restore, {completed: 8 - count, total: 8});
    assert.deepEqual(queued, expected);
  }
  current.pendingOperations = 0;
  current.exportRevision++;
  current.groups[1] = isolated;
  current.spaces[0] = structuredClone(space);
  await engine.trigger('inbox');
  assert.deepEqual(queued, expected);
  assert.deepEqual(engine.status().pending, {});
  assert.equal(engine.status().status, 'synced');
});

test('Spaces and Settings keep separate checkpoints and preserve each other through migration', async t => {
  const {decodeOrganizationFile} = await import('./stores/organizationSyncMerge.mjs');
  const f = await populatedFixture(t);
  await f.engine.trigger();
  const legacy = JSON.parse(await readFile(f.options.statePath, 'utf8'));
  legacy.version = 1; delete legacy.scope;
  await writeFile(f.options.statePath, JSON.stringify(legacy));
  f.advance(20000);
  f.current.windowStyle = 'glass';
  f.current.spaces[0].name = 'Renamed while Settings is paused';
  f.current.exportRevision++;
  const spaces = createOrganizationSync({...f.options, scope: 'spaces'});
  await spaces.trigger();
  const accountPath = 'browser/organization/v1/account.json.gz';
  const before = decodeOrganizationFile(f.files.get(accountPath)).doc;
  assert.equal(before.windowStyle.v, 'standard', 'Spaces cannot upload paused Settings');
  const migrated = JSON.parse(await readFile(f.options.statePath, 'utf8'));
  assert.equal(migrated.scope, 'spaces');
  assert.equal(migrated.settingsBaseline.lastExport.windowStyle, 'standard');
  const puts = [];
  const put = f.options.drive.put;
  const settings = createOrganizationSync({...f.options, scope: 'settings',
    statePath: f.options.statePath + '.settings', legacyStatePath: f.options.statePath,
    drive: {...f.options.drive, put: async (path, ...args) => { puts.push(path); return put(path, ...args); }}});
  await settings.trigger();
  const after = decodeOrganizationFile(f.files.get(accountPath)).doc;
  assert.equal(after.windowStyle.v, 'glass', 'the pre-migration checkpoint retains the local Settings edit');
  assert.deepEqual(after.spaces, before.spaces);
  assert.deepEqual(after.groups, before.groups);
  assert.deepEqual(after.bookmarkHome, before.bookmarkHome);
  assert.deepEqual(puts, [accountPath]);
  const stopped = createOrganizationSync({...f.options, scope: 'settings', identity: () => ({enabled: false})});
  const count = f.puts();
  await stopped.trigger();
  assert.equal(f.puts(), count);
  assert.equal(stopped.status().status, 'off');
});

test('a fresh Settings restore keeps remote choices without applying or uploading Spaces', async t => {
  const f = await populatedFixture(t);
  f.current.windowStyle = 'glass-capsule';
  await f.engine.trigger();
  f.current.windowStyle = 'standard';
  const localSpace = '00000000-0000-4000-8000-000000000099';
  f.current.spaces[0].spaceId = localSpace;
  const downloads = [];
  const download = f.options.drive.download;
  const settings = createOrganizationSync({...f.options, scope: 'settings', statePath: f.options.statePath + '.fresh-settings',
    drive: {...f.options.drive, download: async path => { downloads.push(path); return download(path); }},
    native: {...f.options.native, apply: async ({ops}) => {
      assert.ok(ops.every(op => ['setWindowStyle', 'setPopupShortcut', 'setShortcuts'].includes(op.op)));
      for (const op of ops) if (op.op === 'setWindowStyle') f.current.windowStyle = op.style;
      return {exportRevision: ++f.current.exportRevision, results: ops.map((_, index) => ({index, status: 'applied'}))};
    }}});
  const count = f.puts();
  await settings.trigger();
  assert.equal(f.current.windowStyle, 'glass-capsule');
  assert.equal(settings.status().hasRemoteData, true);
  assert.equal(f.current.spaces[0].spaceId, localSpace);
  assert.equal(f.puts(), count, 'restoring defaults does not overwrite the remote account document');
  assert.deepEqual(downloads, ['browser/organization/v1/account.json.gz']);
});


test('an initial Spaces publication does not make an empty account look restored', async t => {
  const f = await populatedFixture(t);
  const spaces = createOrganizationSync({...f.options, scope: 'spaces'});
  await spaces.trigger();
  const settings = createOrganizationSync({...f.options, scope: 'settings',
    statePath: f.options.statePath + '.settings'});
  await settings.trigger();
  assert.equal(spaces.status().hasRemoteData, false);
  assert.equal(settings.status().hasRemoteData, false);
});

test('concurrent deletes converge for an isolated group while another group remains live', async t => {
  const {decodeOrganizationFile, encodeOrganizationFile, register} = await import('./stores/organizationSyncMerge.mjs');
  const f = await populatedFixture(t);
  const isolated = '00000000-0000-4000-8000-000000000010';
  const first = '00000000-0000-4000-8000-000000000011';
  const second = '00000000-0000-4000-8000-000000000012';
  f.current.groups.push({groupKey: isolated, isolated: true, contentLoaded: true});
  for (const id of [first, second]) f.current.spaces.push({spaceId: id, groupKey: isolated,
    afterSpaceId: id === first ? spaceId : first, name: id, icon: '', theme: null,
    mode: 'system', entries: [], bookmarks: []});
  await f.engine.trigger();
  f.advance(20000);
  const accountPath = 'browser/organization/v1/account.json.gz';
  const account = decodeOrganizationFile(f.files.get(accountPath)).doc;
  account.spaces[second] = {alive: {...register(false, {t: 110000, d: 'other-device'}),
    deletedAtMs: 110000, successorSpaceId: null}};
  f.files.set(accountPath, encodeOrganizationFile(account));
  f.files.delete(`browser/organization/v1/spaces/${second}.json.gz`);
  f.current.spaces = f.current.spaces.filter(space => space.spaceId !== first);
  f.current.spaces.find(space => space.spaceId === second).afterSpaceId = spaceId;
  f.options.drive.delete = async path => { f.files.delete(path); };
  f.current.deletedSpaces = [{spaceId: first, successorSpaceId: second}];
  f.current.exportRevision++;
  f.options.native.apply = async ({ops}) => {
    for (const op of ops) {
      if (op.op === 'upsertSpace') {
        const existing = f.current.spaces.find(space => space.spaceId === op.spaceId);
        if (existing) Object.assign(existing, op);
        else f.current.spaces.push({...op, entries: [], bookmarks: []});
      } else if (op.op === 'removeSpace') {
        assert.ok(f.current.spaces.length > 1, 'the installation still has a live Space');
        f.current.spaces = f.current.spaces.filter(space => space.spaceId !== op.spaceId);
      } else assert.fail('unexpected native operation: ' + JSON.stringify(op));
    }
    return {exportRevision: ++f.current.exportRevision, results: ops.map((_, index) => ({index, status: 'applied'}))};
  };
  await f.engine.trigger();
  assert.equal(f.engine.status().status, 'synced');
  const result = decodeOrganizationFile(f.files.get(accountPath), {nowMs: 120000}).doc;
  assert.equal(result.spaces[first].alive.v, false);
  assert.equal(result.spaces[second].alive.v, false);
  assert.equal(result.spaces[second].alive.t, 110000);
  assert.equal(result.spaces[second].alive.successorSpaceId, null);
  assert.deepEqual(f.current.spaces.map(space => space.spaceId), [spaceId]);
  assert.equal(f.files.has(`browser/organization/v1/spaces/${first}.json.gz`), false);
  assert.equal(f.files.has(`browser/organization/v1/spaces/${second}.json.gz`), false);
});

test('a native rejection names the operation and its code in the log, and says it in words in the status', async t => {
  const f = await populatedFixture(t);
  await f.engine.trigger();
  f.current.spaces[0].spaceId = '00000000-0000-4000-8000-000000000098';
  const logged = [];
  const restore = createOrganizationSync({...f.options, statePath: f.options.statePath + '.rejected', log: (message, fields) => logged.push([message, fields]),
    native: {...f.options.native, apply: async ({ops}) => ({exportRevision: f.current.exportRevision,
      results: ops.map((_, index) => ({index, status: index === 0 ? 'rejected' : 'applied', ...(index === 0 ? {code: 'ISOLATION_CHANGE'} : {})}))})}});
  await assert.rejects(restore.trigger(), /^Error: Native organization apply rejected \w+ \(ISOLATION_CHANGE\)$/);
  assert.equal(restore.status().status, 'error');
  assert.equal(restore.status().error, 'Some Spaces, pins or bookmarks couldn’t be added to this Mac. Aux tries again on its own.');
  const [, fields] = logged.find(([message]) => message === 'Organization sync pass failed');
  assert.equal(fields.code, 'ORGANIZATION_APPLY_REJECTED');
  assert.match(fields.error, /ISOLATION_CHANGE/);
});

test('a model refusal of the object itself sets it aside and names the model error in the log; a storage one retries the pass', async t => {
  const f = await populatedFixture(t);
  await f.engine.trigger();
  f.current.spaces[0].spaceId = '00000000-0000-4000-8000-000000000097';
  const logged = [];
  const refuse = modelError => createOrganizationSync({...f.options, statePath: `${f.options.statePath}.${modelError}`, log: (message, fields) => logged.push([message, fields]),
    native: {...f.options.native, apply: async ({ops}) => ({exportRevision: f.current.exportRevision,
      results: ops.map((_, index) => index === 0 ? {index, status: 'rejected', code: 'MODEL_COMMIT_FAILED', modelError} : {index, status: 'applied'})})}});
  const invalid = refuse('INVALID');
  await invalid.trigger();
  assert.equal(invalid.status().setAside, 1);
  assert.deepEqual(logged.find(([message]) => message === 'Organization sync set aside what the browser refused')[1].code, 'MODEL_COMMIT_FAILED: INVALID');
  await assert.rejects(refuse('STORAGE_FAILED').trigger(), /^Error: Native organization apply rejected \w+ \(MODEL_COMMIT_FAILED: STORAGE_FAILED\)$/);
});

/** A Drive that lists what it holds: each head entry's sha256 is its current bytes', as the hosted head does. */
function countingDrive(files) {
  const downloads = [], sha = bytes => createHash('sha256').update(bytes).digest('hex');
  return {downloads, files, drive: {head: async () => ({revision: 'r', files: Object.entries(files).map(([path, bytes]) => ({path, sha256: sha(bytes)}))}),
    download: async path => { downloads.push(path); return files[path]; }, put: async (path, bytes) => { files[path] = bytes; },
    delete: async path => { delete files[path]; }}};
}
const ACCOUNT_PATH = 'browser/organization/v1/account.json.gz';

test('a pass downloads only a new or changed path; an unchanged sha256 reuses the decoded file', async t => {
  const {createAccountDoc, encodeOrganizationFile} = await import('./stores/organizationSyncMerge.mjs');
  const remote = countingDrive({[ACCOUNT_PATH]: encodeOrganizationFile({...createAccountDoc(), writer: {t: 5000, d: 'mac-b'}})});
  let clock = 1_000_000;
  const f = await fixture(t, {drive: remote.drive, now: () => clock});
  await f.engine.trigger();
  assert.deepEqual(remote.downloads, [ACCOUNT_PATH]);
  remote.downloads.length = 0; clock += 60_000;
  await f.engine.trigger(); await f.engine.trigger();
  assert.deepEqual(remote.downloads, [], 'unchanged content is not downloaded again');
  assert.ok(JSON.parse(await readFile(f.options.statePath, 'utf8')).lastSeenT >= 5000, 'a reused file still counts its writer clock as seen');
  remote.files[ACCOUNT_PATH] = encodeOrganizationFile({...createAccountDoc(), writer: {t: 9_000_000, d: 'mac-b'}});
  await f.engine.trigger();
  assert.deepEqual(remote.downloads, [ACCOUNT_PATH], 'changed content is downloaded once');
  assert.ok(JSON.parse(await readFile(f.options.statePath, 'utf8')).lastSeenT >= 9_000_000);
});

test('a file clamped for a clock far ahead stays put across passes instead of moving with now', async t => {
  const {createAccountDoc, encodeOrganizationFile} = await import('./stores/organizationSyncMerge.mjs');
  let clock = 1_000_000_000;
  const ahead = {v: 'standard', t: clock + 48 * 3600_000, d: 'mac-b'};
  const remote = countingDrive({[ACCOUNT_PATH]: encodeOrganizationFile({...createAccountDoc(), windowStyle: ahead})});
  const f = await fixture(t, {scope: 'settings', drive: remote.drive, now: () => clock});
  const stored = async () => JSON.parse(await readFile(f.options.statePath, 'utf8')).files[ACCOUNT_PATH].doc.windowStyle;
  await f.engine.trigger();
  const first = await stored();
  assert.ok(first.t <= clock + 60_000, 'clamped on arrival');
  for (let pass = 0; pass < 3; pass++) { clock += 60_000; await f.engine.trigger(); }
  assert.deepEqual(await stored(), first);
  assert.equal(remote.downloads.length, 1);
});

test('content that failed to decode stays protected without a download until its bytes or key generation change', async t => {
  const remote = countingDrive({[ACCOUNT_PATH]: Buffer.from('corrupt')});
  let generation = 1;
  const f = await fixture(t, {drive: remote.drive, identity: () => ({userId: 'test-user', createdAt: 1, generation, enabled: true})});
  await f.engine.trigger(); await f.engine.trigger();
  assert.deepEqual(remote.downloads, [ACCOUNT_PATH]);
  assert.equal(f.engine.status().pending[ACCOUNT_PATH].reason, 'protected');
  remote.files[ACCOUNT_PATH] = Buffer.from('corrupt, rewritten');
  await f.engine.trigger();
  assert.equal(remote.downloads.length, 2, 'new content retries');
  generation = 2;
  await f.engine.trigger();
  assert.equal(remote.downloads.length, 3, 'a new key generation retries the same content');
  assert.equal(remote.files[ACCOUNT_PATH].toString(), 'corrupt, rewritten', 'never overwritten');
});

test('a download or decryption error is never remembered', async t => {
  let downloads = 0;
  const f = await fixture(t, {drive: {head: async () => ({revision: 'r', files: [{path: ACCOUNT_PATH, sha256: 'same'}]}),
    download: async () => { downloads++; throw Error('offline'); }, put: async () => { throw Error('unexpected put'); }}});
  await f.engine.trigger(); await f.engine.trigger();
  assert.equal(downloads, 2);
});
test('before the browser connects, a pass waits and retries instead of failing', async t => {
  let ready = false, exports = 0;
  const f = await fixture(t, {native: {export: async () => {
    exports++;
    if (!ready) throw Object.assign(Error('Organization browser profile is not connected'), {code: 'BROWSER_NOT_READY'});
    return structuredClone(empty);
  }, apply: async () => { throw Error('unexpected apply'); }}});
  t.after(() => f.engine.stop());
  await f.engine.start();
  assert.equal(f.engine.status().status, 'syncing', 'not an error while the browser starts');
  assert.equal(f.engine.status().error, null);
  ready = true;
  await new Promise(resolve => setTimeout(resolve, 2300));
  await f.engine.trigger();
  assert.ok(exports >= 2, 'it tried again on its own');
  assert.notEqual(f.engine.status().status, 'error');
});

test('a profile that does not show the sign-in yet is waited for: the browser\'s refusal names the code in its text', async t => {
  const f = await fixture(t, {native: {export: async () => { throw Error('BROWSER_NOT_READY: this profile does not show the account’s sign-in yet.'); },
    apply: async () => { throw Error('unexpected apply'); }}});
  t.after(() => f.engine.stop());
  await f.engine.start();
  assert.deepEqual([f.engine.status().status, f.engine.status().waiting, f.engine.status().error, f.engine.phase()], ['syncing', true, null, 'waiting']);
});

test('SM-04: each scope moves through one phase machine; waiting for the browser is never success', async () => {
  const {SYNC_PHASES, stepSync} = await import('./stores/organizationSync.mjs');
  assert.deepEqual(SYNC_PHASES, ['off', 'idle', 'syncing', 'waiting', 'pending', 'synced', 'error']);
  const rows = [
    ['off', 'start', 'idle', []], ['idle', 'pass', 'syncing', ['cancel-retry']], ['syncing', 'synced', 'synced', []],
    ['syncing', 'pending', 'pending', ['retry-due']], ['syncing', 'not-ready', 'waiting', ['ready-retry']], ['syncing', 'failed', 'error', []],
    ['syncing', 'pass', 'syncing', ['cancel-retry']], ['waiting', 'pass', 'syncing', ['cancel-retry']], ['synced', 'skip', 'synced', []],
    ['pending', 'skip', 'pending', []], ['error', 'pass', 'syncing', ['cancel-retry']], ['synced', 'stop', 'off', ['cancel-timers']],
    ['waiting', 'disabled', 'off', ['cancel-timers']], ['synced', 'start', 'synced', []], ['off', 'pass', 'syncing', ['cancel-retry']],
  ];
  for (const [phase, event, next, effects] of rows) assert.deepEqual(stepSync(phase, event), {phase: next, effects}, `${phase} + ${event}`);
  for (const [phase, event] of [['idle', 'synced'], ['waiting', 'synced'], ['error', 'skip'], ['waiting', 'skip'], ['off', 'failed']])
    assert.deepEqual(stepSync(phase, event), {phase, effects: [], illegal: true}, `${phase} + ${event} is illegal`);
});

test('D-4: a poll with an unchanged head and no local change skips the pass; a change or a new head does not', async t => {
  const f = await populatedFixture(t);
  let exports = 0;
  const exported = f.options.native.export;
  f.options.native.export = async () => { exports++; return exported(); };
  const engine = createOrganizationSync(f.options);
  // The first pass publishes; the next one finds the head its own writes made, and records it.
  await engine.trigger();
  await engine.trigger();
  assert.equal(engine.status().status, 'synced');
  exports = 0;
  const written = (await readFile(f.options.statePath, 'utf8'));
  f.advance(60000);
  await engine.trigger('poll');
  assert.equal(exports, 0, 'no native export while nothing changed');
  assert.equal(engine.status().status, 'synced');
  assert.equal(await readFile(f.options.statePath, 'utf8'), written, 'nor a state file write');
  engine.changed({origin: 'local'});
  await engine.trigger('poll');
  assert.ok(exports > 0, 'a local change runs the pass');
  exports = 0;
  await engine.trigger('poll');
  assert.equal(exports, 0);
  f.advance(11 * 60000);
  await engine.trigger('poll');
  assert.ok(exports > 0, 'the safety pass runs at least every ten minutes');
  engine.stop();
});

test('D-5: a pass that fails after a partial apply keeps a checkpoint, so a later remote change is not reverted', async t => {
  const {decodeOrganizationFile, encodeOrganizationFile, register} = await import('./stores/organizationSyncMerge.mjs');
  const f = await populatedFixture(t);
  await f.engine.trigger();
  const accountPath = 'browser/organization/v1/account.json.gz', remoteEdit = (t1, name, style) => {
    const space = decodeOrganizationFile(f.files.get(organizationPath), {nowMs: t1}).doc;
    space.space.name = register(name, {t: t1, d: 'other-mac'});
    f.files.set(organizationPath, encodeOrganizationFile(space));
    if (style) {
      const account = decodeOrganizationFile(f.files.get(accountPath), {nowMs: t1}).doc;
      account.windowStyle = register(style, {t: t1, d: 'other-mac'});
      f.files.set(accountPath, encodeOrganizationFile(account));
    }
  };
  // Another Mac renames the Space and changes the window style; this Mac applies the rename, then the native
  // side refuses the style.
  f.advance(20000);
  remoteEdit(110000, 'Remote one', 'glass');
  let refuse = true;
  f.options.native.apply = async ({ops}) => ({exportRevision: ++f.current.exportRevision, results: ops.map((op, index) => {
    if (refuse && op.op === 'setWindowStyle') return {index, status: 'rejected', code: 'BUSY'};
    if (op.op === 'upsertSpace') f.current.spaces[0].name = op.name;
    if (op.op === 'setWindowStyle') f.current.windowStyle = op.style;
    return {index, status: 'applied'};
  })});
  await assert.rejects(f.engine.trigger(), /rejected setWindowStyle \(BUSY\)/);
  assert.equal(f.current.spaces[0].name, 'Remote one');
  // The other Mac renames it again, before this Mac's next pass.
  f.advance(20000);
  remoteEdit(130000, 'Remote two');
  refuse = false;
  f.advance(20000);
  await f.engine.trigger();
  assert.equal(f.current.spaces[0].name, 'Remote two', 'the applied rename is not stamped as a local edit');
  assert.equal(f.current.windowStyle, 'glass');
  assert.equal(decodeOrganizationFile(f.files.get(organizationPath), {nowMs: 200000}).doc.space.name.v, 'Remote two');
});

const freshSpaceId = '00000000-0000-4000-8000-00000000000f';
const resetId = '00000000-0000-4000-8000-0000000000aa';
async function startedAgainFixture(t, marked) {
  const {decodeOrganizationFile} = await import('./stores/organizationSyncMerge.mjs');
  const f = await populatedFixture(t);
  f.current.spaces[0].entries.push({entryId, kind: 'tab', pinned: true, parentId: null, afterId: null,
    title: 'A pin', titleMode: 'manual', launchUrl: 'https://example.org/', keepInSpace: true, hasLiveTab: false});
  await f.engine.trigger();
  f.advance(20000);
  // The browser's records are gone: one new empty Space, and (when marked) the group says it started again.
  f.current.exportRevision++;
  f.current.groups = [{groupKey: 'default', isolated: false, contentLoaded: true, ...(marked ? {resetId} : {})}];
  f.current.spaces = [{spaceId: freshSpaceId, groupKey: 'default', afterSpaceId: null, name: 'Main', icon: '', theme: null,
    mode: 'system', entries: [], bookmarks: []}];
  const applied = [];
  f.options.native.apply = async ({ops}) => {
    for (const op of ops) {
      applied.push(op);
      if (op.op === 'upsertSpace' && !f.current.spaces.some(space => space.spaceId === op.spaceId))
        f.current.spaces.push({spaceId: op.spaceId, groupKey: op.groupKey, afterSpaceId: null, name: op.name, icon: op.icon,
          theme: null, mode: 'system', entries: [], bookmarks: []});
      if (op.op === 'upsertEntry') f.current.spaces.find(space => space.spaceId === op.spaceId).entries.push({entryId: op.entryId,
        kind: op.kind, pinned: op.pinned, parentId: op.parentId, afterId: op.afterId, title: op.title, titleMode: op.titleMode,
        launchUrl: op.launchUrl, keepInSpace: op.keepInSpace, hasLiveTab: false});
      if (op.op === 'removeSpace') f.current.spaces = f.current.spaces.filter(space => space.spaceId !== op.spaceId);
    }
    return {exportRevision: ++f.current.exportRevision, results: ops.map((op, index) => ({index, status: 'applied'}))};
  };
  const account = () => decodeOrganizationFile(f.files.get('browser/organization/v1/account.json.gz'), {nowMs: 200000}).doc;
  return {f, applied, account};
}
test('a group that started again is restored from sync, and nothing it held is deleted', async t => {
  const {f, applied, account} = await startedAgainFixture(t, true);
  await f.engine.trigger();
  assert.deepEqual(applied.map(op => op.op), ['upsertSpace', 'upsertEntry', 'removeSpace']);
  assert.equal(applied[0].spaceId, spaceId);
  assert.equal(applied[1].entryId, entryId);
  assert.deepEqual(applied[2], {op: 'removeSpace', spaceId: freshSpaceId, successorSpaceId: spaceId});
  assert.deepEqual(f.current.spaces.map(space => space.spaceId), [spaceId]);
  const saved = JSON.parse(await readFile(f.options.statePath, 'utf8'));
  assert.notEqual(saved.base.account.spaces[spaceId]?.alive?.v, false);
  assert.equal(saved.base.entries[entryId].alive.v, true);
  assert.equal(saved.base.spaces[freshSpaceId], undefined, 'the placeholder never reaches the account');
  assert.notEqual(account().spaces?.[spaceId]?.alive?.v, false);
  assert.ok(f.files.has(organizationPath));
  assert.deepEqual(saved.resets, {default: resetId});
  // Answered once: a later real deletion in that group is a deletion again.
  f.advance(20000);
  f.current.exportRevision++;
  f.current.spaces[0].entries = [];
  await f.engine.trigger();
  assert.equal(JSON.parse(await readFile(f.options.statePath, 'utf8')).base.entries[entryId].alive.v, false);
});
test('the same change without the mark is still what it looks like: a deletion', async t => {
  const {f, applied} = await startedAgainFixture(t, false);
  f.options.drive.delete = async path => { f.files.delete(path); };
  await f.engine.trigger();
  assert.equal(applied.some(op => op.op === 'upsertSpace' && op.spaceId === spaceId), false);
  const saved = JSON.parse(await readFile(f.options.statePath, 'utf8'));
  assert.equal(saved.base.account.spaces[spaceId].alive.v, false);
});
test('resetGroups reads only a loaded group with a mark this engine has not answered', async () => {
  const {resetGroups, forgetResetGroups} = await import('./stores/organizationSync.mjs');
  const current = {groups: [{groupKey: 'a', contentLoaded: true, resetId: 'r1'}, {groupKey: 'b', contentLoaded: false, resetId: 'r2'},
    {groupKey: 'c', contentLoaded: true}, {groupKey: 'd', contentLoaded: true, resetId: 'r4'}]};
  assert.deepEqual([...resetGroups(current, {d: 'r4'})], [['a', 'r1']]);
  const before = {exportRevision: 3, spaces: [{spaceId: '1', groupKey: 'a'}, {spaceId: '2', groupKey: 'c'}]};
  assert.deepEqual(forgetResetGroups(before, new Map([['a', 'r1']])).spaces, [{spaceId: '2', groupKey: 'c'}]);
  assert.equal(forgetResetGroups(before, new Map()), before);
});

async function nestedImport(t, {count = 700, edit = () => {}, refuse = () => undefined, defer = () => false, onSettled = () => {}} = {}) {
  const {mergeOrganization, nKeysBetween, organizationFiles, encodeOrganizationFile} = await import('./stores/organizationSyncMerge.mjs');
  const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const seed = id(1), home = id(2), folders = [id(3), id(4), id(5), id(6)], links = Array.from({length: count}, (_, i) => id(100 + i));
  const files = new Map(), state = mergeOrganization({});
  let clock = 1000;
  const reg = v => ({v, t: clock, d: 'A'});
  state.spaces[home] = {groupKey: 'default', created: {t: 1000, d: 'A'}, name: reg('Personal'), icon: reg('person'), order: reg('a0')};
  state.account.spaces[home] = {alive: reg(true)};
  state.account.bookmarkHome.default = reg(home);
  const bookmark = (kind, parentId, key, title, url) => ({kind, created: {t: 1000, d: 'A'}, alive: reg(true),
    pos: reg({spaceId: home, root: 'bar', parentId, key}), title: reg(title), ...url ? {url: reg(url)} : {}});
  folders.forEach((folder, i) => (state.bookmarks[folder] = bookmark('folder', folders[i - 1] ?? null, 'a0', ['Imported from Aside', 'Bookmarks Bar', 'Imported from Dia', 'Bookmarks Bar'][i])));
  nKeysBetween(null, null, count).forEach((key, i) => (state.bookmarks[links[i]] = bookmark('url', folders.at(-1), key, `Page ${i}`, `https://x.example/${i}`)));
  /** Another Mac writes the account again, with `change` made at a later clock. */
  const publish = (change = () => {}) => {
    clock += 20000; // past this Mac's ten seconds between writes of a file
    change({state, reg, bookmark, links, folders, home});
    const remote = organizationFiles(state, {nowMs: clock, deviceId: 'A', writerT: clock});
    files.set('browser/organization/v1/account.json.gz', encodeOrganizationFile(remote.account));
    for (const [space, doc] of remote.spaces) files.set(`browser/organization/v1/spaces/${space}.json.gz`, encodeOrganizationFile(doc));
  };
  publish(edit);
  const current = {...structuredClone(empty), groups: [{groupKey: 'default', isolated: false, contentLoaded: true}],
    spaces: [{spaceId: seed, groupKey: 'default', afterSpaceId: null, name: 'Personal', icon: '', theme: null, mode: 'system', bookmarkHome: true, entries: [], bookmarks: []}]};
  const calls = [];
  const apply = async ({ops}) => {
    calls.push(ops);
    const results = ops.map((op, index) => {
      const space = current.spaces.find(each => each.spaceId === op.spaceId), no = code => ({index, status: 'rejected', code});
      const refused = refuse(op);
      // Native commits a Space before it saves its theme, and refuses the theme after (RemoteApply::Committed).
      if (op.op === 'upsertSpace' && !space && (!refused || refused === 'INVALID_THEME'))
        current.spaces.push({spaceId: op.spaceId, groupKey: op.groupKey, afterSpaceId: op.afterSpaceId, name: op.name, icon: op.icon, theme: refused ? null : op.theme, mode: op.mode, entries: [], bookmarks: []});
      if (refused) return no(refused);
      if (defer(op)) return {index, status: 'deferred'};
      if (op.op === 'setBookmarkHome' && !space) return no('GROUP_NOT_LOADED');
      if (op.op === 'removeSpace' && current.spaces.length < 2) return no('LAST_SPACE');
      if (op.op === 'setBookmarkHome') current.spaces.forEach(each => (each.bookmarkHome = each.spaceId === op.spaceId));
      if (op.op === 'removeSpace') current.spaces = current.spaces.filter(each => each.spaceId !== op.spaceId);
      if (op.op === 'upsertBookmark') {
        if (op.root !== 'space' && current.spaces.find(each => each.bookmarkHome)?.spaceId !== op.spaceId) {
          if (!ops.slice(index + 1).some(next => next.op === 'setBookmarkHome' && next.spaceId === op.spaceId)) return no('BOOKMARK_HOME_MISMATCH');
          current.spaces.forEach(each => (each.bookmarkHome = each.spaceId === op.spaceId));
        }
        if (op.kind === 'url' && !(op.url && Buffer.byteLength(op.url) <= 32768)) return no('INVALID_BOOKMARK_URL');
        if (op.parentId && !space.bookmarks.some(each => each.uuid === op.parentId)) return no('INVALID_BOOKMARK_PARENT');
        if (op.afterId && !space.bookmarks.some(each => each.uuid === op.afterId)) return no('MISSING_PREDECESSOR');
        space.bookmarks = space.bookmarks.filter(each => each.uuid !== op.uuid);
        space.bookmarks.push({uuid: op.uuid, kind: op.kind, root: op.root, parentId: op.parentId, afterId: op.afterId, title: op.title, ...op.url ? {url: op.url} : {}});
      }
      return {index, status: 'applied'};
    });
    return {exportRevision: ++current.exportRevision, results};
  };
  const logged = [];
  let later = 0;
  const f = await fixture(t, {now: () => clock + 1000 + later, log: (message, fields) => logged.push([message, fields]), onSettled,
    drive: {head: async () => ({revision: String(clock), files: [...files].map(([path, bytes]) => ({path, sha256: createHash('sha256').update(bytes).digest('hex')}))}),
      download: async path => files.get(path), put: async (path, bytes) => void files.set(path, bytes), delete: async path => void files.delete(path)},
    native: {export: async () => structuredClone(current), apply}});
  const restored = () => current.spaces.find(space => space.spaceId === home)?.bookmarks.map(each => each.uuid) ?? [];
  return {...f, calls, current, logged, publish, restored, home, links, folders, wait: ms => { later += ms; }};
}

test('a first sign-in restores an account whose bar holds a large nested import, through native calls of 512', async t => {
  const f = await nestedImport(t);
  await f.engine.trigger();
  assert.deepEqual(f.calls.map(call => call.length), [512, 195], 'one Space, the home, 704 bookmarks and the seed\'s removal: two native calls');
  assert.equal(f.engine.status().status, 'synced');
  assert.deepEqual(f.current.spaces.map(space => [space.spaceId, space.bookmarkHome, space.bookmarks.length]), [[f.home, true, 704]]);
});

test('one bookmark the browser cannot hold is set aside: the rest syncs, the one is counted, logged and not asked for again', async t => {
  // A data: URL over 32,768 characters is dropped by the file's own limits, so the op carries none and native refuses it.
  const f = await nestedImport(t, {edit: ({state, links, reg}) => (state.bookmarks[links[10]].url = reg(`data:text/html,${'x'.repeat(40000)}`))});
  await f.engine.trigger();
  assert.equal(f.engine.status().status, 'synced');
  assert.deepEqual([f.engine.status().setAside, f.engine.status().error], [1, 'Sync couldn’t add 1 item to this Mac.']);
  assert.deepEqual(new Set(f.restored()), new Set([...f.folders, ...f.links.filter((_, i) => i !== 10)]), 'everything else, and its next sibling after the one before it');
  const [, fields] = f.logged.find(([message]) => message === 'Organization sync set aside what the browser refused');
  assert.deepEqual([fields.object, fields.code], [`bookmark:${f.links[10]}`, 'INVALID_BOOKMARK_URL']);
  // The account is not rewritten for it: nothing this Mac sends drops or changes the other Mac's bookmark.
  f.calls.length = 0;
  await f.engine.trigger('ready');
  assert.deepEqual(f.calls.flat().filter(op => op.uuid === f.links[10]), [], 'not asked for again while it is as it was');
  assert.equal(f.engine.status().setAside, 1);
});

test('a folder set aside takes what is inside it, and none of those is counted on its own', async t => {
  const f = await nestedImport(t, {count: 20, refuse: op => (op.uuid === '00000000-0000-4000-8000-000000000005' ? 'INVALID_BOOKMARK' : undefined)});
  await f.engine.trigger();
  assert.deepEqual([f.engine.status().status, f.engine.status().setAside], ['synced', 1]);
  assert.deepEqual(f.restored(), f.folders.slice(0, 2));
  f.calls.length = 0;
  await f.engine.trigger('ready');
  assert.deepEqual(f.calls.flat().filter(op => op.op === 'upsertBookmark'), [], 'neither it nor what is inside it is planned again');
});

test('a later revision of a set-aside object from another Mac is tried again', async t => {
  const f = await nestedImport(t, {count: 20, edit: ({state, links, reg}) => (state.bookmarks[links[3]].url = reg(`data:text/html,${'x'.repeat(40000)}`))});
  await f.engine.trigger();
  assert.equal(f.engine.status().setAside, 1);
  f.publish(({state, links, reg}) => (state.bookmarks[links[3]].url = reg('https://x.example/fixed')));
  await f.engine.trigger('manual');
  assert.deepEqual([f.engine.status().status, f.engine.status().setAside, f.engine.status().error], ['synced', 0, null]);
  assert.ok(f.restored().includes(f.links[3]));
  const saved = JSON.parse(await readFile(f.options.statePath, 'utf8'));
  assert.equal(saved.setAside, undefined, 'nothing is left set aside in the state file');
});

test('a refusal that can pass later still retries the whole pass, and sets nothing aside', async t => {
  let loaded = false;
  const f = await nestedImport(t, {count: 20, refuse: op => (!loaded && op.op === 'upsertBookmark' ? 'BOOKMARKS_NOT_LOADED' : undefined)});
  await f.engine.trigger();
  assert.deepEqual([f.engine.status().status, f.engine.status().setAside], ['pending', undefined]);
  assert.equal(f.engine.status().pending['bookmark-destination'].reason, 'bookmark-destination');
  loaded = true;
  await f.engine.trigger('manual');
  assert.deepEqual([f.engine.status().status, f.engine.status().setAside, f.restored().length], ['synced', 0, 24]);
});

test('a folder refused for a moment does not set its contents aside: they wait with it, and all arrive on the next pass', async t => {
  let flaky = true;
  const folder = '00000000-0000-4000-8000-000000000006';
  const f = await nestedImport(t, {count: 5, refuse: op => (flaky && op.uuid === folder ? 'BOOKMARK_WRITE_FAILED' : undefined)});
  await assert.rejects(f.engine.trigger(), /BOOKMARK_WRITE_FAILED/);
  assert.equal(JSON.parse(await readFile(f.options.statePath, 'utf8').catch(() => '{}')).setAside, undefined, 'its contents, refused for want of it, are not set aside');
  flaky = false;
  await f.engine.trigger('ready');
  assert.deepEqual([f.engine.status().status, f.engine.status().setAside, f.restored().length], ['synced', 0, 9]);
});

test('siblings refused each for its own reason are all set aside in one round', async t => {
  const f = await nestedImport(t, {count: 200, refuse: op => (op.op === 'upsertBookmark' && op.kind === 'url' ? 'INVALID_BOOKMARK_URL' : undefined)});
  await f.engine.trigger();
  assert.deepEqual([f.engine.status().status, f.engine.status().setAside], ['synced', 200]);
  assert.ok(f.calls.length <= 2, `${f.calls.length} native calls`);
});

test('a Space whose theme the browser refuses keeps its content here; only the theme waits, and the home still moves to it', async t => {
  const f = await nestedImport(t, {count: 5, edit: ({state, home, reg}) => (state.spaces[home].theme = reg({accent: 'not-a-colour'})),
    refuse: op => (op.op === 'upsertSpace' && op.theme ? 'INVALID_THEME' : undefined)});
  await f.engine.trigger();
  assert.deepEqual([f.engine.status().status, f.engine.status().setAside, f.restored().length], ['synced', 1, 9]);
  assert.equal(f.current.spaces.find(space => space.spaceId === f.home).bookmarkHome, true);
  assert.equal(f.logged.find(([message]) => message === 'Organization sync set aside what the browser refused')[1].object, `spaceTheme:${f.home}`);
  f.calls.length = 0;
  await f.engine.trigger('ready');
  assert.deepEqual(f.calls.flat(), [], 'the Space is not sent again for its theme');
});

test('a Space the browser refuses outright holds nothing here: neither its content nor the bookmark home is sent', async t => {
  const f = await nestedImport(t, {count: 5, refuse: op => (op.op === 'upsertSpace' ? 'INVALID_SPACE' : undefined)});
  await f.engine.trigger();
  assert.deepEqual([f.engine.status().status, f.engine.status().setAside], ['synced', 1], 'what was sent with it in the same call is not counted');
  assert.deepEqual(f.current.spaces.map(space => [space.bookmarkHome, space.bookmarks.length]), [[true, 0]], 'this Mac keeps its own Space as the home');
  f.calls.length = 0;
  await f.engine.trigger('ready');
  assert.deepEqual(f.calls.flat(), []);
});

test('a later round does not send again what the browser queued for a group it has not loaded', async t => {
  const f = await nestedImport(t, {count: 20, refuse: op => (op.uuid === '00000000-0000-4000-8000-000000000105' ? 'INVALID_BOOKMARK' : undefined),
    defer: op => op.op === 'upsertBookmark' && Number(op.uuid.slice(-3)) >= 110});
  await f.engine.trigger();
  const sent = f.calls.flat().filter(op => op.op === 'upsertBookmark').map(op => op.uuid);
  const queued = f.links.slice(10);
  assert.deepEqual(queued.map(id => sent.filter(each => each === id).length), queued.map(() => 1), 'each queued op is sent once');
  assert.deepEqual(f.links.slice(6, 10).map(id => sent.filter(each => each === id).length), [2, 2, 2, 2], 'the siblings refused for want of the one before are sent again');
  assert.deepEqual(f.engine.status().pending['native-inbox'], {reason: 'native-inbox', count: 10});
});

test('a set-aside is tried again when the person syncs, when Aux starts again, and six hours on; not on an ordinary pass', async t => {
  const f = await nestedImport(t, {count: 5, edit: ({state, links, reg}) => (state.bookmarks[links[2]].url = reg(`data:text/html,${'x'.repeat(40000)}`))});
  await f.engine.trigger();
  const tried = async reason => { f.calls.length = 0; await f.engine.trigger(reason); return f.calls.flat().some(op => op.uuid === f.links[2]); };
  assert.equal(await tried('ready'), false);
  assert.equal(await tried('manual'), true, 'Sync now');
  assert.equal(await tried('ready'), false);
  f.engine.stop();
  assert.equal(await tried('start'), true, 'a new run of the engine');
  f.wait(6 * 60 * 60 * 1000);
  assert.equal(await tried('ready'), true, 'six hours on');
  assert.equal(f.engine.status().setAside, 1);
});

test('what a round sets aside is kept when the browser changes before the next round', async t => {
  const f = await nestedImport(t, {count: 5, edit: ({state, links, reg}) => (state.bookmarks[links[2]].url = reg(`data:text/html,${'x'.repeat(40000)}`))});
  const exportState = f.options.native.export;
  let calls = 0;
  f.options.native.export = async () => { const shown = await exportState(); if (++calls === 2) shown.exportRevision += 100; return shown; };
  const engine = createOrganizationSync(f.options);
  await engine.trigger();
  assert.equal(Object.keys(JSON.parse(await readFile(f.options.statePath, 'utf8')).setAside).length, 1);
  assert.equal(engine.status().setAside, 1);
});

test('a sync record this Mac cannot read and a Space that changed its sign-ins each say what the person can do', async t => {
  const f = await populatedFixture(t);
  await writeFile(f.options.statePath, JSON.stringify({version: 9}));
  await assert.rejects(f.engine.trigger(), {code: 'STATE_FILE_INVALID'});
  assert.match(f.engine.status().error, /^Spaces, pins and bookmarks don’t sync on this Mac: .*Send feedback so it can be fixed\.$/);
  const g = await populatedFixture(t);
  await g.engine.trigger();
  g.current.exportRevision++;
  g.current.groups.push({groupKey: '00000000-0000-4000-8000-000000000077', isolated: true, contentLoaded: true});
  g.current.spaces[0].groupKey = '00000000-0000-4000-8000-000000000077';
  await assert.rejects(g.engine.trigger(), {code: 'SPACE_GROUP_CHANGED'});
  assert.match(g.engine.status().error, /^A Space here changed whether it shares sign-ins.*\.$/);
});

for (const code of ['INVALID_BOOKMARK_URL', 'MODEL_COMMIT_FAILED', 'INVALID_ENTRY', 'BOOKMARK_HOME_MISMATCH']) {
  test(`siblings each refused ${code}, after one refused before them, are set aside together in one round`, async t => {
    // A sibling's link to the one before it explains only MISSING_PREDECESSOR; any other code is its own.
    const f = await nestedImport(t, {count: 200, refuse: op => (op.op === 'upsertBookmark' && op.kind === 'url' ? code : undefined)});
    await f.engine.trigger();
    assert.deepEqual([f.engine.status().status, f.engine.status().setAside, f.calls.length], ['synced', 200, 1]);
    f.calls.length = 0;
    await f.engine.trigger('ready');
    assert.deepEqual(f.calls.flat().filter(op => op.op === 'upsertBookmark'), []);
  });
}

test('a bookmark home the browser refuses holds the bar with it: its bookmarks wait, none is counted on its own', async t => {
  const f = await nestedImport(t, {count: 20, refuse: op => (op.op === 'setBookmarkHome' ? 'BOOKMARKS_MANAGED' : undefined)});
  await f.engine.trigger();
  assert.deepEqual([f.engine.status().status, f.engine.status().setAside], ['synced', 1]);
  assert.deepEqual(f.restored(), [], 'nothing went into a bar that is not this Space\'s');
  f.calls.length = 0;
  await f.engine.trigger('ready');
  assert.deepEqual(f.calls.flat().filter(op => op.op === 'upsertBookmark' || op.op === 'setBookmarkHome'), [], 'they wait with the home');
});

test('a pass with work left past its last round says it is still syncing, does not settle, and the next pass goes on', async t => {
  let settled = 0;
  const f = await nestedImport(t, {count: 10, onSettled: () => settled++,
    refuse: op => (op.op === 'upsertBookmark' && op.kind === 'url' && op.afterId === null ? 'INVALID_BOOKMARK_URL' : undefined)});
  await f.engine.trigger();
  assert.deepEqual([f.engine.status().status, f.engine.status().setAside, settled], ['syncing', 4, 0]);
  await f.engine.trigger('continue');
  await f.engine.trigger('continue');
  assert.deepEqual([f.engine.status().status, f.engine.status().setAside, settled], ['synced', 10, 1]);
});

test('only a sign-in the browser has not shown for two minutes asks the person to sign in; a slow start never does', async t => {
  let time = 0, signedIn = false;
  const f = await fixture(t, {now: () => time, native: {export: async () => {
    throw signedIn ? Error('BROWSER_NOT_READY: this profile does not show the account’s sign-in yet.')
      : Object.assign(Error('Organization browser profile is not connected'), {code: 'BROWSER_NOT_READY'}); },
  apply: async () => { throw Error('unexpected apply'); }}});
  const wait = async ms => { time += ms; await f.engine.trigger('ready'); return f.engine.status().error; };
  assert.deepEqual([await wait(0), await wait(30000), await wait(30000), await wait(30000), await wait(30000)], [null, null, null, null, null], 'the browser connecting, however long');
  signedIn = true;
  assert.deepEqual([await wait(0), await wait(60000), await wait(59000)], [null, null, null], 'a sign-in being applied, after a long start');
  assert.equal(await wait(1000), 'This browser isn’t signed in to your Aux account. Sign in again to sync Spaces, pins and bookmarks.');
  assert.equal(f.engine.status().status, 'syncing');
});

test('a bookmark without a loaded destination replans, stays pending across restart and lands once in the original home', async t => {
  const a = await populatedFixture(t, {scope: 'spaces'});
  a.current.spaces[0].bookmarkHome = true;
  const bookmark = {uuid: entryId, kind: 'url', title: 'Link', root: 'bar', parentId: null, afterId: null, url: 'https://example.org/fixture'};
  a.current.spaces[0].bookmarks.push(bookmark);
  await a.engine.trigger();
  const b = await populatedFixture(t, {scope: 'spaces', drive: a.options.drive});
  b.current.spaces[0].bookmarkHome = true;
  let attempts = 0, ready = false;
  b.options.native.apply = async ({ops}) => {
    const results = ops.map((op,index) => {
      if (op.op !== 'upsertBookmark') return {index,status:'unchanged'};
      assert.equal(op.spaceId,spaceId);
      assert.equal(op.uuid,entryId);
      attempts++;
      if (!ready) return {index,status:'rejected',code:'GROUP_NOT_LOADED'};
      b.current.spaces[0].bookmarks.push(bookmark);
      b.current.exportRevision++;
      return {index,status:'applied'};
    });
    return {exportRevision:b.current.exportRevision,results};
  };
  await b.engine.trigger('start');
  assert.equal(attempts,2);
  assert.equal(b.engine.status().status,'pending');
  assert.match(b.engine.status().error,/Some bookmarks/);
  assert.equal(b.engine.status().lastSynced,null);
  // An unrelated Space must not have to wait for the original home.
  const independent = '00000000-0000-4000-8000-000000000003';
  b.current.spaces.push({...structuredClone(b.current.spaces[0]), spaceId: independent, bookmarkHome: false,
    afterSpaceId: spaceId, name: 'Elsewhere', bookmarks: []});
  b.current.exportRevision++;
  b.advance(60_000);
  const before = new Map(a.files);
  const relaunched = createOrganizationSync(b.options);
  await relaunched.trigger('manual');
  assert.equal(relaunched.status().pending['bookmark-destination'].reason,'bookmark-destination');
  const path = `browser/organization/v1/spaces/${independent}.json.gz`;
  assert.ok(a.files.has(path));
  for (const [key, bytes] of before) assert.deepEqual(a.files.get(key), bytes);
  b.current.spaces[1].name = 'Updated elsewhere';
  b.current.exportRevision++;
  b.advance(60_000);
  const previous = a.files.get(path);
  await relaunched.trigger('poll');
  assert.notDeepEqual(a.files.get(path), previous);
  assert.equal(relaunched.status().status, 'pending');
  ready = true;
  await relaunched.trigger('inbox');
  b.advance(60_000);
  await relaunched.trigger('poll');
  assert.equal(relaunched.status().pending['bookmark-destination'],undefined);
  assert.equal(relaunched.status().status,'synced');
  assert.deepEqual(b.current.spaces[0].bookmarks,[bookmark]);
});
