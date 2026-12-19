/* See THIRD_PARTY.md for applicable source credits. */

export const SEARCH_INDEX = 'aux_chat_search';
export const TITLE_SEARCH_INDEX = 'aux_chat_title_search';
const STATE_TABLE = 'aux_chat_search_state';
const TRIGGERS = ['aux_chat_search_insert', 'aux_chat_search_update', 'aux_chat_search_delete'];
const TITLE_TRIGGERS = ['aux_chat_title_search_insert', 'aux_chat_title_search_update', 'aux_chat_title_search_delete'];
const INDEX_SCHEMA_VERSION = '2';

/** The newest index hits a streamed query reads, the turns a scan reads, chunk backfill size, and snippet sizing. */
const SCAN_LIMIT = 20_000;
const STREAM_HIT_LIMIT = SCAN_LIMIT * 2;
const SNIPPET_LENGTH = 240;
const SNIPPET_LEAD = 24;
const DEFAULT_CHUNK_SIZE = 250;
const ROWID_STRIDE = 4;

const WRAPPING_QUOTES = /^\s*["'`“”‘’]+|["'`“”‘’]+\s*$/g;
const NON_ASCII = /[\u0080-\uffff]/;
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** The query's words, folded as the index stores text: wrapping quotes gone, curly apostrophes straight. */
export function searchTokens(query) {
  const folded = String(query ?? '').replace(WRAPPING_QUOTES, '').normalize('NFC').replace(/[‘’]/g, '\'');
  const tokens = folded.split(/\s+/).filter(Boolean);
  return {
    long: tokens.filter(token => Array.from(token).length >= 3),
    short: tokens.filter(token => Array.from(token).length < 3),
  };
}

/** Whether a short token is searchable: >= 2 chars, or >= 1 CJK ideograph/kana/hangul char. */
function isSearchableShortToken(token) {
  const chars = Array.from(token);
  return chars.length >= 2 || (chars.length === 1 && CJK_CHAR.test(token));
}

/** SQLite's lower() folds ASCII only, so a short non-ASCII token is checked across its case/diacritic spellings.
 * Caseless scripts (CJK, emoji) stay unexpanded. */
export function shortTokenSpellings(token) {
  const forms = char => {
    const plain = char.normalize('NFD').replace(/\p{M}/gu, '');
    const upper = char.toUpperCase();
    const plainUpper = plain.toUpperCase();
    const out = [char];
    if (upper !== char) out.push(upper);
    if (plain !== char && !out.includes(plain)) out.push(plain);
    if (plainUpper !== plain && !out.includes(plainUpper)) out.push(plainUpper);
    return out;
  };
  return [...new Set(Array.from(token).reduce((prefixes, char) => prefixes.flatMap(prefix => forms(char).map(form => prefix + form)), ['']))];
}

/** Up to SNIPPET_LENGTH characters from a few words before the match, whitespace collapsed, with ellipses where cut. */
export function buildSnippet(text, matchStart) {
  let start = Math.max(0, matchStart - SNIPPET_LEAD);
  const wordStart = text.slice(start, matchStart).search(/\s/);
  if (start > 0 && wordStart !== -1) start += wordStart + 1;
  if (/[\udc00-\udfff]/.test(text[start] ?? '')) start++;
  const rawEnd = Math.min(text.length, start + SNIPPET_LENGTH * 2);
  const shown = text.slice(start, rawEnd).replace(/\*\*|`+/g, '').replace(/\s+/g, ' ').trim();
  let end = Math.min(shown.length, SNIPPET_LENGTH - 2);
  if (/[\udc00-\udfff]/.test(shown[end] ?? '')) end--;
  return `${start > 0 ? '…' : ''}${shown.slice(0, end)}${end < shown.length || rawEnd < text.length ? '…' : ''}`;
}

// SQL expressions extracting searchable text from JSON columns. CASE guards json_extract so malformed rows never break writes.
const fold = sql => `replace(replace(${sql}, '’', ''''), '‘', '''')`;
const partsText = parts => `(SELECT group_concat(json_extract(part.value, '$.text'), char(10)) FROM json_each(${parts}) AS part
  WHERE CASE WHEN part.type = 'object' THEN json_extract(part.value, '$.type') END = 'text')`;

const userMessagesText = (row, col) => `(SELECT group_concat(CASE json_type(message.value, '$.content')
    WHEN 'text' THEN json_extract(message.value, '$.content')
    WHEN 'array' THEN ${partsText("json_extract(message.value, '$.content')")} END, char(10))
  FROM json_each(CASE WHEN json_valid(${row}.${col}) AND json_type(${row}.${col}) = 'array' THEN ${row}.${col} ELSE '[]' END) AS message
  WHERE CASE WHEN message.type = 'object' THEN json_extract(message.value, '$.role') END IN ('user', 'steering'))`;

const userText = (row, cols) => cols.hasSteering
  ? fold(`trim(coalesce(${userMessagesText(row, 'user_message')}, '') || char(10) || coalesce(${userMessagesText(row, 'steering_messages')}, ''), char(10))`)
  : fold(userMessagesText(row, 'user_message'));

const assistantText = row => fold(`CASE WHEN json_valid(${row}.final_assistant_message) AND json_type(${row}.final_assistant_message, '$[0].content') = 'array'
  THEN ${partsText(`json_extract(${row}.final_assistant_message, '$[0].content')`)} END`);

/** Extracts intermediate assistant text, tool call names + concise arguments, and tool result text/sources. */
const arrayActivitySql = (row, col) => `(SELECT group_concat(
  CASE
    WHEN message.type <> 'object' THEN NULL
    WHEN json_extract(message.value, '$.role') = 'assistant' AND json_type(message.value, '$.content') = 'array' THEN (
      SELECT group_concat(
        CASE
          WHEN part.type <> 'object' THEN NULL
          WHEN json_extract(part.value, '$.type') = 'text' THEN json_extract(part.value, '$.text')
          WHEN json_extract(part.value, '$.type') = 'toolCall' THEN
            coalesce(json_extract(part.value, '$.name'), '') || ' ' || substr(coalesce(json_extract(part.value, '$.arguments'), ''), 1, 512)
        END, char(10))
      FROM json_each(json_extract(message.value, '$.content')) AS part
    )
    WHEN json_extract(message.value, '$.role') = 'toolResult' THEN
      coalesce(json_extract(message.value, '$.toolName'), '') ||
      CASE WHEN json_type(message.value, '$.content') = 'array'
        THEN ' ' || coalesce(${partsText("json_extract(message.value, '$.content')")}, '')
        ELSE ''
      END ||
      CASE WHEN json_type(message.value, '$.details.sources') = 'array'
        THEN ' ' || coalesce((SELECT group_concat(coalesce(json_extract(src.value, '$.title'), '') || ' ' || coalesce(json_extract(src.value, '$.url'), ''), ' ')
          FROM json_each(json_extract(message.value, '$.details.sources')) AS src WHERE src.type = 'object'), '')
        ELSE ''
      END
  END, char(10))
  FROM json_each(CASE WHEN json_valid(${row}.${col}) AND json_type(${row}.${col}) = 'array' THEN ${row}.${col} ELSE '[]' END) AS message)`;

function activityText(row, cols) {
  const sources = [];
  if (cols.hasActivity) sources.push(`coalesce(${arrayActivitySql(row, 'activity_messages')}, '')`);
  if (cols.hasTrailing) sources.push(`coalesce(${arrayActivitySql(row, 'trailing_messages')}, '')`);
  if (!sources.length) return 'NULL';
  return fold(`nullif(trim(${sources.join(` || char(10) || `)}, char(10) || ' '), '')`);
}

function detectColumns(db) {
  const sessionCols = new Set(db.prepare('PRAGMA table_info(sessions)').all().map(row => row.name));
  const turnCols = new Set(db.prepare('PRAGMA table_info(session_turns)').all().map(row => row.name));
  return {
    hasTitle: sessionCols.has('title'),
    hasRoutineId: sessionCols.has('routine_id'),
    hasTrigger: sessionCols.has('trigger'),
    hasUpdatedAt: sessionCols.has('updated_at'),
    hasCreatedAt: sessionCols.has('created_at'),
    hasProjectId: sessionCols.has('project_id'),
    hasActivity: turnCols.has('activity_messages'),
    hasTrailing: turnCols.has('trailing_messages'),
    hasSteering: turnCols.has('steering_messages'),
    hasStartedAt: turnCols.has('started_at'),
    hasLastTs: turnCols.has('last_message_timestamp'),
  };
}

function buildTurnInsertRows(row, cols) {
  const parts = [
    `INSERT INTO ${SEARCH_INDEX} (rowid, text) SELECT ${row}.id * ${ROWID_STRIDE}, text FROM (SELECT ${userText(row, cols)} AS text) WHERE text IS NOT NULL AND text <> '';`,
    `INSERT INTO ${SEARCH_INDEX} (rowid, text) SELECT ${row}.id * ${ROWID_STRIDE} + 1, text FROM (SELECT ${assistantText(row)} AS text) WHERE text IS NOT NULL AND text <> '';`,
  ];
  if (cols.hasActivity || cols.hasTrailing) {
    parts.push(`INSERT INTO ${SEARCH_INDEX} (rowid, text) SELECT ${row}.id * ${ROWID_STRIDE} + 2, text FROM (SELECT ${activityText(row, cols)} AS text) WHERE text IS NOT NULL AND text <> '';`);
  }
  return parts.join('\n  ');
}

function buildIndexDdl(cols) {
  const watchedCols = ['user_message', 'final_assistant_message'];
  const updateGuards = ['old.user_message IS NOT new.user_message', 'old.final_assistant_message IS NOT new.final_assistant_message'];
  if (cols.hasSteering) { watchedCols.push('steering_messages'); updateGuards.push('old.steering_messages IS NOT new.steering_messages'); }
  if (cols.hasActivity) { watchedCols.push('activity_messages'); updateGuards.push('old.activity_messages IS NOT new.activity_messages'); }
  if (cols.hasTrailing) { watchedCols.push('trailing_messages'); updateGuards.push('old.trailing_messages IS NOT new.trailing_messages'); }

  const deleteTurn = `DELETE FROM ${SEARCH_INDEX} WHERE rowid IN (old.id * ${ROWID_STRIDE}, old.id * ${ROWID_STRIDE} + 1, old.id * ${ROWID_STRIDE} + 2);`;
  const statements = [
    `CREATE TABLE IF NOT EXISTS ${STATE_TABLE} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
    `CREATE VIRTUAL TABLE IF NOT EXISTS ${SEARCH_INDEX} USING fts5(text, tokenize = 'trigram')`,
    `DROP TRIGGER IF EXISTS aux_chat_search_insert`,
    `DROP TRIGGER IF EXISTS aux_chat_search_update`,
    `DROP TRIGGER IF EXISTS aux_chat_search_delete`,
    `CREATE TRIGGER aux_chat_search_insert AFTER INSERT ON session_turns BEGIN ${buildTurnInsertRows('new', cols)} END`,
    `CREATE TRIGGER aux_chat_search_update AFTER UPDATE OF ${watchedCols.join(', ')} ON session_turns
      WHEN ${updateGuards.join(' OR ')} BEGIN ${deleteTurn} ${buildTurnInsertRows('new', cols)} END`,
    `CREATE TRIGGER aux_chat_search_delete AFTER DELETE ON session_turns BEGIN ${deleteTurn} END`,
  ];
  if (cols.hasTitle) {
    statements.push(
      `CREATE VIRTUAL TABLE IF NOT EXISTS ${TITLE_SEARCH_INDEX} USING fts5(title, tokenize = 'trigram')`,
      `DROP TRIGGER IF EXISTS aux_chat_title_search_insert`,
      `DROP TRIGGER IF EXISTS aux_chat_title_search_update`,
      `DROP TRIGGER IF EXISTS aux_chat_title_search_delete`,
      `CREATE TRIGGER aux_chat_title_search_insert AFTER INSERT ON sessions WHEN new.title IS NOT NULL AND new.title <> '' BEGIN
        INSERT INTO ${TITLE_SEARCH_INDEX} (rowid, title) VALUES (new.rowid, ${fold('new.title')}); END`,
      `CREATE TRIGGER aux_chat_title_search_update AFTER UPDATE OF title ON sessions WHEN old.title IS NOT new.title BEGIN
        DELETE FROM ${TITLE_SEARCH_INDEX} WHERE rowid = old.rowid;
        INSERT INTO ${TITLE_SEARCH_INDEX} (rowid, title) SELECT new.rowid, ${fold('new.title')} WHERE new.title IS NOT NULL AND new.title <> ''; END`,
      `CREATE TRIGGER aux_chat_title_search_delete AFTER DELETE ON sessions BEGIN
        DELETE FROM ${TITLE_SEARCH_INDEX} WHERE rowid = old.rowid; END`,
    );
  }
  return statements;
}

// Chats a search may show: root chats that aren't incognito or ephemeral; archived ones when asked.
const ELIGIBLE = `sessions.parent_id IS NULL AND sessions.incognito = 0 AND sessions.ephemeral = 0 AND (? = 1 OR sessions.archived_at IS NULL)`;

function isClosedError(error) {
  return error?.code === 'ERR_INVALID_STATE' || error?.code === 'AUX_BROKER_CLOSED' || error?.code === 'AUX_BROKER_OWNER_UNAVAILABLE';
}

function roleFromSlot(slot) {
  if (slot === 0) return 'user';
  if (slot === 1) return 'assistant';
  return 'activity';
}

/** `database(accountId)` returns the account's state.db client (`node:sqlite`). */
export function createChatSearch(database, {logger, chunkSize = DEFAULT_CHUNK_SIZE} = {}) {
  /** Per account: `true` when FTS5 schema + full backfill is ready; `false` when FTS5 is unavailable. */
  const ready = new Map();
  /** Per account: cached schema capabilities detected via PRAGMA table_info. */
  const columnsCache = new Map();
  /** Per account: active async chunked backfill state. */
  const backfills = new Map();
  const warmupScheduled = new Set();

  const getDb = accountId => {
    const db = database(accountId);
    if (!db || ('isOpen' in db && !db.isOpen)) return null;
    return db;
  };

  const getCols = (accountId, db) => {
    let cols = columnsCache.get(accountId);
    if (!cols) {
      cols = detectColumns(db);
      columnsCache.set(accountId, cols);
    }
    return cols;
  };

  const readState = (db, key) => {
    try {
      return db.prepare(`SELECT value FROM ${STATE_TABLE} WHERE key = ?`).get(key)?.value;
    } catch {
      return undefined;
    }
  };

  const writeState = (db, key, value) => {
    db.prepare(`INSERT INTO ${STATE_TABLE} (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, String(value));
  };

  const hasCurrentIndexObjects = (db, cols) => {
    const required = [SEARCH_INDEX, ...TRIGGERS, STATE_TABLE];
    if (cols.hasTitle) required.push(TITLE_SEARCH_INDEX, ...TITLE_TRIGGERS);
    const placeholders = required.map(() => '?').join(', ');
    const present = db.prepare(`SELECT count(*) AS count FROM sqlite_master WHERE name IN (${placeholders})`).get(...required);
    if (Number(present?.count) !== required.length) return false;
    return readState(db, 'version') === INDEX_SCHEMA_VERSION;
  };

  /** Creates FTS5 tables/triggers and initializes backfill cursors without performing a full-table synchronous scan. */
  const initializeSchema = (accountId, db, cols) => {
    if (hasCurrentIndexObjects(db, cols)) return;
    db.exec('BEGIN');
    try {
      for (const statement of buildIndexDdl(cols)) db.exec(statement);
      db.exec(`DELETE FROM ${SEARCH_INDEX}`);
      if (cols.hasTitle) db.exec(`DELETE FROM ${TITLE_SEARCH_INDEX}`);
      const maxTurn = Number(db.prepare('SELECT coalesce(max(id), 0) AS m FROM session_turns').get()?.m ?? 0);
      const maxSession = cols.hasTitle ? Number(db.prepare('SELECT coalesce(max(rowid), 0) AS m FROM sessions').get()?.m ?? 0) : 0;
      writeState(db, 'version', INDEX_SCHEMA_VERSION);
      writeState(db, 'turn_cursor', '0');
      writeState(db, 'turn_target', String(maxTurn));
      writeState(db, 'title_cursor', '0');
      writeState(db, 'title_target', String(maxSession));
      writeState(db, 'complete', maxTurn === 0 && maxSession === 0 ? '1' : '0');
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  };

  /** Backfills at most one bounded chunk (`limit` turns + titles). Returns true when the entire backfill is complete. */
  const backfillOneChunk = (db, cols, limit) => {
    if (readState(db, 'complete') === '1') return true;
    const turnCursor = Number(readState(db, 'turn_cursor') ?? 0);
    const turnTarget = Number(readState(db, 'turn_target') ?? 0);
    const titleCursor = Number(readState(db, 'title_cursor') ?? 0);
    const titleTarget = Number(readState(db, 'title_target') ?? 0);

    db.exec('BEGIN');
    try {
      let nextTurnCursor = turnCursor;
      if (turnCursor < turnTarget) {
        const rows = db.prepare(
          'SELECT id FROM session_turns WHERE id > ? AND id <= ? ORDER BY id ASC LIMIT ?',
        ).all(turnCursor, turnTarget, limit);
        if (rows.length > 0) {
          const minId = rows[0].id;
          const maxId = rows[rows.length - 1].id;
          // Clear any rows in this chunk range (triggers might have updated a row during backfill).
          db.prepare(`DELETE FROM ${SEARCH_INDEX} WHERE rowid >= ? AND rowid <= ?`)
            .run(minId * ROWID_STRIDE, maxId * ROWID_STRIDE + 2);
          db.prepare(
            `INSERT INTO ${SEARCH_INDEX} (rowid, text) SELECT id * ${ROWID_STRIDE}, text FROM (SELECT session_turns.id, ${userText('session_turns', cols)} AS text FROM session_turns WHERE id >= ? AND id <= ?) WHERE text IS NOT NULL AND text <> ''`,
          ).run(minId, maxId);
          db.prepare(
            `INSERT INTO ${SEARCH_INDEX} (rowid, text) SELECT id * ${ROWID_STRIDE} + 1, text FROM (SELECT session_turns.id, ${assistantText('session_turns')} AS text FROM session_turns WHERE id >= ? AND id <= ?) WHERE text IS NOT NULL AND text <> ''`,
          ).run(minId, maxId);
          if (cols.hasActivity || cols.hasTrailing) {
            db.prepare(
              `INSERT INTO ${SEARCH_INDEX} (rowid, text) SELECT id * ${ROWID_STRIDE} + 2, text FROM (SELECT session_turns.id, ${activityText('session_turns', cols)} AS text FROM session_turns WHERE id >= ? AND id <= ?) WHERE text IS NOT NULL AND text <> ''`,
            ).run(minId, maxId);
          }
          nextTurnCursor = maxId;
        } else {
          nextTurnCursor = turnTarget;
        }
        writeState(db, 'turn_cursor', String(nextTurnCursor));
      }

      let nextTitleCursor = titleCursor;
      if (cols.hasTitle && titleCursor < titleTarget) {
        const sRows = db.prepare(
          'SELECT rowid FROM sessions WHERE rowid > ? AND rowid <= ? ORDER BY rowid ASC LIMIT ?',
        ).all(titleCursor, titleTarget, limit);
        if (sRows.length > 0) {
          const minRow = sRows[0].rowid;
          const maxRow = sRows[sRows.length - 1].rowid;
          db.prepare(`DELETE FROM ${TITLE_SEARCH_INDEX} WHERE rowid >= ? AND rowid <= ?`).run(minRow, maxRow);
          db.prepare(
            `INSERT INTO ${TITLE_SEARCH_INDEX} (rowid, title) SELECT rowid, ${fold('title')} FROM sessions WHERE rowid >= ? AND rowid <= ? AND title IS NOT NULL AND title <> ''`,
          ).run(minRow, maxRow);
          nextTitleCursor = maxRow;
        } else {
          nextTitleCursor = titleTarget;
        }
        writeState(db, 'title_cursor', String(nextTitleCursor));
      }

      const done = nextTurnCursor >= turnTarget && (!cols.hasTitle || nextTitleCursor >= titleTarget);
      if (done) writeState(db, 'complete', '1');
      db.exec('COMMIT');
      return done;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  };

  /** Runs remaining backfill chunks asynchronously via `setImmediate`, yielding after every chunk. */
  const scheduleAsyncBackfill = (accountId, limit = chunkSize) => {
    const existing = backfills.get(accountId);
    if (existing) return existing.promise;
    const state = {chunks: 0, promise: null};
    state.promise = new Promise(resolve => {
      const step = () => {
        try {
          const db = getDb(accountId);
          if (!db) {
            backfills.delete(accountId);
            resolve(false);
            return;
          }
          const cols = getCols(accountId, db);
          initializeSchema(accountId, db, cols);
          state.chunks++;
          const done = backfillOneChunk(db, cols, limit);
          if (done) {
            ready.set(accountId, true);
            backfills.delete(accountId);
            resolve(true);
            return;
          }
          setImmediate(step);
        } catch (error) {
          backfills.delete(accountId);
          if (!isClosedError(error)) {
            if (!ready.has(accountId)) logger?.warn?.('[ChatSearch] No full-text index; searches scan recent turns', {accountId, error: error?.message});
            ready.set(accountId, false);
          }
          resolve(false);
        }
      };
      setImmediate(step);
    });
    backfills.set(accountId, state);
    return state.promise;
  };

  /** Ensures the FTS5 index exists. With `{async: true}` runs at most one bounded chunk synchronously and yields
   * remaining chunks across `setImmediate` ticks; default `{async: false}` drains in chunks synchronously for callers
   * that immediately require a complete index. */
  const ensureIndex = (accountId, {async: runAsync = false, chunkSize: stepLimit = chunkSize} = {}) => {
    if (ready.get(accountId) === true) return true;
    try {
      const db = getDb(accountId);
      if (!db) return false;
      const cols = getCols(accountId, db);
      initializeSchema(accountId, db, cols);
      if (readState(db, 'complete') === '1') {
        ready.set(accountId, true);
        return true;
      }
      if (runAsync) {
        const done = backfillOneChunk(db, cols, stepLimit);
        if (done) {
          ready.set(accountId, true);
          return true;
        }
        scheduleAsyncBackfill(accountId, stepLimit);
        return false;
      }
      while (!backfillOneChunk(db, cols, stepLimit)) {
        // Bounded chunked transactions keep WAL writes incremental even in synchronous mode.
      }
      ready.set(accountId, true);
      return true;
    } catch (error) {
      if (isClosedError(error)) return false;
      if (!ready.has(accountId)) logger?.warn?.('[ChatSearch] No full-text index; searches scan recent turns', {accountId, error: error?.message});
      ready.set(accountId, false);
      return false;
    }
  };

  const hasWarmIndex = accountId => {
    const cached = ready.get(accountId);
    if (cached !== undefined) return cached;
    try {
      const db = getDb(accountId);
      if (!db) return false;
      const cols = getCols(accountId, db);
      if (hasCurrentIndexObjects(db, cols) && readState(db, 'complete') === '1') {
        ready.set(accountId, true);
        return true;
      }
    } catch {
      return false;
    }
    return false;
  };

  const scheduleWarmIndex = accountId => {
    if (ready.has(accountId) || warmupScheduled.has(accountId) || backfills.has(accountId)) return;
    warmupScheduled.add(accountId);
    const timer = setImmediate(() => {
      warmupScheduled.delete(accountId);
      if (ready.has(accountId)) return;
      try {
        if (!getDb(accountId)) return;
      } catch {
        return;
      }
      ensureIndex(accountId, {async: true});
    });
    timer.unref?.();
  };

  const buildNarrowFilter = (substrings, spellings, columnExpr) => {
    const clauses = [];
    const params = [];
    for (const token of substrings) {
      clauses.push(`instr(lower(${columnExpr}), ?) > 0`);
      params.push(token);
    }
    if (spellings.length) {
      clauses.push(`NOT EXISTS (SELECT 1 FROM json_each(?) AS token WHERE NOT EXISTS (SELECT 1 FROM json_each(token.value) AS spelling WHERE instr(${columnExpr}, spelling.value) > 0))`);
      params.push(JSON.stringify(spellings));
    }
    return {sql: clauses.length ? ` AND ${clauses.join(' AND ')}` : '', params};
  };

  /**
   * Yields matching hits newest-first: `{sessionId, turnRowId, turnId, role, text}` (covering turns + titles).
   * @param {number} accountId
   * @param {string} query
   * @param {{archived?: boolean; includeActivity?: boolean; includeTitles?: boolean; includeTurns?: boolean; sessionId?: string}} [options]
   */
  function* hits(accountId, query, {archived = false, includeActivity = true, includeTitles = true, includeTurns = true, sessionId = undefined} = {}) {
    const {long, short} = searchTokens(query);
    if (!long.length && !short.some(isSearchableShortToken)) return;
    const db = getDb(accountId);
    if (!db) return;
    const cols = getCols(accountId, db);

    // Non-blocking: on a cold DB with >chunkSize turns, run 1 fast chunk + schedule async backfill and serve via scan now.
    const indexed = long.length > 0 && ensureIndex(accountId, {async: true});
    const narrowing = short.filter(token => !NON_ASCII.test(token)).map(token => token.toLowerCase());
    const spellings = short.filter(token => NON_ASCII.test(token)).map(shortTokenSpellings);
    const substrings = indexed ? narrowing : [...long.map(token => token.toLowerCase()), ...narrowing];
    const sessionGuard = sessionId ? ' AND sessions.id = ?' : '';
    const sessionParams = sessionId ? [sessionId] : [];
    const slotGuard = includeActivity ? '' : ` AND (${SEARCH_INDEX}.rowid % ${ROWID_STRIDE}) < 2`;
    const warmSlotGuard = includeActivity ? '' : ` AND (hit.rowid % ${ROWID_STRIDE}) < 2`;

    if (indexed) {
      const match = long.map(token => `"${token.replaceAll('"', '""')}"`).join(' ');
      if (includeTurns) {
        const filter = buildNarrowFilter(substrings, spellings, `${SEARCH_INDEX}.text`);
        const turnIter = db.prepare(`SELECT turns.session_id AS sessionId, turns.id AS turnRowId, coalesce(turns.turn_id, 'row:' || turns.id) AS turnId,
            ${SEARCH_INDEX}.rowid % ${ROWID_STRIDE} AS slot, ${SEARCH_INDEX}.text
          FROM ${SEARCH_INDEX} JOIN session_turns AS turns ON turns.id = ${SEARCH_INDEX}.rowid / ${ROWID_STRIDE} JOIN sessions ON sessions.id = turns.session_id
          WHERE ${SEARCH_INDEX} MATCH ? AND ${ELIGIBLE}${sessionGuard}${slotGuard}${filter.sql}
          ORDER BY ${SEARCH_INDEX}.rowid DESC LIMIT ${STREAM_HIT_LIMIT}`)
          .iterate(match, archived ? 1 : 0, ...sessionParams, ...filter.params);
        for (const row of turnIter) {
          yield {sessionId: row.sessionId, turnRowId: row.turnRowId, turnId: row.turnId, role: roleFromSlot(row.slot), text: row.text};
        }
      }
      if (includeTitles && cols.hasTitle) {
        const titleFilter = buildNarrowFilter(substrings, spellings, `${TITLE_SEARCH_INDEX}.title`);
        const titleIter = db.prepare(`SELECT sessions.id AS sessionId, ${TITLE_SEARCH_INDEX}.title AS text,
            (SELECT coalesce(t.turn_id, 'row:' || t.id) FROM session_turns AS t WHERE t.session_id = sessions.id ORDER BY t.id DESC LIMIT 1) AS turnId
          FROM ${TITLE_SEARCH_INDEX} JOIN sessions ON sessions.rowid = ${TITLE_SEARCH_INDEX}.rowid
          WHERE ${TITLE_SEARCH_INDEX} MATCH ? AND ${ELIGIBLE}${sessionGuard}${titleFilter.sql}
          ORDER BY ${TITLE_SEARCH_INDEX}.rowid DESC LIMIT 500`)
          .iterate(match, archived ? 1 : 0, ...sessionParams, ...titleFilter.params);
        for (const row of titleIter) {
          yield {sessionId: row.sessionId, turnRowId: null, turnId: row.turnId ?? 'title', role: 'title', text: row.text};
        }
      }
      return;
    }

    if (long.length === 0 && hasWarmIndex(accountId)) {
      if (includeTurns) {
        const filter = buildNarrowFilter(substrings, spellings, 'hit.text');
        const warmIter = db.prepare(`SELECT turns.session_id AS sessionId, turns.id AS turnRowId, coalesce(turns.turn_id, 'row:' || turns.id) AS turnId,
            hit.rowid % ${ROWID_STRIDE} AS slot, hit.text
          FROM ${SEARCH_INDEX} AS hit JOIN session_turns AS turns ON turns.id = hit.rowid / ${ROWID_STRIDE} JOIN sessions ON sessions.id = turns.session_id
          WHERE hit.rowid >= ${ROWID_STRIDE} * ((SELECT coalesce(max(id), 0) FROM session_turns) - ${SCAN_LIMIT} + 1) AND ${ELIGIBLE}${sessionGuard}${warmSlotGuard}${filter.sql}
          ORDER BY hit.rowid DESC LIMIT ${STREAM_HIT_LIMIT}`)
          .iterate(archived ? 1 : 0, ...sessionParams, ...filter.params);
        for (const row of warmIter) {
          yield {sessionId: row.sessionId, turnRowId: row.turnRowId, turnId: row.turnId, role: roleFromSlot(row.slot), text: row.text};
        }
      }
      if (includeTitles && cols.hasTitle) {
        const titleFilter = buildNarrowFilter(substrings, spellings, 'hit.title');
        const titleIter = db.prepare(`SELECT sessions.id AS sessionId, hit.title AS text,
            (SELECT coalesce(t.turn_id, 'row:' || t.id) FROM session_turns AS t WHERE t.session_id = sessions.id ORDER BY t.id DESC LIMIT 1) AS turnId
          FROM ${TITLE_SEARCH_INDEX} AS hit JOIN sessions ON sessions.rowid = hit.rowid
          WHERE ${ELIGIBLE}${sessionGuard}${titleFilter.sql}
          ORDER BY hit.rowid DESC LIMIT 500`)
          .iterate(archived ? 1 : 0, ...sessionParams, ...titleFilter.params);
        for (const row of titleIter) {
          yield {sessionId: row.sessionId, turnRowId: null, turnId: row.turnId ?? 'title', role: 'title', text: row.text};
        }
      }
      return;
    }

    if (long.length === 0) scheduleWarmIndex(accountId);

    // Cold scan fallback (while async backfill completes or when FTS5 is unavailable).
    if (includeTurns) {
      const side = (role, textExpr, bit) => `SELECT turns.session_id, turns.id AS turn_row_id, coalesce(turns.turn_id, 'row:' || turns.id) AS turn_id, '${role}' AS role, ${textExpr} AS text, turns.id * ${ROWID_STRIDE} + ${bit} AS rank
        FROM session_turns AS turns JOIN sessions ON sessions.id = turns.session_id
        WHERE turns.id > (SELECT coalesce(max(id), 0) FROM session_turns) - ${SCAN_LIMIT} AND ${ELIGIBLE}${sessionGuard}`;
      const sides = [side('user', userText('turns', cols), 0), side('assistant', assistantText('turns'), 1)];
      const sideParams = [archived ? 1 : 0, ...sessionParams, archived ? 1 : 0, ...sessionParams];
      if (includeActivity && (cols.hasActivity || cols.hasTrailing)) {
        sides.push(side('activity', activityText('turns', cols), 2));
        sideParams.push(archived ? 1 : 0, ...sessionParams);
      }
      const filter = buildNarrowFilter(substrings, spellings, 'row.text');
      const scanIter = db.prepare(`SELECT row.session_id AS sessionId, row.turn_row_id AS turnRowId, row.turn_id AS turnId, row.role, row.text FROM (
          ${sides.join(' UNION ALL ')}) AS row
        WHERE row.text IS NOT NULL AND row.text <> ''${filter.sql} ORDER BY row.rank DESC LIMIT ${STREAM_HIT_LIMIT}`)
        .iterate(...sideParams, ...filter.params);
      for (const row of scanIter) {
        yield {sessionId: row.sessionId, turnRowId: row.turnRowId, turnId: row.turnId, role: row.role, text: row.text};
      }
    }

    if (includeTitles && cols.hasTitle) {
      const titleFilter = buildNarrowFilter(substrings, spellings, 'row.text');
      const titleIter = db.prepare(`SELECT row.session_id AS sessionId, row.turn_id AS turnId, row.text FROM (
          SELECT sessions.id AS session_id,
            (SELECT coalesce(t.turn_id, 'row:' || t.id) FROM session_turns AS t WHERE t.session_id = sessions.id ORDER BY t.id DESC LIMIT 1) AS turn_id,
            ${fold('sessions.title')} AS text, sessions.rowid AS rank
          FROM sessions WHERE sessions.title IS NOT NULL AND sessions.title <> '' AND ${ELIGIBLE}${sessionGuard}
        ) AS row WHERE row.text IS NOT NULL${titleFilter.sql} ORDER BY row.rank DESC LIMIT 500`)
        .iterate(archived ? 1 : 0, ...sessionParams, ...titleFilter.params);
      for (const row of titleIter) {
        yield {sessionId: row.sessionId, turnRowId: null, turnId: row.turnId ?? 'title', role: 'title', text: row.text};
      }
    }
  }

  return {
    ensureIndex,
    /** Starts non-blocking chunked async backfill and resolves `true` when done. */
    ensureIndexAsync: (accountId, {chunkSize: stepLimit = chunkSize} = {}) => {
      if (ready.get(accountId) === true) return Promise.resolve(true);
      return scheduleAsyncBackfill(accountId, stepLimit);
    },
    /** Returns current backfill status for diagnostics & tests. */
    backfillStatus: accountId => ({
      ready: ready.get(accountId) === true,
      inProgress: backfills.has(accountId),
    }),
    /** Waits for any in-progress async backfill for `accountId` to finish. */
    waitForBackfill: accountId => backfills.get(accountId)?.promise ?? Promise.resolve(ready.get(accountId) === true),
    /** Raw streaming hit iterator (used by `session_search` for multi-hit scoring, routine demotion, and echo filtering). */
    hits,
    /** One match per chat, newest first: `{sessionId, match: {turnId, role, snippet}}`. Defaults to message-only (`includeTitles: false`) to preserve `/session/for-chrome/search-chats` and `chats.search` contracts. */
    search(accountId, query, {limit = 50, archived = false, includeActivity = true, includeTitles = false, visible} = {}) {
      const {long, short} = searchTokens(query);
      const seen = new Map();
      const first = [...long, ...short].map(token => token.toLowerCase())[0] ?? '';
      for (const hit of hits(accountId, query, {archived, includeActivity, includeTitles})) {
        if (seen.has(hit.sessionId) || (visible && !visible(hit.sessionId))) continue;
        const at = Math.max(0, hit.text.toLowerCase().indexOf(first));
        seen.set(hit.sessionId, {sessionId: hit.sessionId, match: {turnId: hit.turnId, role: hit.role, snippet: buildSnippet(hit.text, at)}});
        if (seen.size >= limit) break;
      }
      return [...seen.values()];
    },
  };
}
