// Safe custom HTTP quota source fetcher with dot/bracket JSON path extraction (zero eval).
import type {CustomQuotaSource} from './usage-config.ts';

export interface CustomQuotaWindow {
  id: string;
  label: string;
  usedPercent: number;
  resetsAt: string | null;
}

export interface CustomQuotaResult {
  id: string;
  name: string;
  ok: boolean;
  observedAt: string;
  latencyMs: number;
  windows: CustomQuotaWindow[];
  error?: string;
}

const TIMEOUT_MS = 10_000;
const clampPct = (value: number) => Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;

/** Reads a value via dot/bracket notation (e.g. `data.windows[0].used_pct`), without eval or prototype walks. */
export function readJsonPath(root: unknown, expr: string | undefined): unknown {
  if (!expr || !expr.trim()) return undefined;
  const tokens: (string | number)[] = [];
  const normalized = expr.trim().replace(/^\$\.?/, '');
  const re = /([^.[\]]+)|\[(\d+|"[^"]+"|'[^']+')\]/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(normalized)) !== null) {
    if (match[1] !== undefined) tokens.push(match[1]);
    else if (match[2] !== undefined) {
      const inner = match[2];
      if (/^\d+$/.test(inner)) tokens.push(Number(inner));
      else tokens.push(inner.slice(1, -1));
    }
  }
  let cur: unknown = root;
  for (const key of tokens) {
    if (cur === null || cur === undefined) return undefined;
    if (typeof key === 'number') {
      if (!Array.isArray(cur) || key < 0 || key >= cur.length) return undefined;
      cur = cur[key];
    } else {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
      if (typeof cur !== 'object' || Array.isArray(cur) || !Object.hasOwn(cur as object, key)) return undefined;
      cur = (cur as Record<string, unknown>)[key];
    }
  }
  return cur;
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const num = Number(value.trim().replace(/%$/, ''));
    if (Number.isFinite(num)) return num;
  }
  return undefined;
}

function toResetIso(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > 0) return new Date(ms).toISOString();
  }
  return null;
}

export function validateQuotaSourceUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Quota source URL must be a valid http(s) URL.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Quota source URL must use http:// or https://.');
  }
  return parsed;
}

export async function fetchCustomQuotaSource(
  source: CustomQuotaSource,
  options: {fetcher?: typeof fetch; now?: () => number} = {},
): Promise<CustomQuotaResult> {
  const fetcher = options.fetcher ?? fetch;
  const now = (options.now ?? (() => Date.now()))();
  const startedAt = Date.now();
  try {
    const parsed = validateQuotaSourceUrl(source.url);
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': 'aux',
      ...(source.headers ?? {}),
    };
    if (source.authToken) {
      const headerName = source.authHeaderName || 'Authorization';
      headers[headerName] = headerName.toLowerCase() === 'authorization' && !/^(Bearer|Basic|Token)\s/i.test(source.authToken)
        ? `Bearer ${source.authToken}`
        : source.authToken;
    }
    const response = await fetcher(parsed.href, {
      method: source.method === 'POST' ? 'POST' : 'GET',
      headers,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      const bodySnippet = (await response.text().catch(() => '')).slice(0, 200);
      return {
        id: source.id,
        name: source.name,
        ok: false,
        observedAt: new Date(now).toISOString(),
        latencyMs: Math.max(0, Date.now() - startedAt),
        windows: [],
        error: `HTTP ${response.status}${bodySnippet ? `: ${bodySnippet}` : ''}`,
      };
    }
    const json = await response.json();
    const rawUsed = toNumber(readJsonPath(json, source.usedPercentPath));
    const rawRemaining = toNumber(readJsonPath(json, source.remainingPercentPath));
    const scale = source.unit === 'fraction' ? 100 : 1;
    let usedPercent: number | undefined;
    if (rawUsed !== undefined) usedPercent = clampPct(rawUsed * scale);
    else if (rawRemaining !== undefined) usedPercent = clampPct(100 - rawRemaining * scale);

    if (usedPercent === undefined) {
      return {
        id: source.id,
        name: source.name,
        ok: false,
        observedAt: new Date(now).toISOString(),
        latencyMs: Math.max(0, Date.now() - startedAt),
        windows: [],
        error: 'Could not extract a numeric usage percentage from response JSON.',
      };
    }
    const labelRaw = readJsonPath(json, source.labelPath);
    const label = typeof labelRaw === 'string' && labelRaw.trim() ? labelRaw.trim() : source.name;
    const resetsAt = toResetIso(readJsonPath(json, source.resetsAtPath));
    return {
      id: source.id,
      name: source.name,
      ok: true,
      observedAt: new Date(now).toISOString(),
      latencyMs: Math.max(0, Date.now() - startedAt),
      windows: [{id: 'custom', label, usedPercent, resetsAt}],
    };
  } catch (error) {
    return {
      id: source.id,
      name: source.name,
      ok: false,
      observedAt: new Date(now).toISOString(),
      latencyMs: Math.max(0, Date.now() - startedAt),
      windows: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
