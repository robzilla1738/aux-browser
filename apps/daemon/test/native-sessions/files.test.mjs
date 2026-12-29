// Readers share one budget of main-thread time per turn of the event loop (files.mjs `pause`): work by several readers at
// once gives the loop a turn when their time together runs out, and SQLite rows are stepped with turns between them.
import assert from 'node:assert/strict';
import {appendFileSync, mkdtempSync, readdirSync, renameSync, rmSync, truncateSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';
import {eachJsonLine, foldJsonLines, keptWhileUsed, pause, rowsOf, using, whileUnchanged, withDatabase} from '../../src/native-sessions/files.mjs';

const busy = ms => { const until = performance.now() + ms; while (performance.now() < until); };
/** Whether the event loop had a turn while `work` ran: an immediate set before it has run by the time it ends. */
async function turnTaken(work) {
  let ran = false;
  setImmediate(() => { ran = true; });
  await work();
  return ran;
}

test('two readers whose work together outlasts the budget give the loop a turn, though neither alone does', async () => {
  await pause();
  assert.equal(await turnTaken(async () => {
    const reader = async () => { busy(5); await pause(); };
    await Promise.all([reader(), reader()]);
  }), true);
});

test('work inside the budget goes on in the same turn', async t => {
  // Use a fresh module clock so neither a previous reader nor a scheduler pause spends this test's budget.
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const {pause: tick} = await import('../../src/native-sessions/files.mjs?fresh-turn');
  assert.equal(await turnTaken(async () => { now += 1; await tick(); }), false);
  assert.equal(await turnTaken(async () => { now += 8; await tick(); }), true);
});

test('a query\'s rows are stepped with turns between them, and a database\'s files are read before SQLite opens it', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-ns-files-')), file = path.join(folder, 'store.db');
  try {
    const writer = new DatabaseSync(file);
    writer.exec('CREATE TABLE item (n INTEGER); WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 3000) INSERT INTO item SELECT n FROM c;');
    writer.close();
    // Each row costs a little time of its own, and rowid order needs no sort: the rows together outlast the budget
    // several times over, a step at a time.
    const {rows, turns} = await withDatabase(file, async database => {
      database.function('slow', n => { busy(0.01); return n; });
      let counted = 0, done = false;
      const tick = () => { counted++; if (!done) setImmediate(tick); };
      setImmediate(tick);
      const stepped = await rowsOf(database.prepare('SELECT slow(n) n FROM item'));
      done = true;
      return {rows: stepped.map(row => row.n), turns: counted};
    });
    assert.equal(rows.length, 3000);
    assert.equal(rows.at(-1), 3000);
    assert.ok(turns >= 3, `the loop had ${turns} turns while 3,000 rows were stepped`);
    assert.equal(await withDatabase(path.join(folder, 'missing.db'), () => 'opened'), undefined);
  } finally { rmSync(folder, {recursive: true, force: true}); }
});

test('a tool\'s WAL database is read without a file of its own being made in the tool\'s folder, and its live writes are seen', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-ns-files-')), file = path.join(folder, 'state.sqlite');
  const count = database => database.prepare('SELECT count(*) n FROM item').get().n;
  try {
    const writer = new DatabaseSync(file);
    writer.exec('PRAGMA journal_mode=WAL; CREATE TABLE item (n INTEGER); INSERT INTO item VALUES (1);');
    writer.close();
    // The tool has closed it: its folder holds the database alone, and reading leaves it so.
    assert.deepEqual(readdirSync(folder), ['state.sqlite']);
    assert.equal(await withDatabase(file, count), 1);
    assert.equal(await using(file, count), 1);
    assert.deepEqual(readdirSync(folder), ['state.sqlite']);
    // The tool opens it and writes: the shared connection's snapshot is taken anew, and the write not yet checkpointed is seen.
    const live = new DatabaseSync(file);
    live.exec('PRAGMA wal_autocheckpoint=0; INSERT INTO item VALUES (2);');
    try {
      assert.deepEqual(readdirSync(folder).sort(), ['state.sqlite', 'state.sqlite-shm', 'state.sqlite-wal']);
      assert.equal(await withDatabase(file, count), 2);
      assert.equal(await using(file, count), 2);
    } finally { live.close(); }
    // Closed again: what the tool left (its -wal and -shm stay while the shared connection still reads) is all there is.
    const left = readdirSync(folder).sort();
    assert.equal(await withDatabase(file, count), 2);
    assert.equal(await using(file, count), 2);
    assert.deepEqual(readdirSync(folder).sort(), left);
  } finally { rmSync(folder, {recursive: true, force: true}); }
});

/** Every record of `file` as a read from its start takes them. */
async function whole(file) {
  const records = [];
  await eachJsonLine(file, record => { records.push(record); });
  return records;
}
/** A fold that keeps every record with its index, and counts the times it started again. */
const keeping = starts => ({init: () => { starts.count++; return []; }, each: (records, record, index) => { records.push([index, record]); }});

test('a fold read on from its last read takes what a read from the start takes, whatever the cut: mid-line, mid-character, CRLF, U+2028', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-ns-fold-')), file = path.join(folder, 'session.jsonl');
  const lines = [{n: 1, text: 'plain'}, {n: 2, text: 'line\u2028separator\u2029inside'}, {n: 3, text: 'ünïcödé — 日本語 🎉'}, {n: 4, text: 'last'}]
    .map(record => JSON.stringify(record)).join('\r\n') + '\n\n{"n": 5}\n';
  const bytes = Buffer.from(lines);
  try {
    // U+2028 and U+2029 are characters inside a JSON string, not line breaks: the record is whole.
    writeFileSync(file, bytes);
    assert.equal((await whole(file)).length, 5);
    assert.equal((await whole(file))[1].text, 'line\u2028separator\u2029inside');
    for (let cut = 1; cut < bytes.length; cut += 3) {
      const starts = {count: 0}, fold = keeping(starts);
      writeFileSync(file, bytes.subarray(0, cut));
      const first = await foldJsonLines(file, undefined, fold);
      assert.deepEqual(first.value.map(([, record]) => record), await whole(file), `cut at ${cut}`);
      appendFileSync(file, bytes.subarray(cut));
      const next = await foldJsonLines(file, first, fold);
      assert.deepEqual(next.value, (await whole(file)).map((record, index) => [index, record]), `read on from ${cut}`);
    }
  } finally { rmSync(folder, {recursive: true, force: true}); }
});

test('a fold starts again when the file is cut short, replaced by another, or rewritten under the same size', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-ns-fold-')), file = path.join(folder, 'session.jsonl');
  const line = n => `${JSON.stringify({n})}\n`, starts = {count: 0}, fold = keeping(starts);
  const check = async (held, label) => {
    const next = await foldJsonLines(file, held, fold);
    assert.deepEqual(next.value.map(([, record]) => record), await whole(file), label);
    return next;
  };
  try {
    writeFileSync(file, line(1) + line(2) + line(3));
    let held = await check(undefined, 'first');
    held = await check(held, 'nothing added');
    assert.equal(starts.count, 1, 'nothing added: read on');
    truncateSync(file, line(1).length);
    held = await check(held, 'cut short');
    assert.equal(starts.count, 2);
    writeFileSync(`${file}.new`, line(7) + line(8));
    renameSync(`${file}.new`, file);
    appendFileSync(file, line(9));
    held = await check(held, 'replaced');
    assert.equal(starts.count, 3);
    // The same bytes count, other bytes before the mark: the edge no longer matches.
    writeFileSync(file, line(4) + line(5) + line(6));
    held = await check(held, 'rewritten in place');
    assert.equal(starts.count, 4);
    appendFileSync(file, line(10));
    await check(held, 'grown again');
    assert.equal(starts.count, 4);
  } finally { rmSync(folder, {recursive: true, force: true}); }
});

test('a value is kept while it is asked for and goes once it isn\'t', async () => {
  const kept = keptWhileUsed(60);
  kept.set('a', 1);
  for (let i = 0; i < 4; i++) {
    await sleep(30);
    assert.equal(kept.get('a'), 1, 'each ask keeps it longer');
  }
  await sleep(120);
  assert.equal(kept.get('a'), undefined);
  assert.equal(kept.size, 0);
});

test('a value computed from a file is computed again only once the file changes', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-ns-files-')), file = path.join(folder, 'index.jsonl');
  let computed = 0;
  const count = () => whileUnchanged(file, () => ++computed);
  try {
    writeFileSync(file, 'a\n');
    assert.deepEqual([await count(), await count()], [1, 1]);
    appendFileSync(file, 'b\n');
    assert.equal(await count(), 2);
    utimesSync(file, new Date(), new Date(Date.now() + 5000));
    assert.equal(await count(), 3, 'a write that keeps the size still counts');
  } finally { rmSync(folder, {recursive: true, force: true}); }
});

test('a shared connection is kept while its database is the same file and opened anew when it is replaced or a read fails', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-ns-files-')), file = path.join(folder, 'state.sqlite');
  const make = (target, n) => { const db = new DatabaseSync(target); db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE item (n INTEGER); INSERT INTO item VALUES (${n});`); return db; };
  const value = database => database.prepare('SELECT n FROM item').get().n;
  try {
    const live = make(file, 1);
    const first = await using(file, database => database);
    assert.equal(await using(file, value), 1);
    live.exec('UPDATE item SET n = 2');
    assert.equal(await using(file, value), 2, 'a write to the same file is seen on the same connection');
    assert.equal(await using(file, database => database), first);
    live.close();
    // Replaced: another file under the same name.
    make(`${file}.new`, 3).close();
    renameSync(`${file}.new`, file);
    for (const suffix of ['-wal', '-shm']) rmSync(`${file}${suffix}`, {force: true});
    assert.equal(await using(file, value), 3);
    const second = await using(file, database => database);
    assert.notEqual(second, first);
    await assert.rejects(using(file, () => { throw Error('read failed'); }), /read failed/);
    assert.notEqual(await using(file, database => database), second, 'a failed read opens it anew');
  } finally { rmSync(folder, {recursive: true, force: true}); }
});
