import {existsSync, lstatSync, mkdirSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {STATE_DDL, STATE_USER_VERSION} from './schema/ddl.ts';
import {connect, DatabaseVersionError, userVersion} from './sqlite.ts';

export const OLDEST_MIGRATED = 8, STORAGE_MARKER = '.project-v6-external-storage-complete';

export interface MigrateOptions {
  file: string;
  /** control/u/<account> */
  accountRoot: string;
  /** The memory change history, whose size the projection starts from. */
  memoryHistoryFile: string;
  log?: (message: string, fields: Record<string, unknown>) => void;
  /** Makes the migration's connection when one is not supplied (default `connect`); the integration passes the write boundary's. */
  openDatabase?: (file: string) => DatabaseSync;
  /** A caller-owned connection to migrate; it is prepared for use and never closed here. */
  database?: DatabaseSync;
  write?: <R>(work: () => R) => R;
}

const columns = (database: DatabaseSync, table: string) => (database.prepare(`PRAGMA table_info("${table}")`).all() as {name: string}[]).map(column => column.name);
const hasTable = (database: DatabaseSync, table: string) => !!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
const addColumn = (database: DatabaseSync, table: string, column: string, definition: string) => {
  if (hasTable(database, table) && !columns(database, table).includes(column)) database.exec(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${definition}`);
};
const dropColumn = (database: DatabaseSync, table: string, column: string) => {
  if (hasTable(database, table) && columns(database, table).includes(column)) database.exec(`ALTER TABLE "${table}" DROP COLUMN "${column}"`);
};
/** The statements of schema/ddl.ts that make `table` and its indexes. */
const ddlFor = (table: string) => STATE_DDL.filter(statement => statement.startsWith(`CREATE TABLE "${table}"`) || new RegExp(`^CREATE (?:UNIQUE )?INDEX "[^"]+" ON "${table}" `).test(statement));
/** Makes the indexes of `table` exactly the contract's: any other made index is dropped, any missing one made. */
function settleIndexes(database: DatabaseSync, table: string) {
  const wanted = new Map(ddlFor(table).filter(statement => !statement.startsWith('CREATE TABLE')).map(statement => [statement.match(/INDEX "([^"]+)"/)![1]!, statement]));
  for (const {name, origin} of database.prepare(`PRAGMA index_list("${table}")`).all() as {name: string; origin: string}[]) if (origin === 'c' && !wanted.has(name)) database.exec(`DROP INDEX "${name}"`);
  for (const statement of wanted.values()) database.exec(statement.replace(/^CREATE (UNIQUE )?INDEX/, 'CREATE $1INDEX IF NOT EXISTS'));
}
/** Rewrites a JSON column row by row; a value that does not parse is left as it is. */
function rewriteJson(database: DatabaseSync, table: string, column: string, change: (value: unknown) => unknown) {
  if (!hasTable(database, table) || !columns(database, table).includes(column)) return;
  const update = database.prepare(`UPDATE "${table}" SET "${column}" = ? WHERE rowid = ?`);
  for (const row of database.prepare(`SELECT rowid AS id, "${column}" AS value FROM "${table}" WHERE "${column}" IS NOT NULL`).all() as {id: number; value: string}[]) {
    try {
      const before = JSON.parse(row.value), after = change(before);
      if (after !== undefined) update.run(JSON.stringify(after), row.id);
    } catch {
      // Not JSON: nothing to rename in it.
    }
  }
}

/** Today's channel tables, made by schema/ddl.ts. */
const CHANNEL_TABLES = STATE_DDL.map(statement => statement.match(/^CREATE TABLE "(channel_[a-z_]+)"/)?.[1]).filter((name): name is string => !!name);
const tablesLike = (database: DatabaseSync, prefix: string) => (database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ESCAPE '\\'").all(`${prefix.replace(/_/g, '\\_')}%`) as {name: string}[]).map(row => row.name);
/** A column's value for a row copied from an older table that lacks it: what step 9 fills it from. */
const FILLED: Record<string, Record<string, string>> = {channel_conversations: {scope_key: '"route_key"'}};

/**
 * Brings an existing table to today's statement, keeping its rows: today's table is made beside it, the columns both
 * have are copied (a missing column takes its default, or what FILLED says), the old one dropped and the new one
 * renamed. Run with foreign keys off, so dropping a parent does not empty its children. A column today needs that the
 * old table cannot supply fails the step, rather than invent a value.
 */
function rebuildTable(database: DatabaseSync, table: string) {
  const [create, ...indexes] = ddlFor(table), had = columns(database, table);
  database.exec(create!.replace(`CREATE TABLE "${table}"`, `CREATE TABLE "${table}__new"`));
  const wanted = database.prepare(`PRAGMA table_info("${table}__new")`).all() as {name: string; notnull: number; dflt_value: string | null; pk: number}[];
  const copied = wanted.flatMap(column => {
    if (had.includes(column.name)) return [[column.name, `"${column.name}"`]];
    const fill = FILLED[table]?.[column.name];
    if (fill) return [[column.name, fill]];
    if (column.notnull && column.dflt_value === null && !column.pk) throw Error(`state.db migration: ${table}.${column.name} has no value to copy from the older table`);
    return [];
  });
  database.exec(`INSERT INTO "${table}__new" (${copied.map(([name]) => `"${name}"`).join(', ')}) SELECT ${copied.map(([, value]) => value).join(', ')} FROM "${table}"`);
  database.exec(`DROP TABLE "${table}"`);
  database.exec(`ALTER TABLE "${table}__new" RENAME TO "${table}"`);
  for (const statement of indexes) database.exec(statement);
}
/** Whether a table already has today's columns, in any order. */
const isToday = (database: DatabaseSync, table: string) => {
  const probe = `__probe_${table}`;
  database.exec(ddlFor(table)[0]!.replace(`CREATE TABLE "${table}"`, `CREATE TEMP TABLE "${probe}"`));
  const want = columns(database, probe).sort().join(), have = columns(database, table).sort().join();
  database.exec(`DROP TABLE temp."${probe}"`);
  return want === have;
};
/** Access values other than `disabled` and `pairing` become `pairing`: a sender must pair again, never gains access. */
function settleAccess(policy: unknown) {
  if (!policy || typeof policy !== 'object') return undefined;
  let changed = false;
  const next: Record<string, unknown> = {...policy as Record<string, unknown>};
  for (const scope of ['dm', 'group']) {
    const part = next[scope];
    if (part && typeof part === 'object' && 'access' in part && !['disabled', 'pairing'].includes((part as {access: unknown}).access as string)) {
      next[scope] = {...part, access: 'pairing'};
      changed = true;
    }
  }
  return changed ? next : undefined;
}
/** The memory history's size, where the projection starts reading. */
const historySize = (file: string) => {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
};
/** 11's index, and the two offsets a pre-release 11 lacked (the backfill one filled from the read offset). */
function memoryIndex(database: DatabaseSync, options: StepOptions) {
  const extractions = hasTable(database, 'session_turn_memory_extractions') ? 'session_turn_memory_extractions' : 'session_run_memory_extractions';
  if (!hasTable(database, extractions)) {
    database.exec(ddlFor('session_turn_memory_extractions')[0]!.replace('"session_turn_memory_extractions"', '"session_run_memory_extractions"').replace('"session_turn_id"', '"session_run_id"'));
  }
  addColumn(database, extractions, 'history_jsonl_offset', 'INTEGER NOT NULL DEFAULT 0');
  if (!hasTable(database, 'memory_history_projection_state')) for (const statement of ddlFor('memory_history_projection_state')) database.exec(statement);
  if (!columns(database, 'memory_history_projection_state').includes('backfill_offset')) {
    database.exec('ALTER TABLE "memory_history_projection_state" ADD COLUMN "backfill_offset" INTEGER NOT NULL DEFAULT 0');
    database.exec('UPDATE "memory_history_projection_state" SET "backfill_offset" = "jsonl_read_offset"');
  }
  const size = historySize(options.memoryHistoryFile);
  database.prepare('INSERT OR IGNORE INTO "memory_history_projection_state" ("id", "jsonl_read_offset", "backfill_offset") VALUES (1, ?, ?)').run(size, size);
}

interface StepOptions {
  memoryHistoryFile: string;
}
type Step = readonly [to: number, label: string, work: (database: DatabaseSync, options: StepOptions) => void, foreignKeysOff?: boolean];

/** The steps from 8 on. */
const STEPS: readonly Step[] = [
  [9, 'channels on the chat SDK', database => {
    if (!hasTable(database, 'channel_connections') || !columns(database, 'channel_connections').includes('platform')) {
      // Channels before the chat SDK: nothing of them carries over. The chats they started lose the link.
      for (const table of tablesLike(database, 'channel_')) database.exec(`DROP TABLE "${table}"`);
      if (columns(database, 'sessions').includes('channel_route_key')) database.exec('UPDATE "sessions" SET "channel_route_key" = NULL, "trigger" = NULL WHERE "channel_route_key" IS NOT NULL');
    } else {
      for (const table of tablesLike(database, 'channel_')) if (!CHANNEL_TABLES.includes(table)) database.exec(`DROP TABLE "${table}"`);
      // Parents first, so a child's copy finds its connection.
      for (const table of CHANNEL_TABLES) if (hasTable(database, table) && !isToday(database, table)) rebuildTable(database, table);
      database.exec(`UPDATE "channel_connections" SET "status" = 'disconnected' WHERE "status" = 'stopping'`);
    }
    for (const table of CHANNEL_TABLES) if (!hasTable(database, table)) for (const statement of ddlFor(table)) database.exec(statement);
    for (const table of CHANNEL_TABLES) settleIndexes(database, table);
    rewriteJson(database, 'channel_policies', 'policy_json', settleAccess);
    database.exec(`UPDATE "channel_conversations" SET "scope_key" = 'channel:' || "connection_id" || ':' || "transport_channel_id"`);
  }, true],
  [10, 'Slack direct messages', database => {
    database.exec(`UPDATE "channel_conversations" SET "scope_key" = 'channel:' || "connection_id" || ':' || "transport_channel_id" WHERE "platform" = 'slack' AND "kind" = 'dm'`);
  }],
  [11, 'memory extraction index', memoryIndex],
  [12, 'resume attempts', (database, options) => {
    memoryIndex(database, options);
    addColumn(database, hasTable(database, 'session_runs') ? 'session_runs' : 'session_turns', 'resume_attempts', 'INTEGER NOT NULL DEFAULT 0');
  }],
  [13, 'pinned chats', database => {
    addColumn(database, 'sessions', 'pinned_at', 'INTEGER');
    addColumn(database, hasTable(database, 'session_runs') ? 'session_runs' : 'session_turns', 'resume_attempts', 'INTEGER NOT NULL DEFAULT 0');
  }],
  [14, 'turns', database => {
    if (hasTable(database, 'session_runs') && !hasTable(database, 'session_turns')) database.exec('ALTER TABLE "session_runs" RENAME TO "session_turns"');
    if (hasTable(database, 'session_run_memory_extractions') && !hasTable(database, 'session_turn_memory_extractions')) database.exec('ALTER TABLE "session_run_memory_extractions" RENAME TO "session_turn_memory_extractions"');
    if (columns(database, 'session_turn_memory_extractions').includes('session_run_id')) database.exec('ALTER TABLE "session_turn_memory_extractions" RENAME COLUMN "session_run_id" TO "session_turn_id"');
    addColumn(database, 'session_turns', 'turn_id', 'TEXT');
    addColumn(database, 'session_turns', 'final_started_at', 'INTEGER');
    addColumn(database, 'session_turns', 'body_version', 'INTEGER NOT NULL DEFAULT 0');
    addColumn(database, 'session_turns', 'steering_messages', "TEXT NOT NULL DEFAULT '[]'");
    addColumn(database, 'session_turns', 'has_body', 'INTEGER NOT NULL DEFAULT 1');
    addColumn(database, 'sessions', 'transcript_revision', 'INTEGER NOT NULL DEFAULT 0');
    database.exec(`UPDATE "session_turns" SET "turn_id" = 'legacy:' || "session_id" || ':' || "jsonl_read_offset" WHERE "turn_id" IS NULL`);
    settleIndexes(database, 'session_turns');
  }],
  [15, 'browser mode name', database => {
    const rename = (value: unknown) => value && typeof value === 'object' && (value as {browserMode?: unknown}).browserMode === 'regular' ? {...value, browserMode: 'default'} : undefined;
    rewriteJson(database, 'sessions', 'browser_binding', rename);
    rewriteJson(database, hasTable(database, 'routines_v1') ? 'routines_v1' : 'routines', 'browser_binding', rename);
  }],
  [16, 'harness', database => addColumn(database, 'sessions', 'harness_id', "TEXT NOT NULL DEFAULT 'v1'")],
  [17, 'worker harness', database => database.exec(`UPDATE "sessions" SET "harness_id" = 'worker', "system_prompt" = '' WHERE "harness_id" = 'v2'`)],
  [18, 'worker harness', database => {
    database.exec(`UPDATE "sessions" SET "harness_id" = 'worker', "system_prompt" = '' WHERE "harness_id" = 'v2'`);
    addColumn(database, 'session_turns', 'trailing_messages', "TEXT NOT NULL DEFAULT '[]'");
  }],
  [19, 'routines, second form', database => {
    if (!hasTable(database, 'routines_v1')) {
      // The old table keeps its indexes under their own names through the rename.
      if (hasTable(database, 'routines')) database.exec('ALTER TABLE "routines" RENAME TO "routines_v1"');
      for (const statement of ddlFor('routines')) database.exec(statement);
    }
    if (hasTable(database, 'routines_v1')) database.exec(`DELETE FROM "routines_v1" WHERE "state" IN ('draft', 'dismissed')`);
  }],
  [20, 'routine revisions', database => {
    addColumn(database, 'routines', 'revision', 'INTEGER');
    addColumn(database, 'routines', 'sync_definition', 'TEXT');
  }],
];

/** What every run does after the steps. */
function settle(database: DatabaseSync) {
  database.exec('CREATE INDEX IF NOT EXISTS "idx_sessions_status" ON "sessions" ("status")');
  addColumn(database, 'projects', 'additional_folders', "TEXT NOT NULL DEFAULT '[]'");
  addColumn(database, 'session_turns', 'activity_messages', 'TEXT');
  addColumn(database, 'sessions', 'staged_rewind', 'TEXT');
  if (!hasTable(database, 'channel_connections')) return;
  if (columns(database, 'channel_pairing_requests').includes('code')) {
    for (const {name} of database.prepare('PRAGMA index_list("channel_pairing_requests")').all() as {name: string}[]) {
      if ((database.prepare(`PRAGMA index_info("${name}")`).all() as {name: string}[]).some(column => column.name === 'code')) database.exec(`DROP INDEX "${name}"`);
    }
    dropColumn(database, 'channel_pairing_requests', 'code');
  }
  dropColumn(database, 'channel_connections', 'last_connected_at');
  dropColumn(database, 'channel_principals', 'scope');
  database.exec(`UPDATE "channel_outbox" SET "state" = 'posting' WHERE "state" = 'streaming'`);
}

export function ensureAccountLayout(accountRoot: string, write: <R>(work: () => R) => R = work => work()) {
  write(() => mkdirSync(path.join(accountRoot, 'sessions'), {recursive: true, mode: 0o700}));
  const marker = path.join(accountRoot, STORAGE_MARKER);
  if (!existsSync(marker)) write(() => writeFileSync(marker, 'complete\n', {mode: 0o600}));
  const alias = path.join(accountRoot, 'agents', 'main', 'sessions');
  let present = false;
  try {
    lstatSync(alias);
    present = true;
  } catch {
    // Not there yet.
  }
  if (!present) {
    write(() => {
      mkdirSync(path.dirname(alias), {recursive: true, mode: 0o700});
      symlinkSync('../../sessions', alias);
    });
  }
}

export function migrateStateDatabase({file, accountRoot, memoryHistoryFile, log = () => {}, openDatabase = connect, database: supplied, write = work => work()}: MigrateOptions): number {
  write(() => mkdirSync(path.dirname(file), {recursive: true, mode: 0o700}));
  const database = supplied ?? openDatabase(file);
  let found = 0, reached = 0;
  try {
    database.exec('PRAGMA busy_timeout = 5000');
    database.exec('PRAGMA foreign_keys = ON');
    found = reached = userVersion(database);
    if (found > STATE_USER_VERSION) throw new DatabaseVersionError(file, found, STATE_USER_VERSION, 'it was written by a newer build of Aux');
    if (found > 0 && found < OLDEST_MIGRATED) throw new DatabaseVersionError(file, found, STATE_USER_VERSION, `versions below ${OLDEST_MIGRATED} predate Projects and no Aux home can be at one`);
    const step = (to: number, label: string, work: () => void, foreignKeysOff = false) => {
      const started = performance.now();
      // The pragma does nothing inside a transaction, so it is set around it.
      if (foreignKeysOff) database.exec('PRAGMA foreign_keys = OFF');
      database.exec('BEGIN IMMEDIATE');
      try {
        work();
        if (foreignKeysOff) {
          const broken = database.prepare('PRAGMA foreign_key_check').all();
          if (broken.length) throw Error(`state.db migration step ${to} left ${broken.length} rows whose foreign keys point nowhere`);
        }
        database.exec(`PRAGMA user_version = ${to}`);
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      } finally {
        if (foreignKeysOff) database.exec('PRAGMA foreign_keys = ON');
      }
      reached = to;
      log('state.db migration step', {to, label, ms: Math.round(performance.now() - started)});
    };
    if (found === 0) {
      // WAL is a property of the file: set once, before the first table.
      database.exec('PRAGMA journal_mode = WAL');
      step(STATE_USER_VERSION, 'new database', () => {
        for (const statement of STATE_DDL) database.exec(statement);
        let size = 0;
        try {
          size = statSync(memoryHistoryFile).size;
        } catch {
          // No memory history yet.
        }
        database.prepare('INSERT INTO "memory_history_projection_state" ("id", "jsonl_read_offset", "backfill_offset") VALUES (1, ?, 0)').run(size);
      });
    } else {
      for (const [to, label, work, foreignKeysOff] of STEPS) if (reached < to) step(to, label, () => work(database, {memoryHistoryFile}), foreignKeysOff);
      database.exec('BEGIN IMMEDIATE');
      try {
        settle(database);
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    }
    if (found !== STATE_USER_VERSION) database.exec('PRAGMA optimize');
  } catch (error) {
    log('state.db migration failed', {file, found, reached, error});
    throw error;
  } finally {
    if (!supplied) database.close();
  }
  ensureAccountLayout(accountRoot, write);
  return found;
}
