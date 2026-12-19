// A chat's tab update (src/browser/tabs.ts): it writes the row and hands it back as written, and it tells the side panel
// only about a change it shows; a new page snapshot alone is not one (as today's release, vendor/aux-daemon/speed.mjs).
// Its lineage, which the native sidebar groups agent tabs by, walks each chat up to its root.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {loadBundle} from './helpers.mjs';

const bundle = await loadBundle(), browser = await bundle.loadBrowser();

test('a snapshot-only update is written but not announced; any other change is, and the row comes back as written', async () => {
  const database = new DatabaseSync(':memory:');
  database.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_id TEXT, active_tab_target_id TEXT)');
  database.exec('CREATE TABLE session_tabs (id TEXT PRIMARY KEY, session_id TEXT, ownership TEXT, source TEXT, target_id TEXT, url TEXT, data TEXT, created_at INTEGER, updated_at INTEGER)');
  database.prepare("INSERT INTO sessions (id) VALUES ('chat')").run();
  const events = [], bus = {emit: async (name, data) => { events.push(data.sessionId); }};
  const tabs = browser.createSessionTabs({database: () => database, bus});
  const tab = tabs.insert(0, {sessionId: 'chat', ownership: 'owned', source: 'open', targetId: 'T1', url: 'https://example.test/', data: {title: 'Example'}});
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  events.length = 0;
  const snapshotted = tabs.update(0, tab.id, {data: {title: 'Example', snapshot: {tree: 'a'}}});
  await settle();
  assert.deepEqual(events, [], 'a new snapshot alone tells nobody');
  assert.deepEqual(snapshotted, tabs.get(0, tab.id), 'what update hands back is the row as written');
  tabs.update(0, tab.id, {data: {title: 'Renamed', snapshot: {tree: 'a'}}});
  tabs.update(0, tab.id, {url: 'https://example.test/next'});
  tabs.update(0, tab.id, {ownership: 'borrowed'});
  await settle();
  assert.deepEqual(events, ['chat', 'chat', 'chat']);
  assert.equal(tabs.update(0, 'missing', {url: 'x'}), null);
});

test('lineage: each chat and every parent above it once, a cycle and a missing parent ending the walk', () => {
  const database = new DatabaseSync(':memory:');
  database.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_id TEXT, trigger TEXT)');
  const insert = database.prepare('INSERT INTO sessions (id, parent_id, trigger) VALUES (?, ?, ?)');
  for (const row of [['root', null, '{"type":"user","source":"cli"}'], ['child', 'root', null], ['grandchild', 'child', null],
    ['orphan', 'gone', null], ['a', 'b', null], ['b', 'a', null]]) insert.run(...row);
  const tabs = browser.createSessionTabs({database: () => database, bus: {emit: async () => {}}});
  assert.deepEqual(tabs.lineage(0, ['grandchild', 'child', 'orphan', 'a', 'unknown']), [
    {id: 'grandchild', parentId: 'child', trigger: null},
    {id: 'child', parentId: 'root', trigger: null},
    {id: 'root', parentId: null, trigger: {type: 'user', source: 'cli'}},
    {id: 'orphan', parentId: 'gone', trigger: null},
    {id: 'a', parentId: 'b', trigger: null},
    {id: 'b', parentId: 'a', trigger: null},
  ]);
});

test('working targets: the tabs that running chats hold, each once', () => {
  const database = new DatabaseSync(':memory:');
  database.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_id TEXT, status TEXT)');
  database.exec('CREATE TABLE session_tabs (id TEXT PRIMARY KEY, session_id TEXT, target_id TEXT)');
  for (const [id, status] of [['busy', 'running'], ['done', 'idle'], ['asking', 'suspended']]) database.prepare('INSERT INTO sessions (id, status) VALUES (?, ?)').run(id, status);
  for (const [id, session, target] of [['1', 'busy', 'T1'], ['2', 'busy', 'T2'], ['3', 'done', 'T3'], ['4', 'asking', 'T4'], ['5', 'done', 'T1']])
    database.prepare('INSERT INTO session_tabs (id, session_id, target_id) VALUES (?, ?, ?)').run(id, session, target);
  const tabs = browser.createSessionTabs({database: () => database, bus: {emit: async () => {}}});
  assert.deepEqual(tabs.workingTargets(0).sort(), ['T1', 'T2']);
});
