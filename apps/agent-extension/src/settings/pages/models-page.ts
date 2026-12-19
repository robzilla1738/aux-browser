import {providerName, type AvailableModel} from '../../chat/composer/models.ts';
import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';
import {fitThinkingLevel, PREFERRED_THINKING_LEVEL} from '../../../../shared/thinking-level.ts';

export const MODELS: PageDefinition = {
  page: 'model',
  title: t('Models'),
  sections: [
    {title: t('Providers'), terms: ['API key', 'API keys', 'provider key', 'BYOK', t('API key'), t('API keys')], fields: []},
    {title: t('Claude Code logins'), fields: []},
    {title: t('Codex connections'), fields: []},
    {title: t('Custom agents'), fields: []},
    {
      title: t('Models'),
      fields: [
        {title: t('Model usage'), terms: ['quota', 'pricing', 'spending', 'model aliases', t('Subscription limits'), t('Custom quota sources'), t('Custom price overrides'), t('Model aliases')], description: t('See tokens, costs and subscription limits by Project and provider.')},
        {title: t('Default model'), description: t('New chats start with this model and effort.')},
        {title: t('Git writing model'), description: t('Writes suggested commit messages and pull request drafts. The selected provider receives the relevant code changes.')},
        {title: t('Computer use model'), description: t('Screenshots go to the model selected in the chat. Choose a model with image support for visual tasks.')},
        {title: t('Image generation model'), description: t('Model used to generate and edit images')},
      ],
    },
    {title: t('Model fallbacks'), fields: [
      {title: t('Automatic model fallback'), description: t('Switch to a backup model automatically when a provider hits rate limits or outages.'),
        terms: ['backup models', 'fallback chain', t('Default fallback chain'), t('Add a backup model')]},
    ]},
    {title: t('Advanced'), fields: [
      {title: t('Prepare summaries early'), description: t('Write a long chat’s summary before it compacts, so replies don’t wait. Can add one request per compaction.')},
      {title: t('Auto-compaction limit'), description: t('Percent of each model’s context window')},
      {title: t('Customize'), description: t('Give one model its own limit.')},
    ]},
  ],
};

// ---- Providers (2)

export type Credential = {id: string; name: string; method: 'api_key' | 'oauth' | 'models_json' | 'cli'; verification?: 'verified' | 'unchecked' | 'unconfirmed'; type?: string; state?: string; driver?: string; kind?: string;
  capabilities?: {modelSelection: boolean; modelRefresh: boolean; localModelDiscovery: boolean; nativeSessionList: 'unknown' | 'unsupported' | 'supported'}; plan?: string; custom?: boolean; estimated?: Estimated[]; checkedAt?: number;
  /** Why the provider's own model list could not be read last time, in the daemon's words (a key revoked since it was verified). */
  catalogError?: string;
  /** The key's 1Password reference, as typed, and why it could not be read last time, in the daemon's words. */
  reference?: string; referenceError?: string};
/** A provider as `models.listSettingsInventory().connectedProviders` lists it: stored credentials, custom providers, and the agent CLIs found on this Mac. */
export type Connected = {providerId: string; instanceId?: string; verification?: Credential['verification']; type: string; state?: string; name?: string; driver?: string; kind?: string; capabilities?: Credential['capabilities']; estimated?: Estimated[]; checkedAt?: number; catalogError?: string;
  reference?: string; referenceError?: string};
export type Inventory = {subscriptionPlan?: string; connectedProviders?: Connected[]};

/** The order the agent CLIs show in. */
const CLI_ORDER = ['claude-code', 'openai-codex', 'cursor-cli', 'grok-cli', 'opencode-cli', 'muse-cli', 'droid-cli', 'fx-cli', 'pi-cli', 'kiro-cli', 'antigravity-cli', 'copilot-cli', 'gemini-cli'];
export const cliRank = (id: string) => (CLI_ORDER.includes(id) ? CLI_ORDER.indexOf(id) : CLI_ORDER.length);

export function providersOf(inventory: Inventory): Credential[] {
  const listed = (inventory.connectedProviders ?? []).map(({providerId, instanceId, type, state, name, driver, kind, capabilities, estimated, checkedAt, verification, catalogError, reference, referenceError}): Credential => ({
    id: instanceId ?? providerId,
    name: name?.trim() || providerName(providerId),
    method: type === 'cli' || type === 'oauth' || type === 'models_json' ? type : 'api_key',
    type: type === 'cli' ? 'subscription' : type,
    ...(state ? {state} : {}),
    ...(driver ? {driver} : {}),
    ...(kind ? {kind} : {}),
    ...(verification ? {verification} : {}),
    ...(capabilities ? {capabilities} : {}),
    ...(estimated ? {estimated} : {}),
    ...(checkedAt === undefined ? {} : {checkedAt}),
    ...(catalogError ? {catalogError} : {}),
    ...(reference ? {reference} : {}),
    ...(referenceError ? {referenceError} : {}),
    ...(type === 'models_json' ? {custom: true} : {}),
    ...(providerId === HOSTED && inventory.subscriptionPlan ? {plan: inventory.subscriptionPlan.charAt(0).toUpperCase() + inventory.subscriptionPlan.slice(1)} : {}),
  }));
  const isCustom = (each: Credential) => each.id === 'local-agent-cli';
  const clis = listed.filter(each => each.method === 'cli' && !isCustom(each)).sort((a, b) => cliRank(a.id) - cliRank(b.id));
  const others = listed.filter(each => each.method !== 'cli').sort((a, b) => a.name.localeCompare(b.name, undefined, {sensitivity: 'base'}));
  return [...clis, ...others, ...listed.filter(isCustom)];
}
export type Estimated = {name: string; contextWindow?: number; inputPrice?: number; outputPrice?: number};
export const HOSTED = 'aux';
const GATEWAYS = ['openrouter', 'vercel-ai-gateway', 'cloudflare-ai-gateway'];

export function providerDescription(provider: Credential): string {
  if (provider.state === 'auth-expired') return t('Reauthentication required');
  if (provider.id === HOSTED) return provider.plan ?? t('Free');
  // A key that could not be read from 1Password, or a list that could not be read, says why before anything a key was once
  // told: "verified" is not true of a revoked key.
  if (provider.referenceError) return provider.referenceError;
  if (provider.catalogError) return provider.catalogError.replace(/ Your existing models are unchanged\.$/, '');
  if (provider.reference && provider.kind !== 'local') return provider.verification === 'verified' ? t('1Password reference verified') : provider.verification === 'unconfirmed' ? t('1Password reference saved · connection unverified') : t('1Password reference saved');
  if (provider.verification === 'verified') return t('API key verified');
  if (provider.verification === 'unchecked') return t('API key saved');
  if (provider.verification === 'unconfirmed') return t('API key saved · connection unverified');
  return provider.kind === 'agent' || provider.kind === 'local' || provider.type === 'subscription' || provider.driver === 'ollama' || provider.driver === 'lm-studio' ? t('On this Mac') : t('API key');
}

// Grouped as the reader's language groups numbers.
const count = (value: number): string => value.toLocaleString();
/** A model's numbers borrowed from a similar one, as its line in the provider's models dialog says them; none when it has none. */
export function estimateOf(model: Omit<Estimated, 'name'>): string | undefined {
  const window = model.contextWindow !== undefined ? t('{1}-token context window', count(model.contextWindow)) : undefined;
  const prices = model.inputPrice !== undefined && model.outputPrice !== undefined ? t('{1} in and {2} out per million tokens', model.inputPrice, model.outputPrice) : undefined;
  return window || prices ? `${[window, prices].filter(Boolean).join(', ')}, ${window && prices ? 'both ' : ''}estimated` : undefined;
}
/** The one line under a provider's name: how it is connected, its agent CLI's version, and which of its models have borrowed
 * numbers (the numbers themselves are in its models dialog). */
export function providerFacts(provider: Credential, version?: string | null): string[] {
  const estimated = provider.estimated ?? [];
  return [providerDescription(provider), ...(version ? [t('Version {1}', version)] : []),
    ...(estimated.length === 1 ? [t('Estimated numbers for {1}', estimated[0]!.name)] : estimated.length ? [t('Estimated numbers for {1} models', estimated.length)] : [])];
}

export type CliRow = {providerId?: string; product?: string; state?: string; version?: string | null; off?: boolean; modelCatalogUnavailable?: boolean; message?: string; compatibility?: {status?: string; tested?: string | null; update?: string | null}; actions?: {kind?: string; label?: string; command?: string}[]};
export type CliStatus = {rows?: Record<string, CliRow>};
export const cliRowsOf = (status: CliStatus): Record<string, CliRow> => Object.fromEntries(Object.entries(status.rows ?? {}).map(([id, row]) => [row.providerId ?? id, row]));

export type ProviderAction = 'set-models' | 'find-sessions' | 'reauthenticate' | 'edit' | 'delete' | 'disconnect';
/** The options a provider's menu has, by how it is connected. */
export function providerActions(provider: Credential): ProviderAction[] {
  // Every coding agent's sessions can continue in Aux (Continue in Aux, the sheet that reads every tool's store).
  if (provider.method === 'cli') return ['find-sessions', 'disconnect'];
  return [
    ...(GATEWAYS.includes(provider.id) || provider.id === HOSTED ? (['set-models'] as const) : []),
    ...(provider.method === 'oauth' && provider.id !== HOSTED ? (['reauthenticate'] as const) : []),
    ...(provider.method === 'api_key' || provider.custom ? (['edit'] as const) : []),
    provider.custom ? 'delete' : 'disconnect',
  ];
}
export const canRefresh = (provider: Credential): boolean => provider.capabilities?.modelRefresh ?? (provider.id !== HOSTED && provider.driver !== 'ollama' && provider.driver !== 'lm-studio');
export const removal = (provider: Credential) =>
  provider.custom
    ? {title: t('Delete {1}?', provider.name), action: t('Delete'), procedure: 'models.removeCustomProviderConfig', failure: t('Failed to delete provider')}
    : {title: t('Are you sure you want to disconnect {1}?', provider.name), action: t('Disconnect'), procedure: 'models.removeCredential', failure: t('Failed to disconnect provider')};
export const REMOVAL_DESCRIPTION = t('Existing chats keep their selected model. Reconnect this provider or choose another model to continue those chats.');

/** "Refresh models", then when it was last checked. */
export function refreshLabel(checkedAt: number | undefined, now: number): string {
  if (checkedAt === undefined) return t('Refresh models');
  const minutes = Math.floor((now - checkedAt) / 60_000);
  return minutes < 1 ? t('Refresh models · checked just now') : t('Refresh models · checked {1} min ago', minutes);
}

export type Usage = {fiveHour?: {usedPercent?: number}; weekly?: {usedPercent?: number}; monthly?: {usedPercent?: number}};
const WINDOWS = [
  ['fiveHour', t('Five-hour')],
  ['weekly', t('Weekly')],
  ['monthly', t('Monthly')],
] as const;
const left = (usedPercent: number | undefined): string => (usedPercent === undefined ? t('Not available') : `${Math.min(100, Math.max(0, Math.round(100 - usedPercent)))}% left`);
/** The windows a provider reports, each with what is left of it; the control itself shows the weekly one, else the first. */
export function usageLines(usage: Usage | undefined): {label: string; text: string}[] {
  return WINDOWS.filter(([key]) => usage?.[key] !== undefined).map(([key, label]) => ({label, text: left(usage![key]!.usedPercent)}));
}
export const usageSummary = (usage: Usage | undefined): string | undefined => (usageLines(usage).find(line => line.label === t('Weekly')) ?? usageLines(usage)[0])?.text;

// ---- A gateway's models (3)

const CAPITALS = ['ai', 'aws', 'cf', 'gpt', 'ibm', 'mcp', 'xai'];
const DEEPER = ['workers-ai', 'groq', 'fireworks'];
const titled = (part: string): string => (part === 'workers-ai' ? t('Workers AI') : CAPITALS.includes(part.toLowerCase()) ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1));
/** The vendor heading a model id goes under. */
export function vendorOf(modelId: string): string {
  const parts = modelId.split('/');
  if (parts.length < 2) return t('Other');
  return DEEPER.includes(parts[0]!.toLowerCase()) && parts.length > 2 ? `${titled(parts[0]!)} / ${titled(parts[1]!)}` : titled(parts[0]!);
}
/** Toggling a model keeps the order chosen; the last one cannot be removed. */
export function toggledModel(chosen: readonly string[], modelId: string): {next: string[]} | {refusal: string} {
  if (!chosen.includes(modelId)) return {next: [...chosen, modelId]};
  return chosen.length === 1 ? {refusal: t('Keep at least one model. Disconnect the provider to turn it off.')} : {next: chosen.filter(each => each !== modelId)};
}

// ---- Models (4)

export type Choice = {provider: string; modelId: string; thinkingLevel?: string; fastMode?: boolean};
/** A row of `models.listAvailable` or `models.listAvailableImages`: one flat list, in each provider's own order (newest first). */
export type Available = AvailableModel;

const PROVIDER_ORDER = ['anthropic', 'claude-code', 'openai', 'openai-codex', 'vercel-ai-gateway', 'cloudflare-ai-gateway', 'opencode-go', 'opencode', 'google', 'github-copilot', 'xai', 'minimax', 'xiaomi', 'xiaomi-token-plan-cn', 'xiaomi-token-plan-ams', 'xiaomi-token-plan-sgp', 'aux'];
/** Retired models and what took their place. Data that ages with every release: it belongs with the daemon's catalog (an open question there). */
const RETIRED_HOSTED: Record<string, string> = {
  'claude-fable-5': 'claude-fable-5-1',
  'claude-opus-5': 'claude-opus-5-5', 'claude-opus-4-7': 'claude-opus-5-5', 'claude-opus-4-8': 'claude-opus-5-5',
  'claude-sonnet-4-6': 'claude-sonnet-5',
  'claude-haiku-4-5': 'claude-haiku-5-5', 'claude-haiku-4-5-20251001': 'claude-haiku-5-5',
  'gemini-3.1-pro-preview': 'gemini-4-argon',
  'gemini-3-flash-preview': 'gemini-3.8-flash', 'gemini-3.5-flash': 'gemini-3.8-flash', 'gemini-3.6-flash': 'gemini-3.8-flash', 'gemini-3.7-flash': 'gemini-3.8-flash',
  'gpt-5.4': 'gpt-6-luna', 'gpt-5.4-mini': 'gpt-6-luna', 'gpt-5.6-luna': 'gpt-6-luna',
  'gpt-5.5': 'gpt-6.1-sol', 'gpt-5.6-sol': 'gpt-6.1-sol', 'gpt-5.6-terra': 'gpt-6.1-sol', 'gpt-6-sol': 'gpt-6.1-sol',
  'glm-5.2': 'glm-5.3', 'kimi-k2.6': 'kimi-k2.7-code', 'grok-4.6': 'grok-4.7',
};
const RETIRED: Record<string, Record<string, string>> = {aux: RETIRED_HOSTED, anthropic: {'claude-sonnet-4-6': 'claude-sonnet-5'}, 'claude-code': {'claude-sonnet-4-6': 'claude-sonnet-5'}};

/**
 * The model a saved choice shows as: itself while it exists; else its replacement; else the newest of its
 * family from the same provider; else the first model in provider order. Nothing is written by this.
 */
export function shownChoice(saved: Choice | undefined | null, available: readonly Available[]): Choice | undefined {
  const has = (provider: string, modelId: string) => available.some(model => model.provider === provider && model.id === modelId);
  if (saved && has(saved.provider, saved.modelId)) return saved;
  const replacement = saved && RETIRED[saved.provider]?.[saved.modelId];
  if (saved && replacement && has(saved.provider, replacement)) return {...saved, modelId: replacement};
  const familyOf = (modelId: string) => modelId.replace(/[-.]?\d.*$/, '');
  // The reply lists each provider's models newest first, so the first of the family is its newest.
  const sameFamily = saved && available.find(model => model.provider === saved.provider && familyOf(model.id) === familyOf(saved.modelId));
  if (saved && sameFamily) return {...saved, modelId: sameFamily.id};
  const rank = (provider: string) => (PROVIDER_ORDER.includes(provider) ? PROVIDER_ORDER.indexOf(provider) : PROVIDER_ORDER.length);
  const first = [...available].sort((a, b) => rank(a.provider) - rank(b.provider))[0];
  return first && {provider: first.provider, modelId: first.id, thinkingLevel: saved?.thinkingLevel ?? PREFERRED_THINKING_LEVEL, fastMode: saved?.fastMode ?? false};
}
export const keyOf = (choice: Pick<Choice, 'provider' | 'modelId'>): string => `${choice.provider}/${choice.modelId}`;
/** Every model as an option of a select, its provider's name in the label; only those that take pictures where the field needs them. */
export type ModelOption = {value: string; label: string; model?: {name: string; provider: string; providerName: string; deprecated?: boolean}};
export function modelOptions(available: readonly Available[], needsImages = false): ModelOption[] {
  return available.filter(model => !needsImages || model.supportsVision === true).map(({id, name, provider, providerName: customName, deprecated}) => {
    const providerLabel = customName ?? providerName(provider);
    return {value: keyOf({provider, modelId: id}), label: `${name} · ${providerLabel}`, model: {name, provider, providerName: providerLabel, ...deprecated ? {deprecated} : {}}};
  });
}
/** A model field's new value: the saved one (fields this page does not know kept), its thinking and speed fitted to the chosen model when known. */
export function withChoice(saved: Partial<Choice> | undefined, key: string, available?: readonly Available[]): Choice {
  const picked = choiceOf(key);
  if (!available) return {...saved, thinkingLevel: saved?.thinkingLevel ?? PREFERRED_THINKING_LEVEL, fastMode: saved?.fastMode ?? false, ...picked};
  const previous = saved?.provider && saved.modelId ? available.find(model => model.provider === saved.provider && model.id === saved.modelId) : undefined;
  const next = available.find(model => model.provider === picked.provider && model.id === picked.modelId);
  const hadEffort = !previous || (previous.availableThinkingLevels?.length ?? 0) > 1;
  const wanted = hadEffort ? saved?.thinkingLevel : undefined;
  const levels = next?.availableThinkingLevels ?? [];
  const thinkingLevel = levels.length ? fitThinkingLevel(levels, wanted) : (wanted ?? PREFERRED_THINKING_LEVEL);
  return {...saved, thinkingLevel, fastMode: next?.supportsFastMode === true && (saved?.fastMode ?? false), ...picked};
}
export function effortOf(choice: Choice | undefined, available: readonly Available[]): {levels: string[]; level: string | undefined} {
  const levels = (choice && available.find(model => model.provider === choice.provider && model.id === choice.modelId)?.availableThinkingLevels) ?? [];
  return levels.length > 1 ? {levels, level: fitThinkingLevel(levels, choice?.thinkingLevel)} : {levels: [], level: undefined};
}
/** The Git writing model's effort: its supported levels when it has more than one, and the saved one fitted (or its lowest
 * non-off level when unset, matching quick-completion's minimal default). */
export function writerEffortOf(choice: Pick<Choice, 'provider' | 'modelId' | 'thinkingLevel'> | undefined, available: readonly Available[]): {levels: string[]; level: string | undefined} {
  const levels = (choice && available.find(model => model.provider === choice.provider && model.id === choice.modelId)?.availableThinkingLevels) ?? [];
  if (levels.length <= 1) return {levels: [], level: undefined};
  if (choice?.thinkingLevel !== undefined) return {levels, level: fitThinkingLevel(levels, choice.thinkingLevel)};
  return {levels, level: levels.find(level => level !== 'off') ?? levels[0]};
}
/** Switching the Git writing model preserves an explicitly chosen effort fitted to the new model, or leaves effort unset so
 * quick-completion uses its own minimal default. */
export function withWriterChoice(saved: Pick<Choice, 'provider' | 'modelId' | 'thinkingLevel'> | undefined, key: string, available: readonly Available[]): Pick<Choice, 'provider' | 'modelId' | 'thinkingLevel'> {
  const picked = choiceOf(key);
  if (!saved?.thinkingLevel) return picked;
  const previous = available.find(model => model.provider === saved.provider && model.id === saved.modelId);
  if (previous && (previous.availableThinkingLevels?.length ?? 0) <= 1) return picked;
  const levels = available.find(model => model.provider === picked.provider && model.id === picked.modelId)?.availableThinkingLevels ?? [];
  return levels.length > 1 ? {...picked, thinkingLevel: fitThinkingLevel(levels, saved.thinkingLevel)} : picked;
}
export const choiceOf = (key: string): Pick<Choice, 'provider' | 'modelId'> => ({provider: key.slice(0, key.indexOf('/')), modelId: key.slice(key.indexOf('/') + 1)});

// ---- Auto-compaction limit (5)

export type Compaction = {enabled?: boolean; reserveTokens?: number; keepRecentTokens?: number; thresholdPercent?: number; modelThresholdTokens?: Record<string, number>; background?: boolean};
export const DEFAULT_PERCENT = 85;
/** A typed percentage: a number, with or without %, rounded. */
export function typedPercent(typed: string): number | undefined {
  const value = Number(typed.trim().replace(/%$/, '').trim());
  return typed.trim() !== '' && Number.isFinite(value) ? Math.round(value) : undefined;
}
/** Typed tokens: 120000, 120k or 1.5m; commas, spaces and underscores ignored; rounded; above zero. */
export function typedTokens(typed: string): number | undefined {
  const [, digits, unit] = /^(\d*\.?\d+)([km]?)$/i.exec(typed.replace(/[,\s_]/g, '')) ?? [];
  const value = Math.round(Number(digits) * (unit?.toLowerCase() === 'k' ? 1_000 : unit?.toLowerCase() === 'm' ? 1_000_000 : 1));
  return digits !== undefined && value > 0 ? value : undefined;
}
export const shownTokens = count;
/** Each change is the whole setting with one part different. */
export const withPercent = (compaction: Compaction, thresholdPercent: number): Compaction => ({...compaction, thresholdPercent});
export const withModelLimit = (compaction: Compaction, key: string, tokens: number | undefined): Compaction => {
  const {[key]: _removed, ...others} = compaction.modelThresholdTokens ?? {};
  return {...compaction, modelThresholdTokens: tokens === undefined ? others : {...others, [key]: tokens}};
};
/** A model given its own limit starts at its context window times the default percentage. */
export const seededLimit = (contextWindow: number, compaction: Compaction): number => Math.round((contextWindow * (compaction.thresholdPercent ?? DEFAULT_PERCENT)) / 100);
