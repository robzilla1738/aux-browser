import type {Api, Model, MutableModels, SimpleStreamOptions} from '@earendil-works/pi-ai';
import {createHash} from 'node:crypto';
import {readFileSync, statSync} from 'node:fs';
import {mkdir, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {isOwnNetworkHost as ownNetworkHost} from '../net/own-network.ts';
import {TRPCError} from '@trpc/server';
import {createModelCatalogMethods, liveProviderModels, SECURE_CREDENTIALS_FORMAT, secureCredentialBackend, secureModelsFile} from '../aux-modules.ts';
import {FileJsonStoreBackend} from '../data/json-file.ts';
import {isSecretNotSaved} from '../errors.ts';
import {catalogBindings, createModelRuntime, loadCatalog} from './registry.ts';
import * as rules from './rules.ts';
import {COMMAND_CODE, COMMAND_CODE_BASE_URL, COMMAND_CODE_MESSAGES_BASE, createCatalogReader, defaultMaxTokens, discoveryProblem, type CatalogReadOptions} from './catalog-fetch.ts';
import {checkApiKey, KEY_CHECKS} from '../../../../vendor/aux-daemon/models/api-key-check.mjs';
import {bundledDescriptions, createModelsDevCatalog, modelsDevId} from '../../../../vendor/aux-daemon/models/models-dev.mjs';
import {providerInstance, type ProviderRow} from './provider-instances.ts';
import {HOSTED_PROVIDER} from './quick-model.ts';
import {chats, isDeprecated, preferredCliModels, preferredModels, type PublicFacts} from './default-model.ts';
import {chosenImageModel, describedImageModels, IMAGE_PROVIDER_IDS, OPENROUTER_IMAGE_MODELS, openRouterImageModels, readImageList, VERCEL_BASE, vercelImageModels, type ImageFacts, type ImageModel} from './image-models.ts';
import {holdsReference, SecretReferenceError, type SecretReferences} from '../secret-references.ts';
import {anthropicCacheOptions} from './anthropic-cache.ts';
import {gatewayCacheOptions} from './gateway-cache.ts';
import {computerToolsetOptions, toolImageDetailOptions} from './image-detail.ts';
import {fitThinkingLevel} from '../../../shared/thinking-level.ts';
import {createUsageConfigStore, resolveModelAlias} from './usage-config.ts';
import {streamWithCredentials} from './rate-limits.ts';

type Json = Record<string, unknown>;
type ModelConfig = {id: string; [key: string]: unknown};
type ProviderConfig = {models?: ModelConfig[]; apiKey?: string; headers?: Record<string, string>; api?: string; baseUrl?: string; modelOverrides?: Record<string, Json>; [key: string]: unknown};
type ModelsFile = {providers: Record<string, ProviderConfig>; auxSecrets?: {format: string; revision: number}};
export type KeychainItem = {read(): string | null; write(json: string): void; warn(text: string): void};
/** No Keychain: a daemon outside Aux, whose credentials.json and models.json stay plain. */
export const PLAIN_KEYS = 'plain';
export type Credential = {type: 'api_key'; key: string; accountId?: string; gatewayId?: string; verification?: 'verified' | 'unconfirmed' | 'unchecked'} | {type: 'oauth'; state?: string; [key: string]: unknown};
export type Selection = {provider: string; modelId: string; thinkingLevel: string; fastMode?: boolean};
/** `deprecated`: models.dev marks it so (default-model.ts `isDeprecated`). */
type ModelInfo = ReturnType<typeof rules.toModelInfo> & {deprecated?: true};
type SettingsStore = {get(key: string): unknown; set(key: string, update: (value: unknown) => unknown): unknown; setAsync(key: string, update: (value: unknown) => unknown): Promise<unknown>};
/** The local agent CLIs' hooks on the model manager (entry-hooks.md B3, B4a). */
/** What models.dev says of a local agent CLI's `vendor/model` id, under the vendor's models.dev id. */
const cliFacts = (described: Record<string, Record<string, PublicFacts>>) => (id: string) => {
  const slash = id.indexOf('/');
  return slash > 0 ? described[modelsDevId(id.slice(0, slash))]?.[id.slice(slash + 1)] : undefined;
};
/** `models` without what no chat runs on, a deprecated one marked and after the rest of its provider's (each provider
 * where it first comes). `factsOf` is what models.dev says of a model, or undefined where it isn't asked. */
function listed<T extends {provider: string; id: string}>(models: readonly T[], factsOf: (model: T) => PublicFacts | undefined): (T & {deprecated?: true})[] {
  const kept = models.filter(model => chats(factsOf(model))).map(model => isDeprecated(factsOf(model)) ? {...model, deprecated: true as const} : model as T & {deprecated?: true});
  return [...new Set(kept.map(model => model.provider))].flatMap(provider => {
    const own = kept.filter(model => model.provider === provider);
    return [...own.filter(model => !model.deprecated), ...own.filter(model => model.deprecated)];
  });
}
type ProviderCli = {owns(id: string): boolean; decorateModels(list: ModelInfo[], accountId?: number, notify?: () => void): ModelInfo[]; decorateInventory(value: Json, accountId: number, notify?: () => void): Json;
  resolveModel(modelId: string, provider: string): Promise<{model: Model<Api>; apiKey: string} | undefined>;
  /** Replaces `stream` and `streamSimple` on `runtime` so a call for `api: aux-provider-cli` goes to the CLI; answers `runtime`. */
  wrapRuntime?(runtime: CliRuntime, createStream: unknown): CliRuntime;
  /** The detection rows and the turned-off set; the call also starts a background detection. */
  inventoryKey?(): string;
  /** Every CLI provider id the module knows. */
  providerIds?(): string[];
  /** A selection of a custom agent that was removed. */
  isRemovedModel?(providerId: string, modelId: string): boolean;};
type CliRuntime = {stream(...args: Parameters<MutableModels['streamSimple']>): unknown; streamSimple(...args: Parameters<MutableModels['streamSimple']>): unknown};
/** A model ready for the provider layer: the model (its headers' values resolved) and the key it is sent with. */
export interface ResolvedModel {
  model: Model<Api>;
  apiKey?: string | undefined;
}

type ApiStream = {streamSimple(...args: Parameters<MutableModels['streamSimple']>): ReturnType<MutableModels['streamSimple']>};
/** Anthropic models behind Chat Completions gateways and routers need Anthropic's explicit breakpoints; pi-ai only
 * auto-detects OpenRouter. An explicit model/provider compat value (including an opt-out) still wins. */
const isAnthropicModelId = (id: string) => /^(?:(?:[a-z]{2}\.)?anthropic[/.]|claude-)/i.test(id);
const withAnthropicCacheControl = (model: Model<Api>): Model<Api> => {
  if (model.api !== 'openai-completions' || !isAnthropicModelId(model.id)) return model;
  const compat = (model as unknown as {compat?: Record<string, unknown>}).compat;
  if (compat && Object.hasOwn(compat, 'cacheControlFormat')) return model;
  return {...model, compat: {...compat, cacheControlFormat: 'anthropic'}};
};
const API_STREAMS: Readonly<Record<string, () => Promise<ApiStream>>> = {
  'openai-completions': async () => (await import('@earendil-works/pi-ai/api/openai-completions.lazy')).openAICompletionsApi() as ApiStream,
  'openai-responses': async () => (await import('@earendil-works/pi-ai/api/openai-responses.lazy')).openAIResponsesApi() as ApiStream,
  'azure-openai-responses': async () => (await import('@earendil-works/pi-ai/api/azure-openai-responses.lazy')).azureOpenAIResponsesApi() as ApiStream,
  'openai-codex-responses': async () => (await import('@earendil-works/pi-ai/api/openai-codex-responses.lazy')).openAICodexResponsesApi() as ApiStream,
  'anthropic-messages': async () => (await import('@earendil-works/pi-ai/api/anthropic-messages.lazy')).anthropicMessagesApi() as ApiStream,
  'bedrock-converse-stream': async () => (await import('@earendil-works/pi-ai/api/bedrock-converse-stream.lazy')).bedrockConverseStreamApi() as ApiStream,
  'google-generative-ai': async () => (await import('@earendil-works/pi-ai/api/google-generative-ai.lazy')).googleGenerativeAIApi() as ApiStream,
  'google-vertex': async () => (await import('@earendil-works/pi-ai/api/google-vertex.lazy')).googleVertexApi() as ApiStream,
  'mistral-conversations': async () => (await import('@earendil-works/pi-ai/api/mistral-conversations.lazy')).mistralConversationsApi() as ApiStream,
};

/** The APIs a custom provider may call without a key. */
const KEYLESS_APIS: ReadonlySet<string> = new Set(['openai-completions', 'openai-responses', 'anthropic-messages']);
const DEFAULT_WINDOW = 128_000, OLLAMA_WINDOW = 32_768;
const CATALOG_FRESH_MS = 6 * 60 * 60_000, CATALOG_RETRY_MS = 5 * 60_000;
const ZERO_COST = Object.freeze({input: 0, output: 0, cacheRead: 0, cacheWrite: 0});
/** `listedIds`: every id the provider's own list held, chat or not (provider-models.mjs `live`). */
type CachedProviderCatalog = {models: Model<Api>[]; visibleModelIds: string[]; checkedAt: number; listedIds?: string[]};

/** Auth-bearing fingerprint for a provider's credential (excludes verification status so verifying a key never wipes its catalog). */
function credentialFingerprint(credential: Credential): string {
  const {verification: _verification, ...auth} = credential as Credential & {verification?: unknown};
  return createHash('sha256').update(JSON.stringify(auth)).digest('hex');
}

/** Reads the account's persisted provider-discovered model cache (metadata only, never secrets). */
function readCachedProviderCatalogs(file: string): Map<string, CachedProviderCatalog> {
  const out = new Map<string, CachedProviderCatalog>();
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {version?: unknown; providers?: unknown} | null;
    if (parsed?.version !== 1 || !parsed.providers || typeof parsed.providers !== 'object' || Array.isArray(parsed.providers)) return out;
    for (const [providerId, entry] of Object.entries(parsed.providers as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object') continue;
      const {models, visibleModelIds, checkedAt, listedIds} = entry as Partial<CachedProviderCatalog>;
      if (!Array.isArray(models) || !models.length || !Array.isArray(visibleModelIds) || typeof checkedAt !== 'number' || !Number.isFinite(checkedAt)) continue;
      const validModels = models.filter((model): model is Model<Api> =>
        !!model && typeof model === 'object' && typeof model.id === 'string' && !!model.id && typeof model.api === 'string' && typeof model.provider === 'string');
      const validVisible = visibleModelIds.filter((id): id is string => typeof id === 'string' && !!id);
      const listed = Array.isArray(listedIds) ? listedIds.filter((id): id is string => typeof id === 'string' && !!id) : undefined;
      if (validModels.length && validVisible.length) out.set(providerId, {models: validModels, visibleModelIds: validVisible, checkedAt, ...(listed ? {listedIds: listed} : {})});
    }
  } catch {}
  return out;
}
const COMMAND_REFUSED = 'A key or header value cannot start with ! or $ here; edit models.json by hand to use a command or an environment variable.';

/** models.json may carry `//` comments and trailing commas (5.2): both go before parsing; a `//` inside a string stays. */
export function parseModelsJson(text: string): ModelsFile {
  const stripped = text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*/g, (match, string) => string ?? '').replace(/,(\s*[}\]])/g, '$1');
  const parsed = JSON.parse(stripped) as Partial<ModelsFile> | null;
  // The Keychain marker (5.1a) is kept, so the secrets it stands for are merged back.
  return {providers: parsed?.providers && typeof parsed.providers === 'object' ? parsed.providers : {}, ...parsed?.auxSecrets ? {auxSecrets: parsed.auxSecrets} : {}};
}

/** The account's models.json: read again whenever its size or modification time changes, replaced under its lock. With a
 * Keychain item (macOS, 5.1a) its secrets live there: merged back on each read, split out on each write, and a plain file
 * that holds any is sealed when it is read. A new or changed secret the Keychain refused is held by secure-models.mjs: the
 * file is still written without it, and the change then throws `AUX_SECRET_NOT_SAVED`. */
class ModelsJson {
  readonly #store: FileJsonStoreBackend<ModelsFile>;
  readonly #secure: {open(parsed: ModelsFile): {data: ModelsFile; rewrite: boolean}; seal(data: ModelsFile, disk: ModelsFile): {file: ModelsFile; notSaved?: Error}; retryDue(): boolean} | undefined;
  #seen = '';
  #value: ModelsFile = {providers: {}};
  constructor(file: string, write?: <R>(work: () => R) => R, writeAsync?: <R>(work: () => R | Promise<R>) => Promise<R>, noteUntracked?: () => void, keychain?: KeychainItem) {
    this.#store = new FileJsonStoreBackend<ModelsFile>(file, {providers: {}}, {parse: parseModelsJson, write, writeAsync, noteUntracked});
    this.#secure = keychain && secureModelsFile(keychain);
  }
  read(): ModelsFile {
    let stamp = 'none';
    try {
      const {size, mtimeMs} = statSync(this.#store.file);
      stamp = `${size}:${mtimeMs}`;
    } catch {}
    // Held secrets due to be offered again open the file whether or not it changed.
    if (stamp === this.#seen && !this.#secure?.retryDue()) return this.#value;
    const opened = this.#secure ? this.#secure.open(this.#store.read()) : {data: this.#store.read(), rewrite: false};
    [this.#value, this.#seen] = [opened.data, stamp];
    // A plain file with secrets, or held ones, is offered to the Keychain at once; one it refuses stays as it is.
    if (opened.rewrite) {
      try {
        this.change(() => {});
      } catch (error) {
        if (!isSecretNotSaved(error)) throw error;
      }
    }
    return this.#value;
  }
  #edited(raw: ModelsFile, edit: (providers: Record<string, ProviderConfig>) => void, refused: (error: Error) => void) {
    const secure = this.#secure, next = structuredClone(secure ? secure.open(raw).data : raw);
    next.providers ??= {};
    edit(next.providers);
    if (!secure) return next;
    const {file, notSaved} = secure.seal(next, raw);
    if (notSaved) refused(notSaved);
    return file;
  }
  change(edit: (providers: Record<string, ProviderConfig>) => void) {
    let notSaved: Error | undefined;
    this.#store.withLock(raw => ({result: undefined, next: this.#edited(raw, edit, error => void (notSaved = error))}));
    this.#seen = '';
    if (notSaved) throw notSaved;
  }
  async changeAsync(edit: (providers: Record<string, ProviderConfig>) => void) {
    let notSaved: Error | undefined;
    await this.#store.withLockAsync(raw => ({result: undefined, next: this.#edited(raw, edit, error => void (notSaved = error))}));
    this.#seen = '';
    if (notSaved) throw notSaved;
  }
  provider(id: string): ProviderConfig | undefined { return this.read().providers[id]; }
  listProviderModelIds() { return Object.keys(this.read().providers); }
  getProviderModelConfigs(id: string): ModelConfig[] { return (this.provider(id)?.models ?? []).filter(model => typeof model?.id === 'string'); }
  getProviderModelIds(id: string) { return this.getProviderModelConfigs(id).map(model => model.id); }
  setProviderModelConfigs(id: string, models: ModelConfig[], defaults: Json = {}) {
    this.change(providers => void (providers[id] = {...defaults, ...providers[id], models}));
  }
  async setProviderModelConfigsAsync(id: string, models: ModelConfig[], defaults: Json = {}) {
    await this.changeAsync(providers => void (providers[id] = {...defaults, ...providers[id], models}));
  }
}

/** A models.json change whose secret the Keychain refused is held and written without it (secure-models.mjs): the steps
 * after it run all the same. Answers that refusal for the caller to throw once they have; any other error is thrown. */
async function notSavedOf(change: Promise<void>): Promise<unknown> {
  try {
    await change;
    return undefined;
  } catch (error) {
    if (!isSecretNotSaved(error)) throw error;
    return error;
  }
}

function usableCredential(credential: Credential | undefined) {
  return credential?.type === 'api_key' ? !!credential.key : credential?.type === 'oauth' && (credential.state ?? 'active') === 'active';
}

/** The account's credentials.json (5.1): provider id → credential, mode 0600; sync is told after every change. With a
 * Keychain item (macOS, 5.1a) the map lives there and the file is its lock and marker: the item is read once per revision,
 * and a plain file moves to it on first use (Aux's secure-credentials.mjs). A change the Keychain refused is held there and
 * answered by every read; the change still tells its listeners, then throws `AUX_SECRET_NOT_SAVED`. */
class Credentials {
  readonly #store: FileJsonStoreBackend<Record<string, Credential>>;
  readonly #secure: {
    withLock<R>(fn: (data: Record<string, Credential>) => {result: R; next?: Record<string, Credential>}): R;
    withLockAsync<R>(fn: (data: Record<string, Credential>) => {result: R; next?: Record<string, Credential>} | Promise<{result: R; next?: Record<string, Credential>}>): Promise<R>;
    held(): Record<string, Credential> | undefined;
  } | undefined;
  readonly #changed: () => void;
  readonly #forget: ((value: string) => void) | undefined;
  #cache: {revision: unknown; data: Record<string, Credential>} | undefined;
  #migrated = false;
  #seen = '';
  #data: Record<string, Credential> | undefined;
  constructor(file: string, changed: () => void, write?: <R>(work: () => R) => R, writeAsync?: <R>(work: () => R | Promise<R>) => Promise<R>, noteUntracked?: () => void, keychain?: KeychainItem, forget?: (value: string) => void) {
    this.#store = new FileJsonStoreBackend<Record<string, Credential>>(file, {}, {mode: 0o600, write, writeAsync, noteUntracked});
    this.#secure = keychain && secureCredentialBackend(this.#store, keychain);
    this.#changed = changed;
    this.#forget = forget;
  }
  getAll(): Record<string, Credential> {
    const stamp = () => {
      try {
        const {size, mtimeMs} = statSync(this.#store.file);
        return `${size}:${mtimeMs}`;
      } catch {
        return 'none';
      }
    };
    const held = this.#secure?.held();
    if (held) return held;
    const before = stamp();
    if (this.#data && this.#seen === before) return this.#data;
    const raw = this.#store.read() as Record<string, unknown>;
    let data: Record<string, Credential>;
    if (!this.#secure) data = raw as Record<string, Credential>;
    else {
      const sealed = raw.format === SECURE_CREDENTIALS_FORMAT;
      if (sealed ? this.#cache?.revision === raw.revision : this.#migrated || !Object.keys(raw).length) data = sealed ? this.#cache!.data : raw as Record<string, Credential>;
      else {
        this.#migrated = true;
        data = this.#secure.withLock(current => ({result: current}));
        const now = this.#store.read() as Record<string, unknown>;
        this.#cache = now.format === SECURE_CREDENTIALS_FORMAT ? {revision: now.revision, data} : undefined;
      }
    }
    [this.#data, this.#seen] = [data, stamp()];
    return data;
  }
  get(id: string): Credential | undefined {
    const all = this.getAll();
    return Object.hasOwn(all, id) ? all[id] : undefined;
  }
  has(id: string) { return this.get(id) !== undefined; }
  list() { return Object.keys(this.getAll()); }
  /** Whether the provider has a credential it can use: a key, or a sign-in not paused or revoked. */
  hasAuth(id: string) {
    return usableCredential(this.get(id));
  }
  getState(id: string) {
    const credential = this.get(id);
    // A provider with no credential reads `active`, as today's subscription usage answers it (procedure-runs.json).
    return credential?.type === 'oauth' ? credential.state ?? 'active' : 'active';
  }
  set(id: string, credential: Credential) { this.#edit(all => void (all[id] = credential)); }
  async setAsync(id: string, credential: Credential) { await this.#editAsync(all => void (all[id] = credential)); }
  replaceApiKeys(keys: Record<string, Credential>) {
    this.#edit(all => {
      for (const [id, credential] of Object.entries(all)) if (credential.type === 'api_key') delete all[id];
      for (const [id, credential] of Object.entries(keys)) if (!Object.hasOwn(all, id)) all[id] = credential;
    });
  }
  async replaceApiKeysAsync(keys: Record<string, Credential>) {
    await this.#editAsync(all => {
      for (const [id, credential] of Object.entries(all)) if (credential.type === 'api_key') delete all[id];
      for (const [id, credential] of Object.entries(keys)) if (!Object.hasOwn(all, id)) all[id] = credential;
    });
  }
  setState(id: string, state: string) { this.#edit(all => { if (all[id]?.type === 'oauth') all[id] = {...all[id], state}; }); }
  async setStateAsync(id: string, state: string) { await this.#editAsync(all => { if (all[id]?.type === 'oauth') all[id] = {...all[id], state}; }); }
  remove(id: string) { if (this.has(id)) this.#edit(all => void delete all[id]); }
  async removeAsync(id: string) { if (this.has(id)) await this.#editAsync(all => void delete all[id]); }
  #invalidate() {
    this.#cache = undefined;
    this.#data = undefined;
    this.#seen = '';
  }
  /** The locked change; `removed` gets the keys it replaced or removed, for their 1Password values to be forgotten. */
  #mutation(change: (all: Record<string, Credential>) => void, removed: string[]) {
    return (raw: Record<string, Credential>) => {
      const next = {...raw};
      change(next);
      removed.length = 0;
      for (const [id, before] of Object.entries(raw)) {
        if (before?.type !== 'api_key') continue;
        const after = Object.hasOwn(next, id) ? next[id] : undefined;
        if (after?.type !== 'api_key' || after.key !== before.key) removed.push(before.key);
      }
      return {result: undefined, next};
    };
  }
  /** A change the Keychain refused still holds (secure-credentials.mjs): its listeners are told, then it throws. The keys it
   * replaced are kept here, from the change itself; the error carries none of them. */
  #edit(change: (all: Record<string, Credential>) => void) {
    this.#invalidate();
    const removed: string[] = [];
    let notSaved: unknown;
    try {
      (this.#secure ?? this.#store).withLock(this.#mutation(change, removed));
    } catch (error) {
      if (!isSecretNotSaved(error)) throw error;
      notSaved = error;
    }
    this.#told(removed);
    if (notSaved) throw notSaved;
  }
  async #editAsync(change: (all: Record<string, Credential>) => void) {
    this.#invalidate();
    const removed: string[] = [];
    let notSaved: unknown;
    try {
      await (this.#secure ?? this.#store).withLockAsync(this.#mutation(change, removed));
    } catch (error) {
      if (!isSecretNotSaved(error)) throw error;
      notSaved = error;
    }
    this.#told(removed);
    if (notSaved) throw notSaved;
  }
  /** After a change, a held one too: reads start again, replaced 1Password values are forgotten, and listeners are told. */
  #told(removed: string[]) {
    this.#invalidate();
    for (const key of removed) this.#forget?.(key);
    this.#changed();
  }
}

/** A value the daemon writes into models.json that starts with `!` or `$` is refused, unless it is the one already there. */
function refuseCommands(next: ProviderConfig, previous: ProviderConfig | undefined) {
  const check = (value: unknown, kept: unknown) => {
    if (typeof value === 'string' && /^[!$]/.test(value) && value !== kept) throw new TRPCError({code: 'BAD_REQUEST', message: COMMAND_REFUSED});
  };
  const headers = (own?: Record<string, string>, kept?: Record<string, string>) => Object.entries(own ?? {}).forEach(([name, value]) => check(value, kept?.[name]));
  check(next.apiKey, previous?.apiKey);
  headers(next.headers, previous?.headers);
  for (const model of next.models ?? []) headers(model.headers as Record<string, string>, previous?.models?.find(entry => entry.id === model.id)?.headers as Record<string, string>);
}

/** Preserve a provider's exact ID while it is available. A legacy redirect applies only after that ID disappears. */
function selectedModel<T extends {provider: string; id: string}>(models: readonly T[], provider: string, id: string) {
  const match = (wanted: string) => models.find(model => model.provider === provider && model.id === wanted);
  return match(id) ?? (rules.redirectModelId(id) === id ? undefined : match(rules.redirectModelId(id)));
}
const isGateway = (id: string) => id === 'openrouter' || rules.isAiGatewayProvider(id);

const isOllama = (providerId: string, baseUrl: string | undefined, driver: unknown) => driver === 'ollama' || providerId === 'ollama' || /:11434(\/|$)/.test(baseUrl ?? '');
/** A server the person runs (Ollama, LM Studio, or another OpenAI-compatible one they connected as a local server). */
const isLocalServer = (providerId: string, baseUrl: string | undefined, driver: unknown) => isOllama(providerId, baseUrl, driver) || driver === 'lm-studio' || providerId === 'lm-studio';
/** An id a custom provider cannot take: a built-in provider's, a gateway's, or one Aux does not support. models.json may
 * still adjust a built-in provider under its id (5.2); the list of custom providers leaves those out. */
export const isReservedProviderId = (id: string) => id === 'openrouter' || id === COMMAND_CODE || rules.BUILT_IN_PROVIDER_ID_SET.has(id) || rules.isUnsupportedProviderId(id) || rules.isAiGatewayProvider(id);

/** The context length an Ollama server reports for a model (`POST /api/show`): the `num_ctx` its Modelfile sets, which is
 * what the server runs it with, else the length the model was built for. Undefined when the server can't say. */
export async function ollamaContextWindow(baseUrl: string, modelId: string, apiKey?: string): Promise<number | undefined> {
  try {
    const response = await fetch(`${baseUrl.replace(/\/$/, '').replace(/\/v1$/, '')}/api/show`, {method: 'POST', headers: {'content-type': 'application/json', accept: 'application/json', ...apiKey ? {authorization: `Bearer ${apiKey}`} : {}},
      body: JSON.stringify({model: modelId}), redirect: 'error', signal: AbortSignal.timeout(2_000)});
    if (!response.ok) return undefined;
    const body = await response.json() as {parameters?: unknown; model_info?: Record<string, unknown>};
    const set = typeof body.parameters === 'string' ? Number(body.parameters.match(/^num_ctx\s+(\d+)/m)?.[1]) : NaN;
    const built = Object.entries(body.model_info ?? {}).find(([name]) => name.endsWith('.context_length'))?.[1];
    return [set, built].find((value): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0);
  } catch {
    return undefined;
  }
}

const positiveInteger = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
/** The context lengths an OpenAI-compatible local server reports for its models, by id: LM Studio's REST list
 * (`/api/v0/models`: the loaded length, else the model's maximum), then the OpenAI-style list, where vLLM says
 * `max_model_len`, llama.cpp `meta.n_ctx`/`n_ctx_train`, and others `context_length` or `context_window`. Empty when the
 * server says nothing. */
export async function compatibleContextWindows(baseUrl: string, apiKey?: string): Promise<Map<string, number>> {
  const base = baseUrl.replace(/\/$/, ''), headers = {accept: 'application/json', ...apiKey ? {authorization: `Bearer ${apiKey}`} : {}};
  const read = async (url: string) => {
    try {
      const response = await fetch(url, {headers, redirect: 'error', signal: AbortSignal.timeout(2_000)});
      return response.ok ? ((await response.json()) as {data?: unknown}).data : undefined;
    } catch {
      return undefined;
    }
  };
  const windows = new Map<string, number>();
  type Entry = {id?: unknown; loaded_context_length?: unknown; max_context_length?: unknown; max_model_len?: unknown; context_length?: unknown; context_window?: unknown; meta?: {n_ctx?: unknown; n_ctx_train?: unknown}};
  for (const [url, size] of [
    [`${base.replace(/\/v1$/, '')}/api/v0/models`, (entry: Entry) => positiveInteger(entry.loaded_context_length) ?? positiveInteger(entry.max_context_length)],
    [`${base}/models`, (entry: Entry) => positiveInteger(entry.max_model_len) ?? positiveInteger(entry.context_length) ?? positiveInteger(entry.context_window) ?? positiveInteger(entry.meta?.n_ctx) ?? positiveInteger(entry.meta?.n_ctx_train)],
  ] as const) {
    const data = await read(url);
    for (const entry of Array.isArray(data) ? data as Entry[] : []) {
      const found = size(entry);
      if (typeof entry.id === 'string' && found && !windows.has(entry.id)) windows.set(entry.id, found);
    }
  }
  return windows;
}

export interface ManagerOptions {
  modelsJsonPath(accountId: number): string;
  credentialsJsonPath(accountId: number): string;
  publicMetadataCachePath?: string;
  settings(accountId: number): SettingsStore;
  providerCli(): Promise<ProviderCli>;
  /** Tells sync the account's synced files changed (credentials.json rides the API keys switch). */
  credentialsChanged(accountId: number): void;
  /** `models:inventory-changed`, for the Models page. */
  inventoryChanged(accountId: number): void;
  /** `project:updated`: routing upkeep dropped a Project's preferred model. */
  projectUpdated?(accountId: number, projectId: string): void;
  /** Runs a `!command` a person wrote into models.json (10 s at most) and answers what it printed; the output is never logged. */
  runCommand(command: string): Promise<{exitCode: number | null; stdout: string}>;
  /** Admits each synchronous replace of models.json and credentials.json (the write boundary's `sync`). */
  write?: <R>(work: () => R) => R;
  /** Admits each runtime replace without holding the event loop (the write boundary's `awaited`). */
  writeAsync?: <R>(work: () => R | Promise<R>) => Promise<R>;
  /** The write boundary's `noteUntracked`, for either file's lock that could not be let go. */
  noteUntracked?: () => void;
  /** The account's Keychain item for its provider keys (`credentials`) or its custom provider secrets (`models`), on macOS
   * inside Aux (5.1a); `PLAIN_KEYS` elsewhere, chosen by the caller, where both files stay plain. */
  keychain: ((accountId: number, item: 'credentials' | 'models') => KeychainItem) | typeof PLAIN_KEYS;
  /** Reads a key or header value that holds a 1Password reference (5.4); without it such a value can't be used. */
  references?: Pick<SecretReferences, 'resolveValue' | 'peek'> & Partial<Pick<SecretReferences, 'forget' | 'clear'>> | undefined;
  logger?: {warn(message: string, fields?: object): void};
}

/** Every account's model manager, made on first use: `models(accountId)`. Loads the static catalog first. */
export async function createModelManagers(options: ManagerOptions) {
  const loaded = await loadCatalog(), catalog = await catalogBindings(loaded);
  const managers = new Map<number, ModelsManager>();
  const metadataCatalog = createModelsDevCatalog({...options.publicMetadataCachePath ? {file: options.publicMetadataCachePath} : {},
    onChange: () => { for (const accountId of managers.keys()) options.inventoryChanged(accountId); }});
  let collection: Promise<MutableModels> | undefined;
  const requests = () => collection ??= createModelRuntime();
  /** A call to the provider layer for a model that isn't a CLI's: a built-in provider through the request collection (its
   * own auth and quirks), any other (a custom provider from models.json) through its API kind's implementation. */
  const plainStream = async (...args: Parameters<MutableModels['streamSimple']>) => {
    const [model] = args;
    if (rules.BUILT_IN_PROVIDER_ID_SET.has(model.provider)) {
      const runtime = await requests();
      if (model.provider === 'openrouter' && model.api === 'openai-completions') {
        const [, context, options] = args;
        const {withReportedCost} = await import('./provider-cost.ts');
        return withReportedCost(model, fetch => runtime.streamSimple(model, context, {...options, fetch}), options?.fetch);
      }
      return runtime.streamSimple(...args);
    }
    const load = API_STREAMS[model.api];
    if (!load) throw new Error(`No provider API ${model.api} for ${model.provider}`);
    return (await load()).streamSimple(...args);
  };
  /** The model runtime, wrapped once by the CLI layer (B3 `wrapRuntime`): a CLI model's call, chat turns and quick calls
   * alike, reaches the CLI; every other goes to the provider layer. */
  let runtime: Promise<CliRuntime> | undefined;
  const modelRuntime = () => runtime ??= (async () => {
    const plain: CliRuntime = {stream: plainStream, streamSimple: plainStream}, cli = await options.providerCli();
    if (!cli.wrapRuntime) return plain;
    const {createAssistantMessageEventStream} = await import('@earendil-works/pi-ai');
    return cli.wrapRuntime(plain, createAssistantMessageEventStream);
  })();
  const {methods} = createModelCatalogMethods({modelCatalog: catalog}) as {methods: Record<string, (...args: never[]) => unknown>};

  class ModelsManager {
    readonly accountId: number;
    readonly modelsJson: ModelsJson & {getProviderModels(id: string, options?: {customOnly?: boolean; customModelIds?: Set<string>}): Model<Api>[]; configureProviderModels(id: string, models: Model<Api>[]): Model<Api>[]};
    readonly credentials: Credentials;
    readonly settings: SettingsStore;
    #providerCatalogs = new Map<string, CachedProviderCatalog>();
    #catalogChecks = new Map<string, number>();
    #catalogPending = new Map<string, {revision: number; work: Promise<void>}>();
    #providerRevisions = new Map<string, number>();
    #credentialFingerprints = new Map<string, string>();
    #providerCatalogsFile: string;
    #catalogSaveChain: Promise<void> = Promise.resolve();
    readonly #catalogErrors = new Map<string, string>();
    /** Each Ollama provider's model sizes as its server reported them, and until when they stand. */
    readonly #localWindows = new Map<string, {windows: Map<string, number>; until: number}>();
    #localSizing: Promise<void> | undefined;
    readonly remoteCatalog = {
      getModels: (provider: string, baseline: Model<Api>[], options: {catalogProviderId?: string} = {}) =>
        this.#providerCatalogs.get(options.catalogProviderId ?? provider)?.models.map(model => ({...model, provider})) ?? baseline,
      getVisibleModelIds: (provider: string, options: {catalogProviderId?: string} = {}) => this.#providerCatalogs.get(options.catalogProviderId ?? provider)?.visibleModelIds,
    };
    readonly openAICodexModelCatalog = {getCachedModelIds: (): Set<string> | undefined => undefined};
    // The catalog group, Aux's catalog.mjs, set on the prototype below.
    declare getBuiltInModels: (id: string) => Model<Api>[];
    declare listModelsJsonProviderModels: () => Model<Api>[];
    declare listRecentStaticBuiltInModels: (releases: Map<string, number>) => Model<Api>[];
    declare listAiGatewayModelIds: (id: string) => string[];
    declare listOpenRouterModelIds: () => string[];
    declare writeOpenRouterModelIds: (ids: string[]) => Promise<void>;

    constructor(accountId: number) {
      const {keychain} = options;
      if (keychain === undefined) throw new Error('The model manager needs the Keychain items, or PLAIN_KEYS outside Aux');
      const item = (name: 'credentials' | 'models') => keychain === PLAIN_KEYS ? undefined : keychain(accountId, name);
      this.accountId = accountId;
      this.settings = options.settings(accountId);
      this.#providerCatalogsFile = path.join(path.dirname(options.modelsJsonPath(accountId)), 'provider-catalogs.json');
      this.#providerCatalogs = readCachedProviderCatalogs(this.#providerCatalogsFile);
      this.credentials = new Credentials(options.credentialsJsonPath(accountId), () => {
        const nextAll = this.credentials.getAll();
        const nextPrints = new Map(Object.entries(nextAll).map(([id, cred]) => [id, credentialFingerprint(cred)]));
        const changed = new Set<string>();
        for (const [id, print] of nextPrints) if (this.#credentialFingerprints.get(id) !== print) changed.add(id);
        for (const id of this.#credentialFingerprints.keys()) if (!nextPrints.has(id)) changed.add(id);
        this.#credentialFingerprints = nextPrints;
        let droppedCatalog = false;
        for (const id of changed) {
          const source = rules.BUILT_IN_CATALOG_ALIASES[id] ?? id;
          this.#providerRevisions.set(id, this.#providerRev(id) + 1);
          if (source !== id) this.#providerRevisions.set(source, this.#providerRev(source) + 1);
          if (this.#providerCatalogs.delete(id)) droppedCatalog = true;
          if (this.#providerCatalogs.delete(source)) droppedCatalog = true;
          this.#catalogChecks.delete(id);
          this.#catalogErrors.delete(id);
          this.#imageLists.delete(id);
        }
        if (droppedCatalog) void this.#saveProviderCatalogs();
        options.credentialsChanged(accountId);
        options.inventoryChanged(accountId);
      }, options.write, options.writeAsync, options.noteUntracked, item('credentials'), key => options.references?.forget?.(key));
      for (const [id, cred] of Object.entries(this.credentials.getAll())) this.#credentialFingerprints.set(id, credentialFingerprint(cred));
      const file = new ModelsJson(options.modelsJsonPath(accountId), options.write, options.writeAsync, options.noteUntracked, item('models'));
      this.modelsJson = Object.assign(file, {
        getProviderModels: (id: string, {customOnly = false, customModelIds}: {customOnly?: boolean; customModelIds?: Set<string>} = {}) =>
          file.getProviderModelConfigs(id).filter(config => !customOnly || customModelIds?.has(config.id)).flatMap(config => this.#resolveModelConfig(id, config)),
        configureProviderModels: (id: string, models: Model<Api>[]) => this.#configure(id, models),
      });
    }

    /** A models.json model as a model: api and base URL from itself, its provider or that provider's first built-in model; sizes defaulted (5.2). */
    #resolveModelConfig(providerId: string, config: ModelConfig): Model<Api>[] {
      const provider = this.modelsJson.provider(providerId) ?? {}, builtIn = loaded.getBuiltinModels(rules.BUILT_IN_CATALOG_ALIASES[providerId] ?? providerId)[0];
      const api = (config.api ?? provider.api ?? builtIn?.api) as Api | undefined, baseUrl = (config.baseUrl ?? provider.baseUrl ?? builtIn?.baseUrl) as string | undefined;
      if (!api || !baseUrl) return [];
      const local = isLocalServer(providerId, baseUrl, provider.driver);
      const fallback = isOllama(providerId, baseUrl, provider.driver) ? OLLAMA_WINDOW : DEFAULT_WINDOW;
      const contextWindow = Number(config.contextWindow ?? (local ? this.#localWindows.get(providerId)?.windows.get(config.id) ?? fallback : DEFAULT_WINDOW));
      const maxTokens = Number(config.maxTokens ?? defaultMaxTokens(contextWindow));
      const headers = {...provider.headers, ...config.headers as Record<string, string> | undefined};
      return [{...config, id: config.id, name: (config.name as string | undefined) ?? config.id, api, provider: providerId, baseUrl, reasoning: config.reasoning === true,
        input: (config.input as ('text' | 'image')[] | undefined) ?? ['text'], cost: {...ZERO_COST, ...config.cost as object}, contextWindow,
        maxTokens: local ? Math.min(maxTokens, contextWindow) : maxTokens, ...(Object.keys(headers).length ? {headers} : {}),
        ...(config.compat ?? provider.compat ? {compat: {...provider.compat as object, ...config.compat as object}} : {})} as Model<Api>];
    }

    /** A built-in provider's models with models.json's adjustments: its `modelOverrides`, and for OpenRouter only the picked
     * models (the Auto route while none is picked). */
    #configure(providerId: string, models: Model<Api>[]): Model<Api>[] {
      if (providerId === 'openrouter') models = [...new Map([...models, ...this.modelsJson.getProviderModels(providerId)].map(model => [model.id, model])).values()];
      const overrides = this.modelsJson.provider(providerId)?.modelOverrides ?? {};
      const adjusted = models.map(model => overrides[model.id] ? {...model, ...overrides[model.id]} as Model<Api> : model);
      if (providerId !== 'openrouter') return adjusted;
      const picked = new Set(this.modelsJson.getProviderModelIds('openrouter'));
      return adjusted.filter(model => picked.size ? picked.has(model.id) : model.id === 'openrouter/auto');
    }

    getModelsJsonProvider(id: string) { return this.modelsJson.provider(id); }
    async setModelsJsonProvider(id: string, config: ProviderConfig) {
      const previous = this.modelsJson.provider(id);
      refuseCommands(config, previous);
      const notSaved = await notSavedOf(this.modelsJson.changeAsync(providers => void (providers[id] = config)));
      forgetReplacedSecrets(options.references, previous, config);
      this.#localWindows.delete(id);
      options.inventoryChanged(this.accountId);
      if (notSaved) throw notSaved;
    }
    async removeModelsJsonProvider(id: string, keepSecretsFrom?: ProviderConfig) {
      const previous = this.modelsJson.provider(id);
      if (!previous) return;
      const notSaved = await notSavedOf(this.modelsJson.changeAsync(providers => void delete providers[id]));
      forgetReplacedSecrets(options.references, previous, keepSecretsFrom);
      this.#localWindows.delete(id);
      options.inventoryChanged(this.accountId);
      if (notSaved) throw notSaved;
    }
    /** A local server's models take the context length the server reports for each (Ollama's `/api/show`, an
     * OpenAI-compatible server's model list), asked once per provider, again after six hours or a change to it, and
     * sooner while the server can't answer. A size written in models.json always wins. Waited for, so the first list after
     * a server is connected already has its sizes. */
    #sizeLocalModels() {
      return this.#localSizing ??= Promise.all(this.customProviderIds().map(async id => {
        const provider = this.modelsJson.provider(id)!, baseUrl = provider.baseUrl;
        if (!baseUrl || !isLocalServer(id, baseUrl, provider.driver) || (this.#localWindows.get(id)?.until ?? 0) > Date.now()) return;
        const unsized = this.modelsJson.getProviderModelConfigs(id).filter(config => config.contextWindow === undefined);
        const key = unsized.length ? await this.getApiKeyForProvider(id, {quiet: true}) : undefined;
        const listed = unsized.length && !isOllama(id, baseUrl, provider.driver) ? await compatibleContextWindows(baseUrl, key) : new Map<string, number>();
        const read = await Promise.all(unsized.map(async config => [config.id, isOllama(id, baseUrl, provider.driver)
          ? await ollamaContextWindow((config.baseUrl as string | undefined) ?? baseUrl, config.id, key) : listed.get(config.id)] as const));
        const windows = new Map(read.filter((entry): entry is readonly [string, number] => entry[1] !== undefined));
        this.#localWindows.set(id, {windows, until: Date.now() + (windows.size === unsized.length ? CATALOG_FRESH_MS : CATALOG_RETRY_MS)});
      })).then(() => {}).finally(() => { this.#localSizing = undefined; });
    }

    /** The custom providers in models.json (not a built-in id's adjustments, OpenRouter's picks or a gateway's). */
    customProviderIds() {
      return this.modelsJson.listProviderModelIds().filter(id => !isReservedProviderId(id));
    }
    #customInfo(model: Model<Api>) {
      const name = this.modelsJson.provider(model.provider)?.name;
      return {...rules.toModelInfo(model, true), ...(typeof name === 'string' && name.trim() ? {providerName: name.trim()} : {})};
    }
    /** Whether a provider can be used now: a usable credential (a custom provider's own key counts). Settings lists the same
     * providers, so a provider there is one every model list offers. */
    isProviderConnected(providerId: string) {
      if (this.customProviderIds().includes(providerId)) return true;
      return this.credentials.hasAuth(providerId);
    }
    #connectedProviders() {
      const credentials = this.credentials.getAll(), custom = new Set(this.customProviderIds());
      return (id: string) => custom.has(id) || usableCredential(Object.hasOwn(credentials, id) ? credentials[id] : undefined);
    }

    async listSupportedAsync(): Promise<ModelInfo[]> {
      const custom = (model: Model<Api>) => this.#customInfo(model);
      const recent = this.listRecentStaticBuiltInModels(new Map());
      return [...recent.map(model => rules.toModelInfo(model)), ...this.listModelsJsonProviderModels().map(custom), ...this.#customModels().map(custom)];
    }
    /** What the account can use: each connected provider's models in its order, then custom providers' and custom models,
     * with the local agent CLIs' models in place of any for a provider a CLI owns. */
    async listAvailable(): Promise<ModelInfo[]> {
      const {models} = await this.#available();
      await this.#adoptFirstProvider(models);
      return models;
    }
    /** Each connected provider's models, up to `count`, in the list's order of providers (/moa's members): its choices (4.1a)
     * best first, then the rest of its list in order, so every provider that has a model gives as many as it has. */
    async listPreferred(count: number): Promise<ModelInfo[]> {
      const {models, preferred} = await this.#available(count);
      const providers = [...new Set(models.map(model => model.provider))];
      return providers.flatMap(provider => {
        // A deprecated model is never one of them.
        const own = models.filter(model => model.provider === provider && !model.deprecated), picks = preferred.get(provider) ?? [];
        const ranked = picks.flatMap(id => own.find(model => model.id === id) ?? []);
        return [...ranked, ...own.filter(model => !ranked.includes(model))].slice(0, count);
      });
    }
    /** What models.dev says of a listed model: a CLI's `vendor/model` id under its vendor, a provider's under its own. */
    #factsOf(described: Record<string, Record<string, PublicFacts>>, cli: ProviderCli) {
      const vendorFacts = cliFacts(described), cliIds = new Set(cli.providerIds?.() ?? []);
      return (model: {provider: string; id: string}) => cliIds.has(model.provider) ? vendorFacts(model.id)
        : described[modelsDevId(rules.BUILT_IN_CATALOG_ALIASES[model.provider] ?? model.provider)]?.[model.id];
    }
    /** The list, and each connected provider's default model (4.1a), with its next `count - 1` choices: a built-in provider's
     * chosen from its list as it is now by what models.dev says of each model, read as held (no request is made for it); a
     * local agent CLI's the same way where models.dev describes its models (preferredCliModels), else its own first. A
     * custom provider's default is its own first model. */
    async #available(count = 1): Promise<{models: ModelInfo[]; preferred: Map<string, string[]>}> {
      this.#refreshConnectedCatalogs();
      const [described] = await Promise.all([metadataCatalog.read() as Promise<Record<string, Record<string, PublicFacts>>>, this.#sizeLocalModels()]);
      const connected = [...rules.BUILT_IN_PROVIDER_IDS, ...rules.getAiGatewayProviderIds()].filter(this.#connectedProviders());
      const candidates = await Promise.all(connected.map(async id => ({id, models: isGateway(id) ? await this.#enabledGatewayModels(id) : this.getBuiltInModels(id)})));
      const stillConnected = this.#connectedProviders(), preferred = new Map<string, string[]>();
      const builtIn = candidates.flatMap(({id, models}) => {
        if (!stillConnected(id)) return [];
        const facts = described[modelsDevId(rules.BUILT_IN_CATALOG_ALIASES[id] ?? id)] ?? {};
        const ordered = rules.orderProviderModels(id, models).filter(model => chats(facts[model.id]));
        const picks = preferredModels(id, ordered, modelId => facts[modelId], count);
        const chosen = picks.length ? picks : ordered.filter(model => !isDeprecated(facts[model.id])).slice(0, 1);
        if (chosen.length) preferred.set(id, chosen.map(model => model.id));
        return ordered;
      });
      const own = [...builtIn.map(model => rules.toModelInfo(model)),
        ...this.listModelsJsonProviderModels().filter(model => stillConnected(model.provider)).map(model => this.#customInfo(model)),
        ...this.#customModels().filter(model => stillConnected(model.provider)).map(model => rules.toModelInfo(model, true))];
      const cli = await options.providerCli(), factsOf = this.#factsOf(described, cli), read = new Set([...connected, ...cli.providerIds?.() ?? []]);
      // A built-in provider's models and a CLI's `vendor/model` ones are read against models.dev alike; a custom provider's aren't.
      const models = listed(cli.decorateModels(own, this.accountId, () => options.inventoryChanged(this.accountId)), model => read.has(model.provider) ? factsOf(model) : undefined);
      const vendorFacts = cliFacts(described);
      for (const id of cli.providerIds?.() ?? []) {
        const picks = preferredCliModels(models.filter(model => model.provider === id), vendorFacts, count);
        if (picks.length) preferred.set(id, picks.map(model => model.id));
      }
      return {models, preferred};
    }
    /** The factory default is Aux's hosted placeholder, which nothing can run. The first list that holds a usable model
     * moves the default onto it, however its provider came to be there: a key, a custom provider, a CLI turned on in
     * Settings or one found on this Mac. Every page that offers models reads the list, so none finds the placeholder. */
    async #adoptFirstProvider(models: readonly ModelInfo[]) {
      const current = this.settings.get('defaultModel') as Selection | undefined;
      if (models.length && (!current || current.provider === HOSTED_PROVIDER)) await this.rewriteRoutingSelectionsToAvailableModels();
    }
    // Images (4, "Images"; models/image-models.ts): the image models of the connected providers whose key reaches any.
    readonly #imageLists = new Map<string, {until: number; models: ImageModel[]; pending?: Promise<void>}>();
    #imageKeyed(id: string) { return this.credentials.get(id)?.type === 'api_key' && this.isProviderConnected(id); }
    /** Whether a connected provider's key reaches image models: what offers a chat the image tool, decided with no request. */
    hasImageProvider() { return IMAGE_PROVIDER_IDS.some(id => this.#imageKeyed(id)); }
    /** A gateway's own image list, kept an hour (five minutes after a failure, with the last list read standing). */
    async #gatewayImageModels(id: string): Promise<ImageModel[]> {
      const entry = this.#imageLists.get(id) ?? {until: 0, models: []};
      this.#imageLists.set(id, entry);
      if (!entry.pending && entry.until <= Date.now()) entry.pending = (async () => {
        try {
          entry.models = id === 'openrouter' ? openRouterImageModels(await readImageList(OPENROUTER_IMAGE_MODELS))
            : vercelImageModels(await readImageList(`${VERCEL_BASE}/models`, await this.getApiKeyForProvider(id)));
          entry.until = Date.now() + CATALOG_FRESH_MS / 6;
        } catch {
          entry.until = Date.now() + CATALOG_RETRY_MS;
        }
      })().finally(() => { delete entry.pending; });
      await entry.pending;
      return entry.models;
    }
    /** Each such provider's image models: a direct provider's as models.dev describes them, checked against the provider's own
     * list where it has been read; a gateway's from its own. */
    async imageModels(): Promise<ImageModel[]> {
      type Described = Record<string, Record<string, {image?: ImageFacts}>>;
      const described = await metadataCatalog.read() as Described, floor = bundledDescriptions() as Described;
      return (await Promise.all(IMAGE_PROVIDER_IDS.filter(id => this.#imageKeyed(id)).map(id => isGateway(id) ? this.#gatewayImageModels(id)
        : describedImageModels(id, described[modelsDevId(id)] ?? {}, floor[modelsDevId(id)] ?? {}, this.#providerCatalogs.get(id)?.listedIds)))).flat();
    }
    async listAvailableImageModels() { return (await this.imageModels()).map(({id, name, provider, deprecated}) => ({id, name, provider, ...deprecated ? {deprecated} : {}})); }
    /** The image model a chat's tool uses now with its provider's key (the person's `imageGenerationModel` while the
     * account can use it, else the default: image-models.ts), or undefined with none. */
    async resolveImageModel(): Promise<{model: ImageModel; apiKey: string} | undefined> {
      const model = chosenImageModel(await this.imageModels(), this.settings.get('imageGenerationModel') as {provider?: string; modelId?: string} | null | undefined);
      const apiKey = model && await this.getApiKeyForProvider(model.provider);
      return model && apiKey ? {model, apiKey} : undefined;
    }
    #customModels() { return (this.settings.get('customModels') as Model<Api>[] | undefined) ?? []; }

    /** The Models page in one object (4, "Settings inventory"). */
    async listSettingsInventory() {
      // Detection runs in the background behind each read; its rows come in through decorateInventory (B3 `inventoryKey`).
      (await options.providerCli()).inventoryKey?.();
      const connected = [
        ...this.credentials.list().filter(id => !rules.isUnsupportedProviderId(id)).map(id => ({providerId: id, type: this.credentials.get(id)!.type, state: this.credentials.getState(id)})),
        ...this.customProviderIds().map(id => {
          const provider = this.modelsJson.provider(id)!;
          return {providerId: id, type: 'models_json', state: 'active',
            ...(typeof provider.name === 'string' ? {name: provider.name} : {}),
            ...(provider.driver === 'ollama' || provider.driver === 'lm-studio' ? {driver: provider.driver} : id === 'ollama' || id === 'lm-studio' ? {driver: id} : {}),
            hasModelsJsonAuth: !!provider.apiKey || !!Object.keys(provider.headers ?? {}).length};
        })];
      const {models: availableModels, preferred} = await this.#available(), visibleModelIdsByProvider: Record<string, string[]> = {};
      await this.#adoptFirstProvider(availableModels);
      for (const model of availableModels) (visibleModelIdsByProvider[model.provider] ??= []).push(model.id);
      const value = {subscriptionPlan: 'free', availableModels, connectedProviders: connected, visibleModelIdsByProvider};
      const decorated = (await options.providerCli()).decorateInventory(value, this.accountId, () => options.inventoryChanged(this.accountId)) as {
        connectedProviders: ProviderRow[]; availableModels: ModelInfo[]; visibleModelIdsByProvider: Record<string, string[]>; [key: string]: unknown;
      };
      // The CLI glue lists its own rows here too: they are read as #available reads them.
      const cli = await options.providerCli(), cliIds = new Set(cli.providerIds?.() ?? []);
      const factsOf = this.#factsOf(await metadataCatalog.read() as Record<string, Record<string, PublicFacts>>, cli);
      decorated.availableModels = listed(decorated.availableModels, model => cliIds.has(model.provider) ? factsOf(model) : undefined);
      const keyOf = (provider: string, id: string) => `${provider}\n${id}`, kept = new Map(decorated.availableModels.map(model => [keyOf(model.provider, model.id), model]));
      for (const [provider, ids] of Object.entries(decorated.visibleModelIdsByProvider)) {
        const deprecated = (id: string) => Number(!!kept.get(keyOf(provider, id))?.deprecated);
        decorated.visibleModelIdsByProvider[provider] = ids.filter(id => !cliIds.has(provider) || kept.has(keyOf(provider, id))).toSorted((a, b) => deprecated(a) - deprecated(b));
      }
      // A provider's default leads its ids, a CLI's too (whose ids the CLI glue lists): setup takes a first provider's
      // default model from this order.
      const visible = decorated.visibleModelIdsByProvider;
      for (const [provider, [id]] of preferred) if (id && visible[provider]?.includes(id)) visible[provider] = [id, ...visible[provider].filter(each => each !== id)];
      const byProvider = new Map<string, ModelInfo[]>();
      for (const model of decorated.availableModels) {
        if (!byProvider.has(model.provider)) byProvider.set(model.provider, []);
        byProvider.get(model.provider)!.push(model);
      }
      return {...decorated, connectedProviders: decorated.connectedProviders.map(row => {
        const id = row.providerId, refreshable = row.type === 'cli' || id === 'openrouter' || id === COMMAND_CODE || rules.isAiGatewayProvider(id) ||
          (rules.BUILT_IN_PROVIDER_ID_SET.has(id) && rules.supportsRemoteModelCatalog(id) && this.getBuiltInModels(id).length > 0);
        const models = byProvider.get(id) ?? [], checkedAt = this.#providerCatalogs.get(rules.BUILT_IN_CATALOG_ALIASES[id] ?? id)?.checkedAt;
        const estimated = models.flatMap(({name, provenance}) => {
          if (!provenance?.estimatedPrice && !provenance?.estimatedContextWindow) return [];
          return [{name, contextWindow: provenance.estimatedContextWindow, inputPrice: provenance.estimatedPrice?.input, outputPrice: provenance.estimatedPrice?.output}];
        });
        const catalogError = this.#catalogErrors.get(id), referenceError = this.#referenceErrors.get(id), credential = this.credentials.get(id);
        const verification = credential?.type === 'api_key' ? credential.verification ?? 'unchecked' : undefined;
        // A 1Password reference is no secret: the row shows it as typed (5.4).
        const key = credential?.type === 'api_key' ? credential.key : row.type === 'models_json' ? this.modelsJson.provider(id)?.apiKey : undefined, reference = holdsReference(key) ? key : undefined;
        return {...providerInstance(row, models.length, refreshable), ...(verification ? {verification} : {}), ...(catalogError ? {catalogError} : {}), ...(reference ? {reference} : {}),
          ...(referenceError ? {referenceError} : {}), ...(checkedAt === undefined ? {} : {checkedAt}), ...(estimated.length ? {estimated} : {})};
      })};
    }

    async removeCredential(providerId: string) {
      const credential = this.credentials.get(providerId);
      if (credential?.type === 'api_key') options.references?.forget?.(credential.key);
      await this.credentials.removeAsync(providerId);
    }
    /** Keeps the default model and the category overrides on models that exist (4, "Routing upkeep"): a default the account
     * cannot use moves to the default model of its first available provider (4.1a), at the nearest thinking level, or,
     * with none left to move to (its provider was the only one, and is now disconnected), back to the factory placeholder,
     * which every reader takes as no model and the next usable list moves off; an override it cannot use is dropped: a
     * category's, the Git writing model, the Context Awareness summary model and a Project's preferred model. */
    async rewriteRoutingSelectionsToAvailableModels() {
      const cli = await options.providerCli(), {models: available, preferred} = await this.#available(), cliProviders = new Set(cli.providerIds?.() ?? []);
      const find = (selection: Pick<Selection, 'provider' | 'modelId'> | null | undefined) => {
        if (!selection) return undefined;
        const {provider, modelId} = selection;
        // Preserve the person's selection during CLI detection, a temporary catalog outage or before the provider's own list
        // is read, but not a removed custom agent's.
        if (this.#catalogErrors.has(provider) && this.isProviderConnected(provider) || this.#listUnread(provider)
            || cliProviders.has(provider) && !cli.isRemovedModel?.(provider, modelId) && !available.some(model => model.provider === provider)) return {id: modelId};
        return selectedModel(available, provider, modelId);
      };
      let defaultModel = this.settings.get('defaultModel') as Selection;
      const current = find(defaultModel), lead = available.find(model => !model.deprecated);
      const first = lead && (available.find(model => model.provider === lead.provider && model.id === preferred.get(lead.provider)?.[0]) ?? lead);
      if (current && current.id !== defaultModel.modelId) defaultModel = {...defaultModel, modelId: current.id};
      else if (!current && first) defaultModel = {provider: first.provider, modelId: first.id, thinkingLevel: fitThinkingLevel(first.availableThinkingLevels, defaultModel?.thinkingLevel), fastMode: false};
      else if (!current && defaultModel && defaultModel.provider !== HOSTED_PROVIDER) {
        // Unset is the placeholder: nothing later asks for a model of a provider that cannot run.
        await this.settings.setAsync('defaultModel', () => undefined);
        defaultModel = this.settings.get('defaultModel') as Selection;
      }
      const categories = (this.settings.get('modelCategories') as Record<string, Selection> | undefined) ?? {};
      const modelCategories = Object.fromEntries(Object.entries(categories).filter(([, selection]) => find(selection)));
      if (JSON.stringify(defaultModel) !== JSON.stringify(this.settings.get('defaultModel'))) await this.settings.setAsync('defaultModel', () => defaultModel);
      if (Object.keys(modelCategories).length !== Object.keys(categories).length) await this.settings.setAsync('modelCategories', () => modelCategories);
      // Without its override, Git drafts use the chat's model and summaries the background model of the default.
      const writer = this.settings.get('codeWritingModel') as Selection | null | undefined;
      if (writer && !find(writer)) await this.settings.setAsync('codeWritingModel', () => null);
      const summary = (this.settings.get('contextAwareness') as {summaryModel?: Selection} | undefined)?.summaryModel;
      if (summary && !find(summary))
        await this.settings.setAsync('contextAwareness', stored => {
          const {summaryModel, ...rest} = (stored ?? {}) as {summaryModel?: Selection};
          return summaryModel && !find(summaryModel) ? rest : stored;
        });
      // A Project without its preferred model starts new chats on the default model (projects.md, "Project models").
      type Policies = Record<string, {preferred: Pick<Selection, 'provider' | 'modelId'> | null; allowedProviders: string[]}>;
      const unusable = (policies: Policies = {}) => Object.entries(policies).filter(([, policy]) => policy.preferred && !find(policy.preferred));
      const projects = unusable(this.settings.get('projectModelPolicies') as Policies | undefined).map(([id]) => id);
      if (projects.length) {
        await this.settings.setAsync('projectModelPolicies', stored => ({...stored as Policies,
          ...Object.fromEntries(unusable(stored as Policies | undefined).map(([id, policy]) => [id, {...policy, preferred: null}]))}));
        for (const id of projects) options.projectUpdated?.(this.accountId, id);
      }
      return {defaultModel, modelCategories};
    }

    /** Migrates every saved model selection and setting referencing `oldId` to `newId` when a custom provider's id is renamed. */
    async renameCustomProviderReferences(oldId: string, newId: string) {
      if (!oldId || !newId || oldId === newId) return;
      const renameSelection = <T extends {provider?: string}>(selection: T | null | undefined): T | null | undefined =>
        selection?.provider === oldId ? {...selection, provider: newId} : selection;

      const currentDefault = this.settings.get('defaultModel') as Selection | undefined;
      if (currentDefault?.provider === oldId) await this.settings.setAsync('defaultModel', () => renameSelection(currentDefault));

      const categories = (this.settings.get('modelCategories') as Record<string, Selection> | undefined) ?? {};
      if (Object.values(categories).some(selection => selection?.provider === oldId)) {
        await this.settings.setAsync('modelCategories', stored => Object.fromEntries(
          Object.entries((stored ?? {}) as Record<string, Selection>).map(([key, selection]) => [key, renameSelection(selection)!])));
      }

      const writer = this.settings.get('codeWritingModel') as Selection | null | undefined;
      if (writer?.provider === oldId) await this.settings.setAsync('codeWritingModel', () => renameSelection(writer));

      const imageModel = this.settings.get('imageGenerationModel') as {provider?: string; modelId?: string} | null | undefined;
      if (imageModel?.provider === oldId) await this.settings.setAsync('imageGenerationModel', () => renameSelection(imageModel));

      const contextAwareness = this.settings.get('contextAwareness') as {summaryModel?: Selection} | undefined;
      if (contextAwareness?.summaryModel?.provider === oldId) {
        await this.settings.setAsync('contextAwareness', stored => {
          const current = (stored ?? {}) as {summaryModel?: Selection};
          return current.summaryModel?.provider === oldId ? {...current, summaryModel: renameSelection(current.summaryModel)} : stored;
        });
      }

      const compaction = this.settings.get('compaction') as {modelThresholdTokens?: Record<string, number>} | undefined;
      const prefix = `${oldId}/`;
      if (compaction?.modelThresholdTokens && Object.keys(compaction.modelThresholdTokens).some(key => key.startsWith(prefix))) {
        await this.settings.setAsync('compaction', stored => {
          const current = (stored ?? {}) as {modelThresholdTokens?: Record<string, number>};
          if (!current.modelThresholdTokens) return stored;
          const next: Record<string, number> = {};
          for (const [key, value] of Object.entries(current.modelThresholdTokens)) {
            if (key.startsWith(prefix)) {
              const target = `${newId}/${key.slice(prefix.length)}`;
              if (!(target in current.modelThresholdTokens)) next[target] = value;
            } else {
              next[key] = value;
            }
          }
          return {...current, modelThresholdTokens: next};
        });
      }

      type Policies = Record<string, {preferred: Pick<Selection, 'provider' | 'modelId'> | null; allowedProviders: string[]}>;
      const policies = (this.settings.get('projectModelPolicies') as Policies | undefined) ?? {};
      const changedProjects = Object.entries(policies)
        .filter(([, policy]) => policy?.preferred?.provider === oldId || policy?.allowedProviders?.includes(oldId))
        .map(([id]) => id);
      if (changedProjects.length) {
        await this.settings.setAsync('projectModelPolicies', stored => {
          const current = (stored ?? {}) as Policies;
          return Object.fromEntries(Object.entries(current).map(([id, policy]) => {
            if (!policy || (policy.preferred?.provider !== oldId && !policy.allowedProviders?.includes(oldId))) return [id, policy];
            const preferred = policy.preferred?.provider === oldId ? {...policy.preferred, provider: newId} : policy.preferred;
            const allowedProviders = policy.allowedProviders?.includes(oldId)
              ? [...new Set(policy.allowedProviders.map(entry => (entry === oldId ? newId : entry)))]
              : policy.allowedProviders;
            return [id, {...policy, preferred, allowedProviders}];
          }));
        });
        for (const id of changedProjects) options.projectUpdated?.(this.accountId, id);
      }
    }

    // Aux's hosted models and the picked gateway and OpenRouter models: their picks live in models.json like OpenRouter's.
    async listAuxModelIds() { return this.modelsJson.getProviderModelIds('aux'); }
    async setAuxModelIds(ids: string[]) {
      await this.modelsJson.setProviderModelConfigsAsync('aux', [...new Set(ids)].map(id => ({id})));
      return this.listAuxModelIds();
    }
    /** The hosted catalog needs an Aux account's token and Aux offers no hosted AI: nothing to search. */
    async searchAuxModels(_query: string): Promise<ModelInfo[]> { return []; }
    /** OpenRouter's public catalog (`getOpenRouterCatalogModels`), with Aux's fixed Auto route when it can't be read. */
    async searchOpenRouterModels(query: string) {
      const listed = await catalog.getOpenRouterCatalogModels([]) as Model<Api>[] | undefined;
      return this.#matching(listed ?? [rules.OPENROUTER_AUTO_MODEL as unknown as Model<Api>], query);
    }
    async searchAiGatewayModels(providerId: string, query: string) {
      return this.#matching(await this.#gatewayCatalog(providerId, {reportFailure: true}) ?? [], query);
    }
    #matching(models: readonly Model<Api>[], query: string) {
      const needle = query.trim().toLowerCase();
      return models.filter(model => !needle || model.id.toLowerCase().includes(needle) || model.name.toLowerCase().includes(needle)).map(model => rules.toModelInfo(model));
    }
    /** Picked models persist locally. With no picks, the same connected catalog powers discovery, the composer and resolution. */
    async #enabledGatewayModels(id: string): Promise<Model<Api>[]> {
      if (this.modelsJson.getProviderModelIds(id).length) {
        this.#catalogErrors.delete(id);
        const picked = this.#pickedGatewayModels(id);
        if (id !== 'vercel-ai-gateway' || !this.isProviderConnected(id)) return picked;
        const catalog = new Map((await this.#gatewayCatalog(id) ?? []).map(model => [model.id, model]));
        return picked.map(model => {
          const current = catalog.get(model.id);
          return current && rules.hasVercelReasoningEffort(current)
            ? {...model, reasoning: current.reasoning, thinkingLevelMap: current.thinkingLevelMap, compat: current.compat}
            : model;
        });
      }
      if (!this.isProviderConnected(id)) return [];
      try {
        const models = id === 'openrouter' ? await catalog.getOpenRouterCatalogModels([], {reportFailure: true})
          : await this.#gatewayCatalog(id, {reportFailure: true});
        this.#catalogErrors.delete(id);
        return models ?? [];
      } catch (error) {
        this.#catalogErrors.set(id, (error as Error).message);
        return id === 'openrouter' ? [rules.OPENROUTER_AUTO_MODEL as Model<Api>] : [];
      }
    }
    #cloudflareBaseUrl() {
      const credential = this.credentials.get('cloudflare-ai-gateway');
      if (credential?.type !== 'api_key' || !credential.accountId || !credential.gatewayId) return undefined;
      return `https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(credential.accountId)}/${encodeURIComponent(credential.gatewayId)}/compat`;
    }
    #pickedGatewayModels(id: string) {
      if (id === 'openrouter') return this.getBuiltInModels(id).map(model => ({...model, baseUrl: rules.OPENROUTER_MODELS_JSON_DEFAULTS.baseUrl}));
      const baseUrl = id === 'vercel-ai-gateway' ? 'https://ai-gateway.vercel.sh/v1' : this.#cloudflareBaseUrl();
      return baseUrl ? this.modelsJson.getProviderModels(id).map(model => ({...model, baseUrl, api: 'openai-completions' as const})) : [];
    }
    #readProviderCatalog = createCatalogReader();
    async #gatewayCatalog(providerId: string, options: CatalogReadOptions = {}): Promise<Model<Api>[] | undefined> {
      // A reference that can't be read is no list, said only where a failure is reported (its row keeps the words).
      const key = await this.getApiKeyForProvider(providerId).catch(error => {
        if (options.reportFailure || !(error instanceof SecretReferenceError)) throw error;
      });
      if (!key) return undefined;
      const stored = this.#pickedGatewayModels(providerId);
      if (providerId === 'vercel-ai-gateway') return await this.#readProviderCatalog(providerId, 'https://ai-gateway.vercel.sh/v1', stored, key, options) ?? stored;
      if (providerId !== 'cloudflare-ai-gateway') return undefined;
      const baseUrl = this.#cloudflareBaseUrl();
      if (!baseUrl) {
        if (options.reportFailure) throw Error('Reconnect Cloudflare AI Gateway with an account ID and gateway ID to list its models.');
        return undefined;
      }
      const providers = {anthropic: 'anthropic', openai: 'openai', google: 'google-ai-studio', xai: 'xai', groq: 'groq', mistral: 'mistral', deepseek: 'deepseek', cerebras: 'cerebras', baseten: 'baseten', 'cloudflare-workers-ai': 'workers-ai'};
      const bundled = Object.entries(providers).flatMap(([source, prefix]) => loaded.getBuiltinModels(source).map(model => ({
        id: `${prefix}/${model.id}`, name: model.name, api: 'openai-completions' as const, provider: providerId, baseUrl,
        reasoning: model.reasoning, input: model.input, cost: model.cost, contextWindow: model.contextWindow, maxTokens: model.maxTokens,
      })));
      return [...new Map([...bundled, ...stored].map(model => [model.id, model])).values()];
    }
    /** A built-in provider whose own list its stored key reads in the background, over its built-in one (#fetchCatalog). */
    #readsOwnList(id: string) {
      const credential = this.credentials.get(id);
      return credential?.type === 'api_key' && !!credential.key && id !== 'openrouter'
        && rules.BUILT_IN_PROVIDER_ID_SET.has(id) && rules.supportsRemoteModelCatalog(id) && (rules.BUILT_IN_CATALOG_ALIASES[id] ?? id) === id;
    }
    /** Such a provider, connected, whose list has not been read since the daemon started or a key changed: the built-in list
     * stands in until then, and a model only the provider's list has is missing from it. */
    #listUnread(id: string) {
      return this.#readsOwnList(id) && !rules.isAiGatewayProvider(id) && loaded.getBuiltinModels(id).length > 0
        && this.isProviderConnected(id) && !this.#providerCatalogs.has(id);
    }
    #refreshConnectedCatalogs() {
      for (const [id, credential] of Object.entries(this.credentials.getAll())) {
        if (this.#catalogPending.size >= 3) break;
        if (credential.type !== 'api_key' || !credential.key || this.#catalogPending.has(id) || (this.#catalogChecks.get(id) ?? 0) > Date.now()) continue;
        if (id !== COMMAND_CODE && !this.#readsOwnList(id)) continue;
        void this.#refreshCatalog(id, credential.key).catch(() => {});
      }
    }
    /** The provider's own list, read now and waited for a few seconds at most: what a first key's default model is
     * chosen from. A key is saved offline too, so a list that fails or is slow leaves the built-in one standing. */
    async readProviderModels(providerId: string, withinMs = 6_000) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([this.#refreshCatalog(providerId).catch(() => {}), new Promise(resolve => { timer = setTimeout(resolve, withinMs); })]);
      clearTimeout(timer);
    }
    async refreshProvider(providerId: string) {
      const credential = this.credentials.get(providerId);
      if (credential?.type === 'api_key' && credential.verification === 'unconfirmed') {
        const check = await checkApiKey(providerId, {...credential, key: await this.#secret(providerId, credential.key) ?? ''});
        const current = this.credentials.get(providerId);
        if (current?.type !== 'api_key' || current.key !== credential.key) return;
        if (check.state === 'rejected') throw new TRPCError({code: 'UNAUTHORIZED', message: check.message ?? 'The provider rejected this API key.'});
        // A check the Keychain could not save still holds for the session (secure-credentials.mjs): the catalog is read all the same.
        if (check.state === 'verified') await notSavedOf(this.credentials.setAsync(providerId, {...current, verification: 'verified'}));
      }
      return this.#refreshCatalog(providerId);
    }
    #providerRev(providerId: string): number {
      return this.#providerRevisions.get(providerId) ?? 0;
    }
    #saveProviderCatalogs(): Promise<void> {
      const payload = JSON.stringify({version: 1, providers: Object.fromEntries(this.#providerCatalogs)});
      const persist = async () => {
        await mkdir(path.dirname(this.#providerCatalogsFile), {recursive: true});
        const tmp = `${this.#providerCatalogsFile}.${process.pid}.${Date.now()}.tmp`;
        await writeFile(tmp, payload, {mode: 0o600});
        await rename(tmp, this.#providerCatalogsFile);
      };
      this.#catalogSaveChain = this.#catalogSaveChain.then(() => options.writeAsync ? options.writeAsync(persist) : persist()).catch(() => {});
      return this.#catalogSaveChain;
    }
    #refreshCatalog(providerId: string, storedKey?: string) {
      const revision = this.#providerRev(providerId);
      const pending = this.#catalogPending.get(providerId);
      if (pending?.revision === revision) return pending.work;
      const work = this.#fetchCatalog(providerId, revision, storedKey).then(() => {
        if (revision === this.#providerRev(providerId)) this.#catalogChecks.set(providerId, Date.now() + CATALOG_FRESH_MS);
      }, error => {
        if (revision === this.#providerRev(providerId)) this.#catalogChecks.set(providerId, Date.now() + CATALOG_RETRY_MS);
        throw error;
      }).finally(() => {
        if (this.#catalogPending.get(providerId)?.work === work) this.#catalogPending.delete(providerId);
        // Drain remaining connected providers beyond the 3-way concurrency cap so 4th+ providers (e.g. Meta) never starve.
        if (this.#catalogPending.size < 3) queueMicrotask(() => this.#refreshConnectedCatalogs());
      });
      this.#catalogPending.set(providerId, {revision, work});
      return work;
    }
    async #fetchCatalog(providerId: string, revision: number, storedKey?: string) {
      if (rules.isAiGatewayProvider(providerId)) await this.#gatewayCatalog(providerId, {refresh: true, reportFailure: true});
      else if (providerId === 'openrouter') await catalog.getOpenRouterCatalogModels([], {refresh: true, reportFailure: true});
      else if (providerId === COMMAND_CODE) {
        if (!this.isProviderConnected(providerId)) return;
        const fallback = this.modelsJson.getProviderModels(providerId);
        let models;
        try {
          models = await this.#readProviderCatalog(providerId, COMMAND_CODE_BASE_URL, fallback, undefined, {refresh: true, reportFailure: true});
        } catch (error) {
          // Its models are only what its list gave, so a row with none says why, as a gateway's does.
          if (revision === this.#providerRev(providerId)) this.#catalogErrors.set(providerId, (error as Error).message);
          throw new TRPCError({code: 'BAD_GATEWAY', message: (error as Error).message});
        }
        if (!models || revision !== this.#providerRev(providerId) || !this.isProviderConnected(providerId)) return;
        this.#catalogErrors.delete(providerId);
        await this.modelsJson.setProviderModelConfigsAsync(providerId, models.map(model => rules.toModelsJsonModelConfig(model)));
        this.#providerCatalogs.set(providerId, {models, visibleModelIds: models.map(model => model.id), checkedAt: Date.now()});
        void this.#saveProviderCatalogs();
      } else {
        const source = rules.BUILT_IN_CATALOG_ALIASES[providerId] ?? providerId, baseline = loaded.getBuiltinModels(source);
        if (!rules.supportsRemoteModelCatalog(providerId) || !baseline.length) return;
        // Background upkeep passes the stored key, and never asks 1Password for one: it uses a value already read, or waits.
        const key = storedKey === undefined ? await this.getApiKeyForProvider(providerId) : await this.#secret(providerId, storedKey, true);
        if (!key) return;
        try {
          const result = await liveProviderModels(source, baseline, key, {timeoutMs: 5000, metadataCatalog, reportRefusal: true});
          if (!result) throw Object.assign(new Error('No complete model inventory'), {unreadable: true});
          const current = this.credentials.get(providerId);
          if (revision !== this.#providerRev(providerId) || (storedKey && (current?.type !== 'api_key' || current.key !== storedKey))) return;
          this.#providerCatalogs.set(source, {...result, checkedAt: Date.now()});
          this.#catalogErrors.delete(providerId);
          void this.#saveProviderCatalogs();
        } catch (error) {
          options.logger?.warn('[models] Provider model refresh unavailable', {providerId});
          // Why, in words a person can act on (a key revoked since it was verified reads as that): Refresh answers with
          // them, and the provider's row keeps them as its `catalogError` until a list is read.
          const {status, unreadable} = error as {status?: number; unreadable?: boolean}, name = (KEY_CHECKS as Record<string, {name: string}>)[providerId]?.name ?? providerId;
          const message = `${name} model discovery failed. ${discoveryProblem(status, unreadable)} Your existing models are unchanged.`;
          if (revision === this.#providerRev(providerId)) this.#catalogErrors.set(providerId, message);
          throw new TRPCError({code: status === 401 || status === 403 ? 'UNAUTHORIZED' : 'BAD_GATEWAY', message});
        }
      }
      if (revision === this.#providerRev(providerId)) options.inventoryChanged(this.accountId);
    }
    async setOpenRouterModelIds(ids: string[]) {
      await this.writeOpenRouterModelIds(ids);
      options.inventoryChanged(this.accountId);
    }
    async setAiGatewayModelIds(providerId: string, ids: string[]) {
      // Each picked model as the gateway's own list defines it; one it does not define is refused, as OpenRouter's is.
      const picked = [...new Set(ids)], known = new Map((picked.length ? await this.#gatewayCatalog(providerId) ?? [] : []).map(model => [model.id, model]));
      const missing = picked.filter(id => !known.has(id));
      if (missing.length) throw Error(`AI Gateway model definitions not found: ${missing.join(', ')}`);
      await this.modelsJson.setProviderModelConfigsAsync(providerId, picked.map(id => rules.toModelsJsonModelConfig(known.get(id)!)));
      options.inventoryChanged(this.accountId);
      return this.listAiGatewayModelIds(providerId);
    }
    async refreshCommandCodeModels(_force: boolean) {
      // Discovery is public. Saving a key should still work during a catalog outage, and a manual refresh reports the failure.
      try {
        await this.refreshProvider(COMMAND_CODE);
      } catch (error) {
        if (!(error instanceof TRPCError) || error.code !== 'BAD_GATEWAY') throw error;
        options.logger?.warn('[models] Command Code model refresh unavailable');
      }
    }
    async getSubscriptionUsage(providerId: string) {
      const {subscriptionUsage, USAGE_BACKOFF_MS} = await import('./subscription-usage.ts');
      if ((this.#usageBackoff.get(providerId) ?? 0) > Date.now()) return null;
      try {
        const credential = this.credentials.get(providerId);
        return await subscriptionUsage(providerId, (credential?.type === 'api_key' ? {...credential, key: await this.#secret(providerId, credential.key)} : credential) as never);
      } catch (error) {
        if (!/^Unsupported subscription usage provider/.test((error as Error).message)) this.#usageBackoff.set(providerId, Date.now() + USAGE_BACKOFF_MS);
        throw error;
      }
    }
    readonly #usageBackoff = new Map<string, number>();

    /** Why each provider's 1Password reference could not be read last time, until one is read (its row says so). */
    readonly #referenceErrors = new Map<string, string>();
    /** A stored key or header value as it is sent (5.4): one holding a 1Password reference read through the person's own `op`;
     * a failure is thrown and kept as the provider's row's words until a read succeeds. `quiet` never asks 1Password (the
     * background upkeep): the value already read, or none. */
    async #secret(providerId: string, value: string, quiet = false): Promise<string | undefined> {
      if (!holdsReference(value)) return value;
      if (quiet) return options.references?.peek(value);
      const said = (message: string | undefined) => {
        if (this.#referenceErrors.get(providerId) === message) return;
        if (message === undefined) this.#referenceErrors.delete(providerId);
        else this.#referenceErrors.set(providerId, message);
        options.inventoryChanged(this.accountId);
      };
      try {
        if (!options.references) throw new SecretReferenceError('failed', 'A 1Password reference can only be read inside Aux.');
        const read = await options.references.resolveValue(value);
        said(undefined);
        return read;
      } catch (error) {
        said((error as Error).message);
        throw error;
      }
    }
    async #value(providerId: string, value: string | undefined, quiet = false): Promise<string | undefined> {
      if (!value) return undefined;
      if (holdsReference(value)) return this.#secret(providerId, value, quiet);
      const variable = value.match(/^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/);
      if (variable) return process.env[variable[1] ?? variable[2]!] || undefined;
      if (!value.startsWith('!')) return value;
      try {
        const {exitCode, stdout} = await options.runCommand(value.slice(1));
        if (exitCode === 0 && stdout.trim()) return stdout.trim();
        options.logger?.warn('[models] a models.json command gave no value', {exitCode});
      } catch (error) {
        options.logger?.warn('[models] a models.json command could not run', {error: (error as Error).message});
      }
      return undefined;
    }
    /** The key a provider's requests carry: a custom provider's own models.json key (else the key synced to it as
     * `custom:<id>`), a built-in provider's stored API key, or one models.json gives a built-in id. None for a sign-in. */
    async getApiKeyForProvider(providerId: string, {quiet = false}: {quiet?: boolean} = {}): Promise<string | undefined> {
      // A CLI signs in on its own: no key is needed (B3).
      if ((await options.providerCli()).owns(providerId)) return '';
      const configured = this.modelsJson.provider(providerId)?.apiKey;
      if (this.customProviderIds().includes(providerId)) {
        const synced = this.credentials.get(`custom:${providerId}`);
        return await this.#value(providerId, configured, quiet) ?? (synced?.type === 'api_key' ? await this.#secret(providerId, synced.key, quiet) : undefined);
      }
      const stored = this.credentials.get(providerId);
      return stored?.type === 'api_key' ? this.#secret(providerId, stored.key, quiet) : await this.#value(providerId, configured, quiet);
    }
    /** Whether the catalog knows the model (a built-in one or models.json's), with or without a key. */
    hasSupportedModel(modelId: string, provider: string) {
      return !!selectedModel(this.#knownModels(provider), provider, modelId);
    }
    /** A category's model (4.2): its override when the account can use it, else the built-in choice, else the first
     * candidate it can use; undefined when none is available. */
    async resolveByCategory(name: string): Promise<Selection | undefined> {
      const available = await this.listAvailable();
      const override = ((this.settings.get('modelCategories') ?? {}) as Record<string, Selection>)[name];
      const builtIn = (rules.DEFAULT_MODEL_CATEGORIES as Record<string, Selection>)[name], candidates = (rules.DEFAULT_MODEL_CATEGORY_CANDIDATES as Record<string, Selection[]>)[name] ?? [];
      for (const selection of [override, builtIn, ...candidates]) {
        if (!selection) continue;
        const model = selectedModel(available, selection.provider, selection.modelId);
        // The person's own choice stands; Aux never picks a deprecated model for them.
        if (model && (selection === override || !model.deprecated)) return {...selection, modelId: model.id};
      }
      return undefined;
    }
    isManagedAuthProvider(providerId: string) { return rules.MANAGED_PROVIDER_IDS.includes(providerId); }
    isUsingManagedAuth(model: {provider: string}) { return this.isManagedAuthProvider(model.provider) && this.credentials.get(model.provider)?.type === 'oauth'; }
    #knownModels(provider: string) {
      return provider === COMMAND_CODE || this.customProviderIds().includes(provider) ? this.modelsJson.getProviderModels(provider) : [...this.getBuiltInModels(provider), ...this.#customModels().filter(model => model.provider === provider)];
    }
    /** `{model, apiKey}` for a model the account can use now, after a retired id's redirect; undefined otherwise. A model
     * of a provider a local agent CLI owns is the CLI's. */
    async resolve(modelId: string, provider: string): Promise<ResolvedModel | undefined> {
      const aliasStore = createUsageConfigStore(() => path.dirname(options.modelsJsonPath(this.accountId)));
      const aliased = resolveModelAlias(modelId, aliasStore.get(this.accountId).modelAliases);
      if (aliased && (provider === 'alias' || provider === aliased.provider)) {
        provider = aliased.provider;
        modelId = aliased.modelId;
      }
      const cli = await options.providerCli();
      if (cli.owns(provider)) return cli.resolveModel(modelId, provider);
      const custom = this.customProviderIds().includes(provider), keyed = custom || this.credentials.hasAuth(provider);
      if (!keyed && !this.#customModels().some(model => model.provider === provider)) return undefined;
      if (custom) await this.#sizeLocalModels();
      const apiKey = await this.getApiKeyForProvider(provider);
      if (provider === rules.CURSOR_SDK_PROVIDER && (!apiKey || !this.isProviderConnected(provider))) return undefined;
      const candidates = isGateway(provider) ? await this.#enabledGatewayModels(provider) : this.#knownModels(provider);
      let model = selectedModel(candidates, provider, modelId);
      if (!model && !isGateway(provider) && this.#readsOwnList(provider)) {
        const pending = this.#catalogPending.get(provider)?.work;
        if (pending) {
          let timer: NodeJS.Timeout | undefined;
          await Promise.race([pending.catch(() => {}), new Promise(resolve => { timer = setTimeout(resolve, 5_000); })]);
          clearTimeout(timer);
        } else if ((this.#catalogChecks.get(provider) ?? 0) <= Date.now()) {
          await this.readProviderModels(provider, 5_000);
        }
        model = selectedModel(this.#knownModels(provider), provider, modelId);
      }
      if (!model) return undefined;
      if (provider === COMMAND_CODE) {
        if (!apiKey || !['anthropic-messages', 'openai-completions', 'openai-responses'].includes(model.api)) return undefined;
        model = {...model, baseUrl: model.api === 'anthropic-messages' ? COMMAND_CODE_MESSAGES_BASE : COMMAND_CODE_BASE_URL};
      }
      const headers = model.headers ? Object.fromEntries(await Promise.all(Object.entries(model.headers).map(async ([name, value]) => [name, await this.#value(provider, value)] as const))) : undefined;
      const usable = headers ? {...model, headers: Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== undefined)) as Record<string, string>} : model;
      if (isGateway(provider) && (!apiKey || provider === 'cloudflare-ai-gateway' && usable.baseUrl !== this.#cloudflareBaseUrl())) return undefined;
      return {model: usable, apiKey};
    }
    /** pi-ai's streaming call; the key goes in `options.apiKey`. A built-in provider's model goes through the request
     * collection (its own auth and quirks); any other (a custom provider from models.json) through its API kind's
     * implementation, each loaded with its first request. */
    async streamSimple(...[model, context, options]: Parameters<MutableModels['streamSimple']>) {
      model = withAnthropicCacheControl(model);
      // Every provider call through the account's manager carries the account-scoped gateway cache route, and on Anthropic
      // Messages a second conversation breakpoint when a round needs one: chat turns, titles, goal checks, memory curation
      // and other one-shots alike.
      // OpenAI's Responses APIs get tool pictures at full size. Native computer toolsets replace their individual
      // declarations where the chat offers them, before applying cache marks. Provider feature options apply
      // serviceTier/fastMode, reasoningSummary, provider-native webSearch/grounding, and structured responseSchema.
      options = providerFeatureOptions(model, toolImageDetailOptions(model, anthropicCacheOptions(model, computerToolsetOptions(model, gatewayCacheOptions(model, options ?? {}, this.accountId)))));
      if (KEYLESS_APIS.has(model.api) && !options?.apiKey && this.customProviderIds().includes(model.provider)) {
        // A custom endpoint may take no key (Ollama, LM Studio, a proxy or any server of one's own), whichever API it
        // speaks. pi-ai requires a nonempty client key: the header it would carry is kept off the wire unless the
        // provider's own headers set it.
        const headers: Record<string, string | null> = {...model.headers, ...options?.headers};
        for (const name of ['authorization', 'x-api-key']) if (!Object.keys(headers).some(each => each.toLowerCase() === name)) headers[name] = null;
        options = {...options, apiKey: 'unused', headers: headers as Record<string, string>};
      }
      return streamWithCredentials(this.accountId, model, options?.apiKey, options?.signal, async key =>
        (await modelRuntime()).streamSimple(model, context, key ? {...options, apiKey: key} : options) as ReturnType<MutableModels['streamSimple']>);
    }
  }
  for (const [name, method] of Object.entries(methods)) if (!Object.hasOwn(ModelsManager.prototype, name)) Object.defineProperty(ModelsManager.prototype, name, {value: method, writable: true, configurable: true});

  return (accountId: number) => {
    let manager = managers.get(accountId);
    if (!manager) managers.set(accountId, manager = new ModelsManager(accountId));
    return manager;
  };
}
export type ModelManagers = Awaited<ReturnType<typeof createModelManagers>>;
export type ModelManager = ReturnType<ModelManagers>;

export type ServiceTier = 'auto' | 'default' | 'priority' | 'flex';
export type ReasoningSummary = 'auto' | 'concise' | 'detailed' | 'off';
export interface ResponseJsonSchema {
  name: string;
  schema: Record<string, unknown>;
  strict?: boolean;
}
export type ProviderFeatureStreamOptions = SimpleStreamOptions & {
  serviceTier?: ServiceTier | undefined;
  fastMode?: boolean | undefined;
  reasoningSummary?: ReasoningSummary | undefined;
  webSearch?: boolean | undefined;
  responseSchema?: ResponseJsonSchema | undefined;
};

const OPENAI_RESPONSES_APIS = new Set(['openai-responses', 'azure-openai-responses', 'openai-codex-responses']);
const GOOGLE_APIS = new Set(['google-generative-ai', 'google-vertex']);

/** Applies provider-native options (`serviceTier`/`fastMode`, `reasoningSummary`, `webSearch`, `responseSchema`) cleanly via `onPayload`
 * while forwarding OpenAI `serviceTier` directly to pi-ai for native tier-aware pricing. */
export function providerFeatureOptions(model: Model<Api>, rawOptions: ProviderFeatureStreamOptions): SimpleStreamOptions {
  const {serviceTier, fastMode, reasoningSummary, webSearch, responseSchema, ...base} = rawOptions;
  const effectiveTier: ServiceTier | undefined = serviceTier ?? (fastMode && model.api === 'openai-responses' ? 'priority' : undefined);
  const nextBase: SimpleStreamOptions = effectiveTier && model.api === 'openai-responses'
    ? {...base, serviceTier: effectiveTier} as SimpleStreamOptions
    : base;

  const needsPayloadHook = Boolean(
    (effectiveTier && (model.api === 'openai-completions' || model.api === 'azure-openai-responses'))
    || reasoningSummary
    || webSearch
    || responseSchema,
  );
  if (!needsPayloadHook) return nextBase;

  const prevOnPayload = nextBase.onPayload;
  return {
    ...nextBase,
    async onPayload(payload: unknown, requestModel: Model<Api>) {
      const current = await prevOnPayload?.(payload, requestModel) ?? payload;
      if (!current || typeof current !== 'object' || Array.isArray(current)) return current;
      const body = current as Record<string, unknown>;

      // 1. Service tier fallback for OpenAI Completions / Azure Responses (openai-responses sets it natively via options.serviceTier).
      if (effectiveTier && (requestModel.api === 'openai-completions' || requestModel.api === 'azure-openai-responses') && body.service_tier === undefined) {
        body.service_tier = effectiveTier;
      }

      // 2. Reasoning summary verbosity.
      if (reasoningSummary) {
        if (OPENAI_RESPONSES_APIS.has(requestModel.api)) {
          if (reasoningSummary === 'off') {
            if (body.reasoning && typeof body.reasoning === 'object' && !Array.isArray(body.reasoning)) {
              delete (body.reasoning as Record<string, unknown>).summary;
            }
          } else if (body.reasoning && typeof body.reasoning === 'object' && !Array.isArray(body.reasoning)) {
            body.reasoning = {...(body.reasoning as Record<string, unknown>), summary: reasoningSummary};
          } else if (requestModel.reasoning) {
            body.reasoning = {summary: reasoningSummary};
          }
        } else if (GOOGLE_APIS.has(requestModel.api) && reasoningSummary === 'off') {
          const cfg = (body.config && typeof body.config === 'object' ? body.config : undefined) as Record<string, unknown> | undefined;
          if (cfg?.thinkingConfig && typeof cfg.thinkingConfig === 'object') {
            cfg.thinkingConfig = {...(cfg.thinkingConfig as Record<string, unknown>), includeThoughts: false};
          }
        }
      }

      // 3. Provider-native web search / Google Search grounding.
      if (webSearch === true) {
        if (requestModel.api === 'openai-responses' || requestModel.api === 'azure-openai-responses') {
          const existing = Array.isArray(body.tools) ? body.tools as Record<string, unknown>[] : [];
          if (!existing.some(t => typeof t?.type === 'string' && t.type.startsWith('web_search'))) {
            body.tools = [...existing, {type: 'web_search_preview'}];
          }
        } else if (requestModel.api === 'anthropic-messages') {
          const existing = Array.isArray(body.tools) ? body.tools as Record<string, unknown>[] : [];
          if (!existing.some(t => (typeof t?.type === 'string' && t.type.startsWith('web_search')) || t?.name === 'web_search')) {
            body.tools = [...existing, {type: 'web_search_20250305', name: 'web_search'}];
          }
        } else if (GOOGLE_APIS.has(requestModel.api)) {
          const cfg = (body.config && typeof body.config === 'object' ? body.config : (body.config = {})) as Record<string, unknown>;
          const existing = Array.isArray(cfg.tools) ? cfg.tools as Record<string, unknown>[] : [];
          if (!existing.some(t => t && typeof t === 'object' && 'googleSearch' in t)) {
            cfg.tools = [...existing, {googleSearch: {}}];
          }
        }
      }

      // 4. Native structured output JSON schema (`response_format` / `text.format` / `output_config` / `responseJsonSchema`).
      if (responseSchema) {
        const strict = responseSchema.strict ?? true;
        if (requestModel.api === 'openai-completions') {
          body.response_format = {
            type: 'json_schema',
            json_schema: {name: responseSchema.name, schema: responseSchema.schema, strict},
          };
        } else if (OPENAI_RESPONSES_APIS.has(requestModel.api)) {
          const prevText = body.text && typeof body.text === 'object' && !Array.isArray(body.text) ? body.text as Record<string, unknown> : {};
          body.text = {
            ...prevText,
            format: {type: 'json_schema', name: responseSchema.name, schema: responseSchema.schema, strict},
          };
        } else if (requestModel.api === 'anthropic-messages') {
          const prevOut = body.output_config && typeof body.output_config === 'object' && !Array.isArray(body.output_config) ? body.output_config as Record<string, unknown> : {};
          body.output_config = {
            ...prevOut,
            format: {type: 'json_schema', schema: responseSchema.schema},
          };
        } else if (GOOGLE_APIS.has(requestModel.api)) {
          const cfg = (body.config && typeof body.config === 'object' ? body.config : (body.config = {})) as Record<string, unknown>;
          cfg.responseMimeType = 'application/json';
          cfg.responseJsonSchema = responseSchema.schema;
        }
      }

      return body;
    },
  };
}

/** The reference-bearing key and header values a provider configuration uses. */
const providerSecretValues = (config: ProviderConfig | undefined): string[] => !config ? [] : [
  config.apiKey,
  ...Object.values(config.headers ?? {}),
  ...(config.models ?? []).flatMap(model => Object.values((model as {headers?: Record<string, string>}).headers ?? {})),
].filter((value): value is string => typeof value === 'string' && holdsReference(value));
/** Drops cached 1Password values a replaced provider configuration no longer uses. */
function forgetReplacedSecrets(references: Partial<Pick<SecretReferences, 'forget'>> | undefined, before: ProviderConfig | undefined, after: ProviderConfig | undefined) {
  if (!references) return;
  const kept = new Set(providerSecretValues(after));
  for (const value of providerSecretValues(before)) if (!kept.has(value)) references.forget?.(value);
}

/** The Settings credentials list: one item per stored credential (a custom provider's synced key is that provider's, not an item), never the secret. */
export async function listCredentialItems(manager: ModelManager) {
  return manager.credentials.list().filter(id => !rules.isUnsupportedProviderId(id)).map(id => {
    const credential = manager.credentials.get(id)!;
    return credential.type === 'oauth' ? {providerId: id, type: credential.type, state: manager.credentials.getState(id)} : {providerId: id, type: credential.type};
  });
}

export function redactCustomProviderConfigForUi(config: ProviderConfig): ProviderConfig {
  const {apiKey, headers: _headers, ...shown} = config;
  return {...shown, ...(holdsReference(apiKey) ? {apiKey} : {}), ...(shown.models ? {models: shown.models.map(({headers: _modelHeaders, ...model}) => model)} : {})};
}
/** A provider the UI saved, which never carries the stored secrets back: the stored key and headers stay where it names none.
 * A local server's dialog saves its models by id alone, so each keeps what its entry already held (a size set by hand). */
export function preserveExistingCustomProviderSecrets(config: ProviderConfig, existing: ProviderConfig | undefined): ProviderConfig {
  if (!existing) return config;
  const local = config.driver === 'ollama' || config.driver === 'lm-studio';
  const models = config.models?.map(model => {
    const stored = existing.models?.find(entry => entry.id === model.id);
    if (local && stored && Object.keys(model).length === 1) return stored;
    return model.headers === undefined && stored?.headers ? {...model, headers: stored.headers} : model;
  });
  return {...config, ...(config.apiKey === undefined && existing.apiKey !== undefined ? {apiKey: existing.apiKey} : {}),
    ...(config.headers === undefined && existing.headers ? {headers: existing.headers} : {}), ...(models ? {models} : {})};
}

/** A host on the person's own machine or network (net/own-network.ts): loopback, a private, link-local or CGNAT (Tailscale)
 * address however it is written, or a name only a local resolver answers (`.local`, `.lan`, `.home.arpa`, `.internal`, a
 * tailnet's `.ts.net`, a single label). */
export const isOwnNetworkHost = ownNetworkHost;
/** Why a local server's address is not asked, or undefined: HTTPS anywhere, HTTP to the person's own machine or network,
 * any other scheme never. */
export function localServerRefusal(base: string): string | undefined {
  let where: URL;
  try {
    where = new URL(base);
  } catch {
    return 'Enter the server\'s address, such as http://localhost:11434.';
  }
  const host = where.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (where.protocol === 'https:') return undefined;
  if (where.protocol !== 'http:') return 'A local server\'s address starts with http:// or https://.';
  return isOwnNetworkHost(host) ? undefined : 'Use https:// for a server outside your own network, so its API key is not sent in the clear.';
}

export async function discoverLocalProviderModels({preset, baseUrl, apiKey}: {preset: 'ollama' | 'lm-studio'; baseUrl?: string | undefined; apiKey?: string | undefined}) {
  const base = (baseUrl ?? (preset === 'ollama' ? 'http://127.0.0.1:11434' : 'http://127.0.0.1:1234/v1')).replace(/\/$/, '');
  // A server the person runs: on this Mac, their network or their tailnet over HTTP, or anywhere over HTTPS.
  const refused = localServerRefusal(base);
  if (refused) throw new TRPCError({code: 'BAD_REQUEST', message: refused});
  const url = preset === 'ollama' ? `${base.replace(/\/v1$/, '')}/api/tags` : `${base}/models`;
  const failed = () => new TRPCError({code: 'BAD_REQUEST', message: 'Model discovery request failed.'});
  let body: {models?: {name?: string; model?: string}[]; data?: {id?: string}[]};
  try {
    const response = await fetch(url, {headers: {accept: 'application/json', ...(apiKey ? {authorization: `Bearer ${apiKey}`} : {})}, redirect: 'error', signal: AbortSignal.timeout(5_000)});
    if (response.status === 401 || response.status === 403)
      throw new TRPCError({code: 'UNAUTHORIZED', message: 'The server did not accept the API key. Check it and try again.'});
    if (!response.ok) throw failed();
    body = await response.json() as typeof body;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw failed();
  }
  const ids = preset === 'ollama' ? (body.models ?? []).map(model => model.model ?? model.name) : (body.data ?? []).map(model => model.id);
  return {models: [...new Set(ids.filter((id): id is string => typeof id === 'string' && !!id))].map(id => ({id, name: id}))};
}

const FLOW_GONE = 'OAuth flow not found or expired';
export const oauthFlows = Object.freeze({
  listProviders: () => [],
  // Today's words (procedure-runs.json, "models: the rest"): no provider is offered, so no flow exists.
  authorize: async (providerId: string) => { throw Error(`OAuth provider not found: ${providerId}`); },
  callback: async () => { throw Error(FLOW_GONE); },
  status: () => { throw Error(FLOW_GONE); },
  cancel: () => { throw Error(FLOW_GONE); },
  focusWindow: async () => {},
});

