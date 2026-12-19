import {estimateTokens, type AgentMessage} from '@earendil-works/pi-agent-core';
import type {AssistantMessage, Usage} from '@earendil-works/pi-ai';
import {compactionThreshold} from './permissions.ts';

export const OUTPUT_ROOM_TOKENS = 1024, LENGTH_CONTINUES = 8;
export const outputRoom = (window: number) => window > 0 ? Math.max(1, Math.min(OUTPUT_ROOM_TOKENS, Math.floor(window / 4))) : OUTPUT_ROOM_TOKENS;
export type CompactionReason = 'threshold' | 'overflow' | 'manual';
export interface CompactionSettings {
  enabled: boolean;
  /** The summary's most tokens and the recent tokens kept beside it, as the person saved them; unset, they scale with the
   * model (`compactionBudget`). */
  reserveTokens?: number | undefined;
  keepRecentTokens?: number | undefined;
  /** Summaries written ahead of time (11.4a); on unless turned off. */
  background?: boolean;
}
export const DEFAULT_COMPACTION: CompactionSettings = {enabled: true};
export const KEEP_RECENT_SHARE = 0.2, KEEP_RECENT_FLOOR = 20_000;
/* See THIRD_PARTY.md for applicable source credits. */
export const PRECOMPUTE_LEAD = 60_000, CACHE_MARGIN = 30_000, PRECOMPUTED_TAIL_SHARE = 0.4, PRECOMPUTE_MAX_FAILURES = 2;

export type CacheRetention = 'short' | 'long';
const MINUTE = 60_000;
/** The endpoints that keep the long retention, by API: Anthropic's and OpenAI's own (6.2). */
const LONG_RETENTION_HOSTS: Readonly<Record<string, string>> = {'anthropic-messages': 'api.anthropic.com', 'openai-responses': 'api.openai.com'};
const hostOf = (url: string) => URL.parse(url)?.host;
/** How long a request's prompt cache lives (6.2): what the provider keeps for the retention the request asked for, as
 * pi-ai maps it (`anthropic-messages.js` `getCacheControl`, `openai-responses.js` `getPromptCacheRetention` and
 * `getPromptCacheOptions`). The long one is Anthropic's 1 h on Anthropic's own Messages API and OpenAI's 24 h on its own
 * Responses API (30 min with explicit cache mode), known by the endpoint the request goes to. Any other endpoint keeps the
 * 5 minute default, those on the same API shape included (Kimi, MiniMax, OpenCode, Copilot, a proxy): pi-ai would send them
 * the long retention too, and Aux has not verified what they keep or charge for it. So does a model whose compat turns it off. */
export function cacheLifetime(model: {api: string; baseUrl: string; compat?: unknown}, retention: CacheRetention = 'short'): number {
  const compat = (model.compat ?? {}) as {supportsLongCacheRetention?: boolean; supportsExplicitPromptCacheMode?: boolean};
  if (retention !== 'long' || compat.supportsLongCacheRetention === false || hostOf(model.baseUrl) !== LONG_RETENTION_HOSTS[model.api]) return 5 * MINUTE;
  if (model.api === 'anthropic-messages') return 60 * MINUTE;
  return compat.supportsExplicitPromptCacheMode ? 30 * MINUTE : 24 * 60 * MINUTE;
}
/** A reply's prompt as its provider counted it: what it read, from its cache and not. */
export const promptTokens = (message: {usage?: {input?: number; cacheRead?: number; cacheWrite?: number}} | undefined) => (message?.usage?.input ?? 0) + (message?.usage?.cacheRead ?? 0) + (message?.usage?.cacheWrite ?? 0);

const OVERFLOW = /context(?:[ _-]length|[ _-]window)|maximum context|too many tokens|prompt is too long|exceeds? the (?:model'?s? )?(?:maximum )?context|input (?:is )?too long|request too large|\b413\b|too much media/i;
/** Whether a failure says the request did not fit the model (11.3); the hosted provider's bare "400/413 (no body)" is not enough. */
export const isContextOverflow = (errorMessage: string | undefined) => !!errorMessage && OVERFLOW.test(errorMessage) && !/\((?:no body)\)/i.test(errorMessage);

const role = (message: AgentMessage) => (message as {role?: string}).role;
function messageTokens(message: AgentMessage): number {
  const {role, summary, content} = message as {role: string; summary?: string; content?: unknown};
  if (role === 'compaction' || role === 'branch-summary') return Math.ceil((summary?.length ?? 0) / 4);
  if (role === 'system' || role === 'system-message') return Math.ceil((typeof content === 'string' ? content : JSON.stringify(content ?? '')).length / 4);
  return estimateTokens(message);
}
export const tokensOf = (messages: readonly AgentMessage[]) => messages.reduce((sum, message) => sum + messageTokens(message), 0);

/** Allocate space for a summary, the recent conversation, and the model's next answer: the person's figures, else a summary
 * of up to the model's output size and `KEEP_RECENT_SHARE` of its window kept (at least `KEEP_RECENT_FLOOR`), each within
 * what the window holds. */
export function compactionBudget(settings: CompactionSettings, model: {contextWindow: number; maxTokens?: number}) {
  const window = model.contextWindow, quarter = Math.max(1, Math.floor(window / 4));
  return {...settings, reserveTokens: Math.min(settings.reserveTokens ?? quarter, model.maxTokens || quarter, quarter),
    keepRecentTokens: Math.min(settings.keepRecentTokens ?? Math.max(KEEP_RECENT_FLOOR, Math.floor(window * KEEP_RECENT_SHARE)), Math.floor(window / 3))};
}

export function reportedTotalTokens(usage?: Partial<Usage>): number {
  if (!usage) return 0;
  const {totalTokens = 0, input = 0, output = 0, cacheRead = 0, cacheWrite = 0} = usage;
  return Math.max(totalTokens, input + output + cacheRead + cacheWrite);
}

type Sent = {role?: string; timestamp?: number; toolsAdded?: unknown};
const declared = (tools: unknown) => Array.isArray(tools) ? tools.reduce((sum: number, tool) => sum + Math.ceil(JSON.stringify(tool).length / 4), 0) : 0;
/** What a request sends, estimated: each of its messages, and the tools its system messages declare. */
export const sentTokens = (messages: readonly object[]) => messages.reduce((sum: number, message) => sum + messageTokens(message as AgentMessage) + declared((message as Sent).toolsAdded), 0);

/** The context's size as its next request sends it (11.2, step 3): the larger of the request's estimate and the
 * provider's own count for the last good reply with the estimate of what the request sends after it. `sent` is that
 * request, the conversion of `messages`, so what the conversion leaves out (a retired snapshot, a REPL result's full text,
 * a tool not declared yet) is not counted. */
export function requestTokens(messages: readonly AgentMessage[], sent: readonly object[]): number {
  const estimate = sentTokens(sent);
  const reply = messages.findLast(message => role(message) === 'assistant' && !['aborted', 'error'].includes((message as {stopReason?: string}).stopReason ?? '')) as Partial<AssistantMessage> | undefined;
  // Replies kept after a cut still report the old, longer context; a fresh reply's count is current again.
  const summary = messages.findLast(message => role(message) === 'compaction') as {timestamp?: number} | undefined;
  const reported = reportedTotalTokens(reply?.usage), at = sent.findLastIndex(message => (message as Sent).role === 'assistant' && (message as Sent).timestamp === reply?.timestamp);
  if (!reported || at < 0 || (summary && (reply?.timestamp ?? 0) <= (summary.timestamp ?? 0))) return estimate;
  return Math.max(estimate, reported + sentTokens(sent.slice(at + 1)));
}

export interface Preparation {
  strength: 'normal' | 'recovery' | 'emergency';
  /** What the summary replaces. */
  toSummarise: AgentMessage[];
  /** What stays, after the summary. */
  kept: AgentMessage[];
  /** The index in the context of the first kept message. */
  firstKeptIndex: number;
}

export interface MessageControls {
  pinned: string[];
  excluded: string[];
}
export const EMPTY_MESSAGE_CONTROLS: Readonly<MessageControls> = Object.freeze({pinned: [], excluded: []});

export function normalizeMessageControls(raw: unknown): MessageControls {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {pinned: [], excluded: []};
  const obj = raw as {pinned?: unknown; excluded?: unknown};
  const clean = (arr: unknown): string[] => Array.isArray(arr)
    ? [...new Set(arr.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(v => v.trim()))]
    : [];
  const pinned = clean(obj.pinned);
  const pinnedSet = new Set(pinned);
  const excluded = clean(obj.excluded).filter(k => !pinnedSet.has(k));
  return {pinned, excluded};
}

export function matchesMessageControlKey(
  msg: {id?: unknown; role?: unknown; timestamp?: unknown} | undefined | null,
  keys: ReadonlySet<string> | undefined,
): boolean {
  if (!msg || !keys?.size) return false;
  if (typeof msg.id === 'string' && keys.has(msg.id)) return true;
  if (typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp)) {
    if (keys.has(`ts:${msg.timestamp}`) || keys.has(String(msg.timestamp))) return true;
    if (typeof msg.role === 'string' && keys.has(`${msg.role}:${msg.timestamp}`)) return true;
  }
  return false;
}

const toolCallIdsOf = (msg: {role?: unknown; content?: unknown}): string[] => {
  if (msg.role !== 'assistant' || !Array.isArray(msg.content)) return [];
  return (msg.content as Array<{type?: string; id?: unknown}>)
    .filter(p => p?.type === 'toolCall' && typeof p.id === 'string')
    .map(p => p.id as string);
};

/** Filters out user-excluded messages while preserving assistant/toolResult pairing integrity.
 * Returns the original array reference unchanged when `excludedKeys` is empty (zero overhead/cache bust). */
export function filterExcludedRows<T extends {id?: unknown; role?: unknown; timestamp?: unknown; toolCallId?: unknown; content?: unknown}>(
  rows: readonly T[],
  excludedKeys: ReadonlySet<string> | undefined,
): readonly T[] {
  if (!excludedKeys?.size) return rows;
  const droppedIndices = new Set<number>();
  const droppedCallIds = new Set<string>();
  const explicitlyDroppedResultCallIds = new Set<string>();

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const r = String(row.role ?? '');
    if (r === 'system' || r === 'compaction' || r === 'branch-summary') continue;
    if (!matchesMessageControlKey(row, excludedKeys)) continue;
    droppedIndices.add(i);
    if (r === 'user' && i > 0 && rows[i - 1]?.role === 'user-message-metadata') {
      droppedIndices.add(i - 1);
    }
    if (r === 'assistant') {
      for (const id of toolCallIdsOf(row)) droppedCallIds.add(id);
    } else if (r === 'toolResult' && typeof row.toolCallId === 'string') {
      explicitlyDroppedResultCallIds.add(row.toolCallId);
    }
  }
  if (!droppedIndices.size) return rows;

  const out: T[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (droppedIndices.has(i)) continue;
    const row = rows[i]!;
    if (row.role === 'toolResult' && typeof row.toolCallId === 'string' && droppedCallIds.has(row.toolCallId)) {
      continue;
    }
    if (row.role === 'assistant' && Array.isArray(row.content) && explicitlyDroppedResultCallIds.size > 0) {
      const content = row.content as Array<{type?: string; id?: unknown}>;
      if (content.some(p => p?.type === 'toolCall' && typeof p.id === 'string' && explicitlyDroppedResultCallIds.has(p.id))) {
        const keptContent = content.filter(p => !(p?.type === 'toolCall' && typeof p.id === 'string' && explicitlyDroppedResultCallIds.has(p.id)));
        if (!keptContent.length) continue;
        out.push({...row, content: keptContent});
        continue;
      }
    }
    out.push(row);
  }
  return out;
}

/** Extracts pinned messages (and their paired toolCall/toolResult neighbors) from a pre-cut slice so they survive compaction in full. */
export function extractPinnedFromSlice(
  slice: readonly AgentMessage[],
  pinnedKeys: ReadonlySet<string> | undefined,
): AgentMessage[] {
  if (!pinnedKeys?.size || !slice.length) return [];
  const keepIndices = new Set<number>();
  const neededCallIds = new Set<string>();
  const ownerByCallId = new Map<string, number>();

  for (let i = 0; i < slice.length; i++) {
    const msg = slice[i] as {role?: unknown; content?: unknown};
    for (const id of toolCallIdsOf(msg)) ownerByCallId.set(id, i);
  }
  for (let i = 0; i < slice.length; i++) {
    const msg = slice[i] as {id?: unknown; role?: unknown; timestamp?: unknown; toolCallId?: unknown; content?: unknown};
    if (role(slice[i]!) === 'compaction' || role(slice[i]!) === 'system') continue;
    if (!matchesMessageControlKey(msg, pinnedKeys)) continue;
    keepIndices.add(i);
    if (msg.role === 'user' && i > 0 && role(slice[i - 1]!) === 'user-message-metadata') keepIndices.add(i - 1);
    if (msg.role === 'assistant') {
      for (const id of toolCallIdsOf(msg)) neededCallIds.add(id);
    } else if (msg.role === 'toolResult' && typeof msg.toolCallId === 'string') {
      const owner = ownerByCallId.get(msg.toolCallId);
      if (owner !== undefined) {
        keepIndices.add(owner);
        for (const id of toolCallIdsOf(slice[owner] as {role?: unknown; content?: unknown})) neededCallIds.add(id);
      }
    }
  }
  if (neededCallIds.size) {
    for (let i = 0; i < slice.length; i++) {
      const msg = slice[i] as {role?: unknown; toolCallId?: unknown};
      if (msg.role === 'toolResult' && typeof msg.toolCallId === 'string' && neededCallIds.has(msg.toolCallId)) {
        keepIndices.add(i);
      }
    }
  }
  if (!keepIndices.size) return [];
  return slice.filter((_m, i) => keepIndices.has(i));
}

/** Where to cut: the start of a turn (a user message), keeping about `keepTokens` of the most recent messages, so a tool
 * result is never kept without the call that asked for it. The system message (index 0) is never summarised.
 * Pinned messages in the older slice are preserved verbatim in `kept` right after the compaction summary. */
export function prepare(
  messages: readonly AgentMessage[],
  keepTokens: number,
  strength: Preparation['strength'],
  pinnedKeys?: ReadonlySet<string>,
): Preparation | undefined {
  // An empty chat has nothing to summarise, as one with only its system message has none.
  const start = messages[0] && role(messages[0]) === 'system' ? 1 : 0;
  let cut = messages.length, kept = 0;
  for (let index = messages.length - 1; index >= start; index--) {
    kept += messageTokens(messages[index]!);
    if (kept > keepTokens) break;
    if (role(messages[index]!) === 'user') cut = index;
  }
  if (keepTokens === 0) cut = messages.length;
  const toSummarise = messages.slice(start, cut);
  const pinnedKept = extractPinnedFromSlice(toSummarise, pinnedKeys);
  const pinnedSet = new Set(pinnedKept);
  if (!toSummarise.some(message => role(message) !== 'compaction' && !pinnedSet.has(message))) return undefined;
  const recentKept = messages.slice(cut);
  return {strength, toSummarise, kept: pinnedKept.length ? [...pinnedKept, ...recentKept] : recentKept, firstKeptIndex: cut};
}

/** The three strengths, in order: the normal tail, a quarter of it, nothing but the summary. */
export const preparations = (messages: readonly AgentMessage[], settings: {keepRecentTokens: number}, pinnedKeys?: ReadonlySet<string>) =>
  ([['normal', settings.keepRecentTokens], ['recovery', Math.floor(settings.keepRecentTokens / 4)], ['emergency', 0]] as const)
    .map(([strength, keep]) => prepare(messages, keep, strength, pinnedKeys)).filter((preparation): preparation is Preparation => !!preparation);

/** Whether a context of `size` tokens (`requestTokens`) is due for compaction (11.2, steps 2 and 3). */
export function compactionDue(size: number, model: {contextWindow: number}, threshold = compactionThreshold(model.contextWindow)): CompactionReason | undefined {
  if (model.contextWindow > 0 && model.contextWindow - size < outputRoom(model.contextWindow)) return 'overflow';
  return size > threshold ? 'threshold' : undefined;
}

/** The context a compaction leaves: the system message, the summary, the kept tail. */
export const compacted = (messages: readonly AgentMessage[], summaryRow: AgentMessage, preparation: Preparation): AgentMessage[] =>
  [...role(messages[0]!) === 'system' ? [messages[0]!] : [], summaryRow, ...preparation.kept];

export interface ActiveSubagentSummary {
  taskId: string;
  description?: string | undefined;
  status: string;
  group?: string | undefined;
  profile?: string | undefined;
  isBackground?: boolean | undefined;
}

/** Deterministic `<subagents>` XML block preserving active child tasks across compaction. */
export function formatActiveSubagentsBlock(active: readonly ActiveSubagentSummary[]): string {
  if (!active.length) return '';
  const lines = active.map(child => {
    const attrs = [
      `id="${child.taskId}"`,
      `status="${child.status}"`,
      ...child.profile ? [`profile="${child.profile}"`] : [],
      ...child.group ? [`group="${child.group}"`] : [],
      ...child.isBackground ? ['background="true"'] : [],
    ].join(' ');
    const desc = (child.description ?? '').replace(/\s+/g, ' ').trim();
    return `  <subagent ${attrs}>${desc}</subagent>`;
  });
  return `<subagents>\n${lines.join('\n')}\n</subagents>`;
}

/** Append active `<subagents>` state to a compaction summary if not already present. */
export function appendActiveSubagentsToSummary(summary: string, active: readonly ActiveSubagentSummary[]): string {
  const block = formatActiveSubagentsBlock(active);
  if (!block || summary.includes('<subagents>')) return summary;
  return summary ? `${summary.trimEnd()}\n\n${block}` : block;
}
