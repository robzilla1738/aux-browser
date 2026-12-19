// Public provider catalogs for Settings' model picker. Endpoints and transport stay Aux's;
// a listing can describe a model, never choose where Aux sends a key or a chat.
import {createHash} from 'node:crypto';
import type {Api, Model, ThinkingLevel, ThinkingLevelMap} from '@earendil-works/pi-ai';

const MAX_BYTES = 8 * 1024 * 1024, FRESH_MS = 3600_000, RETRY_MS = 300_000;
export const COMMAND_CODE = 'commandcode', COMMAND_CODE_MESSAGES_BASE = 'https://api.commandcode.ai/provider';
export const COMMAND_CODE_BASE_URL = `${COMMAND_CODE_MESSAGES_BASE}/v1`;
const CATALOG_NAMES: Readonly<Record<string, string>> = {'vercel-ai-gateway': 'Vercel AI Gateway', openrouter: 'OpenRouter', [COMMAND_CODE]: 'Command Code'};
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const VERCEL_EFFORT_LEVELS: readonly ThinkingLevel[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
function vercelEffortMap(options: unknown): ThinkingLevelMap | undefined {
  if (!Array.isArray(options)) return undefined;
  const {values} = record(options.find(entry => record(entry).type === 'effort'));
  if (!Array.isArray(values) || !values.every(value => typeof value === 'string')) return undefined;
  if (!VERCEL_EFFORT_LEVELS.some(level => values.includes(level)) && !values.includes('none')) return undefined;
  return {off: values.includes('none') ? 'none' : null,
    ...Object.fromEntries(VERCEL_EFFORT_LEVELS.map(level => [level, values.includes(level) ? level : null]))};
}
/** A model's reply size when nothing names one: a quarter of its window, never under 32,768 tokens (a 128K model 32,768, a
 * 1M one 262,144). Custom models take it too (manager.ts), as a direct provider's undescribed model does (provider-models.mjs). */
export const defaultMaxTokens = (contextWindow: number) => Math.max(32_768, Math.floor(contextWindow / 4));
const positive = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
const price = (value: unknown) => {
  const amount = typeof value === 'number' || typeof value === 'string' && value.trim() ? Number(value) : NaN;
  const perMillion = amount * 1e6;
  return Number.isFinite(perMillion) && amount >= 0 ? perMillion : undefined;
};

export function catalogModels(body: unknown, provider: string, baseUrl: string, fallback: readonly Model<Api>[]): Model<Api>[] {
  const known = new Map(fallback.map(model => [model.id, model])), listed = record(body).data;
  const models = new Map<string, Model<Api>>();
  for (const value of Array.isArray(listed) ? listed : []) {
    const entry = record(value), id = entry.id;
    if (typeof id !== 'string' || !id.trim() || id.length > 256) continue;
    const architecture = record(entry.architecture), modalities = record(entry.modalities);
    const output = architecture.output_modalities ?? modalities.output;
    if (entry.type !== undefined && entry.type !== 'language' || Array.isArray(output) && !output.includes('text')) continue;
    let api: Api = 'openai-completions', endpoint = baseUrl;
    if (provider === COMMAND_CODE) {
      const routes = Array.isArray(entry.supported_endpoints) ? entry.supported_endpoints : [];
      if (routes.includes('/messages')) {
        api = 'anthropic-messages';
        endpoint = COMMAND_CODE_MESSAGES_BASE; // The Anthropic SDK adds /v1/messages.
      } else if (!routes.includes('/chat/completions')) {
        if (!routes.includes('/responses')) continue;
        api = 'openai-responses';
      }
    }
    const previous = known.get(id), pricing = record(entry.pricing), top = record(entry.top_provider);
    const input = architecture.input_modalities ?? modalities.input;
    const parameters = Array.isArray(entry.supported_parameters) ? entry.supported_parameters : [];
    const tags = Array.isArray(entry.tags) ? entry.tags : [];
    const supportedTools = Array.isArray(entry.supported_parameters) ? parameters.includes('tools')
      : tags.includes('tool-use') ? true : (previous as (Model<Api> & {supportsTools?: boolean}) | undefined)?.supportsTools;
    const effort = provider === 'vercel-ai-gateway' ? vercelEffortMap(entry.reasoning_options) : undefined;
    const contextWindow = positive(entry.context_window ?? entry.context_length) ?? previous?.contextWindow ?? 128_000;
    models.set(id, {id, name: typeof entry.name === 'string' && entry.name.trim() && entry.name.length <= 512 ? entry.name : previous?.name ?? id,
      provider, api, baseUrl: endpoint, ...(typeof supportedTools === 'boolean' ? {supportsTools: supportedTools} : {}),
      reasoning: !!effort || parameters.some(name => name === 'reasoning' || name === 'reasoning_effort') || tags.includes('reasoning') || previous?.reasoning === true,
      input: Array.isArray(input) ? input.includes('image') ? ['text', 'image'] : ['text'] : previous?.input ?? ['text'],
      contextWindow, maxTokens: positive(entry.max_tokens ?? top.max_completion_tokens) ?? previous?.maxTokens ?? defaultMaxTokens(contextWindow),
      cost: {input: price(pricing.input ?? pricing.prompt) ?? previous?.cost.input ?? 0,
        output: price(pricing.output ?? pricing.completion) ?? previous?.cost.output ?? 0,
        cacheRead: price(pricing.input_cache_read) ?? previous?.cost.cacheRead ?? 0,
        cacheWrite: price(pricing.input_cache_write) ?? previous?.cost.cacheWrite ?? 0},
      ...(effort ? {compat: {...previous?.compat, thinkingFormat: 'openrouter'}, thinkingLevelMap: effort}
        : {...(previous?.compat ? {compat: previous.compat} : {}), ...(previous?.thinkingLevelMap ? {thinkingLevelMap: previous.thinkingLevelMap} : {})}),
    });
  }
  return [...models.values()];
}

/** Why a provider's model list could not be read, in words a person can act on: its HTTP answer, an unreadable list, else the connection. */
export const discoveryProblem = (status: number | undefined, unreadable = false, keyed = true) =>
  status === undefined ? unreadable ? 'The provider returned an unreadable model list. Try refreshing again.' : 'Check your connection and refresh the model list.'
    : keyed && (status === 401 || status === 403) ? `Check the connected API key and its permissions (HTTP ${status}).` : `Try refreshing again later (HTTP ${status}).`;

export type CatalogReadOptions = {refresh?: boolean; reportFailure?: boolean};
type CatalogEntry = {until: number; models?: Model<Api>[]; error?: Error; pending?: Promise<void>};

/** Read once per endpoint and credential. A background read can keep a usable list while an explicit refresh reports the failure. */
export function createCatalogReader() {
  const cache = new Map<string, CatalogEntry>();
  return async (provider: string, baseUrl: string, fallback: readonly Model<Api>[], apiKey?: string, {refresh = false, reportFailure = false}: CatalogReadOptions = {}): Promise<Model<Api>[] | undefined> => {
    const key = createHash('sha256').update(JSON.stringify([provider, baseUrl, apiKey])).digest('hex');
    const entry = cache.get(key) ?? {until: 0};
    cache.set(key, entry);
    if (!entry.pending && (refresh || entry.until <= Date.now())) {
      entry.pending = (async () => {
        const title = CATALOG_NAMES[provider] ?? provider;
        let problem = discoveryProblem(undefined);
        try {
          const response = await fetch(`${baseUrl}/models`, {headers: {accept: 'application/json', ...apiKey ? {authorization: `Bearer ${apiKey}`} : {}},
            redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(5000)});
          if (!response.ok || !response.body) {
            problem = discoveryProblem(response.status, false, !!apiKey);
            await response.body?.cancel();
            throw Error();
          }
          const chunks: Uint8Array[] = [];
          let bytes = 0;
          problem = discoveryProblem(undefined, true);
          for await (const chunk of response.body) {
            bytes += chunk.byteLength;
            if (bytes > MAX_BYTES) throw Error();
            chunks.push(chunk);
          }
          const models = catalogModels(JSON.parse(Buffer.concat(chunks).toString('utf8')), provider, baseUrl, fallback);
          if (!models.length) {
            problem = 'The provider returned no chat models. Check the connection and refresh again.';
            throw Error();
          }
          entry.models = models;
          entry.until = Date.now() + FRESH_MS;
          delete entry.error;
        } catch {
          entry.error = Error(`${title} model discovery failed. ${problem}`);
          entry.until = Date.now() + RETRY_MS;
        }
      })().finally(() => { delete entry.pending; });
    }
    await entry.pending;
    if (entry.error && reportFailure && (refresh || !entry.models)) throw entry.error;
    return entry.models;
  };
}
