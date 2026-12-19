import {mkdirSync} from 'node:fs';
import path from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import type {DriveState, Row} from '../sync/agent-files.ts';
import {applyTuning} from './sqlite.ts';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS head_state (id INTEGER PRIMARY KEY CHECK (id = 1), etag TEXT, live_set TEXT NOT NULL DEFAULT '[]');
  CREATE TABLE IF NOT EXISTS merge_bases (path TEXT PRIMARY KEY, sha256 TEXT NOT NULL, bytes BLOB NOT NULL);
  CREATE TABLE IF NOT EXISTS conflicts (path TEXT PRIMARY KEY, remote_sha256 TEXT NOT NULL, local_bytes BLOB NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS local_file_parts (
    kind TEXT NOT NULL CHECK (kind IN ('base', 'conflict')), path TEXT NOT NULL,
    part INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (kind, path, part));
  CREATE TABLE IF NOT EXISTS entity_snapshot (kind TEXT PRIMARY KEY, ids TEXT NOT NULL DEFAULT '[]');
  CREATE TABLE IF NOT EXISTS cookie_state (id INTEGER PRIMARY KEY CHECK (id = 1), sha256 TEXT);
  INSERT OR IGNORE INTO head_state (id) VALUES (1);
  INSERT OR IGNORE INTO cookie_state (id) VALUES (1);`;

/** Opens (and makes) the account's drive.db: `open` is the data layer's, through the write boundary, and its folder is made
 * through `write` (the boundary's `sync`). */
export function openDriveDb(file: string, open: (file: string) => DatabaseSync, write: <R>(work: () => R) => R = work => work()): DatabaseSync {
  write(() => mkdirSync(path.dirname(file), {recursive: true}));
  const database = open(file);
  try {
    // A lost local checkpoint can be rebuilt from the remote head. Cache updates need no full flush per transaction.
    database.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    // state.db's and ledger.db's performance settings (sqlite.ts): they change nothing stored, here as there.
    applyTuning(database);
    // An older layout keyed merge bases by collection: it and its conflicts are dropped and made again, empty.
    if ((database.prepare('PRAGMA table_info(merge_bases)').all() as {name: string}[]).some(column => column.name === 'collection')) database.exec('DROP TABLE merge_bases; DROP TABLE IF EXISTS conflicts;');
    database.exec(SCHEMA);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

const isRow = (entry: unknown): entry is Row => !!entry && typeof entry === 'object' && !('collection' in entry)
  && typeof (entry as Row).path === 'string' && typeof (entry as Row).sha256 === 'string';

/** Agent sync's view of the database. */
export function driveState(database: DatabaseSync): DriveState {
  const partSize = 4 * 1024 ** 2, empty = new Uint8Array();
  type Kind = 'base' | 'conflict';
  const readBytes = (kind: Kind, file: string, inline: Uint8Array) => {
    if (inline.byteLength) return inline;
    const row = database.prepare('SELECT sum(length(bytes)) AS size FROM local_file_parts WHERE kind=? AND path=?').get(kind, file) as {size?: number} | undefined;
    if (!row?.size) return inline;
    const bytes = new Uint8Array(row.size);
    let offset = 0;
    const rows = database.prepare('SELECT bytes FROM local_file_parts WHERE kind=? AND path=? ORDER BY part').iterate(kind, file) as Iterable<{bytes: Uint8Array}>;
    for (const part of rows) {
      bytes.set(part.bytes, offset);
      offset += part.bytes.byteLength;
    }
    return bytes;
  };
  const writeBytes = (kind: Kind, file: string, bytes: Uint8Array, writeRow: (inline: Uint8Array) => void) => {
    database.exec('SAVEPOINT drive_file_bytes');
    try {
      const large = bytes.byteLength > partSize;
      writeRow(large ? empty : bytes);
      database.prepare('DELETE FROM local_file_parts WHERE kind=? AND path=?').run(kind, file);
      if (large) {
        const add = database.prepare('INSERT INTO local_file_parts(kind,path,part,bytes) VALUES(?,?,?,?)');
        for (let offset = 0; offset < bytes.byteLength; offset += partSize)
          add.run(kind, file, offset / partSize, bytes.subarray(offset, offset + partSize));
      }
      database.exec('RELEASE drive_file_bytes');
    } catch (error) {
      database.exec('ROLLBACK TO drive_file_bytes; RELEASE drive_file_bytes');
      throw error;
    }
  };
  return {
    meta() {
      const row = database.prepare('SELECT etag, live_set FROM head_state WHERE id = 1').get() as {etag: string | null; live_set: string} | undefined;
      let parsed: unknown[] = [];
      try {
        parsed = JSON.parse(row?.live_set ?? '[]') as unknown[];
      } catch {}
      const liveSet = Array.isArray(parsed) ? parsed.filter(isRow) : [];
      // An entry of the old form forces a full comparison: the ETag is reported as unknown.
      return {etag: Array.isArray(parsed) && liveSet.length === parsed.length ? row?.etag ?? null : null, liveSet};
    },
    saveMeta: ({etag, liveSet}) => void database.prepare('UPDATE head_state SET etag = ?, live_set = ? WHERE id = 1').run(etag, JSON.stringify(liveSet)),
    mergeBase(file) {
      const row = database.prepare('SELECT sha256, bytes FROM merge_bases WHERE path = ?').get(file) as {sha256: string; bytes: Uint8Array} | undefined;
      return row && {sha256: row.sha256, bytes: readBytes('base', file, row.bytes)};
    },
    setMergeBase: (file, sha256, content) => writeBytes('base', file, content, inline =>
      void database.prepare('INSERT OR REPLACE INTO merge_bases (path, sha256, bytes) VALUES (?, ?, ?)').run(file, sha256, inline)),
    deleteMergeBase: file => writeBytes('base', file, empty, () => void database.prepare('DELETE FROM merge_bases WHERE path = ?').run(file)),
    addConflict: (file, remoteSha256, localBytes) => writeBytes('conflict', file, localBytes, inline =>
      void database.prepare('INSERT OR REPLACE INTO conflicts (path, remote_sha256, local_bytes, created_at) VALUES (?, ?, ?, ?)')
        .run(file, remoteSha256, inline, Date.now())),
    conflicts: () => (database.prepare('SELECT path, remote_sha256, created_at FROM conflicts ORDER BY created_at, path').all() as {path: string; remote_sha256: string; created_at: number}[])
      .map(row => ({path: row.path, remoteSha256: row.remote_sha256, createdAt: Number(row.created_at)})),
    conflict(file) {
      const row = database.prepare('SELECT remote_sha256, local_bytes FROM conflicts WHERE path = ?').get(file) as {remote_sha256: string; local_bytes: Uint8Array} | undefined;
      return row && {remoteSha256: row.remote_sha256, localBytes: readBytes('conflict', file, row.local_bytes)};
    },
    removeConflict: file => writeBytes('conflict', file, empty, () => void database.prepare('DELETE FROM conflicts WHERE path = ?').run(file)),
    // The text as stored; its reader checks it (sync/projects.ts), so nothing more loads before ready.
    snapshot: kind => (database.prepare('SELECT ids FROM entity_snapshot WHERE kind=?').get(kind) as {ids: string} | undefined)?.ids,
    saveSnapshot: (kind, ids) => void database.prepare('INSERT OR REPLACE INTO entity_snapshot VALUES(?,?)').run(kind, JSON.stringify(ids)),
  };
}
