import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';

const {syncProjects, projectRows} = await import(new URL('../src/sync/projects.ts', import.meta.url).href);
const {openEntity, sealEntity} = await import(new URL('../src/sync/sync-crypto.ts', import.meta.url).href);
const USER = 'user-1', GENERATION = 2, PRIVATE = ['name', 'icon', 'color', 'workspaceKind', 'archivedAt', 'createdAt'];

function home() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-project-sync-')), projects = path.join(root, 'projects');
  mkdirSync(projects);
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, icon TEXT NOT NULL DEFAULT 'folder', color TEXT NOT NULL DEFAULT 'mono',
    workspace_path TEXT NOT NULL, last_active_at INTEGER, archived_at INTEGER, created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()))`);
  const remote = new Map(), calls = [], refuse = new Set(), state = {snapshot: []}, key = randomBytes(32);
  const deps = {
    async json(_accountId, method, route, body) {
      calls.push(`${method} ${route}`);
      if (refuse.has(`${method} ${route}`)) throw Object.assign(new Error('Service unavailable'), {status: 503});
      if (method === 'GET') return [...remote.values()];
      const id = decodeURIComponent(route.split('/').pop());
      // As the service: a readable body is refused, a sealed one kept as sent.
      if (method === 'PUT' && (PRIVATE.some(field => field in body) || Object.keys(body).sort().join() !== 'id,sealed,updatedAt')) throw Object.assign(new Error('ENCRYPTED_SYNC_REQUIRED'), {status: 403});
      if (method === 'PUT') remote.set(id, structuredClone(body));
      if (method === 'DELETE') remote.delete(id);
      return {ok: true};
    },
    rows: () => projectRows(() => db, () => projects),
    snapshot: () => state.snapshot, saveSnapshot: (_accountId, ids) => void (state.snapshot = ids), write: work => work(),
    identity: () => ({userId: USER, generation: GENERATION}), key: async () => Buffer.from(key),
  };
  const context = (id, bound) => ({userId: USER, generation: GENERATION, kind: 'project', id, bound});
  /** What a Mac with the key reads from the service's row. */
  const opened = id => {
    const {sealed, ...clear} = remote.get(id);
    return {...openEntity(key, context(id, clear.updatedAt), sealed), ...clear};
  };
  const sealed = ({id, updatedAt, ...rest}, sealKey = key) => ({id, updatedAt, sealed: sealEntity(sealKey, context(id, updatedAt), rest)});
  const add = (id, name, updated, folder = path.join(projects, id)) => {
    mkdirSync(folder, {recursive: true});
    db.prepare('INSERT INTO projects (id, name, workspace_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, name, folder, 1_700_000_000, updated);
  };
  const row = id => db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  const run = (push = true) => syncProjects(deps, 0, {push, isCurrent: () => true});
  const record = (id, name, updatedSeconds, extra = {}) => ({id, name, icon: 'folder', color: 'mono', workspaceKind: 'managed', archivedAt: null,
    createdAt: new Date(1_700_000_000_000).toISOString(), updatedAt: new Date(updatedSeconds * 1000).toISOString(), ...extra});
  return {root, projects, db, remote, calls, refuse, state, add, row, run, record, opened, sealed, done: () => rmSync(root, {recursive: true, force: true})};
}

test('a Project made here is sent (not on a pull-only pass), with the record\'s fields only; one deleted here is deleted there', async () => {
  const h = home();
  try {
    h.add('garden', 'Garden', 1_700_000_100);
    h.add('outside', 'Outside', 1_700_000_100, path.join(h.root, 'elsewhere', 'outside'));
    await h.run(false);
    assert.deepEqual([h.calls, h.remote.size, h.state.snapshot], [['GET /projects?format=sealed'], 0, []], 'pull-only: nothing sent or recorded');
    await h.run();
    assert.deepEqual(Object.keys(h.remote.get('garden')).sort(), ['id', 'sealed', 'updatedAt'], 'only the id and time readable');
    assert.deepEqual(h.opened('garden'), {id: 'garden', name: 'Garden', icon: 'folder', color: 'mono', workspaceKind: 'managed', archivedAt: null,
      createdAt: new Date(1_700_000_000_000).toISOString(), updatedAt: new Date(1_700_000_100_000).toISOString()}, 'no folder path or last activity');
    assert.equal(h.opened('outside').workspaceKind, 'external');
    assert.deepEqual(h.state.snapshot, ['garden', 'outside']);
    // Deleted here: remote only and in the snapshot, so DELETEd there.
    h.db.prepare("DELETE FROM projects WHERE id = 'garden'").run();
    await h.run();
    assert.deepEqual([[...h.remote.keys()], h.state.snapshot], [['outside'], ['outside']]);
  } finally {
    h.done();
  }
});

test('a Project made, changed or deleted on another Mac is applied here; the newer side wins; its folder and chats stay on a delete', async () => {
  const h = home();
  try {
    // Made elsewhere: applied with the default folder (taken, so -2) and the record's dates; a malformed entry is skipped.
    mkdirSync(path.join(h.projects, 'plan'));
    h.remote.set('plan', h.sealed(h.record('plan', 'Plan', 1_700_000_200, {color: 'blue'})));
    h.remote.set('broken', {id: 'broken', name: 7});
    await h.run();
    const made = h.row('plan');
    assert.deepEqual([made.name, made.color, made.workspace_path, made.updated_at], ['Plan', 'blue', path.join(h.projects, 'plan-2'), 1_700_000_200]);
    assert.ok(existsSync(path.join(h.projects, 'plan-2')));
    assert.equal(h.row('broken'), undefined);
    // Changed elsewhere, newer: applied, the folder unchanged. Changed here, newer: sent.
    h.remote.set('plan', h.sealed(h.record('plan', 'Plan B', 1_700_000_300, {archivedAt: new Date(1_700_000_300_000).toISOString()})));
    await h.run();
    assert.deepEqual([h.row('plan').name, h.row('plan').archived_at, h.row('plan').workspace_path], ['Plan B', 1_700_000_300, path.join(h.projects, 'plan-2')]);
    h.db.prepare("UPDATE projects SET name = 'Plan C', updated_at = 1700000400 WHERE id = 'plan'").run();
    await h.run();
    assert.equal(h.opened('plan').name, 'Plan C');
    // Deleted elsewhere: the row goes here; its folder stays.
    h.remote.delete('plan');
    await h.run();
    assert.equal(h.row('plan'), undefined);
    assert.ok(existsSync(path.join(h.projects, 'plan-2')), 'the folder is the person\'s and stays');
    assert.deepEqual(h.state.snapshot, []);
  } finally {
    h.done();
  }
});

test('a refused push leaves the snapshot as it was, and the next pass (the minute poll\'s) sends it', async () => {
  const h = home();
  try {
    h.add('garden', 'Garden', 1_700_000_100);
    h.refuse.add('PUT /projects/garden');
    await assert.rejects(h.run(), /Service unavailable/);
    assert.deepEqual([h.remote.size, h.state.snapshot], [0, []]);
    h.refuse.clear();
    await h.run();
    assert.deepEqual([[...h.remote.keys()], h.state.snapshot], [['garden'], ['garden']]);
  } finally {
    h.done();
  }
});

test('LEGACY: a readable Project from before is applied and sent back sealed with its own time; one that does not open is left alone', async () => {
  const h = home();
  try {
    h.add('kept', 'Kept here', 1_700_000_100);
    h.remote.set('old', h.record('old', 'Old readable', 1_700_000_150));
    h.remote.set('kept', h.record('kept', 'Kept here', 1_700_000_100));
    await h.run(false);
    assert.equal(h.row('old').name, 'Old readable', 'applied on a pull-only pass, nothing sent');
    assert.equal(h.remote.get('old').name, 'Old readable');
    await h.run();
    for (const id of ['old', 'kept']) assert.deepEqual(Object.keys(h.remote.get(id)).sort(), ['id', 'sealed', 'updatedAt'], `${id} sent back sealed`);
    assert.deepEqual([h.opened('old').name, h.remote.get('old').updatedAt, h.opened('kept').name], ['Old readable', new Date(1_700_000_150_000).toISOString(), 'Kept here']);
    // Sealed under another key, or for another id: never applied, sent over or taken as a deletion of the local row.
    h.remote.set('kept', h.sealed(h.record('kept', 'Planted', 1_700_000_900), randomBytes(32)));
    h.remote.set('moved', {...h.sealed(h.record('elsewhere', 'Moved', 1_700_000_900)), id: 'moved'});
    const before = structuredClone(h.remote.get('kept'));
    await h.run();
    assert.deepEqual([h.row('kept').name, h.row('moved'), h.remote.get('kept')], ['Kept here', undefined, before]);
    assert.ok(h.state.snapshot.includes('kept'));
  } finally {
    h.done();
  }
});

test('an older sealed Project replayed under a newer time does not open; a record past the old service\'s limits is not sent', async () => {
  const h = home();
  try {
    h.remote.set('plan', h.sealed(h.record('plan', 'Plan', 1_700_000_200)));
    await h.run();
    const old = h.remote.get('plan');
    h.remote.set('plan', {...old, updatedAt: new Date(1_700_000_900_000).toISOString()});
    await h.run();
    assert.deepEqual([h.row('plan').name, h.row('plan').updated_at], ['Plan', 1_700_000_200], 'the replay is left alone');
    h.add('long', 'x'.repeat(501), 1_700_000_100);
    await assert.rejects(h.run(), error => /name out of bounds/.test(error.message) && !error.message.includes('xxxx'));
    assert.equal(h.remote.has('long'), false);
  } finally {
    h.done();
  }
});
