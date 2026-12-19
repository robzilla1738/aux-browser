// MCP resilience primitives (inspired by MIT anomalyco/opencode packages/core/src/mcp/resilience.ts
// and mcp/pool.ts):
// 1. Canonical config hashing for deterministic cache & connection-pool keys.
// 2. SQLite-backed MCP tool-schema + instructions cache with 30-day TTL.
// 3. Exponential cold-start backoff (2s -> 2048s) so dead servers never stall every turn.
// 4. Ref-counted cross-workspace connection pool sharing live clients with identical configs.
import {createHash} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import type {Tool as McpTool} from '@modelcontextprotocol/sdk/types.js';

export const MCP_SCHEMA_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const MCP_BACKOFF_INITIAL_MS = 2_000;
export const MCP_BACKOFF_MAX_MS = 2_048_000; // 2s * 2^10 = 2048s

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) out[key] = canonicalValue(item);
    }
    return out;
  }
  return value;
}

/** Deterministic SHA-256 fingerprint of an MCP server's configuration (never resolves secrets). */
export function mcpConfigHash(serverName: string, server: Record<string, unknown>, accountId = 0): string {
  // OAuth credentials live outside the server config. Its tools, retry state and connection all depend on the account.
  const oauth = server.transport === 'streamable-http' && (server.auth as {type?: string} | undefined)?.type === 'auto';
  const scope = oauth ? `acct:${accountId}` : undefined;
  const {enabled: _enabled, ...rest} = server;
  const payload = canonicalValue({serverName, ...scope !== undefined ? {scope} : {}, config: rest});
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export interface CachedMcpSchema {
  configHash: string;
  serverName: string;
  tools: McpTool[];
  instructions?: string | undefined;
  cachedAt: number;
  expiresAt: number;
}

export interface McpSchemaCache {
  get(configHash: string): CachedMcpSchema | undefined;
  set(entry: {configHash: string; serverName: string; tools: readonly McpTool[]; instructions?: string | undefined}): void;
  delete(configHash: string): void;
  pruneExpired(): number;
  close(): void;
}

/** Persisted SQLite cache of MCP tool schemas & server instructions keyed by canonical config hash (30-day TTL). */
export function createMcpSchemaCache(dbOrPath: DatabaseSync | string, {ttlMs = MCP_SCHEMA_CACHE_TTL_MS, now = Date.now}: {ttlMs?: number; now?: () => number} = {}): McpSchemaCache {
  let db: DatabaseSync;
  const ownsDb = typeof dbOrPath === 'string';
  if (ownsDb) {
    if (dbOrPath !== ':memory:') mkdirSync(path.dirname(dbOrPath), {recursive: true});
    db = new DatabaseSync(dbOrPath);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  } else {
    db = dbOrPath;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_tool_schema_cache (
      config_hash TEXT PRIMARY KEY,
      server_name TEXT NOT NULL,
      tools_json TEXT NOT NULL,
      instructions TEXT,
      cached_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_schema_cache_expires ON mcp_tool_schema_cache(expires_at);
  `);

  const selectStmt = db.prepare('SELECT config_hash, server_name, tools_json, instructions, cached_at, expires_at FROM mcp_tool_schema_cache WHERE config_hash = ?');
  const upsertStmt = db.prepare(`
    INSERT INTO mcp_tool_schema_cache (config_hash, server_name, tools_json, instructions, cached_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(config_hash) DO UPDATE SET
      server_name = excluded.server_name,
      tools_json = excluded.tools_json,
      instructions = excluded.instructions,
      cached_at = excluded.cached_at,
      expires_at = excluded.expires_at
  `);
  const deleteStmt = db.prepare('DELETE FROM mcp_tool_schema_cache WHERE config_hash = ?');
  const pruneStmt = db.prepare('DELETE FROM mcp_tool_schema_cache WHERE expires_at <= ?');
  let closed = false;

  return {
    get(configHash) {
      if (closed) return undefined;
      const row = selectStmt.get(configHash) as {
        config_hash: string;
        server_name: string;
        tools_json: string;
        instructions: string | null;
        cached_at: number;
        expires_at: number;
      } | undefined;
      if (!row) return undefined;
      if (row.expires_at <= now()) {
        deleteStmt.run(configHash);
        return undefined;
      }
      try {
        const tools = JSON.parse(row.tools_json) as McpTool[];
        if (!Array.isArray(tools)) return undefined;
        return {
          configHash: row.config_hash,
          serverName: row.server_name,
          tools,
          ...(typeof row.instructions === 'string' && row.instructions ? {instructions: row.instructions} : {}),
          cachedAt: row.cached_at,
          expiresAt: row.expires_at,
        };
      } catch {
        deleteStmt.run(configHash);
        return undefined;
      }
    },
    set({configHash, serverName, tools, instructions}) {
      if (closed) return;
      const ts = now();
      // Preserve previously cached instructions if caller only refreshed the tool list without passing instructions.
      const effectiveInstructions = instructions !== undefined
        ? instructions
        : (selectStmt.get(configHash) as {instructions?: string | null} | undefined)?.instructions ?? null;
      upsertStmt.run(configHash, serverName, JSON.stringify(tools), effectiveInstructions, ts, ts + ttlMs);
    },
    delete(configHash) {
      if (closed) return;
      deleteStmt.run(configHash);
    },
    pruneExpired() {
      if (closed) return 0;
      const result = pruneStmt.run(now());
      return Number(result.changes ?? 0);
    },
    close() {
      if (closed) return;
      closed = true;
      if (ownsDb) db.close();
    },
  };
}

export interface BackoffState {
  attempts: number;
  nextAttemptAt: number;
  lastError: string;
}

export interface McpColdStartBackoff {
  check(key: string): {allowed: true} | {allowed: false; retryAfterMs: number; attempts: number; lastError: string};
  recordFailure(key: string, error: unknown): BackoffState;
  recordSuccess(key: string): void;
  reset(key: string): void;
  clear(): void;
  state(key: string): BackoffState | undefined;
}

/** Exponential cold-start backoff (2s -> 4s -> ... -> 2048s) per server config key. */
export function createMcpBackoff({initialMs = MCP_BACKOFF_INITIAL_MS, maxMs = MCP_BACKOFF_MAX_MS, now = Date.now}: {initialMs?: number; maxMs?: number; now?: () => number} = {}): McpColdStartBackoff {
  const entries = new Map<string, BackoffState>();
  return {
    check(key) {
      const state = entries.get(key);
      if (!state) return {allowed: true};
      const remaining = state.nextAttemptAt - now();
      if (remaining <= 0) return {allowed: true};
      return {allowed: false, retryAfterMs: remaining, attempts: state.attempts, lastError: state.lastError};
    },
    recordFailure(key, error) {
      const prev = entries.get(key);
      const attempts = (prev?.attempts ?? 0) + 1;
      const delayMs = Math.min(maxMs, initialMs * 2 ** (attempts - 1));
      const state: BackoffState = {
        attempts,
        nextAttemptAt: now() + delayMs,
        lastError: error instanceof Error ? error.message : String(error),
      };
      entries.set(key, state);
      return state;
    },
    recordSuccess(key) {
      entries.delete(key);
    },
    reset(key) {
      entries.delete(key);
    },
    clear() {
      entries.clear();
    },
    state(key) {
      return entries.get(key);
    },
  };
}

export interface PooledClient {
  close(): Promise<void>;
  onclose?: (() => void) | undefined;
}

interface PoolEntry<C extends PooledClient> {
  promise: Promise<C>;
  refs: number;
  closeListeners: Set<() => void>;
}

export interface McpPoolLease<C extends PooledClient = PooledClient> {
  promise: Promise<C>;
  release: () => Promise<void>;
  evict: () => Promise<void>;
}

export interface McpConnectionPool<C extends PooledClient = PooledClient> {
  acquire(key: string, connect: () => Promise<C>, onClose?: () => void): McpPoolLease<C>;
  refCount(key: string): number;
  evict(key: string, expected?: Promise<C>): Promise<void>;
  shutdown(): Promise<void>;
  size(): number;
}

/** Ref-counted cross-workspace MCP connection pool sharing identical live server connections. */
export function createMcpConnectionPool<C extends PooledClient = PooledClient>(): McpConnectionPool<C> {
  const entries = new Map<string, PoolEntry<C>>();

  const closeEntry = async (key: string, entry: PoolEntry<C>) => {
    if (entries.get(key) === entry) entries.delete(key);
    const listeners = [...entry.closeListeners];
    entry.closeListeners.clear();
    await entry.promise.then(client => client.close()).catch(() => undefined);
    for (const listener of listeners) {
      try { listener(); } catch {}
    }
  };

  return {
    acquire(key, connect, onClose) {
      let entry = entries.get(key);
      if (!entry) {
        const closeListeners = new Set<() => void>();
        const created: PoolEntry<C> = {
          refs: 0,
          closeListeners,
          promise: Promise.resolve().then(connect).then(client => {
            const prevOnClose = client.onclose;
            client.onclose = () => {
              if (entries.get(key) === created) entries.delete(key);
              const listeners = [...created.closeListeners];
              created.closeListeners.clear();
              for (const listener of listeners) {
                try { listener(); } catch {}
              }
              prevOnClose?.();
            };
            return client;
          }, error => {
            if (entries.get(key) === created) entries.delete(key);
            created.closeListeners.clear();
            throw error;
          }),
        };
        entries.set(key, created);
        entry = created;
      }
      entry.refs++;
      if (onClose) entry.closeListeners.add(onClose);
      let released = false;
      const held = entry;
      return {
        promise: held.promise,
        release: async () => {
          if (released) return;
          released = true;
          if (onClose) held.closeListeners.delete(onClose);
          held.refs = Math.max(0, held.refs - 1);
          if (held.refs === 0 && entries.get(key) === held) {
            await closeEntry(key, held);
          }
        },
        evict: async () => {
          if (onClose) held.closeListeners.delete(onClose);
          if (!released) {
            released = true;
            held.refs = Math.max(0, held.refs - 1);
          }
          if (entries.get(key) === held) {
            await closeEntry(key, held);
          }
        },
      };
    },
    refCount(key) {
      return entries.get(key)?.refs ?? 0;
    },
    async evict(key, expected) {
      const entry = entries.get(key);
      if (!entry || (expected && entry.promise !== expected)) return;
      await closeEntry(key, entry);
    },
    async shutdown() {
      const all = [...entries.entries()];
      entries.clear();
      await Promise.all(all.map(([, entry]) => {
        entry.closeListeners.clear();
        return entry.promise.then(client => client.close()).catch(() => undefined);
      }));
    },
    size() {
      return entries.size;
    },
  };
}
