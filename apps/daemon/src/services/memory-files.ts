import {createHash} from 'node:crypto';
import {nanoid} from '../ids.ts';
import {appendFile, mkdir, open, readFile, rename, rm, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {createTwoFilesPatch} from 'diff';

export const HISTORY_CHUNK_BYTES = 64 * 1024;
export const isContextAwarenessMemoryPath = (pagePath: string): boolean => pagePath.replaceAll('\\', '/').includes('episodic/context-awareness-');

export interface MemoryChange {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  beforeContent: string | null;
  afterContent: string | null;
  beforeSha256: string | null;
  afterSha256: string | null;
  unifiedDiff: string;
  addedLines: number;
  removedLines: number;
}
const sha = (text: string | null) => text === null ? null : createHash('sha256').update(text).digest('hex');
/** The pages that differ between two snapshots (path → text), in path order; Context Awareness pages left out. */
export function diffMemorySnapshots(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): MemoryChange[] {
  return [...new Set([...before.keys(), ...after.keys()])].sort().filter(page => !isContextAwarenessMemoryPath(page)).flatMap(page => {
    const old = before.get(page) ?? null, now = after.get(page) ?? null;
    if (old === now) return [];
    // Line counts by a real line diff; the diff text as today's writes it: every old line removed, every new one added.
    const body = createTwoFilesPatch(page, page, old ?? '', now ?? '', undefined, undefined, {context: 0}).split('\n').slice(4).filter(line => !line.startsWith('\\'));
    const lines = (text: string | null) => text === null || text === '' ? [] : text.replace(/\n$/, '').split('\n');
    const unifiedDiff = [`--- a/${page}`, `+++ b/${page}`, '@@', ...lines(old).map(line => `-${line}`), ...lines(now).map(line => `+${line}`)].join('\n');
    // In today's key order: the entries are written to `.history.jsonl` as JSON, so the order shows in the file.
    return [{path: page, status: old === null ? 'added' as const : now === null ? 'deleted' as const : 'modified' as const, beforeSha256: sha(old), afterSha256: sha(now),
      beforeContent: old, afterContent: now, addedLines: body.filter(line => line.startsWith('+')).length, removedLines: body.filter(line => line.startsWith('-')).length, unifiedDiff}];
  });
}

/** Provider signatures stripped from stored messages: they are long and mean nothing outside the request. */
const SIGNATURES = new Set(['textSignature', 'thinkingSignature', 'signature', 'encryptedContent', 'redactedThinking']);
const unsigned = (value: unknown): unknown => Array.isArray(value) ? value.map(unsigned)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([key]) => !SIGNATURES.has(key)).map(([key, inner]) => [key, unsigned(inner)])) : value;
/** A history entry with its id, its messages without provider signatures. */
export function createMemoryHistoryEntry<T extends {messages?: unknown[]}>(fields: T): T & {id: string} {
  // Ids as today's: 16 characters, not a UUID (procedure-runs.json).
  return {id: nanoid(), ...fields, ...fields.messages ? {messages: unsigned(fields.messages) as unknown[]} : {}};
}
/** The fields a history listing shows, without any page's text or the messages. */
export function parseMemoryHistorySummary(line: string) {
  const {messages: _messages, changes, ...rest} = JSON.parse(line) as {messages?: unknown; changes?: MemoryChange[]; [key: string]: unknown};
  return {...rest, changes: (changes ?? []).filter(change => !isContextAwarenessMemoryPath(change.path)).map(({path: page, status, beforeSha256, afterSha256, addedLines, removedLines}) => ({path: page, status, beforeSha256, afterSha256, addedLines, removedLines}))};
}

/** One mutex per file path, in this process; `using` the acquired lock releases it. */
const locks = new Map<string, Promise<void>>();
export function lockFor(file: string) {
  return {
    async acquire(): Promise<Disposable & {release(): void}> {
      const key = path.resolve(file), before = locks.get(key) ?? Promise.resolve();
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const chained = before.then(() => held);
      locks.set(key, chained);
      await before;
      let done = false;
      const end = () => {
        if (done) return;
        done = true;
        release();
        if (locks.get(key) === chained) locks.delete(key);
      };
      return {release: end, [Symbol.dispose]: end};
    },
  };
}

export interface WriteBoundary {
  /** Runs an awaited write as admitted work (the native host's boundary); outside Aux it just runs it. */
  awaited<T>(write: () => Promise<T>): Promise<T>;
}
const ADMIT_ALL: WriteBoundary = {awaited: write => write()};

export function createMemoryFiles({controlHome, taskHome, boundary = ADMIT_ALL}: {controlHome: string; taskHome: string; boundary?: WriteBoundary}) {
  /** The account folder in the control home for an account root in either home. */
  const controlRoot = (accountRoot: string) => {
    const relative = path.relative(path.resolve(taskHome), path.resolve(accountRoot));
    return !relative.startsWith('..') && !path.isAbsolute(relative) ? path.join(controlHome, relative) : accountRoot;
  };
  const taskRoot = (accountRoot: string) => {
    const relative = path.relative(path.resolve(controlHome), path.resolve(accountRoot));
    return !relative.startsWith('..') && !path.isAbsolute(relative) ? path.join(taskHome, relative) : accountRoot;
  };
  const appending = new Map<string, Promise<unknown>>();
  const append = (accountRoot: string, entry: object): Promise<number> => {
    const file = path.join(controlRoot(accountRoot), 'memory-private', '.history.jsonl'), previous = appending.get(file) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(() => boundary.awaited(async () => {
      await mkdir(path.dirname(file), {recursive: true, mode: 0o700});
      const offset = await stat(file).then(found => found.size, () => 0);
      await appendFile(file, `${JSON.stringify(entry)}\n`, 'utf8');
      return offset;
    }));
    appending.set(file, next);
    return next;
  };
  const memoryDir = (accountRoot: string) => path.join(taskRoot(accountRoot), 'memory');
  const write = (file: string, text: string) => boundary.awaited(async () => {
    await mkdir(path.dirname(file), {recursive: true});
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
      await writeFile(temporary, text, 'utf8');
      await rename(temporary, file);
    } catch (error) {
      await rm(temporary, {force: true});
      throw error;
    }
  });
  return {
    /**
     * Reverts an entry (5.2): only when every page it touched still holds what the entry left; then each is put back
     * as it was before (removed, or made again) and a `revert` entry is appended. Otherwise a failed `revert` entry
     * records how many pages changed since, and the conflicts are returned.
     */
    async revertMemoryHistoryEntry({accountRoot, target}: {accountRoot: string; target: {id: string; changes: MemoryChange[]}}) {
      const started = Date.now(), directory = memoryDir(accountRoot), read = (page: string) => readFile(path.join(directory, page), 'utf8').catch(() => null);
      const current = new Map(await Promise.all(target.changes.map(async change => [change.path, await read(change.path)] as const)));
      const conflicts = target.changes.filter(change => sha(current.get(change.path) ?? null) !== change.afterSha256).map(change => ({path: change.path}));
      const finish = (fields: object) => ({type: 'revert', trigger: 'manual_revert', targetHistoryEntryId: target.id, startedAt: new Date(started).toISOString(), finishedAt: new Date().toISOString(),
        elapsedMs: Date.now() - started, messages: [], ...fields});
      if (conflicts.length) {
        const entry = createMemoryHistoryEntry(finish({status: 'failed', result: {filesTouched: [], errorMessage: `${conflicts.length} memory ${conflicts.length === 1 ? 'file has' : 'files have'} changed since`}, changes: []}));
        await append(accountRoot, entry);
        return {entry, conflicts};
      }
      for (const change of target.changes) {
        const file = path.join(directory, change.path);
        if (change.beforeContent === null) await boundary.awaited(() => rm(file, {force: true}));
        else await write(file, change.beforeContent);
      }
      const before = new Map([...current].filter((entry): entry is [string, string] => entry[1] !== null));
      const after = new Map(target.changes.filter(change => change.beforeContent !== null).map(change => [change.path, change.beforeContent!] as const));
      const entry = createMemoryHistoryEntry(finish({status: 'success', result: {filesTouched: target.changes.map(change => change.path)}, changes: diffMemorySnapshots(before, after)}));
      await append(accountRoot, entry);
      return {entry, conflicts: []};
    },
    /** `task/u/<a>/memory`. */
    memoryDir: (accountRoot: string) => path.join(taskRoot(accountRoot), 'memory'),
    /** `control/u/<a>/memory-private/.history.jsonl`. */
    historyPath: (accountRoot: string) => path.join(controlRoot(accountRoot), 'memory-private', '.history.jsonl'),
    /** Writes through `<path>.<pid>.<ms>.tmp` and a rename, inside the write boundary. */
    atomicWrite: (file: string, text: string) => boundary.awaited(async () => {
      await mkdir(path.dirname(file), {recursive: true});
      const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
      try {
        await writeFile(temporary, text, 'utf8');
        await rename(temporary, file);
      } catch (error) {
        await rm(temporary, {force: true});
        throw error;
      }
    }),
    /** Appends one entry, serialised per account; returns the byte offset it starts at. */
    appendMemoryHistoryEntry(accountRoot: string, entry: object): Promise<number> {
      const file = path.join(controlRoot(accountRoot), 'memory-private', '.history.jsonl'), previous = appending.get(file) ?? Promise.resolve();
      const next = previous.catch(() => {}).then(() => boundary.awaited(async () => {
        await mkdir(path.dirname(file), {recursive: true, mode: 0o700});
        const offset = await stat(file).then(found => found.size, () => 0);
        await appendFile(file, `${JSON.stringify(entry)}\n`, 'utf8');
        return offset;
      }));
      appending.set(file, next);
      return next;
    },
  };
}

/** The history file's lines, newest first, read backwards in 64 KB chunks; `cursor` (an offset) starts before it. */
export async function* readHistoryLinesReverse(file: string, cursor?: string | number): AsyncGenerator<{offset: number; line: string}> {
  let handle;
  try {
    handle = await open(file, 'r');
  } catch (error) {
    if ((error as {code?: string}).code === 'ENOENT') return;
    throw error;
  }
  try {
    let end = Math.min((await handle.stat()).size, cursor === undefined ? Infinity : Number(cursor)), tail = Buffer.alloc(0);
    while (end > 0 || tail.length) {
      const start = Math.max(0, end - HISTORY_CHUNK_BYTES), chunk = Buffer.alloc(end - start);
      if (chunk.length) await handle.read(chunk, 0, chunk.length, start);
      let joined = Buffer.concat([chunk, tail]), at = joined.lastIndexOf(0x0a, joined.length - 1);
      // A line is complete once its start is known: everything after the last line break in what has been read.
      while (at >= 0) {
        const line = joined.subarray(at + 1).toString('utf8');
        if (line.trim()) yield {offset: start + at + 1, line};
        joined = joined.subarray(0, at);
        at = joined.lastIndexOf(0x0a);
      }
      tail = joined;
      end = start;
      if (start === 0) {
        if (tail.length && tail.toString('utf8').trim()) yield {offset: 0, line: tail.toString('utf8')};
        return;
      }
    }
  } finally {
    await handle.close();
  }
}

/** An entry without Context Awareness pages among its changes and files touched. */
export function withoutContextAwarenessArtifacts<T extends {changes?: {path: string}[]; result?: {filesTouched?: string[]}}>(entry: T): T {
  return {...entry, ...entry.changes ? {changes: entry.changes.filter(change => !isContextAwarenessMemoryPath(change.path))} : {},
    ...entry.result?.filesTouched ? {result: {...entry.result, filesTouched: entry.result.filesTouched.filter(page => !isContextAwarenessMemoryPath(page))}} : {}};
}
