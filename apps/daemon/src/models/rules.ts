import {getSupportedThinkingLevels, type Api, type Model} from '@earendil-works/pi-ai';
import data from './catalog-data.json' with {type: 'json'};
import {CURSOR_SDK_PROVIDER} from '../provider-cli/catalog.mjs';
import type {ModelCatalog} from './registry.ts';

export const GITHUB_COPILOT_PROVIDER_ID = 'github-copilot', GROK_COMPOSER_MODEL_ID = 'grok-composer-2.5-fast';
export const OPENROUTER_MODEL_CONFIG_SOURCE_KEY = 'auxSource', OPENROUTER_CATALOG_MODEL_SOURCE = 'openrouter_catalog';
export const OPENROUTER_MODELS_JSON_DEFAULTS = Object.freeze({api: 'openai-completions', baseUrl: 'https://openrouter.ai/api/v1'});
/** A sign-in provider whose static list is another provider's. */
export const BUILT_IN_CATALOG_ALIASES: Readonly<Record<string, string>> = Object.freeze({'claude-code': 'anthropic', 'meta-muse': 'meta'});
export const AI_GATEWAY_PROVIDER_IDS = Object.freeze(['vercel-ai-gateway', 'cloudflare-ai-gateway']);
export const LEGACY_AUX_MODEL_REDIRECTS: Readonly<Record<string, string>> = data.LEGACY_AUX_MODEL_REDIRECTS;
export const DEFAULT_MODEL_CATEGORIES = data.DEFAULT_MODEL_CATEGORIES, DEFAULT_MODEL_CATEGORY_CANDIDATES = data.DEFAULT_MODEL_CATEGORY_CANDIDATES;
export const STATIC_BUILT_IN_PROVIDER_IDS: readonly string[] = data.STATIC_BUILT_IN_PROVIDER_IDS, BUILT_IN_PROVIDER_IDS: readonly string[] = [...data.BUILT_IN_PROVIDER_IDS, CURSOR_SDK_PROVIDER];
export const BUILT_IN_PROVIDER_ID_SET: ReadonlySet<string> = new Set(BUILT_IN_PROVIDER_IDS);
export const MANAGED_PROVIDER_IDS: readonly string[] = data.MANAGED_PROVIDER_IDS, UNSUPPORTED_PROVIDER_IDS: readonly string[] = data.UNSUPPORTED_PROVIDER_IDS;
export const REMOTE_CATALOG_EXCLUDED_PROVIDER_IDS: readonly string[] = data.REMOTE_CATALOG_EXCLUDED_PROVIDER_IDS, ALWAYS_RECENT_MODELS: readonly string[] = data.ALWAYS_RECENT_MODELS;

export {CURSOR_SDK_PROVIDER};
export const CURSOR_SDK_MODEL: Model<Api> = {id: 'auto', name: 'Auto', provider: CURSOR_SDK_PROVIDER, api: 'aux-provider-cli',
  baseUrl: 'https://api2.cursor.sh', reasoning: false, input: ['text', 'image'], cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0},
  contextWindow: 200000, maxTokens: 32000};
export const getAiGatewayProviderIds = () => [...AI_GATEWAY_PROVIDER_IDS];
export const isAiGatewayProvider = (id: string) => AI_GATEWAY_PROVIDER_IDS.includes(id);
/** Not a provider the model lists show; `service:` keys are services' keys kept beside the providers' (`service:github`, live
 * folders' GitHub token). */
export const isUnsupportedProviderId = (id: string) => UNSUPPORTED_PROVIDER_IDS.includes(id) || id.startsWith('custom:') || id.startsWith('service:');
export const supportsRemoteModelCatalog = (id: string) => id !== CURSOR_SDK_PROVIDER && !REMOTE_CATALOG_EXCLUDED_PROVIDER_IDS.includes(id);
export const OPENROUTER_AUTO_MODEL = Object.freeze({id: 'openrouter/auto', name: 'Auto Router', api: 'openai-completions', provider: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1',
  reasoning: true, input: ['text', 'image'], cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}, contextWindow: 2_000_000, maxTokens: 131_072});
/** A retired model id's successor; ids the table does not name pass through. */
export const redirectModelId = (id: string) => LEGACY_AUX_MODEL_REDIRECTS[id] ?? id;

/** The SDK calls the nested Chat Completions reasoning format `openrouter`. Vercel also uses it for advertised efforts. */
export const hasVercelReasoningEffort = (model: Model<Api>): model is Model<'openai-completions'> & Required<Pick<Model<'openai-completions'>, 'compat' | 'thinkingLevelMap'>> => model.provider === 'vercel-ai-gateway'
  && model.api === 'openai-completions' && model.thinkingLevelMap?.off !== undefined
  && (model.compat as {thinkingFormat?: unknown} | undefined)?.thinkingFormat === 'openrouter';

/** Two corrections to the package's static data, as Aux's data. */
const MODEL_OVERRIDES: Readonly<Record<string, {levels: Record<string, string>; compat?: Record<string, unknown>}>> = {
  'claude-haiku-5-5': {levels: {xhigh: 'xhigh', max: 'max'}, compat: {forceAdaptiveThinking: true}},
  'claude-sonnet-5': {levels: {xhigh: 'xhigh'}},
};
export const applyBuiltInModelOverrides = <T extends {id: string; thinkingLevelMap?: Record<string, unknown>; compat?: unknown}>(models: readonly T[]): T[] => models.map(model => {
  const override = MODEL_OVERRIDES[model.id];
  if (!override) return model;
  return {...model, thinkingLevelMap: {...model.thinkingLevelMap, ...override.levels}, ...(override.compat ? {compat: {...(model.compat as object | undefined), ...override.compat}} : {})};
});

/** The UI's view of a model; `isCustom` only where the caller says (a built-in model's listing leaves it out). */
export function toModelInfo(model: Model<Api> & {supportsTools?: boolean; auxModelSource?: string; auxEstimated?: {contextWindow?: boolean; cost?: boolean}}, isCustom?: boolean) {
  const provenance = model.auxModelSource ? {availability: 'provider' as const, source: model.auxModelSource,
    ...(model.auxEstimated?.cost ? {estimatedPrice: {input: model.cost.input, output: model.cost.output}} : {}),
    ...(model.auxEstimated?.contextWindow ? {estimatedContextWindow: model.contextWindow} : {})} : undefined;
  const supportsFastMode = model.api === 'openai-responses';
  return {id: model.id, name: model.name, provider: model.provider, reasoning: model.reasoning, contextWindow: model.contextWindow, maxTokens: model.maxTokens,
    ...(model.provider === CURSOR_SDK_PROVIDER ? {providerName: 'Cursor SDK'} : {}),
    ...(typeof model.supportsTools === 'boolean' ? {supportsTools: model.supportsTools} : {}),
    availableThinkingLevels: getSupportedThinkingLevels(model), supportsFastMode,
    ...(supportsFastMode ? {availableServiceTiers: ['auto', 'default', 'priority', 'flex'] as const} : {}),
    supportsVision: model.input.includes('image'), ...(isCustom === undefined ? {} : {isCustom}),
    ...(provenance ? {provenance} : {})};
}

/** The entry written to models.json: what was there without the catalog's source mark, overlaid with the model. */
export function toModelsJsonModelConfig(model: Model<Api> & {headers?: Record<string, string>; supportsTools?: boolean}, existing: Record<string, unknown> = {}) {
  const {[OPENROUTER_MODEL_CONFIG_SOURCE_KEY]: _source, ...kept} = existing;
  return {...kept, ...(typeof model.supportsTools === 'boolean' ? {supportsTools: model.supportsTools} : {}), id: model.id, name: model.name, api: model.api, baseUrl: model.baseUrl, reasoning: model.reasoning, ...(model.thinkingLevelMap ? {thinkingLevelMap: model.thinkingLevelMap} : {}),
    input: model.input, cost: model.cost, contextWindow: model.contextWindow, maxTokens: model.maxTokens, ...(model.headers ? {headers: model.headers} : {}), ...(model.compat ? {compat: model.compat} : {})};
}

/** The rules that need the static lists. */
export function catalogRules(catalog: ModelCatalog) {
  const generatedOpenRouter = new Set(catalog.getBuiltinModels('openrouter').map(model => model.id));
  const getGeneratedOpenRouterModelIds = (extra?: Iterable<string>) => extra ? new Set([...generatedOpenRouter, ...extra]) : new Set(generatedOpenRouter);
  return {
    getBuiltinModels: catalog.getBuiltinModels,
    getClaudeCodeModels: () => catalog.getBuiltinModels('anthropic').map(model => ({...model, provider: 'claude-code'})),
    getGeneratedOpenRouterModelIds,
    isOpenRouterCustomModelConfig: (entry: {id?: string; [key: string]: unknown} | undefined, extra?: Iterable<string>) =>
      !!entry?.id && entry[OPENROUTER_MODEL_CONFIG_SOURCE_KEY] !== OPENROUTER_CATALOG_MODEL_SOURCE && !getGeneratedOpenRouterModelIds(extra).has(entry.id),
  };
}

// Ordering (4.4a). A model's bare id is its id after the last `/`, in lower case; versions compare as English with numeric
// order, so 5.10 comes after 5.9. Every list is newest first, and a custom model always passes a filter.
type Listed = {id: string; name?: string; isCustom?: boolean};
const bareId = (id: string) => id.slice(id.lastIndexOf('/') + 1).toLowerCase();
const collator = new Intl.Collator('en', {numeric: true, sensitivity: 'base'});
/** Newest first; a model with no version after every one with one. */
const newest = (a: string | undefined, b: string | undefined) => a === b ? 0 : a === undefined ? 1 : b === undefined ? -1 : collator.compare(b, a);
const atLeast = (version: string | undefined, floor: string) => version !== undefined && collator.compare(version, floor) >= 0;
const firstNumber = (text = '') => text.match(/\d+(?:\.\d+)*/)?.[0];
const prefixVersion = (prefix: string) => (id: string) => bareId(id).match(new RegExp(`^${prefix}-(\\d+(?:\\.\\d+)*)`))?.[1];

/** Anthropic: the first `N` or `N-N`/`N.N` of the bare id (a dash read as a dot; a date is not a minor version). */
const anthropicVersion = (id: string) => (match => match ? match[2] ? `${match[1]}.${match[2]}` : match[1] : undefined)(bareId(id).match(/(\d+)(?:[.-](\d{1,2})(?!\d))?/));
const ANTHROPIC_FAMILIES = ['fable', 'opus', 'sonnet', 'haiku'];
const anthropicFamily = (model: Listed) => ANTHROPIC_FAMILIES.find(family => bareId(model.id).includes(family) || (model.name ?? '').toLowerCase().includes(family));
const familyRank = (model: Listed) => (rank => rank < 0 ? ANTHROPIC_FAMILIES.length : rank)(ANTHROPIC_FAMILIES.indexOf(anthropicFamily(model) ?? ''));
const byAnthropic = (a: Listed, b: Listed) => newest(anthropicVersion(a.id), anthropicVersion(b.id)) || familyRank(a) - familyRank(b);
/** After sorting, only the newest of each family stays; every 4.6 model and every model of no known family stays too. */
function newestOfEachFamily<T extends Listed>(sorted: T[]): T[] {
  const seen = new Set<string>();
  return sorted.filter(model => {
    const family = anthropicFamily(model);
    if (!family || anthropicVersion(model.id) === '4.6' || model.isCustom) return true;
    if (seen.has(family)) return false;
    seen.add(family);
    return true;
  });
}

const gptVersion = prefixVersion('gpt'), geminiVersion = prefixVersion('gemini'), grokVersion = prefixVersion('grok');
const VARIANTS = ['astra', 'sol', 'terra', 'luna', '', 'pro', 'mini'];
const variantRank = (id: string) => (parts => (found => found < 0 ? VARIANTS.indexOf('') : found)(VARIANTS.findIndex(variant => variant && parts.includes(variant))))(bareId(id).split('-'));
const byOpenAI = (a: Listed, b: Listed) => Number(!bareId(a.id).startsWith('gpt-')) - Number(!bareId(b.id).startsWith('gpt-')) || newest(gptVersion(a.id), gptVersion(b.id)) || variantRank(a.id) - variantRank(b.id);
const openAIKept = (floor: string) => (model: Listed) => atLeast(gptVersion(model.id), floor) || bareId(model.id) === 'gpt-5.3-codex-spark';
const byNameNumber = (a: Listed, b: Listed) => newest(firstNumber(a.name ?? a.id), firstNumber(b.name ?? b.id));
const AUX_FAMILIES = ['gpt', 'claude', 'gemini', 'grok'], AUX_RETIRED = ['claude-haiku-4-5', 'claude-opus-4-6', 'gemini-3.1-pro-preview', 'gpt-5.4', 'gpt-5.4-mini'];
const auxFamily = (id: string) => AUX_FAMILIES.find(family => bareId(id).startsWith(family));
const byAux = (a: Listed, b: Listed) => byNameNumber(a, b) || AUX_FAMILIES.indexOf(auxFamily(a.id)!) - AUX_FAMILIES.indexOf(auxFamily(b.id)!)
  || (auxFamily(a.id) === 'gpt' && auxFamily(b.id) === 'gpt' ? byOpenAI(a, b) : auxFamily(a.id) === 'claude' && auxFamily(b.id) === 'claude' ? byAnthropic(a, b) : 0);

/** Each provider's policy: which models are kept, their order, and what happens after sorting. */
const POLICIES: Readonly<Record<string, {kept?: (model: Listed) => boolean; order: (a: Listed, b: Listed) => number; after?: <T extends Listed>(sorted: T[]) => T[]}>> = {
  anthropic: {order: byAnthropic, after: newestOfEachFamily},
  'claude-code': {kept: model => bareId(model.id) !== 'claude-sonnet-4-6', order: byAnthropic, after: newestOfEachFamily},
  openai: {kept: openAIKept('5.4'), order: byOpenAI},
  'openai-codex': {kept: openAIKept('5.5'), order: byOpenAI},
  google: {kept: model => atLeast(geminiVersion(model.id), '3.1') || bareId(model.id).startsWith('gemini-') && (model.name ?? '').endsWith(' Latest'),
    order: (a, b) => newest(geminiVersion(a.id), geminiVersion(b.id))},
  xai: {kept: model => atLeast(grokVersion(model.id), '4.5'), order: (a, b) => newest(grokVersion(a.id), grokVersion(b.id))},
  aux: {kept: model => !!auxFamily(model.id) && !AUX_RETIRED.includes(bareId(model.id)), order: byAux},
};
const policyOf = (provider: string) => POLICIES[provider] ?? {order: byNameNumber};
const keeps = (provider: string) => (model: Listed) => model.isCustom === true || (policyOf(provider).kept?.(model) ?? true);

/** The "Kept" rule alone, on ids (a model's name is its id here). */
export const filterVisibleModelIdsForProvider = (provider: string, ids: readonly string[]) => ids.filter(id => keeps(provider)({id, name: id}));
/** Keep every model in a connected provider's inventory, in the provider's usual display order. */
export const orderProviderModels = <T extends Listed>(provider: string, models: readonly T[]) => models.toSorted(policyOf(provider).order);
/** A provider's models filtered and ordered by its policy, newest first. */
export function sortModelsForProvider<T extends Listed>(provider: string, models: readonly T[]): T[] {
  const policy = policyOf(provider), sorted = models.filter(keeps(provider)).toSorted(policy.order);
  return policy.after ? policy.after(sorted) : sorted;
}
/** One of the always-recent routes, or released within 365 days: by a date in its id, else by the release index. */
export function isRecentModel(model: {provider: string; id: string}, index: ReadonlyMap<string, number>, now = Date.now()): boolean {
  if (ALWAYS_RECENT_MODELS.includes(`${model.provider}:${model.id}`)) return true;
  const dated = model.id.match(/(20\d\d)(\d\d)(\d\d)/);
  const released = dated ? Date.UTC(Number(dated[1]), Number(dated[2]) - 1, Number(dated[3])) : index.get(`${model.provider}:${model.id}`) ?? index.get(model.id);
  // A date after today is not a release yet (today's list leaves out an id dated after the clock).
  return released !== undefined && now >= released && now - released <= 365 * 86_400_000;
}
