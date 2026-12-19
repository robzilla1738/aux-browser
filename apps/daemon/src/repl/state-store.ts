// Bounded REPL memory & persistence helpers:
// 1. Cell binding auto-unload (>5 cells idle OR >512 KiB total serialized bindings).
// 2. Warm QuickJS interpreter LRU cap (evicts oldest idle interpreter after snapshotting state).
// 3. zstd-compressed SQLite state snapshots surviving daemon restarts (using Node 26 `node:zlib` zstd + `node:sqlite`).
import {zstdCompressSync, zstdDecompressSync} from 'node:zlib';
import type {DatabaseSync} from 'node:sqlite';

export const DEFAULT_MAX_BINDING_IDLE_CELLS = 5;
export const DEFAULT_MAX_BINDINGS_BYTES = 512 * 1024;
export const DEFAULT_WARM_INTERPRETER_LIMIT = 16;

export interface CellBindingMeta {
  name: string;
  sizeBytes: number;
  lastTouchedCell: number;
  fingerprint: string;
}

export interface UnloadDecision {
  evicted: string[];
  keptCount: number;
  keptBytes: number;
}

/** Tracks user-defined REPL global bindings across cells and selects stale (>5 cells) or oversized (>512 KiB) bindings to unload. */
export class CellBindingTracker {
  readonly #maxIdleCells: number;
  readonly #maxTotalBytes: number;
  readonly #bindings = new Map<string, CellBindingMeta>();

  constructor(options: {maxIdleCells?: number; maxTotalBytes?: number} = {}) {
    this.#maxIdleCells = Math.max(1, options.maxIdleCells ?? DEFAULT_MAX_BINDING_IDLE_CELLS);
    this.#maxTotalBytes = Math.max(1024, options.maxTotalBytes ?? DEFAULT_MAX_BINDINGS_BYTES);
  }

  /** Reconciles the current cell's user bindings (`name -> {sizeBytes, fingerprint}`) and returns names to unload. */
  reconcile(
    cellIndex: number,
    current: ReadonlyMap<string, {sizeBytes: number; fingerprint: string}>,
  ): UnloadDecision {
    // Drop bindings the user explicitly deleted.
    for (const existing of [...this.#bindings.keys()]) {
      if (!current.has(existing)) this.#bindings.delete(existing);
    }

    // Add new bindings or mark modified bindings as touched in this cell.
    for (const [name, info] of current) {
      const prev = this.#bindings.get(name);
      if (!prev || prev.fingerprint !== info.fingerprint || prev.sizeBytes !== info.sizeBytes) {
        this.#bindings.set(name, {
          name,
          sizeBytes: info.sizeBytes,
          fingerprint: info.fingerprint,
          lastTouchedCell: cellIndex,
        });
      }
    }

    const evicted: string[] = [];

    // 1. Evict bindings idle for strictly more than `maxIdleCells` cells (>5 cells).
    for (const meta of [...this.#bindings.values()]) {
      if (cellIndex - meta.lastTouchedCell > this.#maxIdleCells) {
        this.#bindings.delete(meta.name);
        evicted.push(meta.name);
      }
    }

    // 2. Evict any individual binding that alone exceeds the byte ceiling without wiping small live variables.
    for (const meta of [...this.#bindings.values()]) {
      if (meta.sizeBytes > this.#maxTotalBytes) {
        this.#bindings.delete(meta.name);
        evicted.push(meta.name);
      }
    }

    // 3. Enforce total size ceiling (512 KiB): evict oldest-touched, then largest first.
    let totalBytes = [...this.#bindings.values()].reduce((sum, item) => sum + item.sizeBytes, 0);
    if (totalBytes > this.#maxTotalBytes) {
      const candidates = [...this.#bindings.values()].sort(
        (a, b) => a.lastTouchedCell - b.lastTouchedCell || b.sizeBytes - a.sizeBytes || a.name.localeCompare(b.name),
      );
      for (const candidate of candidates) {
        if (totalBytes <= this.#maxTotalBytes) break;
        this.#bindings.delete(candidate.name);
        evicted.push(candidate.name);
        totalBytes -= candidate.sizeBytes;
      }
    }

    return {
      evicted,
      keptCount: this.#bindings.size,
      keptBytes: totalBytes,
    };
  }

  snapshotMeta(): CellBindingMeta[] {
    return [...this.#bindings.values()];
  }

  clear(): void {
    this.#bindings.clear();
  }
}

export interface ReplStateSnapshot {
  sessionId: string;
  cellIndex: number;
  bindings: Record<string, unknown>;
  uncompressedBytes: number;
  compressedBytes: number;
  updatedAt: number;
}

const SNAPSHOT_TABLE = 'aux_repl_snapshots';

/** Zstd-compressed SQLite state store surviving daemon restarts & LRU interpreter eviction. */
export class ReplStateStore {
  readonly #db: DatabaseSync;
  readonly #write: <R>(work: () => R) => R;
  #initialized = false;

  constructor(db: DatabaseSync, write: <R>(work: () => R) => R = work => work()) {
    this.#db = db;
    this.#write = write;
  }

  #ensureTable(): void {
    if (this.#initialized) return;
    this.#write(() => {
      this.#db.exec(`CREATE TABLE IF NOT EXISTS ${SNAPSHOT_TABLE} (
        session_id TEXT PRIMARY KEY,
        cell_index INTEGER NOT NULL DEFAULT 0,
        payload_zstd BLOB NOT NULL,
        uncompressed_bytes INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      )`);
    });
    this.#initialized = true;
  }

  save(sessionId: string, cellIndex: number, bindings: Record<string, unknown>, now = Date.now()): ReplStateSnapshot {
    this.#ensureTable();
    const json = Buffer.from(JSON.stringify(bindings), 'utf8');
    const compressed = zstdCompressSync(json);
    this.#write(() => {
      this.#db.prepare(`INSERT INTO ${SNAPSHOT_TABLE} (session_id, cell_index, payload_zstd, uncompressed_bytes, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          cell_index = excluded.cell_index,
          payload_zstd = excluded.payload_zstd,
          uncompressed_bytes = excluded.uncompressed_bytes,
          updated_at = excluded.updated_at`)
        .run(sessionId, cellIndex, compressed, json.length, now);
    });
    return {
      sessionId,
      cellIndex,
      bindings,
      uncompressedBytes: json.length,
      compressedBytes: compressed.length,
      updatedAt: now,
    };
  }

  load(sessionId: string): ReplStateSnapshot | null {
    try {
      this.#ensureTable();
    } catch {
      return null;
    }
    const row = this.#db.prepare(
      `SELECT session_id, cell_index, payload_zstd, uncompressed_bytes, updated_at FROM ${SNAPSHOT_TABLE} WHERE session_id = ?`,
    ).get(sessionId) as {session_id: string; cell_index: number; payload_zstd: Uint8Array; uncompressed_bytes: number; updated_at: number} | undefined;
    if (!row) return null;
    try {
      const raw = zstdDecompressSync(Buffer.from(row.payload_zstd));
      const parsed = JSON.parse(raw.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return {
        sessionId: row.session_id,
        cellIndex: row.cell_index,
        bindings: parsed as Record<string, unknown>,
        uncompressedBytes: row.uncompressed_bytes,
        compressedBytes: row.payload_zstd.byteLength,
        updatedAt: row.updated_at,
      };
    } catch {
      return null;
    }
  }

  remove(sessionId: string): void {
    this.#ensureTable();
    this.#write(() => {
      this.#db.prepare(`DELETE FROM ${SNAPSHOT_TABLE} WHERE session_id = ?`).run(sessionId);
    });
  }
}

export interface WarmReplHandle {
  id: string;
  isBusy(): boolean;
  evict(): Promise<void> | void;
}

/** LRU cap for warm QuickJS REPL interpreters: never evicts a busy interpreter; snapshots & disposes LRU idle ones. */
export class WarmReplLru {
  readonly #limit: number;
  readonly #entries = new Map<string, WarmReplHandle>();

  constructor(limit = DEFAULT_WARM_INTERPRETER_LIMIT) {
    this.#limit = Math.max(1, limit);
  }

  get size(): number {
    return this.#entries.size;
  }

  /** Registers or touches a warm interpreter and evicts oldest idle interpreters above the LRU cap. */
  async touch(handle: WarmReplHandle): Promise<string[]> {
    this.#entries.delete(handle.id);
    this.#entries.set(handle.id, handle);
    const evicted: string[] = [];
    if (this.#entries.size <= this.#limit) return evicted;
    for (const [id, candidate] of [...this.#entries.entries()]) {
      if (this.#entries.size <= this.#limit) break;
      if (id === handle.id || candidate.isBusy()) continue;
      this.#entries.delete(id);
      evicted.push(id);
      await Promise.resolve(candidate.evict()).catch(() => undefined);
    }
    return evicted;
  }

  remove(id: string): void {
    this.#entries.delete(id);
  }

  has(id: string): boolean {
    return this.#entries.has(id);
  }
}

export const sharedWarmReplLru = new WarmReplLru();
