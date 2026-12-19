// HEARTBEAT.md ambient check-in engine: runs lightweight periodic checklists from
// `<workspace>/HEARTBEAT.md` (or Space-level `memory/HEARTBEAT.md`), honoring optional active-hours
// windows, staying silent on `HEARTBEAT_OK`, and surfacing actionable alerts via channels/notifications.
import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import type {RoutineChannelDeliveryConfig} from './routine-triggers.ts';

export interface HeartbeatActiveHours {
  start: string; // HH:MM (24-hour local time)
  end: string;   // HH:MM (24-hour local time)
}

export interface HeartbeatEntryConfig {
  enabled: boolean;
  intervalMs: number;
  activeHours: HeartbeatActiveHours | null;
  channelDelivery: RoutineChannelDeliveryConfig | null;
  lastRunAt: number | null;
  lastStatus: 'ok' | 'alert' | 'error' | null;
  lastSummary: string | null;
}

export interface HeartbeatState extends HeartbeatEntryConfig {
  filePath: string | null;
  exists: boolean;
  content: string;
}

export interface HeartbeatRunResult {
  ran: boolean;
  status: 'ok' | 'alert' | 'error' | 'skipped';
  summary: string;
  sessionId?: string | null;
  ranAt: number;
}

export interface HeartbeatTarget {
  projectId?: string | undefined;
  cwd?: string | undefined;
}

export interface HeartbeatPatch extends HeartbeatTarget {
  enabled?: boolean | undefined;
  intervalMs?: number | undefined;
  activeHours?: HeartbeatActiveHours | null | undefined;
  channelDelivery?: RoutineChannelDeliveryConfig | null | undefined;
  content?: string | undefined;
}

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30 * 60 * 1000;
export const MIN_HEARTBEAT_INTERVAL_MS = 60_000;
export const MAX_HEARTBEAT_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function parseMinutes(hhmm: string): number | null {
  const match = HHMM_RE.exec(hhmm.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/** Checks whether `now` falls inside `[start, end]` local wall-clock time (supports overnight windows like `22:00`–`06:00`). */
export function isWithinActiveHours(activeHours: HeartbeatActiveHours | null | undefined, now = new Date()): boolean {
  if (!activeHours) return true;
  const start = parseMinutes(activeHours.start);
  const end = parseMinutes(activeHours.end);
  if (start === null || end === null) return true;
  if (start === end) return true;
  const current = now.getHours() * 60 + now.getMinutes();
  return start < end ? (current >= start && current <= end) : (current >= start || current <= end);
}

export function normalizeActiveHours(raw: unknown): HeartbeatActiveHours | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as {start?: unknown; end?: unknown};
  if (typeof obj.start !== 'string' || typeof obj.end !== 'string') return null;
  if (parseMinutes(obj.start) === null || parseMinutes(obj.end) === null) return null;
  return {start: obj.start.trim(), end: obj.end.trim()};
}

/** Parses model output from a HEARTBEAT.md check: `HEARTBEAT_OK` stays silent; anything else is an actionable alert. */
export function parseHeartbeatVerdict(rawText: string): {status: 'ok' | 'alert'; summary: string} {
  const trimmed = rawText.trim();
  if (!trimmed) return {status: 'ok', summary: 'All checks passed.'};
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as {status?: unknown; summary?: unknown};
      if (parsed.status === 'ok' || parsed.status === 'alert') {
        const summary = typeof parsed.summary === 'string' && parsed.summary.trim()
          ? parsed.summary.trim()
          : parsed.status === 'ok' ? 'All checks passed.' : 'Heartbeat alert triggered.';
        return {status: parsed.status, summary};
      }
    } catch { /* treat as plain text */ }
  }
  const okMatch = /^HEARTBEAT_OK(?:[\s:.\-–—]+([\s\S]*))?$/i.exec(trimmed);
  if (okMatch) {
    return {status: 'ok', summary: okMatch[1]?.trim() || 'All checks passed.'};
  }
  return {status: 'alert', summary: trimmed};
}

export const HEARTBEAT_SYSTEM_PROMPT = [
  'You are Aux running a lightweight ambient HEARTBEAT.md checklist check-in for the user.',
  'Review the checklist and workspace snapshot carefully.',
  'If everything looks normal and nothing needs the user\'s attention right now, reply with exactly: HEARTBEAT_OK',
  'Only if something genuinely requires the user\'s attention, reply concisely with the specific alert(s) and recommended next step.',
].join('\n');

interface StoredHeartbeatFile {
  entries: Record<string, HeartbeatEntryConfig>;
}

const defaultEntry = (): HeartbeatEntryConfig => ({
  enabled: false,
  intervalMs: DEFAULT_HEARTBEAT_INTERVAL_MS,
  activeHours: null,
  channelDelivery: null,
  lastRunAt: null,
  lastStatus: null,
  lastSummary: null,
});

export interface HeartbeatEngineDeps {
  accountIds(): number[];
  accountRoot(accountId: number): string;
  accountTaskRoot(accountId: number): string;
  resolveProjectPath(accountId: number, projectId: string): string | undefined;
  evaluate(input: {accountId: number; filePath: string; cwd: string; content: string; config: HeartbeatEntryConfig}): Promise<{text: string; sessionId?: string | null}>;
  notifyAlert(accountId: number, alert: {filePath: string; summary: string; channelDelivery: RoutineChannelDeliveryConfig | null}): Promise<void>;
  writeFile?(filePath: string, content: string): Promise<void> | void;
  logger: {warn(message: string, fields?: object): void; info?(message: string, fields?: object): void};
  minIntervalMs?: number | undefined;
  now?: (() => Date) | undefined;
}

export function createHeartbeatEngine(deps: HeartbeatEngineDeps) {
  const minInterval = deps.minIntervalMs ?? MIN_HEARTBEAT_INTERVAL_MS;
  const clampInterval = (value: unknown, fallback = DEFAULT_HEARTBEAT_INTERVAL_MS) => {
    const num = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback;
    return Math.min(MAX_HEARTBEAT_INTERVAL_MS, Math.max(minInterval, num));
  };
  const timers = new Map<string, {intervalMs: number; timer: ReturnType<typeof setInterval>}>();
  const inFlight = new Set<string>();
  let stopped = false;

  const configPath = (accountId: number) => path.join(deps.accountRoot(accountId), 'heartbeat.json');
  function readStore(accountId: number): StoredHeartbeatFile {
    const file = configPath(accountId);
    if (!existsSync(file)) return {entries: {}};
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as {entries?: Record<string, Partial<HeartbeatEntryConfig>>};
      const entries: Record<string, HeartbeatEntryConfig> = {};
      for (const [key, value] of Object.entries(parsed.entries ?? {})) {
        if (!value || typeof value !== 'object') continue;
        entries[key] = {
          enabled: value.enabled === true,
          intervalMs: clampInterval(value.intervalMs),
          activeHours: normalizeActiveHours(value.activeHours),
          channelDelivery: value.channelDelivery ?? null,
          lastRunAt: typeof value.lastRunAt === 'number' ? value.lastRunAt : null,
          lastStatus: value.lastStatus === 'ok' || value.lastStatus === 'alert' || value.lastStatus === 'error' ? value.lastStatus : null,
          lastSummary: typeof value.lastSummary === 'string' ? value.lastSummary : null,
        };
      }
      return {entries};
    } catch {
      return {entries: {}};
    }
  }
  function writeStore(accountId: number, data: StoredHeartbeatFile) {
    const file = configPath(accountId);
    mkdirSync(path.dirname(file), {recursive: true});
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, file);
  }

  function resolveFilePath(accountId: number, target?: HeartbeatTarget): {filePath: string; cwd: string} {
    if (target?.cwd?.trim()) {
      const resolved = path.resolve(target.cwd.trim());
      return {filePath: path.join(resolved, 'HEARTBEAT.md'), cwd: resolved};
    }
    if (target?.projectId?.trim()) {
      const workspace = deps.resolveProjectPath(accountId, target.projectId.trim());
      if (workspace) {
        const resolved = path.resolve(workspace);
        return {filePath: path.join(resolved, 'HEARTBEAT.md'), cwd: resolved};
      }
    }
    const dir = path.join(deps.accountTaskRoot(accountId), 'memory');
    return {filePath: path.join(dir, 'HEARTBEAT.md'), cwd: dir};
  }

  function get(accountId: number, target?: HeartbeatTarget): HeartbeatState {
    const {filePath} = resolveFilePath(accountId, target);
    const store = readStore(accountId);
    const entry = store.entries[filePath] ?? defaultEntry();
    const exists = existsSync(filePath);
    const content = exists ? (() => { try { return readFileSync(filePath, 'utf8'); } catch { return ''; } })() : '';
    return {...entry, filePath, exists, content};
  }

  async function set(accountId: number, patch: HeartbeatPatch): Promise<HeartbeatState> {
    const {filePath} = resolveFilePath(accountId, patch);
    if (patch.content !== undefined) {
      if (deps.writeFile) await deps.writeFile(filePath, patch.content);
      else {
        mkdirSync(path.dirname(filePath), {recursive: true});
        writeFileSync(filePath, patch.content, 'utf8');
      }
    }
    const store = readStore(accountId);
    const prev = store.entries[filePath] ?? defaultEntry();
    const next: HeartbeatEntryConfig = {
      enabled: patch.enabled !== undefined ? patch.enabled : prev.enabled,
      intervalMs: patch.intervalMs !== undefined ? clampInterval(patch.intervalMs, prev.intervalMs) : prev.intervalMs,
      activeHours: patch.activeHours !== undefined ? normalizeActiveHours(patch.activeHours) : prev.activeHours,
      channelDelivery: patch.channelDelivery !== undefined ? patch.channelDelivery : prev.channelDelivery,
      lastRunAt: prev.lastRunAt,
      lastStatus: prev.lastStatus,
      lastSummary: prev.lastSummary,
    };
    store.entries[filePath] = next;
    writeStore(accountId, store);
    reconcileAccount(accountId);
    return get(accountId, patch);
  }

  async function runForPath(accountId: number, filePath: string, cwd: string, {respectActiveHours}: {respectActiveHours: boolean}): Promise<HeartbeatRunResult> {
    const nowDate = deps.now ? deps.now() : new Date();
    const ranAt = nowDate.getTime();
    const lockKey = `${accountId}:${filePath}`;
    if (inFlight.has(lockKey)) {
      return {ran: false, status: 'skipped', summary: 'Heartbeat check is already running.', sessionId: null, ranAt};
    }
    const store = readStore(accountId);
    const entry = store.entries[filePath] ?? defaultEntry();
    if (respectActiveHours && !isWithinActiveHours(entry.activeHours, nowDate)) {
      return {ran: false, status: 'skipped', summary: 'Outside configured active hours.', sessionId: null, ranAt};
    }
    const content = existsSync(filePath) ? (() => { try { return readFileSync(filePath, 'utf8'); } catch { return ''; } })() : '';
    if (!content.trim()) {
      return {ran: false, status: 'skipped', summary: 'HEARTBEAT.md is missing or empty.', sessionId: null, ranAt};
    }
    inFlight.add(lockKey);
    try {
      const reply = await deps.evaluate({accountId, filePath, cwd, content, config: entry});
      const verdict = parseHeartbeatVerdict(reply.text);
      const latest = readStore(accountId);
      const updated: HeartbeatEntryConfig = {
        ...(latest.entries[filePath] ?? entry),
        lastRunAt: ranAt,
        lastStatus: verdict.status,
        lastSummary: verdict.summary,
      };
      latest.entries[filePath] = updated;
      writeStore(accountId, latest);
      if (verdict.status === 'alert') {
        await deps.notifyAlert(accountId, {filePath, summary: verdict.summary, channelDelivery: updated.channelDelivery}).catch(error => {
          deps.logger.warn('[Heartbeat] alert delivery failed', {accountId, filePath, error});
        });
      }
      return {ran: true, status: verdict.status, summary: verdict.summary, sessionId: reply.sessionId ?? null, ranAt};
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const latest = readStore(accountId);
      latest.entries[filePath] = {
        ...(latest.entries[filePath] ?? entry),
        lastRunAt: ranAt,
        lastStatus: 'error',
        lastSummary: message,
      };
      writeStore(accountId, latest);
      deps.logger.warn('[Heartbeat] check failed', {accountId, filePath, error});
      return {ran: true, status: 'error', summary: message, sessionId: null, ranAt};
    } finally {
      inFlight.delete(lockKey);
    }
  }

  async function runNow(accountId: number, target?: HeartbeatTarget): Promise<HeartbeatRunResult> {
    const {filePath, cwd} = resolveFilePath(accountId, target);
    return runForPath(accountId, filePath, cwd, {respectActiveHours: false});
  }

  function reconcileAccount(accountId: number) {
    if (stopped) return;
    const store = readStore(accountId);
    const keep = new Set<string>();
    for (const [filePath, entry] of Object.entries(store.entries)) {
      if (!entry.enabled) continue;
      const key = `${accountId}:${filePath}`;
      keep.add(key);
      const existing = timers.get(key);
      if (existing && existing.intervalMs === entry.intervalMs) continue;
      if (existing) clearInterval(existing.timer);
      const cwd = path.dirname(filePath);
      const timer = setInterval(() => {
        if (stopped) return;
        void runForPath(accountId, filePath, cwd, {respectActiveHours: true});
      }, entry.intervalMs);
      timer.unref?.();
      timers.set(key, {intervalMs: entry.intervalMs, timer});
    }
    for (const [key, handle] of [...timers.entries()]) {
      if (!key.startsWith(`${accountId}:`) || keep.has(key)) continue;
      clearInterval(handle.timer);
      timers.delete(key);
    }
  }

  function start() {
    if (stopped) return;
    for (const accountId of deps.accountIds()) reconcileAccount(accountId);
  }

  function stop() {
    stopped = true;
    for (const handle of timers.values()) clearInterval(handle.timer);
    timers.clear();
  }

  return {get, set, runNow, reconcileAccount, start, stop, activeTimerCount: () => timers.size};
}
