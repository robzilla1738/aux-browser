import {t} from '../../strings/t.ts';
import {fitThinkingLevel} from '../../../../shared/thinking-level.ts';

export type ProjectModelPolicy = {preferred: {provider: string; modelId: string} | null; allowedProviders: string[]};
export type ModelChoice = {provider: string; modelId: string; thinkingLevel: string; fastMode: boolean};
/** SQLite stores an unselected model as an empty object. Only a complete pair identifies a model. */
export function hasModelId(model: Partial<Pick<ModelChoice, 'provider' | 'modelId'>> | null | undefined): model is Pick<ModelChoice, 'provider' | 'modelId'> {
  return typeof model?.provider === 'string' && !!model.provider.trim() && typeof model.modelId === 'string' && !!model.modelId.trim();
}

/** One row of `models.listAvailable`: the menus group the flat list by provider instance. A custom instance may
 * carry its saved provider name; built-in rows need no extra name. */
export type AvailableModel = {
  provider: string;
  /** Saved name for a custom provider instance. */
  providerName?: string;
  id: string;
  name: string;
  /** Shown on the closed model button. */
  shortName?: string;
  /** The levels this model takes, in order. */
  availableThinkingLevels?: string[];
  supportsFastMode?: boolean;
  /** OpenAI service tiers supported by this model when using the Responses API. */
  availableServiceTiers?: readonly ('auto' | 'default' | 'priority' | 'flex')[];
  supportsVision?: boolean;
  supportsTools?: boolean;
  steering?: 'native' | 'restart' | 'queue';
  contextWindow?: number;
  /** Notes on the model's state; one of type `model_fast_mode` says fast mode is cooling down or off. */
  diagnostics?: {type?: string; details?: {status?: string; retryAt?: string | number}}[];
  /** Where a model the provider listed came from; `provider-list` is one nothing describes, kept among the hidden models
   * until the person shows or stars it. A window or price borrowed from a similar model is given as estimated. */
  provenance?: {source?: string; estimatedContextWindow?: number; estimatedPrice?: {input: number; output: number}};
  /** models.dev marks it deprecated: the daemon lists it after the rest of its provider's and never picks it itself. */
  deprecated?: boolean;
};

/** Whether fast mode can be chosen now: cooling down until a time (when the daemon gives one), off, or free. */
export type FastModeState = {status: 'cooldown'; retryAt: Date | undefined} | {status: 'off'} | {status: 'free'};
export function fastModeState(model: AvailableModel | undefined): FastModeState {
  const details = model?.diagnostics?.find(entry => entry.type === 'model_fast_mode')?.details;
  if (details?.status === 'off') return {status: 'off'};
  if (details?.status !== 'cooldown') return {status: 'free'};
  const retryAt = details.retryAt === undefined ? undefined : new Date(details.retryAt);
  return {status: 'cooldown', retryAt: retryAt && !Number.isNaN(retryAt.getTime()) ? retryAt : undefined};
}

/** The models a host may offer: where it needs pictures, every model but one known not to take them (a model whose
 * support nobody describes, a local or custom one, stays: the person knows it), keeping the one in use. */
export const offeredModels = (available: readonly AvailableModel[], needsImages: boolean, current: ModelChoice | undefined): AvailableModel[] =>
  needsImages ? available.filter(model => model.supportsVision !== false || (model.provider === current?.provider && model.id === current.modelId)) : [...available];

const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  aux: 'Aux',
  anthropic: 'Anthropic',
  'claude-code': 'Claude',
  openai: 'OpenAI',
  'openai-codex': 'ChatGPT',
  'cursor-cli': 'Cursor',
  'cursor-sdk': 'Cursor SDK',
  'grok-cli': 'Grok Build',
  'opencode-cli': 'OpenCode CLI',
  'muse-cli': 'Muse Code',
  'droid-cli': 'Factory Droid',
  'fx-cli': 'fx',
  'pi-cli': 'Pi',
  'kiro-cli': 'Kiro CLI',
  'antigravity-cli': 'Antigravity CLI',
  'copilot-cli': 'GitHub Copilot CLI',
  'gemini-cli': 'Gemini CLI',
  'local-agent-cli': t('Custom agents'),
  meta: 'Meta',
  google: 'Google',
  'github-copilot': 'GitHub Copilot',
  xai: 'xAI',
  openrouter: 'OpenRouter',
  'vercel-ai-gateway': 'Vercel AI Gateway',
  'cloudflare-ai-gateway': 'Cloudflare AI Gateway',
  opencode: 'OpenCode Zen',
  'opencode-go': 'OpenCode Go',
  deepseek: 'DeepSeek',
  groq: 'Groq',
  mistral: 'Mistral',
  minimax: 'MiniMax',
  moonshotai: 'Moonshot',
  'kimi-coding': 'Kimi',
  zai: 'Z.ai',
  xiaomi: 'Xiaomi',
  'qwen-token-plan': 'Qwen',
  commandcode: 'Command Code',
};
export const providerName = (provider: string): string => PROVIDER_NAMES[provider] ?? provider;
/** A provider's name as the account shows it: the name given to a connection the person added (a custom provider's, such as
 * "Guest Ollama" for `ollama-<id>`), else the built-in one. */
export const providerLabel = (available: readonly AvailableModel[] | undefined, provider: string): string =>
  available?.find(model => model.provider === provider)?.providerName ?? providerName(provider);
export const isNamedCodexConnection = (id: string) => /^openai-codex-login-[\da-f]{12}$/.test(id);
export const changesCodexConnection = (prior: string, next: string) => prior !== next &&
  [prior, next].some(isNamedCodexConnection);

/** A newly chosen model keeps the thinking level where it has it, else fits it as the daemon does; fast mode only where it has one. */
export function chosenModel(available: readonly AvailableModel[], current: ModelChoice | undefined, provider: string, modelId: string): ModelChoice {
  const model = modelOf(available, {provider, modelId});
  return {provider, modelId, thinkingLevel: fitThinkingLevel(model?.availableThinkingLevels ?? [], current?.thinkingLevel), fastMode: model?.supportsFastMode === true && (current?.fastMode ?? false)};
}

export const modelOf = (available: readonly AvailableModel[] | undefined, choice: Pick<ModelChoice, 'provider' | 'modelId'> | undefined): AvailableModel | undefined =>
  choice && available?.find(model => model.provider === choice.provider && model.id === choice.modelId);

const isSameModel = (a: Pick<ModelChoice, 'provider' | 'modelId'>, b: Pick<ModelChoice, 'provider' | 'modelId'>): boolean => a.provider === b.provider && a.modelId === b.modelId;

/** The most models one message is sent to at once (the daemon's `sessions.compare` takes as many). Each runs a chat of its
 * own on the person's own keys or CLIs; the compare page scrolls its columns, and a narrow page shows them as tabs. */
export const MAX_COMPARED = 8;
/** The models a new chat's message goes to, with `model` added, or taken out when it is there: never fewer than one,
 * never more than MAX_COMPARED, in the order chosen. */
export function toggledCompare(chosen: readonly ModelChoice[], model: ModelChoice): ModelChoice[] {
  if (chosen.some(each => isSameModel(each, model))) return chosen.length > 1 ? chosen.filter(each => !isSameModel(each, model)) : [...chosen];
  return chosen.length < MAX_COMPARED ? [...chosen, model] : [...chosen];
}

/** New chats use their saved model, with its effort fitted to the model as the daemon runs it, while connected; then the
 * first model the account can use. */
export function newChatModel(available: readonly AvailableModel[] | undefined, saved: ModelChoice | undefined): ModelChoice | undefined {
  if (saved && !available) return saved;
  const model = saved && modelOf(available, saved);
  if (saved && model) return model.availableThinkingLevels?.length ? {...saved, thinkingLevel: fitThinkingLevel(model.availableThinkingLevels, saved.thinkingLevel)} : saved;
  const first = available?.[0];
  return first && {provider: first.provider, modelId: first.id, thinkingLevel: fitThinkingLevel(first.availableThinkingLevels ?? [], saved?.thinkingLevel), fastMode: false};
}

export function modelAllowed(policy: ProjectModelPolicy | undefined, model: {provider: string}) {
  return !policy?.allowedProviders.length || policy.allowedProviders.includes(model.provider);
}

export function projectModels(available: readonly AvailableModel[] | undefined, policy: ProjectModelPolicy | undefined) {
  return policy?.allowedProviders.length ? available?.filter(model => modelAllowed(policy, model)) : available;
}

export function projectModelChoice(available: readonly AvailableModel[] | undefined, saved: ModelChoice | undefined, policy: ProjectModelPolicy | undefined) {
  const allowed = projectModels(available, policy);
  if (!policy?.preferred) return newChatModel(allowed, saved);
  const model = modelOf(allowed, policy.preferred);
  if (allowed !== undefined && !model) return newChatModel(allowed, saved);
  return {...policy.preferred, thinkingLevel: fitThinkingLevel(model?.availableThinkingLevels ?? [], saved?.thinkingLevel), fastMode: false};
}

export const THINKING_WORDS: Readonly<Record<string, string>> = {off: t('Off'), minimal: t('Minimal'), low: t('Low'), medium: t('Medium'), high: t('High'), xhigh: t('Extra high'), max: t('Max'), ultra: t('Ultra')};
/** The thinking levels a model takes (none when it has fewer than two to choose from), and whether it has a fast mode. */
export function thinkingOf(available: readonly AvailableModel[] | undefined, current: ModelChoice | undefined): {levels: string[]; hasFastMode: boolean} {
  const model = modelOf(available, current);
  const levels = model?.availableThinkingLevels ?? [];
  return {levels: levels.length > 1 ? levels : [], hasFastMode: model?.supportsFastMode === true};
}

/** Starred, hidden and shown models, by `<provider>:<model id>`; shared by every model menu on every page. `shown` holds
 * the models the person brought into the menu from those hidden until asked (`isListedOnly`). */
export type ModelPreferences = {favorites: readonly string[]; hidden: readonly string[]; shown: readonly string[]};
export const PREFERENCES_KEY = 'aux.model-picker.v1';
export const NO_PREFERENCES: ModelPreferences = {favorites: [], hidden: [], shown: []};
/** A model the provider lists that nothing describes: offered, but among the hidden models until shown or starred. */
export const isListedOnly = (model: Pick<AvailableModel, 'provenance'>): boolean => model.provenance?.source === 'provider-list';

export const keyOf = (providerId: string, modelId: string) => `${providerId}:${modelId}`;

/** The saved preferences; anything unreadable reads as none. */
export function readPreferences(saved: string | null): ModelPreferences {
  try {
    const value = JSON.parse(saved ?? 'null') as Partial<ModelPreferences> | null;
    const keys = (list: unknown) => (Array.isArray(list) ? list.filter((key): key is string => typeof key === 'string') : []);
    return {favorites: keys(value?.favorites), hidden: keys(value?.hidden), shown: keys(value?.shown)};
  } catch {
    return NO_PREFERENCES;
  }
}

export function matchesModel(search: string, ...labels: string[]) {
  const needle = search.trim().toLocaleLowerCase();
  return labels.some(label => label.toLocaleLowerCase().includes(needle));
}

/** The menu's groups: a Favorites group, then providers with the chat's own first, favourites leading each; typing filters by model name across them all. Hidden models leave the lists, except the one in use, until shown. `chosen`: the models a message is compared across, each of which counts as in use. */
export function modelGroups(available: readonly AvailableModel[], search: string, current: ModelChoice | undefined, preferences: ModelPreferences, showsHidden: boolean, chosen?: readonly ModelChoice[]) {
  const inUse = chosen ?? (current ? [current] : []);
  const rows = available
    .filter(model => matchesModel(search, model.name, model.id, model.providerName ?? providerName(model.provider)))
    .map(model => {
      const key = keyOf(model.provider, model.id);
      const isFavourite = preferences.favorites.includes(key), isListed = isListedOnly(model);
      return {key, providerId: model.provider, providerName: model.providerName ?? providerName(model.provider), modelId: model.id, name: model.name, isFavourite, isListedOnly: isListed, isDeprecated: model.deprecated === true,
        isHidden: preferences.hidden.includes(key) || (isListed && !isFavourite && !preferences.shown.includes(key)), isCurrent: inUse.some(choice => isSameModel(choice, {provider: model.provider, modelId: model.id}))};
    });
  const shown = rows.filter(row => showsHidden || !row.isHidden || row.isCurrent);
  const favourites = shown.filter(row => row.isFavourite);
  const providers = [...new Set(shown.map(row => row.providerId))].sort((a, b) => shown.find(row => row.providerId === a)!.providerName.localeCompare(shown.find(row => row.providerId === b)!.providerName, undefined, {sensitivity: 'base'}));
  const ofProvider = (providerId: string) => shown.filter(row => row.providerId === providerId);
  return [
    ...(favourites.length ? [{title: t('Favorites'), providerId: undefined, rows: favourites}] : []),
    ...providers.map(providerId => ({title: ofProvider(providerId)[0]!.providerName, providerId, rows: [...ofProvider(providerId).filter(row => row.isFavourite), ...ofProvider(providerId).filter(row => !row.isFavourite)]})),
  ];
}

/** Whether any of these models is out of the menu until "Show hidden models": hidden by the person, or listed only. */
export const hasHiddenModels = (available: readonly AvailableModel[], preferences: ModelPreferences): boolean =>
  preferences.hidden.length > 0 || available.some(model => isListedOnly(model) && !preferences.favorites.includes(keyOf(model.provider, model.id)) && !preferences.shown.includes(keyOf(model.provider, model.id)));

/** The eye on a model's row: a hidden model is shown (a listed-only one by remembering it in `shown`), a shown one hidden. */
export function toggledVisibility(preferences: ModelPreferences, row: {key: string; isHidden: boolean; isListedOnly?: boolean}): ModelPreferences {
  const without = (list: readonly string[]) => list.filter(kept => kept !== row.key);
  if (row.isHidden) return {...preferences, hidden: without(preferences.hidden), shown: row.isListedOnly && !preferences.shown.includes(row.key) ? [...preferences.shown, row.key] : preferences.shown};
  return row.isListedOnly && preferences.shown.includes(row.key) ? {...preferences, shown: without(preferences.shown)} : toggled(preferences, 'hidden', row.key);
}

/** Starring or hiding a model: it is never both. */
export function toggled(preferences: ModelPreferences, list: 'favorites' | 'hidden', key: string): ModelPreferences {
  const other = list === 'favorites' ? 'hidden' : 'favorites';
  const has = preferences[list].includes(key);
  return {...preferences, [list]: has ? preferences[list].filter(kept => kept !== key) : [...preferences[list], key], [other]: has ? preferences[other] : preferences[other].filter(kept => kept !== key)} as ModelPreferences;
}

