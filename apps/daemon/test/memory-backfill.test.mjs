import assert from 'node:assert/strict';
import {appendFileSync, mkdirSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon(), {daemon} = server.running;
after(() => server.close());
const {createMemoryBackfill} = await import(new URL('../src/startup/memory-backfill.ts', import.meta.url).href);
const database = daemon.data.stateSqlite(0), history = path.join(daemon.data.paths.accountRoot(0), 'memory-private', '.history.jsonl');
const chat = await (await server.running.api()).core.createCallerFactory((await server.running.api()).router)({honoCtx: undefined, clientKind: 'chromium'}).sessions.create({accountId: 0, title: 'Backfill'});
for (const [id, offset] of [[11, 0], [12, 500]]) database.prepare(`INSERT INTO session_turns (id, session_id, user_message, token_usage, started_at, last_message_timestamp, jsonl_read_offset, jsonl_read_size)
  VALUES (?, ?, '{}', '{}', 1, 1, ?, 10)`).run(id, chat.id, offset);
const record = (id, turn, summary = `Remembered ${id}.`, extra = {}) => JSON.stringify({id, type: 'extraction', status: 'success', trigger: 'session_completed', sessionId: chat.id,
  sessionRunId: turn, result: {summary}, changes: [{path: 'memory/notes.md', addedLines: 1, removedLines: 0}], ...extra});
const links = () => database.prepare('SELECT session_turn_id AS turn, history_entry_id AS entry, summary FROM session_turn_memory_extractions ORDER BY session_turn_id').all().map(row => ({...row}));
const cursors = () => ({...database.prepare('SELECT jsonl_read_offset AS forward, backfill_offset AS backward FROM memory_history_projection_state WHERE id = 1').get()});

test('backward: linkable extractions are linked, the rest left out, and the cursor reaches 0', async () => {
  mkdirSync(path.dirname(history), {recursive: true});
  writeFileSync(history, [record('h1', 11), record('h2', 99), record('h3', 12, '  NONE '), JSON.stringify({id: 'x', type: 'note', sessionRunId: 11}), 'not json "sessionRunId": 1', record('h4', 12)].join('\n') + '\n');
  const size = statSync(history).size;
  database.prepare('UPDATE memory_history_projection_state SET jsonl_read_offset = ?, backfill_offset = ? WHERE id = 1').run(size, size);
  const backfill = createMemoryBackfill(daemon), told = [];
  const off = daemon.bus.on('memory:extraction-completed', ({data}) => told.push(data));
  const batch = await backfill.backward(0, size);
  assert.deepEqual([batch.fromOffset, batch.nextOffset, batch.entries.map(entry => entry.id)], [size, 0, ['h4', 'x', 'h3', 'h2', 'h1']]);
  assert.deepEqual([...backfill.commit(0, batch)], [chat.id]);
  assert.deepEqual(links(), [{turn: 11, entry: 'h1', summary: 'Remembered h1.'}, {turn: 12, entry: 'h4', summary: 'Remembered h4.'}]);
  assert.deepEqual(cursors(), {forward: size, backward: 0});
  assert.throws(() => backfill.commit(0, batch), /Memory history backfill cursor changed before batch commit/);
  off?.();
});

test('forward: complete lines only, a later entry replaces the link, and the cursor moves line by line', async () => {
  const backfill = createMemoryBackfill(daemon), before = cursors().forward;
  appendFileSync(history, `${record('h5', 11, 'Newer.')}\n${record('h6', 12).slice(0, 20)}`);
  const chats = await backfill.forward(0, new AbortController().signal);
  assert.deepEqual([...chats], [chat.id]);
  assert.deepEqual(links()[0], {turn: 11, entry: 'h5', summary: 'Newer.'});
  assert.equal(cursors().forward, before + Buffer.byteLength(record('h5', 11, 'Newer.')) + 1, 'the partial line waits');
});
