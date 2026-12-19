import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {drizzle} from 'drizzle-orm/node-sqlite';
import {auxSessions} from '../src/data/local-sessions.ts';

test('local sessions hide private and temporary chats and charge a branch only for new work', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE sessions(id TEXT, title TEXT, project_id TEXT, model TEXT, updated_at INTEGER, created_at INTEGER, branched_from TEXT, incognito INTEGER, ephemeral INTEGER);
      CREATE TABLE session_turns(id INTEGER, session_id TEXT, token_usage TEXT, started_at INTEGER);
      CREATE TABLE projects(id TEXT, name TEXT);
      INSERT INTO sessions VALUES
        ('s1', 'Continued', null, '{"modelId":"demo"}', 40, 30, 's0', 0, 0),
        ('s2', 'Private', null, '{}', 10, 0, null, 1, 0),
        ('s3', 'Temp', null, '{}', 10, 0, null, 0, 1);
      INSERT INTO session_turns VALUES (1, 's1', '{"totalTokens":9}', 10), (2, 's1', '{"totalTokens":4}', 31);
    `);
    assert.deepEqual(auxSessions(drizzle({client: db})), [
      {chatId: 's1', key: 's1', source: 'aux', title: 'Continued', model: 'demo', folder: null, turns: 1, tokens: 4, lastActive: 40000},
    ]);
  } finally {
    db.close();
  }
});
