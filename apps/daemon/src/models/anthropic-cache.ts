import type {Api, Model, SimpleStreamOptions} from '@earendil-works/pi-ai';

type Block = {type?: string; text?: string; cache_control?: unknown};
type Payload = {messages?: {role?: string; content?: unknown; tool_calls?: unknown[]}[]; system?: unknown; tools?: unknown};
/** The two payloads that carry Anthropic's marks: Anthropic Messages, and Chat Completions with `cacheControlFormat:
 * 'anthropic'` (Claude through a gateway or router), where tool results are `tool` messages and calls are `tool_calls`. */
type MarkedApi = 'anthropic-messages' | 'openai-completions';

/** Anthropic finds a cached prefix by looking back from each breakpoint over about 20 content blocks; pi-ai marks only the
 * conversation's last block. A tool round of ten parallel calls adds twenty blocks or more (each call and its result), so
 * the previous request's mark, where the provider cached the conversation, is out of reach and the whole conversation is
 * written to the cache again. Aux trusts the lookup this far back, short of the documented figure. */
export const BREAKPOINT_REACH = 15;
// The block types pi-ai itself marks at the end of a conversation (`anthropic-messages.js` `convertMessages`).
const MAX_BREAKPOINTS = 4, MARKABLE = new Set(['text', 'image', 'tool_result', 'tool_addition', 'tool_removal']);

const blocksOf = (content: unknown): Block[] => Array.isArray(content) ? content as Block[] : [];
const marks = (blocks: unknown) => blocksOf(blocks).filter(block => block?.cache_control).length;
/** The provider's blocks for a message: its content's, and on Chat Completions one per tool call. */
const blockCount = (message: NonNullable<Payload['messages']>[number]) => Math.max(1, blocksOf(message.content).length + (message.tool_calls?.length ?? 0));
/** Where pi-ai marks a message's content: its last block on Anthropic Messages, its last text on Chat Completions
 * (`openai-completions.js` `addCacheControlToTextContent`). */
const markOf = (content: Block[], api: MarkedApi) => api === 'anthropic-messages' ? content.at(-1) : content.findLast(block => block.type === 'text');

/** A second conversation breakpoint on the previous request's mark when the latest round moved the last one out of
 * reach: the end of the message before the latest reply (the user's, or a tool's result), which is where pi-ai put the
 * mark that cached the request that reply answered. Within the four breakpoints a request may carry; otherwise the
 * payload as it was. */
export function withPreviousBreakpoint(payload: unknown, api: MarkedApi): unknown {
  const messages = (payload as Payload | undefined)?.messages;
  if (!Array.isArray(messages)) return payload;
  const control = markOf(blocksOf(messages.at(-1)?.content), api)?.cache_control;
  const reply = messages.findLastIndex(message => message.role === 'assistant'), previous = messages[reply - 1];
  if (!control || reply < 1 || (previous?.role !== 'user' && previous?.role !== 'tool')) return payload;
  // A text message was a block of its own when it ended the previous request, and pi-ai marked it so.
  const content = typeof previous.content === 'string' ? [{type: 'text', text: previous.content}] as Block[] : blocksOf(previous.content), mark = markOf(content, api);
  if (!mark || mark.cache_control || !MARKABLE.has(mark.type ?? '')) return payload;
  const added = messages.slice(reply).reduce((count, message) => count + blockCount(message), 0);
  const {system, tools} = payload as Payload;
  if (added <= BREAKPOINT_REACH || marks(system) + marks(tools) + messages.reduce((count, message) => count + marks(message.content), 0) >= MAX_BREAKPOINTS) return payload;
  mark.cache_control = control;
  previous.content = content;
  return payload;
}

/** Every request with Anthropic's marks carries the second breakpoint when it needs one, through pi-ai's own payload hook,
 * after any hook the caller gave. */
export function anthropicCacheOptions(model: Model<Api>, options: SimpleStreamOptions): SimpleStreamOptions {
  const marked = model.api === 'anthropic-messages'
    || (model.api === 'openai-completions' && (model as {compat?: {cacheControlFormat?: string}}).compat?.cacheControlFormat === 'anthropic');
  if (!marked || options.cacheRetention === 'none') return options;
  const api = model.api as MarkedApi;
  return {...options, async onPayload(payload, requestModel) {
    return withPreviousBreakpoint(await options.onPayload?.(payload, requestModel) ?? payload, api);
  }};
}
