import {closeSync, existsSync, openSync, readSync, statSync} from 'node:fs';
import {open} from 'node:fs/promises';
import path from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import type {Daemon} from '../daemon.ts';

const FORWARD_CHUNK = 64 * 1024, BACKWARD_CHUNK = 8 * 2 ** 20, BATCH_ENTRIES = 256, BATCH_BYTES = 8 * 2 ** 20, BETWEEN_MS = 30, RETRY_MS = 1000;

type Extraction = {sessionId: string; sessionRunId: number; entryId: string; offset: number; summary: string; files: {path: string; addedLines: number; removedLines: number}[]};
export type BackfillBatch = {type: 'batch'; fromOffset: number; nextOffset: number; entries: Record<string, unknown>[]};

/** A history record as an extraction to link (5.5a's table), or undefined. */
export function extractionOf(record: Record<string, any> | undefined, offset: number): Extraction | undefined {
  if (!record || typeof record.id !== 'string' || record.type !== 'extraction' || record.status !== 'success' || record.trigger !== 'session_completed') return undefined;
  if (typeof record.sessionId !== 'string' || !Number.isInteger(record.sessionRunId) || typeof record.result?.summary !== 'string') return undefined;
  const changes = Array.isArray(record.changes) ? record.changes : [];
  if (!changes.length || !changes.every((change: any) => typeof change?.path === 'string' && Number.isFinite(change.addedLines) && Number.isFinite(change.removedLines))) return undefined;
  const summary = record.result.summary.trim();
  if (!summary || summary === 'NONE') return undefined;
  return {sessionId: record.sessionId, sessionRunId: record.sessionRunId, entryId: record.id, offset, summary,
    files: changes.map((change: any) => ({path: change.path, addedLines: change.addedLines, removedLines: change.removedLines}))};
}

/** The turn the extraction names, when it is that chat's. */
const turnOf = (database: DatabaseSync, extraction: Extraction) => database.prepare('SELECT jsonl_read_offset AS offset FROM session_turns WHERE id = ? AND session_id = ?')
  .get(extraction.sessionRunId, extraction.sessionId) as {offset: number} | undefined;
/** Writes the link; `replaceIfLater` replaces an existing one only for a later history entry, else an existing one stays. */
function link(database: DatabaseSync, extraction: Extraction, replaceIfLater: boolean): boolean {
  const turn = turnOf(database, extraction);
  if (!turn) return false;
  const values = [extraction.sessionId, turn.offset, extraction.sessionRunId, extraction.entryId, extraction.offset, extraction.summary, JSON.stringify(extraction.files.map(file => file.path))];
  const insert = 'INSERT INTO session_turn_memory_extractions (session_id, jsonl_read_offset, session_turn_id, history_entry_id, history_jsonl_offset, summary, files) VALUES (?, ?, ?, ?, ?, ?, ?)';
  const sql = replaceIfLater
    ? `${insert} ON CONFLICT (session_id, jsonl_read_offset) DO UPDATE SET session_turn_id = excluded.session_turn_id, history_entry_id = excluded.history_entry_id, history_jsonl_offset = excluded.history_jsonl_offset, summary = excluded.summary, files = excluded.files WHERE excluded.history_jsonl_offset > session_turn_memory_extractions.history_jsonl_offset`
    : `${insert} ON CONFLICT (session_id, jsonl_read_offset) DO NOTHING`;
  return Number(database.prepare(sql).run(...values).changes) > 0;
}
const transaction = <T>(database: DatabaseSync, work: () => T): T => {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
};
const parse = (text: string): Record<string, any> | undefined => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export function createMemoryBackfill(daemon: Daemon) {
  const file = (accountId: number) => path.join(daemon.data.paths.accountRoot(accountId), 'memory-private', '.history.jsonl');
  const database = (accountId: number) => daemon.data.stateSqlite(accountId) as DatabaseSync;
  const write = <T>(work: () => T): T => daemon.boundary.sync(work);
  const state = (accountId: number) => {
    const row = database(accountId).prepare('SELECT jsonl_read_offset AS forward, backfill_offset AS backward FROM memory_history_projection_state WHERE id = 1').get() as {forward: number; backward: number} | undefined;
    if (!row) throw new Error('Memory history projection state is missing');
    return row;
  };
  const tell = (accountId: number, chats: Iterable<string>) => {
    for (const sessionId of chats) void daemon.bus.emit('memory:extraction-completed' as never, {accountId, sessionId} as never);
  };

  /** Forward recovery (`reconcileSessionTurnMemoryExtractions`): each complete line from the forward cursor, one
   * compare-and-set transaction per line; answers the chats that gained or changed a link. */
  async function forward(accountId: number, signal: AbortSignal): Promise<Set<string>> {
    const chats = new Set<string>(), history = file(accountId);
    if (!existsSync(history)) return chats;
    let cursor = state(accountId).forward;
    if (cursor > statSync(history).size) {
      cursor = state(accountId).forward;
      if (cursor > statSync(history).size) {
        write(() => database(accountId).prepare('UPDATE memory_history_projection_state SET jsonl_read_offset = 0 WHERE id = 1').run());
        cursor = 0;
      }
    }
    const handle = openSync(history, 'r');
    try {
      let carry = Buffer.alloc(0), at = cursor;
      for (;;) {
        if (signal.aborted) throw Object.assign(new Error('Operation aborted'), {name: 'AbortError'});
        const chunk = Buffer.alloc(FORWARD_CHUNK), read = readSync(handle, chunk, 0, FORWARD_CHUNK, at + carry.length);
        if (!read) break;
        let buffer = Buffer.concat([carry, chunk.subarray(0, read)]), start = 0;
        for (let newline = buffer.indexOf(10); newline >= 0; newline = buffer.indexOf(10, start)) {
          const offset = at + start, next = at + newline + 1, extraction = extractionOf(parse(buffer.subarray(start, newline).toString('utf8').trim()), offset);
          write(() => transaction(database(accountId), () => {
            const moved = Number(database(accountId).prepare('UPDATE memory_history_projection_state SET jsonl_read_offset = ? WHERE id = 1 AND jsonl_read_offset = ?').run(next, offset).changes) > 0;
            if (moved && extraction && link(database(accountId), extraction, true)) chats.add(extraction.sessionId);
          }));
          start = newline + 1;
        }
        // Only complete lines: a trailing piece waits for a later pass.
        at += start;
        carry = buffer.subarray(start);
        buffer = Buffer.alloc(0);
        if (read < FORWARD_CHUNK) break;
      }
    } finally {
      closeSync(handle);
    }
    return chats;
  }

  /** One backward batch from `start` (5.5a's worker): records read backwards, partial and unparsable ones skipped. */
  async function backward(accountId: number, start: number): Promise<BackfillBatch> {
    const handle = await open(file(accountId), 'r');
    try {
      const size = (await handle.stat()).size, from = Math.min(start, size), entries: Record<string, unknown>[] = [];
      let end = from, carry = Buffer.alloc(0), lastOffset = from, skipPartial = false;
      if (from > 0) {
        const before = Buffer.alloc(1);
        await handle.read(before, 0, 1, from - 1);
        skipPartial = before[0] !== 10;
      }
      while (end > 0) {
        const length = Math.min(BACKWARD_CHUNK, end), chunk = Buffer.alloc(length);
        await handle.read(chunk, 0, length, end - length);
        let buffer = Buffer.concat([chunk, carry]), stop = buffer.length;
        const base = end - length;
        // Each record ends at a newline; the piece before the chunk's first newline may continue in the next chunk.
        for (let newline = buffer.lastIndexOf(10, stop - 1); ; newline = buffer.lastIndexOf(10, stop - 1)) {
          const recordStart = newline + 1;
          if (newline < 0 && base > 0) break;
          const record = buffer.subarray(recordStart, stop), offset = base + recordStart;
          if (skipPartial) skipPartial = false;
          else if (record.length && record.includes('"sessionRunId":')) {
            const parsed = parse(record.toString('utf8'));
            if (parsed) {
              entries.push({id: parsed.id, offset, type: parsed.type, status: parsed.status, trigger: parsed.trigger, sessionId: parsed.sessionId, sessionRunId: parsed.sessionRunId,
                result: {summary: parsed.result?.summary}, changes: Array.isArray(parsed.changes) ? parsed.changes.map((change: any) => ({path: change?.path, addedLines: change?.addedLines, removedLines: change?.removedLines})) : parsed.changes});
              lastOffset = offset;
              if (entries.length >= BATCH_ENTRIES || from - lastOffset >= BATCH_BYTES) return {type: 'batch', fromOffset: start, nextOffset: lastOffset, entries};
            }
          }
          if (newline < 0) break;
          stop = newline;
        }
        carry = buffer.subarray(0, stop);
        buffer = Buffer.alloc(0);
        end = base;
      }
      return {type: 'batch', fromOffset: start, nextOffset: 0, entries};
    } finally {
      await handle.close();
    }
  }

  /** `commitBackfillBatch`: the links of a batch and the cursor's move, in one transaction; answers the chats that gained one. */
  function commit(accountId: number, batch: BackfillBatch): Set<string> {
    if (batch.nextOffset < 0 || batch.nextOffset > batch.fromOffset) throw new Error(`Invalid memory history backfill cursor: ${batch.fromOffset} -> ${batch.nextOffset}`);
    const extractions = batch.entries.map(entry => extractionOf(entry as Record<string, any>, Number(entry.offset))).filter((entry): entry is Extraction => !!entry);
    return write(() => transaction(database(accountId), () => {
      const chats = new Set<string>();
      for (const extraction of extractions) if (link(database(accountId), extraction, false)) chats.add(extraction.sessionId);
      const moved = Number(database(accountId).prepare('UPDATE memory_history_projection_state SET backfill_offset = ? WHERE id = 1 AND backfill_offset = ?').run(batch.nextOffset, batch.fromOffset).changes) > 0;
      if (!moved) throw new Error('Memory history backfill cursor changed before batch commit');
      return chats;
    }));
  }

  const runs = new Map<number, {controller: AbortController; forward: boolean}>();
  /** One account's backward pass at a time across the daemon. */
  let slot: Promise<unknown> = Promise.resolve();
  const sleep = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), {once: true});
  });

  async function loop(accountId: number, run: {controller: AbortController; forward: boolean}) {
    const {signal} = run.controller, {logger} = daemon;
    let started = false;
    while (!signal.aborted) {
      if (run.forward) {
        run.forward = false;
        try {
          tell(accountId, await forward(accountId, signal));
        } catch (error) {
          if (signal.aborted) break;
          logger.warn('[MemoryBackfill] Recovery failed. Retrying from the last saved position.', {accountId, error});
          run.forward = true;
          await sleep(RETRY_MS, signal);
          continue;
        }
      }
      const left = state(accountId).backward;
      if (left === 0) {
        if (started) logger.info('[MemoryBackfill] completed', {accountId});
        break;
      }
      if (!started) {
        logger.info('[MemoryBackfill] started', {accountId, bytesLeft: left});
        started = true;
      }
      const turn = slot.then(async () => {
        const batch = await backward(accountId, left), chats = commit(accountId, batch);
        tell(accountId, chats);
        logger.debug?.('[MemoryBackfill] batch', {accountId, bytesScanned: batch.fromOffset - batch.nextOffset, bytesLeft: batch.nextOffset});
      });
      slot = turn.catch(() => {});
      try {
        await turn;
        await sleep(BETWEEN_MS, signal);
      } catch (error) {
        if (signal.aborted) break;
        logger.warn('[MemoryBackfill] Backfill worker failed. Resuming from the saved checkpoint.', {accountId, error});
        await sleep(RETRY_MS, signal);
      }
    }
  }

  return {
    /** `startSessionTurnMemoryBackfill`: starts the account's run, or asks a running one to look forward again. */
    start(accountId: number) {
      const running = runs.get(accountId);
      if (running) return void (running.forward = true);
      const run = {controller: new AbortController(), forward: true};
      runs.set(accountId, run);
      void (async () => {
        try {
          await daemon.boundary.awaited(() => loop(accountId, run));
        } catch (error) {
          daemon.logger.warn('[MemoryBackfill] stopped', {accountId, error});
        }
        runs.delete(accountId);
        // A forward request that came while it was ending starts it again.
        if (run.forward && !run.controller.signal.aborted) {
          try {
            this.start(accountId);
          } catch (error) {
            daemon.logger.warn('[MemoryBackfill] failed to restart requested forward recovery', {accountId, error});
          }
        }
      })();
    },
    /** Forget, and shutdown: the account's run stops. */
    stop(accountId?: number) {
      for (const [id, run] of runs) if (accountId === undefined || id === accountId) run.controller.abort();
    },
    forward, backward, commit,
  };
}
