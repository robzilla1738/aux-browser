import {closeSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, rmdirSync, statSync, writeSync, type BigIntStats} from 'node:fs';
import {mkdir as mkdirAsync, readFile as readFileAsync, rename as renameAsync, rm as rmAsync, rmdir as rmdirAsync, stat as statAsync, open as openAsync} from 'node:fs/promises';
import path from 'node:path';
import {markSettledBrokerError} from '../boundary.ts';

const LOCK_STALE_MS = 30_000, LOCK_WAIT_MS = 5_000, LOCK_RETRY_MS = 20;
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const pause = (ms: number) => void Atomics.wait(sleeper, 0, 0, ms);
const pauseAsync = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
/** In-process FIFO queues and held-lock tracking per resolved path so concurrent async writes never
 * spin on EEXIST and a stray synchronous caller never freezes the event loop waiting on its own process. */
const asyncQueues = new Map<string, Promise<unknown>>();
const activeAsyncLocks = new Set<string>();
const fileVersion = (stat: BigIntStats) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');

export class CorruptJsonFileError extends Error {
  override name = 'CorruptJsonFileError';
  readonly file: string;
  constructor(file: string, cause: unknown) {
    super(`${path.basename(file)} is not valid JSON`, {cause});
    this.file = file;
  }
}

export interface JsonStoreOptions<T> {
  /** The file's permissions when this backend creates it. */
  mode?: number;
  /** A value to use in place of a file that does not parse (the registry: its newest valid backup). */
  recover?: () => T | undefined;
  onCorrupt?: (file: string, movedTo: string, error: unknown) => void;
  /** Reads the file's text, for a file people also edit by hand (models.json takes comments and trailing commas), or one
   * whose secrets are sealed (settings.json: data/settings-seal.ts). */
  parse?: (text: string) => T;
  /** The value as written to the file, when that differs from the value held (settings.json's sealed secrets). */
  encode?: (value: T) => T;
  /** Admits a replace (the temporary file, its fsync and the rename, as one write): the write boundary's `sync`. */
  write?: (<R>(work: () => R) => R) | undefined;
  /** Admits an async replace as one write: the write boundary's `awaited`. */
  writeAsync?: (<R>(work: () => R | Promise<R>) => Promise<R>) | undefined;
  /** The write boundary's `noteUntracked`: told when the lock could not be let go after a locked write
   * (write-boundary.md, "noteUntracked"), so shutdown knows work may have escaped. */
  noteUntracked?: (() => void) | undefined;
  publish?: {validate(bytes: Buffer): void; finish(bytes: Buffer): void} | undefined;
}

export class FileJsonStoreBackend<T extends object> {
  readonly file: string;
  readonly #lockKey: string;
  readonly #defaults: T;
  readonly #options: JsonStoreOptions<T>;
  /** Cache the bytes as text. Parsing them gives each reader an independent object. A custom
   * parser may resolve secrets and other state outside this file and must always read it again. */
  #cache: {version: string; text: string} | undefined;

  constructor(file: string, defaults: T, options: JsonStoreOptions<T> = {}) {
    this.file = file;
    this.#lockKey = path.resolve(file);
    this.#defaults = defaults;
    this.#options = options;
  }

  #readText(): string | undefined {
    try {
      return readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async #readTextAsync(): Promise<string | undefined> {
    try {
      return await readFileAsync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  #readKeyed(): {text: string; version?: string} | undefined {
    let descriptor: number;
    try {
      descriptor = openSync(this.file, 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    try {
      const version = fileVersion(fstatSync(descriptor, {bigint: true}));
      const text = readFileSync(descriptor, 'utf8');
      // An in-place edit can overlap a read. Never associate those bytes with a cached version.
      return fileVersion(fstatSync(descriptor, {bigint: true})) === version ? {text, version} : {text};
    } finally {
      closeSync(descriptor);
    }
  }

  async #readKeyedAsync(): Promise<{text: string; version?: string} | undefined> {
    let handle;
    try {
      handle = await openAsync(this.file, 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    try {
      const version = fileVersion(await handle.stat({bigint: true}));
      const text = await handle.readFile('utf8');
      return fileVersion(await handle.stat({bigint: true})) === version ? {text, version} : {text};
    } finally {
      await handle.close();
    }
  }

  /** The cached text when the file on disk still has the version it was read from. */
  #cacheHit(): string | undefined {
    const entry = this.#cache;
    if (entry === undefined) return undefined;
    try {
      if (fileVersion(statSync(this.file, {bigint: true})) === entry.version) return entry.text;
    } catch {
      return undefined;
    }
    return undefined;
  }

  /** `#cacheHit` without holding the event loop. */
  async #cacheHitAsync(): Promise<string | undefined> {
    const entry = this.#cache;
    if (entry === undefined) return undefined;
    try {
      if (fileVersion(await statAsync(this.file, {bigint: true})) === entry.version) return entry.text;
    } catch {
      return undefined;
    }
    return undefined;
  }

  #parse(text: string | undefined): T {
    if (text === undefined || text.trim() === '') return structuredClone(this.#defaults);
    try {
      return this.#options.parse ? this.#options.parse(text) : JSON.parse(text) as T;
    } catch (error) {
      throw new CorruptJsonFileError(this.file, error);
    }
  }

  /** The file as it is now, or the defaults when there is none. Takes no lock; writes only to replace a corrupt file. */
  read(): T {
    try {
      if (this.#options.parse) return this.#parse(this.#readText());
      const hit = this.#cacheHit();
      if (hit !== undefined) return this.#parse(hit);
      const keyed = this.#readKeyed();
      const value = this.#parse(keyed?.text);
      if (keyed?.version !== undefined) this.#cache = {version: keyed.version, text: keyed.text};
      return value;
    } catch (error) {
      if (!(error instanceof CorruptJsonFileError)) throw error;
      return this.withLock(raw => ({result: raw}));
    }
  }

  async readAsync(): Promise<T> {
    try {
      if (this.#options.parse) return this.#parse(await this.#readTextAsync());
      const hit = await this.#cacheHitAsync();
      if (hit !== undefined) return this.#parse(hit);
      const keyed = await this.#readKeyedAsync();
      const value = this.#parse(keyed?.text);
      if (keyed?.version !== undefined) this.#cache = {version: keyed.version, text: keyed.text};
      return value;
    } catch (error) {
      if (!(error instanceof CorruptJsonFileError)) throw error;
      return this.withLockAsync(raw => ({result: raw}));
    }
  }

  exists(): boolean {
    return this.#readText() !== undefined;
  }

  async existsAsync(): Promise<boolean> {
    return await this.#readTextAsync() !== undefined;
  }

  /** Runs `fn` on the parsed file with the lock held; writes `next` when `fn` returns one. */
  withLock<R>(fn: (raw: T) => {result: R; next?: T}): R {
    const write = this.#options.write ?? (work => work());
    write(() => mkdirSync(path.dirname(this.file), {recursive: true}));
    const lock = `${this.file}.lock`;
    this.#acquire(lock, write);
    try {
      let text = this.#readText(), current: T, healed = false;
      try {
        current = this.#parse(text);
      } catch (error) {
        if (!(error instanceof CorruptJsonFileError)) throw error;
        const movedTo = `${this.file}.corrupt-${Date.now()}`;
        write(() => renameSync(this.file, movedTo));
        this.#options.onCorrupt?.(this.file, movedTo, error.cause);
        current = this.#options.recover?.() ?? structuredClone(this.#defaults);
        text = undefined;
        healed = true;
      }
      const {result, next} = fn(current);
      if (next !== undefined || healed) write(() => this.#replace(next ?? current, text));
      return result;
    } finally {
      try {
        write(() => rmdirSync(lock));
      } catch (error) {
        // Gone means taken over as stale by another process: nothing of ours is left. Anything else (a refused or failed
        // removal) leaves the lock behind.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.#options.noteUntracked?.();
      }
    }
  }

  /** `withLock` without holding the event loop: serialized in-process, admitted as one boundary operation so
   * shutdown waits for the held lock to finish and release cleanly without poisoning the boundary on lock contention. */
  async withLockAsync<R>(fn: (raw: T) => {result: R; next?: T} | Promise<{result: R; next?: T}>, onCommitted?: (result: R) => void): Promise<R> {
    const key = this.#lockKey;
    const previous = asyncQueues.get(key) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(() => this.#runLockedAsync(fn, onCommitted));
    const settled = run.then(() => {}, () => {});
    asyncQueues.set(key, settled);
    void settled.then(() => { if (asyncQueues.get(key) === settled) asyncQueues.delete(key); });
    return run;
  }

  async #runLockedAsync<R>(fn: (raw: T) => {result: R; next?: T} | Promise<{result: R; next?: T}>, onCommitted?: (result: R) => void): Promise<R> {
    const write = this.#options.writeAsync ?? (async work => work());
    const key = this.#lockKey, lock = `${this.file}.lock`;
    return write(async () => {
      await mkdirAsync(path.dirname(this.file), {recursive: true});
      activeAsyncLocks.add(key);
      try {
        await this.#acquireAsync(lock);
      } catch (error) {
        activeAsyncLocks.delete(key);
        if (error && typeof error === 'object') markSettledBrokerError(error);
        throw error;
      }
      let caught: {error: unknown} | undefined;
      let releaseFailure: unknown;
      let outcome!: R;
      try {
        let text = await this.#readTextAsync(), current: T, healed = false;
        try {
          current = this.#parse(text);
        } catch (error) {
          if (!(error instanceof CorruptJsonFileError)) throw error;
          const movedTo = `${this.file}.corrupt-${Date.now()}`;
          await renameAsync(this.file, movedTo);
          this.#options.onCorrupt?.(this.file, movedTo, error.cause);
          current = this.#options.recover?.() ?? structuredClone(this.#defaults);
          text = undefined;
          healed = true;
        }
        const {result, next} = await fn(current);
        if (next !== undefined || healed) await this.#replaceAsync(next ?? current, text);
        onCommitted?.(result);
        outcome = result;
      } catch (error) {
        caught = {error};
      } finally {
        try {
          await rmdirAsync(lock);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            this.#options.noteUntracked?.();
            releaseFailure = error;
          }
        } finally {
          activeAsyncLocks.delete(key);
        }
      }
      if (releaseFailure) throw caught ? caught.error : releaseFailure;
      if (caught) {
        if (caught.error && typeof caught.error === 'object') markSettledBrokerError(caught.error);
        throw caught.error;
      }
      return outcome;
    });
  }

  /** A lock is a folder beside the file: making a folder either succeeds or fails as one step on every filesystem. */
  #acquire(lock: string, write: <R>(work: () => R) => R) {
    const deadline = performance.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        write(() => mkdirSync(lock));
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (activeAsyncLocks.has(this.#lockKey)) throw Error(`${path.basename(this.file)} is already locked asynchronously in this process`);
      }
      try {
        // Left behind by a process that died while holding it.
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          write(() => rmdirSync(lock));
          continue;
        }
      } catch {
        continue;
      }
      if (performance.now() > deadline) throw Error(`${path.basename(this.file)} is locked by another process`);
      pause(LOCK_RETRY_MS);
    }
  }

  async #acquireAsync(lock: string) {
    const deadline = performance.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        await mkdirAsync(lock);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      try {
        if (Date.now() - (await statAsync(lock)).mtimeMs > LOCK_STALE_MS) {
          await rmdirAsync(lock);
          continue;
        }
      } catch {
        continue;
      }
      if (performance.now() > deadline) throw Error(`${path.basename(this.file)} is locked by another process`);
      await pauseAsync(LOCK_RETRY_MS);
    }
  }

  #replace(next: T, previousText: string | undefined) {
    const text = JSON.stringify(this.#options.encode ? this.#options.encode(next) : next, null, 2);
    if (text === previousText) return;
    const bytes = Buffer.from(text), {publish} = this.#options;
    publish?.validate(bytes);
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      const descriptor = openSync(temporary, 'w', this.#options.mode ?? 0o600);
      try {
        for (let written = 0; written < bytes.length;) written += writeSync(descriptor, bytes, written, bytes.length - written);
        fsyncSync(descriptor);
      } finally {
        closeSync(descriptor);
      }
      renameSync(temporary, this.file);
    } catch (error) {
      rmSync(temporary, {force: true});
      throw error;
    }
    publish?.finish(bytes);
  }

  async #replaceAsync(next: T, previousText: string | undefined) {
    const text = JSON.stringify(this.#options.encode ? this.#options.encode(next) : next, null, 2);
    if (text === previousText) return;
    const bytes = Buffer.from(text), {publish} = this.#options;
    publish?.validate(bytes);
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      const handle = await openAsync(temporary, 'w', this.#options.mode ?? 0o600);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await renameAsync(temporary, this.file);
    } catch (error) {
      await rmAsync(temporary, {force: true});
      throw error;
    }
    publish?.finish(bytes);
  }
}
