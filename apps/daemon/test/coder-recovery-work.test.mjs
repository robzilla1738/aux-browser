import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {HAS_CODER_WORK} from '../src/lifecycle/index.ts';

test('only active top-level coding chats with work need loading for coder recovery', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE sessions(harness_id TEXT, parent_id TEXT, archived_at INTEGER, tool_state TEXT)');
  const insert = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)');
  const hasWork = db.prepare(HAS_CODER_WORK);
  const add = (coder, parent = null, archived = null, harness = 'coder') => insert.run(harness, parent, archived, JSON.stringify({coder}));
  const run = {workflows: {id: {taskIds: ['one']}}};
  add(run, null, 1);
  add(run, 'parent');
  add(run, null, null, 'agent');
  add({workflows: {}, automations: [], pendingReports: []});
  assert.equal(hasWork.get(), undefined);
  for (const work of [run, {automations: [{id: 'schedule'}]}, {pendingReports: [{id: 'report'}]}]) {
    const {lastInsertRowid} = add(work);
    assert.ok(hasWork.get());
    db.prepare('UPDATE sessions SET archived_at = 1 WHERE rowid = ?').run(lastInsertRowid);
    assert.equal(hasWork.get(), undefined);
  }
});
