import type {ProviderSetting} from '../../../../shared/assistant-stream.ts';
import type {AssistantMessage, Message} from '../messages.ts';

/** A local agent CLI's status (`chats.cliStatus`, then the socket's `cliStatus` frames). */
export type ProviderCommand = {prefix: '/' | '$'; name: string; description: string; hint: string};
export type ProviderOption = {id: string; label: string; value: string; unconfirmed?: boolean; choices: {value: string; label: string}[]};
export type ProviderRuntime = {generation: string; provider: string; modelId: string; commands: ProviderCommand[]; options: ProviderOption[]; settings?: ProviderSetting[]};
export type ProviderInvocation = Pick<ProviderRuntime, 'generation' | 'provider' | 'modelId'> & Pick<ProviderCommand, 'prefix' | 'name'>;
export type CliStatus = {provider?: string; runtime?: ProviderRuntime | null; retry?: CliRetry | null; limits?: {id?: string; kind?: string; label?: string; usedPercent?: number}[] | null; context?: {used?: number; size?: number; modelId?: string} | null};
export type CliRetry = {attempt: number; maxAttempts?: number; retryAt?: string; message: string};
/** What `settings.getAll` says about compaction. */
export type CompactionSettings = {enabled?: boolean; thresholdPercent?: number; modelThresholdTokens?: Record<string, number>};
/** `models.getSubscriptionUsage`'s reply. */
export type SubscriptionUsage = {
  rateLimits?: {primary?: {usedPercent?: number; windowDurationMins?: number} | null; secondary?: {usedPercent?: number; windowDurationMins?: number} | null} | null;
  windows?: {id?: string; usedPercent?: number}[] | null;
};

/** The providers whose plan usage the meter reads (10.1, 5). */
export const SUBSCRIPTION_PROVIDERS = ['aux', 'claude-code', 'kimi-code', 'openai-codex', 'xai-grok-oauth'];

export type ContextWindow = {usedTokens?: number; totalTokens?: number; provider?: string; modelId?: string; estimated?: true};
type ChatModel = {provider: string; modelId: string};
type ContextCount = {used: number; size: number};
type MeterContext = {context: ContextCount | undefined; isCli: boolean; isEstimated?: true};
const tokens = (value: number | undefined): value is number => value !== undefined && Number.isSafeInteger(value) && value > 0;
const measured = (used: number | undefined, size: number | undefined): ContextCount | undefined =>
  tokens(used) && tokens(size) ? {used, size} : undefined;
const isLocalAgent = (reply: AssistantMessage) => reply.api === 'aux-provider-cli';

/** The active API reply's measured usage, in the currently selected model's own context window. */
export function liveContextTokens(message: AssistantMessage | undefined, model: ChatModel | undefined): number | undefined {
  if (!message || !model || isLocalAgent(message) || message.provider !== model.provider || message.model !== model.modelId ||
    message.stopReason === 'aborted' || message.stopReason === 'error') return undefined;
  return tokens(message.usage?.totalTokens) ? message.usage.totalTokens : undefined;
}

/** The CLI's own measurement or the active API call, then the latest completed call or daemon context window. */
export function chatContext(messages: readonly Message[], model: ChatModel | undefined, window: ContextWindow | undefined, cli: CliStatus | null, size?: number, liveTokens?: number): MeterContext | undefined {
  if (!model) return undefined;
  const live = cli?.context;
  const matchesCli = cli?.provider === model.provider && live?.modelId === model.modelId;
  const liveContext = matchesCli && measured(live.used, live.size);
  if (liveContext) return {context: liveContext, isCli: true};

  const sameWindow = window && (window.provider === undefined || window.provider === model.provider) &&
    (window.modelId === undefined || window.modelId === model.modelId) ? window : undefined;
  const total = sameWindow?.totalTokens ?? size;
  const current = measured(liveTokens, total);
  if (current) return {context: current, isCli: false};

  const latest = messages.findLast((message): message is AssistantMessage => message.role === 'assistant' && message.stopReason !== 'aborted' && message.stopReason !== 'error');
  const summary = messages.findLast(message => message.role === 'compaction');
  const daemonContext = measured(sameWindow?.usedTokens, total);
  const fromDaemon = {context: daemonContext, ...(daemonContext && sameWindow?.estimated ? {isEstimated: true as const} : {})};
  if (!latest || latest.provider !== model.provider || latest.model !== model.modelId) {
    return daemonContext ? {...fromDaemon, isCli: cli?.provider === model.provider} : undefined;
  }
  if (isLocalAgent(latest)) {
    const context = measured(latest.auxContext?.used, latest.auxContext?.size);
    return context ? {context, isCli: true} : {...fromDaemon, isCli: true};
  }
  const recorded = summary && summary.timestamp >= latest.timestamp ? undefined : measured(latest.usage?.totalTokens, total);
  return recorded ? {context: recorded, isCli: false} : {...fromDaemon, isCli: false};
}

/** The totals by pricing source, so a reported API charge doesn’t also count as a catalog estimate. */
export function recordedCost(messages: readonly Message[]): {apiEstimated: number; apiReported: number | undefined; cliEstimated: number | undefined} {
  let apiEstimated = 0, apiReported: number | undefined, cliEstimated: number | undefined;
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    const amount = message.usage?.cost?.total;
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) continue;
    if (message.auxCostKind === 'api-reported') apiReported = (apiReported ?? 0) + amount;
    else if (message.auxCostKind === 'cli-estimate') cliEstimated = (cliEstimated ?? 0) + amount;
    else if (!isLocalAgent(message)) apiEstimated += amount;
  }
  return {apiEstimated, apiReported, cliEstimated};
}

export const fullPercent = (used: number, size: number): number => (size > 0 ? Math.min(100, Math.max(0, (used / size) * 100)) : 0);

/** Where the chat auto-compacts, in tokens, or nothing when compaction is off or the window unknown (10.1, 2). */
export function compactsAt(settings: CompactionSettings | undefined, model: {provider: string; modelId: string} | undefined, size: number): number | undefined {
  if (!settings?.enabled || size <= 0) return undefined;
  const own = model ? settings.modelThresholdTokens?.[`${model.provider}/${model.modelId}`] : undefined;
  // The daemon's rule (engine/permissions.ts): the saved limits count with no switch, floored at 40,960 tokens (what a
  // compaction leaves, so it can't loop) and capped at 95% of the window.
  const wanted = own ?? ((settings.thresholdPercent ?? 85) / 100) * size;
  return Math.min(Math.floor(size * 0.95), Math.max(Math.min(Math.floor(size * 0.85), 40_960), Math.floor(wanted)));
}

/** 1,000 and up as K, M or G: one decimal below 10 ("1.5K"), whole from 10 ("64K"). */
export function compactNumber(value: number): string {
  const steps: [number, string][] = [[1e9, 'G'], [1e6, 'M'], [1e3, 'K']];
  for (const [step, mark] of steps) {
    if (value < step) continue;
    const scaled = value / step;
    return `${scaled < 10 ? Math.round(scaled * 10) / 10 : Math.round(scaled)}${mark}`;
  }
  return String(Math.round(value));
}

export type PlanWindow = {label: 'five-hours' | 'weekly' | 'monthly' | string; left: number};

const KINDS: Readonly<Record<string, PlanWindow['label']>> = {'5h': 'five-hours', five_hour: 'five-hours', 'five-hours': 'five-hours', weekly: 'weekly', seven_day: 'weekly', monthly: 'monthly'};
const remaining = (label: string | undefined, used: number | undefined): PlanWindow[] =>
  label && typeof used === 'number' && Number.isFinite(used) && used >= 0 && used <= 100 ? [{label, left: 100 - Math.round(used)}] : [];
const byDuration = (minutes: number | undefined): PlanWindow['label'] | undefined =>
  minutes === undefined ? undefined : minutes <= 1_440 ? 'five-hours' : minutes >= 28_800 ? 'monthly' : minutes >= 8_640 ? 'weekly' : undefined;

/** A CLI's limits: the three known kinds by name, the rest by their own label (10.1, 3.4). */
export const cliWindows = (cli: CliStatus | null | undefined): PlanWindow[] =>
  (cli?.limits ?? []).flatMap(limit => remaining(KINDS[limit.kind ?? ''] ?? limit.label ?? limit.id, limit.usedPercent));

/** A subscription's windows, from either reply shape, in 5 hours, Weekly, Monthly order (10.1, 5). */
export function subscriptionWindows(usage: SubscriptionUsage | undefined): PlanWindow[] {
  const found: PlanWindow[] = [];
  for (const window of [usage?.rateLimits?.primary, usage?.rateLimits?.secondary]) {
    const label = byDuration(window?.windowDurationMins);
    found.push(...remaining(label, window?.usedPercent));
  }
  for (const window of usage?.windows ?? []) {
    const label = KINDS[window.id ?? ''];
    found.push(...remaining(label, window.usedPercent));
  }
  const order = ['five-hours', 'weekly', 'monthly'];
  return found.toSorted((a, b) => order.indexOf(a.label) - order.indexOf(b.label));
}

/** The dot beside a window: red under 10% left, amber under 30%, none otherwise. */
export const dotOf = (window: PlanWindow): 'red' | 'amber' | undefined => (window.left < 10 ? 'red' : window.left < 30 ? 'amber' : undefined);
