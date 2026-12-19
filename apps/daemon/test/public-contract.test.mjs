import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import contract from '../src/contract/api.json' with {type: 'json'};
import {PROCEDURES} from '../src/contract/table.gen.ts';
import {HTTP_ROUTES, PROCEDURE_MOUNTS} from '../src/contract/http.gen.ts';
import {isAllowedProcedure} from '../src/remote/protocol.ts';
import * as schema from '../src/data/schema/ddl.ts';

test('the route tables match the checked-in API description', () => {
  assert.deepEqual(PROCEDURES, contract.procedures);
  assert.deepEqual(HTTP_ROUTES, contract.http);
  const mounts = Object.entries(contract.procedures).filter(([, spec]) => spec.length === 3)
    .map(([name, [, method, path]]) => [name, method, path]);
  assert.deepEqual(PROCEDURE_MOUNTS, mounts);
  const mounted = mounts.map(([, method, path]) => method + ' ' + path);
  assert.equal(new Set(mounted).size, mounted.length);
  for (const [method, path] of HTTP_ROUTES) {
    assert.ok(['GET', 'POST'].includes(method));
    assert.ok(path.startsWith('/'));
  }
});

test('remote procedure recognition is exact and ignores inherited names', () => {
  assert.deepEqual(PROCEDURES['launcher.startLive'], ['m']);
  for (const name of Object.keys(PROCEDURES)) assert.ok(isAllowedProcedure(name), name);
  for (const other of ['launcher.startLive.extra', 'toString', '__proto__', '', 'constructor']) {
    assert.equal(isAllowedProcedure(other), false, other);
  }
});

for (const name of ['STATE', 'LEDGER']) {
  test(name + ' schema creates all declared tables and valid relationships in a transaction', async () => {
    const {USER_VERSION, ...tables} = await import('../src/data/schema/' + name.toLowerCase() + '.ts');
    const {getTableConfig} = await import('drizzle-orm/sqlite-core');
    assert.equal(schema[name + '_USER_VERSION'], USER_VERSION);
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('PRAGMA foreign_keys = ON');
      for (let attempt = 0; attempt < 2; attempt++) {
        db.exec('BEGIN');
        for (const sql of schema[name + '_DDL']) db.exec(sql);
        const created = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid").all();
        assert.deepEqual(created.map(row => row.name), Object.values(tables).map(table => getTableConfig(table).name).sort());
        for (const table of Object.values(tables)) {
          const config = getTableConfig(table);
          const columns = db.prepare('SELECT name FROM pragma_table_info(?) ORDER BY cid').all(config.name);
          assert.deepEqual(columns.map(c => c.name), config.columns.map(c => c.name));
          const keys = db.prepare('SELECT DISTINCT id FROM pragma_foreign_key_list(?)').all(config.name);
          assert.equal(keys.length, config.foreignKeys.length);
          const indexes = db.prepare("SELECT name FROM pragma_index_list(?) WHERE origin='c'").all(config.name);
          assert.deepEqual(indexes.map(i => i.name).sort(), config.indexes.map(i => i.config.name).sort());
        }
        if (name === 'STATE') {
          const implicit = db.prepare(`SELECT t.name || '.' || c.name AS key FROM sqlite_schema t,
            pragma_table_info(t.name) c WHERE t.type='table' AND c.pk AND NOT c."notnull" ORDER BY key`).all();
          assert.deepEqual(implicit.map(row => row.key), ['channel_pending_events.id', 'routines.id', 'session_turns.id']);
        }
        assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
        assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
        db.exec(attempt === 0 ? 'ROLLBACK' : 'COMMIT');
      }
    } finally {
      db.close();
    }
  });
}
