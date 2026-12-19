import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {SEARCH_INDEX, createChatSearch, searchTokens} from './chat-search.mjs';

function makeDb(file = ':memory:') {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_id TEXT, incognito INTEGER NOT NULL DEFAULT 0, ephemeral INTEGER NOT NULL DEFAULT 0, archived_at INTEGER);
    CREATE TABLE session_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_id TEXT NOT NULL, user_message TEXT NOT NULL, final_assistant_message TEXT)`);
  return db;
}

const userJson = text => JSON.stringify([{role: 'user', content: text}]);
const assistantJson = text => JSON.stringify([{role: 'assistant', content: [{type: 'text', text}]}]);
const indexObjectCount = db => db.prepare('SELECT count(*) AS count FROM sqlite_master WHERE name IN (?, ?, ?, ?)').get(SEARCH_INDEX, 'aux_chat_search_insert', 'aux_chat_search_update', 'aux_chat_search_delete').count;

test('search finds final user and assistant text, folds curly apostrophes, keeps up through triggers, and leaves subagents out', () => {
  const db = makeDb();
  db.prepare('insert into sessions (id) values (?), (?)').run('a', 'b');
  db.prepare('insert into sessions (id, parent_id) values (?, ?)').run('sub', 'a');
  const turn = db.prepare('insert into session_turns (session_id, turn_id, user_message, final_assistant_message) values (?, ?, ?, ?)');
  turn.run('a', 't1', userJson('Fix the login page’s redirect'), assistantJson('Done: the redirect now keeps the query.'));
  const search = createChatSearch(() => db, {logger: {warn() {}}});
  // The index is built on the first search from the turns already there.
  assert.deepEqual(search.search(0, "page's"), [{sessionId: 'a', match: {turnId: 't1', role: 'user', snippet: "Fix the login page's redirect"}}]);
  // New turns reach it through the triggers, malformed rows included; a subagent's never does.
  turn.run('b', 't2', JSON.stringify([{role: 'user', content: [{type: 'text', text: 'Plan the garden'}, {type: 'image', data: 'x'}]}, 'odd', 7]), 'not json');
  turn.run('sub', 't3', userJson('garden subagent'), null);
  assert.deepEqual(search.search(0, 'garden'), [{sessionId: 'b', match: {turnId: 't2', role: 'user', snippet: 'Plan the garden'}}]);
  db.prepare('update session_turns set final_assistant_message = ? where turn_id = ?').run(assistantJson('Tomatoes first.'), 't2');
  assert.deepEqual(search.search(0, 'tomato'), [{sessionId: 'b', match: {turnId: 't2', role: 'assistant', snippet: 'Tomatoes first.'}}]);
  // Under three characters a trigram can't match: warm index text is scanned in reverse rowid order.
  assert.deepEqual(search.search(0, 'Pl').map(result => result.sessionId), ['b']);
  db.prepare('delete from session_turns where turn_id = ?').run('t2');
  assert.deepEqual(search.search(0, 'tomato'), []);
  assert.deepEqual(search.search(0, 'Pl'), []);
  assert.deepEqual(searchTokens('“a page’s redirect”'), {long: ["page's", 'redirect'], short: ['a']});
  // An archived chat drops out at once, from the index and the scan, unless archived chats are asked for.
  db.prepare('update sessions set archived_at = ? where id = ?').run(Date.now(), 'a');
  assert.deepEqual([search.search(0, 'redirect'), search.search(0, 'Fi')], [[], []]);
  assert.deepEqual(search.search(0, 'redirect', {archived: true}).map(result => result.sessionId), ['a']);
  assert.deepEqual(search.search(0, 'Fi', {archived: true}).map(result => result.sessionId), ['a']);
  db.close();
});

test('fresh createChatSearch recognizes a warm on-disk index on the very first 2-char search without rebuilding', () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-chat-search-warm-'));
  const file = path.join(folder, 'state.db');
  try {
    const setup = makeDb(file);
    setup.prepare('insert into sessions (id) values (?), (?)').run('c1', 'c2');
    const turn = setup.prepare('insert into session_turns (session_id, turn_id, user_message, final_assistant_message) values (?, ?, ?, ?)');
    turn.run('c1', 't1', userJson('Plan garden beds'), assistantJson('Mulch first.'));
    turn.run('c2', 't2', userJson('Plant herbs'), assistantJson('Basil grows fast.'));
    assert.equal(createChatSearch(() => setup).ensureIndex(0), true);
    setup.close();

    // Reopen on a fresh createChatSearch instance: the very first query is 2 characters.
    const reopened = new DatabaseSync(file);
    const statements = [];
    let execCalls = 0;
    const observed = {
      get isOpen() { return reopened.isOpen; },
      exec(sql) { execCalls++; return reopened.exec(sql); },
      prepare(sql) { statements.push(sql); return reopened.prepare(sql); },
    };
    const search = createChatSearch(() => observed);
    const results = search.search(0, 'Pl');
    assert.deepEqual(results.map(row => row.sessionId), ['c2', 'c1']);
    assert.equal(execCalls, 0, 'warm on-disk index must not rebuild');
    assert.ok(statements.some(sql => sql.includes('sqlite_master')), 'detects existing index via sqlite_master');
    assert.ok(statements.some(sql => sql.includes(`FROM ${SEARCH_INDEX} AS hit`)), 'uses warm FTS table scan');
    assert.ok(!statements.some(sql => sql.includes('UNION ALL')), 'does not scan raw JSON in session_turns');
    // Second 2-char query uses cached readiness without re-querying sqlite_master.
    const before = statements.length;
    assert.deepEqual(search.search(0, 'Mu').map(row => row.sessionId), ['c1']);
    assert.ok(!statements.slice(before).some(sql => sql.includes('sqlite_master')));
    reopened.close();
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
});

test('cold DB 2-char search scans without blocking the keystroke, warms in background once, and survives immediate close', async () => {
  const warnings = [];
  const db = makeDb();
  db.prepare('insert into sessions (id) values (?)').run('c1');
  db.prepare('insert into session_turns (session_id, turn_id, user_message, final_assistant_message) values (?, ?, ?, ?)')
    .run('c1', 't1', userJson('Plan winter'), assistantJson('Check frost dates.'));
  const search = createChatSearch(() => db, {logger: {warn(...args) { warnings.push(args); }}});
  // First two cold 2-char queries run the fallback scan without synchronously building the index.
  assert.deepEqual(search.search(0, 'Pl').map(row => row.sessionId), ['c1']);
  assert.equal(indexObjectCount(db), 0, 'index is not built synchronously on a cold 2-char keystroke');
  assert.deepEqual(search.search(0, 'Ch').map(row => row.sessionId), ['c1']);
  assert.equal(indexObjectCount(db), 0, 'repeated cold 2-char queries stay non-blocking');
  // Next tick warms the index in the background.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(indexObjectCount(db), 4, 'background warmup builds FTS5 table and triggers');
  assert.deepEqual(search.search(0, 'Pl').map(row => row.sessionId), ['c1']);
  db.close();

  // Closing the DB synchronously right after a cold 2-char search must not throw or warn when setImmediate fires.
  const shortLived = makeDb();
  shortLived.prepare('insert into sessions (id) values (?)').run('c2');
  shortLived.prepare('insert into session_turns (session_id, turn_id, user_message, final_assistant_message) values (?, ?, ?, ?)')
    .run('c2', 't2', userJson('Quick note'), null);
  const shortSearch = createChatSearch(() => shortLived, {logger: {warn(...args) { warnings.push(args); }}});
  assert.deepEqual(shortSearch.search(0, 'Qu').map(row => row.sessionId), ['c2']);
  shortLived.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(warnings, []);
});

test('a dominant chat with >2,000 matching turns never starves an older chat on FTS5, warm-index, or cold scan', () => {
  const db = makeDb();
  db.exec('BEGIN');
  db.prepare('insert into sessions (id) values (?), (?)').run('older', 'noisy');
  const turn = db.prepare('insert into session_turns (session_id, turn_id, user_message, final_assistant_message) values (?, ?, ?, ?)');
  turn.run('older', 't-old', userJson('Plan garden layout'), assistantJson('Keep pathways wide.'));
  for (let i = 0; i < 2500; i++) {
    turn.run('noisy', `t-${i}`, userJson(`Plan garden iteration ${i}`), assistantJson(`Garden update ${i}`));
  }
  db.exec('COMMIT');

  // Cold 2-char scan sees both chats despite >2,000 turns (5,000 rows) in 'noisy'.
  const cold = createChatSearch(() => db);
  assert.deepEqual(cold.search(0, 'Pl', {limit: 50}).map(row => row.sessionId), ['noisy', 'older']);
  // Warm FTS5 3+-char search and warm 2-char search both see 'older' too.
  assert.equal(cold.ensureIndex(0), true);
  assert.deepEqual(cold.search(0, 'garden', {limit: 50}).map(row => row.sessionId), ['noisy', 'older']);
  assert.deepEqual(cold.search(0, 'Pl', {limit: 50}).map(row => row.sessionId), ['noisy', 'older']);
  db.close();
});

test('non-ASCII short tokens, eligibility filters, triggers, and writes right after early break match across paths', () => {
  const db = makeDb();
  db.prepare('insert into sessions (id, parent_id, incognito, ephemeral, archived_at) values (?, ?, ?, ?, ?)')
    .run('keep', null, 0, 0, null);
  db.prepare('insert into sessions (id, parent_id, incognito, ephemeral, archived_at) values (?, ?, ?, ?, ?)')
    .run('archived', null, 0, 0, 1);
  db.prepare('insert into sessions (id, parent_id, incognito, ephemeral, archived_at) values (?, ?, ?, ?, ?)')
    .run('incog', null, 1, 0, null);
  db.prepare('insert into sessions (id, parent_id, incognito, ephemeral, archived_at) values (?, ?, ?, ?, ?)')
    .run('ephem', null, 0, 1, null);
  db.prepare('insert into sessions (id, parent_id, incognito, ephemeral, archived_at) values (?, ?, ?, ?, ?)')
    .run('child', 'keep', 0, 0, null);
  db.prepare('insert into sessions (id, parent_id, incognito, ephemeral, archived_at) values (?, ?, ?, ?, ?)')
    .run('other', null, 0, 0, null);

  const turn = db.prepare('insert into session_turns (session_id, turn_id, user_message, final_assistant_message) values (?, ?, ?, ?)');
  for (const id of ['keep', 'archived', 'incog', 'ephem', 'child']) {
    turn.run(id, `t-${id}`, userJson('éx 日本 🚀a'), assistantJson('éx 日本 🚀a'));
  }
  turn.run('other', 't-other', userJson('Plan something else'), assistantJson('Also Plan'));

  const cold = createChatSearch(() => db);
  const coldExpect = {};
  for (const archived of [false, true]) {
    for (const token of ['éx', '日本', '🚀a']) {
      const results = cold.search(0, token, {archived});
      assert.deepEqual(results.map(row => row.sessionId), archived ? ['archived', 'keep'] : ['keep']);
      assert.equal(results[0].match.role, 'assistant', 'assistant row outranks user row within the same turn');
      coldExpect[`${archived}:${token}`] = results;
    }
  }
  // Early break on cold scan leaves no active SQLite statement before an immediate write.
  assert.equal(cold.search(0, 'Pl', {limit: 1}).length, 1);
  turn.run('other', 't-after-cold', userJson('Plan after cold break'), null);

  // Build index and verify identical results on warm-index short search + early break before writes.
  assert.equal(cold.ensureIndex(0), true);
  for (const archived of [false, true]) {
    for (const token of ['éx', '日本', '🚀a']) {
      assert.deepEqual(cold.search(0, token, {archived}), coldExpect[`${archived}:${token}`]);
    }
  }
  // Trigger update changes searchable text for both 2-char and 3+-char queries.
  db.prepare('update session_turns set user_message = ?, final_assistant_message = ? where turn_id = ?')
    .run(userJson('Updated zebra text'), assistantJson('zx assistant'), 't-keep');
  assert.deepEqual(cold.search(0, 'zx').map(row => [row.sessionId, row.match.role]), [['keep', 'assistant']]);
  assert.deepEqual(cold.search(0, 'zebra').map(row => [row.sessionId, row.match.role]), [['keep', 'user']]);
  assert.deepEqual(cold.search(0, '日本'), []);

  // Early break at limit: 1 on both FTS5 3+-char and warm 2-char paths allows immediate writes.
  assert.equal(cold.search(0, 'Plan', {limit: 1}).length, 1);
  turn.run('keep', 't-after-fts', userJson('Plan after fts break'), null);
  assert.equal(cold.search(0, 'Pl', {limit: 1})[0].sessionId, 'keep');
  turn.run('other', 't-after-warm', userJson('Plan after warm break'), null);
  assert.equal(cold.search(0, 'Pl', {limit: 1})[0].sessionId, 'other');

  // Trigger delete removes the turn from warm-index 2-char search immediately.
  db.prepare('delete from session_turns where turn_id = ?').run('t-after-warm');
  assert.equal(cold.search(0, 'Pl', {limit: 1})[0].sessionId, 'keep');
  db.close();
});
