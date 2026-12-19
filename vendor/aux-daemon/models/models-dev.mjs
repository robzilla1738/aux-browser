/* See THIRD_PARTY.md for applicable source credits. */
import {createHash} from 'node:crypto';
import {readFile, rename, mkdir, writeFile, unlink} from 'node:fs/promises';
import {dirname} from 'node:path';
import snapshot from './models-dev-snapshot.json' with {type: 'json'};

export const MODELS_DEV_URL = 'https://models.dev/api.json';
/** Aux's provider ids that models.dev lists under another id: the same endpoint and model ids. */
const MODELS_DEV_IDS = Object.freeze({'qwen-token-plan': 'alibaba-token-plan', 'qwen-token-plan-cn': 'alibaba-token-plan-cn', 'qwen-token-plan-individual': 'alibaba-token-plan',
  'kimi-coding': 'kimi-code-plan-global', fireworks: 'fireworks-ai', together: 'togetherai', 'azure-openai-responses': 'azure', 'vercel-ai-gateway': 'vercel'});
export const modelsDevId = providerId => MODELS_DEV_IDS[providerId] ?? providerId;
const FRESH_MS = 5 * 60_000, RETRY_MS = 5 * 60_000, MAX_BYTES = 16 * 1024 * 1024;
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
const positive = value => Number.isFinite(value) && value > 0 ? value : undefined;
const price = value => Number.isFinite(value) && value >= 0 ? value : undefined;
const digest = value => createHash('sha256').update(value).digest('hex');
const safeId = id => typeof id === 'string' && id.length > 0 && id.length <= 256 &&
  !['__proto__', 'prototype', 'constructor'].includes(id) && !/[\x00-\x1f]/.test(id);

const NOT_CHAT = Object.freeze({notChat: true});
const STATUSES = ['deprecated', 'beta', 'alpha'];
const dated = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;
/** What Aux keeps of a model made to produce pictures (models.dev's `type: "image"` with an image output): its name, when
 * it came out, whether it is retired or a preview, and whether it takes a picture to edit. Read by the image tool's model
 * list (apps/daemon/src/models/image-models.ts); the entry stays `notChat`, so no chat picker offers it. */
function imageFacts(entry, input, output) {
  if (entry.type !== 'image' || !output.includes('image')) return undefined;
  return {...(typeof entry.name === 'string' && entry.name.length <= 100 ? {name: entry.name} : {}), ...(dated(entry.release_date) ? {releaseDate: entry.release_date} : {}),
    ...(STATUSES.includes(entry.status) ? {status: entry.status} : {}), edits: input.includes('image')};
}
/** A stored image entry read back: only the fields above, each of its own kind. */
function keptImage(image) {
  if (!object(image)) return undefined;
  return {...(typeof image.name === 'string' && image.name.length <= 100 ? {name: image.name} : {}), ...(dated(image.releaseDate) ? {releaseDate: image.releaseDate} : {}),
    ...(STATUSES.includes(image.status) ? {status: image.status} : {}), edits: image.edits === true};
}
/** Keep only data Aux can safely use to describe a provider-listed text model. A model that reads or writes something
 * other than text alone (an embedding, speech, image, video or realtime model) is kept as `{notChat: true}`, so a
 * provider's list can leave it out of the chat picker whatever its name; an image model keeps its `image` facts beside it. */
export function descriptions(raw) {
  const providers = Object.create(null);
  for (const [providerId, provider] of Object.entries(object(raw) ?? {})) {
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(providerId)) continue;
    const models = Object.create(null);
    for (const [id, entry] of Object.entries(object(provider.models) ?? {})) {
      if (!safeId(id) || !object(entry)) continue;
      const input = entry.modalities?.input, output = entry.modalities?.output;
      // A model that answers in no text is no chat model, whatever else its entry leaves out.
      if (Array.isArray(output) && !output.includes('text')) {
        const image = imageFacts(entry, Array.isArray(input) ? input : [], output);
        models[id] = image ? {notChat: true, image} : NOT_CHAT;
        continue;
      }
      if (!Array.isArray(input) || !Array.isArray(output)) continue;
      if (!input.includes('text') || output.length !== 1 || output[0] !== 'text' || typeof entry.type === 'string' && entry.type !== 'chat') {
        const image = imageFacts(entry, input, output);
        models[id] = image ? {notChat: true, image} : NOT_CHAT;
        continue;
      }
      const contextWindow = positive(entry.limit?.context), maxTokens = positive(entry.limit?.output);
      if (!contextWindow || !maxTokens) continue;
      const cost = object(entry.cost);
      models[id] = {
        ...(typeof entry.name === 'string' && entry.name.length <= 100 ? {name: entry.name} : {}),
        contextWindow, maxTokens,
        ...(typeof entry.reasoning === 'boolean' ? {reasoning: entry.reasoning} : {}),
        ...(typeof entry.tool_call === 'boolean' ? {supportsTools: entry.tool_call} : {}),
        // What a default model is chosen by (apps/daemon/src/models/default-model.ts): when it came out, and whether it is retired or a preview.
        ...(dated(entry.release_date) ? {releaseDate: entry.release_date} : {}),
        ...(STATUSES.includes(entry.status) ? {status: entry.status} : {}),
        input: input.includes('image') ? ['text', 'image'] : ['text'],
        ...(price(cost?.input) !== undefined && price(cost?.output) !== undefined ? {cost: {
          input: cost.input, output: cost.output,
          ...(price(cost.cache_read) !== undefined ? {cacheRead: cost.cache_read} : {}),
          ...(price(cost.cache_write) !== undefined ? {cacheWrite: cost.cache_write} : {}),
        }} : {}),
      };
    }
    if (Object.keys(models).length) providers[providerId] = models;
  }
  return providers;
}

function validCache(value) {
  if (value?.version !== 1 || !object(value.providers) || !Object.keys(value.providers).length) return undefined;
  // Revalidate the disk cache too. A partial or edited file cannot replace the bundled snapshot.
  const providers = Object.create(null);
  for (const [providerId, models] of Object.entries(value.providers)) {
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(providerId) || !object(models)) continue;
    const kept = Object.create(null);
    for (const [id, model] of Object.entries(models)) {
      if (!safeId(id) || !object(model)) continue;
      if (model.notChat === true) {
        const image = keptImage(model.image);
        kept[id] = image ? {notChat: true, image} : NOT_CHAT;
        continue;
      }
      if (!positive(model.contextWindow) || !positive(model.maxTokens) || !Array.isArray(model.input) || !model.input.includes('text')) continue;
      kept[id] = model;
    }
    if (Object.keys(kept).length) providers[providerId] = kept;
  }
  return Object.keys(providers).length ? {...value, providers} : undefined;
}

async function boundedJson(response) {
  if (!response.ok) throw Error('Catalog unavailable');
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_BYTES) throw Error('Catalog too large');
    return text;
  }
  const chunks = []; let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) throw Error('Catalog too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The bundled snapshot's descriptions, by provider: the floor a reader falls back on for a model the live catalog has
 * dropped (apps/daemon/src/models/image-models.ts). */
export const bundledDescriptions = () => validCache(snapshot)?.providers ?? {};

/** A cache read is immediate from disk or bundle. Network refresh never blocks that read. */
/** @param {{file?: string, fetch?: typeof globalThis.fetch, now?: () => number, bundled?: object | string | URL, onChange?: () => void}} [options] */
export function createModelsDevCatalog({file, fetch = globalThis.fetch, now = Date.now, bundled = snapshot, onChange = () => {}} = {}) {
  let current, etag, bodyHash, checkedAt = -Infinity, validatedAt, pending, provenance = 'bundled';
  const load = async () => {
    if (current) return current;
    for (const source of [file, bundled].filter(Boolean)) {
      try {
        const parsed = validCache(typeof source === 'string' || source instanceof URL ? JSON.parse(await readFile(source, 'utf8')) : source);
        if (!parsed) continue;
        current = parsed.providers;
        if (source === file) {
          provenance = 'cache';
          etag = typeof parsed.etag === 'string' ? parsed.etag : undefined;
          bodyHash = typeof parsed.digest === 'string' ? parsed.digest : undefined;
          validatedAt = Number.isFinite(parsed.checkedAt) ? parsed.checkedAt : undefined;
          checkedAt = validatedAt ?? -Infinity;
        }
        break;
      } catch { /* Corrupt or absent cache falls back to the bundled snapshot. */ }
    }
    return current ??= {};
  };
  const refresh = async ({force = false} = {}) => {
    await load();
    if (pending) return pending;
    if (!force && now() - checkedAt < FRESH_MS) return false;
    pending = (async () => {
      try {
        const response = await fetch(MODELS_DEV_URL, {headers: {accept: 'application/json', ...(etag && !force ? {'if-none-match': etag} : {})},
          redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(10000)});
        if (response.status === 304 && etag) { validatedAt = checkedAt = now(); return false; }
        const body = await boundedJson(response), hash = digest(body);
        if (hash === bodyHash) { validatedAt = checkedAt = now(); return false; }
        const providers = descriptions(JSON.parse(body));
        if (!Object.keys(providers).length) throw Error('Empty catalog');
        const next = {version: 1, checkedAt: now(), digest: hash, etag: response.headers?.get?.('etag') ?? undefined, providers};
        if (file) {
          try {
            await mkdir(dirname(file), {recursive: true});
            const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
            try { await writeFile(temp, JSON.stringify(next), {mode: 0o600}); await rename(temp, file); }
            catch (error) { try { await unlink(temp); } catch {} throw error; }
          } catch { /* An unwritable cache does not discard a valid live catalog. */ }
        }
        current = providers; etag = next.etag; bodyHash = hash; validatedAt = checkedAt = next.checkedAt; provenance = 'cache';
        onChange();
        return true;
      } catch { checkedAt = now() - FRESH_MS + RETRY_MS; return false; }
      finally { pending = undefined; }
    })();
    return pending;
  };
  // `read` is what is held now, with no request: for a reader that runs often (choosing a default model).
  return {get: async () => { const providers = await load(); void refresh(); return providers; }, read: load, refresh,
    status: () => ({source: provenance, ...(validatedAt === undefined ? {} : {checkedAt: validatedAt})})};
}
