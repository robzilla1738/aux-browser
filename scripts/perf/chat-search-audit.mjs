// Audit fixture for the chat search path. All variants call the production search function
// against the same SQLite database. The short-query prototype reuses the text already held in a warm FTS5 table.
import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createChatSearch, searchTokens} from '../../vendor/aux-daemon/chat-search.mjs';

using folder = process.argv.includes('--disk') ? mkdtempDisposableSync(join(tmpdir(), 'aux-search-audit-')) : null;
const db = new DatabaseSync(folder ? join(folder.path, 'fixture.sqlite') : ':memory:');
if (folder) assert.equal(db.prepare('PRAGMA journal_mode = WAL').get().journal_mode, 'wal');
db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_id TEXT, incognito INTEGER DEFAULT 0, ephemeral INTEGER DEFAULT 0, archived_at INTEGER);
  CREATE TABLE session_turns (id INTEGER PRIMARY KEY, session_id TEXT, turn_id TEXT, user_message TEXT, final_assistant_message TEXT);
  BEGIN`);
const session = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)');
for (let id = 0; id < 500; id++) {
  session.run(String(id), id === 0 ? '1' : null, Number(id === 1), Number(id === 2), id % 20 === 0 ? 1 : null);
}
const turn = db.prepare('INSERT INTO session_turns VALUES (?, ?, ?, ?, ?)');
for (let id = 0; id < 10_000; id++) {
  const subject = id % 999 === 0 ? 'rarephrase' : 'garden';
  const text = `Plan ${subject} step ${id}. ${'Confirm the proposed schedule. '.repeat(8)}`;
  turn.run(id, String(id % 500), String(id), JSON.stringify([{role: 'user', content: text}]),
    JSON.stringify([{role: 'assistant', content: [{type: 'text', text}]}]));
}
db.exec('COMMIT');

const current = createChatSearch(() => db);
const indexStart = performance.now();
assert.equal(current.ensureIndex(0), true);
const indexMs = performance.now() - indexStart;
const plans = {};
// Uses the production short-token matching predicates. Read the same eligible rows in
// role order from the existing FTS table. A product change would retain the scan on a cold/missing index.
function iteratorSearch(source) {
  const search = createChatSearch(() => ({
    prepare(sql) {
      if (!sql.startsWith('SELECT hit.session_id AS sessionId')) return db.prepare(sql);
      const scan = sql.includes('UNION ALL');
      const useStoredText = scan && source === 'indexedText';
      if (useStoredText) {
        const [, predicates] = sql.split('WHERE hit.text IS NOT NULL AND ');
        assert.ok(predicates?.includes('ORDER BY hit.rank DESC'));
        sql = `SELECT turns.session_id AS sessionId, coalesce(turns.turn_id, 'row:' || turns.id) AS turnId,
            CASE hit.rowid % 2 WHEN 0 THEN 'user' ELSE 'assistant' END AS role, hit.text
          FROM aux_chat_search AS hit JOIN session_turns AS turns ON turns.id = hit.rowid / 2
          JOIN sessions ON sessions.id = turns.session_id
          WHERE hit.rowid >= 2 * ((SELECT coalesce(max(id), 0) FROM session_turns) - 20000 + 1)
            AND sessions.parent_id IS NULL AND sessions.incognito = 0 AND sessions.ephemeral = 0
            AND (? = 1 OR sessions.archived_at IS NULL) AND ${predicates.replace('hit.rank DESC', 'hit.rowid DESC')}`;
      }
      const statement = db.prepare(sql);
      return {all(...args) {
        if (useStoredText) args.shift(); // The original UNION has one archive flag per arm.
        if (scan && !plans[source]) plans[source] = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(row => row.detail);
        return statement.iterate(...args);
      }};
    },
  }));
  assert.equal(search.ensureIndex(0), true);
  return search;
}
const streamed = iteratorSearch('sourceText'), indexedText = iteratorSearch('indexedText');

function stats(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  return {medianMs: sorted[12], p95Ms: sorted[23]};
}
const cases = [];
for (const [query, limit] of [['garden', 10], ['garden', 50], ['rarephrase', 50], ['Pl', 50], ['zz', 50]]) {
  const options = {limit}, reference = current.search(0, query, options);
  const variants = searchTokens(query).long.length === 0 ? [current, streamed, indexedText] : [current, streamed];
  const samples = variants.map(() => []);
  for (const variant of variants) assert.deepEqual(variant.search(0, query, options), reference);
  for (let round = 0; round < 25; round++) {
    for (let slot = 0; slot < variants.length; slot++) {
      const index = (round + slot) % variants.length;
      const start = performance.now();
      const result = variants[index].search(0, query, options);
      samples[index].push(performance.now() - start);
      assert.deepEqual(result, reference);
    }
  }
  const [eager, iterator, warmIndexText] = samples.map(stats);
  cases.push({query, limit, results: reference.length, eager, iterator, warmIndexText});
}
// Exercise indexing triggers, private and archived chats, duplicate hits, multi-byte short tokens, sparse rowids and the scan cutoff.
const edit = db.prepare('UPDATE session_turns SET user_message = ?, final_assistant_message = ? WHERE id = ?');
const twins = JSON.stringify([{role: 'assistant', content: [{type: 'text', text: 'éx 日本 🚀a'}]}]);
for (const id of [121, 122, 140, 500, 501, 502]) {
  edit.run(JSON.stringify([{role: 'user', content: 'éx 日本 🚀a'}]), twins, id);
}
turn.run(20_121, '9', 'final', '[]', null);
for (const archived of [false, true]) {
  for (const token of ['éx', '日本', '🚀a']) {
    const reference = current.search(0, token, {archived});
    assert.deepEqual(reference.map(row => row.sessionId), archived ? ['140', '122'] : ['122']);
    assert.equal(reference.at(-1).match.role, 'assistant');
    assert.deepEqual(indexedText.search(0, token, {archived}), reference);
  }
}
// Verify an early iterator break leaves no locked SQLite statement before subsequent writes.
assert.equal(indexedText.search(0, 'Pl', {limit: 1}).length, 1);
turn.run(20_122, '11', 'after-break', JSON.stringify([{role: 'user', content: 'Plan after iterator break'}]), null);
assert.equal(indexedText.search(0, 'Pl', {limit: 1})[0].sessionId, '11');

console.log(JSON.stringify({node: process.version, sqlite: process.versions.sqlite, storage: folder ? 'wal' : 'memory', chats: 500, turns: 10_000, indexMs, samplesPerVariant: 25, cases, plans}, null, 2));
db.close();
