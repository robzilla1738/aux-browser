// Differential equivalence and O(N) scaling tests for transcripts.mjs `pageTurns` and single-stringify `appendWithSize`.
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {create, mergeHistorySegments} from './stores/transcripts.mjs';

const endOf = rows => Number(rows.at(-1).id) + rows.at(-1).jsonlReadSize;
const referenceStartsTurn = (rows, at, fromStart) => {
  const role = rows[at].msg?.role, previous = rows[at - 1]?.msg?.role;
  if (role === 'user-message-metadata') return true;
  return role === 'user' && (at > 0 ? previous !== 'user-message-metadata' : fromStart);
};
/** Exact 734 reference `pageTurns` implementation used as the differential oracle. */
async function referencePageTurns(pageRows, session, {before, minTurns, maxBytes, ceilingBytes}) {
  let rows = [], identity, cursor = before, fromStart = false;
  for (;;) {
    const page = await pageRows(session, {before: cursor, maxBytes});
    identity = identity === undefined || identity === page.identity ? page.identity : `${identity}|${page.identity}`;
    rows = [...page.rows, ...rows];
    cursor = page.nextBefore;
    fromStart = cursor === undefined;
    if (fromStart) break;
    if (!rows.length) continue;
    const starts = rows.flatMap((_, at) => (referenceStartsTurn(rows, at, false) ? [at] : [])), read = endOf(rows) - Number(rows[0].id);
    if (starts.length && (read > ceilingBytes || (starts.length >= minTurns && read > maxBytes))) break;
  }
  if (!rows.length) return {identity, rows};
  const last = endOf(rows), bytesFrom = at => last - Number(rows[at].id);
  const starts = rows.flatMap((_, at) => (referenceStartsTurn(rows, at, fromStart) ? [at] : []));
  if (fromStart && starts[0] !== 0) starts.unshift(0);
  let cut = starts.at(-1) ?? 0;
  for (let index = starts.length - 1, turns = 1; index >= 0; index--, turns++) {
    const at = starts[index], size = bytesFrom(at);
    if (turns > 1 && (turns <= minTurns ? size > ceilingBytes : size > maxBytes)) break;
    cut = at;
  }
  const kept = rows.slice(cut);
  return {identity, rows: kept, ...(cut > 0 || !fromStart ? {nextBefore: Number(kept[0].id)} : {})};
}

function makeStore(dir = '') {
  const Store = create({
    stateDb: () => null,
    stores: {
      transcripts: {
        logger: {warn() {}},
        sessionMessagesJsonlPath: folder => path.join(folder, 'messages.jsonl'),
        resolveSessionMessageDir: () => dir,
        auxBrokerBoundary: () => ({sync: work => work()}),
      },
    },
  });
  return new Store(0);
}

/** Deterministic PRNG so differential cases are reproducible. */
function prng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

test('pageTurns matches the 734 reference across chunk boundaries, empty corrupt chunks, rewrites, and ceiling rules', async () => {
  const store = makeStore();
  const runCase = async (pages, options, label) => {
    const serve = () => {
      const byCursor = new Map(pages.map(entry => [entry.before, entry.result]));
      return async (_session, {before}) => {
        if (!byCursor.has(before)) throw new Error(`unexpected cursor ${before} in ${label}`);
        return byCursor.get(before);
      };
    };
    const expected = await referencePageTurns(serve(), {}, options);
    store.pageRows = serve();
    const actual = await store.pageTurns({}, options);
    assert.deepEqual(actual, expected, label);
  };

  // 1. user-message-metadata at end of older chunk paired with user at start of newer chunk.
  await runCase([
    {before: undefined, result: {identity: 'id1', nextBefore: 1000, rows: [
      {id: '1000', jsonlReadSize: 500, msg: {role: 'user'}},
      {id: '1500', jsonlReadSize: 500, msg: {role: 'assistant'}},
    ]}},
    {before: 1000, result: {identity: 'id1', nextBefore: 400, rows: [
      {id: '400', jsonlReadSize: 300, msg: {role: 'assistant'}},
      {id: '700', jsonlReadSize: 300, msg: {role: 'user-message-metadata'}},
    ]}},
    {before: 400, result: {identity: 'id1', rows: [
      {id: '0', jsonlReadSize: 400, msg: {role: 'user'}},
    ]}},
  ], {minTurns: 1, maxBytes: 800, ceilingBytes: 1500}, 'metadata/user split across chunk boundary');

  // 2. Empty chunks of unreadable lines between, before, and after valid rows + concurrent rewrite identity.
  await runCase([
    {before: undefined, result: {identity: 'id1', nextBefore: 3000, rows: []}},
    {before: 3000, result: {identity: 'id2', nextBefore: 2000, rows: [
      {id: '2000', jsonlReadSize: 500, msg: {role: 'user'}},
      {id: '2500', jsonlReadSize: 500, msg: {role: 'assistant'}},
    ]}},
    {before: 2000, result: {identity: 'id2', nextBefore: 1000, rows: []}},
    {before: 1000, result: {identity: 'id3', rows: [
      {id: '0', jsonlReadSize: 500, msg: {role: 'user-message-metadata'}},
      {id: '500', jsonlReadSize: 500, msg: {role: 'user'}},
    ]}},
  ], {minTurns: 2, maxBytes: 1200, ceilingBytes: 5000}, 'empty chunks + concurrent rewrite identities');

  // 3. All-empty transcript.
  await runCase([
    {before: undefined, result: {identity: 'empty', rows: []}},
  ], {minTurns: 20, maxBytes: 192 * 1024, ceilingBytes: 16 * 1024 * 1024}, 'all-empty transcript');

  // 4. Single huge newest turn exceeding ceilingBytes stays whole.
  await runCase([
    {before: undefined, result: {identity: 'id1', nextBefore: 20000, rows: [
      {id: '20000', jsonlReadSize: 10000, msg: {role: 'toolResult'}},
      {id: '30000', jsonlReadSize: 10000, msg: {role: 'assistant'}},
    ]}},
    {before: 20000, result: {identity: 'id1', nextBefore: 5000, rows: [
      {id: '5000', jsonlReadSize: 5000, msg: {role: 'user'}},
      {id: '10000', jsonlReadSize: 10000, msg: {role: 'toolResult'}},
    ]}},
    {before: 5000, result: {identity: 'id1', rows: [
      {id: '0', jsonlReadSize: 5000, msg: {role: 'user'}},
    ]}},
  ], {minTurns: 3, maxBytes: 10000, ceilingBytes: 15000}, 'single huge newest turn > ceilingBytes');

  // 5. Randomized differential fuzzing over 120 multi-chunk transcripts and cursor walks.
  const rand = prng(0x5eed1234);
  const roles = ['user', 'user-message-metadata', 'assistant', 'toolResult', 'turn-lifecycle', undefined];
  for (let trial = 0; trial < 120; trial++) {
    const chunkCount = 1 + Math.floor(rand() * 8);
    let offset = 0;
    const chunks = [];
    for (let c = 0; c < chunkCount; c++) {
      const len = rand() < 0.15 ? 0 : 1 + Math.floor(rand() * 12);
      const startOffset = offset;
      const rows = [];
      for (let i = 0; i < len; i++) {
        const size = 200 + Math.floor(rand() * 3000);
        const role = roles[Math.floor(rand() * roles.length)];
        rows.push({id: String(offset), jsonlReadSize: size, msg: role === undefined ? {} : {role}});
        offset += size;
      }
      if (len === 0) offset += 1000;
      const identity = rand() < 0.1 ? `id-${c}` : 'id-0';
      chunks.push({startOffset, endOffset: offset, rows, identity});
    }
    const pageRows = async (_session, {before}) => {
      const targetEnd = before ?? offset;
      let idx = chunks.findIndex(chunk => chunk.endOffset === targetEnd);
      if (idx < 0) idx = chunks.findLastIndex(chunk => chunk.startOffset < targetEnd);
      if (idx < 0) return {identity: 'empty', rows: []};
      const chunk = chunks[idx];
      const rows = chunk.rows.filter(row => Number(row.id) < targetEnd);
      return {identity: chunk.identity, rows, ...(idx > 0 ? {nextBefore: chunk.startOffset} : {})};
    };
    const minTurns = 1 + Math.floor(rand() * 6);
    const maxBytes = 1000 + Math.floor(rand() * 8000);
    const ceilingBytes = maxBytes + Math.floor(rand() * 12000);
    let cursor;
    for (let step = 0; step < 20; step++) {
      const options = {before: cursor, minTurns, maxBytes, ceilingBytes};
      const expected = await referencePageTurns(pageRows, {}, options);
      store.pageRows = pageRows;
      const actual = await store.pageTurns({}, options);
      assert.deepEqual(actual, expected, `fuzz trial ${trial} step ${step}`);
      cursor = actual.nextBefore;
      if (cursor === undefined) break;
    }
  }
});

test('pageTurns scales linearly O(N) in role-property reads across 1,024 / 2,048 / 4,096 rows', async () => {
  const counts = [];
  for (const n of [1024, 2048, 4096]) {
    const store = makeStore();
    let roleReads = 0;
    const rows = Array.from({length: n}, (_, i) => {
      const role = i === 0 ? 'user' : i % 2 === 1 ? 'assistant' : 'toolResult';
      return {
        id: String(i * 12_000),
        jsonlReadSize: 12_000,
        msg: {get role() { roleReads++; return role; }},
      };
    });
    store.pageRows = async (_session, {before, maxBytes}) => {
      const endIndex = before === undefined ? rows.length : Math.floor(before / 12_000);
      const count = Math.max(1, Math.floor(maxBytes / 12_000));
      const startIndex = Math.max(0, endIndex - count);
      return {identity: 'id1', rows: rows.slice(startIndex, endIndex), ...(startIndex > 0 ? {nextBefore: startIndex * 12_000} : {})};
    };
    const page = await store.pageTurns({}, {minTurns: 20, maxBytes: 192 * 1024, ceilingBytes: 16 * 1024 * 1024});
    assert.equal(page.rows.length, n);
    assert.equal(page.nextBefore, undefined);
    assert.equal(roleReads, n, `expected exactly 1 role read per row for n=${n}, got ${roleReads}`);
    counts.push(roleReads);
  }
  assert.equal(counts[1] / counts[0], 2);
  assert.equal(counts[2] / counts[0], 4);
});

test('appendWithSize encodes a message once and append remains string-compatible', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-transcript-append-'));
  try {
    const store = makeStore(folder), session = {id: 's1', createdAt: new Date()};
    let stringifyCalls = 0;
    const msg1 = {
      toJSON() {
        stringifyCalls++;
        return {role: 'user', content: 'Héllo 🦉', timestamp: 1};
      },
    };
    const first = store.appendWithSize(session, msg1);
    assert.equal(stringifyCalls, 1, 'appendWithSize calls JSON.stringify once');
    assert.equal(first.id, '0');
    assert.equal(first.jsonlReadSize, Buffer.byteLength(`${JSON.stringify({role: 'user', content: 'Héllo 🦉', timestamp: 1})}\n`));

    let stringifyCalls2 = 0;
    const msg2 = {
      toJSON() {
        stringifyCalls2++;
        return {role: 'assistant', content: [{type: 'text', text: 'Done'}], timestamp: 2};
      },
    };
    const secondId = store.append(session, msg2);
    assert.equal(stringifyCalls2, 1, 'append calls JSON.stringify once');
    assert.equal(secondId, String(first.jsonlReadSize));

    const rows = await store.listRows(session);
    assert.equal(rows.length, 2);
    assert.deepEqual([rows[0].id, rows[0].jsonlReadSize], [first.id, first.jsonlReadSize]);
    assert.equal(rows[1].id, secondId);
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
});

test('listRows caches unchanged transcripts safely and invalidates on append, rewrite, external edit, and unlink', async () => {
  const {unlinkSync, writeFileSync} = await import('node:fs');
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-transcript-cache-'));
  try {
    const Store = create({
      stateDb: () => ({$client: {prepare: () => ({all: () => []})}}),
      stores: {transcripts: {
        resolveSessionMessageDir: () => folder,
        sessionMessagesJsonlPath: dir => path.join(dir, 'messages.jsonl'),
        auxBrokerBoundary: () => ({sync: work => work()}),
        logger: {warn() {}},
      }},
    });
    const store = new Store(0), session = {id: 'cached-s1', createdAt: new Date()};
    const file = path.join(folder, 'messages.jsonl');
    store.appendWithSize(session, {role: 'user', content: 'first', timestamp: 1});
    const r1 = await store.listRows(session);
    const r2 = await store.listRows(session);
    assert.equal(r1.length, 1);
    assert.deepEqual(r2, r1);
    // Cache returns shallow array copies so caller mutation cannot poison subsequent reads.
    r1.push({id: 'fake', jsonlReadSize: 1, msg: {role: 'user', content: 'poison'}});
    assert.equal((await store.listRows(session)).length, 1);
    // Cache hit reuses parsed row objects when the file stamp is unchanged.
    assert.strictEqual((await store.listRows(session))[0], r2[0]);

    // appendWithSize invalidates immediately.
    store.appendWithSize(session, {role: 'assistant', content: 'second', timestamp: 2});
    const afterAppend = await store.listRows(session);
    assert.equal(afterAppend.length, 2);
    assert.equal(afterAppend[1].msg.content, 'second');

    // rewrite invalidates immediately.
    await store.rewrite(session, [{id: '0', msg: {role: 'user', content: 'rewritten', timestamp: 3}}]);
    const afterRewrite = await store.listRows(session);
    assert.equal(afterRewrite.length, 1);
    assert.equal(afterRewrite[0].msg.content, 'rewritten');

    // External modification on disk (new content) invalidates via stat stamp.
    writeFileSync(file, `${JSON.stringify({role: 'user', content: 'external-edit-xyz', timestamp: 4})}\n`);
    const afterExternal = await store.listRows(session);
    assert.equal(afterExternal.length, 1);
    assert.equal(afterExternal[0].msg.content, 'external-edit-xyz');

    // Unlink invalidates cleanly and returns [].
    unlinkSync(file);
    assert.deepEqual(await store.listRows(session), []);
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
});

test('a rewrite writes a megabyte of lines at a time the very bytes and offsets the whole-text write gave', async () => {
  const {readFileSync} = await import('node:fs');
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-transcript-rewrite-'));
  try {
    const Store = create({
      stateDb: () => ({$client: {prepare: () => ({all: () => []})}}),
      stores: {transcripts: {
        resolveSessionMessageDir: (_accountId, session) => path.join(folder, session.id),
        sessionMessagesJsonlPath: dir => path.join(dir, 'messages.jsonl'),
        auxBrokerBoundary: () => ({sync: work => work()}),
        logger: {warn() {}},
      }},
    });
    const store = new Store(0);
    // The whole-text write, as the oracle: every line joined, then written once.
    const whole = rows => {
      let offset = 0;
      const offsets = new Map(), text = rows.map(row => {
        const line = `${JSON.stringify(row.msg)}\n`;
        offsets.set(row.id, String(offset));
        offset += Buffer.byteLength(line);
        return line;
      }).join('');
      return {bytes: Buffer.from(text), offsets};
    };
    const texts = ['', 'a', 'Grüße, señor', '日本語のテキスト', '🦉🦉 astral', 'lone \ud800 surrogate', 'quotes " and \\ and \n newlines', 'x'.repeat(400_000), '🦉'.repeat(300_000)];
    for (const count of [0, 1, 3, 7, 12]) {
      for (const [at, text] of texts.entries()) {
        const session = {id: `rewrite-${count}-${at}`, createdAt: new Date()};
        const rows = Array.from({length: count}, (_, row) => ({id: row % 2 ? `new:${row}` : String(row * 7), msg: {role: 'user', content: text.repeat(row % 3 + 1), timestamp: row}}));
        const expected = whole(rows), offsets = await store.rewrite(session, rows);
        assert.ok(readFileSync(path.join(folder, session.id, 'messages.jsonl')).equals(expected.bytes), `${count} rows of text ${at}`);
        assert.deepEqual(offsets, expected.offsets);
        const written = store.rewriteWithRows(session, rows);
        assert.deepEqual(written, await store.listRows(session));
      }
    }
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
});

test('appendRows writes many rows at once, onto the transcript as it was read, and a live chat\'s parsed copy takes them', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-transcript-append-rows-'));
  try {
    const store = makeStore(folder), session = {id: 'rows-s1', createdAt: new Date()};
    const empty = store.fileStamp(session);
    assert.deepEqual(store.appendRows(session, [{role: 'user', content: 'Grüße 🦉', timestamp: 1}], {stamp: empty}).map(row => row.id), ['0']);
    const read = await store.listRows(session), stamp = store.fileStamp(session);
    const messages = [{role: 'assistant', content: [{type: 'text', text: '日本語'}], timestamp: 2}, {role: 'user', content: 'Next', timestamp: 3}];
    const rows = store.appendRows(session, messages, {stamp});
    assert.deepEqual(rows.map(row => [row.id, row.jsonlReadSize, row.msg]), messages.reduce((list, msg) => {
      const at = list.length ? Number(list.at(-1)[0]) + list.at(-1)[1] : read[0].jsonlReadSize;
      return [...list, [String(at), Buffer.byteLength(`${JSON.stringify(msg)}\n`), msg]];
    }, []));
    // The copy kept the rows it had and took the new ones as a fresh parse of the file gives them, not the caller's objects.
    const after = await store.listRows(session);
    assert.strictEqual(after[0], read[0]);
    assert.notStrictEqual(after[1].msg, messages[0]);
    assert.deepEqual(after, await makeStore(folder).listRows(session));
    // Onto a transcript that moved since its stamp, nothing is written.
    assert.equal(store.appendRows(session, [{role: 'user', content: 'late', timestamp: 4}], {stamp}), undefined);
    assert.equal((await store.listRows(session)).length, 3);
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
});

test('appendRows after a torn last line leaves the parsed copy, which a parse of the file would no longer match', async () => {
  const {appendFileSync} = await import('node:fs');
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-transcript-torn-'));
  try {
    const store = makeStore(folder), session = {id: 'torn-s1', createdAt: new Date()};
    store.appendRows(session, [{role: 'user', content: 'first', timestamp: 1}]);
    // A write cut short: the line is left out of a read, and the next line written joins it.
    appendFileSync(path.join(folder, 'messages.jsonl'), '{"role":"assistant","cont');
    assert.equal((await store.listRows(session)).length, 1);
    store.appendRows(session, [{role: 'user', content: 'second', timestamp: 2}], {stamp: store.fileStamp(session)});
    assert.deepEqual(await store.listRows(session), await makeStore(folder).listRows(session));
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
});

test('listRows keeps parsed transcripts by the heap they hold, and lets one go once it is not read for two minutes', async t => {
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-transcript-cache-heap-'));
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-10T12:00:00Z')});
  try {
    const Store = create({stateDb: () => null, stores: {transcripts: {logger: {warn() {}}, sessionMessagesJsonlPath: dir => path.join(dir, 'messages.jsonl'),
      resolveSessionMessageDir: (_accountId, session) => path.join(folder, session.id), auxBrokerBoundary: () => ({sync: work => work()})}}});
    const store = new Store(0);
    const chat = (id, text, count) => {
      const session = {id, createdAt: new Date()};
      store.appendRows(session, Array.from({length: count}, (_, at) => ({role: 'user', content: text, timestamp: at})));
      return session;
    };
    // 9 M characters of one-byte text are kept; as many past Latin-1 hold twice the heap, past 16 MiB, and are not.
    const narrow = chat('narrow', 'a'.repeat(1_000_000), 9), wide = chat('wide', 'Ā'.repeat(1_000_000), 9);
    const kept = await store.listRows(narrow), notKept = await store.listRows(wide);
    assert.strictEqual((await store.listRows(narrow))[0], kept[0]);
    assert.notStrictEqual((await store.listRows(wide))[0], notKept[0]);
    // Read again before the two minutes are up, it stays; then it goes once a whole two minutes pass with no read.
    t.mock.timers.tick(119_000);
    assert.strictEqual((await store.listRows(narrow))[0], kept[0]);
    t.mock.timers.tick(119_000);
    assert.strictEqual((await store.listRows(narrow))[0], kept[0]);
    t.mock.timers.tick(120_000);
    const again = await store.listRows(narrow);
    assert.notStrictEqual(again[0], kept[0]);
    assert.deepEqual(again, kept);
    // A one-off read takes the kept copy without counting as a use, and keeps none of its own.
    const small = chat('small', 'b', 3), once = await store.listRows(small, {keep: false});
    assert.notStrictEqual((await store.listRows(small, {keep: false}))[0], once[0]);
    assert.deepEqual(await store.listRows(small), once);
    t.mock.timers.tick(60_000);
    assert.strictEqual((await store.listRows(narrow, {keep: false}))[0], again[0]);
    t.mock.timers.tick(60_000);
    assert.notStrictEqual((await store.listRows(narrow))[0], again[0], 'a one-off read kept nothing alive');
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
});

test('detached ThreadHistoryGap jumpToWindow (by messageId & turnOrdinal), readGap, and mergeHistorySegments on a 500-turn transcript', async () => {
  const {statSync} = await import('node:fs');
  const {performance} = await import('node:perf_hooks');
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-transcript-gap-500-'));
  try {
    const store = makeStore(folder), session = {id: 's-500', createdAt: new Date()};
    const turnIds = [];
    const payload = 'x'.repeat(2500);
    for (let t = 0; t < 500; t++) {
      const meta = store.appendWithSize(session, {role: 'user-message-metadata', turn: t, timestamp: t * 1000});
      const user = store.appendWithSize(session, {role: 'user', content: `Turn ${t} prompt ${payload.slice(0, 600)}`, timestamp: t * 1000 + 1});
      const asst = store.appendWithSize(session, {role: 'assistant', content: [{type: 'text', text: `Turn ${t} answer ${payload}`}], timestamp: t * 1000 + 2});
      const tool = store.appendWithSize(session, {role: 'toolResult', content: `Turn ${t} output ${payload}`, timestamp: t * 1000 + 3});
      turnIds.push({turn: t, metaId: meta.id, userId: user.id, asstId: asst.id, toolId: tool.id});
    }
    const totalSize = statSync(path.join(folder, 'messages.jsonl')).size;
    assert.ok(totalSize > 2_500_000, `expected multi-MB 500-turn transcript, got ${totalSize} bytes`);

    // Simulate tail already loaded by initial pageTurns (last 20 turns).
    const tailPage = await store.pageTurns(session, {minTurns: 20, maxBytes: 192 * 1024, ceilingBytes: 2 * 1024 * 1024});
    const loadedBefore = Number(tailPage.rows[0].id);
    assert.ok(loadedBefore > 0);

    // 1. Jump directly to turn 50's assistant message (citation / Cmd+F jump) -> detached window with O(window) pread!
    const tJump0 = performance.now();
    const jump = await store.jumpToWindow(session, {
      messageId: turnIds[50].asstId,
      beforeTurns: 2,
      afterTurns: 2,
      maxBytes: 192 * 1024,
      loadedBefore,
    });
    const jumpMs = performance.now() - tJump0;
    assert.equal(jump.found, true);
    assert.equal(jump.targetId, turnIds[50].asstId);
    assert.equal(jump.detached, true, 'window around turn 50 is detached from tail window');
    assert.ok(jump.gap.before && jump.gap.before.startOffset === 0 && jump.gap.before.endOffset === jump.startOffset);
    assert.ok(jump.gap.toLoaded && jump.gap.toLoaded.startOffset === jump.endOffset && jump.gap.toLoaded.endOffset === loadedBefore);
    // Whole turns preserved: first row is user-message-metadata of turn 48, last row is toolResult of turn 52!
    assert.equal(jump.rows[0].id, turnIds[48].metaId, 'starts cleanly on turn 48 metadata boundary');
    assert.equal(jump.rows.at(-1).id, turnIds[52].toolId, 'ends cleanly on turn 52 final row');
    assert.equal(jump.rows.length, 5 * 4, 'exact 5 whole turns (2 before + target + 2 after)');
    assert.ok(jumpMs < 250, `expected fast pread jump, took ${jumpMs.toFixed(1)}ms`);

    // 2. Jump by 0-based turnOrdinal = 123 (metadata-prefixed turn).
    const tOrd0 = performance.now();
    const ordJump = await store.jumpToWindow(session, {
      turnOrdinal: 123,
      beforeTurns: 1,
      afterTurns: 1,
      maxBytes: 192 * 1024,
      loadedBefore,
    });
    const ordMs = performance.now() - tOrd0;
    assert.equal(ordJump.found, true);
    assert.equal(ordJump.targetId, turnIds[123].metaId);
    assert.equal(ordJump.rows[0].id, turnIds[122].metaId);
    assert.equal(ordJump.rows.at(-1).id, turnIds[124].toolId);

    // 3. Incrementally expand a gap seam between turn 52 and turn 60 in both forward & backward directions until closed.
    const gapStart = Number(turnIds[53].metaId);
    const gapEnd = Number(turnIds[60].metaId);
    const forwardCollected = [];
    let cursorAfter = gapStart;
    for (let step = 0; step < 20; step++) {
      const chunk = await store.readGap(session, {afterOffset: cursorAfter, beforeOffset: gapEnd, direction: 'forward', minTurns: 2, maxBytes: 16 * 1024});
      assert.ok(chunk.rows.length > 0);
      assert.equal(chunk.rows[0].msg.role, 'user-message-metadata', 'forward readGap starts on whole turn');
      assert.equal(chunk.rows.at(-1).msg.role, 'toolResult', 'forward readGap ends on whole turn');
      forwardCollected.push(...chunk.rows);
      if (chunk.closed) break;
      cursorAfter = chunk.remainingGap.startOffset;
    }
    assert.equal(forwardCollected.length, 7 * 4, 'forward readGap covered turns 53..59 with zero misses or duplicates');
    assert.equal(forwardCollected[0].id, turnIds[53].metaId);
    assert.equal(forwardCollected.at(-1).id, turnIds[59].toolId);

    const backwardCollected = [];
    let cursorBefore = gapEnd;
    for (let step = 0; step < 20; step++) {
      const chunk = await store.readGap(session, {afterOffset: gapStart, beforeOffset: cursorBefore, direction: 'backward', minTurns: 2, maxBytes: 16 * 1024});
      assert.ok(chunk.rows.length > 0);
      backwardCollected.unshift(...chunk.rows);
      if (chunk.closed) break;
      cursorBefore = chunk.remainingGap.endOffset;
    }
    assert.deepEqual(backwardCollected.map(r => r.id), forwardCollected.map(r => r.id), 'backward readGap yields identical rows');

    // 4. mergeHistorySegments returns an ordered timeline of `{kind: 'rows'}` and `{kind: 'gap'}` items, deduplicating overlaps.
    const mergedOpen = mergeHistorySegments([
      {rows: jump.rows, startOffset: jump.startOffset, endOffset: jump.endOffset},
      {rows: tailPage.rows, startOffset: Number(tailPage.rows[0].id), endOffset: totalSize},
    ]);
    const openGaps = mergedOpen.filter(item => item.kind === 'gap');
    assert.equal(openGaps.length, 1);
    assert.equal(openGaps[0].startOffset, jump.endOffset);
    assert.equal(openGaps[0].endOffset, loadedBefore);

    // Adjacent segment bridges part of the gap without duplicating overlapping rows.
    const mergedPartial = mergeHistorySegments([
      {rows: jump.rows},
      {rows: [...jump.rows.slice(-4), ...forwardCollected]},
      {rows: tailPage.rows},
    ]);
    const partialGaps = mergedPartial.filter(item => item.kind === 'gap');
    const partialRows = mergedPartial.filter(item => item.kind === 'rows');
    assert.equal(partialGaps.length, 1);
    assert.equal(partialGaps[0].startOffset, gapEnd);
    assert.equal(partialGaps[0].endOffset, loadedBefore);
    assert.equal(partialRows.length, 2, 'contiguous segments merged into one');
    assert.equal(partialRows[0].rows.length, (5 + 7) * 4, 'overlapping rows deduplicated cleanly');

    console.log(`[bench:transcript-gap 500-turn ${(totalSize / 1024 / 1024).toFixed(2)}MB] jumpToWindow(messageId)=${jumpMs.toFixed(2)}ms, jumpToWindow(turnOrdinal=123)=${ordMs.toFixed(2)}ms`);
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
});
