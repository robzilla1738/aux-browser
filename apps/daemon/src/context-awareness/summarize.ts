import type {Api, AssistantMessage, Context, Message, Model} from '@earendil-works/pi-ai';
import {activityJournalPrompt, activityJournalRepair, RECORD_SUMMARY_TEXT} from '../prompts/background.ts';
import {redactValueShapes} from './redaction.ts';
import {ContractError, RECORD_SUMMARY_PARAMETERS, SUMMARY_TOOL, resolveOutput, type CitedSource, type ResolvedSummary} from './summary.ts';

export type StreamSimple = (model: Model<Api>, context: unknown, options: object) => Promise<unknown> | unknown;
export interface SummaryModel {model: Model<Api>; apiKey?: string | undefined; reasoning?: string | undefined}

/** The tool as the model sees it: the schema of 4.3 with Aux's descriptions (DM-7). */
export function recordSummaryTool() {
  const properties = Object.fromEntries(Object.entries(RECORD_SUMMARY_PARAMETERS.properties).map(([name, schema]) =>
    [name, {...schema, description: RECORD_SUMMARY_TEXT.params[name as keyof typeof RECORD_SUMMARY_TEXT.params]}]));
  return {name: SUMMARY_TOOL, description: RECORD_SUMMARY_TEXT.description, parameters: {...RECORD_SUMMARY_PARAMETERS, properties}};
}

/** Thinking (4.3): `high` for a GPT "luna" or a Claude Haiku model the user did not pick; otherwise the selection's own. */
export function summaryReasoning(model: {id: string}, {explicit, thinkingLevel}: {explicit: boolean; thinkingLevel?: string | undefined}): string | undefined {
  // A GPT luna model (`gpt-<version>-luna`, optionally dated) or a Claude Haiku, by its bare id (after the last `/`).
  const bare = model.id.slice(model.id.lastIndexOf('/') + 1);
  if (!explicit && (/^gpt-[\d.]+-luna(-\d{4}-\d{2}-\d{2})?$/.test(bare) || bare.startsWith('claude-haiku-'))) return 'high';
  return thinkingLevel;
}

/** A model's error, scrubbed and at most 2,000 characters. */
const scrubError = (text: string) => redactValueShapes(text).text.slice(0, 2000);

async function ask(stream: StreamSimple, summary: SummaryModel, context: Context, signal?: AbortSignal): Promise<AssistantMessage> {
  const {normalizeContext} = await import('@earendil-works/pi-ai');
  const result = await stream(summary.model, normalizeContext(context), {...summary.reasoning ? {reasoning: summary.reasoning} : {}, ...summary.apiKey ? {apiKey: summary.apiKey} : {},
    ...signal ? {signal} : {}});
  const message = await (result as {result(): Promise<AssistantMessage>}).result();
  if (message.stopReason !== 'stop' && message.stopReason !== 'toolUse') throw new Error(scrubError(message.errorMessage || message.stopReason));
  return message;
}
const callsOf = (message: AssistantMessage) => message.content.flatMap(part => (part.type === 'toolCall' ? [{name: part.name, arguments: part.arguments, id: part.id}] : []));

export interface SummaryRun {resolved: ResolvedSummary; inputTokens: number; outputTokens: number}
/** The run, with its one repair turn. A second breach is a `ContractError`. */
export async function runSummary({stream, summary, kind, briefing, sources, signal}: {stream: StreamSimple; summary: SummaryModel; kind: '10min' | '6h'; briefing: string;
  sources: ReadonlyMap<string, CitedSource>; signal?: AbortSignal}): Promise<SummaryRun> {
  const context: Context = {systemPrompt: activityJournalPrompt({kind: kind === '10min' ? 'window' : 'rollup'}), tools: [recordSummaryTool() as never],
    messages: [{role: 'user', content: briefing, timestamp: Date.now()}]};
  let inputTokens = 0, outputTokens = 0;
  const count = (message: AssistantMessage) => {
    inputTokens += message.usage?.input ?? 0;
    outputTokens += message.usage?.output ?? 0;
  };
  const first = await ask(stream, summary, context, signal);
  count(first);
  try {
    return {resolved: resolveOutput(callsOf(first), {kind, sources}), inputTokens, outputTokens};
  } catch (error) {
    if (!(error instanceof ContractError)) throw error;
    // One repair turn: the previous attempt, a result for each call it made, then what was wrong.
    const results: Message[] = callsOf(first).map(call => ({role: 'toolResult', toolCallId: call.id, toolName: call.name, content: [{type: 'text', text: 'not recorded'}], isError: true,
      timestamp: Date.now()}) as Message);
    const second = await ask(stream, summary, {...context, messages: [...context.messages, first, ...results, {role: 'user', content: activityJournalRepair(error.message), timestamp: Date.now()}]}, signal);
    count(second);
    return {resolved: resolveOutput(callsOf(second), {kind, sources}), inputTokens, outputTokens};
  }
}

/** The record's text as stored (4.3): value shapes redacted, then observed syntax neutralised. */
export const scrubStored = (text: string, neutralize: (text: string) => string) => neutralize(redactValueShapes(text).text);
