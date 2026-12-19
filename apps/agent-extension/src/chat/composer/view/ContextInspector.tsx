// Context Window Breakdown Inspector: calm, compact Aux popover breaking down non-zero token categories,
// quiet compaction/cost summary, and an optional Details disclosure for grouped heaviest items & JSON export.
import {Check, ChevronRight, Code2, Download, Minimize2} from 'lucide-react';
import {useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent} from 'react';
import {ProviderLogo} from '../../../kit/ProviderLogo.tsx';
import {t} from '../../../strings/t.ts';
import type {Message} from '../../messages.ts';
import {messageControlsOf, type Chat, type MessageControls} from '../../session/store.ts';
import {
  chatContext,
  cliWindows,
  compactNumber,
  compactsAt,
  dotOf,
  fullPercent,
  liveContextTokens,
  recordedCost,
  subscriptionWindows,
  type PlanWindow,
} from '../context-meter.ts';
import {modelOf, providerName} from '../models.ts';
import {useChatQoL} from '../qol-context.ts';
import {RawPayloadDialog} from './RawPayloadDialog.tsx';

export type ContextCategoryId =
  | 'baseline'
  | 'agents_md'
  | 'skills'
  | 'mcp'
  | 'files'
  | 'shell'
  | 'browser'
  | 'mac'
  | 'reasoning'
  | 'media'
  | 'conversation';

export type ContextWindowSource = 'pinned' | 'catalog' | 'local' | 'fallback';

export type ContextUsageCategory = {
  id: ContextCategoryId;
  label: string;
  tokens: number;
  share: number;
};

export type ContextUsageTopItem = {
  category: string;
  label: string;
  tokens: number;
  detail?: string;
};

export type GroupedTopItem = {
  category: string;
  label: string;
  tokens: number;
  count: number;
  detail?: string;
};

export type ContextUsageBreakdown = {
  sessionId: string;
  provider: string;
  modelId: string;
  totalUsed: number;
  contextWindow: number;
  windowSource: ContextWindowSource;
  autoCompactThreshold: number | null;
  estimated: boolean;
  measurement?: {tokens: number; source: 'api' | 'cli' | 'stored'; timestamp: number | null} | null;
  revision?: {messages: number; lastTimestamp: number | null};
  schemaSource?: 'last-request' | 'active' | 'transcript';
  schemas?: {name: string; tokens: number; server?: string}[];
  categories: ContextUsageCategory[];
  topItems: ContextUsageTopItem[];
  cache?: {
    lastCacheRead: number;
    lastCacheWrite: number;
    ttlMs: number;
    expiresAt: number | null;
    routeBehavior: string;
    warmEligible: boolean;
    preExpiryCompactDue: boolean;
  };
  rateLimits?: {
    requestsRemaining?: number;
    requestsLimit?: number;
    requestsResetAt?: number;
    tokensRemaining?: number;
    tokensLimit?: number;
    tokensResetAt?: number;
    updatedAt?: number;
  } | null;
  /** The messages pinned across compaction and left out of the context. */
  messageControls?: MessageControls;
  capturedAt: number;
};

const CATEGORY_IDS: readonly ContextCategoryId[] = [
  'baseline',
  'agents_md',
  'skills',
  'mcp',
  'files',
  'shell',
  'browser', 'mac', 'reasoning',
  'media',
  'conversation',
];

function categoryLabel(id: ContextCategoryId): string {
  switch (id) {
    case 'baseline': return t('Baseline');
    case 'agents_md': return 'AGENTS.md';
    case 'skills': return t('Skills');
    case 'mcp': return 'MCP';
    case 'files': return t('Files');
    case 'shell': return t('Shell');
    case 'browser': return t('Browser');
    case 'mac': return 'Mac';
    case 'reasoning': return t('Thinking');
    case 'media': return t('Media');
    case 'conversation': return t('Conversation');
  }
}

const SOURCE_LABELS: Readonly<Record<ContextWindowSource, string>> = {
  pinned: 'pinned',
  catalog: 'catalog',
  local: 'local',
  fallback: 'fallback',
};

const tokenFormat = new Intl.NumberFormat();
const usdFormat = new Intl.NumberFormat(undefined, {
  style: 'currency',
  currency: 'USD',
  currencyDisplay: 'code',
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});
const WINDOW_NAMES: Readonly<Record<string, () => string>> = {
  'five-hours': () => t('5 hours'),
  weekly: () => t('Weekly'),
  monthly: () => t('Monthly'),
};

const roughTokens = (text: string) => Math.max(0, Math.ceil(text.length / 4));

/** Deduplicates identical `(category, label)` heaviest items so repeated tool calls aggregate cleanly (`browser_act ×4`). */
export function groupTopItems(items: readonly ContextUsageTopItem[], limit = 5): GroupedTopItem[] {
  const byKey = new Map<string, GroupedTopItem>();
  for (const item of items) {
    if (item.tokens <= 0) continue;
    const label = item.label.trim() || item.category;
    const key = `${item.category}\0${label}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.tokens += item.tokens;
      existing.count += 1;
    } else {
      byKey.set(key, {
        category: item.category,
        label,
        tokens: item.tokens,
        count: 1,
        ...(item.detail ? {detail: item.detail} : {}),
      });
    }
  }
  return [...byKey.values()].sort((a, b) => b.tokens - a.tokens).slice(0, limit);
}

/** Computes an honest client-side token breakdown fallback when the daemon's `sessions.contextUsage`
 * endpoint is unavailable (offline, preview, or prior to engine persistence). */
export function estimateContextBreakdown(input: {
  sessionId: string;
  provider: string;
  modelId: string;
  messages: readonly Message[];
  totalUsed: number | undefined;
  contextWindow: number;
  windowSource: ContextWindowSource;
  autoCompactThreshold: number | null;
  skillCount: number;
}): ContextUsageBreakdown {
  const buckets: Record<ContextCategoryId, number> = {
    baseline: 1_200,
    agents_md: 0,
    skills: input.skillCount * 140,
    mcp: 0,
    files: 0,
    shell: 0,
    browser: 0, mac: 0, reasoning: 0, media: 0,
    conversation: 0,
  };
  const items: ContextUsageTopItem[] = [];

  for (const message of input.messages) {
    if (message.role === 'user') {
      const text = typeof message.content === 'string'
        ? message.content
        : message.content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join('\n');
      const tok = roughTokens(text);
      buckets.conversation += tok;
      if (tok >= 250) items.push({category: 'conversation', label: text.trim().slice(0, 60) || t('User message'), tokens: tok});
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (block.type === 'image') {
            buckets.media += 1_200;
            items.push({category: 'media', label: t('Image attachment'), tokens: 1_200});
          }
        }
      }
    } else if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type === 'text') {
          buckets.conversation += roughTokens(block.text ?? '');
        } else if (block.type === 'thinking') {
          buckets.reasoning += roughTokens(block.thinking ?? '');
        } else if (block.type === 'toolCall') {
          const name = block.name ?? 'tool';
          const tok = roughTokens(JSON.stringify(block.arguments ?? {})) + 40;
          if (name.startsWith('mac_')) buckets.mac += tok;
          else if (name.startsWith('browser_')) buckets.browser += tok;
          else if (/^(bash|shell|terminal)/i.test(name)) buckets.shell += tok;
          else if (/^(read_file|write_file|edit_file|apply_patch|rg|fd)/i.test(name)) buckets.files += tok;
          else if (name.includes('__') || name.startsWith('mcp_')) buckets.mcp += tok;
          else buckets.conversation += tok;
        }
      }
    } else if (message.role === 'toolResult') {
      const name = message.toolName ?? 'tool';
      let tok = 0;
      let images = 0;
      for (const block of message.content) {
        if (block.type === 'text') tok += roughTokens(block.text ?? '');
        else if (block.type === 'image') images += 1;
      }
      if (images > 0) {
        const mediaTok = images * 1_200;
        buckets.media += mediaTok;
        items.push({category: 'media', label: `${name} (${images} image${images > 1 ? 's' : ''})`, tokens: mediaTok});
      }
      if (name.startsWith('mac_') || name.startsWith('browser_')) {
        const category = name.startsWith('mac_') ? 'mac' : 'browser';
        buckets[category] += tok;
        if (tok >= 300) items.push({category, label: name, tokens: tok});
      } else if (/^(bash|shell|terminal)/i.test(name)) {
        buckets.shell += tok;
        if (tok >= 300) items.push({category: 'shell', label: name, tokens: tok});
      } else if (/^(read_file|write_file|edit_file|apply_patch|rg|fd)/i.test(name)) {
        buckets.files += tok;
        if (tok >= 300) items.push({category: 'files', label: name, tokens: tok});
      } else if (name.includes('__') || name.startsWith('mcp_')) {
        buckets.mcp += tok;
        if (tok >= 300) items.push({category: 'mcp', label: name, tokens: tok});
      } else {
        buckets.conversation += tok;
      }
    }
  }

  const rawSum = Object.values(buckets).reduce((acc, v) => acc + v, 0);
  const targetTotal = rawSum;

  const categories: ContextUsageCategory[] = CATEGORY_IDS.map(id => {
    const tokens = buckets[id];
    return {id, label: categoryLabel(id), tokens, share: targetTotal > 0 ? tokens / targetTotal : 0};
  });
  const topItems = items
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 12);

  return {
    sessionId: input.sessionId,
    provider: input.provider,
    modelId: input.modelId,
    totalUsed: targetTotal,
    measurement: input.totalUsed !== undefined && input.totalUsed >= 0 ? {tokens: input.totalUsed, source: 'stored', timestamp: null} : null,
    revision: {messages: input.messages.length, lastTimestamp: input.messages.at(-1)?.timestamp ?? null},
    contextWindow: input.contextWindow,
    windowSource: input.windowSource,
    autoCompactThreshold: input.autoCompactThreshold,
    estimated: true,
    categories,
    topItems,
    capturedAt: Date.now(),
  };
}

/** Normalizes any server breakdown so all categories appear in consistent order. */
export function normalizeBreakdown(raw: ContextUsageBreakdown): ContextUsageBreakdown {
  const byId = new Map(raw.categories.map(cat => [cat.id, cat]));
  const total = Math.max(1, raw.totalUsed);
  const categories: ContextUsageCategory[] = CATEGORY_IDS.map(id => {
    const existing = byId.get(id);
    if (existing) return {...existing, label: categoryLabel(id)};
    return {id, label: categoryLabel(id), tokens: 0, share: 0};
  });
  return {
    ...raw,
    categories: categories.map(cat => ({...cat, share: cat.share ?? cat.tokens / total})),
    topItems: [...(raw.topItems ?? [])].sort((a, b) => b.tokens - a.tokens),
  };
}

/** Downloads the exact context breakdown payload as a formatted JSON file. */
export function exportContextBreakdownJson(breakdown: ContextUsageBreakdown): void {
  const payload = JSON.stringify(breakdown, null, 2);
  const blob = new Blob([payload], {type: 'application/json'});
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `aux-context-${breakdown.sessionId || 'chat'}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

/** The prompt cache's last read and write, and how much of the context it served: of the whole context when that is
 * known, else of what the cache handled. Undefined when the last request touched no cache. */
export function cacheStats(cache: ContextUsageBreakdown['cache'], totalUsed: number): {read: number; write: number; hitPercent: number} | undefined {
  if (!cache) return undefined;
  const read = Number.isFinite(cache.lastCacheRead) ? Math.max(0, cache.lastCacheRead) : 0;
  const write = Number.isFinite(cache.lastCacheWrite) ? Math.max(0, cache.lastCacheWrite) : 0;
  if (read <= 0 && write <= 0) return undefined;
  const ratio = totalUsed > 0 ? read / Math.max(1, totalUsed) : read / (read + write);
  return {read, write, hitPercent: Math.min(100, Math.max(0, Math.round(ratio * 100)))};
}

/** A time still to come, as a countdown: `42s`, `4:05`, or `1:04:05`. */
export function formatCountdown(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60];
  const pad = (value: number) => String(value).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** The low-remaining dot for a rate limit: amber under 20% left, red under 5%; none while it is healthy. */
export function limitDot(remaining: number | undefined, limit: number | undefined): 'amber' | 'red' | undefined {
  if (remaining === undefined || !limit || limit <= 0) return undefined;
  const left = remaining / limit;
  return left < 0.05 ? 'red' : left < 0.2 ? 'amber' : undefined;
}

export type SchemaGroup = {server: string | undefined; tokens: number; items: {name: string; tokens: number}[]};

/** Tool and MCP schemas by where they come from (built-in tools, then each MCP server), heaviest group and item first. */
export function groupSchemas(schemas: readonly {name: string; tokens: number; server?: string}[]): SchemaGroup[] {
  const groups = new Map<string | undefined, SchemaGroup>();
  for (const schema of schemas) {
    const group = groups.get(schema.server) ?? {server: schema.server, tokens: 0, items: []};
    group.tokens += schema.tokens;
    group.items.push({name: schema.name, tokens: schema.tokens});
    groups.set(schema.server, group);
  }
  for (const group of groups.values()) group.items.sort((a, b) => b.tokens - a.tokens);
  return [...groups.values()].sort((a, b) => b.tokens - a.tokens);
}

/** The current time, ticking each second only while one of `deadlines` is still ahead. */
function useNowUntil(deadlines: readonly (number | null | undefined)[]): number {
  const [now, setNow] = useState(Date.now);
  const next = Math.max(0, ...deadlines.map(deadline => deadline ?? 0));
  useEffect(() => {
    if (next <= Date.now()) return;
    setNow(Date.now());
    const timer = setInterval(() => {
      const at = Date.now();
      setNow(at);
      if (at >= next) clearInterval(timer);
    }, 1_000);
    return () => clearInterval(timer);
  }, [next]);
  return now;
}

const SCHEMA_SOURCES: Readonly<Record<NonNullable<ContextUsageBreakdown['schemaSource']>, () => string>> = {
  'last-request': () => t('From the last request'),
  active: () => t('From the active tools'),
  transcript: () => t('Estimated from the transcript'),
};

/** Escape inside the payload dialog closes that dialog alone, not the popover it opened from. */
const keepEscapeInDialog = (event: KeyboardEvent) => void (event.key === 'Escape' ? event.stopPropagation() : undefined);

function LimitRow({label, remaining, limit, resetAt, now, format}: {label: string; remaining: number | undefined; limit: number; resetAt: number | undefined; now: number; format(value: number): string}) {
  const dot = limitDot(remaining, limit);
  const reset = resetAt !== undefined && resetAt > now ? formatCountdown(resetAt - now) : undefined;
  return (
    <div className="context-inspector__meta-row" title={reset ? t('Resets in {1}', reset) : undefined}>
      <span className="context-inspector__muted">{label}</span>
      <span className="context-inspector__val">
        {dot ? <span className="context-meter__dot" data-level={dot} aria-hidden /> : null}
        {`${remaining === undefined ? '—' : format(remaining)} / ${format(limit)}`}
        {reset ? <span className="context-inspector__muted"> · {reset}</span> : null}
      </span>
    </div>
  );
}

function WindowRow({window}: {window: PlanWindow}) {
  const dot = dotOf(window);
  return (
    <div className="context-inspector__meta-row">
      <span className="context-inspector__muted">{WINDOW_NAMES[window.label]?.() ?? window.label}</span>
      <span className="context-inspector__val">
        {dot ? <span className="context-meter__dot" data-level={dot} aria-hidden /> : null}
        {t('{1}% left', window.left)}
      </span>
    </div>
  );
}

export function ContextInspector({
  chat,
  initialBreakdown,
  initialDetailsOpen = false,
  onClose,
}: {
  chat: Chat;
  initialBreakdown?: ContextUsageBreakdown;
  initialDetailsOpen?: boolean;
  onClose(): void;
}) {
  const qol = useChatQoL();
  const messages = useSyncExternalStore(chat.transcript.subscribe, () => chat.transcript.get().stream.messages);
  const session = useSyncExternalStore(chat.session.subscribe, chat.session.get);
  const liveTokens = useSyncExternalStore(
    chat.transcript.subscribe,
    () => liveContextTokens(chat.transcript.get().stream.live, chat.session.get()?.model),
  );
  const models = useSyncExternalStore(chat.models.subscribe, chat.models.get);
  const cli = useSyncExternalStore(chat.cliStatus.subscribe, chat.cliStatus.get);
  const compaction = useSyncExternalStore(chat.compaction.subscribe, chat.compaction.get);
  const usage = useSyncExternalStore(chat.usage.subscribe, chat.usage.get);
  const skills = useSyncExternalStore(chat.skills.subscribe, chat.skills.get);

  // Keep the last measurement during refresh, but never across chats, accounts or models.
  const request = useMemo(() => ({sessionId: session?.id, provider: session?.model?.provider, modelId: session?.model?.modelId,
    accountId: qol.accountId, daemon: qol.daemon}), [session?.id, session?.model?.provider, session?.model?.modelId, qol.accountId, qol.daemon]);
  const lastQuery = useRef<typeof request>(undefined);
  const [received, setReceived] = useState<{request: typeof request; reply: ContextUsageBreakdown}>();
  const serverData = initialBreakdown ?? (received?.request === request ? received.reply : undefined);
  const [showsDetails, setShowsDetails] = useState(initialDetailsOpen);
  const [exported, setExported] = useState(false);
  const [showsPayload, setShowsPayload] = useState(false);

  const modelInfo = modelOf(models, session?.model);
  const current = useMemo(
    () => chatContext(messages, session?.model, session?.contextWindow, cli, modelInfo?.contextWindow, liveTokens),
    [messages, session?.model, session?.contextWindow, cli, modelInfo?.contextWindow, liveTokens],
  );
  const cost = useMemo(() => recordedCost(messages), [messages]);
  const lastAnswer = messages.findLast(message => message.role === 'assistant');
  const lastSettings = lastAnswer?.role === 'assistant' && lastAnswer.provider === session?.model?.provider &&
    lastAnswer.model === session?.model?.modelId ? lastAnswer.auxProviderSettings : undefined;

  useEffect(() => {
    const {daemon, accountId, sessionId, modelId, provider} = request;
    if (initialBreakdown || !daemon || accountId === undefined || !sessionId) return;
    let cancelled = false;
    const refresh = lastQuery.current === request;
    const query = () => {
      lastQuery.current = request;
      void daemon.query('sessions.contextUsage', {accountId, sessionId}).then(result => {
        const reply = result as ContextUsageBreakdown | undefined;
        if (!cancelled && reply?.sessionId === sessionId && (!modelId || reply.modelId === modelId) &&
            (!provider || reply.provider === provider) && Array.isArray(reply.categories)) setReceived({request, reply});
      }).catch(() => { /* Keep the last report for this session during a transient disconnect. */ });
    };
    // Fetch on open before the first settled paint. Coalesce transcript updates only.
    const timer = refresh ? setTimeout(query, 80) : undefined;
    if (!refresh) query();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [request, initialBreakdown, messages]);

  const context = current?.context;
  const fallbackSource: ContextWindowSource =
    modelInfo?.contextWindow ? 'catalog' : session?.contextWindow?.totalTokens ? 'pinned' : 'fallback';
  const threshold = context && !current?.isCli ? compactsAt(compaction, session?.model, context.size) : undefined;

  const breakdown = useMemo((): ContextUsageBreakdown => {
    if (serverData) return normalizeBreakdown(serverData);
    return estimateContextBreakdown({
      sessionId: session?.id ?? 'draft',
      provider: session?.model?.provider ?? '',
      modelId: session?.model?.modelId ?? '',
      messages,
      totalUsed: current?.isEstimated ? undefined : context?.used,
      contextWindow: context?.size ?? modelInfo?.contextWindow ?? 0,
      windowSource: fallbackSource,
      autoCompactThreshold: threshold ?? null,
      skillCount: skills.length,
    });
  }, [serverData, session?.id, session?.model?.provider, session?.model?.modelId, messages, current?.isEstimated, context?.used, context?.size, modelInfo?.contextWindow, fallbackSource, threshold, skills.length]);

  const percent = fullPercent(breakdown.totalUsed, breakdown.contextWindow);
  const provider = session?.model?.provider;
  const limits = cli?.provider === provider ? cliWindows(cli) : [];
  const plan = subscriptionWindows(usage).filter(w => !limits.some(limit => limit.label === w.label));
  const nonZeroCategories = breakdown.categories.filter(cat => cat.tokens > 0);
  const groupedTop = useMemo(() => groupTopItems(breakdown.topItems), [breakdown.topItems]);
  const usedTotal = Math.max(1, nonZeroCategories.reduce((sum, cat) => sum + cat.tokens, 0));

  const showSourceNote = breakdown.windowSource === 'fallback' || breakdown.estimated;
  const sourceNote = t('Estimated');

  const hasAutoCompact = typeof breakdown.autoCompactThreshold === 'number' && Number.isFinite(breakdown.autoCompactThreshold) &&
    breakdown.autoCompactThreshold > 0 && breakdown.contextWindow > 0;
  const hasCost = cost.apiReported !== undefined || cost.apiEstimated > 0 || cost.cliEstimated !== undefined;
  const cache = cacheStats(breakdown.cache, breakdown.totalUsed);
  const rate = breakdown.rateLimits;
  const now = useNowUntil([breakdown.cache?.expiresAt, rate?.requestsResetAt, rate?.tokensResetAt]);
  const expiresAt = breakdown.cache?.expiresAt;
  const ttl = expiresAt == null ? undefined : expiresAt > now ? formatCountdown(expiresAt - now) : cache ? t('Expired') : undefined;
  const hasRateLimits = Boolean(rate?.requestsLimit || rate?.tokensLimit);
  const schemaGroups = useMemo(() => groupSchemas((breakdown.schemas ?? []).filter(schema => schema.tokens > 0)), [breakdown.schemas]);
  const schemaCount = schemaGroups.reduce((sum, group) => sum + group.items.length, 0);
  const schemaTotal = schemaGroups.reduce((sum, group) => sum + group.tokens, 0);
  const canInspectPayload = Boolean(qol.daemon && qol.accountId !== undefined && session?.id);
  const controls = breakdown.messageControls ?? messageControlsOf(session?.toolState);
  const hasControls = controls.pinned.length > 0 || controls.excluded.length > 0;
  const controlsSummary = [
    controls.pinned.length ? t('{1} pinned', controls.pinned.length) : '',
    controls.excluded.length ? t('{1} excluded', controls.excluded.length) : '',
  ].filter(Boolean).join(' · ');
  const clearControls = () => {
    for (const messageKey of controls.pinned) void chat.setMessageControl({messageKey, pinned: false});
    for (const messageKey of controls.excluded) void chat.setMessageControl({messageKey, excluded: false});
  };
  const hasMeta = hasControls || hasAutoCompact || hasCost || plan.length > 0 || limits.length > 0 || Boolean(breakdown.cache?.preExpiryCompactDue) ||
    cache !== undefined || ttl !== undefined || hasRateLimits;

  const handleExport = () => {
    exportContextBreakdownJson(breakdown);
    setExported(true);
    setTimeout(() => setExported(false), 1_600);
  };

  return (
    <>
    <div className="context-inspector" role="region" aria-label={t('Context window breakdown')}>
      <div className="context-inspector__head">
        <span className="context-inspector__title-group">
          <span className="context-inspector__title">
            {breakdown.contextWindow > 0 ? `${Math.round(percent)}%` : compactNumber(breakdown.totalUsed)}
          </span>
          {showSourceNote ? (
            <span
              className="context-inspector__source"
              data-source={breakdown.windowSource}
              title={t('Context window source: {1}', SOURCE_LABELS[breakdown.windowSource])}
            >
              {sourceNote}
            </span>
          ) : null}
        </span>
        <span
          className="context-inspector__tokens"
          title={
            breakdown.contextWindow > 0
              ? `${tokenFormat.format(breakdown.totalUsed)} / ${tokenFormat.format(breakdown.contextWindow)} (${SOURCE_LABELS[breakdown.windowSource]})`
              : `${tokenFormat.format(breakdown.totalUsed)} (${SOURCE_LABELS[breakdown.windowSource]})`
          }
        >
          {breakdown.contextWindow > 0
            ? `${compactNumber(breakdown.totalUsed)} / ${compactNumber(breakdown.contextWindow)}`
            : t('Tokens')}
        </span>
      </div>

      {breakdown.measurement && (
        <div className="context-inspector__meta-row" title={breakdown.measurement.timestamp == null ? undefined : new Date(breakdown.measurement.timestamp).toLocaleString()}>
          <span className="context-inspector__muted">{t('Last report')} · {breakdown.measurement.source.toUpperCase()}</span>
          <span className="context-inspector__val">{tokenFormat.format(breakdown.measurement.tokens)} {t('Tokens')}</span>
        </div>
      )}

      {nonZeroCategories.length > 0 ? (
        <div className="context-inspector__bar" aria-hidden>
          {nonZeroCategories.map(cat => {
            const widthPct = Math.max(2, (cat.tokens / usedTotal) * 100);
            return <span key={cat.id} className="context-inspector__bar-seg" data-cat={cat.id} style={{width: `${widthPct}%`}} />;
          })}
        </div>
      ) : null}

      {nonZeroCategories.length > 0 ? (
        <ul className="context-inspector__categories" aria-label={t('Token categories')}>
          {nonZeroCategories.map(cat => (
            <li key={cat.id} className="context-inspector__cat">
              <span className="context-inspector__swatch" data-cat={cat.id} aria-hidden />
              <span className="context-inspector__cat-label">{cat.label}</span>
              <span className="context-inspector__cat-tokens">{compactNumber(cat.tokens)}</span>
              <span className="context-inspector__cat-share">{Math.round(cat.share * 100)}%</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="context-inspector__empty">{t('No recorded model usage')}</p>
      )}

      {hasMeta ? (
        <div className="context-inspector__meta">
          {hasControls ? (
            <div className="context-inspector__meta-row context-inspector__controls">
              <span className="context-inspector__muted">{t('Message controls')}</span>
              <span className="context-inspector__val">
                {controlsSummary}
                {session?.id ? (
                  <button type="button" className="kit-button kit-button--ghost kit-button--xs kit-button--pill context-inspector__compact-btn" onClick={clearControls}>
                    {t('Clear')}
                  </button>
                ) : null}
              </span>
            </div>
          ) : null}
          {hasAutoCompact ? (
            <div className="context-inspector__meta-row">
              <span className="context-inspector__muted">{t('Auto-compacts at')}</span>
              <span className="context-inspector__val">
                {Math.round((breakdown.autoCompactThreshold! / breakdown.contextWindow) * 100)}% · {compactNumber(breakdown.autoCompactThreshold!)}
              </span>
            </div>
          ) : null}
          {cost.apiReported !== undefined ? (
            <div className="context-inspector__meta-row">
              <span className="context-inspector__muted">{t('Reported API cost')}</span>
              <span className="context-inspector__val">{usdFormat.format(cost.apiReported)}</span>
            </div>
          ) : null}
          {cost.apiEstimated > 0 ? (
            <div className="context-inspector__meta-row">
              <span className="context-inspector__muted">{t('Estimated API cost')}</span>
              <span className="context-inspector__val">{usdFormat.format(cost.apiEstimated)}</span>
            </div>
          ) : null}
          {cost.cliEstimated !== undefined ? (
            <div className="context-inspector__meta-row">
              <span className="context-inspector__muted">{t('CLI cost estimate')}</span>
              <span className="context-inspector__val">{usdFormat.format(cost.cliEstimated)}</span>
            </div>
          ) : null}
          {plan.length > 0 && provider ? (
            <>
              <div className="context-inspector__provider">
                <ProviderLogo provider={provider} size={12} isPlain />
                {providerName(provider)}
              </div>
              {plan.map(window => <WindowRow key={window.label} window={window} />)}
            </>
          ) : null}
          {limits.map(window => <WindowRow key={window.label} window={window} />)}
          {cache ? (
            <div className="context-inspector__meta-row context-inspector__cache" title={breakdown.cache?.routeBehavior || undefined}>
              <span className="context-inspector__muted">{t('Prompt cache')}</span>
              <span className="context-inspector__val">
                {t('{1}% · {2} read · {3} write', cache.hitPercent, compactNumber(cache.read), compactNumber(cache.write))}
              </span>
            </div>
          ) : null}
          {ttl ? (
            <div className="context-inspector__meta-row">
              <span className="context-inspector__muted">{t('Cache TTL')}</span>
              <span className="context-inspector__val context-inspector__ttl">{ttl}</span>
            </div>
          ) : null}
          {rate?.requestsLimit ? (
            <LimitRow label={t('API requests')} remaining={rate.requestsRemaining} limit={rate.requestsLimit} resetAt={rate.requestsResetAt} now={now} format={value => tokenFormat.format(value)} />
          ) : null}
          {rate?.tokensLimit ? (
            <LimitRow label={t('API tokens')} remaining={rate.tokensRemaining} limit={rate.tokensLimit} resetAt={rate.tokensResetAt} now={now} format={compactNumber} />
          ) : null}
          {breakdown.cache?.preExpiryCompactDue ? (
            <div className="context-inspector__meta-row context-inspector__compact-row">
              <span className="context-inspector__muted">{t('Prompt cache expires soon')}</span>
              <button
                type="button"
                className="kit-button kit-button--ghost kit-button--xs kit-button--pill context-inspector__compact-btn"
                onClick={() => {
                  void chat.runCommand('compact', '');
                  onClose();
                }}
              >
                <Minimize2 size={12} strokeWidth={1.75} aria-hidden />
                {t('Compact')}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="context-inspector__details">
        <button
          type="button"
          className="context-inspector__disclosure"
          aria-expanded={showsDetails}
          onClick={() => setShowsDetails(open => !open)}
        >
          <span>{t('Details')}</span>
          <ChevronRight className="context-inspector__chevron" size={13} strokeWidth={1.75} aria-hidden />
        </button>

        {showsDetails ? (
          <div className="context-inspector__details-body">
            {lastSettings?.settings.map(setting => (
              <div key={setting.id} className="context-inspector__top-item">
                <span className="context-inspector__item-label">{setting.id === 'thought_level' ? t('Thinking') : setting.id}</span>
                <span>{setting.requested && setting.requested !== setting.confirmed ? `${setting.requested} → ` : ''}{setting.confirmed ?? t('Unknown')}</span>
              </div>
            ))}
            {groupedTop.length > 0 ? (
              <ul className="context-inspector__top-items" aria-label={t('Heaviest items')}>
                {groupedTop.map(item => (
                  <li key={`${item.category}:${item.label}`} className="context-inspector__top-item">
                    <span className="context-inspector__item-label" title={item.detail ? `${item.label} — ${item.detail}` : item.label}>
                      {item.label}
                      {item.count > 1 ? <span className="context-inspector__item-count">×{item.count}</span> : null}
                    </span>
                    <span className="context-inspector__item-tokens">{compactNumber(item.tokens)}</span>
                  </li>
                ))}
              </ul>
            ) : null}

            {schemaCount > 0 ? (
              <div className="context-inspector__schemas" role="group" aria-label={t('Tool & MCP schemas')}>
                <div className="context-inspector__top-item context-inspector__schemas-head" title={breakdown.schemaSource ? SCHEMA_SOURCES[breakdown.schemaSource]() : undefined}>
                  <span className="context-inspector__item-label">{t('Tool & MCP schemas ({1})', schemaCount)}</span>
                  <span className="context-inspector__item-tokens">{compactNumber(schemaTotal)}</span>
                </div>
                <ul className="context-inspector__schema-list">
                  {schemaGroups.map(group => (
                    <li key={group.server ?? ''} className="context-inspector__schema-group">
                      <div className="context-inspector__top-item context-inspector__schema-server">
                        <span className="context-inspector__item-label">{group.server ?? t('Built-in tools')}</span>
                        <span className="context-inspector__item-tokens">{compactNumber(group.tokens)}</span>
                      </div>
                      {group.items.map(item => (
                        <div key={item.name} className="context-inspector__top-item context-inspector__schema-item">
                          <span className="context-inspector__item-label" title={item.name}>{item.name}</span>
                          <span className="context-inspector__item-tokens">{compactNumber(item.tokens)}</span>
                        </div>
                      ))}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {canInspectPayload ? (
              <button
                type="button"
                className="kit-menu__item kit-menu__item--small context-inspector__export"
                aria-haspopup="dialog"
                onClick={() => setShowsPayload(true)}
              >
                <Code2 size={13} strokeWidth={1.75} aria-hidden />
                <span>{t('Inspect last payload')}</span>
              </button>
            ) : null}

            <button
              type="button"
              className="kit-menu__item kit-menu__item--small context-inspector__export"
              onClick={handleExport}
            >
              {exported ? <Check size={13} strokeWidth={2} aria-hidden /> : <Download size={13} strokeWidth={1.75} aria-hidden />}
              <span>{exported ? t('Exported JSON') : t('Export JSON')}</span>
            </button>
          </div>
        ) : null}
      </div>
    </div>
    {/* Inside the popover, so the modal opens over it without closing it (a modal hides the popovers it is not in). */}
    {canInspectPayload ? (
      <div className="context-inspector__payload" onKeyDown={keepEscapeInDialog}>
        <RawPayloadDialog daemon={qol.daemon!} accountId={qol.accountId!} sessionId={session!.id} isOpen={showsPayload} onClose={() => setShowsPayload(false)} />
      </div>
    ) : null}
    </>
  );
}
