import type {Api, Model, SimpleStreamOptions} from '@earendil-works/pi-ai';
import {pictureLimits} from '../engine/picture-size.ts';
import {anthropicToolset, geminiToolset, nativeComputer} from '../engine/computer-adapters.ts';

/** The Responses APIs pi-ai sends a tool's picture through as an `input_image` inside `function_call_output`. */
const RESPONSES = new Set(['openai-responses', 'azure-openai-responses', 'openai-codex-responses']);
type Item = {type?: string; output?: unknown};
type Image = {type?: string; detail?: string};

/** pi-ai sends every picture with `detail: "auto"`, which lets OpenAI scale a screenshot down; its computer-use guide asks
 * for `"original"`, which gpt-5.4 and later take, so the model points in the pixels the tool sent and its frame maps
 * exactly (engine/picture-size.ts holds the tools' pictures to what each model takes). Earlier models get `"high"`, their
 * largest. Only a tool's pictures: what the user attached keeps pi-ai's choice. */
export function withToolImageDetail(payload: unknown, detail: 'original' | 'high'): unknown {
  const input = (payload as {input?: unknown} | undefined)?.input;
  if (!Array.isArray(input)) return payload;
  for (const item of input as Item[]) {
    if (item?.type !== 'function_call_output' || !Array.isArray(item.output)) continue;
    for (const part of item.output as Image[]) if (part?.type === 'input_image' && part.detail === 'auto') part.detail = detail;
  }
  return payload;
}

/** The detail a model's tool pictures go at, through pi-ai's payload hook after any hook the caller gave. */
export function toolImageDetailOptions(model: Model<Api>, options: SimpleStreamOptions): SimpleStreamOptions {
  if (!RESPONSES.has(model.api) || !model.input?.includes('image')) return options;
  // `original` where OpenAI documents it; Azure's and the ChatGPT subscription's endpoints get `high`, which every one takes.
  const limits = pictureLimits(model), detail = model.api === 'openai-responses' && limits && limits.maxEdge > 2048 ? 'original' : 'high';
  return {...options, async onPayload(payload, requestModel) {
    return withToolImageDetail(await options.onPayload?.(payload, requestModel) ?? payload, detail);
  }};
}

/** A chat offering a provider's native computer tools sends its toolset in place of the individual action declarations. */
export function computerToolsetOptions(model: Model<Api>, options: SimpleStreamOptions): SimpleStreamOptions {
  const native = nativeComputer(model);
  if (!native) return options;
  const toolset = native === 'anthropic' ? anthropicToolset : geminiToolset;
  return {...options, async onPayload(payload, requestModel) {
    return toolset(await options.onPayload?.(payload, requestModel) ?? payload);
  }};
}
