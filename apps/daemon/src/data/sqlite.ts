import {existsSync, mkdirSync} from 'node:fs';
import path from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {LEDGER_DDL, LEDGER_USER_VERSION, STATE_USER_VERSION} from './schema/ddl.ts';

export class DatabaseVersionError extends Error {
  override name = 'DatabaseVersionError';
  readonly file: string;
  readonly found: number;
  readonly expected: number;
  constructor(file: string, found: number, expected: number, why = `this daemon reads version ${expected}`) {
    super(`${path.basename(file)} is at version ${found}; ${why}`);
    this.file = file;
    this.found = found;
    this.expected = expected;
  }
}

// node:sqlite is loaded when the first database is opened.
let sqlite: typeof import('node:sqlite') | undefined;
export const connect = (file: string): DatabaseSync => new ((sqlite ??= process.getBuiltinModule('node:sqlite')).DatabaseSync)(file);
export const userVersion = (database: DatabaseSync) => Number((database.prepare('PRAGMA user_version').get() as {user_version: number}).user_version);

function guarded<T>(database: DatabaseSync, work: () => T): T {
  try {
    return work();
  } catch (error) {
    database.close();
    throw error;
  }
}

// Reads map up to 256 MiB from the OS page cache (0 dirty phys_footprint) while private dirty cache is
// right-sized per DB (8 MiB state.db, 2 MiB ledger.db/drive.db) instead of 32 MiB x 3. Nothing stored changes.
export function applyTuning(database: DatabaseSync, cacheSizeKiB = 2048): void {
  database.exec(`PRAGMA cache_size = -${cacheSizeKiB}; PRAGMA mmap_size = 268435456; PRAGMA temp_store = MEMORY`);
}

/** Applies state.db's connection settings and refuses any version but this build's. Answers the same connection. */
export function prepareStateDatabase(file: string, database: DatabaseSync): DatabaseSync {
  database.exec('PRAGMA busy_timeout = 5000');
  database.exec('PRAGMA journal_mode = WAL');
  database.exec('PRAGMA synchronous = NORMAL');
  database.exec('PRAGMA foreign_keys = ON');
  applyTuning(database, 8192);
  const found = userVersion(database);
  if (found !== STATE_USER_VERSION) throw new DatabaseVersionError(file, found, STATE_USER_VERSION);
  return database;
}

/** The account's state.db connection: the four settings in the spec's order. The database must already be at this build's version.
 * `open` makes the connection (default `connect`); the integration passes the write boundary's. */
export function openStateDatabase(file: string, open: (file: string) => DatabaseSync = connect): DatabaseSync {
  const database = open(file);
  return guarded(database, () => prepareStateDatabase(file, database));
}

/** Context Awareness evidence. Made on first use; a pre-release database's three old tables are dropped. */
export function openLedgerDatabase(file: string, open: (file: string) => DatabaseSync = connect): DatabaseSync {
  if (file !== ':memory:' && !existsSync(file)) mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  const database = open(file);
  return guarded(database, () => {
    database.exec('PRAGMA busy_timeout = 5000');
    const found = userVersion(database);
    if (found > LEDGER_USER_VERSION) throw new DatabaseVersionError(file, found, LEDGER_USER_VERSION);
    // Must be set before the first table exists.
    if (found < 1) database.exec('PRAGMA auto_vacuum = INCREMENTAL');
    database.exec('PRAGMA journal_mode = WAL');
    // As state.db: under WAL a commit need not wait on a full fsync, and a crash still leaves a consistent database
    // (today's release sets the same, vendor/aux-daemon/speed.mjs "the context ledger syncs like state.db").
    database.exec('PRAGMA synchronous = NORMAL');
    database.exec('PRAGMA foreign_keys = ON');
    database.exec('PRAGMA secure_delete = ON');
    applyTuning(database);
    if (found < 1) {
      database.exec('BEGIN IMMEDIATE');
      try {
        for (const table of ['events', 'summaries', 'threads']) database.exec(`DROP TABLE IF EXISTS "${table}"`);
        for (const statement of LEDGER_DDL) database.exec(statement);
        database.exec(`PRAGMA user_version = ${LEDGER_USER_VERSION}`);
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    }
    return database;
  });
}
