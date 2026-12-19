import assert from 'node:assert/strict';
import {test} from 'node:test';
import {MAX_DIRECT_FRAME} from '../src/remote/direct-peer.ts';
import {startTestDaemon} from './helpers.mjs';

const NOW = 1795480000;
const options = {accountId: 0, archived: 'exclude', limit: 100, pinnedFirst: true};

async function withChatList(t) {
  const server = await startTestDaemon();
  t.after(() => server.close());
  await server.running.daemon.whenRecovered(0);
  const api = await server.running.api(), db = server.running.daemon.data.stateSqlite(0);
  const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const put = db.prepare(`INSERT INTO sessions (id, title, cwd, trigger, status, pinned_at, archived_at, parent_id, tool_state, suspension,
    model, harness_id, permission_mode, context_window, created_at, updated_at, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const turn = db.prepare(`INSERT INTO session_turns (session_id, user_message, final_assistant_message, trailing_messages, token_usage,
    started_at, last_message_timestamp, jsonl_read_offset, jsonl_read_size, turn_id) VALUES (?, ?, ?, ?, '{}', ?, ?, 0, 1, ?)`);
  const add = ({id, title = id, status = 'idle', pinned = false, archived = false, parent = null, trigger = {type: 'user'}, toolState = {},
    suspension = null, at = NOW, final = [{content: 'A normal reply'}], question = [], trailing = []}) => {
    put.run(id, title, server.home, JSON.stringify(trigger), status, pinned ? NOW : null, archived ? NOW : null, parent,
      JSON.stringify(toolState), suspension ? JSON.stringify(suspension) : null, '{"provider":"anthropic","modelId":"sonnet"}', 'v1', 'guard',
      '{"usedTokens":300,"totalTokens":4000}', at - 100, at + 2, at);
    if (final) turn.run(id, JSON.stringify(question), JSON.stringify(final), JSON.stringify(trailing), at, at + 2, `turn-${id}`);
  };
  return {db, add, list: (input = {}) => caller.sessions.listPreviewItems({...options, ...input}),
    sessions: (input = {}) => caller.sessions.list({accountId: 0, limit: 100, ...input})};
}

test('compact chat previews retain state, sorting, search and snippets without the latest turn payload', async t => {
  const {add, list, sessions} = await withChatList(t);
  add({id: 'pinned', pinned: true, at: NOW - 300, trigger: {type: 'agent', source: 'code'}, toolState: {subagent: {subagents: {child: {name: 'worker'}}}},
    final: [{content: 'An earlier reply'}, {content: [{type: 'thinking', text: 'hidden'}, {type: 'text', text: 'One '}, {type: 'text', text: 'two'}]}]});
  add({id: 'child', parent: 'pinned', status: 'running'});
  add({id: 'untracked-parent', at: NOW - 10, trigger: {type: 'agent'}, toolState: {subagent: {subagents: {missing: {name: 'worker'}}}}});
  add({id: 'untracked-child', parent: 'untracked-parent', status: 'running'});
  add({id: 'question', status: 'suspended', at: NOW - 250,
    suspension: {kind: 'ask-user-question', request: {questions: [{question: 'Which branch?'}]}}});
  add({id: 'unicode', at: NOW, final: [{content: '🌿'.repeat(650) + 'search marker after the snippet'}]});
  add({id: 'empty', at: NOW - 50, final: null});
  add({id: 'archived', archived: true, at: NOW + 1});

  const legacy = await list(), compact = await list({compact: true});
  assert.deepEqual(await sessions({projection: 'preview'}), compact, 'the phone gets the compact projection from sessions.list');
  assert.equal((await sessions()).some(row => 'latestRun' in row), false, 'older callers keep the header projection');
  assert.deepEqual((await sessions({projection: 'preview', archived: 'only'})).map(row => row.id), ['archived']);
  assert.deepEqual(legacy.map(row => row.id), ['pinned', 'question', 'unicode', 'untracked-parent', 'empty']);
  assert.deepEqual(compact.map(row => row.id), legacy.map(row => row.id));
  for (const [index, row] of compact.entries()) {
    const expected = legacy[index];
    assert.deepEqual(row.latestRun, {startedAt: expected.latestRun.startedAt});
    for (const field of ['title', 'projectId', 'parentId', 'status', 'model', 'cwd', 'suspension', 'trigger', 'pinned', 'unread', 'readAt', 'updatedAt', 'createdAt', 'waiting', 'ephemeral']) {
      assert.deepEqual(row[field], expected[field], `${row.id} ${field}`);
    }
    const snippet = typeof expected.previewText === 'string' ? [...expected.previewText].slice(0, 600).join('') : expected.previewText;
    assert.equal(row.previewText, snippet);
    assert.equal(row.permissionMode, 'guard');
    assert.deepEqual(row.contextWindow, {usedTokens: 300, totalTokens: 4000});
  }
  assert.equal(compact[0].waiting, true);
  assert.equal(compact.find(row => row.id === 'untracked-parent').waiting, false);
  assert.deepEqual((await list({compact: true, q: 'search marker'})).map(row => row.id), ['unicode']);
  assert.deepEqual((await list({compact: true, parent: 'all', sessionIds: ['child']})).map(row => row.id), ['child']);
  assert.deepEqual(await list({compact: false}), legacy, 'existing clients keep their full shape');

  add({id: 'lead', trigger: {type: 'user', compare: {id: 'compare-group', index: 0}}});
  add({id: 'sibling', status: 'suspended', trigger: {type: 'user', compare: {id: 'compare-group', index: 1}},
    suspension: {kind: 'action-confirmation', request: {message: 'Confirm this change?'}}});
  const compared = (await list({compact: true, compare: 'lead', sessionIds: ['lead', 'sibling']}));
  assert.deepEqual(compared.map(row => [row.id, row.status, row.previewText, row.compared]), [
    ['lead', 'suspended', 'Confirm this change?', {id: 'compare-group', count: 2}],
  ]);
});

test('a page of 100 long turns fits the paired transport as compact previews', async t => {
  const {db, add, list, sessions} = await withChatList(t);
  const question = [{type: 'text', text: 'user prompt '.repeat(6000)}];
  const trailing = [{role: 'toolResult', content: [{type: 'text', text: 'tool receipt '.repeat(4000)}]}];
  const final = [{content: [{type: 'text', text: 'The answer ' + 'more detail '.repeat(900)}]}];
  db.exec('BEGIN');
  for (let index = 0; index < 110; index++) add({id: `chat-${index}`, at: NOW - index, trigger: {type: 'agent'},
    toolState: {subagent: {subagents: {}}, execution: {debug: 'log '.repeat(16000)}}, question, trailing, final});
  db.exec('COMMIT');

  const sample = async input => {
    const started = performance.now(), rows = await list(input), queried = performance.now();
    const bytes = Buffer.byteLength(JSON.stringify(rows));
    return {count: rows.length, bytes, query: queried - started, serialized: performance.now() - started};
  };
  const legacy = await sample(), compact = await sample({compact: true});
  const mobileList = await sessions({projection: 'preview'});
  assert.equal(legacy.count, 100);
  assert.equal(compact.count, legacy.count);
  assert.ok(legacy.bytes > MAX_DIRECT_FRAME);
  assert.ok(compact.bytes < 200 * 1024);
  assert.equal(mobileList.length, compact.count);
  assert.equal(Buffer.byteLength(JSON.stringify(mobileList)), compact.bytes);
  if (process.env.AUX_MEASURE_CHAT_PREVIEWS) {
    const count = 9, before = [], after = [];
    for (let index = 0; index < count; index++) {
      before.push(await sample());
      after.push(await sample({compact: true}));
    }
    const median = (rows, key) => rows.map(row => row[key]).sort((a, b) => a - b)[Math.floor(count / 2)].toFixed(1);
    t.diagnostic(`100 chats • ${count} warm requests • ${legacy.bytes.toLocaleString()} → ${compact.bytes.toLocaleString()} bytes • query ${median(before, 'query')} → ${median(after, 'query')} ms • query+JSON ${median(before, 'serialized')} → ${median(after, 'serialized')} ms`);
  }
});
