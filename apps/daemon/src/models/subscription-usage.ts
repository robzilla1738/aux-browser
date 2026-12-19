export type UsageWindow = {id: 'five_hour' | 'seven_day' | 'weekly' | 'monthly'; usedPercent: number; resetsAt: number | null};
export type BankedResetCredit = {
  available: number;
  unit: 'credits' | 'resets' | 'usd';
  label: string;
  expiresAt: number | null;
  redeemable: boolean;
  redeemUrl?: string;
  redeemEndpoint?: string;
};
export type SubscriptionUsage = {windows: UsageWindow[]; bankedCredits?: BankedResetCredit};
type Credential = {type: string; key?: string; access?: string; state?: string; expires?: number};

export const USAGE_PROVIDERS = {
  'claude-code': {label: 'Claude Code', url: 'https://api.anthropic.com/api/oauth/usage', redeemUrl: 'https://claude.ai/settings/usage', redeemEndpoint: 'https://api.anthropic.com/api/oauth/usage/redeem-credit', headers: {'anthropic-version': '2023-06-01', 'anthropic-beta': 'oauth-2025-04-20'}},
  'kimi-code': {label: 'Kimi Code', url: 'https://api.kimi.com/coding/v1/usages', redeemUrl: 'https://www.kimi.com/code', redeemEndpoint: undefined as string | undefined, headers: {}},
  'xai-grok-oauth': {label: 'Grok', url: 'https://cli-chat-proxy.grok.com/v1/billing?format=credits', redeemUrl: 'https://accounts.x.ai/', redeemEndpoint: 'https://cli-chat-proxy.grok.com/v1/billing/redeem-reset-credit', headers: {}},
} as const;
type UsageProvider = keyof typeof USAGE_PROVIDERS;
const NONE = new Set(['aux', 'openai-codex']);
const CLAUDE_SUBSCRIPTION = '__CLAUDE_CODE_SUBSCRIPTION__', REFRESH_MARGIN_MS = 5 * 60_000, TIMEOUT_MS = 10_000;
/** After a failed request, how long the manager leaves the provider alone. */
export const USAGE_BACKOFF_MS = 60_000;

/** The key a request would use, or undefined (no request). */
export function usageKey(providerId: string, credential: Credential | undefined, now = Date.now()): string | undefined {
  if (credential?.type === 'api_key') return credential.key || undefined;
  if (credential?.type !== 'oauth' || credential.state === 'auth-expired' || !credential.access) return undefined;
  if (providerId === 'claude-code' && credential.access === CLAUDE_SUBSCRIPTION) return undefined;
  return typeof credential.expires === 'number' && credential.expires - REFRESH_MARGIN_MS <= now ? undefined : credential.access;
}

const clamp = (value: number) => Math.min(100, Math.max(0, value));
const seconds = (value: unknown) => {
  const at = typeof value === 'string' || typeof value === 'number' ? Date.parse(String(value)) : NaN;
  return Number.isFinite(at) ? Math.floor(at / 1000) : null;
};
const number = (value: unknown) => {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
};
const record = (value: unknown): Record<string, unknown> | undefined => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined);

export function claudeWindows(body: unknown): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const id of ['five_hour', 'seven_day'] as const) {
    const window = record(record(body)?.[id]), used = window?.utilization;
    if (typeof used === 'number' && Number.isFinite(used)) windows.push({id, usedPercent: clamp(used), resetsAt: seconds(window!.resets_at)});
  }
  return windows;
}

const MINUTES: Record<string, number> = {TIME_UNIT_MINUTE: 1, TIME_UNIT_HOUR: 60, TIME_UNIT_DAY: 1440, TIME_UNIT_WEEK: 10_080};
const kindOf = (minutes: number) => (minutes <= 1440 ? 'five_hour' : minutes >= 8640 && minutes < 28_800 ? 'weekly' : minutes >= 28_800 ? 'monthly' : undefined);
const detailWindow = (id: UsageWindow['id'], detail: Record<string, unknown> | undefined): UsageWindow | undefined => {
  const used = number(detail?.used), limit = number(detail?.limit);
  return used !== undefined && limit !== undefined && limit > 0 ? {id, usedPercent: clamp(used / limit * 100), resetsAt: seconds(detail!.resetTime)} : undefined;
};
export function kimiWindows(body: unknown): UsageWindow[] {
  const found = new Map<UsageWindow['id'], UsageWindow>(), limits = record(body)?.limits;
  for (const entry of Array.isArray(limits) ? limits : []) {
    const window = record(record(entry)?.window), unit = MINUTES[String(window?.timeUnit)], duration = number(window?.duration);
    const kind = unit !== undefined && duration !== undefined ? kindOf(duration * unit) : undefined;
    if (!kind || found.has(kind)) continue;
    const made = detailWindow(kind, record(record(entry)?.detail));
    if (made) found.set(kind, made);
  }
  if (!found.has('weekly')) {
    const made = detailWindow('weekly', record(record(body)?.usage));
    if (made) found.set('weekly', made);
  }
  return (['five_hour', 'weekly', 'monthly'] as const).filter(id => found.has(id)).map(id => found.get(id)!);
}

export function grokWindows(body: unknown): UsageWindow[] {
  const config = record(record(body)?.config), used = config?.creditUsagePercent;
  if (typeof used !== 'number' || !Number.isFinite(used)) return [];
  return [{id: 'weekly', usedPercent: clamp(used), resetsAt: seconds(record(config!.currentPeriod)?.end ?? config!.billingPeriodEnd)}];
}
const MAPPERS: Record<UsageProvider, (body: unknown) => UsageWindow[]> = {'claude-code': claudeWindows, 'kimi-code': kimiWindows, 'xai-grok-oauth': grokWindows};

/** Parses optional banked/reset credit metadata exposed by a provider's usage payload. */
export function parseBankedCredits(providerId: UsageProvider, body: unknown): BankedResetCredit | undefined {
  const root = record(body);
  if (!root) return undefined;
  const provider = USAGE_PROVIDERS[providerId];
  const candidate = record(root.reset_credits)
    ?? record(root.resetCredits)
    ?? record(root.banked_credits)
    ?? record(root.bankedCredits)
    ?? record(record(root.extra_usage)?.banked_credits)
    ?? record(record(root.config)?.resetCredits);
  if (!candidate) return undefined;
  const available = number(candidate.available ?? candidate.remaining ?? candidate.count ?? candidate.balance);
  if (available === undefined || available <= 0) return undefined;
  const rawUnit = typeof candidate.unit === 'string' ? candidate.unit.toLowerCase() : '';
  const unit: BankedResetCredit['unit'] = rawUnit === 'usd' ? 'usd' : rawUnit === 'resets' || rawUnit === 'reset' ? 'resets' : 'credits';
  const label = typeof candidate.label === 'string' && candidate.label.trim()
    ? candidate.label.trim()
    : unit === 'resets' ? 'Banked reset credit' : unit === 'usd' ? 'Extra usage credit' : 'Banked quota credit';
  const redeemUrl = typeof candidate.redeem_url === 'string' ? candidate.redeem_url
    : typeof candidate.redeemUrl === 'string' ? candidate.redeemUrl
      : provider.redeemUrl;
  const redeemEndpoint = typeof candidate.redeem_endpoint === 'string' ? candidate.redeem_endpoint
    : typeof candidate.redeemEndpoint === 'string' ? candidate.redeemEndpoint
      : provider.redeemEndpoint;
  const redeemable = candidate.redeemable !== false && available > 0;
  return {
    available,
    unit,
    label,
    expiresAt: seconds(candidate.expires_at ?? candidate.expiresAt),
    redeemable,
    ...(redeemUrl ? {redeemUrl} : {}),
    ...(redeemEndpoint ? {redeemEndpoint} : {}),
  };
}

export async function subscriptionUsage(providerId: string, credential: Credential | undefined, fetcher: typeof fetch = fetch, now = Date.now()): Promise<SubscriptionUsage | null> {
  if (NONE.has(providerId)) return null;
  if (!Object.hasOwn(USAGE_PROVIDERS, providerId)) throw new Error(`Unsupported subscription usage provider: ${providerId}`);
  const key = usageKey(providerId, credential, now);
  if (!key) return null;
  const provider = USAGE_PROVIDERS[providerId as UsageProvider];
  const response = await fetcher(provider.url, {method: 'GET', signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {Accept: 'application/json', Authorization: `Bearer ${key}`, 'User-Agent': 'aux', ...provider.headers}});
  if (!response.ok) throw new Error(`${provider.label} usage request failed: ${response.status} ${(await response.text().catch(() => '')).slice(0, 500)}`);
  const body = await response.json();
  const bankedCredits = parseBankedCredits(providerId as UsageProvider, body);
  return {
    windows: MAPPERS[providerId as UsageProvider](body),
    ...(bankedCredits ? {bankedCredits} : {}),
  };
}

export interface RedeemCreditResult {
  redeemed: boolean;
  providerId: string;
  action?: 'redeemed' | 'open-url' | 'unavailable';
  url?: string;
  message: string;
  usage?: SubscriptionUsage | null;
}

/** One-click banked reset-credit redemption where supported by the provider, with safe browser fallback URL. */
export async function redeemSubscriptionCredit(
  providerId: string,
  credential: Credential | undefined,
  options: {fetcher?: typeof fetch; now?: number; endpointOverride?: string} = {},
): Promise<RedeemCreditResult> {
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? Date.now();
  if (!Object.hasOwn(USAGE_PROVIDERS, providerId)) {
    return {redeemed: false, providerId, action: 'unavailable', message: `Unsupported quota provider: ${providerId}`};
  }
  const provider = USAGE_PROVIDERS[providerId as UsageProvider];
  const key = usageKey(providerId, credential, now);
  const endpoint = options.endpointOverride ?? provider.redeemEndpoint;
  if (!key || !endpoint) {
    return {
      redeemed: false,
      providerId,
      action: 'open-url',
      url: provider.redeemUrl,
      message: `Complete credit redemption in ${provider.label} billing settings.`,
    };
  }
  try {
    const response = await fetcher(endpoint, {
      method: 'POST',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
        'User-Agent': 'aux',
        ...provider.headers,
      },
      body: JSON.stringify({action: 'redeem_reset_credit'}),
    });
    if (response.ok) {
      const updated = await subscriptionUsage(providerId, credential, fetcher, now).catch(() => null);
      return {
        redeemed: true,
        providerId,
        action: 'redeemed',
        message: `Redeemed banked reset credit for ${provider.label}.`,
        usage: updated,
      };
    }
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      return {
        redeemed: false,
        providerId,
        action: 'open-url',
        url: provider.redeemUrl,
        message: `${provider.label} requires confirming credit redemption in your browser.`,
      };
    }
    const detail = (await response.text().catch(() => '')).slice(0, 200);
    return {
      redeemed: false,
      providerId,
      action: 'open-url',
      url: provider.redeemUrl,
      message: `${provider.label} redemption returned HTTP ${response.status}${detail ? `: ${detail}` : ''}.`,
    };
  } catch (error) {
    return {
      redeemed: false,
      providerId,
      action: 'open-url',
      url: provider.redeemUrl,
      message: error instanceof Error ? error.message : 'Redemption request failed.',
    };
  }
}
