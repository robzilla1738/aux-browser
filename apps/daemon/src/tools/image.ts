import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import path from 'node:path';
import {Type} from 'typebox';
import {IMAGE_TOOL, IMAGE_TOOL_NAME} from '../prompts/image.ts';
import {IMAGE_PROVIDERS, type ImageModel} from '../models/image-models.ts';
import {formatSize, resolveToolPath, text, type Tool, type ToolContext} from './common.ts';
import {sniffImage} from './files.ts';
import {timeoutScope} from './helpers.ts';
import {imageFailure, imagePlan, readImageReply, type ImageReply, type ImageShape} from './image-requests.ts';
import {realPath} from './sandbox.ts';
import {writeNewSessionFile} from './session-tmp.ts';

/** The providers' own most: 10 pictures a call (OpenAI's and xAI's `n`), 16 pictures to edit (OpenAI's edits) and a 32,000
 * character prompt (OpenAI's GPT Image). A provider that takes less says so in its own error. */
export const MAX_IMAGES = 10, MAX_INPUT_IMAGES = 16, MAX_PROMPT_CHARS = 32_000, MAX_INPUT_BYTES = 8 * 1024 * 1024, MAX_IMAGE_BYTES = 24 * 1024 * 1024;
/** One reply may carry every picture asked for as base64 (4 bytes for 3), with room for the reply around them. */
export const MAX_REPLY_BYTES = Math.ceil(MAX_IMAGES * MAX_IMAGE_BYTES * 4 / 3) + 1024 * 1024, IMAGE_TIMEOUT_MS = 180_000;
/** How many of its own pictures a chat remembers by their content, so that editing one again needs no card. */
const REMEMBERED = 64;
export const READ_ONLY_REFUSAL = 'This chat is Read only. Generating an image sends the prompt to a provider and is charged to the user’s key, so it needs Auto or Full access.';
export const NO_IMAGE_MODEL = 'No image model is available. Connect OpenAI, Google, xAI, Vercel AI Gateway or OpenRouter in Settings › Models.';
export const NOT_ALLOWED = 'The user did not allow this picture to be sent.';
const INPUT_TYPES: Readonly<Record<string, string>> = {'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp'}, OUTPUT_TYPES: Readonly<Record<string, string>> = {...INPUT_TYPES, 'image/gif': 'gif'};

export interface ImageToolHost {
  /** The image model in use now and its provider's key, or undefined with none (the model manager's `resolveImageModel`). */
  resolve(): Promise<{model: ImageModel; apiKey: string} | undefined>;
  /** The chat's access mode now. */
  access(): string;
  /** Ask before acting is on for this chat and there is a person to ask. */
  asksFirst(): boolean;
  /** Raises the approval card for sending `paths` to the provider; true when the person allows it. */
  ask(toolCallId: string, request: {prompt: string; images: string[]; provider: string}, signal?: AbortSignal): Promise<boolean>;
  /** The content hashes of the pictures this tool made for the chat, and the list to keep after a call. */
  made(): readonly string[];
  remember(hashes: string[]): void;
  /** Tests: the request, and how long a call may take. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}
type Args = {prompt: string; images?: string[]; count?: number; shape?: ImageShape; name?: string};

const inside = (root: string, target: string) => {
  const relative = path.relative(root, target);
  return !!relative && !relative.startsWith('..') && !path.isAbsolute(relative);
};
const hashOf = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
/** A file name stem from the given name or the prompt's first words: lower-case letters, digits and hyphens, 48 at most. */
export const imageStem = (given: string) => given.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 48).replace(/-+$/, '') || 'image';
/** Dollars as the chat shows them: cents, and tenths or hundredths of a cent only where there are any. */
export const formatCost = (cost: number) => `$${cost.toFixed(4).replace(/0{1,2}$/, '')}`;

/** A passed picture: a regular file read through no link, of a kind the providers take, within the size limit. */
async function readInput(file: string): Promise<{data: Buffer; mimeType: string}> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`${file} is not a file.`);
    if (stat.size > MAX_INPUT_BYTES) throw new Error(`${file} is ${formatSize(stat.size)}; a picture to edit may be ${formatSize(MAX_INPUT_BYTES)} at most.`);
    const data = Buffer.alloc(stat.size), {bytesRead} = await handle.read(data, 0, data.length, 0), mimeType = sniffImage(data);
    if (bytesRead !== stat.size || !mimeType || !INPUT_TYPES[mimeType]) throw new Error(`${file} is not a PNG, JPEG or WebP picture.`);
    return {data, mimeType};
  } finally {
    await handle.close();
  }
}

/** One call's reply, read up to the limit; a failure in the words imageFailure gives it. */
async function ask(fetcher: typeof fetch, model: ImageModel, call: {url: string; headers: Record<string, string>; body: unknown}, signal: AbortSignal): Promise<ImageReply> {
  const name = IMAGE_PROVIDERS[model.provider] ?? model.provider;
  let response: Response;
  try {
    response = await fetcher(call.url, {method: 'POST', headers: call.headers, body: JSON.stringify(call.body), redirect: 'error', credentials: 'omit', signal});
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error(`Couldn’t reach ${name}. Check the network, then try again.`);
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body ?? []) {
    if ((bytes += chunk.byteLength) > MAX_REPLY_BYTES) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`${name} sent more than ${formatSize(MAX_REPLY_BYTES)}; ask for fewer pictures.`);
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    body = undefined;
  }
  if (!response.ok) throw new Error(imageFailure(model, response.status, body ?? {message: raw}));
  if (body === undefined) throw new Error(`${name} returned a reply Aux could not read.`);
  return readImageReply(model.family, body);
}

export function createImageTool(context: ToolContext, host: ImageToolHost): Tool<Args> {
  const {params} = IMAGE_TOOL, shape = Type.Union([Type.Literal('square'), Type.Literal('landscape'), Type.Literal('portrait')], {description: params.shape});
  return {
    name: IMAGE_TOOL_NAME, label: 'Generate image', description: IMAGE_TOOL.description,
    parameters: Type.Object({prompt: Type.String({minLength: 1, maxLength: MAX_PROMPT_CHARS, description: params.prompt}),
      images: Type.Optional(Type.Array(Type.String(), {maxItems: MAX_INPUT_IMAGES, description: params.images})),
      count: Type.Optional(Type.Integer({minimum: 1, maximum: MAX_IMAGES, description: params.count})), shape: Type.Optional(shape),
      name: Type.Optional(Type.String({maxLength: 80, description: params.name}))}),
    async execute(toolCallId, {prompt, images: given = [], count = 1, shape: wanted, name}, signal) {
      if (host.access() === 'read-only') throw new Error(READ_ONLY_REFUSAL);
      prompt = prompt.trim();
      if (!prompt) throw new Error('The prompt is empty.');
      if (prompt.length > MAX_PROMPT_CHARS) throw new Error(`The prompt is ${prompt.length} characters; ${MAX_PROMPT_CHARS} at most.`);
      if (!Number.isInteger(count) || count < 1 || count > MAX_IMAGES) throw new Error(`count is 1 to ${MAX_IMAGES}.`);
      if (given.length > MAX_INPUT_IMAGES) throw new Error(`${MAX_INPUT_IMAGES} pictures to edit at most.`);
      const resolved = await host.resolve();
      if (!resolved) throw new Error(NO_IMAGE_MODEL);
      const {model, apiKey} = resolved, provider = IMAGE_PROVIDERS[model.provider] ?? model.provider;
      // Each passed picture is read after the chat's own permission for its path (a card for one outside its folders).
      const inputs: {file: string; data: Buffer; mimeType: string}[] = [];
      for (const each of given) {
        const requested = resolveToolPath(context, each);
        if (!context.permittedFile) await context.permit?.('read', requested);
        const file = context.permittedFile ? await context.permittedFile('read', requested, toolCallId, signal) : requested;
        inputs.push({file, ...await readInput(file)});
      }
      // What the person attached, and what this tool made, are theirs to send. Anything else may be a page's content.
      const attachments = realPath(path.join(context.taskDir, 'attachments')), own = new Set(host.made());
      const foreign = inputs.filter(input => !own.has(hashOf(input.data)) && !inside(attachments, realPath(input.file)));
      if (foreign.length && host.asksFirst() && !await host.ask(toolCallId, {prompt, images: foreign.map(input => input.file), provider}, signal)) throw new Error(NOT_ALLOWED);
      signal?.throwIfAborted();
      if (host.access() === 'read-only') throw new Error(READ_ONLY_REFUSAL);

      const plan = imagePlan(model, apiKey, {prompt, count, shape: wanted, inputs}), timeoutMs = host.timeoutMs ?? IMAGE_TIMEOUT_MS;
      using scope = timeoutScope({timeoutMs, parentSignal: signal});
      const settled = await Promise.allSettled(plan.calls.map(call => ask(host.fetch ?? fetch, model, call, scope.signal)));
      // Stop ends the call as Stop; the tool's own limit says so in words.
      signal?.throwIfAborted();
      if (scope.signal.aborted) throw new Error(`${provider} did not answer within ${Math.round(timeoutMs / 1000)} seconds. Try again, or choose another image model in Settings › Models.`);
      const replies = settled.flatMap(result => result.status === 'fulfilled' ? [result.value] : []), failures = settled.flatMap(result => result.status === 'rejected' ? [(result.reason as Error).message] : []);
      const pictures = replies.flatMap(reply => reply.images).slice(0, count);
      if (!pictures.length) {
        const refusal = replies.map(reply => reply.refusal).find(Boolean);
        throw new Error(failures[0] ?? (refusal ? `${provider} made no picture: ${refusal.slice(0, 300)}` : `${provider} answered without a picture.`));
      }
      const stem = imageStem(name || prompt.split(/\s+/).slice(0, 6).join(' ')), saved: {path: string; mimeType: string; bytes: number}[] = [], hashes: string[] = [];
      for (const {data} of pictures) {
        const mimeType = sniffImage(data), extension = mimeType && OUTPUT_TYPES[mimeType];
        if (!mimeType || !extension || data.length > MAX_IMAGE_BYTES) continue;
        const file = await (context.awaited ?? (async <R>(work: () => R) => work()))(() => writeNew(context.taskDir, stem, extension, data));
        saved.push({path: `artifacts/${path.basename(file)}`, mimeType, bytes: data.length});
        hashes.push(hashOf(data));
      }
      if (!saved.length) throw new Error(`${provider} returned something that is not a picture Aux can save (PNG, JPEG, WebP or GIF, ${formatSize(MAX_IMAGE_BYTES)} at most).`);
      host.remember([...host.made(), ...hashes].slice(-REMEMBERED));

      const withPictures = replies.filter(reply => reply.images.length), reported = withPictures.every(reply => reply.cost !== undefined);
      const cost = reported ? withPictures.reduce((sum, reply) => sum + reply.cost!, 0) : model.perImage === undefined ? undefined : model.perImage * saved.length;
      const sum = (pick: (usage: NonNullable<ImageReply['usage']>) => number | undefined) => replies.reduce<number | undefined>((total, reply) => {
        const value = reply.usage && pick(reply.usage);
        return value === undefined ? total : (total ?? 0) + value;
      }, undefined);
      const inputTokens = sum(usage => usage.inputTokens), outputTokens = sum(usage => usage.outputTokens);
      const lines = [saved.length === 1 ? 'Saved 1 picture:' : `Saved ${saved.length} pictures:`, ...saved.map(file => `${file.path} (${formatSize(file.bytes)})`),
        `Model: ${model.name} (${provider}).${cost === undefined ? '' : ` Cost: ${formatCost(cost)}${reported ? '' : ' at the list price'}.`}`,
        ...plan.shapeApplied ? [] : [`The shape was not asked for: ${provider} documents no shape option for this call.`],
        ...saved.length < count ? [`${count - saved.length} of ${count} did not come back.${failures[0] ? ` ${failures[0]}` : ''}`] : [],
        'The user sees them with this turn’s files.'];
      return text(lines.join('\n'), {images: saved, model: {provider: model.provider, modelId: model.id, name: model.name}, providerName: provider,
        ...cost === undefined ? {} : {cost, costSource: reported ? 'reported' : 'listed'},
        ...inputTokens === undefined && outputTokens === undefined ? {} : {usage: {...inputTokens === undefined ? {} : {inputTokens}, ...outputTokens === undefined ? {} : {outputTokens}}}});
    },
  };
}

/** `data` as a new file `artifacts/<stem>.<extension>`, or `<stem>-2`, `-3`… when that name is taken (a link under the
 * name counts as taken, and is never followed). */
function writeNew(taskDir: string, stem: string, extension: string, data: Buffer): string {
  for (let copy = 1; ; copy++) {
    try {
      return writeNewSessionFile(taskDir, ['artifacts'], `${stem}${copy === 1 ? '' : `-${copy}`}.${extension}`, data);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || copy >= 1000) throw error;
    }
  }
}
