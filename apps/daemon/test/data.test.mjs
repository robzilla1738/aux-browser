import assert from 'node:assert/strict';

import {createHash} from 'node:crypto';

import {existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, statSync, utimesSync, writeFileSync} from 'node:fs';

import path from 'node:path';

import {DatabaseSync} from 'node:sqlite';

import {after, test} from 'node:test';

import {REPO, loadBundle, tempHome} from './helpers.mjs';

import {createWriteBoundary} from '../src/boundary.ts';

import {FileJsonStoreBackend as SourceFileJsonStoreBackend} from '../src/data/json-file.ts';

import {externalOwners, selectedAccountIdentity} from '../src/auth/external-owner.ts';

const bundle = await loadBundle();

const STATE = 'control/u/<account>/state.db', LEDGER = 'control/u/<account>/context-awareness/ledger.db';

const homes = [];

const newHome = () => {
  const made = tempHome();
  homes.push(made);
  return made.home;
};

after(() => homes.forEach(made => made.remove()));

const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');

function introspect(database) {
  const tables = {};
  for (const {name} of database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
    tables[name] = {
      columns: database.prepare(`PRAGMA table_info("${name}")`).all().map(column => ({name: column.name, type: column.type, notNull: !!column.notnull, default: column.dflt_value, primaryKey: column.pk})),
      indexes: database.prepare(`PRAGMA index_list("${name}")`).all().map(index => ({name: index.origin === 'c' ? index.name : null, unique: !!index.unique, origin: index.origin,
        columns: database.prepare(`PRAGMA index_info("${index.name}")`).all().map(column => column.name)})),
      foreignKeys: database.prepare(`PRAGMA foreign_key_list("${name}")`).all().map(foreign => ({from: foreign.from, table: foreign.table, to: foreign.to, onDelete: foreign.on_delete})),
    };
  }
  return {userVersion: database.prepare('PRAGMA user_version').get().user_version, tables,
    triggers: database.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all(), views: database.prepare("SELECT name FROM sqlite_master WHERE type = 'view'").all()};
}

const byName = list => [...list].sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);

const comparable = ({userVersion, tables, triggers, views}) => ({userVersion, triggers, views, tables: Object.fromEntries(Object.entries(tables).map(([name, table]) =>
  [name, {columns: table.columns, indexes: byName(table.indexes), foreignKeys: byName(table.foreignKeys)}]))});

test('a home is opened as it is: reading changes no byte, and a database at another version is refused, not migrated', async () => {
  const home = newHome(), data = bundle.createDataLayer({controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')});
  data.accounts.ensureInitial();
  // Make the account's databases and some rows, then close: this is "a home made earlier".
  data.stateSqlite(0).prepare('INSERT INTO projects (id, name, workspace_path) VALUES (?, ?, ?)').run('p1', 'Garden', '/tmp/garden');
  data.ledgerSqlite(0).exec('SELECT 1');
  data.close();
  const stateFile = data.paths.stateDb(0), ledgerFile = data.paths.ledgerDb(0), accountsFile = data.paths.accountsJson;
  writeFileSync(data.paths.settingsJson(0), '{"defaultPermissionMode":"guard","futureKey":{"kept":true}}');
  const files = [stateFile, ledgerFile, accountsFile, data.paths.settingsJson(0)], before = files.map(sha), times = files.map(file => statSync(file).mtimeMs);

  const again = bundle.createDataLayer({controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')});
  again.accounts.ensureInitial();
  assert.equal(again.accounts.getCurrentAccountId(), 0);
  assert.deepEqual(again.accounts.ensureProfileAccount({profileId: 'never-seen-before'}).id, 0);
  const row = again.stateSqlite(0).prepare('SELECT name, icon, created_at FROM projects WHERE id = ?').get('p1');
  assert.deepEqual([row.name, typeof row.created_at], ['Garden', 'number']);
  await again.loadOrm();
  const {state} = await bundle.loadOrm();
  assert.equal(again.stateDb(0).$client, again.stateSqlite(0), 'the typed database is a second connection');
  const typed = again.stateDb(0).select().from(state.ProjectTable).all();
  assert.deepEqual([typed.length, typed[0].workspacePath, typed[0].createdAt instanceof Date, typed[0].archivedAt], [1, '/tmp/garden', true, null]);
  // Up to here everything was a read (and one new binding): the databases and the settings file are byte for byte as they were.
  assert.deepEqual(files.map(sha).map((hash, index) => hash === before[index]), [true, true, false, true]);
  // How columns are read (data-layer.md, section 2): JSON as values, 0 or 1 as booleans, seconds and milliseconds as dates.
  again.stateDb(0).insert(state.SessionTable).values({id: 'chat-1', cwd: '/tmp/garden', model: {modelId: 'm'}, incognito: true}).run();
  again.stateDb(0).insert(state.SessionTurnTable).values({sessionId: 'chat-1', userMessage: {role: 'user'}, tokenUsage: {}, startedAt: new Date(5000), lastMessageTimestamp: new Date(5000),
    jsonlReadOffset: 0, jsonlReadSize: 1, finalStartedAt: new Date(1234567)}).run();
  const chat = again.stateDb(0).select().from(state.SessionTable).get(), turn = again.stateDb(0).select().from(state.SessionTurnTable).get();
  assert.deepEqual([chat.model, chat.queuedMessages, chat.incognito, chat.ephemeral, chat.title, chat.permission], [{modelId: 'm'}, [], true, false, 'New Session', null]);
  assert.deepEqual([turn.userMessage, turn.hasBody, turn.finalStartedAt.getTime(), turn.startedAt.getTime()], [{role: 'user'}, true, 1234567, 5000]);
  const raw = again.stateSqlite(0).prepare('SELECT model, incognito, (SELECT started_at FROM session_turns) AS started, (SELECT final_started_at FROM session_turns) AS final FROM sessions').get();
  assert.deepEqual({...raw}, {model: '{"modelId":"m"}', incognito: 1, started: 5, final: 1234567});
  again.stateSqlite(0).exec("DELETE FROM sessions WHERE id = 'chat-1'");
  assert.equal(again.stateSqlite(0).prepare('SELECT count(*) AS n FROM session_turns').get().n, 0, 'deleting a chat left its turns');
  assert.equal(again.ledgerDb(0).$client.prepare('SELECT count(*) AS n FROM context_awareness_events').get().n, 0);
  new bundle.FileJsonStoreBackend(again.paths.settingsJson(0), {}).read();
  again.close();
  assert.deepEqual([1, 3].map(index => statSync(files[index]).mtimeMs === times[index]), [true, true]);

  // A database from before Projects, and one from a newer build, are refused and left exactly as they were.
  for (const version of [7, 21]) {
    const other = new DatabaseSync(stateFile);
    other.exec(`PRAGMA user_version = ${version}`);
    other.close();
    const refused = bundle.createDataLayer({controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')});
    assert.throws(() => refused.stateSqlite(0), {name: 'DatabaseVersionError', found: version, expected: 20});
    assert.equal(new DatabaseSync(stateFile, {readOnly: true}).prepare('PRAGMA user_version').get().user_version, version, 'the refused database was changed');
    assert.throws(() => refused.stateSqlite(7), /Account not found/);
    refused.close();
  }
});

test('a new account folder has what today\'s build expects beside the database', () => {
  const home = newHome(), data = bundle.createDataLayer({controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')});
  data.accounts.ensureInitial();
  mkdirSync(path.join(data.paths.accountRoot(0), 'memory-private'), {recursive: true});
  writeFileSync(path.join(data.paths.accountRoot(0), 'memory-private/.history.jsonl'), 'x'.repeat(42));
  assert.equal(data.migrate(0), 0);
  assert.equal(data.migrate(0), 20, 'a second migration found something to do');
  const root = data.paths.accountRoot(0), {readlinkSync} = process.getBuiltinModule('node:fs');
  assert.equal(readFileSync(path.join(root, '.project-v6-external-storage-complete'), 'utf8'), 'complete\n');
  assert.equal(readlinkSync(path.join(root, 'agents/main/sessions')), '../../sessions');
  assert.deepEqual({...data.stateSqlite(0).prepare('SELECT * FROM memory_history_projection_state').get()}, {id: 1, jsonl_read_offset: 42, backfill_offset: 0});
  // The file replaced under a running daemon (a restore): the next caller, a second later, gets a connection to the new file.
  const first = data.stateSqlite(0);
  first.prepare('INSERT INTO projects (id, name, workspace_path) VALUES (?, ?, ?)').run('p1', 'Garden', '/tmp/garden');
  const {renameSync, rmSync} = process.getBuiltinModule('node:fs'), file = data.paths.stateDb(0);
  renameSync(file, `${file}.old`);
  for (const suffix of ['-wal', '-shm']) rmSync(file + suffix, {force: true});
  const fresh = new DatabaseSync(file);
  for (const statement of bundle.STATE_DDL) fresh.exec(statement);
  fresh.exec('PRAGMA user_version = 20');
  fresh.close();
  const realNow = Date.now;
  Date.now = () => realNow() + 1500;
  try {
    const second = data.stateSqlite(0);
    assert.notEqual(second, first);
    assert.equal(second.prepare('SELECT count(*) AS n FROM projects').get().n, 0);
  } finally {
    Date.now = realNow;
  }
  // A substituted connection is used as given, and forgotten on null.
  const memory = new DatabaseSync(':memory:');
  data.use(0, memory);
  assert.equal(data.stateSqlite(0), memory);
  data.use(0, null);
  assert.notEqual(data.stateSqlite(0), memory);
  data.close();
});

function olderDatabase(file, version, channels = 'today') {
  const old = new DatabaseSync(file, {enableForeignKeyConstraints: false});
  for (const statement of bundle.STATE_DDL) if (!/"routines"/.test(statement) || /routines_v1/.test(statement)) old.exec(statement);
  old.exec('ALTER TABLE projects DROP COLUMN additional_folders');
  old.exec('ALTER TABLE routines_v1 RENAME TO routines');
  for (const index of old.prepare(`PRAGMA index_list("session_turns")`).all()) if (index.origin === 'c') old.exec(`DROP INDEX "${index.name}"`);
  for (const column of ['turn_id', 'final_started_at', 'body_version', 'steering_messages', 'has_body', 'trailing_messages', 'activity_messages']) old.exec(`ALTER TABLE session_turns DROP COLUMN ${column}`);
  old.exec('ALTER TABLE session_turns RENAME TO session_runs');
  old.exec('CREATE INDEX idx_session_runs_session_id ON session_runs (session_id, id)');
  old.exec('ALTER TABLE session_turn_memory_extractions RENAME COLUMN session_turn_id TO session_run_id');
  old.exec('ALTER TABLE session_turn_memory_extractions RENAME TO session_run_memory_extractions');
  old.exec('ALTER TABLE sessions DROP COLUMN transcript_revision');
  old.exec('ALTER TABLE sessions DROP COLUMN harness_id');
  old.exec('ALTER TABLE channel_connections ADD COLUMN last_connected_at INTEGER');
  if (version < 13) old.exec('ALTER TABLE sessions DROP COLUMN pinned_at');
  if (version < 12) old.exec('ALTER TABLE session_runs DROP COLUMN resume_attempts');
  if (version < 11) old.exec('DROP TABLE session_run_memory_extractions; DROP TABLE memory_history_projection_state');
  if (channels === 'before-sdk') {
    for (const {name} of old.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'channel%'").all()) old.exec(`DROP TABLE "${name}"`);
    old.exec('CREATE TABLE channel_connections (id TEXT PRIMARY KEY, kind TEXT NOT NULL, token TEXT); CREATE TABLE channel_bindings (connection_id TEXT, chat_id TEXT)');
    old.exec(`INSERT INTO channel_connections VALUES ('old', 'telegram', 'secret'); INSERT INTO channel_bindings VALUES ('old', 'c1')`);
  }
  if (channels === 'between') {
    old.exec('DROP TABLE channel_principals; DROP TABLE channel_pending_events');
    for (const index of old.prepare(`PRAGMA index_list("channel_conversations")`).all()) if (index.origin === 'c' && index.name.includes('scope')) old.exec(`DROP INDEX "${index.name}"`);
    for (const column of ['scope_key', 'participant_id', 'pending_tool_call_id', 'pending_kind', 'pending_requester_id', 'history_watermark']) old.exec(`ALTER TABLE channel_conversations DROP COLUMN ${column}`);
    old.exec('ALTER TABLE channel_conversations ADD COLUMN agent_scope TEXT');
    old.exec('CREATE TABLE channel_sessions (id TEXT)');
    old.exec(`INSERT INTO channel_connections (id, platform, display_name, status) VALUES ('k1', 'slack', 'Team', 'stopping')`);
    old.exec(`INSERT INTO channel_policies (connection_id, policy_json) VALUES ('k1', '{"dm":{"access":"allowlist"},"group":{"access":"disabled"}}')`);
    old.exec(`INSERT INTO channel_conversations (id, connection_id, platform, transport_thread_id, transport_channel_id, kind, route_key, session_id) VALUES ('v1', 'k1', 'slack', 't1', 'D42', 'dm', 'route-1', NULL)`);
  }
  old.prepare(`INSERT INTO sessions (id, cwd, system_prompt, browser_binding, channel_route_key, "trigger") VALUES ('c1', '/tmp', 'old prompt', ?, ?, ?)`)
    .run(JSON.stringify({browserMode: 'regular', profileId: 'Default'}), channels === 'before-sdk' ? 'agent:telegram:1' : null, channels === 'before-sdk' ? '{"kind":"channel"}' : null);
  old.prepare(`INSERT INTO session_runs (session_id, user_message, token_usage, started_at, last_message_timestamp, jsonl_read_offset, jsonl_read_size) VALUES ('c1', '{}', '{}', 1, 1, 128, 10)`).run();
  for (const [id, state] of [['r1', 'active'], ['r2', 'draft'], ['r3', 'dismissed']]) old.prepare(`INSERT INTO routines (id, name, prompt, kind, rrule, timezone, state) VALUES (?, 'n', 'p', 'cron', 'FREQ=DAILY', 'UTC', ?)`).run(id, state);
  old.exec(`PRAGMA user_version = ${version}`);
  old.close();
}

test('a database from before Projects (version 7) is refused, untouched, naming its version', () => {
  const home = newHome(), file = path.join(home, 'state.db');
  olderDatabase(file, 7);
  const before = sha(file);
  assert.throws(() => bundle.migrateStateDatabase({file, accountRoot: home, memoryHistoryFile: '/nonexistent'}), error => error.name === 'DatabaseVersionError' && error.found === 7 && /version 7|7/.test(error.message));
  assert.equal(sha(file), before);
});

test('foreign keys are enforced on an opened database', () => {
  const home = newHome(), data = bundle.createDataLayer({controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')});
  data.accounts.ensureInitial();
  const database = data.stateSqlite(0);
  database.prepare('INSERT INTO channel_connections (id, platform, display_name) VALUES (?, ?, ?)').run('c1', 'telegram', 'Bot');
  database.prepare('INSERT INTO channel_policies (connection_id, policy_json) VALUES (?, ?)').run('c1', '{}');
  assert.throws(() => database.prepare('INSERT INTO channel_policies (connection_id, policy_json) VALUES (?, ?)').run('missing', '{}'), /FOREIGN KEY/);
  database.prepare('DELETE FROM channel_connections WHERE id = ?').run('c1');
  assert.equal(database.prepare('SELECT count(*) AS n FROM channel_policies').get().n, 0);
  assert.deepEqual([database.prepare('PRAGMA journal_mode').get().journal_mode, database.prepare('PRAGMA synchronous').get().synchronous, database.prepare('PRAGMA busy_timeout').get().timeout], ['wal', 1, 5000]);
  data.close();
});

test('the context ledger syncs as state.db does: WAL with synchronous NORMAL, and its own secure delete', () => {
  const home = newHome(), data = bundle.createDataLayer({controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')});
  data.accounts.ensureInitial();
  const ledger = data.ledgerSqlite(0), read = name => Object.values(ledger.prepare(`PRAGMA ${name}`).get())[0];
  assert.deepEqual([read('journal_mode'), read('synchronous'), read('secure_delete'), read('foreign_keys')], ['wal', 1, 1, 1]);
  data.close();
});

test('a JSON file is replaced whole under a lock, keeps unknown keys, and a corrupt one is set separately', () => {
  const home = newHome(), file = path.join(home, 'nested/settings.json'), store = new bundle.FileJsonStoreBackend(file, {enabled: false});
  assert.deepEqual(store.read(), {enabled: false});
  assert.equal(existsSync(path.dirname(file)), false, 'a read made a folder');
  assert.equal(store.withLock(raw => ({result: raw.enabled})), false);
  assert.equal(existsSync(file), false, 'a lock without a change wrote the file');
  store.withLock(raw => ({result: null, next: {...raw, enabled: true}}));
  assert.equal(readFileSync(file, 'utf8'), '{\n  "enabled": true\n}');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  // A file with a key this code does not know keeps it; the file is written with two-space indentation.
  writeFileSync(file, '{"enabled":true,"later":[1,2]}');
  store.withLock(raw => ({result: null, next: {...raw, enabled: false}}));
  assert.equal(readFileSync(file, 'utf8'), '{\n  "enabled": false,\n  "later": [\n    1,\n    2\n  ]\n}');
  const stamp = statSync(file).mtimeMs;
  store.withLock(raw => ({result: null, next: {...raw}}));
  assert.equal(statSync(file).mtimeMs, stamp, 'an unchanged value rewrote the file');
  assert.deepEqual(readdirSync(path.dirname(file)), ['settings.json'], 'a lock or a temporary file was left behind');
  // A failed change leaves the file and frees the lock.
  assert.throws(() => store.withLock(() => { throw Error('no'); }), /no/);
  assert.equal(store.withLock(raw => ({result: raw.enabled})), false);
  // A lock that cannot be let go after a locked write (the boundary refused it at shutdown) is noted as untracked work.
  let noted = 0, refuse = false;
  const bounded = new bundle.FileJsonStoreBackend(path.join(home, 'bounded.json'), {n: 0}, {noteUntracked: () => noted++,
    write: work => { if (refuse) throw Error('AUX_BROKER_CLOSED'); return work(); }});
  bounded.withLock(raw => (refuse = true, {result: null}));
  assert.equal(noted, 1);
  rmdirSync(path.join(home, 'bounded.json.lock'));
  // A lock left by a process that died is taken over once it is stale (30 seconds).
  mkdirSync(`${file}.lock`);
  const old = new Date(Date.now() - 31_000);
  utimesSync(`${file}.lock`, old, old);
  assert.equal(store.withLock(raw => ({result: raw.enabled})), false);
  // A file that does not parse is set separately, not lost, and the store carries on from its recovered value or its defaults.
  writeFileSync(file, '{"enabled":');
  const seen = [], healing = new bundle.FileJsonStoreBackend(file, {enabled: false}, {recover: () => ({enabled: true, recovered: true}), onCorrupt: (...event) => seen.push(event)});
  assert.deepEqual(healing.read(), {enabled: true, recovered: true});
  const backups = readdirSync(path.dirname(file)).filter(name => name.startsWith('settings.json.corrupt-'));
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(path.join(path.dirname(file), backups[0]), 'utf8'), '{"enabled":');
  assert.deepEqual([JSON.parse(readFileSync(file, 'utf8')), seen.length, seen[0][0]], [{enabled: true, recovered: true}, 1, file]);
});

test('cached JSON follows same-size edits even when the editor preserves modification time', async () => {
  const file = path.join(newHome(), 'cached.json');
  const timestamp = new Date('2026-01-01T00:00:00Z');
  const edit = n => {
    writeFileSync(file, JSON.stringify({n}));
    utimesSync(file, timestamp, timestamp);
  };
  edit(1);
  const sync = new SourceFileJsonStoreBackend(file, {});
  const asyncReader = new SourceFileJsonStoreBackend(file, {});
  sync.read().n = 99;
  assert.deepEqual(sync.read(), {n: 1});
  assert.deepEqual(await asyncReader.readAsync(), {n: 1});
  edit(2);
  assert.deepEqual(sync.read(), {n: 2});
  assert.deepEqual(await asyncReader.readAsync(), {n: 2});
});

test('an async JSON lock waits and writes without stopping the event loop', async () => {
  const home = newHome(), file = path.join(home, 'async/settings.json');
  mkdirSync(path.dirname(file), {recursive: true});
  mkdirSync(`${file}.lock`);
  let ticks = 0;
  const tick = setInterval(() => { ticks++; }, 5);
  const release = setTimeout(() => rmdirSync(`${file}.lock`), 60);
  try {
    const store = new bundle.FileJsonStoreBackend(file, {n: 0});
    assert.equal(await store.withLockAsync(raw => ({result: raw.n, next: {...raw, n: 1}})), 0);
    assert.ok(ticks > 0, 'the lock wait blocked the event loop');
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {n: 1});
    assert.deepEqual(readdirSync(path.dirname(file)), ['settings.json'], 'an async lock or temporary file was left behind');
  } finally {
    clearInterval(tick);
    clearTimeout(release);
  }
});

test('async JSON locks serialize cleanly under a write boundary, settle failures, and refuse same-process sync deadlock without freezing', async () => {
  const home = newHome(), file = path.join(home, 'boundary/settings.json');
  const boundary = createWriteBoundary();
  const store = new SourceFileJsonStoreBackend(file, {n: 0}, {
    write: work => boundary.sync(work),
    writeAsync: work => boundary.awaited(work),
    noteUntracked: () => boundary.noteUntracked(),
  });
  let holdFirst, enteredFirst;
  const firstStarted = new Promise(resolve => { enteredFirst = resolve; });
  const firstRelease = new Promise(resolve => { holdFirst = resolve; });
  const first = store.withLockAsync(async raw => {
    enteredFirst();
    await firstRelease;
    return {result: 'first', next: {...raw, n: raw.n + 1}};
  });
  await firstStarted;
  // A stray synchronous withLock while the same process holds the async lock fails immediately instead of freezing for 5s.
  const startedSync = Date.now();
  assert.throws(() => store.withLock(raw => ({result: raw.n})), /locked asynchronously in this process/);
  assert.ok(Date.now() - startedSync < 500, 'sync caller returned immediately instead of spinning in Atomics.wait');
  // Concurrent async writers serialize cleanly and a failing callback settles cleanly without poisoning shutdown.
  const second = store.withLockAsync(raw => ({result: 'second', next: {...raw, n: raw.n + 10}}));
  const failing = store.withLockAsync(() => { throw Error('bad settings value'); });
  holdFirst();
  assert.deepEqual(await Promise.all([first, second]), ['first', 'second']);
  await assert.rejects(failing, /bad settings value/);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {n: 11});
  assert.deepEqual(readdirSync(path.dirname(file)), ['settings.json']);
  // The write boundary must shut down cleanly (no poisoned operationFailure from contention or callback errors).
  await boundary.beginShutdown();
});

test('the registry makes one local account for a new home, and every Space shares the installation\'s account', () => {
  const home = newHome(), data = bundle.createDataLayer({controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')}), {accounts} = data;
  const changes = [];
  accounts.onChange(ids => changes.push(ids));
  accounts.ensureInitial();
  accounts.ensureInitial();
  const [first] = accounts.getAll().accounts;
  assert.deepEqual(Object.keys(first), ['id', 'name', 'provider', 'mode', 'authStatus', 'analyticsId', 'createdAt', 'incarnationId']);
  assert.deepEqual([first.id, first.name, first.provider, first.mode, first.authStatus], [0, 'Local Account', 'anonymous', 'local', 'active']);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(data.paths.accountsJson, 'utf8'))).sort(),
    ['accounts', 'currentAccountId', 'installationAccountId', 'lastAllocatedAccountId', 'localBootstraps', 'profileAccountBindings', 'profileBindings', 'sessions', 'version']);
  assert.equal(statSync(data.paths.accountsJson).mode & 0o777, 0o600);
  assert.ok(existsSync(data.paths.accountRoot(0)) && existsSync(data.paths.accountTaskRoot(0)));

  const profile = {profileId: 'contract-profile', chromiumProfileId: 'Default', profilePath: 'Default', profileIndex: 0};
  assert.deepEqual(accounts.ensureProfileAccount(profile), first);
  const written = statSync(data.paths.accountsJson).mtimeMs;
  assert.deepEqual(accounts.ensureProfileAccount(profile), first);
  assert.equal(statSync(data.paths.accountsJson).mtimeMs, written, 'asking again rewrote the file');
  assert.equal(accounts.ensureProfileAccount({profileId: 'second-profile'}).id, 0);
  const bindings = accounts.getAll().profileAccountBindings;
  assert.deepEqual(Object.keys(bindings['contract-profile']).sort(), ['accountId', 'profileId', 'profileIndex', 'profilePath', 'updatedAt']);
  assert.deepEqual(Object.keys(bindings['second-profile']).sort(), ['accountId', 'profileId', 'updatedAt']);
  assert.equal(accounts.getAll().accounts.length, 1);

  // A profile the browser has bound to another account does not fall back to the installation's.
  const second = accounts.addAccount({name: 'Work', provider: 'anonymous', mode: 'local'});
  assert.equal(second.id, 1);
  assert.equal(accounts.ensureProfileAccount({profileId: 'work-space', boundAccountId: 1}).id, 1);
  assert.equal(accounts.ensureProfileAccount({profileId: 'work-space'}).id, 1, 'its binding was not kept');
  accounts.setCurrentAccountId(1);
  assert.equal(accounts.getCurrentAccountId(), 1);
  assert.throws(() => accounts.setCurrentAccountId(9), {code: 'NOT_FOUND', message: 'Account not found'});
  assert.equal(accounts.updateAccount(1, {name: 'Studio'}).name, 'Studio');
  assert.deepEqual(Object.keys(accounts.removeProfileBinding({profileId: 'work-space'}, undefined, {keepAccount: true})), ['profileAccountBinding']);
  assert.equal(accounts.removeProfileBinding({profileId: 'never-bound'}), null);
  assert.ok(accounts.getAccount(1));
  // An account left with no profile goes with its last binding (the caller sees it first); the installation's own never does.
  const spare = accounts.addAccount({name: 'Spare', provider: 'anonymous', mode: 'local'}), seenGoing = [];
  accounts.ensureProfileAccount({profileId: 'spare-space', boundAccountId: spare.id});
  const gone = accounts.removeProfileBinding({profileId: 'spare-space'}, account => seenGoing.push(account.name));
  assert.deepEqual([gone.profileAccountBinding.profileId, gone.removedAccountId], ['spare-space', spare.id]);
  assert.deepEqual([accounts.getAccount(spare.id), seenGoing], [undefined, ['Spare']]);
  assert.equal(accounts.removeProfileBinding({profileId: 'contract-profile'}).removedAccountId, undefined);
  assert.ok(accounts.getAccount(0));
  assert.throws(() => accounts.removeProfileBinding({}), {code: 'BAD_REQUEST'});
  accounts.upsertProfileBinding({profileId: 'signed-in', userId: 'user-a', accountId: 1});
  assert.throws(() => accounts.upsertProfileBinding({profileId: 'signed-in', userId: 'user-b'}), {code: 'CONFLICT', appCode: 'AUX_PROFILE_ALREADY_BOUND_TO_DIFFERENT_ACCOUNT'});
  assert.ok(changes.length >= 6);

  // A second registry on the same home (a restart) sees the same state, and gives a new account a new id.
  const restarted = bundle.createDataLayer({controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')}).accounts;
  assert.deepEqual(restarted.getAll(), accounts.getAll());
  // A retired slot is reserved after restart, while its cleanup can still have work to do.
  assert.equal(restarted.addAccount({name: 'Third', provider: 'anonymous', mode: 'local'}).id, spare.id + 1);
});

test('a pre-751 registry pruned by the old writer recovers signed-in Spaces without evicting their peers', () => {
  const home = newHome(), roots = {controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')};
  const {accounts, paths} = bundle.createDataLayer(roots);
  const primary = '00000000-0000-4000-8000-000000000001', isolated = '00000000-0000-4000-8000-000000000002';
  const account = {id: 0, name: 'Synthetic', mode: 'cloud', provider: 'email', userId: 'user-a', authStatus: 'active', createdAt: 1, incarnationId: '00000000-0000-4000-8000-000000000003'};
  const context = (profileId, name, profileIndex) => ({profileId, profilePath: path.join(home, name), profileIndex, bindingVersion: 1, boundAccountId: 0, boundUserId: 'user-a'});
  const main = context(primary, 'Default', 1), other = context(isolated, 'Profile 1', 0);
  const binding = ({profileId, profilePath, profileIndex}) => ({profileId, profilePath, profileIndex, accountId: 0, updatedAt: 1});
  mkdirSync(roots.controlHome, {recursive: true});
  // The older sign-in write could leave just a profileBindings entry, with
  // the most recent sign-in having pruned both the other Space and Default.
  writeFileSync(paths.accountsJson, JSON.stringify({version: 1, currentAccountId: 0, accounts: [account], localBootstraps: {}, sessions: {},
    profileBindings: {[isolated]: {...binding(other), userId: account.userId}}, profileAccountBindings: {}}));
  accounts.ensureInitial();
  const owner = externalOwners(accounts);
  assert.equal(selectedAccountIdentity(accounts, owner, 0, isolated).profileBinding.profilePath, other.profilePath);
  assert.equal(accounts.ensureProfileAccount(main).id, 0);
  assert.equal(selectedAccountIdentity(accounts, owner, 0, primary).profileBinding.profilePath, main.profilePath);
  accounts.upsertProfileBinding({...binding(main), userId: account.userId});
  accounts.upsertProfileBinding({...binding(other), userId: account.userId});
  accounts.setCurrentAccountId(0);
  const restarted = bundle.createDataLayer(roots).accounts;
  restarted.ensureInitial();
  assert.deepEqual(Object.keys(restarted.getAll().profileAccountBindings).sort(), [primary, isolated]);
  assert.equal(restarted.ensureProfileAccount({...other, profileIndex: 3}).id, 0);
  const foreign = restarted.addAccount({mode: 'cloud', provider: 'email', name: 'Other', userId: 'user-b'});
  assert.throws(() => restarted.ensureProfileAccount({...other, boundAccountId: foreign.id, boundUserId: 'user-b'}), {code: 'CONFLICT'});
  assert.equal(restarted.getAll().profileAccountBindings[isolated].accountId, 0);
});

test('the registry repairs what it reads: bindings to accounts that are gone, and two signed-in accounts for one user', () => {
  const home = newHome(), data = bundle.createDataLayer({controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')});
  mkdirSync(path.dirname(data.paths.accountsJson), {recursive: true});
  const account = (id, extra) => ({id, name: `A${id}`, provider: 'email', mode: 'cloud', authStatus: 'active', createdAt: 1000 + id, incarnationId: `i${id}`, ...extra});
  writeFileSync(data.paths.accountsJson, JSON.stringify({version: 1, currentAccountId: 0, accounts: [account(0, {mode: 'local', provider: 'anonymous'}), account(1, {userId: 'u', email: 'A@x.co'}), account(2, {userId: 'u', email: 'a@x.co '})],
    sessions: {1: {accessToken: 'one', refreshToken: 'r', expiresAt: 1}, 2: {accessToken: 'two', refreshToken: 'r', expiresAt: 1}}, localBootstraps: {},
    profileBindings: {gone: {profileId: 'gone', userId: 'x', accountId: 9, updatedAt: 1}, kept: {profileId: 'kept', userId: 'u', accountId: 1, updatedAt: 1}},
    profileAccountBindings: {stale: {profileId: 'stale', accountId: 9, updatedAt: 1}}}));
  data.accounts.ensureInitial();
  const state = JSON.parse(readFileSync(data.paths.accountsJson, 'utf8'));
  assert.deepEqual([Object.keys(state.profileBindings), Object.keys(state.profileAccountBindings), state.profileAccountBindings.kept.accountId], [['kept'], ['kept'], 1]);
  assert.deepEqual(state.accounts.map(row => [row.id, row.authStatus, row.authPausedReason]), [[0, 'active', undefined], [1, 'active', undefined], [2, 'paused', 'duplicate_profile_account']]);
  assert.deepEqual(Object.keys(state.sessions), ['1']);
  // What a client is given never holds a token; the daemon's own read does.
  assert.deepEqual([data.accounts.getAll().sessions, data.accounts.getSession(1).accessToken], [{1: {}}, 'one']);
  // The registry as it was is kept before tokens were dropped, and a file that no longer parses is rebuilt from the newest such copy.
  const backups = path.join(home, 'control/backups/accounts');
  assert.equal(readdirSync(backups).length, 1);
  assert.equal(statSync(path.join(backups, readdirSync(backups)[0])).mode & 0o777, 0o600);
  writeFileSync(data.paths.accountsJson, '{"version":');
  const again = bundle.createDataLayer({controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')}).accounts;
  again.ensureInitial();
  assert.deepEqual(again.allAccountIds(), [0, 1, 2]);
  assert.throws(() => again.addAccount({name: 'Dup', provider: 'email', mode: 'cloud', userId: 'u'}), {code: 'CONFLICT'});
});

test('a registry file this daemon cannot read is refused and left alone', () => {
  const home = newHome(), data = bundle.createDataLayer({controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')});
  mkdirSync(path.dirname(data.paths.accountsJson), {recursive: true});
  const text = JSON.stringify({version: 2, accounts: [], currentAccountId: 0});
  writeFileSync(data.paths.accountsJson, text);
  assert.throws(() => data.accounts.ensureInitial(), /version 2/);
  assert.equal(readFileSync(data.paths.accountsJson, 'utf8'), text);
});

test('every change of the registry runs inside the host\'s lock, with the folder lock inside it; a tampered lock is refused', () => {
  const home = newHome(), held = [];
  let inside = 0;
  const registryLock = fn => {
    inside++;
    try {
      return fn();
    } finally {
      inside--;
    }
  };
  const data = bundle.createDataLayer({controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')}, {registryLock: fn => {
    held.push(existsSync(`${data.paths.accountsJson}.lock`));
    return registryLock(() => {
      const result = fn();
      return result;
    });
  }});
  data.accounts.ensureInitial();
  assert.ok(held.length > 0, 'the host lock was not taken');
  assert.deepEqual([...new Set(held)], [false], 'the folder lock was taken before the host lock');
  assert.equal(inside, 0);
  data.close();
  // The binding's member, read loosely as today's daemon reads it on the real host: any own property
  // whose value is a function, writable and configurable included; called detached from the binding.
  const binding = member => Object.defineProperty({}, 'withAccountRegistryLock', member);
  const calls = [];
  for (const shape of [{writable: false}, {writable: true, configurable: true}]) {
    const lock = bundle.nativeRegistryLock(binding({value: function (fn) { calls.push(this === undefined ? 'detached' : 'bound'); return fn(); }, ...shape}));
    assert.equal(lock(() => 7), 7);
  }
  assert.deepEqual(calls, ['detached', 'detached']);
  assert.equal(bundle.nativeRegistryLock(null), undefined);
  for (const tampered of [{}, {get: () => () => {}}, {value: 'not a function', writable: false}])
    assert.throws(() => bundle.nativeRegistryLock(binding(tampered)), {name: 'ConfigError'});
});

test('every connection is made by the opener given, migrations included; the account check is the caller\'s when given', () => {
  const home = newHome(), opened = [], checked = [];
  const data = bundle.createDataLayer({controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')}, {
    openDatabase: file => (opened.push(path.basename(file)), new DatabaseSync(file)), requireAccount: accountId => { checked.push(accountId); if (accountId === 9) throw Error('Account 9 not found'); }});
  // Account 3 exists only in the caller's registry: the check given is the one asked.
  assert.equal(data.stateSqlite(3).prepare('PRAGMA user_version').get().user_version, 20);
  data.ledgerSqlite(3);
  assert.deepEqual(opened, ['state.db', 'ledger.db'], 'a connection was made without the opener');
  assert.throws(() => data.stateSqlite(9), /Account 9 not found/);
  assert.deepEqual(checked, [3, 3, 9]);
  data.close();
});

test('CORE-9: closing runs PRAGMA optimize, then folds the write-ahead log back, on each database the layer opened', () => {
  const home = newHome(), statements = [];
  const data = bundle.createDataLayer({controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')}, {openDatabase: file => {
    const database = new DatabaseSync(file), exec = database.exec.bind(database);
    database.exec = sql => (statements.push([path.basename(file), sql]), exec(sql));
    return database;
  }});
  data.accounts.ensureInitial();
  data.stateSqlite(0);
  data.ledgerSqlite(0);
  statements.length = 0;
  data.close();
  assert.deepEqual(statements, [['state.db', 'PRAGMA optimize'], ['state.db', 'PRAGMA wal_checkpoint(TRUNCATE)'], ['ledger.db', 'PRAGMA optimize'], ['ledger.db', 'PRAGMA wal_checkpoint(TRUNCATE)']]);
});

