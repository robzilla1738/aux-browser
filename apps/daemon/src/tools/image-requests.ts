import {IMAGE_PROVIDERS, VERCEL_BASE, type ImageModel} from '../models/image-models.ts';

export type ImageShape = 'square' | 'landscape' | 'portrait';
export interface ImageAsk {
  prompt: string;
  count: number;
  shape?: ImageShape | undefined;
  /** Pictures to edit or follow. */
  inputs: readonly {mimeType: string; data: Buffer}[];
}
export interface ImageCall {url: string; headers: Record<string, string>; body: Record<string, unknown>}
export interface ImagePlan {
  calls: ImageCall[];
  /** False when a shape was asked for and the provider documents no way to ask it of this call. */
  shapeApplied: boolean;
}
export interface ImageReply {
  images: {data: Buffer; mimeType?: string}[];
  /** Dollars, when the provider's reply states what it charged. */
  cost?: number;
  usage?: {inputTokens?: number; outputTokens?: number};
  /** Why there is no picture, in the provider's words, when it says. */
  refusal?: string;
}

const OPENAI_BASE = 'https://api.openai.com/v1', XAI_BASE = 'https://api.x.ai/v1', GOOGLE_BASE = 'https://generativelanguage.googleapis.com/v1beta', OPENROUTER_BASE = 'https://openrouter.ai/api/v1';
const RATIO: Readonly<Record<ImageShape, string>> = {square: '1:1', landscape: '3:2', portrait: '2:3'};
const OPENAI_SIZE: Readonly<Record<ImageShape, string>> = {square: '1024x1024', landscape: '1536x1024', portrait: '1024x1536'};
const TICKS_PER_DOLLAR = 10_000_000_000;
const dataUrl = ({mimeType, data}: ImageAsk['inputs'][number]) => `data:${mimeType};base64,${data.toString('base64')}`;
const repeated = <T>(count: number, make: () => T) => Array.from({length: count}, make);
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const amount = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

/** The calls that ask `model` for the pictures. */
export function imagePlan(model: ImageModel, apiKey: string, {prompt, count, shape, inputs}: ImageAsk): ImagePlan {
  const bearer = {authorization: `Bearer ${apiKey}`, 'content-type': 'application/json'}, editing = inputs.length > 0;
  switch (model.family) {
    case 'openai': return {shapeApplied: true, calls: [{url: `${OPENAI_BASE}/images/${editing ? 'edits' : 'generations'}`, headers: bearer,
      body: {model: model.id, prompt, n: count, ...shape ? {size: OPENAI_SIZE[shape]} : {}, ...editing ? {images: inputs.map(input => ({image_url: dataUrl(input)}))} : {}}}]};
    case 'xai': {
      if (!editing) return {shapeApplied: true, calls: [{url: `${XAI_BASE}/images/generations`, headers: bearer, body: {model: model.id, prompt, n: count, response_format: 'b64_json', ...shape ? {aspect_ratio: RATIO[shape]} : {}}}]};
      const pictures = inputs.map(input => ({url: dataUrl(input), type: 'image_url'}));
      return {shapeApplied: !shape, calls: repeated(count, () => ({url: `${XAI_BASE}/images/edits`, headers: bearer,
        body: {model: model.id, prompt, response_format: 'b64_json', ...pictures.length === 1 ? {image: pictures[0]} : {images: pictures}}}))};
    }
    case 'google': return {shapeApplied: true, calls: repeated(count, () => ({url: `${GOOGLE_BASE}/models/${encodeURIComponent(model.id)}:generateContent`,
      headers: {'x-goog-api-key': apiKey, 'content-type': 'application/json'},
      body: {contents: [{parts: [{text: prompt}, ...inputs.map(({mimeType, data}) => ({inline_data: {mime_type: mimeType, data: data.toString('base64')}}))]}],
        generationConfig: {responseModalities: ['TEXT', 'IMAGE'], ...shape ? {imageConfig: {aspectRatio: RATIO[shape]}} : {}}}}))};
    case 'gateway-images': return editing
      ? {shapeApplied: !shape, calls: repeated(count, () => ({url: `${VERCEL_BASE}/images/edits`, headers: bearer, body: {model: model.id, prompt, images: inputs.map(input => ({image_url: dataUrl(input)}))}}))}
      : {shapeApplied: !shape, calls: [{url: `${VERCEL_BASE}/images/generations`, headers: bearer, body: {model: model.id, prompt, n: count, response_format: 'b64_json'}}]};
    case 'gateway-chat': return {shapeApplied: !shape, calls: repeated(count, () => ({url: `${VERCEL_BASE}/chat/completions`, headers: bearer,
      body: {model: model.id, modalities: ['text', 'image'], messages: [{role: 'user', content: editing
        ? [{type: 'text', text: prompt}, ...inputs.map(input => ({type: 'image_url', image_url: {url: dataUrl(input)}}))] : prompt}]}}))};
    case 'openrouter': return {shapeApplied: true, calls: repeated(count, () => ({url: `${OPENROUTER_BASE}/images`, headers: bearer,
      body: {model: model.id, prompt, ...shape ? {aspect_ratio: RATIO[shape]} : {}, ...editing ? {input_references: inputs.map(input => ({type: 'image_url', image_url: {url: dataUrl(input)}}))} : {}}}))};
  }
}

const decoded = (value: unknown): Buffer | undefined => {
  if (typeof value !== 'string' || !value) return undefined;
  const data = Buffer.from(value, 'base64');
  return data.length ? data : undefined;
};
/** A `data:` URL's picture; any other address is not fetched. */
const fromDataUrl = (value: unknown) => {
  const found = typeof value === 'string' ? value.match(/^data:([a-z0-9.+/-]+);base64,(.+)$/is) : null, data = found && decoded(found[2]);
  return found && data ? {data, mimeType: found[1]!.toLowerCase()} : undefined;
};
const tokens = (usage: Record<string, unknown>, input: string[], output: string[]) => {
  const first = (names: string[]) => names.map(name => amount(usage[name])).find(value => value !== undefined);
  const inputTokens = first(input), outputTokens = first(output);
  return inputTokens === undefined && outputTokens === undefined ? {} : {usage: {...inputTokens === undefined ? {} : {inputTokens}, ...outputTokens === undefined ? {} : {outputTokens}}};
};

/** What one call's JSON reply holds. */
export function readImageReply(family: ImageModel['family'], body: unknown): ImageReply {
  const reply = record(body), usage = record(reply.usage);
  if (family === 'google') {
    const candidates = list(reply.candidates).map(record), parts = candidates.flatMap(candidate => list(record(candidate.content).parts).map(record));
    const images = parts.flatMap(part => {
      const inline = record(part.inlineData ?? part.inline_data), data = decoded(inline.data), mimeType = inline.mimeType ?? inline.mime_type;
      return data ? [{data, ...typeof mimeType === 'string' ? {mimeType} : {}}] : [];
    });
    const said = parts.map(part => part.text).filter((text): text is string => typeof text === 'string' && !!text.trim()).join(' ').trim();
    const blocked = record(reply.promptFeedback).blockReason ?? candidates.map(candidate => candidate.finishReason).find(reason => typeof reason === 'string' && reason !== 'STOP');
    const refusal = images.length ? undefined : [typeof blocked === 'string' ? blocked : '', said].filter(Boolean).join(': ') || undefined;
    return {images, ...tokens(record(reply.usageMetadata), ['promptTokenCount'], ['candidatesTokenCount']), ...refusal ? {refusal} : {}};
  }
  if (family === 'gateway-chat') {
    const message = record(record(list(reply.choices)[0]).message);
    const images = list(message.images).flatMap(image => fromDataUrl(record(record(image).image_url).url) ?? []);
    const said = typeof message.content === 'string' ? message.content.trim() : '';
    return {images, ...tokens(usage, ['prompt_tokens'], ['completion_tokens']), ...!images.length && said ? {refusal: said} : {}};
  }
  const images = list(reply.data).map(record).flatMap(entry => {
    const data = decoded(entry.b64_json), mimeType = entry.mime_type ?? entry.media_type;
    return data ? [{data, ...typeof mimeType === 'string' ? {mimeType} : {}}] : [];
  });
  const ticks = family === 'xai' ? amount(usage.cost_in_usd_ticks) : undefined, cost = ticks !== undefined ? ticks / TICKS_PER_DOLLAR : family === 'openrouter' ? amount(usage.cost) : undefined;
  return {images, ...cost === undefined ? {} : {cost}, ...tokens(usage, ['input_tokens', 'prompt_tokens'], ['output_tokens', 'completion_tokens'])};
}

const CREDIT = /insufficient[\s_-]*(?:quota|credits?|balance|funds)|credit balance is too low|payment[\s_-]*required|billing[\s_-]*(?:hard[\s_-]*)?limit|out of credits?/i;
const CONTENT = /moderation|content[\s_-]*policy|safety|prohibited|usage guidelines/i;
/** A failed call as the chat's own provider errors read (the extension's chat/error-kind.ts): what went wrong and what the
 * person can do, then the provider's own words. */
export function imageFailure(model: ImageModel, status: number, body: unknown): string {
  const name = IMAGE_PROVIDERS[model.provider] ?? model.provider, error = record(body).error, detail = record(error);
  const said = [typeof error === 'string' ? error : detail.message, record(body).message].find((text): text is string => typeof text === 'string' && !!text.trim())?.trim().slice(0, 300) ?? '';
  const code = `${typeof detail.code === 'string' ? detail.code : ''} ${typeof detail.type === 'string' ? detail.type : ''}`;
  const withSaid = (text: string) => said ? `${text} ${name} said: ${said}` : text;
  if (status === 401 || status === 403) return withSaid(`${name} did not accept the API key (HTTP ${status}). Update the provider in Settings › Models.`);
  if (status === 402 || CREDIT.test(`${code} ${said}`)) return withSaid(`${name} is out of credits. Add credits with them, or choose another image model in Settings › Models.`);
  if (CONTENT.test(`${code} ${said}`)) return withSaid(`${name} refused this request under its content rules.`);
  if (status === 429) return withSaid(`${name} is limiting requests right now. Wait a moment and retry.`);
  if (status === 404) return withSaid(`${name} does not offer ${model.name} to this key. Choose another image model in Settings › Models.`);
  if (status >= 500) return withSaid(`${name} returned a server error (HTTP ${status}). Try again in a few minutes.`);
  return withSaid(`${name} could not make the image (HTTP ${status}).`);
}
