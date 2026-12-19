/** Reading other tools' stores without writing to them or holding the daemon up: files are read
 * asynchronously line by line, compressed rollouts decompressed off the main thread (zlib's zstd), and SQLite opened so
 * that it creates and changes nothing of theirs (`openReadOnly`). SQLite answers synchronously, so a database's files are
 * first opened and read asynchronously, where the disk and any on-access scanner wait off the main thread, and its queries
 * step a row at a time. Every reader shares one budget of main-thread time per turn of the event loop. Nothing here
 * creates, locks or changes a file of theirs. */
import {closeSync, createReadStream, existsSync, openSync, readSync, statSync} from 'node:fs';
import {open, readFile, readdir, stat} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {createZstdDecompress} from 'node:zlib';
import {childEnvironment} from '../provider-cli/detect.mjs';
import {capture} from '../provider-cli/process.mjs';

/** A JSON value, or undefined for text that isn't one. */
export const parseJson = text => { try { return JSON.parse(text); } catch { return undefined; } };
export const readJson = async file => { try { return JSON.parse(await readFile(file, 'utf8')); } catch { return undefined; } };
export const statOf = async file => { try { return await stat(file); } catch { return undefined; } };

/** The main-thread time all readers together may take in one turn of the event loop. */
const BUDGET_MS = 8;
let turnStarted = performance.now(), nextTurn;
const freshTurn = () => nextTurn ??= new Promise(resolve => setImmediate(() => { nextTurn = undefined; turnStarted = performance.now(); resolve(); }));
/** Gives the event loop a turn once reading, by every reader at once, has held it for the budget: readers call it between
 * small steps, and those waiting go on one after another, each in a turn of its own. */
export async function pause() {
  while (performance.now() - turnStarted > BUDGET_MS) await freshTurn();
}

const CHUNK_BYTES = 1 << 20;
/** Each line of a stream of bytes, `[bytes, broken]`: split at `\n`, without it; the last one too, `broken` false. */
async function* linesIn(chunks) {
  let rest = [];
  for await (const chunk of chunks) {
    let start = 0;
    for (let end; (end = chunk.indexOf(0x0a, start)) !== -1; start = end + 1) {
      const bytes = chunk.subarray(start, end);
      yield [rest.length ? Buffer.concat([...rest, bytes]) : bytes, true];
      rest = [];
    }
    if (start < chunk.length) rest.push(chunk.subarray(start));
  }
  if (rest.length) yield [Buffer.concat(rest), false];
}
/** The records of one line of a JSONL file: broken at a `\r` too (`\r\n`, or one alone), but never at U+2028 or U+2029,
 * which a JSON string may hold as they are (readline breaks lines there, and loses the record). Blank lines and lines that
 * are not JSON give none. */
const recordsIn = bytes => bytes.toString('utf8').split('\r').flatMap(line => {
  const record = line.trim() ? parseJson(line) : undefined;
  return record === undefined ? [] : [record];
});

/** Each JSON line of `file` (`.zst`: decompressed as it streams, on zlib's own threads), parsed, in order, handed to
 * `each(record, index)`, which may return `false` to stop there; lines that are not JSON are skipped. A file of any size
 * reads in constant memory, and the event loop gets a turn every few milliseconds. */
export async function eachJsonLine(file, each) {
  const raw = createReadStream(file, {highWaterMark: CHUNK_BYTES});
  const input = file.endsWith('.zst') ? raw.pipe(createZstdDecompress()) : raw;
  let index = 0;
  try {
    for await (const [bytes] of linesIn(input)) {
      for (const record of recordsIn(bytes)) if (await each(record, index++) === false) return;
      await pause();
    }
  } finally {
    raw.destroy();
    if (input !== raw) input.destroy();
  }
}

const EDGE_BYTES = 4096;
const breakAt = byte => byte === 0x0a || byte === 0x0d;
/** Whether the file open as `handle` (`info` its stat) is the one `mark` read, grown at most: the same file, no shorter,
 * the bytes before where the read stopped as they were, and a last line it took without its break not gone on since. */
async function continues(handle, mark, {dev, ino, size}) {
  if (!mark || mark.dev !== dev || mark.ino !== ino || size < mark.offset) return false;
  const start = mark.offset - mark.edge.length, length = mark.edge.length + (!mark.closed && size > mark.offset ? 1 : 0);
  const bytes = Buffer.alloc(length), {bytesRead} = await handle.read(bytes, 0, length, start);
  return bytesRead === length && bytes.subarray(0, mark.edge.length).equals(mark.edge) && (length === mark.edge.length || breakAt(bytes[length - 1]));
}

/**
 * A JSONL file folded into a value line by line as it grows (a tool appends to a session as it works): `held` is what the
 * last fold of `file` returned, `{value, mark}`. When the file still continues it, `each(value, record, index)` takes only
 * the lines added since, else `init()` starts a value again and every line is taken. Lines are split and parsed as
 * `eachJsonLine` does (`index` counts the records taken), so the value is the one a read from the start would fold. A last
 * line not yet broken is taken while it holds JSON (a read from the start takes it too) and the file read again from its
 * start if the line goes on; else it is left for the read after it is written whole. A plain file only: Codex compresses
 * a rollout by writing it anew. Returns `{value, mark}`.
 */
export async function foldJsonLines(file, held, {init, each}) {
  const handle = await open(file, 'r');
  try {
    const info = await handle.stat();
    let {value, mark} = await continues(handle, held?.mark, info) ? held : {value: init(), mark: {dev: info.dev, ino: info.ino, offset: 0, closed: true, edge: Buffer.alloc(0), index: 0}};
    if (info.size === mark.offset) return {value, mark};
    let {index, offset, closed} = mark;
    const stream = handle.createReadStream({start: offset, end: info.size - 1, highWaterMark: CHUNK_BYTES, autoClose: false});
    for await (const [bytes, broken] of linesIn(stream)) {
      const records = recordsIn(bytes);
      if (!broken && !records.length) break;
      for (const record of records) await each(value, record, index++);
      offset += bytes.length + Number(broken);
      closed = broken || breakAt(bytes[bytes.length - 1]);
      await pause();
    }
    const edge = Buffer.alloc(Math.min(EDGE_BYTES, offset));
    await handle.read(edge, 0, edge.length, offset - edge.length);
    return {value, mark: {dev: info.dev, ino: info.ino, offset, closed, edge, index}};
  } finally { await handle.close(); }
}

/** `file` folded on from its last fold, held in `folds` (a `keptWhileUsed`, say): folds of a file go one after another,
 * each from the one before (one that failed leaves the next to start again). */
export function foldOn(folds, file, fold) {
  const read = Promise.resolve(folds.get(file)).catch(() => undefined).then(held => foldJsonLines(file, held, fold));
  folds.set(file, read);
  read.catch(() => { if (folds.get(file) === read) folds.delete(file); });
  return read;
}

/** A file's identity and state as `stat` gives it: a value computed from the file is current while this is unchanged. */
export const stampOf = info => info ? `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}` : '';

const computed = new Map();
/** `compute(file)`, computed again only once the file's identity, size or time changes (an index a tool rewrites as it
 * works, read on every list). One value per file, so it holds no more than the files it is asked about. */
export async function whileUnchanged(file, compute) {
  const stamp = stampOf(await statOf(file)), held = computed.get(file);
  if (held?.stamp === stamp) return held.value;
  const value = await compute(file);
  computed.set(file, {stamp, value});
  return value;
}

/** Values kept while they are used: each goes once nothing has asked for it for `ms` (a timer that holds nothing up), so
 * what is kept for the reads that follow one another isn't held once they stop. */
export function keptWhileUsed(ms) {
  const values = new Map();
  const drop = key => { clearTimeout(values.get(key)?.timer); values.delete(key); };
  return {
    get(key) {
      const held = values.get(key);
      held?.timer.refresh();
      return held?.value;
    },
    set(key, value) {
      drop(key);
      values.set(key, {value, timer: setTimeout(() => values.delete(key), ms).unref()});
      return value;
    },
    delete: drop,
    keys: () => values.keys(),
    get size() { return values.size; },
  };
}

/** Every JSON line of `file`, as an array. */
export async function jsonLines(file) {
  const records = [];
  await eachJsonLine(file, record => { records.push(record); });
  return records;
}

/** The first `bytes` of a file as text (whole lines only, unless the file is shorter). */
export async function readHead(file, bytes = 64 * 1024) {
  let handle;
  try {
    handle = await open(file, 'r');
    const buffer = Buffer.alloc(bytes), {bytesRead} = await handle.read(buffer, 0, bytes, 0);
    const text = buffer.subarray(0, bytesRead).toString('utf8');
    return bytesRead < bytes ? text : text.slice(0, text.lastIndexOf('\n') + 1);
  } catch { return ''; } finally { await handle?.close(); }
}

/** The last `bytes` of a file as text, from its first whole line. */
export async function readTail(file, bytes = 64 * 1024) {
  let handle;
  try {
    handle = await open(file, 'r');
    const {size} = await handle.stat(), start = Math.max(0, size - bytes), length = size - start;
    const buffer = Buffer.alloc(length), {bytesRead} = await handle.read(buffer, 0, length, start);
    const text = buffer.subarray(0, bytesRead).toString('utf8');
    return start === 0 ? text : text.slice(text.indexOf('\n') + 1);
  } catch { return ''; } finally { await handle?.close(); }
}

/** JSON records of some text's lines. */
export const linesOf = text => text.split('\n').flatMap(line => { const record = line.trim() && parseJson(line); return record && typeof record === 'object' ? [record] : []; });

/** Whether a database file is in WAL mode, by its header (read and write versions 2). */
function walMode(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const header = Buffer.alloc(20);
    return readSync(fd, header, 0, 20, 0) === 20 && header[18] === 2 && header[19] === 2;
  } catch { return false; } finally { if (fd !== undefined) closeSync(fd); }
}

/** How a database opens without SQLite creating or changing a file of its tool's: `mode=ro` where a read-only connection
 * writes nothing new (a rollback-journal database, or a WAL one whose tool has it open, its `-wal` and `-shm` there), so
 * it sees the tool's latest writes; else (a WAL database whose tool has closed it) as an immutable snapshot, since a
 * read-only connection would make the `-wal` and `-shm` files in the tool's folder. Checked just before SQLite opens. */
const modeOf = file => !walMode(file) || (existsSync(`${file}-wal`) && existsSync(`${file}-shm`)) ? 'mode=ro' : 'immutable=1';

/** A tool's SQLite database, opened read-only as `modeOf` says; where SQLite can't share it that way (a file it can't
 * lock), an immutable snapshot. Synchronous: call it after `ready`. Close it when done. */
function openReadOnly(file) {
  const uri = query => `file:${encodeURI(file).replaceAll('?', '%3F').replaceAll('#', '%23')}?${query}`;
  const mode = modeOf(file);
  try {
    const database = new DatabaseSync(uri(mode), {readOnly: true});
    database.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
    return {database, mode};
  } catch {
    return {database: new DatabaseSync(uri('immutable=1'), {readOnly: true}), mode: 'immutable=1'};
  }
}

/** What a connection was opened on: the database and its shared memory (a tool that replaces either made a new one), and
 * whether its tool had it open; for a snapshot (`immutable`), which doesn't see what changes under it, its size and time. */
function openedOn(file, {snapshot}) {
  try {
    const {dev, ino, size, mtimeMs} = statSync(file), shared = statSync(`${file}-shm`, {throwIfNoEntry: false});
    return `${dev}:${ino}:${shared?.ino ?? ''}:${modeOf(file)}${snapshot ? `:${size}:${mtimeMs}` : ''}`;
  } catch { return ''; }
}

const HEADER_BYTES = 64 * 1024;
/** A database's files opened and read asynchronously first, so SQLite's synchronous open and reads find them checked and
 * cached: its header and schema (`whole`: all of it, for a read that visits every page), its WAL and shared memory. */
async function ready(file, {whole = false} = {}) {
  await Promise.all([file, `${file}-wal`, `${file}-shm`].map(async (each, index) => {
    // Chunks to read: all of the database and its WAL for a whole read, else the database's header; the rest only opened.
    const chunks = whole && index < 2 ? Infinity : Number(index === 0);
    let handle;
    try {
      handle = await open(each, 'r');
      const chunk = chunks && Buffer.alloc(whole ? 1 << 20 : HEADER_BYTES);
      for (let read = 0; read < chunks && (await handle.read(chunk, 0, chunk.length, null)).bytesRead; read++) await pause();
    } catch {} finally { await handle?.close(); }
  }));
  await pause();
}

/** Runs `work(database)` on `file` opened read-only and closes it; undefined when it can't be opened. `whole`: `work`
 * reads all of it. */
export async function withDatabase(file, work, {whole = false} = {}) {
  await ready(file, {whole});
  let database;
  try { ({database} = openReadOnly(file)); } catch { return undefined; }
  try { return await work(database); } finally { database.close(); }
}

const IDLE_MS = 30_000;
const held = new Map();
const closeIdle = entry => { if (entry.users === 0) { clearTimeout(entry.timer); entry.database.close(); } };
/** A shared connection no read takes again: closed now, or by the last read still on it. */
const retire = (file, entry) => {
  if (held.get(file) === entry) held.delete(file);
  entry.retired = true;
  closeIdle(entry);
};
/** Runs `work(database)` on `file` read-only, sharing one connection while reads follow each other (opening one costs more
 * than most queries), closed once it has been idle a while; undefined when it can't be opened. The connection is opened
 * anew once its database or shared memory was replaced, or a read on it failed; a snapshot (`immutable`) once its
 * database changed or its tool opened it, as it would otherwise read pages changed under it. */
export async function using(file, work) {
  let entry = held.get(file);
  if (entry && entry.stamp !== openedOn(file, entry)) {
    retire(file, entry);
    entry = undefined;
  }
  if (!entry) {
    await ready(file);
    entry = held.get(file);
  }
  if (!entry) {
    let opened;
    const stamps = {live: openedOn(file, {snapshot: false}), snapshot: openedOn(file, {snapshot: true})};
    try { opened = openReadOnly(file); } catch { return undefined; }
    const snapshot = opened.mode === 'immutable=1';
    held.set(file, entry = {database: opened.database, users: 0, timer: undefined, retired: false, snapshot, stamp: snapshot ? stamps.snapshot : stamps.live});
  }
  entry.users++;
  clearTimeout(entry.timer);
  try { return await work(entry.database); } catch (error) {
    retire(file, entry);
    throw error;
  } finally {
    if (--entry.users === 0) {
      if (entry.retired) closeIdle(entry);
      else entry.timer = setTimeout(() => retire(file, entry), IDLE_MS).unref();
    }
  }
}

/** A statement's rows, stepped one at a time with the event loop given turns between them: a query over a large table
 * of a database not yet in memory reads its pages a few at a time. */
export async function rowsOf(statement, ...params) {
  const rows = [];
  for (const row of statement.iterate(...params)) {
    rows.push(row);
    await pause();
  }
  return rows;
}

/** A folder's entries, none when it can't be read. */
export const listOf = async folder => { try { return await readdir(folder); } catch { return []; } };
const LSOF = ['/usr/sbin/lsof', '/usr/bin/lsof'].find(file => existsSync(file));
/** The processes that have `file` open, but Aux's own (`ours(pid)`: a CLI Aux keeps running on the session), as lsof
 * finds them; none when it can't tell. lsof runs through the provider CLIs' supervised launcher, by its absolute path: the
 * daemon may not start a program itself (spawn EPERM inside Aux). */
export async function holdersOf(file, ours) {
  if (!LSOF) return [];
  const {exitCode, stdout} = await capture(LSOF, ['-t', '--', file], {env: childEnvironment(process.env, ['/usr/sbin', '/usr/bin', '/bin']), timeoutMs: 5000});
  const pids = exitCode === 0 ? stdout.split('\n').map(Number).filter(pid => Number.isSafeInteger(pid) && pid > 0) : [];
  return othersOf(pids, ours);
}
/** `pids` less those `ours` says are Aux's own. */
export async function othersOf(pids, ours) {
  if (!ours) return pids;
  const own = await Promise.all(pids.map(pid => ours(pid).catch(() => false)));
  return pids.filter((_, index) => !own[index]);
}
/** `work(item)` over `items`, `parallel` at a time: enough to keep the disk busy, few enough for the open-file limit. */
export async function inPool(items, work, parallel = 32) {
  let next = 0;
  await Promise.all(Array.from({length: Math.min(parallel, items.length)}, async () => { while (next < items.length) await work(items[next++]); }));
}

/** The names of a database's tables. */
export const tablesOf = database => new Set(database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));

