/** How a model is asked for a picture (tools/image-requests.ts builds each): OpenAI's and xAI's image endpoints, Gemini's
 * generateContent, Vercel AI Gateway's image endpoints, its chat completions for a chat model that also draws, and
 * OpenRouter's image endpoint. */
export type ImageFamily = 'openai' | 'xai' | 'google' | 'gateway-images' | 'gateway-chat' | 'openrouter';
export interface ImageModel {
  provider: string;
  id: string;
  name: string;
  family: ImageFamily;
  /** Takes a picture to edit, where the list says; undefined where it does not say. */
  edits?: boolean;
  /** Release time, ms. */
  released?: number;
  /** The list price of one picture in dollars, where the provider's own list gives one. */
  perImage?: number;
  /** models.dev marks it deprecated: listed for a choice by hand, the default only where no current model is left. */
  deprecated?: boolean;
}
/** What models.dev keeps of an image model. */
export type ImageFacts = {name?: string; releaseDate?: string; status?: string; edits?: boolean};

/** The providers whose key also reaches image models, in the order a default is looked for, with what to call each. */
export const IMAGE_PROVIDERS: Readonly<Record<string, string>> = Object.freeze({openai: 'OpenAI', google: 'Google', xai: 'xAI', 'vercel-ai-gateway': 'Vercel AI Gateway', openrouter: 'OpenRouter'});
export const IMAGE_PROVIDER_IDS = Object.freeze(Object.keys(IMAGE_PROVIDERS));
const DIRECT: Readonly<Record<string, ImageFamily>> = {openai: 'openai', google: 'google', xai: 'xai'};
export const VERCEL_BASE = 'https://ai-gateway.vercel.sh/v1', OPENROUTER_IMAGE_MODELS = 'https://openrouter.ai/api/v1/images/models';

const LIST_BYTES = 8 * 1024 * 1024;
/** A provider's model list as JSON: five seconds and 8 MB at most, no redirect followed. */
export async function readImageList(url: string, apiKey?: string): Promise<unknown> {
  const response = await fetch(url, {headers: {accept: 'application/json', ...apiKey ? {authorization: `Bearer ${apiKey}`} : {}}, redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(5000)});
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    if ((bytes += chunk.byteLength) > LIST_BYTES) throw new Error('The model list is too large.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const named = (value: unknown, id: string) => typeof value === 'string' && value.trim() && value.length <= 200 ? value.trim() : id;
const validId = (id: unknown): id is string => typeof id === 'string' && !!id.trim() && id.length <= 256 && !/[\x00-\x1f\s]/.test(id);
const seconds = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value * 1000 : undefined;
const dollars = (value: unknown) => {
  const amount = typeof value === 'number' || typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(amount) && amount > 0 ? amount : undefined;
};
/** A model with the fields its list did not give left out. */
const present = (fields: {[Key in keyof ImageModel]: ImageModel[Key] | undefined}) => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as unknown as ImageModel;

/** A direct provider's image models, from what models.dev says of them (`described`, the live catalog as held) over what the
 * bundled snapshot said (`floor`): a beta or alpha one is left out, a deprecated one is kept and marked. models.dev dropping
 * an entry doesn't mean the provider stopped serving it: one only the floor has stays while the provider's own list
 * (`listed`, every id it holds) has it, or while that list hasn't been read. */
export function describedImageModels(provider: string, described: Readonly<Record<string, {image?: ImageFacts}>>, floor: Readonly<Record<string, {image?: ImageFacts}>> = {}, listed?: readonly string[]): ImageModel[] {
  const family = DIRECT[provider];
  if (!family) return [];
  const served = listed && new Set(listed);
  const kept = (id: string) => !!described[id]?.image || !served || served.has(id);
  return Object.entries({...floor, ...described}).flatMap(([id, {image}]) => !image || (image.status && image.status !== 'deprecated') || !validId(id) || !kept(id) ? []
    : [present({provider, id, name: named(image.name, id), family, edits: image.edits === true, released: Date.parse(image.releaseDate ?? '') || undefined, perImage: undefined,
      deprecated: image.status === 'deprecated' || undefined})]);
}
/** Vercel AI Gateway's own list (`GET /v1/models`): a model of `type: "image"` goes to its image endpoints; a chat model
 * that also puts out pictures (`type: "language"`, `image` among its outputs, tagged for image generation) to chat completions. */
export function vercelImageModels(body: unknown): ImageModel[] {
  const listed = record(body).data;
  return (Array.isArray(listed) ? listed : []).flatMap(value => {
    const entry = record(value), id = entry.id, modalities = record(entry.modalities), output = Array.isArray(modalities.output) ? modalities.output : [], tags = Array.isArray(entry.tags) ? entry.tags : [];
    if (!validId(id)) return [];
    const family: ImageFamily | undefined = entry.type === 'image' ? 'gateway-images' : entry.type === 'language' && output.includes('image') && tags.includes('image-generation') ? 'gateway-chat' : undefined;
    if (!family) return [];
    return [present({provider: 'vercel-ai-gateway', id, name: named(entry.name, id), family, edits: Array.isArray(modalities.input) && modalities.input.includes('image') ? true : undefined,
      released: seconds(entry.released), perImage: dollars(record(entry.pricing).image)})];
  });
}
/** OpenRouter's image models (`GET /api/v1/images/models`). */
export function openRouterImageModels(body: unknown): ImageModel[] {
  const listed = record(body).data;
  return (Array.isArray(listed) ? listed : []).flatMap(value => {
    const entry = record(value), id = entry.id, architecture = record(entry.architecture);
    if (!validId(id) || !Array.isArray(architecture.output_modalities) || !architecture.output_modalities.includes('image')) return [];
    return [present({provider: 'openrouter', id, name: named(entry.name, id), family: 'openrouter' as const,
      edits: Array.isArray(architecture.input_modalities) ? architecture.input_modalities.includes('image') : undefined, released: seconds(entry.created), perImage: undefined})];
  });
}

/** Words of an id or name that mark a preview, a model made for one job, or one sold for speed. */
const NOT_GENERAL = new Set(['preview', 'beta', 'alpha', 'exp', 'experimental', 'edit', 'fill', 'inpaint', 'upscale', 'vector', 'utility', 'styles', 'panorama', 'video', 'fast', 'turbo', 'highspeed', 'schnell']);
/** Words that mark the small tier and the top tier: the default is the one between them where there is one. (`nano` is not
 * one here: it is in the name of every Google image model.) */
const SMALL = new Set(['lite', 'mini', 'small', 'tiny', 'klein']), TOP = new Set(['pro', 'max', 'ultra', 'large']);
/** The labs Aux connects directly, as a gateway names them: on a list of many makers the default is one of theirs. */
const HOUSE = ['openai', 'google', 'xai', 'x-ai', 'spacexai'];
const CURRENT_MS = 180 * 86_400_000;
const wordsOf = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/);
const hasWord = (model: ImageModel, words: ReadonlySet<string>) => wordsOf(`${model.id.slice(model.id.indexOf('/') + 1)} ${model.name}`).some(word => words.has(word));
const isDated = (id: string) => wordsOf(id).some(word => /^\d{6,8}$/.test(word));

/** A provider's default image model, by the kind of rule its default chat model is chosen by (default-model.ts): left out
 * are the models whose id or name says preview, one job or a speed variant; of the rest, on a gateway those of the first
 * lab Aux connects directly that has any; of those, the ones released in the 180 days up to the newest; then the standard
 * tier before the small and the top one, the newer release, an alias before a dated snapshot, and the list's order. With
 * nothing left, the list's first. */
export function preferredImageModel(all: readonly ImageModel[]): ImageModel | undefined {
  // A deprecated model is the default only where no current one is left.
  const current = all.filter(model => !model.deprecated), models = current.length ? current : all;
  const general = models.filter(model => !hasWord(model, NOT_GENERAL)), maker = (model: ImageModel) => model.id.includes('/') ? model.id.slice(0, model.id.indexOf('/')).toLowerCase() : '';
  const house = HOUSE.map(lab => general.filter(model => maker(model) === lab)).find(own => own.length) ?? general;
  const newest = Math.max(...house.map(model => model.released ?? NaN).filter(Number.isFinite));
  const recent = house.filter(model => !((model.released ?? NaN) < newest - CURRENT_MS));
  const tier = (model: ImageModel) => hasWord(model, SMALL) ? 1 : hasWord(model, TOP) ? 2 : 0;
  return recent.toSorted((a, b) => tier(a) - tier(b) || (b.released ?? 0) - (a.released ?? 0) || Number(isDated(a.id)) - Number(isDated(b.id)))[0] ?? models[0];
}
/** The model a chat's image tool uses: the person's choice while the account can use it, else the default of the first
 * image provider (in `IMAGE_PROVIDERS`' order) that has a model. */
export function chosenImageModel(available: readonly ImageModel[], saved?: {provider?: string; modelId?: string} | null): ImageModel | undefined {
  const picked = saved && available.find(model => model.provider === saved.provider && model.id === saved.modelId);
  if (picked) return picked;
  for (const provider of IMAGE_PROVIDER_IDS) {
    const preferred = preferredImageModel(available.filter(model => model.provider === provider));
    if (preferred) return preferred;
  }
  return undefined;
}
