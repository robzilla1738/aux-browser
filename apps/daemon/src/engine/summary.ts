/* See THIRD_PARTY.md for applicable source credits. */
import {estimateTokens} from '@earendil-works/pi-agent-core';
import type {AssistantMessage, Message, Usage} from '@earendil-works/pi-ai';
import {isContextOverflow} from './compaction.ts';

/** The chat's conversation as its requests send it, and how to send one more. */
export interface SummaryRequest {
  /** Every message, as the chat's next request would send them (its system message first). */
  conversation: Message[];
  /** The same up to the tail the compaction keeps, when it keeps one. */
  history?: Message[] | undefined;
  /** The messages a shortened transcript keeps in front of it: the system message, a side chat's parent and directive, and
   * the summary the chat already has. A prefix of `conversation`. */
  lead: Message[];
  /** The summary the chat already has: the new one updates it. */
  previous?: string | undefined;
  /** `conversation`'s size as the provider counted its last reply, plus an estimate of what came after. */
  measured: number;
  window: number;
  /** The model's own output size. */
  maxTokens: number;
  /** Sends messages as the chat sends its own (its model, session id and reasoning), with at most `maxTokens` of output. */
  send(messages: Message[], maxTokens: number, signal: AbortSignal): Promise<AssistantMessage>;
}
/** The request's words: its instruction (a summary's new or updating, prompts/background.ts; a goal's check, prompts/goal.ts),
 * the reminder sent once when a reply skips the format, and whether a reply is in it. */
export interface SummaryText {
  prompt(update: boolean): string;
  nudge: string;
  accepts(text: string): boolean;
}

const SHRINK_STEPS = [0.85, 0.7, 0.5, 0.35];
/** How far an exchange (a user message and what answered it) is shortened, in order. */
const OUTPUTS_CLIPPED = 1, OUTPUTS_REMOVED = 2, USER_ONLY = 3, OMITTED = 4, LEVELS = [0, OUTPUTS_CLIPPED, OUTPUTS_REMOVED, USER_ONLY, OMITTED];
/** Characters kept from the start and the end of a cut tool output, tool input or user message. */
const CLIP = 2_000;

export const messagesSize = (messages: readonly Message[]) => messages.reduce((sum, message) => sum + (message.role === ('system' as string)
  ? Math.ceil(JSON.stringify(message).length / 4) : estimateTokens(message as never)), 0);
const textSize = (text: string) => Math.ceil(text.length / 4);
const user = (text: string): Message => ({role: 'user', content: text, timestamp: Date.now()});

export function addUsage(total: Usage | undefined, more: Usage | undefined): Usage | undefined {
  if (!more) return total;
  if (!total) return structuredClone(more);
  const cost = (key: keyof Usage['cost']) => (total.cost?.[key] ?? 0) + (more.cost?.[key] ?? 0);
  return {input: total.input + more.input, output: total.output + more.output, cacheRead: total.cacheRead + more.cacheRead, cacheWrite: total.cacheWrite + more.cacheWrite,
    totalTokens: total.totalTokens + more.totalTokens, cost: {input: cost('input'), output: cost('output'), cacheRead: cost('cacheRead'), cacheWrite: cost('cacheWrite'), total: cost('total')}};
}

/** `value` cut to `CLIP` characters from its start and end. */
const clip = (value: string) => {
  const chars = Array.from(value);
  return chars.length <= CLIP ? value : `${chars.slice(0, CLIP / 2).join('')}\n[… ${chars.length - CLIP} characters omitted …]\n${chars.slice(-CLIP / 2).join('')}`;
};
const answer = (reply: AssistantMessage) => reply.content.map(part => part.type === 'text' ? part.text : '').join('').trim();
const textOf = (content: Message['content']) => typeof content === 'string' ? content : content.map(part => part.type === 'text' ? part.text : '').filter(Boolean).join('\n');

/** One message as transcript lines at a shortening level; empty for what the level leaves out. */
function flatten(message: Message, level: number): string {
  if (level === OMITTED || (level >= USER_ONLY && message.role !== 'user')) return '';
  if (message.role === 'user') {
    const words = textOf(message.content), images = typeof message.content === 'string' ? 0 : message.content.filter(part => part.type === 'image').length;
    return [words && `[User]: ${level >= USER_ONLY ? clip(words) : words}`, level < USER_ONLY && images && `[${images} image${images === 1 ? '' : 's'} omitted]`].filter(Boolean).join('\n');
  }
  if (message.role === 'toolResult') {
    const label = `${message.isError ? 'Tool error' : 'Tool result'} of ${message.toolName}`;
    return level >= OUTPUTS_REMOVED ? `[${label} omitted]` : `[${label}]: ${level >= OUTPUTS_CLIPPED ? clip(textOf(message.content)) : textOf(message.content)}`;
  }
  if (message.role !== 'assistant') return '';
  return message.content.flatMap(part => {
    if (part.type === 'text') return part.text ? [`[Assistant]: ${part.text}`] : [];
    if (part.type !== 'toolCall') return [];
    const input = JSON.stringify(part.arguments) ?? '';
    return [`[Assistant tool call]: ${part.name}(${level >= OUTPUTS_REMOVED ? clip(input) : input})`];
  }).join('\n');
}

/** The conversation as one text message after its lead, aimed at `target` tokens: every exchange is shortened one level
 * before any is shortened further, the oldest first, so detail goes from the oldest history first and whole exchanges only
 * as a last resort. The newest exchange is never left out; undefined when even so it does not fit. The lead's system
 * message declares no tools: a transcript needs none. */
export function shortened(request: Pick<SummaryRequest, 'conversation' | 'lead'>, target: number): Message[] | undefined {
  const lead = request.lead.map(message => message.role === ('system' as string) ? {...message, toolsAdded: [], toolsRemoved: []} as unknown as Message : message);
  const exchanges = request.conversation.slice(request.lead.length).reduce<Message[][]>((groups, message) => {
    if (message.role === 'user' || !groups.length) groups.push([message]);
    else groups.at(-1)!.push(message);
    return groups;
  }, []).map(group => LEVELS.map(level => group.map(message => flatten(message, level)).filter(Boolean).join('\n'))).filter(renders => renders[0]);
  if (!exchanges.length) return undefined;
  const note = (omitted: number) => omitted ? `[${omitted} older ${omitted === 1 ? 'exchange' : 'exchanges'} omitted]\n\n` : '';
  const size = (text: string) => text ? textSize(text) + 1 : 0, room = target - messagesSize(lead) - textSize(note(exchanges.length));
  const levels = exchanges.map(() => 0), newest = exchanges.length - 1;
  let total = exchanges.reduce((sum, renders) => sum + size(renders[0]!), 0);
  for (const level of LEVELS.slice(1)) for (let index = 0; index < exchanges.length && total > room; index++) {
    if (index === newest && !exchanges[index]![level]) continue;
    total += size(exchanges[index]![level]!) - size(exchanges[index]![levels[index]!]!);
    levels[index] = level;
  }
  if (total > room) return undefined;
  const omitted = levels.filter((level, index) => !exchanges[index]![level]).length;
  return [...lead, user(note(omitted) + exchanges.map((renders, index) => renders[levels[index]!]).filter(Boolean).join('\n\n'))];
}

/** The model a usage row was spent on, as an assistant message names it, so the usage report can attribute it. */
export type ModelStamp = {api?: string; provider: string; model: string};
export const stampOf = ({api, provider, model}: ModelStamp): ModelStamp => ({...api ? {api} : {}, provider, model});

/** The summary's text, the usage of every call it took and the model that wrote it. `overflow`: the provider has just
 * refused the conversation for its size, so it goes as text from the start. */
export async function writeSummary(request: SummaryRequest, words: SummaryText, {maxTokens, signal, overflow = false}: {maxTokens: number; signal: AbortSignal; overflow?: boolean}): Promise<{text: string; usage?: Usage; model: ModelStamp}> {
  const prompt = words.prompt(request.previous !== undefined);
  let usage: Usage | undefined;
  const ask = async (messages: Message[]) => {
    const reply = await request.send(messages, maxTokens, signal);
    usage = addUsage(usage, reply.usage);
    return reply;
  };
  // Room for the request beside the summary, its instruction and its reminder.
  const fit = request.window - maxTokens - textSize(prompt) - textSize(words.nudge) - 256;
  let target = fit, rejected: number | undefined, steps = 0, asText = overflow;
  for (;;) {
    signal.throwIfAborted();
    const unchanged = asText ? undefined : request.measured <= fit ? request.conversation : request.history && messagesSize(request.history) <= target ? request.history : undefined;
    const messages = unchanged ?? shortened(request, target) ?? (rejected === undefined ? shortened(request, Number.POSITIVE_INFINITY) : undefined);
    if (!messages) throw Error('The conversation could not be shortened enough to summarise it.');
    const prompted = [...messages, user(prompt)];
    let reply = await ask(prompted);
    if (reply.stopReason === 'error' && isContextOverflow(reply.errorMessage)) {
      const step = SHRINK_STEPS[steps++];
      if (step === undefined) throw Error(reply.errorMessage ?? 'The summary request did not fit the model.');
      rejected ??= messages === request.conversation ? request.measured : messagesSize(messages);
      asText = true;
      target = Math.floor(rejected * step);
      continue;
    }
    // One reminder when the reply skipped the format (or called a tool); a summary that still has none is kept as it is.
    if (!['error', 'aborted', 'length'].includes(reply.stopReason) && !words.accepts(answer(reply))) reply = await ask([...prompted, user(words.nudge)]);
    if (reply.stopReason === 'aborted') throw signal.reason instanceof Error ? signal.reason : Error('The summary was stopped.');
    if (reply.stopReason === 'error') throw Error(reply.errorMessage ?? 'The summary could not be written.');
    if (reply.stopReason === 'length') throw Error('The summary reached the output limit before it was finished.');
    const text = answer(reply);
    if (!text) throw Error('The summary came back empty.');
    return {text, ...usage ? {usage} : {}, model: stampOf(reply)};
  }
}
