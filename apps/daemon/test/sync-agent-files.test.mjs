// The agent file pass between two Macs of one account on a stub of the service's Drive, through the real encrypted Drive
// client: publish, pull, three-way merges, conflicts and their resolution, deletions, API keys through the credential store,
// paused categories and organization sync's browser/ files left alone, and a 412 restarting the pass.
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {fileURLToPath} from 'node:url';

const {createDrive} = await import(new URL('../src/sync/drive.ts', import.meta.url).href);
const {OPAQUE_PATH, openDrivePath, openDriveHash} = await import(new URL('../src/sync/sync-crypto.ts', import.meta.url).href);
const {createAgentFiles, mergeText} = await import(new URL('../src/sync/agent-files.ts', import.meta.url).href);
const {ACCOUNT_SEED_FILES} = await import(new URL('../src/agent/seeds.ts', import.meta.url).href);
const root = mkdtempSync(path.join(os.tmpdir(), 'aux-agent-files-'));
after(() => rmSync(root, {recursive: true, force: true}));

const KEY = Buffer.alloc(32, 9), CONTEXT = {userId: 'u1', generation: 1};
function service() {
  const rows = new Map();
  let revision = 0, refuseNext = 0;
  const request = async (_accountId, method, target, {headers = {}, body} = {}) => {
    const url = new URL(target, 'https://api.invalid'), file = url.searchParams.get('path'), held = rows.get(file);
    if (url.pathname === '/drive/head') {
      if (!revision) return new Response('{}', {status: 404});
      if (headers['If-None-Match'] === `"${revision}"`) return new Response(null, {status: 304});
      return Response.json({formatVersion: 3, files: [...rows.values()].map(({entry}) => entry)}, {headers: {etag: `"${revision}"`}});
    }
    if (method === 'GET') return new Response(held.object);
    if (refuseNext && method !== 'GET') return (refuseNext--, new Response('{}', {status: 412}));
    if (method === 'PUT') {
      if (!OPAQUE_PATH.test(file)) return new Response('{}', {status: 403});
      if ((headers['X-Aux-If-None-Match'] === '*' && held) || (headers['X-Aux-If-Match'] && `"${held?.entry.sha256}"` !== headers['X-Aux-If-Match'])) return new Response('{}', {status: 412});
      const {entry, object} = JSON.parse(body);
      rows.set(file, {entry, object: Buffer.from(object, 'base64')});
      return (revision++, Response.json({sha256: entry.sha256}));
    }
    if (`"${held?.entry.sha256}"` !== headers['X-Aux-If-Match']) return new Response('{}', {status: 412});
    rows.delete(file);
    return (revision++, Response.json({deleted: true}));
  };
  const realOf = name => openDrivePath(KEY, CONTEXT, name);
  const nameOf = real => [...rows.keys()].sort((x, y) => (realOf(x) ? 0 : 1) - (realOf(y) ? 0 : 1)).find(name => (realOf(name) ?? name) === real);
  const view = row => ({
    get entry() { return realOf(row.entry.path) ? {...row.entry, path: realOf(row.entry.path), sha256: openDriveHash(KEY, row.entry.sha256)} : row.entry; },
    get object() { return row.object; }, set object(bytes) { row.object = bytes; },
  });
  const reals = () => [...new Set([...rows.keys()].map(name => realOf(name) ?? name))];
  const files = {
    get: real => nameOf(real) && view(rows.get(nameOf(real))), has: real => !!nameOf(real), keys: () => reals().values(),
    get size() { return reals().length; }, set: (real, row) => void (rows.set(real, row), revision++),
  };
  return {files, rows, request, refuse: count => (refuseNext = count)};
}

/** drive.db's bookkeeping, in memory. */
function memoryState() {
  let meta = {etag: null, liveSet: []};
  const bases = new Map(), conflicts = new Map(), snapshots = new Map();
  return {
    meta: () => structuredClone(meta), saveMeta: next => (meta = structuredClone(next)),
    mergeBase: file => bases.get(file), setMergeBase: (file, sha256, bytes) => bases.set(file, {sha256, bytes: Buffer.from(bytes)}), deleteMergeBase: file => bases.delete(file),
    addConflict: (file, remoteSha256, localBytes) => conflicts.set(file, {remoteSha256, localBytes: Buffer.from(localBytes), createdAt: Date.now()}),
    conflicts: () => [...conflicts].map(([file, held]) => ({path: file, remoteSha256: held.remoteSha256, createdAt: held.createdAt})),
    conflict: file => conflicts.get(file), removeConflict: file => conflicts.delete(file), bases,
    snapshot: kind => snapshots.get(kind), saveSnapshot: (kind, rows) => snapshots.set(kind, JSON.stringify(rows)),
  };
}

test('an API key deleted on one Mac does not return from a stale Mac changing another provider', async () => {
  const stub = service(), a = mac('keys-delete-a', stub), b = mac('keys-delete-b', stub);
  a.keys.value = {openai: {type: 'api_key', key: 'sk-stale'}};
  await a.files.pass(0);
  await b.files.pass(0);
  delete a.keys.value.openai;
  b.keys.value.anthropic = {type: 'api_key', key: 'sk-new'};
  await a.files.pass(0);
  await b.files.pass(0);
  await a.files.pass(0);
  const expected = {anthropic: {type: 'api_key', key: 'sk-new'}};
  assert.deepEqual(a.keys.value, expected);
  assert.deepEqual(b.keys.value, expected);
  assert.deepEqual(JSON.parse(Buffer.from(await a.drive.download(0, 'credentials.json')).toString('utf8')), expected);
  assert.ok(!a.state.snapshot('api-key-fingerprints-v1').includes('sk-new'));
});

test('a malformed remote credential is not interpreted as a provider deletion', async () => {
  const stub = service(), a = mac('keys-invalid', stub), file = 'credentials.json';
  const keys = {openai: {type: 'api_key', key: 'fixture-openai'}, anthropic: {type: 'api_key', key: 'fixture-anthropic'}};
  a.keys.value = structuredClone(keys);
  await a.files.pass(0);
  const before = a.state.meta(), stored = stub.files.get(file).entry.sha256;
  const malformed = {...keys, openai: {type: 'api_key', key: null}};
  assert.ok(await a.drive.upload(0, file, Buffer.from(JSON.stringify(malformed)), stored));

  await assert.rejects(a.files.pass(0), /Synced API keys could not be read/);
  assert.deepEqual(a.keys.value, keys);
  assert.deepEqual(a.state.meta(), before);
});

function mac(name, stub, flags = {}, memorySpaces) {
  const folder = path.join(root, name), projects = [], state = memoryState(), keys = {value: {}}, account = {signedIn: true};
  mkdirSync(folder, {recursive: true});
  const drive = createDrive({request: (...args) => stub.request(...args), identity: () => (account.signedIn ? {userId: 'u1', generation: 1} : undefined), key: async () => Buffer.from(KEY)});
  const files = createAgentFiles({
    drive, state: () => state, taskRoot: () => folder, enabled: () => account.signedIn, flags: () => flags,
    projectWorkspaces: () => projects,
    ...memorySpaces ? {memorySpaces} : {},
    credentials: {apiKeys: () => keys.value, replace: (_accountId, next) => (keys.value = next)},
  });
  const put = (file, text) => (mkdirSync(path.dirname(path.join(folder, file)), {recursive: true}), writeFileSync(path.join(folder, file), text));
  const read = file => (existsSync(path.join(folder, file)) ? readFileSync(path.join(folder, file), 'utf8') : undefined);
  return {files, state, keys, put, read, folder, flags, drive, account, projects};
}

test('Project instructions follow the Project to differently named roots, and missing or conflicting ownership cannot delete them', async () => {
  const stub = service(), a = mac('external-a', stub), b = mac('external-b', stub);
  const repoA = path.join(root, 'repo-a'), repoB = path.join(root, 'repo-b'), repoC = path.join(root, 'repo-c');
  for (const repo of [repoA, repoB, repoC]) mkdirSync(repo);
  a.projects.push({id: 'site', created_at: 100, workspace_path: repoA});
  b.projects.push({id: 'other', created_at: 100, workspace_path: repoB});
  writeFileSync(path.join(repoA, 'AGENTS.md'), 'instructions');
  writeFileSync(path.join(repoA, 'MEMORY.md'), 'memory');
  writeFileSync(path.join(repoA, 'notes.md'), 'private');
  await a.files.pass(0);
  assert.equal(stub.files.size, 2);
  assert.ok([...stub.files.keys()].every(key => /^browser\/agent-files\/v1\/projects\//.test(key)));

  await b.files.pass(0);
  assert.equal(existsSync(path.join(repoB, 'AGENTS.md')), false);
  assert.equal(stub.files.size, 2);
  b.projects[0].id = 'site';
  b.projects[0].created_at++;
  await b.files.pass(0);
  assert.equal(existsSync(path.join(repoB, 'AGENTS.md')), false, 'a separately created Project has different ownership');
  b.projects[0].created_at--;
  await b.files.pass(0);
  assert.equal(readFileSync(path.join(repoB, 'AGENTS.md'), 'utf8'), 'instructions');
  assert.equal(readFileSync(path.join(repoB, 'MEMORY.md'), 'utf8'), 'memory');
  assert.equal(existsSync(path.join(repoB, 'notes.md')), false);

  b.projects[0].workspace_path = repoC;
  const local = path.join(repoB, 'AGENTS.md'), linked = path.join(repoC, 'AGENTS.md');
  symlinkSync(local, linked);
  await b.files.pass(0);
  assert.equal(stub.files.size, 2);
  assert.equal(readFileSync(local, 'utf8'), 'instructions');
  assert.equal(readFileSync(path.join(repoC, 'MEMORY.md'), 'utf8'), 'memory');
  b.projects.push({id: 'same-path', created_at: 100, workspace_path: repoC});
  rmSync(path.join(repoC, 'MEMORY.md'));
  await b.files.pass(0);
  assert.equal(stub.files.size, 2);
  b.projects.pop();
  rmSync(linked);
  await b.files.pass(0);
  assert.equal(readFileSync(linked, 'utf8'), 'instructions');
  rmSync(linked);
  await b.files.pass(0);
  await a.files.pass(0);
  assert.equal(existsSync(path.join(repoA, 'AGENTS.md')), false);
});

test('a managed Project can seed an exact legacy backup once without changing the older peer’s copy', async () => {
  const stub = service(), a = mac('legacy-project', stub);
  const legacy = 'projects/site/AGENTS.md';
  const workspace_path = path.join(a.folder, 'projects/site');
  mkdirSync(workspace_path, {recursive: true});
  a.projects.push({id: 'site', created_at: 100, workspace_path});
  assert.ok(await a.drive.upload(0, legacy, Buffer.from('Old rules')));
  await a.files.pass(0);
  assert.equal(a.read(legacy), 'Old rules');
  assert.equal(stub.files.size, 2);
  rmSync(path.join(workspace_path, 'AGENTS.md'));
  await a.files.pass(0);
  await a.files.pass(0);
  assert.equal(a.read(legacy), undefined, 'the stale legacy copy never recreates a deliberate deletion');
  assert.ok(stub.files.has(legacy));
});

test('the same Space follows its full ID between a home root and a renamed folder, with private and unbound data excluded', async () => {
  const work = 'aaaa1111-0000-4000-8000-000000000001', personal = 'aaaa1111-0000-4000-8000-000000000002';
  const stub = service(), a = mac('memory-spaces-a', stub, {}, () => ({home: work, folders: {[personal]: 'spaces/personal-aaaa1111'}}));
  const other = {home: null, folders: {}};
  const b = mac('memory-spaces-b', stub, {}, () => other);
  a.put('memory/USER.md', 'Work');
  a.put('memory/spaces/personal-aaaa1111/USER.md', 'Personal');
  a.put('memory/episodic/context-awareness-2026-11-13.md', 'This Mac only');
  a.put('memory/spaces/personal-aaaa1111/episodic/context-awareness-2026-11-13.md', 'This Mac only');
  a.put('memory/spaces/unowned/USER.md', 'Unbound');
  b.put('memory/episodic/context-awareness-2026-11-13.md', 'This Mac only too');
  await a.files.pass(0);
  assert.deepEqual([...stub.files.keys()].sort(), [work, personal].map(id => `browser/agent-files/v1/memory/${id}/USER.md`));
  await b.files.pass(0);
  assert.equal(b.read('memory/USER.md'), undefined);
  assert.equal(stub.files.size, 2);
  other.home = personal;
  other.folders[work] = 'spaces/engineering-aaaa1111';
  await b.files.pass(0);
  assert.equal(b.read('memory/USER.md'), 'Personal');
  assert.equal(b.read('memory/spaces/engineering-aaaa1111/USER.md'), 'Work');
  assert.equal(b.read('memory/episodic/context-awareness-2026-11-13.md'), 'This Mac only too');
  b.put('memory/spaces/engineering-aaaa1111/USER.md', 'Updated Work');
  await b.files.pass(0);
  await a.files.pass(0);
  assert.equal(a.read('memory/USER.md'), 'Updated Work');
  assert.equal(a.read('memory/spaces/personal-aaaa1111/USER.md'), 'Personal');
});

test('files published on one Mac arrive on the other; both changing different lines merge; deletions follow', async () => {
  const stub = service(), a = mac('a1', stub), b = mac('b1', stub);
  a.put('AGENTS.md', 'one\ntwo\nthree\n');
  a.put('memory/garden.md', '# Garden\n');
  a.put('memory/episodic/context-awareness-2026-11-13.md', 'this Mac only');
  a.put('memory/.hidden/x.md', 'hidden');
  await a.files.pass(0);
  assert.deepEqual([...stub.files.keys()].sort(), ['AGENTS.md', 'memory/garden.md']);
  await b.files.pass(0);
  assert.deepEqual([b.read('AGENTS.md'), b.read('memory/garden.md')], ['one\ntwo\nthree\n', '# Garden\n']);

  a.put('AGENTS.md', 'ONE\ntwo\nthree\n');
  b.put('AGENTS.md', 'one\ntwo\nTHREE\n');
  await a.files.pass(0);
  await b.files.pass(0);
  assert.equal(b.read('AGENTS.md'), 'ONE\ntwo\nTHREE\n', 'merged by lines');
  await a.files.pass(0);
  assert.equal(a.read('AGENTS.md'), 'ONE\ntwo\nTHREE\n');

  rmSync(path.join(a.folder, 'memory/garden.md'));
  await a.files.pass(0);
  await b.files.pass(0);
  assert.equal(b.read('memory/garden.md'), undefined);
});

test('both changing the same line is a conflict: the Drive\'s copy is written, this Mac\'s set aside, then resolved', async () => {
  const stub = service(), a = mac('a2', stub), b = mac('b2', stub);
  a.put('SOUL.md', 'calm\n');
  await a.files.pass(0);
  await b.files.pass(0);
  a.put('SOUL.md', 'cheerful\n');
  b.put('SOUL.md', 'serious\n');
  await a.files.pass(0);
  await b.files.pass(0);
  assert.equal(b.read('SOUL.md'), 'cheerful\n');
  assert.equal(b.files.conflicts(0), 1);
  b.files.resolveConflict(0, 'SOUL.md', 'local');
  assert.deepEqual([b.read('SOUL.md'), b.files.conflicts(0)], ['serious\n', 0]);
  await b.files.pass(0);
  await a.files.pass(0);
  assert.equal(a.read('SOUL.md'), 'serious\n');
});

test('API keys travel through the credential store, never as a file; the switch off leaves them; Remove deletes the Drive copy', async () => {
  const stub = service(), a = mac('a3', stub), b = mac('b3', stub);
  a.keys.value = {openai: {type: 'api_key', key: 'sk-1'}, claude: {type: 'oauth', access: 'x'}};
  await a.files.pass(0);
  assert.ok(stub.files.has('credentials.json'));
  await b.files.pass(0);
  assert.deepEqual(b.keys.value, {openai: {type: 'api_key', key: 'sk-1'}}, 'API keys only');
  assert.equal(b.read('credentials.json'), undefined, 'never written as a file');
  assert.equal(b.state.bases.has('credentials.json'), false, 'no merge base keeps a key');

  b.flags.syncApiKeys = false;
  b.keys.value = {};
  await b.files.pass(0);
  assert.ok(stub.files.has('credentials.json'), 'switched off: the Drive copy stays');
  assert.deepEqual(await b.files.removeSyncedApiKeys(0), {removed: true});
  assert.equal(stub.files.has('credentials.json'), false);
});

test('a paused category and organization sync\'s browser/ files are left alone; a 412 restarts the pass', async () => {
  const stub = service(), a = mac('a4', stub), b = mac('b4', stub, {syncMemory: false});
  a.put('AGENTS.md', 'rules\n');
  await a.files.pass(0);
  stub.files.set('browser/organization/v1/account.json.gz', {entry: {...stub.files.get('AGENTS.md').entry, path: 'browser/organization/v1/account.json.gz'}, object: stub.files.get('AGENTS.md').object});
  await b.files.pass(0);
  assert.equal(b.read('AGENTS.md'), undefined, 'Memory and skills is paused here');
  await a.files.pass(0);
  assert.ok(stub.files.has('browser/organization/v1/account.json.gz'), 'never deleted by agent sync');
  assert.equal(a.read('browser/organization/v1/account.json.gz'), undefined, 'never pulled into the agent folder');

  a.put('AGENTS.md', 'rules, again\n');
  stub.refuse(1);
  await a.files.pass(0);
  const c = mac('c4', stub);
  await c.files.pass(0);
  assert.equal(c.read('AGENTS.md'), 'rules, again\n', 'the retried pass published it');
});

test('three-way text merges', () => {
  assert.equal(mergeText('memory/episodic/2026-11-13.md', 'a\n', 'a\nlocal\n', 'a\nremote\n'), 'a\nremote\nlocal\n', 'a dated page appends both');
  assert.equal(mergeText('notes.md', 'x\ny\n', 'X\ny\n', 'x\nY\n'), 'X\nY\n');
  assert.equal(mergeText('notes.md', 'x\n', 'a\n', 'b\n'), undefined);
  assert.equal(mergeText('notes.md', 'x\n', 'a\n', 'a\n'), 'a\n', 'the identical replacement');
  assert.equal(mergeText('data.json', '{}', '{"a":1}', '{"b":1}'), undefined, 'only Markdown merges');
});

test('the pull reports a corrupt or unavailable remote object as a failure (sync-progress 3)', async () => {
  const stub = service(), a = mac('a9', stub), b = mac('b9', stub);
  a.put('AGENTS.md', 'one\n');
  await a.files.pass(0);
  const held = stub.files.get('AGENTS.md'), object = held.object;
  held.object = Buffer.from('corrupt');
  await assert.rejects(b.files.pass(0), /integrity check failed|Unsupported|Invalid/);
  const request = stub.request;
  stub.request = async (accountId, method, target, init) => {
    if (method === 'GET' && !target.startsWith('/drive/head')) throw Error('offline');
    return request(accountId, method, target, init);
  };
  held.object = object;
  await assert.rejects(b.files.pass(0), /offline/);
});

test('the head the pass reads keeps organization sync\'s browser/ files cached, never applied here (agent-sync 1)', async () => {
  const stub = service(), a = mac('a10', stub), b = mac('b10', stub);
  a.put('AGENTS.md', 'one\n');
  await a.files.pass(0);
  assert.ok(await a.drive.upload(0, 'browser/organization/v1/account.json.gz', Buffer.from('spaces')));
  await b.files.pass(0);
  assert.equal(b.read('browser/organization/v1/account.json.gz'), undefined, 'not pulled into the agent folder');
  assert.equal(Buffer.from(await b.drive.download(0, 'browser/organization/v1/account.json.gz')).toString(), 'spaces', 'the head\'s cache kept it');
});

test('cookie backup and history upload stay off: nothing in the daemon sends either (agent-sync 2)', () => {
  const root = fileURLToPath(new URL('../src/', import.meta.url)), found = [];
  const walk = folder => {
    for (const entry of readdirSync(folder, {withFileTypes: true})) {
      const at = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(at);
      else if (/\.ts$/.test(entry.name) && /syncCookies|syncHistorySource|startCookieSync|startHistorySync|getCookieSyncContext|restoreCookieSnapshot|['"`]\/sync\/(?:cookies|history)/.test(readFileSync(at, 'utf8'))) found.push(path.relative(root, at));
    }
  };
  walk(root);
  assert.deepEqual(found, []);
});

test('a paused category keeps its baselines; resuming it reads the whole head; a pause during the read applies nothing (agent-sync 3)', async () => {
  const stub = service(), a = mac('a11', stub), b = mac('b11', stub);
  a.put('memory/garden.md', '# Garden\n');
  await a.files.pass(0);
  await b.files.pass(0);
  b.flags.syncMemory = false;
  a.put('memory/garden.md', '# Garden\nroses\n');
  await a.files.pass(0);
  await b.files.pass(0);
  assert.equal(b.read('memory/garden.md'), '# Garden\n', 'paused: not pulled');
  assert.equal(b.state.meta().liveSet.find(row => row.path === 'memory/garden.md').sha256.length, 64, 'the paused baseline is kept');
  b.flags.syncMemory = true;
  await b.files.pass(0);
  assert.equal(b.read('memory/garden.md'), '# Garden\nroses\n', 'resumed: the whole head is read');
  // Paused while the head is read: nothing of the old scope is applied, and resuming reads the whole head again.
  a.put('memory/garden.md', '# Garden\nroses\ntulips\n');
  await a.files.pass(0);
  const request = stub.request;
  stub.request = async (accountId, method, target, init) => {
    if (target.startsWith('/drive/head')) b.flags.syncMemory = false;
    return request(accountId, method, target, init);
  };
  await b.files.pass(0);
  stub.request = request;
  assert.equal(b.read('memory/garden.md'), '# Garden\nroses\n');
  // A pull-only pass (a service event's) has no second head read to hide a stale scope.
  b.flags.syncMemory = true;
  await b.files.pull(0);
  assert.equal(b.read('memory/garden.md'), '# Garden\nroses\ntulips\n');
});

test('a sign-out: the pass under way ends at its next request and writes nothing more; no pass runs after it', async () => {
  const stub = service(), a = mac('a12', stub), b = mac('b12', stub);
  a.put('AGENTS.md', 'one\n');
  a.put('memory/garden.md', '# Garden\n');
  await a.files.pass(0);
  // Signed out while b downloads the first file: the Drive refuses it once it has the bytes, and nothing is written here.
  const request = stub.request, seen = [];
  stub.request = async (accountId, method, target, init) => {
    seen.push(`${method} ${target.split('?')[0]}`);
    const answer = await request(accountId, method, target, init);
    if (method === 'GET' && target.startsWith('/drive/files')) b.account.signedIn = false;
    return answer;
  };
  const before = b.state.meta();
  await assert.rejects(b.files.pass(0), /Account changed during encrypted sync/);
  assert.deepEqual([b.read('AGENTS.md'), b.read('memory/garden.md'), b.state.meta(), b.state.bases.size], [undefined, undefined, before, 0], 'no file, head or merge base written');
  // Signed out: a pass (a change's, or Sync now's) makes no request and writes nothing.
  seen.length = 0;
  await b.files.pass(0);
  await b.files.pull(0);
  assert.deepEqual(seen, []);
  // Signed out while a pushes: its upload is refused once answered, and its merge base is not moved.
  a.put('AGENTS.md', 'one\ntwo\n');
  stub.request = async (accountId, method, target, init) => {
    const answer = await request(accountId, method, target, init);
    if (method === 'PUT') a.account.signedIn = false;
    return answer;
  };
  const base = a.state.mergeBase('AGENTS.md').sha256;
  await assert.rejects(a.files.pass(0), /Account changed during encrypted sync/);
  assert.equal(a.state.mergeBase('AGENTS.md').sha256, base);
  stub.request = request;
  // Signed in again: the next pass catches up from where it was.
  b.account.signedIn = true;
  await b.files.pass(0);
  assert.deepEqual([b.read('AGENTS.md'), b.read('memory/garden.md')], ['one\ntwo\n', '# Garden\n']);
});

/** The stub's routes with a hook run before a request is answered: `on(method, pathname, count)` names the moment. */
function hooked(stub) {
  const seen = new Map(), hooks = [];
  return {...stub, on: (method, pathname, nth, run) => hooks.push({method, pathname, nth, run}),
    request: async (accountId, method, target, options) => {
      const key = `${method} ${new URL(target, 'https://api.invalid').pathname}`, count = (seen.get(key) ?? 0) + 1;
      seen.set(key, count);
      for (const hook of hooks) if (`${hook.method} ${hook.pathname}` === key && hook.nth === count) hook.run();
      return stub.request(accountId, method, target, options);
    }};
}

test('a change back to the old bytes right after a push is kept and pushed, not reverted (4.1 step 8; Alex\'s home 2026-11-15)', async () => {
  const stub = hooked(service()), a = mac('race-a', stub);
  a.put('memory/routine.md', '# Aux test routine\n');
  await a.files.pass(0);
  a.put('memory/routine.md', '# Aux test routine\n\nAux 579 sync check\n');
  // The person undoes the edit while the pass reads the head again after its push.
  stub.on('GET', '/drive/head', 4, () => a.put('memory/routine.md', '# Aux test routine\n'));
  await a.files.pass(0);
  assert.equal(a.read('memory/routine.md'), '# Aux test routine\n', 'the undo stays');
  await a.files.pass(0);
  const b = mac('race-b', stub);
  await b.files.pass(0);
  assert.equal(b.read('memory/routine.md'), '# Aux test routine\n', 'and reaches the Drive');
});

test('a local write that lands while the pull downloads is merged, not overwritten', async () => {
  const stub = hooked(service()), a = mac('dl-a', stub), b = mac('dl-b', stub);
  a.put('AGENTS.md', 'one\ntwo\nthree\n');
  await a.files.pass(0);
  await b.files.pass(0);
  a.put('AGENTS.md', 'ONE\ntwo\nthree\n');
  await a.files.pass(0);
  // b's person edits another line while b downloads a's change.
  let downloaded = 0;
  stub.on('GET', '/drive/files', 2, () => (downloaded++, b.put('AGENTS.md', 'one\ntwo\nTHREE\n')));
  await b.files.pass(0);
  assert.equal(downloaded, 1, 'the write landed during the download');
  assert.equal(b.read('AGENTS.md'), 'ONE\ntwo\nTHREE\n');
});

const {default: memorySeed} = await import(new URL('../src/services/memory-seed.json', import.meta.url).href, {with: {type: 'json'}});
const EARLIER_MEMORY = '# Memory Briefing\n\n<!-- L1 operating briefing: refreshed by dreaming. -->\n';

test('a new Mac\'s starter memory pages are no change of the person\'s: the account\'s own pages win with no conflict (2026-11-19, 646 sign-in)', async () => {
  const stub = service(), a = mac('a-starter', stub), b = mac('b-starter', stub);
  a.put('memory/MEMORY.md', '# Memory Briefing\n\nPrefers short answers.\n');
  a.put('memory/USER.md', EARLIER_MEMORY.replace('Memory Briefing', 'User'));
  await a.files.pass(0);
  // The new Mac seeded its starter pages before signing in.
  for (const [page, text] of Object.entries(memorySeed)) b.put(`memory/${page}`, text);
  await b.files.pass(0);
  assert.deepEqual([b.read('memory/MEMORY.md'), b.files.conflicts(0)], ['# Memory Briefing\n\nPrefers short answers.\n', 0]);
  assert.equal(stub.files.get('memory/MEMORY.md').object.length > 0, true);
  await a.files.pass(0);
  assert.equal(a.read('memory/MEMORY.md'), '# Memory Briefing\n\nPrefers short answers.\n', 'the account\'s page is not replaced by the starter');
});

test('an account still holding an earlier starter page takes the current one; a conflict held over a starter page is cleared', async () => {
  const stub = service(), a = mac('a-upgrade', stub), b = mac('b-upgrade', stub);
  a.put('memory/MEMORY.md', EARLIER_MEMORY);
  await a.files.pass(0);
  b.put('memory/MEMORY.md', memorySeed['MEMORY.md']);
  await b.files.pass(0);
  assert.deepEqual([b.read('memory/MEMORY.md'), b.files.conflicts(0)], [memorySeed['MEMORY.md'], 0]);
  await a.files.pass(0);
  assert.equal(a.read('memory/MEMORY.md'), memorySeed['MEMORY.md'], 'the current starter page reached the account');

  b.state.addConflict('memory/MEMORY.md', 'f'.repeat(64), Buffer.from(memorySeed['MEMORY.md']));
  assert.equal(b.files.conflicts(0), 1);
  await b.files.pass(0);
  assert.equal(b.files.conflicts(0), 0);
});

test('a fresh Mac restores customized agent instructions and character over untouched seeds', async () => {
  const stub = service(), existing = mac('existing-agent-seeds', stub), fresh = mac('fresh-agent-seeds', stub);
  const agentFiles = Object.entries(ACCOUNT_SEED_FILES);
  for (const [file, seed] of agentFiles) {
    existing.put(file, `Synced ${file}\n`);
    fresh.put(file, seed);
  }
  await existing.files.pass(0);
  await fresh.files.pass(0);
  for (const [file] of agentFiles) assert.equal(fresh.read(file), `Synced ${file}\n`, file);
  assert.equal(fresh.files.conflicts(0), 0);

  // An earlier build could leave a saved seed conflict after it had already restored the synced copy.
  fresh.state.addConflict('AGENTS.md', 'f'.repeat(64), Buffer.from(ACCOUNT_SEED_FILES['AGENTS.md']));
  fresh.state.addConflict('SOUL.md', 'f'.repeat(64), Buffer.from('A real local edit\n'));
  await fresh.files.pass(0);
  assert.deepEqual(fresh.state.conflicts().map(({path}) => path), ['SOUL.md']);
});

test('an oversized tracked file stays local, retains the synced copy, and reconciles remote edits when it fits again', async () => {
  const stub = service(), local = mac('oversized-local', stub), other = mac('oversized-other', stub);
  const skill = 'skills/user/demo/SKILL.md';
  local.put(skill, 'one\ntwo\nthree\n');
  await local.files.pass(0);
  await other.files.pass(0);
  const oversized = 'LOCAL\n'.repeat(350_000);
  local.put(skill, oversized);
  await local.files.pass(0);
  await other.files.pass(0);
  assert.equal(other.read(skill), 'one\ntwo\nthree\n');
  assert.deepEqual(local.files.oversized(0), [skill]);

  other.put('SOUL.md', 'an unrelated edit\n');
  await other.files.pass(0);
  await local.files.pass(0);
  assert.equal(local.read(skill), oversized);

  other.put(skill, 'one\ntwo\nTHREE\n');
  await other.files.pass(0);
  await local.files.pass(0);
  assert.equal(local.read(skill), oversized);
  local.put(skill, 'ONE\ntwo\nthree\n');
  await local.files.pass(0);
  assert.equal(local.read(skill), 'ONE\ntwo\nTHREE\n');
  assert.deepEqual(local.files.oversized(0), []);
  await other.files.pass(0);
  assert.equal(other.read(skill), 'ONE\ntwo\nTHREE\n');
});

test('deleting a synced skill survives an unrelated change on another Mac', async () => {
  const stub = service(), local = mac('delete-local', stub), other = mac('delete-other', stub);
  const skill = 'skills/user/demo/SKILL.md';
  local.put(skill, 'gone soon\n');
  await local.files.pass(0);
  await other.files.pass(0);
  rmSync(path.join(local.folder, skill));
  other.put('memory/unrelated.md', 'remember me\n');
  await other.files.pass(0);
  await local.files.pass(0);
  await other.files.pass(0);
  assert.equal(local.read(skill), undefined);
  assert.equal(other.read(skill), undefined);
  assert.equal(stub.files.has(skill), false);
  assert.equal(local.read('memory/unrelated.md'), 'remember me\n');
});

test('an idle pass makes one conditional head request and no downloads or writes', async () => {
  const stub = service(), local = mac('idle', stub);
  for (let i = 0; i < 10; i++) local.put(`memory/page${i}.md`, 'x'.repeat(100_000));
  await local.files.pass(0);
  const request = stub.request, calls = [];
  stub.request = (accountId, method, target, init) => {
    calls.push([method, target, init?.headers?.['If-None-Match']]);
    return request(accountId, method, target, init);
  };
  await local.files.pass(0);
  assert.deepEqual(calls, [['GET', '/drive/head?format=4', '"10"']]);
});
