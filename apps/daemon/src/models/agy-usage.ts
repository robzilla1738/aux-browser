// Live `agy usage --json` quota reader for the Usage & Quota Command Center.
// Parses the real `agy usage --json` schema (`command.data.groups[].buckets[]`) and gracefully
// returns null when `agy` is not installed.
import {existsSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {directLauncher, type Launcher} from '../direct-launcher.ts';
import {captureWith} from '../launch.ts';

export interface AgyQuotaBucket {
  id: string;
  name: string;
  description?: string;
  window: string;
  usedPercent: number;
  remainingPercent: number;
  resetsAt: string | null;
}

export interface AgyQuotaGroup {
  name: string;
  description?: string;
  buckets: AgyQuotaBucket[];
}

export interface AgyUsageSummary {
  available: true;
  observedAt: string;
  description?: string;
  groups: AgyQuotaGroup[];
}

const CACHE_TTL_MS = 60_000;
const EXEC_TIMEOUT_MS = 8_000;
const clampPct = (value: number) => Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;

export function findAgyBinary(overridePath?: string): string | undefined {
  if (overridePath && existsSync(overridePath)) return overridePath;
  const envBin = process.env.AUX_AGY_BIN;
  if (envBin && existsSync(envBin)) return envBin;
  const candidates = [
    path.join(os.homedir(), '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const full = path.join(dir, 'agy');
    if (existsSync(full)) return full;
  }
  return undefined;
}

function parseResetTime(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw);
  // agy emits "1970-01-01T00:00:00Z" for untouched 100% buckets; treat epoch <= 0 as no reset scheduled.
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

export function parseAgyUsageJson(rawStdout: string, nowIso = new Date().toISOString()): AgyUsageSummary | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawStdout) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const command = parsed.command as {data?: {description?: string; groups?: unknown[]}} | undefined;
  const data = command?.data;
  const rawGroups = Array.isArray(data?.groups) ? data.groups : [];
  const groups: AgyQuotaGroup[] = [];

  for (const rawGroup of rawGroups) {
    if (!rawGroup || typeof rawGroup !== 'object') continue;
    const g = rawGroup as {name?: unknown; description?: unknown; buckets?: unknown[]};
    const rawBuckets = Array.isArray(g.buckets) ? g.buckets : [];
    const buckets: AgyQuotaBucket[] = [];
    for (const rawBucket of rawBuckets) {
      if (!rawBucket || typeof rawBucket !== 'object') continue;
      const b = rawBucket as {id?: unknown; name?: unknown; description?: unknown; window?: unknown; remaining_fraction?: unknown; reset_time?: unknown};
      const remainingFraction = typeof b.remaining_fraction === 'number' && Number.isFinite(b.remaining_fraction)
        ? Math.min(1, Math.max(0, b.remaining_fraction))
        : undefined;
      if (remainingFraction === undefined) continue;
      const remainingPercent = clampPct(remainingFraction * 100);
      const usedPercent = clampPct((1 - remainingFraction) * 100);
      buckets.push({
        id: typeof b.id === 'string' && b.id ? b.id : String(b.name ?? buckets.length),
        name: typeof b.name === 'string' && b.name ? b.name : String(b.id ?? 'Quota'),
        ...(typeof b.description === 'string' && b.description ? {description: b.description} : {}),
        window: typeof b.window === 'string' && b.window ? b.window : 'window',
        usedPercent,
        remainingPercent,
        resetsAt: parseResetTime(b.reset_time),
      });
    }
    if (buckets.length) {
      groups.push({
        name: typeof g.name === 'string' && g.name ? g.name : 'Quota',
        ...(typeof g.description === 'string' && g.description ? {description: g.description} : {}),
        buckets,
      });
    }
  }

  if (groups.length === 0) return null;
  return {
    available: true,
    observedAt: nowIso,
    ...(typeof data?.description === 'string' && data.description ? {description: data.description} : {}),
    groups,
  };
}

let cached: {at: number; value: AgyUsageSummary | null} | undefined;

export function clearAgyUsageCache() {
  cached = undefined;
}

export async function readAgyUsage(options: {
  binaryPath?: string;
  forceRefresh?: boolean;
  launcher?: Launcher;
  exec?: (bin: string, args: string[]) => Promise<string>;
  now?: () => number;
} = {}): Promise<AgyUsageSummary | null> {
  const now = (options.now ?? (() => Date.now()))();
  if (!options.forceRefresh && !options.exec && cached && now - cached.at < CACHE_TTL_MS) {
    return cached.value;
  }
  const run = options.exec ?? (async (bin: string, args: string[]) => {
    const res = await captureWith(options.launcher ?? directLauncher)(bin, args, {timeoutMs: EXEC_TIMEOUT_MS});
    if (res.error) throw res.error;
    if (res.exitCode !== 0 && !res.stdout.trim()) throw new Error(res.stderr.trim() || `agy exited ${res.exitCode}`);
    return res.stdout;
  });

  const bin = options.exec ? (options.binaryPath ?? 'agy') : findAgyBinary(options.binaryPath);
  if (!bin) {
    if (!options.exec) cached = {at: now, value: null};
    return null;
  }
  try {
    const stdout = await run(bin, ['usage', '--json']);
    const parsed = parseAgyUsageJson(stdout, new Date(now).toISOString());
    if (!options.exec) cached = {at: now, value: parsed};
    return parsed;
  } catch {
    if (!options.exec) cached = {at: now, value: null};
    return null;
  }
}
