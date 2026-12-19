// Chat full-text search through the daemon write boundary: verifies FTS5 index creation and use,
// result parity with full-scan fallback, 2-char-first cold startup without uncaught throws, and
// closed-DB `isOpen === false` handling.
import assert from 'node:assert/strict';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {createWriteBoundary, standInBroker} from '../src/boundary.ts';
import {REPO, startTestDaemon} from './helpers.mjs';

const {SEARCH_INDEX, createChatSearch} = await import(path.join(REPO, 'vendor/aux-daemon/chat-search.mjs'));
const TRIGGERS = ['aux_chat_search_insert', 'aux_chat_search_update', 'aux_chat_search_delete'];
const ZERO_USAGE = JSON.stringify({input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}});
const userJson = text => JSON.stringify([{role: 'user', content: text}]);
const assistantJson = text => JSON.stringify([{role: 'assistant', content: [{type: 'text', text}]}]);
const indexCount = db => db.prepare('SELECT count(*) AS count FROM sqlite_master WHERE name IN (?, ?, ?, ?)').get(SEARCH_INDEX, ...TRIGGERS).count;

function seedDaemonChats(db) {
  const now = Date.now();
  const insertSession = db.prepare('INSERT INTO sessions (id, cwd, title, parent_id, archived_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const insertTurn = db.prepare(
    'INSERT INTO session_turns (session_id, turn_id, user_message, final_assistant_message, token_usage, started_at, last_message_timestamp, finished_at, jsonl_read_offset, jsonl_read_size) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  insertSession.run('chat-alpha', '/tmp', 'Garden plan', null, null, now - 30_000, now - 30_000);
  insertSession.run('chat-beta', '/tmp', 'Herb notes', null, null, now - 20_000, now - 20_000);
  insertSession.run('chat-archived', '/tmp', 'Old garden', null, now - 10_000, now - 40_000, now - 40_000);
  insertSession.run('chat-sub', '/tmp', 'Subagent garden', 'chat-alpha', null, now - 5_000, now - 5_000);
  insertTurn.run('chat-alpha', 't-a1', userJson('Plan the garden beds’ drainage'), assistantJson('Use gravel and compost.'), ZERO_USAGE, now - 30_000, now - 30_000, now - 30_000, 0, 128);
  insertTurn.run('chat-beta', 't-b1', userJson('Plant basil in spring'), assistantJson('Keep the soil warm for élan.'), ZERO_USAGE, now - 20_000, now - 20_000, now - 20_000, 0, 128);
  insertTurn.run('chat-archived', 't-ar1', userJson('Archived garden checklist'), assistantJson('Stored away.'), ZERO_USAGE, now - 40_000, now - 40_000, now - 40_000, 0, 128);
  insertTurn.run('chat-sub', 't-s1', userJson('Subagent garden scratch'), assistantJson('Hidden reply.'), ZERO_USAGE, now - 5_000, now - 5_000, now - 5_000, 0, 128);
}

async function trpcSearch(server, input) {
  const res = await server.authorized('GET', `/trpc/chats.search?input=${encodeURIComponent(JSON.stringify({accountId: 0, ...input}))}`);
  assert.equal(res.status, 200);
  return res.body.result.data.chats;
}

test('daemon chats.search creates and uses the FTS5 index through the write boundary without fallback warnings', async t => {
  const server = await startTestDaemon();
  t.after(() => server.close());
  const db = server.running.daemon.data.stateDb(0).$client;
  assert.equal(db.isOpen, true);
  seedDaemonChats(db);
  assert.equal(indexCount(db), 0);

  const hits = await trpcSearch(server, {q: 'garden'});
  assert.deepEqual(hits.map(hit => hit.sessionId), ['chat-alpha']);
  assert.equal(hits[0].match.turnId, 't-a1');
  assert.equal(indexCount(db), 4, 'FTS5 table and all three sync triggers are created');
  assert.ok(db.prepare(`SELECT count(*) AS count FROM ${SEARCH_INDEX}`).get().count > 0, 'FTS5 index is populated');

  const withArchived = await trpcSearch(server, {q: 'garden', archived: 'include'});
  assert.deepEqual(withArchived.map(hit => hit.sessionId), ['chat-archived', 'chat-alpha']);

  const shortHits = await trpcSearch(server, {q: 'ga'});
  assert.deepEqual(shortHits.map(hit => hit.sessionId), ['chat-alpha']);

  const chrome = await server.authorized('GET', '/session/for-chrome/search-chats?q=basil');
  assert.equal(chrome.status, 200);
  assert.deepEqual(chrome.body.chats.map(chat => chat.id), ['chat-beta']);

  assert.deepEqual(server.lines.filter(line => String(line.msg ?? '').includes('No full-text index')), [], 'zero fallback warnings logged');
});

test('FTS5 search through boundary.database returns identical results to full-scan fallback', () => {
  const makeSchema = db => {
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_id TEXT, incognito INTEGER NOT NULL DEFAULT 0, ephemeral INTEGER NOT NULL DEFAULT 0, archived_at INTEGER);
      CREATE TABLE session_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_id TEXT NOT NULL, user_message TEXT NOT NULL, final_assistant_message TEXT)`);
    const session = db.prepare('INSERT INTO sessions (id, parent_id, incognito, ephemeral, archived_at) VALUES (?, ?, ?, ?, ?)');
    session.run('c1', null, 0, 0, null);
    session.run('c2', null, 0, 0, null);
    session.run('c3', null, 0, 0, 1);
    session.run('sub', 'c1', 0, 0, null);
    session.run('incog', null, 1, 0, null);
    session.run('ephem', null, 0, 1, null);
    const turn = db.prepare('INSERT INTO session_turns (session_id, turn_id, user_message, final_assistant_message) VALUES (?, ?, ?, ?)');
    turn.run('c1', 't1', userJson('Fix the garden’s valve and check café'), assistantJson('Garden valve fixed in 2h.'));
    turn.run('c2', 't2', userJson('Plan garden mulch and soil'), assistantJson('Spread mulch around herbs; élan helps.'));
    turn.run('c3', 't3', userJson('Archived garden log'), assistantJson('Old valve note.'));
    turn.run('sub', 't4', userJson('Subagent garden valve'), assistantJson('Subagent mulch.'));
    turn.run('incog', 't5', userJson('Incognito garden valve'), null);
    turn.run('ephem', 't6', userJson('Ephemeral garden valve'), null);
  };

  const boundary = createWriteBoundary({native: standInBroker()});
  const ftsDb = boundary.database(() => new DatabaseSync(':memory:'));
  const scanRaw = new DatabaseSync(':memory:');
  makeSchema(ftsDb);
  makeSchema(scanRaw);

  const warnings = [];
  const ftsSearch = createChatSearch(() => ftsDb, {logger: {warn: (...args) => warnings.push(args)}});
  // Force full-scan fallback by refusing FTS5 table creation on a separate identical database.
  const scanOnlyDb = {
    get isOpen() { return scanRaw.isOpen; },
    exec(sql) {
      if (sql.includes(SEARCH_INDEX)) throw new Error('fts disabled for parity comparison');
      return scanRaw.exec(sql);
    },
    prepare: sql => scanRaw.prepare(sql),
  };
  const scanSearch = createChatSearch(() => scanOnlyDb, {logger: {warn() {}}});

  assert.equal(ftsSearch.ensureIndex(0), true);
  assert.equal(scanSearch.ensureIndex(0), false);
  assert.deepEqual(warnings, []);

  const cases = [
    ['garden', {}],
    ['garden', {archived: true}],
    ['garden', {limit: 1}],
    ["garden's", {}],
    ['garden 2h', {}],
    ['mulch herbs', {}],
    ['ga', {}],
    ['ga', {archived: true}],
    ['él', {}],
    ['ca', {}],
    ['nonexistent', {}],
  ];
  for (const [query, options] of cases) {
    assert.deepEqual(ftsSearch.search(0, query, options), scanSearch.search(0, query, options), `parity for ${JSON.stringify({query, options})}`);
  }
  ftsDb.close();
  scanRaw.close();
});

test('a 2-char search before any 3-char search on a fresh daemon warms FTS5 without crashing, and survives immediate shutdown', async t => {
  // Case 1: 2-char search first on a fresh daemon warms the index on the next tick and stays healthy.
  const fresh = await startTestDaemon();
  t.after(() => fresh.close());
  const db = fresh.running.daemon.data.stateDb(0).$client;
  seedDaemonChats(db);
  assert.equal(indexCount(db), 0);

  const coldHits = await trpcSearch(fresh, {q: 'ga'});
  assert.deepEqual(coldHits.map(hit => hit.sessionId), ['chat-alpha']);

  // Wait for setImmediate background warmup to complete without throwing.
  for (let attempt = 0; attempt < 40 && indexCount(db) < 4; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(indexCount(db), 4, 'background warmup builds FTS5 index after initial 2-char search');

  const warmShort = await trpcSearch(fresh, {q: 'ga'});
  const warmLong = await trpcSearch(fresh, {q: 'garden'});
  assert.deepEqual(warmShort.map(hit => hit.sessionId), ['chat-alpha']);
  assert.deepEqual(warmLong.map(hit => hit.sessionId), ['chat-alpha']);
  assert.deepEqual(fresh.lines.filter(line => String(line.msg ?? '').includes('No full-text index')), []);

  // Case 2: 2-char search followed immediately by daemon shutdown before setImmediate fires.
  const closing = await startTestDaemon();
  seedDaemonChats(closing.running.daemon.data.stateDb(0).$client);
  const preCloseHits = await trpcSearch(closing, {q: 'ga'});
  assert.deepEqual(preCloseHits.map(hit => hit.sessionId), ['chat-alpha']);
  await closing.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(closing.lines.filter(line => String(line.msg ?? '').includes('No full-text index')), []);
});

test('closed boundary database reports isOpen === false and chat-search skips cleanly without throwing or warning', async () => {
  const warnings = [];
  const boundary = createWriteBoundary({native: standInBroker()});
  const db = boundary.database(() => new DatabaseSync(':memory:'));
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_id TEXT, incognito INTEGER NOT NULL DEFAULT 0, ephemeral INTEGER NOT NULL DEFAULT 0, archived_at INTEGER);
    CREATE TABLE session_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_id TEXT NOT NULL, user_message TEXT NOT NULL, final_assistant_message TEXT)`);
  db.prepare('INSERT INTO sessions (id) VALUES (?)').run('c1');
  db.prepare('INSERT INTO session_turns (session_id, turn_id, user_message, final_assistant_message) VALUES (?, ?, ?, ?)').run('c1', 't1', userJson('Quick note'), null);

  const search = createChatSearch(() => db, {logger: {warn: (...args) => warnings.push(args)}});
  assert.equal(db.isOpen, true);
  // Schedule background warmup via 2-char query, then close before setImmediate runs.
  assert.deepEqual(search.search(0, 'Qu').map(row => row.sessionId), ['c1']);
  db.close();
  assert.equal(db.isOpen, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(search.ensureIndex(0), false);
  assert.deepEqual(warnings, []);

  // Also verify boundary.beginShutdown() closes the DB so isOpen === false and ensureIndex returns false cleanly.
  const shutdownDb = boundary.database(() => new DatabaseSync(':memory:'));
  const shutdownSearch = createChatSearch(() => shutdownDb, {logger: {warn: (...args) => warnings.push(args)}});
  assert.equal(shutdownDb.isOpen, true);
  await boundary.beginShutdown();
  assert.equal(shutdownDb.isOpen, false);
  assert.equal(shutdownSearch.ensureIndex(0), false);
  assert.deepEqual(warnings, []);

  // Mid-shutdown window where broker admission is closed before the DB handle closes: returns false without warning.
  const closingSearch = createChatSearch(() => ({
    isOpen: true,
    prepare() { throw Object.assign(new Error('AUX_BROKER_CLOSED'), {code: 'AUX_BROKER_CLOSED'}); },
  }), {logger: {warn: (...args) => warnings.push(args)}});
  assert.equal(closingSearch.ensureIndex(0), false);
  assert.deepEqual(warnings, []);
});
