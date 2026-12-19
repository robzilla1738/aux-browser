// 92-day local SQLite + JSONL archived CLI usage retention (outliving Claude Code's 30-day transcript purge).
// Incrementally scans Claude Code (~/.claude/projects/**/*.jsonl) and Codex (~/.codex/sessions/**/*.jsonl) logs
// using file watermarks, deduplicates by SHA-256 event ID, mirrors new events to usage-archive.jsonl, and prunes
// only records strictly older than 92 days.
import {createHash} from 'node:crypto';
import {appendFileSync, existsSync, mkdirSync, openSync, readdirSync, readSync, closeSync, statSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import type {UsageAttribution} from './model-usage.ts';

export const ARCHIVE_RETENTION_DAYS = 92;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_SCAN_DEPTH = 6;
const MAX_FILE_CHUNK_BYTES = 8 * 1024 * 1024;

export type ArchiveSource = 'claude-cli' | 'codex-cli' | 'aux-turn';

export interface ArchivedUsageEvent {
  eventId: string;
  source: ArchiveSource;
  provider: string;
  modelId: string;
  timestampMs: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  reportedUsd: number | null;
  projectPath?: string | null;
}

export interface UsageArchiveSyncSummary {
  retentionDays: number;
  scannedFiles: number;
  insertedEvents: number;
  prunedEvents: number;
  totalArchivedEvents: number;
  sourcesBreakdown: {auxTurns: number; claudeCli: number; codexCli: number};
}

export interface UsageArchiveOptions {
  accountRoot: string;
  claudeRoots?: string[];
  codexRoots?: string[];
  now?: () => number;
}

function isUnderTmp(target: string): boolean {
  const tmp = path.resolve(os.tmpdir());
  const rel = path.relative(tmp, path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function usageArchiveDbPath(accountRoot: string): string {
  return path.join(accountRoot, 'usage-archive.db');
}

export function hasUsageArchive(accountRoot: string): boolean {
  return existsSync(usageArchiveDbPath(accountRoot));
}

function defaultClaudeRoots(accountRoot: string): string[] {
  if (isUnderTmp(accountRoot)) return [];
  const home = os.homedir();
  const roots = [path.join(home, '.claude', 'projects')];
  const envDir = process.env.CLAUDE_CONFIG_DIR;
  if (envDir) roots.push(path.join(envDir, 'projects'));
  return [...new Set(roots)];
}

function defaultCodexRoots(accountRoot: string): string[] {
  if (isUnderTmp(accountRoot)) return [];
  const home = os.homedir();
  const codexHome = process.env.CODEX_HOME || path.join(home, '.codex');
  return [...new Set([path.join(codexHome, 'sessions')])];
}

function openArchiveDb(dbPath: string): DatabaseSync {
  mkdirSync(path.dirname(dbPath), {recursive: true});
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS usage_events (
      event_id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      provider TEXT NOT NULL,
      model_id TEXT NOT NULL,
      timestamp_ms INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      reported_usd REAL,
      project_path TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_usage_events_ts ON usage_events(timestamp_ms);
    CREATE INDEX IF NOT EXISTS idx_usage_events_source_ts ON usage_events(source, timestamp_ms);
    CREATE TABLE IF NOT EXISTS file_watermarks (
      file_path TEXT PRIMARY KEY,
      mtime_ms INTEGER NOT NULL,
      size_bytes INTEGER NOT NULL,
      byte_offset INTEGER NOT NULL
    );
  `);
  return db;
}

function walkJsonlFiles(root: string, depth = 0, out: string[] = []): string[] {
  if (depth > MAX_SCAN_DEPTH || !existsSync(root)) return out;
  let entries;
  try {
    entries = readdirSync(root, {withFileTypes: true});
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      walkJsonlFiles(full, depth + 1, out);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push(full);
    }
  }
  return out;
}

const intVal = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0);
const numOrNull = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);

function parseTimestamp(value: unknown, fallbackMs: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? Math.trunc(value) : Math.trunc(value * 1000);
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMs;
}

function makeEventId(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}

/** Parses one JSONL line from Claude Code (`~/.claude/projects/<slug>/<session>.jsonl`). */
export function parseClaudeJsonlLine(line: string, filePath: string, lineOffset: number, fallbackMs: number): ArchivedUsageEvent | undefined {
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (!obj || typeof obj !== 'object') return undefined;
  const msg = (obj.message && typeof obj.message === 'object' ? obj.message : obj) as Record<string, unknown>;
  const usage = (msg.usage && typeof msg.usage === 'object' ? msg.usage : obj.usage && typeof obj.usage === 'object' ? obj.usage : undefined) as Record<string, unknown> | undefined;
  if (!usage) return undefined;
  const input = intVal(usage.input_tokens ?? usage.input);
  const output = intVal(usage.output_tokens ?? usage.output);
  const cacheRead = intVal(usage.cache_read_input_tokens ?? usage.cacheRead);
  const cacheWrite = intVal(usage.cache_creation_input_tokens ?? usage.cacheWrite);
  const totalTokens = intVal(usage.total_tokens ?? usage.totalTokens) || (input + output + cacheRead + cacheWrite);
  if (totalTokens <= 0) return undefined;
  const modelId = typeof msg.model === 'string' && msg.model ? msg.model : typeof obj.model === 'string' && obj.model ? obj.model : 'claude';
  const timestampMs = parseTimestamp(obj.timestamp ?? msg.timestamp, fallbackMs);
  const uniqueKey = typeof obj.uuid === 'string' && obj.uuid
    ? ['claude-cli', obj.uuid]
    : typeof obj.requestId === 'string' && obj.requestId
      ? ['claude-cli', obj.requestId, modelId, totalTokens]
      : ['claude-cli', filePath, lineOffset, timestampMs, modelId, totalTokens];
  return {
    eventId: makeEventId(uniqueKey),
    source: 'claude-cli',
    provider: 'claude-code',
    modelId,
    timestampMs,
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    reportedUsd: numOrNull(obj.costUSD ?? obj.total_cost_usd),
    projectPath: typeof obj.cwd === 'string' ? obj.cwd : null,
  };
}

/** Parses one JSONL line from Codex (`~/.codex/sessions/.../*.jsonl`). */
export function parseCodexJsonlLine(line: string, filePath: string, lineOffset: number, fallbackMs: number): ArchivedUsageEvent | undefined {
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (!obj || typeof obj !== 'object') return undefined;
  const payload = (obj.payload && typeof obj.payload === 'object' ? obj.payload : obj) as Record<string, unknown>;
  const info = (payload.info && typeof payload.info === 'object' ? payload.info : undefined) as Record<string, unknown> | undefined;
  const lastUsage = (info?.last_token_usage ?? payload.usage ?? obj.usage) as Record<string, unknown> | undefined;
  if (!lastUsage || typeof lastUsage !== 'object') return undefined;
  const input = intVal(lastUsage.input_tokens ?? lastUsage.input);
  const output = intVal(lastUsage.output_tokens ?? lastUsage.output);
  const cacheRead = intVal(lastUsage.cached_input_tokens ?? lastUsage.cache_read_input_tokens ?? lastUsage.cacheRead);
  const cacheWrite = intVal(lastUsage.cache_write_input_tokens ?? lastUsage.cacheWrite);
  const totalTokens = intVal(lastUsage.total_tokens ?? lastUsage.totalTokens) || (input + output + cacheRead + cacheWrite);
  if (totalTokens <= 0) return undefined;
  const modelId = typeof payload.model === 'string' && payload.model
    ? payload.model
    : typeof info?.model === 'string' && info.model
      ? info.model
      : typeof obj.model === 'string' && obj.model
        ? obj.model
        : 'codex';
  const timestampMs = parseTimestamp(obj.timestamp ?? payload.timestamp, fallbackMs);
  const uniqueKey = typeof obj.id === 'string' && obj.id
    ? ['codex-cli', obj.id, totalTokens]
    : ['codex-cli', filePath, lineOffset, timestampMs, modelId, totalTokens];
  return {
    eventId: makeEventId(uniqueKey),
    source: 'codex-cli',
    provider: 'openai-codex',
    modelId,
    timestampMs,
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    reportedUsd: null,
    projectPath: typeof payload.cwd === 'string' ? payload.cwd : null,
  };
}

function readNewLines(filePath: string, startOffset: number, fileSize: number): {lines: {text: string; offset: number}[]; nextOffset: number} {
  if (fileSize <= startOffset) return {lines: [], nextOffset: startOffset};
  const fd = openSync(filePath, 'r');
  try {
    const toRead = Math.min(fileSize - startOffset, MAX_FILE_CHUNK_BYTES);
    const buffer = Buffer.allocUnsafe(toRead);
    const bytesRead = readSync(fd, buffer, 0, toRead, startOffset);
    const slice = buffer.subarray(0, bytesRead);
    const lastNewline = slice.lastIndexOf(0x0a);
    const completeBytes = lastNewline >= 0 ? lastNewline + 1 : bytesRead;
    const text = slice.subarray(0, completeBytes).toString('utf8');
    const rawLines = text.split('\n');
    const lines: {text: string; offset: number}[] = [];
    let cursor = startOffset;
    for (const raw of rawLines) {
      const trimmed = raw.trim();
      if (trimmed) lines.push({text: trimmed, offset: cursor});
      cursor += Buffer.byteLength(raw, 'utf8') + 1;
    }
    return {lines, nextOffset: startOffset + completeBytes};
  } finally {
    closeSync(fd);
  }
}

export interface UsageArchive {
  sync(): UsageArchiveSyncSummary;
  recordEvents(events: readonly ArchivedUsageEvent[]): number;
  aggregate(days: number, now?: number, sources?: readonly ArchiveSource[]): {
    groups: UsageAttribution[];
    archivedEventsCount: number;
    sourcesBreakdown: {auxTurns: number; claudeCli: number; codexCli: number};
  };
  stats(now?: number): {retentionDays: number; archivedEventsCount: number; sourcesBreakdown: {auxTurns: number; claudeCli: number; codexCli: number}};
  close(): void;
}

export function createUsageArchive(options: UsageArchiveOptions): UsageArchive {
  const dbPath = usageArchiveDbPath(options.accountRoot);
  const jsonlPath = path.join(options.accountRoot, 'usage-archive.jsonl');
  const nowFn = options.now ?? (() => Date.now());
  const claudeRoots = options.claudeRoots ?? defaultClaudeRoots(options.accountRoot);
  const codexRoots = options.codexRoots ?? defaultCodexRoots(options.accountRoot);
  let db: DatabaseSync | undefined;

  const ensureDb = () => {
    if (!db) db = openArchiveDb(dbPath);
    return db;
  };

  const insertMany = (database: DatabaseSync, events: readonly ArchivedUsageEvent[]): number => {
    if (!events.length) return 0;
    const stmt = database.prepare(`
      INSERT OR IGNORE INTO usage_events (
        event_id, source, provider, model_id, timestamp_ms,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens,
        reported_usd, project_path
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const mirrored: string[] = [];
    let inserted = 0;
    database.exec('BEGIN IMMEDIATE');
    try {
      for (const ev of events) {
        const res = stmt.run(
          ev.eventId, ev.source, ev.provider, ev.modelId, ev.timestampMs,
          ev.input, ev.output, ev.cacheRead, ev.cacheWrite, ev.totalTokens,
          ev.reportedUsd, ev.projectPath ?? null,
        );
        if (Number(res.changes) > 0) {
          inserted += 1;
          mirrored.push(JSON.stringify(ev));
        }
      }
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    if (mirrored.length) {
      try {
        mkdirSync(path.dirname(jsonlPath), {recursive: true});
        appendFileSync(jsonlPath, mirrored.join('\n') + '\n', {encoding: 'utf8', mode: 0o600});
      } catch {
        // SQLite copy is authoritative; JSONL mirror is best-effort durability.
      }
    }
    return inserted;
  };

  const readStats = (database: DatabaseSync, cutoffMs: number) => {
    const rows = database.prepare(`
      SELECT source, COUNT(*) AS cnt FROM usage_events WHERE timestamp_ms >= ? GROUP BY source
    `).all(cutoffMs) as {source: string; cnt: number}[];
    const sourcesBreakdown = {auxTurns: 0, claudeCli: 0, codexCli: 0};
    let total = 0;
    for (const row of rows) {
      const cnt = Number(row.cnt) || 0;
      total += cnt;
      if (row.source === 'aux-turn') sourcesBreakdown.auxTurns += cnt;
      else if (row.source === 'claude-cli') sourcesBreakdown.claudeCli += cnt;
      else if (row.source === 'codex-cli') sourcesBreakdown.codexCli += cnt;
    }
    return {archivedEventsCount: total, sourcesBreakdown};
  };

  return {
    recordEvents(events) {
      return insertMany(ensureDb(), events);
    },
    sync() {
      const database = ensureDb();
      const now = nowFn();
      const cutoffMs = now - ARCHIVE_RETENTION_DAYS * DAY_MS;
      const getWatermark = database.prepare('SELECT mtime_ms, size_bytes, byte_offset FROM file_watermarks WHERE file_path = ?');
      const putWatermark = database.prepare(`
        INSERT INTO file_watermarks (file_path, mtime_ms, size_bytes, byte_offset)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(file_path) DO UPDATE SET
          mtime_ms = excluded.mtime_ms,
          size_bytes = excluded.size_bytes,
          byte_offset = excluded.byte_offset
      `);

      let scannedFiles = 0;
      let insertedEvents = 0;
      const deadline = Date.now() + 5_000;

      const scanRoots = (roots: readonly string[], parser: typeof parseClaudeJsonlLine) => {
        for (const root of roots) {
          for (const filePath of walkJsonlFiles(root)) {
            if (Date.now() > deadline) return;
            let st;
            try {
              st = statSync(filePath);
            } catch {
              continue;
            }
            const mtimeMs = Math.trunc(st.mtimeMs);
            if (mtimeMs < cutoffMs) continue;
            const sizeBytes = st.size;
            const wm = getWatermark.get(filePath) as {mtime_ms: number; size_bytes: number; byte_offset: number} | undefined;
            if (wm && wm.mtime_ms === mtimeMs && wm.size_bytes === sizeBytes && wm.byte_offset >= sizeBytes) continue;
            const startOffset = wm && sizeBytes >= wm.byte_offset ? wm.byte_offset : 0;
            scannedFiles += 1;
            const {lines, nextOffset} = readNewLines(filePath, startOffset, sizeBytes);
            const parsed: ArchivedUsageEvent[] = [];
            for (const {text, offset} of lines) {
              const ev = parser(text, filePath, offset, mtimeMs);
              if (ev && ev.timestampMs >= cutoffMs) parsed.push(ev);
            }
            if (parsed.length) insertedEvents += insertMany(database, parsed);
            putWatermark.run(filePath, mtimeMs, sizeBytes, nextOffset);
          }
        }
      };

      scanRoots(claudeRoots, parseClaudeJsonlLine);
      scanRoots(codexRoots, parseCodexJsonlLine);

      // Prune ONLY rows strictly older than 92 days.
      const pruned = Number(database.prepare('DELETE FROM usage_events WHERE timestamp_ms < ?').run(cutoffMs).changes) || 0;
      const stats = readStats(database, cutoffMs);
      return {
        retentionDays: ARCHIVE_RETENTION_DAYS,
        scannedFiles,
        insertedEvents,
        prunedEvents: pruned,
        totalArchivedEvents: stats.archivedEventsCount,
        sourcesBreakdown: stats.sourcesBreakdown,
      };
    },
    aggregate(days, now = nowFn(), sources = ['claude-cli', 'codex-cli']) {
      const database = ensureDb();
      const fromMs = now - days * DAY_MS;
      const placeholders = sources.map(() => '?').join(', ');
      const rows = sources.length
        ? database.prepare(`
            SELECT provider, model_id,
              SUM(input_tokens) AS input_tokens,
              SUM(output_tokens) AS output_tokens,
              SUM(cache_read_tokens) AS cache_read_tokens,
              SUM(cache_write_tokens) AS cache_write_tokens,
              SUM(total_tokens) AS total_tokens,
              SUM(CASE WHEN reported_usd IS NOT NULL THEN reported_usd ELSE 0 END) AS sum_reported,
              SUM(CASE WHEN reported_usd IS NOT NULL THEN 1 ELSE 0 END) AS has_reported,
              SUM(CASE WHEN reported_usd IS NULL THEN 1 ELSE 0 END) AS unpriced_count
            FROM usage_events
            WHERE timestamp_ms >= ? AND timestamp_ms <= ? AND source IN (${placeholders})
            GROUP BY provider, model_id
          `).all(fromMs, now, ...sources) as Array<{
            provider: string;
            model_id: string;
            input_tokens: number;
            output_tokens: number;
            cache_read_tokens: number;
            cache_write_tokens: number;
            total_tokens: number;
            sum_reported: number;
            has_reported: number;
            unpriced_count: number;
          }>
        : [];
      const groups: UsageAttribution[] = rows.map(row => ({
        provider: row.provider,
        modelId: row.model_id,
        input: Number(row.input_tokens) || 0,
        output: Number(row.output_tokens) || 0,
        cacheRead: Number(row.cache_read_tokens) || 0,
        cacheWrite: Number(row.cache_write_tokens) || 0,
        totalTokens: Number(row.total_tokens) || 0,
        reportedUsd: Number(row.has_reported) > 0 ? Number(row.sum_reported) : null,
        estimatedUsd: null,
        equivalentUsd: null,
        unknownPrices: Number(row.unpriced_count) || 0,
      }));
      const stats = readStats(database, now - ARCHIVE_RETENTION_DAYS * DAY_MS);
      return {groups, ...stats};
    },
    stats(now = nowFn()) {
      const stats = readStats(ensureDb(), now - ARCHIVE_RETENTION_DAYS * DAY_MS);
      return {retentionDays: ARCHIVE_RETENTION_DAYS, ...stats};
    },
    close() {
      if (db) {
        try { db.close(); } catch {}
        db = undefined;
      }
    },
  };
}
