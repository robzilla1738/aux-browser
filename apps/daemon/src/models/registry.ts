// Models and providers, from the publisher's package (@earendil-works/pi-ai, the version the ledger
// confirms). Nothing here is imported when the daemon starts:
//   - the catalog (every provider's model list, about 0.9 MB of data) loads with the first call that
//     needs a model list;
//   - a provider's API client (the Anthropic, OpenAI, Google, Bedrock and Mistral SDKs) loads with the
//     first request sent through it: the package wraps each as a lazy API, and the bundle keeps each
//     as its own chunk.
import type {CreateModelsOptions, Model, MutableModels, Api} from '@earendil-works/pi-ai';
import {lazy} from '../lazy.ts';
import {createCatalogReader, type CatalogReadOptions} from './catalog-fetch.ts';

const loadBuiltins = lazy('model-catalog', () => import('@earendil-works/pi-ai/providers/all'));

export interface ModelCatalog {
  /** Providers that have a built-in model list. */
  providerIds: readonly string[];
  providerIdSet: ReadonlySet<string>;
  /** When the package's model data was generated (epoch ms), if it says. */
  generatedAt: number | undefined;
  /** A provider's built-in models; none for a provider the catalog does not know. */
  getBuiltinModels(providerId: string): Model<Api>[];
  getBuiltinModel(providerId: string, modelId: string): Model<Api> | undefined;
}

let catalog: ModelCatalog | undefined;
let fixed: Model<Api> | undefined;
/** A provider's static list with Aux's fixed entries in place of the package's (OpenRouter's Auto route). */
function withFixedEntries(providerId: string, models: Model<Api>[]): Model<Api>[] {
  if (providerId !== 'openrouter' || !fixed) return models;
  return models.map(model => model.id === fixed!.id ? fixed! : model);
}

export async function loadCatalog(): Promise<ModelCatalog> {
  if (catalog) return catalog;
  fixed = (await import('./rules.ts')).OPENROUTER_AUTO_MODEL as unknown as Model<Api>;
  const builtins = await loadBuiltins(), providerIds = Object.freeze(builtins.getBuiltinProviders() as string[]);
  return catalog = {
    providerIds, providerIdSet: new Set(providerIds), generatedAt: builtins.getBuiltinModelDataGeneratedAt(),
    getBuiltinModels: providerId => withFixedEntries(providerId, builtins.getBuiltinModels(providerId as never) as Model<Api>[]),
    getBuiltinModel: (providerId, modelId) => builtins.getBuiltinModel(providerId as never, modelId as never) as Model<Api> | undefined,
  };
}

/** The collection requests are sent through: every built-in provider, with the caller's credential store. */
export async function createModelRuntime(options?: CreateModelsOptions): Promise<MutableModels> {
  return (await loadBuiltins()).builtinModels(options);
}

/** What Aux's catalog module (vendor/aux-daemon/models/catalog.mjs) takes as `modelCatalog`. */
export async function catalogBindings(loaded: ModelCatalog) {
  const rules = await import('./rules.ts'), withCatalog = rules.catalogRules(loaded), read = createCatalogReader();
  return {
    CURSOR_SDK_PROVIDER: rules.CURSOR_SDK_PROVIDER, CURSOR_SDK_MODEL: rules.CURSOR_SDK_MODEL,
    GITHUB_COPILOT_PROVIDER_ID: rules.GITHUB_COPILOT_PROVIDER_ID, getClaudeCodeModels: withCatalog.getClaudeCodeModels, applyBuiltInModelOverrides: rules.applyBuiltInModelOverrides,
    getBuiltinModels: loaded.getBuiltinModels, isAiGatewayProvider: rules.isAiGatewayProvider, BUILT_IN_CATALOG_ALIASES: rules.BUILT_IN_CATALOG_ALIASES,
    STATIC_BUILT_IN_PROVIDER_IDS: rules.STATIC_BUILT_IN_PROVIDER_IDS, supportsRemoteModelCatalog: rules.supportsRemoteModelCatalog, deriveOpenAICodexModels: deriveOpenAICodexModelsPending,
    BUILT_IN_PROVIDER_IDS: rules.BUILT_IN_PROVIDER_IDS, BUILT_IN_PROVIDER_ID_SET: rules.BUILT_IN_PROVIDER_ID_SET, isUnsupportedProviderId: rules.isUnsupportedProviderId,
    isRecentModel: rules.isRecentModel, isOpenRouterCustomModelConfig: withCatalog.isOpenRouterCustomModelConfig, toModelInfo: rules.toModelInfo,
    sortModelsForProvider: rules.sortModelsForProvider, filterVisibleModelIdsForProvider: rules.filterVisibleModelIdsForProvider, GROK_COMPOSER_MODEL_ID: rules.GROK_COMPOSER_MODEL_ID,
    getOpenRouterCatalogModels: (_ids?: readonly string[], options?: CatalogReadOptions) => read('openrouter', rules.OPENROUTER_MODELS_JSON_DEFAULTS.baseUrl, loaded.getBuiltinModels('openrouter'), undefined, options), getGeneratedOpenRouterModelIds: withCatalog.getGeneratedOpenRouterModelIds, toModelsJsonModelConfig: rules.toModelsJsonModelConfig,
    OPENROUTER_MODEL_CONFIG_SOURCE_KEY: rules.OPENROUTER_MODEL_CONFIG_SOURCE_KEY, OPENROUTER_CATALOG_MODEL_SOURCE: rules.OPENROUTER_CATALOG_MODEL_SOURCE,
    OPENROUTER_MODELS_JSON_DEFAULTS: rules.OPENROUTER_MODELS_JSON_DEFAULTS, getAiGatewayProviderIds: rules.getAiGatewayProviderIds,
  };
}
/** Aux offers no in-app ChatGPT plan sign-in, so there is no separate plan catalog to add. */
const deriveOpenAICodexModelsPending = (models: unknown[]) => models;
/** None left to write: kept for the build record's count. */
export const CATALOG_BINDINGS_OPEN: readonly string[] = Object.freeze([]);
