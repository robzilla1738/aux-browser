/** The task transcript store: one messages.jsonl per session, a JSON message per line. A row's id
 * is its line's byte offset, so readers can resume from it. A line that does not parse is skipped
 * with a warning. Writes run under the native broker, as the supplied store's do; a rewrite also
 * re-points routines that were created from a message to that message's new offset. */
import {close, closeSync, existsSync, fstat, fstatSync, fsyncSync, mkdirSync, openSync, read, renameSync, statSync, unlinkSync, writeFileSync, writeSync} from 'node:fs';
import {stat} from 'node:fs/promises';
import {promisify} from 'node:util';
import {errorMessage} from '../own-layer/packages/aux.mjs';

const [closeFd, fstatFd, readFd] = [close, fstat, read].map(call => promisify(call));

const NEWLINE = 10;
const CANONICAL_OFFSET = /^(0|[1-9]\d*)$/;
const COMPACTION_PROBE_BYTES = 64 * 1024;
const GAP_SCAN_CHUNK_BYTES = 64 * 1024;
/** The parsed transcripts kept for `listRows`, by the heap their rows hold (`heapOf`), and how long one unread is kept. */
const MAX_CACHED_HEAP_BYTES = 32 * 1024 * 1024;
const MAX_CACHED_ENTRY_HEAP_BYTES = 16 * 1024 * 1024;
const CACHE_IDLE_MS = 2 * 60_000;
/** How much text a rewrite gathers before writing it: whole lines, so no character is split between two writes. */
const REWRITE_CHUNK = 1 << 20;
/** A row's own object and its id. */
const ROW_HEAP_BYTES = 72;
const WIDE = /[^\0-\xff]/;
/** About the heap V8 keeps for a value JSON.parse made: each string's characters (two bytes each once it holds one past
 * Latin-1), each object's and array's slots, each number that is no small integer. Over the 784 transcripts of a real home
 * it came to 0.98 of what parsing them held, and 0.99 for the median one over 50 kB. */
const heapOf = value => {
  if (typeof value === 'string') return 16 + ((value.length * (WIDE.test(value) ? 2 : 1) + 7) & ~7);
  if (typeof value === 'number') return Number.isInteger(value) && Math.abs(value) < 2 ** 30 ? 0 : 16;
  if (!value || typeof value !== 'object') return 0;
  let bytes;
  if (Array.isArray(value)) {
    bytes = 48 + 8 * value.length;
    for (const item of value) bytes += heapOf(item);
  } else {
    bytes = 24;
    for (const key in value) bytes += 16 + heapOf(value[key]);
  }
  return bytes;
};
const rowsHeapOf = rows => rows.reduce((bytes, row) => bytes + ROW_HEAP_BYTES + heapOf(row.msg), 0);
const identityOf = stat => `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
const stampOf = stat => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.birthtimeNs}`;
const rowEndOffset = row => Number(row.id) + row.jsonlReadSize;

/** Merges contiguous or detached transcript windows into an ordered list of `{kind: 'rows', ...}`
 * and collapsible `{kind: 'gap', startOffset, endOffset, approxBytes}` seams, deduplicating overlaps. */
export function mergeHistorySegments(segments) {
  const normalized = [];
  for (const seg of segments ?? []) {
    const rows = seg?.rows;
    if (!Array.isArray(rows) || !rows.length) continue;
    const startOffset = Number(rows[0].id);
    const endOffset = rowEndOffset(rows.at(-1));
    normalized.push({startOffset, endOffset, rows});
  }
  if (!normalized.length) return [];
  normalized.sort((a, b) => a.startOffset - b.startOffset || a.endOffset - b.endOffset);

  const merged = [];
  for (const current of normalized) {
    const prev = merged.at(-1);
    if (!prev || current.startOffset > prev.endOffset) {
      merged.push({startOffset: current.startOffset, endOffset: current.endOffset, rows: current.rows.slice()});
      continue;
    }
    const seen = new Set(prev.rows.map(row => row.id));
    for (const row of current.rows) {
      if (!seen.has(row.id)) {
        seen.add(row.id);
        prev.rows.push(row);
      }
    }
    prev.rows.sort((a, b) => Number(a.id) - Number(b.id));
    prev.startOffset = Number(prev.rows[0].id);
    prev.endOffset = rowEndOffset(prev.rows.at(-1));
  }

  const timeline = [];
  for (let i = 0; i < merged.length; i++) {
    const block = merged[i];
    if (i > 0) {
      const gapStart = merged[i - 1].endOffset;
      const gapEnd = block.startOffset;
      if (gapEnd > gapStart) {
        timeline.push({kind: 'gap', startOffset: gapStart, endOffset: gapEnd, approxBytes: gapEnd - gapStart});
      }
    }
    timeline.push({kind: 'rows', startOffset: block.startOffset, endOffset: block.endOffset, rows: block.rows});
  }
  return timeline;
}
/** Classifies one non-empty page chunk in a single pass over its rows: internal turn starts (`at > 0`, plus `at === 0`
 * for `user-message-metadata`), and the two endpoint flags needed to resolve the single boundary with an older chunk. */
function analyzeChunk(rows) {
  const starts = [];
  const firstRole = rows[0].msg?.role;
  if (firstRole === 'user-message-metadata') starts.push(0);
  let previousRole = firstRole;
  for (let at = 1; at < rows.length; at++) {
    const role = rows[at].msg?.role;
    if (role === 'user-message-metadata' || (role === 'user' && previousRole !== 'user-message-metadata')) starts.push(at);
    previousRole = role;
  }
  return {
    rows,
    starts,
    startsAtZero: false,
    firstIsUser: firstRole === 'user',
    lastIsMetadata: previousRole === 'user-message-metadata',
  };
}

/** `readAt` is the positional read every transcript read goes through (fs.read); tests pass one that counts bytes. */
export function create({stateDb, stores: {transcripts: t}}, {readAt = readFd} = {}) {
  // Parsed transcripts, least recently read first: each as of its file's stamp, with the heap its rows hold. One not read for
  // CACHE_IDLE_MS goes, so what a sweep through many chats read is let go once it is over.
  const rowCache = new Map();
  let cachedBytes = 0, expiry;
  const evictCached = file => {
    const entry = rowCache.get(file);
    if (!entry) return;
    rowCache.delete(file);
    cachedBytes -= entry.bytes;
  };
  const expireIdle = () => {
    expiry = undefined;
    for (const [file, entry] of rowCache) {
      if (Date.now() - entry.usedAt < CACHE_IDLE_MS) break;
      evictCached(file);
    }
    armExpiry();
  };
  function armExpiry() {
    if (expiry || !rowCache.size) return;
    expiry = setTimeout(expireIdle, rowCache.values().next().value.usedAt + CACHE_IDLE_MS - Date.now());
    expiry.unref?.();
  }
  const storeCached = (file, stamp, rows, bytes = rowsHeapOf(rows)) => {
    evictCached(file);
    if (bytes > MAX_CACHED_ENTRY_HEAP_BYTES) return;
    while (rowCache.size > 0 && cachedBytes + bytes > MAX_CACHED_HEAP_BYTES) evictCached(rowCache.keys().next().value);
    rowCache.set(file, {stamp, bytes, rows, usedAt: Date.now()});
    cachedBytes += bytes;
    armExpiry();
  };
  /** The kept copy of `file` as of `stamp`; one `keep`ing it counts as a use, a one-off read's does not. */
  const cachedRows = (file, stamp, keep) => {
    const entry = rowCache.get(file);
    if (entry?.stamp !== stamp) return undefined;
    if (keep) {
      rowCache.delete(file);
      rowCache.set(file, Object.assign(entry, {usedAt: Date.now()}));
    }
    return entry.rows;
  };
  const parseLine = (line, filePath, offset) => {
    try {
      return JSON.parse(line);
    } catch (error) {
      t.logger.warn('[Sessions] skipping corrupted messages.jsonl line', {filePath, offset, error: errorMessage(error)});
      return null;
    }
  };
  /** The complete lines of `buffer[0, end)`, as rows at `base` + their offset; a partial last line is left out. */
  const rowsOf = (buffer, end, base, filePath) => {
    const rows = [];
    for (let offset = 0; offset < end;) {
      const newline = buffer.indexOf(NEWLINE, offset);
      if (newline < 0 || newline >= end) break;
      const msg = parseLine(buffer.toString('utf8', offset, newline), filePath, base + offset);
      if (msg) rows.push({id: String(base + offset), jsonlReadSize: newline - offset + 1, msg});
      offset = newline + 1;
    }
    return rows;
  };
  /** Where the last of `rows` ends. */
  const end = rows => Number(rows.at(-1).id) + rows.at(-1).jsonlReadSize;
  const fileOf = (accountId, session) => t.sessionMessagesJsonlPath(t.resolveSessionMessageDir(accountId, session));
  /** The session's directory, created if needed, and its transcript path. */
  const writable = (accountId, session) => {
    const directory = t.resolveSessionMessageDir(accountId, session);
    mkdirSync(directory, {recursive: true});
    return t.sessionMessagesJsonlPath(directory);
  };

  /** Opens the transcript to append, making its directory only when it is missing. */
  const openForAppend = (accountId, session) => {
    try {
      return openSync(fileOf(accountId, session), 'a');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      return openSync(writable(accountId, session), 'a');
    }
  };
  /** One open, its size, one write: encodes each of `messages` once and answers their rows, at their byte offsets. With
   * `stamp` (`fileStamp`), only onto the transcript as it was then: undefined, and nothing written, once it has moved. A
   * parsed copy kept of the transcript as it was takes the new rows, parsed from the lines written, so a live chat's next
   * read is not a whole parse again. */
  const appendRows = (accountId, session, messages, stamp) => t.auxBrokerBoundary().sync(() => {
    const file = fileOf(accountId, session);
    const fd = openForAppend(accountId, session);
    let kept = false;
    try {
      const before = fstatSync(fd, {bigint: true}), size = Number(before.size);
      if (stamp !== undefined && stamp !== stampOf(before) && !(stamp === 'empty' && size === 0)) return undefined;
      const lines = messages.map(message => Buffer.from(`${JSON.stringify(message)}\n`, 'utf8')), text = lines.length === 1 ? lines[0] : Buffer.concat(lines);
      for (let written = 0; written < text.length;) written += writeSync(fd, text, written, text.length - written);
      let offset = size;
      const rows = lines.map((line, at) => {
        const row = {id: String(offset), jsonlReadSize: line.length, msg: messages[at]};
        offset += line.length;
        return row;
      });
      // Another writer between the two looks leaves a size this write doesn't explain, and a copy that ends before the
      // file (a torn last line it left out joins the first new line on disk) no longer matches a parse: then the copy goes.
      const cached = rowCache.get(file), after = fstatSync(fd, {bigint: true});
      if (cached?.stamp === stampOf(before) && Number(after.size) === offset
        && (cached.rows.length ? end(cached.rows) : 0) === size) {
        // The copy's array is its own (a read answers a copy of it), so it grows in place.
        const added = rowsOf(text, text.length, size, file);
        for (const row of added) cached.rows.push(row);
        storeCached(file, stampOf(after), cached.rows, cached.bytes + rowsHeapOf(added));
        kept = true;
      }
      return rows;
    } finally {
      closeSync(fd);
      if (!kept) evictCached(file);
    }
  });
  const readExact = async (descriptor, start, length) => {
    const buffer = Buffer.alloc(length);
    for (let read = 0; read < length;) {
      const {bytesRead} = await readAt(descriptor, buffer, read, length - read, start + read);
      if (!bytesRead) return buffer.subarray(0, read);
      read += bytesRead;
    }
    return buffer;
  };
  /** The row starting at `offset` of the open transcript, or null when no complete line starts there. */
  const rowAt = async (descriptor, size, offset, file) => {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= size) return null;
    if (offset > 0) {
      const prev = await readExact(descriptor, offset - 1, 1);
      if (!prev.length || prev[0] !== NEWLINE) return null;
    }
    const chunks = [];
    let cursor = offset;
    let lineLength = -1;
    while (cursor < size) {
      const chunk = await readExact(descriptor, cursor, Math.min(size - cursor, COMPACTION_PROBE_BYTES));
      if (!chunk.length) break;
      const nl = chunk.indexOf(NEWLINE);
      if (nl >= 0) {
        chunks.push(chunk.subarray(0, nl));
        lineLength = (cursor - offset) + nl + 1;
        break;
      }
      chunks.push(chunk);
      cursor += chunk.length;
    }
    if (lineLength < 0) return null;
    const msg = parseLine((chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)).toString('utf8'), file, offset);
    if (!msg) return null;
    return {id: String(offset), jsonlReadSize: lineLength, msg};
  };
  /** Writes `rows` as the whole transcript, a megabyte of lines at a time (never the whole text at once); returns old row
   * id → new offset, and fills `written` with `{id, jsonlReadSize, msg}` when provided. */
  const rewrite = (accountId, session, rows, written) => t.auxBrokerBoundary().sync(() => {
    const file = writable(accountId, session), temporary = `${file}.tmp`, offsets = new Map();
    if (existsSync(temporary)) unlinkSync(temporary);
    // The rename replaces the only copy, so the new text is on disk before it does.
    const fd = openSync(temporary, 'w');
    try {
      let offset = 0, text = '';
      for (const row of rows) {
        const id = String(offset);
        offsets.set(row.id, id);
        const line = `${JSON.stringify(row.msg)}\n`;
        const size = Buffer.byteLength(line);
        if (written) written.push({id, jsonlReadSize: size, msg: row.msg});
        offset += size;
        text += line;
        if (text.length >= REWRITE_CHUNK) {
          writeFileSync(fd, text, 'utf8');
          text = '';
        }
      }
      writeFileSync(fd, text, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
    evictCached(file);
    return offsets;
  });
  /** Routines created from a message of `session` follow it to its new offset. */
  const repointRoutines = (accountId, session, offsets) => {
    const database = stateDb(accountId).$client;
    for (const routine of database.prepare('select "id", "metadata" from "routines"').all()) {
      const metadata = JSON.parse(routine.metadata), origin = metadata.origin;
      if (origin?.type !== 'session-message' || origin.sessionId !== session.id) continue;
      const messageId = offsets.get(origin.messageId);
      if (messageId) database.prepare('update "routines" set "metadata" = ? where "routines"."id" = ?').run(JSON.stringify({...metadata, origin: {...origin, messageId}}), routine.id);
    }
  };

  return class JsonlSessionMessageStore {
    accountId;
    constructor(accountId) {
      this.accountId = accountId;
    }
    /** Every row, oldest first. A read with `keep: false` (one that passes once over many chats: a backup, a memory read)
     * takes a kept copy when there is one but keeps none of its own, so it doesn't push out what open chats read. */
    async listRows(session, {keep = true} = {}) {
      const file = fileOf(this.accountId, session);
      let before;
      try {
        before = await stat(file, {bigint: true});
      } catch (error) {
        if (error?.code === 'ENOENT') {
          evictCached(file);
          return [];
        }
        throw error;
      }
      const cached = cachedRows(file, stampOf(before), keep);
      if (cached) return cached.slice();
      let descriptor;
      try {
        descriptor = openSync(file, 'r');
      } catch (error) {
        if (error?.code === 'ENOENT') {
          evictCached(file);
          return [];
        }
        throw error;
      }
      try {
        const opened = await fstatFd(descriptor, {bigint: true});
        const size = Number(opened.size);
        const buffer = size > 0 ? await readExact(descriptor, 0, size) : Buffer.alloc(0);
        const after = await fstatFd(descriptor, {bigint: true});
        const rows = rowsOf(buffer, buffer.length, 0, file);
        const openedStamp = stampOf(opened);
        if (keep && buffer.length === size && openedStamp === stampOf(after)) {
          const current = statSync(file, {throwIfNoEntry: false, bigint: true});
          if (current && stampOf(current) === openedStamp) storeCached(file, openedStamp, rows);
        }
        return rows.slice();
      } finally {
        await closeFd(descriptor);
      }
    }
    /** Read a bounded suffix for reconnecting clients. Discard a leading partial line before decoding UTF-8. */
    async recentRows(session, maxBytes) {
      const file = fileOf(this.accountId, session);
      let descriptor;
      try {
        descriptor = openSync(file, 'r');
      } catch (error) {
        if (error?.code === 'ENOENT') return {rows: [], truncated: false};
        throw error;
      }
      try {
        const {size} = await fstatFd(descriptor);
        const start = Math.max(0, size - maxBytes - 1);
        const buffer = Buffer.alloc(size - start);
        let read = 0;
        while (read < buffer.length) {
          const {bytesRead} = await readAt(descriptor, buffer, read, buffer.length - read, start + read);
          if (!bytesRead) break;
          read += bytesRead;
        }
        if (!start) return {rows: rowsOf(buffer, read, 0, file), truncated: false};
        const newline = buffer.subarray(0, read).indexOf(NEWLINE);
        return {rows: newline < 0 ? [] : rowsOf(buffer.subarray(newline + 1), read - newline - 1, start + newline + 1, file), truncated: true};
      } finally {
        await closeFd(descriptor);
      }
    }
    // Rewrites replace the file. Appends keep its identity so an older page stays readable in a live chat.
    identity(session) {
      const stat = statSync(fileOf(this.accountId, session), {throwIfNoEntry: false});
      return stat ? identityOf(stat) : 'empty';
    }
    /** Cheap change stamp of `messages.jsonl` without reading it: detects appends and rewrites alike. */
    fileStamp(session) {
      const stat = statSync(fileOf(this.accountId, session), {throwIfNoEntry: false, bigint: true});
      return stat ? stampOf(stat) : 'empty';
    }
    /** The rows at `ids` (row ids, in any order), read line by line: an id that starts no complete line is left out. */
    async rowsAt(session, ids) {
      const file = fileOf(this.accountId, session);
      let descriptor;
      try {
        descriptor = openSync(file, 'r');
      } catch (error) {
        if (error?.code === 'ENOENT') return {identity: 'empty', rows: []};
        throw error;
      }
      try {
        const stat = await fstatFd(descriptor), rows = [];
        for (const id of ids) {
          const row = await rowAt(descriptor, stat.size, Number(id), file);
          if (row) rows.push(row);
        }
        return {identity: identityOf(stat), rows};
      } finally {
        await closeFd(descriptor);
      }
    }
    /** What was appended after the row at `after` (a row id): the rows that follow it, to the last complete line. `rows`
     * is undefined when no line starts at `after`, which only a rewrite does. */
    async rowsAfter(session, after) {
      const file = fileOf(this.accountId, session);
      let descriptor;
      try {
        descriptor = openSync(file, 'r');
      } catch (error) {
        if (error?.code === 'ENOENT') return {identity: 'empty', rows: undefined};
        throw error;
      }
      try {
        const stat = await fstatFd(descriptor), identity = identityOf(stat);
        if (after >= stat.size || (after > 0 && (await readExact(descriptor, after - 1, 1))[0] !== NEWLINE)) return {identity, rows: undefined};
        const buffer = await readExact(descriptor, after, stat.size - after), rows = rowsOf(buffer, buffer.length, after, file);
        return {identity, rows: rows[0]?.id === String(after) ? rows.slice(1) : undefined};
      } finally {
        await closeFd(descriptor);
      }
    }
    /** Page backward from a complete-line offset. Only a single indivisible row can exceed the page budget. */
    async pageRows(session, {before, maxBytes}) {
      const file = fileOf(this.accountId, session);
      let descriptor;
      try {
        descriptor = openSync(file, 'r');
      } catch (error) {
        if (error?.code === 'ENOENT') return {rows: [], identity: 'empty'};
        throw error;
      }
      try {
        const stat = await fstatFd(descriptor), {size} = stat, identity = identityOf(stat);
        let end = Math.min(size, before ?? size);
        const readChunk = async (start, length) => {
          const buffer = Buffer.alloc(length);
          for (let read = 0; read < length;) {
            const {bytesRead} = await readAt(descriptor, buffer, read, length - read, start + read);
            if (!bytesRead) return buffer.subarray(0, read);
            read += bytesRead;
          }
          return buffer;
        };
        let start, window, tail;
        for (;;) {
          start = Math.max(0, end - maxBytes - 1);
          window = await readChunk(start, end - start);
          tail = window.lastIndexOf(NEWLINE);
          if (!start) return {identity, rows: rowsOf(window, window.length, 0, file)};
          if (tail === window.length - 1 && tail >= 0) break;
          // A file being appended can end mid-line. A page always starts and ends at a complete line.
          end = start + tail + 1;
        }
        const first = window.indexOf(NEWLINE);
        if (first < tail) {
          const begin = first + 1;
          return {identity, rows: rowsOf(window.subarray(begin), window.length - begin, start + begin, file), nextBefore: start + begin};
        }
        // This window cuts the only complete row. Extend backward until its start, keeping just that row.
        const chunks = [window.subarray(0, tail + 1)];
        while (start > 0) {
          const begin = Math.max(0, start - maxBytes);
          const chunk = await readChunk(begin, start - begin);
          const newline = chunk.lastIndexOf(NEWLINE);
          chunks.push(chunk.subarray(newline + 1));
          start = begin + newline + 1;
          if (newline >= 0) break;
        }
        const row = Buffer.concat(chunks.reverse());
        return {identity, rows: rowsOf(row, row.length, start, file), ...(start ? {nextBefore: start} : {})};
      } finally {
        await closeFd(descriptor);
      }
    }
    /** Page backward by whole turns (a turn: the person's message and everything after it until their next). A page holds at
     * least the latest `minTurns` turns whatever their size, more while the page stays within `maxBytes`, and never passes
     * `ceilingBytes` except for its newest turn, which is always whole. A transcript that fits has no older page. */
    async pageTurns(session, {before, minTurns, maxBytes, ceilingBytes}) {
      const chunks = [];
      let identity, cursor = before, fromStart = false, turnStarts = 0, lastEnd = 0, earliestId = 0;
      for (;;) {
        const page = await this.pageRows(session, {before: cursor, maxBytes});
        // A rewrite between two reads: the pages are of different files, which the caller's generation check refuses.
        identity = identity === undefined || identity === page.identity ? page.identity : `${identity}|${page.identity}`;
        cursor = page.nextBefore;
        fromStart = cursor === undefined;
        if (page.rows.length) {
          const older = analyzeChunk(page.rows);
          const newer = chunks.at(-1);
          if (newer) {
            if (newer.firstIsUser && !older.lastIsMetadata) {
              newer.startsAtZero = true;
              turnStarts++;
            }
          } else {
            lastEnd = end(older.rows);
          }
          turnStarts += older.starts.length;
          earliestId = Number(older.rows[0].id);
          chunks.push(older);
        }
        // A stretch of only unreadable lines is read past, so the rows before it stay reachable.
        if (fromStart) break;
        if (!page.rows.length) continue;
        const read = lastEnd - earliestId;
        if (turnStarts > 0 && (read > ceilingBytes || (turnStarts >= minTurns && read > maxBytes))) break;
      }
      if (!chunks.length) return {identity, rows: []};
      const earliest = chunks.at(-1);
      if (fromStart && earliest.starts[0] !== 0) earliest.startsAtZero = true;
      // The earliest start that keeps the page's rule, counted from the newest turn back.
      let cutChunk = chunks.length - 1, cutRow = 0, turns = 0;
      outer: for (let c = 0; c < chunks.length; c++) {
        const chunk = chunks[c];
        for (let s = chunk.starts.length - 1; s >= 0; s--) {
          const at = chunk.starts[s], size = lastEnd - Number(chunk.rows[at].id);
          turns++;
          if (turns > 1 && (turns <= minTurns ? size > ceilingBytes : size > maxBytes)) break outer;
          cutChunk = c;
          cutRow = at;
        }
        if (chunk.startsAtZero) {
          const size = lastEnd - Number(chunk.rows[0].id);
          turns++;
          if (turns > 1 && (turns <= minTurns ? size > ceilingBytes : size > maxBytes)) break outer;
          cutChunk = c;
          cutRow = 0;
        }
      }
      const kept = [];
      const firstRows = chunks[cutChunk].rows;
      for (let i = cutRow; i < firstRows.length; i++) kept.push(firstRows[i]);
      for (let c = cutChunk - 1; c >= 0; c--) {
        for (const row of chunks[c].rows) kept.push(row);
      }
      const cutAfterStart = cutChunk < chunks.length - 1 || cutRow > 0;
      return {identity, rows: kept, ...(cutAfterStart || !fromStart ? {nextBefore: Number(kept[0].id)} : {})};
    }
    /** Targeted detached window jump around an arbitrary `messageId` (byte offset) or 0-based `turnOrdinal`.
     * Reads only O(window) bytes directly via `pread` for `messageId` jumps (and streams lightweight line
     * boundaries up to `turnOrdinal` for ordinal jumps) instead of paging through hundreds of intermediate turns,
     * returning whole turns around the target plus collapsible `ThreadHistoryGap` seams. */
    async jumpToWindow(session, {messageId, turnOrdinal, beforeTurns = 2, afterTurns = 2, maxBytes = 192 * 1024, ceilingBytes = 2 * 1024 * 1024, loadedBefore} = {}) {
      const file = fileOf(this.accountId, session);
      let descriptor;
      try {
        descriptor = openSync(file, 'r');
      } catch (error) {
        if (error?.code === 'ENOENT') {
          return {identity: 'empty', found: false, targetId: null, rows: [], detached: false, gap: {before: null, after: null, toLoaded: null}};
        }
        throw error;
      }

      const readSingleRowAt = (size, offset) => rowAt(descriptor, size, offset, file);

      const readBackwardChunk = async (endOffset, limitBytes) => {
        let endPos = endOffset;
        let start, buf, tail;
        for (;;) {
          if (endPos <= 0) return {rows: [], startOffset: 0};
          start = Math.max(0, endPos - limitBytes - 1);
          buf = await readExact(descriptor, start, endPos - start);
          tail = buf.lastIndexOf(NEWLINE);
          if (!start) return {rows: rowsOf(buf, buf.length, 0, file), startOffset: 0};
          if (tail === buf.length - 1 && tail >= 0) break;
          endPos = start + tail + 1;
        }
        const first = buf.indexOf(NEWLINE);
        if (first < tail) {
          const begin = first + 1;
          return {rows: rowsOf(buf.subarray(begin), buf.length - begin, start + begin, file), startOffset: start + begin};
        }
        const pieces = [buf.subarray(0, tail + 1)];
        while (start > 0) {
          const begin = Math.max(0, start - limitBytes);
          const chunk = await readExact(descriptor, begin, start - begin);
          const nl = chunk.lastIndexOf(NEWLINE);
          pieces.push(chunk.subarray(nl + 1));
          start = begin + nl + 1;
          if (nl >= 0) break;
        }
        const single = Buffer.concat(pieces.reverse());
        return {rows: rowsOf(single, single.length, start, file), startOffset: start};
      };

      const readForwardChunk = async (startOffset, limitOffset, limitBytes) => {
        if (startOffset >= limitOffset) return {rows: [], endOffset: startOffset};
        const len = Math.min(limitOffset - startOffset, limitBytes);
        const buf = await readExact(descriptor, startOffset, len);
        const lastNl = buf.lastIndexOf(NEWLINE);
        if (lastNl >= 0) {
          return {rows: rowsOf(buf, lastNl + 1, startOffset, file), endOffset: startOffset + lastNl + 1};
        }
        // Single row longer than `limitBytes`: extend forward until its newline.
        const pieces = [buf];
        let cursor = startOffset + buf.length;
        while (cursor < limitOffset) {
          const chunk = await readExact(descriptor, cursor, Math.min(limitOffset - cursor, limitBytes));
          if (!chunk.length) break;
          const nl = chunk.indexOf(NEWLINE);
          if (nl >= 0) {
            pieces.push(chunk.subarray(0, nl + 1));
            const full = Buffer.concat(pieces);
            return {rows: rowsOf(full, full.length, startOffset, file), endOffset: startOffset + full.length};
          }
          pieces.push(chunk);
          cursor += chunk.length;
        }
        return {rows: [], endOffset: limitOffset};
      };

      const findTurnOffsetByOrdinal = async (size, wantedOrdinal) => {
        let cursor = 0;
        let carry = Buffer.alloc(0);
        let carryOffset = 0;
        let turnIndex = -1;
        let prevRole = null;
        while (cursor < size) {
          const chunk = await readExact(descriptor, cursor, Math.min(size - cursor, GAP_SCAN_CHUNK_BYTES));
          if (!chunk.length) break;
          const combined = carry.length ? Buffer.concat([carry, chunk]) : chunk;
          const baseOffset = carry.length ? carryOffset : cursor;
          let pos = 0;
          for (let nl = combined.indexOf(NEWLINE, pos); nl >= 0; nl = combined.indexOf(NEWLINE, pos)) {
            const lineOffset = baseOffset + pos;
            const parsed = parseLine(combined.toString('utf8', pos, nl), file, lineOffset);
            if (parsed) {
              const role = parsed.role;
              const startsTurn = turnIndex < 0
                || role === 'user-message-metadata'
                || (role === 'user' && prevRole !== 'user-message-metadata');
              if (startsTurn) {
                turnIndex++;
                if (turnIndex === wantedOrdinal) return lineOffset;
              }
              prevRole = role;
            }
            pos = nl + 1;
          }
          carry = combined.subarray(pos);
          carryOffset = baseOffset + pos;
          cursor += chunk.length;
        }
        return null;
      };

      try {
        const info = await fstatFd(descriptor);
        const {size} = info;
        const identity = identityOf(info);
        if (size === 0) {
          return {identity, found: false, targetId: null, rows: [], detached: false, gap: {before: null, after: null, toLoaded: null}};
        }

        let targetOffset = null;
        if (messageId !== undefined && messageId !== null) {
          const idText = String(messageId);
          if (CANONICAL_OFFSET.test(idText)) targetOffset = Number(idText);
        } else if (Number.isSafeInteger(turnOrdinal) && turnOrdinal >= 0) {
          targetOffset = await findTurnOffsetByOrdinal(size, turnOrdinal);
        }

        const targetRow = targetOffset !== null ? await readSingleRowAt(size, targetOffset) : null;
        if (!targetRow) {
          return {identity, found: false, targetId: null, rows: [], detached: false, gap: {before: null, after: null, toLoaded: null}};
        }

        const targetEnd = rowEndOffset(targetRow);
        const wantBefore = Math.max(0, Math.trunc(beforeTurns));
        const wantAfter = Math.max(0, Math.trunc(afterTurns));
        const chunkBudget = Math.max(4096, Math.min(maxBytes, 64 * 1024));

        // 1. Walk backward from targetOffset until we have the target's turn start + `wantBefore` earlier turns.
        const backChunks = [];
        let backCursor = targetOffset;
        let backBytes = 0;
        let turnsBeforeFound = 0;
        const targetRole = targetRow.msg?.role;
        const targetStartsItself = targetRole === 'user-message-metadata';
        let nextRowIsUser = targetRole === 'user';
        let foundTargetTurnStart = targetStartsItself;

        while (backCursor > 0) {
          const {rows: olderRows, startOffset} = await readBackwardChunk(backCursor, chunkBudget);
          backCursor = startOffset;
          if (!olderRows.length) continue;
          backChunks.push(olderRows);
          backBytes = targetOffset - startOffset;

          // Scan backward through olderRows to locate turn starts (taking boundary with newer chunk into account).
          for (let i = olderRows.length - 1; i >= 0; i--) {
            const role = olderRows[i].msg?.role;
            if (nextRowIsUser && role !== 'user-message-metadata') {
              if (!foundTargetTurnStart) foundTargetTurnStart = true;
              else turnsBeforeFound++;
            }
            const isMetaStart = role === 'user-message-metadata';
            const isUserStart = role === 'user' && (i > 0 ? olderRows[i - 1].msg?.role !== 'user-message-metadata' : false);
            if (isMetaStart || isUserStart) {
              if (!foundTargetTurnStart) foundTargetTurnStart = true;
              else turnsBeforeFound++;
            }
            nextRowIsUser = i === 0 && role === 'user';
          }
          if (foundTargetTurnStart && (turnsBeforeFound >= wantBefore || backBytes > ceilingBytes || (turnsBeforeFound >= 1 && backBytes > maxBytes))) {
            break;
          }
        }

        const priorRows = [];
        for (let c = backChunks.length - 1; c >= 0; c--) {
          for (const row of backChunks[c]) priorRows.push(row);
        }

        // Trim `priorRows` cleanly to the exact turn start covering target's turn + up to `wantBefore` prior turns.
        const combinedBefore = [...priorRows, targetRow];
        const fromStart = backCursor === 0;
        const beforeStarts = [];
        for (let i = 0; i < combinedBefore.length; i++) {
          const role = combinedBefore[i].msg?.role;
          const prev = i > 0 ? combinedBefore[i - 1].msg?.role : null;
          if (role === 'user-message-metadata' || (role === 'user' && (i > 0 ? prev !== 'user-message-metadata' : fromStart))) {
            beforeStarts.push(i);
          }
        }
        if (fromStart && beforeStarts[0] !== 0) beforeStarts.unshift(0);
        // Find the turn start index <= targetRow (which is at `combinedBefore.length - 1`).
        const targetTurnStartIdx = beforeStarts.length ? beforeStarts.length - 1 : 0;
        let chosenStartPos = beforeStarts.length ? beforeStarts[targetTurnStartIdx] : 0;
        let extraIncluded = 0;
        for (let s = targetTurnStartIdx - 1; s >= 0 && extraIncluded < wantBefore; s--) {
          const candidatePos = beforeStarts[s];
          const bytes = targetEnd - Number(combinedBefore[candidatePos].id);
          if (bytes > maxBytes) break;
          chosenStartPos = candidatePos;
          extraIncluded++;
        }
        const prefixRows = combinedBefore.slice(chosenStartPos);

        // 2. Walk forward from targetEnd until the target's turn completes + up to `wantAfter` following turns.
        const forwardLimit = Number.isSafeInteger(loadedBefore) && loadedBefore > targetEnd ? Math.min(size, loadedBefore) : size;
        const suffixRows = [];
        let fwdCursor = targetEnd;
        let prevRoleFwd = targetRow.msg?.role;
        let turnsAfterStarted = 0;
        const prefixStartOffset = Number(prefixRows[0].id);

        outerFwd: while (fwdCursor < forwardLimit) {
          const {rows: newerRows, endOffset} = await readForwardChunk(fwdCursor, forwardLimit, chunkBudget);
          fwdCursor = endOffset;
          if (!newerRows.length) continue;
          for (const row of newerRows) {
            const role = row.msg?.role;
            const startsNewTurn = role === 'user-message-metadata' || (role === 'user' && prevRoleFwd !== 'user-message-metadata');
            if (startsNewTurn) {
              turnsAfterStarted++;
              const windowBytes = rowEndOffset(row) - prefixStartOffset;
              if (turnsAfterStarted > wantAfter || (turnsAfterStarted >= 1 && windowBytes > maxBytes)) {
                break outerFwd;
              }
            }
            suffixRows.push(row);
            prevRoleFwd = role;
          }
          if (turnsAfterStarted >= 1 && fwdCursor - prefixStartOffset > ceilingBytes) break;
        }

        const windowRows = [...prefixRows, ...suffixRows];
        const startOffset = Number(windowRows[0].id);
        const endOffset = rowEndOffset(windowRows.at(-1));
        const gapBefore = startOffset > 0 ? {kind: 'gap', startOffset: 0, endOffset: startOffset, approxBytes: startOffset} : null;
        const gapAfter = endOffset < size ? {kind: 'gap', startOffset: endOffset, endOffset: size, approxBytes: size - endOffset} : null;
        const hasLoaded = Number.isSafeInteger(loadedBefore) && loadedBefore >= 0;
        const detached = hasLoaded && endOffset < loadedBefore;
        const toLoaded = detached ? {kind: 'gap', startOffset: endOffset, endOffset: loadedBefore, approxBytes: loadedBefore - endOffset} : null;

        return {
          identity,
          found: true,
          targetId: targetRow.id,
          rows: windowRows,
          startOffset,
          endOffset,
          ...(startOffset > 0 ? {nextBefore: startOffset} : {}),
          ...(endOffset < size ? {nextAfter: endOffset} : {}),
          detached,
          gap: {before: gapBefore, after: gapAfter, toLoaded},
        };
      } finally {
        await closeFd(descriptor);
      }
    }

    /** Expands a collapsible `ThreadHistoryGap` seam `[afterOffset, beforeOffset)` incrementally in either
     * `'forward'` or `'backward'` direction by whole turns, returning remaining gap bounds or `closed: true`. */
    async readGap(session, {afterOffset, beforeOffset, direction = 'forward', minTurns = 5, maxBytes = 192 * 1024, ceilingBytes = 2 * 1024 * 1024}) {
      if (!Number.isSafeInteger(afterOffset) || !Number.isSafeInteger(beforeOffset) || afterOffset < 0 || beforeOffset <= afterOffset) {
        return {identity: this.identity(session), rows: [], remainingGap: null, closed: true};
      }
      if (direction === 'backward') {
        const page = await this.pageTurns(session, {before: beforeOffset, minTurns, maxBytes, ceilingBytes});
        const kept = page.rows.filter(row => Number(row.id) >= afterOffset);
        const nextEnd = kept.length ? Number(kept[0].id) : afterOffset;
        const remainingGap = nextEnd > afterOffset ? {kind: 'gap', startOffset: afterOffset, endOffset: nextEnd, approxBytes: nextEnd - afterOffset} : null;
        return {identity: page.identity, rows: kept, remainingGap, closed: remainingGap === null};
      }

      const file = fileOf(this.accountId, session);
      let descriptor;
      try {
        descriptor = openSync(file, 'r');
      } catch (error) {
        if (error?.code === 'ENOENT') return {identity: 'empty', rows: [], remainingGap: null, closed: true};
        throw error;
      }
      try {
        const info = await fstatFd(descriptor);
        const identity = identityOf(info);
        const limitOffset = Math.min(info.size, beforeOffset);
        if (afterOffset >= limitOffset) return {identity, rows: [], remainingGap: null, closed: true};

        const rows = [];
        let cursor = afterOffset;
        let prevRole = null;
        let turns = 0;
        const chunkBudget = Math.max(4096, Math.min(maxBytes, 64 * 1024));

        outer: while (cursor < limitOffset) {
          const len = Math.min(limitOffset - cursor, chunkBudget);
          const buf = await readExact(descriptor, cursor, len);
          let chunkBuf = buf;
          let lastNl = buf.lastIndexOf(NEWLINE);
          if (lastNl < 0) {
            const pieces = [buf];
            let ext = cursor + buf.length;
            while (ext < limitOffset) {
              const more = await readExact(descriptor, ext, Math.min(limitOffset - ext, chunkBudget));
              if (!more.length) break;
              const nl = more.indexOf(NEWLINE);
              if (nl >= 0) {
                pieces.push(more.subarray(0, nl + 1));
                chunkBuf = Buffer.concat(pieces);
                lastNl = chunkBuf.length - 1;
                break;
              }
              pieces.push(more);
              ext += more.length;
            }
          }
          if (lastNl < 0) {
            cursor = limitOffset;
            break;
          }
          const parsed = rowsOf(chunkBuf, lastNl + 1, cursor, file);
          cursor += lastNl + 1;
          for (const row of parsed) {
            const role = row.msg?.role;
            const startsTurn = role === 'user-message-metadata' || (role === 'user' && prevRole !== 'user-message-metadata');
            if (startsTurn) {
              const span = rowEndOffset(row) - afterOffset;
              if (turns > 0 && (turns >= minTurns ? span > maxBytes : span > ceilingBytes)) break outer;
              turns++;
            }
            rows.push(row);
            prevRole = role;
          }
        }

        const nextStart = rows.length ? rowEndOffset(rows.at(-1)) : limitOffset;
        const remainingGap = nextStart < limitOffset ? {kind: 'gap', startOffset: nextStart, endOffset: limitOffset, approxBytes: limitOffset - nextStart} : null;
        return {identity, rows, remainingGap, closed: remainingGap === null};
      } finally {
        await closeFd(descriptor);
      }
    }

    /** Context rows for a compacted chat: verifies newline framing at `compactionOffset`, parses that single compaction
     * line, validates `firstKeptEntryId` and its newline framing, then reads `[firstKeptEntryId, EOF)`. Any validation miss
     * or legacy `firstKeptMessageTimestamp` falls back to reading the whole transcript from the same open descriptor. */
    async contextRows(session, compactionOffset) {
      if (!Number.isSafeInteger(compactionOffset) || compactionOffset <= 0) return this.listRows(session);
      const file = fileOf(this.accountId, session);
      let descriptor;
      try {
        descriptor = openSync(file, 'r');
      } catch (error) {
        if (error?.code === 'ENOENT') return [];
        throw error;
      }
      try {
        const {size} = await fstatFd(descriptor);
        const readAll = async () => {
          const full = await readExact(descriptor, 0, size);
          return rowsOf(full, full.length, 0, file);
        };
        if (compactionOffset >= size) return await readAll();
        const lineChunks = [];
        let cursor = compactionOffset - 1, newlineInChunk = -1;
        while (cursor < size) {
          const chunk = await readExact(descriptor, cursor, Math.min(size - cursor, COMPACTION_PROBE_BYTES));
          if (!chunk.length) break;
          if (!lineChunks.length && chunk[0] !== NEWLINE) return await readAll();
          const searchFrom = lineChunks.length ? 0 : 1;
          newlineInChunk = chunk.indexOf(NEWLINE, searchFrom);
          if (newlineInChunk >= 0) {
            lineChunks.push(chunk.subarray(searchFrom, newlineInChunk));
            break;
          }
          lineChunks.push(searchFrom ? chunk.subarray(searchFrom) : chunk);
          cursor += chunk.length;
        }
        if (newlineInChunk < 0) return await readAll();
        let compaction;
        try {
          compaction = JSON.parse((lineChunks.length === 1 ? lineChunks[0] : Buffer.concat(lineChunks)).toString('utf8'));
        } catch {
          return await readAll();
        }
        if (!compaction || typeof compaction !== 'object' || compaction.role !== 'compaction') return await readAll();
        const keptId = compaction.firstKeptEntryId;
        if (typeof keptId !== 'string' && typeof keptId !== 'number') return await readAll();
        const keptText = String(keptId);
        if (!CANONICAL_OFFSET.test(keptText)) return await readAll();
        const start = Number(keptText);
        if (!Number.isSafeInteger(start) || start < 0 || start > compactionOffset) return await readAll();
        if (start === 0) return await readAll();
        const tail = await readExact(descriptor, start - 1, size - start + 1);
        if (!tail.length || tail[0] !== NEWLINE) return await readAll();
        const rows = rowsOf(tail.subarray(1), tail.length - 1, start, file);
        if (rows[0]?.id !== keptText || !rows.some(row => row.id === String(compactionOffset) && row.msg?.role === 'compaction')) {
          return await readAll();
        }
        return rows;
      } finally {
        await closeFd(descriptor);
      }
    }
    async readRange(session, start, length) {
      const reader = this.openReader(session);
      try {
        return await reader.range(start, length);
      } finally {
        await reader.close();
      }
    }
    /** The transcript as it is now: it is opened at once, so a rewrite after this call doesn't reach
     * its reads. `range(start, length)` reads to the end without a length. */
    openReader(session) {
      const file = fileOf(this.accountId, session), descriptor = openSync(file, 'r');
      return {
        async range(start, length) {
          const size = length ?? Math.max(0, (await fstatFd(descriptor)).size - start);
          const buffer = await readExact(descriptor, start, size);
          return rowsOf(buffer, buffer.length, start, file);
        },
        close: () => closeFd(descriptor),
      };
    }
    /** The rows of `messages` appended at once; with `stamp`, only onto the transcript as it was at that `fileStamp` (undefined
     * once it has moved). */
    appendRows(session, messages, {stamp} = {}) {
      return appendRows(this.accountId, session, messages, stamp);
    }
    /** `{id, jsonlReadSize}` of the appended row. */
    appendWithSize(session, message) {
      const [{id, jsonlReadSize}] = appendRows(this.accountId, session, [message]);
      return {id, jsonlReadSize};
    }
    append(session, message) {
      return this.appendWithSize(session, message).id;
    }
    rewrite(session, rows) {
      const offsets = rewrite(this.accountId, session, rows);
      repointRoutines(this.accountId, session, offsets);
      return Promise.resolve(offsets);
    }
    /** Writes `rows` once and returns the resulting byte-offset rows without a second serialization pass. */
    rewriteWithRows(session, rows) {
      const written = [];
      const offsets = rewrite(this.accountId, session, rows, written);
      repointRoutines(this.accountId, session, offsets);
      return written;
    }
  };
}
