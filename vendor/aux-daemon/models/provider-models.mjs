/** A provider's current models, asked of the provider itself with the person's key. The model lists
 * built into the daemon are a snapshot, and the hosted catalog that kept them current is paused, so
 * without this a provider's newer models never appear. Used only when the hosted catalog can't answer.
 *
 * A model the snapshot knows keeps its settings. Every new chat model the provider lists joins: one whose family the
 * snapshot has (the id before its version, `muse-spark-` for `muse-spark-1.4`) or that a public catalog describes is
 * offered like any other; one with neither joins as `provider-list`, which the model menu keeps among the hidden models
 * until the person shows or stars it. Each of
 * its facts (context window, output limit, price, abilities, name) comes from the first of these that states it:
 * the provider's own list; the id's own entry in Aux's public catalog (CATALOG_URL, a static file on Aux's site
 * beside the update feed) or models.dev; its closest sibling in the snapshot; and, with no sibling, safe defaults
 * (128k in, 16k out, text only, no reasoning, no price). A window or price that is not the model's own is marked
 * (`auxEstimated: {contextWindow, cost}`), so Settings › Models can say it is an estimate. The key goes only into
 * the request header.
 *
 * The public catalogs are asked only when the provider lists a model the snapshot lacks: no account, no key and
 * nothing about this Mac goes with the request. They can describe a model and nothing else: where requests go, and
 * how, always comes from the built-in provider, so a wrong catalog can at worst name a model the provider then
 * refuses. A listed model that is not a chat model stays out: by the provider's own word where its list gives one,
 * then by models.dev's entry for the id, then by its name. */

import {descriptions, MODELS_DEV_URL, modelsDevId} from './models-dev.mjs';
export {MODELS_DEV_URL};
export const CATALOG_URL = 'https://withaux.com/models/catalog-v1.json';
const CATALOG_KEEP_MS = 6 * 3600_000, CATALOG_RETRY_MS = 10 * 60_000;
let catalog = {at: -Infinity, keepMs: 0, providers: {}};

/** The public catalog's `providers` ({<provider id>: [model, …]}), kept six hours; ten minutes after a failure. */
async function publicCatalog(fetch, now, timeoutMs = 10000) {
  const current = catalog;
  if (now() - current.at < current.keepMs) return current.providers;
  current.pending ??= (async () => {
    let providers;
    try {
      const response = await fetch(CATALOG_URL, {headers: {accept: 'application/json'}, redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(Math.min(timeoutMs, 3000))});
      const body = response.ok ? await response.json() : undefined;
      if (body?.version === 1 && body.providers && typeof body.providers === 'object' &&
          !Array.isArray(body.providers) && Object.values(body.providers).some(entries => Array.isArray(entries) && entries.length)) providers = body.providers;
    } catch {}
    catalog = {at: now(), keepMs: providers ? CATALOG_KEEP_MS : CATALOG_RETRY_MS, providers: providers ?? current.providers};
    return catalog.providers;
  })();
  return current.pending;
}

/** models.dev's descriptions, asked directly where the caller keeps no catalog of them. Public metadata only: provider
 * credentials and routing never leave the provider request. */
async function modelsDev(fetch, timeoutMs) {
  try {
    const response = await fetch(MODELS_DEV_URL, {headers: {accept: 'application/json'}, redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(timeoutMs)});
    if (!response.ok) return {};
    if (!response.body) return descriptions(await response.json());
    const reader = response.body.getReader(), chunks = [];
    let size = 0;
    try {
      while (true) {
        const {done, value} = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 16 * 1024 * 1024) { await reader.cancel(); return {}; }
        chunks.push(value);
      }
      return descriptions(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    } finally { reader.releaseLock(); }
  } catch { return {}; }
}

const text = (value, max) => typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : undefined;
const price = value => Number.isFinite(value) && value >= 0 ? value : undefined;
const COST_PARTS = ['input', 'output', 'cacheRead', 'cacheWrite'];
/** What a catalog may say about a model: its name, limits, abilities and price. Anything else in an entry is ignored.
 * A price it states is the whole price: a part it leaves out is not charged. */
function described(entry) {
  const input = Array.isArray(entry.input) && entry.input.length && entry.input.every(kind => kind === 'text' || kind === 'image') ? [...new Set(entry.input)] : undefined;
  const cost = price(entry.cost?.input) !== undefined && price(entry.cost?.output) !== undefined
    ? Object.fromEntries(COST_PARTS.map(part => [part, price(entry.cost?.[part]) ?? 0]))
    : undefined;
  return defined({name: text(entry.name, 100), contextWindow: positive(entry.contextWindow), maxTokens: positive(entry.maxTokens),
    reasoning: typeof entry.reasoning === 'boolean' ? entry.reasoning : undefined, supportsTools: typeof entry.supportsTools === 'boolean' ? entry.supportsTools : undefined, input, cost});
}
/** A model that joins with no sibling in the snapshot starts from these, never from an unrelated model's numbers. */
const SAFE = Object.freeze({reasoning: false, input: Object.freeze(['text']), cost: Object.freeze({input: 0, output: 0, cacheRead: 0, cacheWrite: 0}), contextWindow: 128_000, maxTokens: 32_768});

const ANTHROPIC = 'anthropic-messages';
// By name, when nothing better says: what a chat cannot use, though a provider's list mixes it in. An `-instruct` model and a
// search model (`gpt-4o-search-preview`) are chat models and stay; OpenAI's legacy completion models are not.
const NOT_CHAT = /(embed|tts|whisper|transcri|audio|realtime|moderation|image|dall-e|rerank|speech|guard|batch|deep-research|^(?:davinci|babbage)-\d)/i;
// A provider's own names for what is not a chat model. Meta's `sam-*` is Segment Anything, which its list does not mark: chat
// completions refuse it ("not available on this endpoint. Use /v1/responses.") and responses refuse text alone ("SAM 3
// requires an input_image or input_video content part").
const NOT_CHAT_OF = {meta: /^sam-\d/i};
// What no description makes a chat model.
const NEVER_CHAT = /(embed|rerank|moderation|guard)/i;
const NOT_CHAT_TYPES = ['embedding', 'embeddings', 'image', 'audio', 'speech', 'transcription', 'moderation', 'rerank', 'reranking', 'realtime', 'video'];
/** Whether a listed model is one a chat can use: the provider's own word where its list gives one (Google's generation
 * methods, Mistral's capabilities, a `type`, OpenRouter-style output modalities), then models.dev's entry for the id
 * (`dev`), then its name. */
function chats(providerId, entry, dev) {
  if (Array.isArray(entry.supportedGenerationMethods) && !entry.supportedGenerationMethods.includes('generateContent')) return false;
  if (entry.capabilities?.completion_chat === false || NOT_CHAT_TYPES.includes(entry.type) || dev?.notChat) return false;
  const output = entry.architecture?.output_modalities;
  // A model that answers in text chats, whatever else it can return (text and images, say).
  if (Array.isArray(output)) return output.includes('text');
  if (entry.capabilities?.completion_chat === true || dev) return !NEVER_CHAT.test(entry.id);
  return !NOT_CHAT.test(entry.id) && !NOT_CHAT_OF[providerId]?.test(entry.id);
}

/** The id before its first version number: `gpt-5.7-luna` → `gpt-`. */
export const family = id => id.toLowerCase().match(/^[a-z_/-]*?(?=\d)/)?.[0] ?? '';

const shared = (a, b) => {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return i;
};
const sharedEnd = (a, b) => {
  let i = 0;
  while (i < a.length && i < b.length && a.at(-1 - i) === b.at(-1 - i)) i++;
  return i;
};
const collator = new Intl.Collator('en', {numeric: true});
const versionOf = id => id.slice(family(id).length).match(/^\d+(?:\.\d+)*/)?.[0];
// A sibling that is a preview or does one job is a poor guide to a new general model.
const SIDE = /preview|computer-use|research|search|image|audio|live|realtime|tts|guard|embed/i;
/** The sibling a new model is most like: the most of its id in common from both ends (`gpt-6-sol` for `gpt-6.1-sol`),
 * then a general model before a preview or a one-job model, then the newest version not after its own, then the
 * snapshot's order. */
function closest(id, siblings) {
  const like = model => Math.min(model.id.length, shared(model.id, id) + sharedEnd(model.id, id)), wanted = versionOf(id);
  const before = model => wanted !== undefined && versionOf(model.id) !== undefined && collator.compare(versionOf(model.id), wanted) <= 0;
  return siblings.toSorted((a, b) => like(b) - like(a) || Number(SIDE.test(a.id)) - Number(SIDE.test(b.id)) || Number(before(b)) - Number(before(a))
    || (before(a) ? collator.compare(versionOf(b.id), versionOf(a.id)) : 0))[0];
}

/** A readable name from an id: `muse-spark-1.4-code` → `Muse Spark 1.4 Code`. */
export function nameOf(id) {
  return id.split(/[-_]/).filter(Boolean)
    .map(word => /^(gpt|ai|llm)$/i.test(word) ? word.toUpperCase() : /^[a-z]/.test(word) ? word[0].toUpperCase() + word.slice(1) : word)
    .join(' ');
}

const positive = value => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : undefined;
const defined = fields => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
/** A listed model's own settings, under the names providers use: OpenRouter-style lists (`context_length`,
 * `top_provider`, `pricing` per token), Groq (`context_window`), Anthropic (`max_input_tokens`, `max_tokens`), Google
 * (`inputTokenLimit`, `displayName`) and Mistral (`max_context_length`, `capabilities`). */
function ownSettings(entry) {
  const perMillion = value => value == null || value === '' ? undefined : (amount => amount === undefined ? undefined : amount * 1e6)(price(Number(value)));
  const input = perMillion(entry.pricing?.prompt), output = perMillion(entry.pricing?.completion);
  // A name that is only the id again (Google's `models/<id>`) says nothing.
  const name = text(entry.display_name ?? entry.displayName, 128) ?? (typeof entry.name === 'string' && !entry.name.endsWith(entry.id) ? text(entry.name, 128) : undefined);
  return defined({
    name,
    contextWindow: positive(entry.context_length ?? entry.context_window ?? entry.max_input_tokens ?? entry.inputTokenLimit ?? entry.max_context_length),
    maxTokens: positive(entry.top_provider?.max_completion_tokens ?? entry.max_completion_tokens ?? entry.max_output_tokens ?? entry.max_tokens ?? entry.outputTokenLimit),
    reasoning: typeof entry.thinking === 'boolean' ? entry.thinking : undefined,
    supportsTools: typeof entry.capabilities?.function_calling === 'boolean' ? entry.capabilities.function_calling : undefined,
    input: typeof entry.capabilities?.vision === 'boolean' ? (entry.capabilities.vision ? ['text', 'image'] : ['text']) : undefined,
    // Prices are listed per token and kept per million.
    cost: input !== undefined && output !== undefined ? defined({input, output, cacheRead: perMillion(entry.pricing?.input_cache_read), cacheWrite: perMillion(entry.pricing?.input_cache_write)}) : undefined,
  });
}

/** `base` with each fact from the first source that states it: the provider's list (`own`), then the id's public
 * description (`known`). A window or price left as `base` had it is marked as borrowed. */
function withFacts(base, known, own) {
  const {name: _listed, cost: listed, ...stated} = own, {name: _described, cost: publicCost, ...publicFacts} = known;
  const cost = listed ? {...(publicCost ?? base.cost), ...listed} : publicCost ?? base.cost;
  const auxEstimated = defined({contextWindow: own.contextWindow ?? known.contextWindow ? undefined : true, cost: listed ?? publicCost ? undefined : true});
  return {...base, ...publicFacts, ...stated, cost, ...(Object.keys(auxEstimated).length ? {auxEstimated} : {})};
}

/** The request that lists `model`'s provider's models, or null when its API has none Aux knows. */
function listRequest(baseline, key) {
  // Multi-protocol providers expose their shared inventory on the OpenAI endpoint.
  const model = baseline.find(model => model.api === 'openai-completions' || model.api === 'openai-responses') ?? baseline[0];
  const base = model.baseUrl?.replace(/\/$/, '');
  if (!base || /[{}]/.test(base)) return null;
  if (model.api === ANTHROPIC)
    return {template: model, url: `${base.endsWith('/v1') ? base : `${base}/v1`}/models?limit=1000`, headers: {'x-api-key': key, 'anthropic-version': '2023-06-01'}, cursor: 'after_id'};
  if (model.api === 'google-generative-ai')
    return {template: model, url: `${base}/models?pageSize=1000`, headers: {'x-goog-api-key': key}, cursor: 'pageToken'};
  if (model.api === 'mistral-conversations')
    return {template: model, url: `${base.endsWith('/v1') ? base : `${base}/v1`}/models`, headers: {authorization: `Bearer ${key}`}, cursor: 'after'};
  if (model.api === 'openai-completions' || model.api === 'openai-responses')
    return {template: model, url: `${base}/models`, headers: {authorization: `Bearer ${key}`}, cursor: 'after'};
  return null;
}

async function listedModels(request, fetch, timeoutMs, reportRefusal) {
  const signal = AbortSignal.timeout(timeoutMs), listed = [], seen = new Set();
  let url = request.url;
  for (let page = 0; page < 20; page++) {
    const response = await fetch(url, {headers: {accept: 'application/json', ...request.headers}, redirect: 'error', signal});
    // The caller that asked hears how the provider refused (a revoked key is a 401), never anything of the key.
    if (!response.ok && reportRefusal) throw Object.assign(new Error(`The provider answered HTTP ${response.status}`), {status: response.status});
    if (!response.ok) return undefined;
    const body = await response.json();
    const entries = request.cursor === 'pageToken' ? body?.models : Array.isArray(body) ? body : body?.data;
    if (!Array.isArray(entries)) return undefined;
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const id = request.cursor === 'pageToken' ? (typeof entry.name === 'string' ? entry.name.replace(/^models\//, '') : undefined) : entry.id;
      if (typeof id === 'string' && id) listed.push({...entry, id});
    }
    const cursor = request.cursor === 'pageToken' ? body.nextPageToken : body.has_more ? body.last_id : undefined;
    if (!cursor && !body.has_more) return [...new Map(listed.map(entry => [entry.id, entry])).values()];
    // An incomplete inventory must never replace the last successful one.
    if (typeof cursor !== 'string' || !cursor || seen.has(cursor)) return undefined;
    seen.add(cursor);
    const next = new URL(request.url);
    next.searchParams.set(request.cursor, cursor);
    url = next.href;
  }
  return undefined;
}

/** `{models, visibleModelIds, listedIds}` from the provider's own list, or undefined when it can't be read.
 * @param {object} options
 * @param {typeof globalThis.fetch} [options.fetch]
 * @param {number} [options.timeoutMs]
 * @param {() => number} [options.now]
 * @param {boolean} [options.reportRefusal] Throws an error carrying the HTTP `status` when the provider refuses the list.
 * @param {{get: () => Promise<Record<string, Record<string, object>>>, refresh: () => Promise<boolean>}} [options.metadataCatalog] */
export async function live(providerId, baseline, key, options = {}) {
  const {fetch = globalThis.fetch, timeoutMs = 10000, now = Date.now, metadataCatalog, reportRefusal = false} = options;
  if (typeof key !== 'string' || !key || !baseline?.length) return undefined;
  const request = listRequest(baseline, key);
  if (!request) return undefined;
  const listed = await listedModels(request, fetch, timeoutMs, reportRefusal);
  if (!listed) return undefined;
  const known = new Map(baseline.map(model => [model.id, model])), fresh = listed.filter(entry => !known.has(entry.id));
  // Asked only for a model the snapshot lacks, and models.dev only for one Aux's catalog does not describe.
  const catalogued = fresh.length ? (await publicCatalog(fetch, now, timeoutMs))[providerId] : undefined;
  const fromAux = new Map((Array.isArray(catalogued) ? catalogued : []).filter(model => typeof model?.id === 'string').map(model => [model.id, model]));
  const dev = fresh.some(entry => !fromAux.has(entry.id))
    ? (await (metadataCatalog ? metadataCatalog.refresh().then(() => metadataCatalog.get()) : modelsDev(fetch, timeoutMs)))?.[modelsDevId(providerId)] ?? {} : {};
  const models = [];
  for (const entry of listed) {
    const own = ownSettings(entry), model = known.get(entry.id);
    if (model) {
      const {name: _listed, cost, ...stated} = own;
      models.push({...model, ...stated, ...(cost ? {cost: {...model.cost, ...cost}} : {}), auxModelSource: 'bundled'});
      continue;
    }
    const entryOf = fromAux.get(entry.id) ?? dev[entry.id], kin = family(entry.id);
    if (!chats(providerId, entry, entryOf)) continue;
    const siblings = kin ? baseline.filter(model => family(model.id) === kin) : [];
    // When the built-in snapshot lacks a family (e.g. Meta's Muse Ember), reuse a same-family models.dev description
    // for abilities/limits while keeping transport strictly from Aux's built-in provider template.
    const devSiblings = !siblings.length && kin
      ? Object.entries(dev).flatMap(([id, candidate]) => {
          if (family(id) !== kin || candidate?.notChat) return [];
          const info = described(candidate);
          return Object.keys(info).length ? [{...info, id}] : [];
        })
      : [];
    const devSibling = devSiblings.length ? closest(entry.id, devSiblings) : undefined;
    // Every chat model the provider lists joins. One with no sibling and no description of its own is called the provider's
    // way with safe sizes, marked estimated, and kept out of the model menu until the person shows or stars it
    // (`auxModelSource: 'provider-list'`).
    // Where requests go, and how, is the sibling's, else the provider's own first model's, which lends none of its numbers.
    const {id: _id, name: _name, supportsTools: _tools, ...sibling} = closest(entry.id, siblings) ?? {};
    const {id: _devId, name: _devName, supportsTools: _devTools, ...devFacts} = devSibling ?? {};
    const {reasoning: _reasoning, input: _input, cost: _cost, contextWindow: _window, maxTokens: _limit, supportsTools: _unknown, thinkingLevelMap: levels, ...transport} = siblings.length ? {} : request.template;
    const facts = entryOf ? described(entryOf) : {};
    const base = siblings.length ? sibling : {...transport, id: entry.id, ...SAFE, ...devFacts};
    const made = withFacts(base, facts, own);
    models.push({...made, ...(!siblings.length && made.reasoning && levels ? {thinkingLevelMap: levels} : {}), id: entry.id, name: own.name ?? facts.name ?? nameOf(entry.id),
      provider: made.provider ?? providerId, auxModelSource: fromAux.has(entry.id) ? 'aux-catalog' : entryOf ? 'models.dev' : siblings.length || devSibling ? 'related-model' : 'provider-list'});
  }
  // `listedIds`: every id the provider's list holds, chat or not, so a reader can check a model against it (image models).
  return models.length ? {models, visibleModelIds: models.map(model => model.id), listedIds: listed.map(entry => entry.id)} : undefined;
}
