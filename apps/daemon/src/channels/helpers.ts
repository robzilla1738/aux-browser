import {createHash} from 'node:crypto';

export type Platform = 'slack' | 'telegram' | 'discord';
export const PLATFORM_NAMES: Readonly<Record<Platform, string>> = {slack: 'Slack', telegram: 'Telegram', discord: 'Discord'};
/** A message's limit per platform (8). */
export const TEXT_LIMITS: Readonly<Record<Platform, number>> = {slack: 4000, telegram: 4096, discord: 2000};
export const COMMANDS = ['model', 'effort', 'sessions', 'usage', 'new', 'reset'] as const;
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;

/** `/<name>[@bot] [arg]` (3.4): the name in lower case, `unknown` when it is not a command; null when it is not one at all. */
export function parseChannelCommand(text: string): {name: string; arg?: string; botTarget?: string} | null {
  const match = /^\/([A-Za-z][A-Za-z0-9-]*)(?:@(\S+))?(?:\s+(\S+))?$/.exec(text.trim());
  if (!match) return null;
  const name = match[1]!.toLowerCase();
  return {name: (COMMANDS as readonly string[]).includes(name) ? name : 'unknown', ...match[3] ? {arg: match[3]} : {}, ...match[2] ? {botTarget: match[2]} : {}};
}

/** `/new` or `/reset`, in any case, optionally `@bot` (3.2). */
export const isChannelResetCommand = (text: string): boolean => /^\/(new|reset)(@\S+)?$/i.test(text.trim());

/** The whole text, or its start followed by a space, is one of the words, in any case (3.2). */
export function isInterruptCommand(text: string, words: readonly string[]): boolean {
  const said = text.trim().toLowerCase();
  return words.some(word => {
    const wanted = word.toLowerCase();
    return said === wanted || said.startsWith(`${wanted} `);
  });
}

/** Where a part may end (8): the last code fence, else the last blank line, else the last line break, each past
 * character 24; else the limit itself. Answers [end of the part, start of the next]. */
function splitPoint(text: string, limit: number): [number, number] {
  const window = text.slice(0, limit + 1);
  const fence = window.lastIndexOf('\n```');
  if (fence > 24) return [fence, fence + 1];
  const blank = window.lastIndexOf('\n\n');
  if (blank > 24) return [blank, blank + 2];
  const line = window.lastIndexOf('\n');
  if (line > 24) return [line, line + 1];
  return [limit, limit];
}
/** The text in parts no longer than the platform's limit (8). */
export function chunkChannelText(platform: Platform, text: string): string[] {
  const limit = TEXT_LIMITS[platform], parts: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const [end, next] = splitPoint(rest, limit);
    parts.push(rest.slice(0, end));
    rest = rest.slice(next);
  }
  parts.push(rest);
  return parts;
}

const REF = /^[0-9a-f]{10}$/;
type PickerIntent = {kind: 'providers'} | {kind: 'provider'; providerRef: string; page: number} | {kind: 'model'; modelRef: string} | {kind: 'effort'; targetRef: string; level: string}
  | {kind: 'sessions'; page: number} | {kind: 'session'; conversationRef: string} | {kind: 'noop'};
/** A command card's button value, `<requester ref>|<intent>` (3.4). */
export function decodeCommandPickerValue(value: string): {requesterRef: string; intent: PickerIntent} | null {
  const [requesterRef, kind, first, second, ...extra] = value.split('|');
  if (!requesterRef || !REF.test(requesterRef) || extra.length) return null;
  const page = (text: string | undefined) => (text !== undefined && /^\d+$/.test(text) ? Number(text) : undefined);
  const intent = ((): PickerIntent | null => {
    switch (kind) {
      case 'providers': return first === undefined ? {kind: 'providers'} : null;
      case 'noop': return first === undefined ? {kind: 'noop'} : null;
      case 'p': return first && REF.test(first) && page(second) !== undefined ? {kind: 'provider', providerRef: first, page: page(second)!} : null;
      case 'm': return first && REF.test(first) && second === undefined ? {kind: 'model', modelRef: first} : null;
      case 'e': return first && REF.test(first) && (THINKING_LEVELS as readonly string[]).includes(second ?? '') ? {kind: 'effort', targetRef: first, level: second!} : null;
      case 's': return page(first) !== undefined && second === undefined ? {kind: 'sessions', page: page(first)!} : null;
      case 'c': return first && REF.test(first) && second === undefined ? {kind: 'session', conversationRef: first} : null;
      default: return null;
    }
  })();
  return intent ? {requesterRef, intent} : null;
}

/** A pairing button's value, `approve:<ref>` or `deny:<ref>` (5). */
export function decodePairingDecision(value: string): {decision: 'approve' | 'deny'; requestRef: string} | null {
  const match = /^(approve|deny):([0-9a-f]{10})$/i.exec(value);
  return match ? {decision: match[1]!.toLowerCase() as 'approve' | 'deny', requestRef: match[2]!} : null;
}

/** A name in a pairing text (5): markup characters removed, spaces collapsed, at most 80 characters. */
export const pairingLabel = (name: string): string => name.replace(/[@<>&*_~`[\]()]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);

/** How a platform mentions a user, role or channel (5). */
export function channelMentionMarkup(platform: Platform, target: {kind: 'user' | 'role' | 'channel'; id: string; displayName?: string}): string {
  if (platform === 'telegram') return /^\d+$/.test(target.id) ? `[${pairingLabel(target.displayName ?? target.id)}](tg://user?id=${target.id})` : target.id.startsWith('@') ? target.id : `@${target.id}`;
  if (target.kind === 'channel') return `<#${target.id}>`;
  return target.kind === 'role' ? `<@&${target.id}>` : `<@${target.id}>`;
}

/** A requester's mention leading a group reply (6, 7): only for a Slack or Discord user id. */
export function formatChannelMention(platform: Platform, id: string | undefined): string | null {
  if (!id) return null;
  if (platform === 'slack' && /^[UW][A-Z0-9]+$/.test(id)) return `<@${id}>`;
  if (platform === 'discord' && /^\d+$/.test(id)) return `<@${id}>`;
  return null;
}

type Questions = {questions?: {header?: string; question?: string; options?: {label: string}[]}[]};
/** A text reply as the answer to an open card (3.3 step 10). */
export function suspensionResponseFromText(kind: string, request: Questions, text: string): object {
  if (kind === 'action-confirmation') return {verdict: 'cancel', instruction: text};
  return {answers: [{header: request.questions?.[0]?.header ?? 'Answer', answer: text}]};
}
/** A button press as the answer to an open card (6); null when the value is not one of its choices. */
export function suspensionResponseFromChoice(kind: string, request: Questions, value: string): object | null {
  if (kind === 'approval') return value === 'allow' || value === 'deny' ? {verdict: value, always: false} : null;
  if (kind === 'action-confirmation') return value === 'confirm' || value === 'cancel' ? {verdict: value} : null;
  const match = /^answer:(\d+)$/.exec(value), question = request.questions?.[0], option = match ? question?.options?.[Number(match[1])] : undefined;
  return option && question ? {answers: [{header: question.header ?? 'Answer', answer: option.label}]} : null;
}

/** The wait before an outbox retry (8): min(60 s, 2 s × 2^(attempt − 1)). */
export const outboxRetryDelayMs = (attempt: number): number => Math.min(60_000, 2000 * 2 ** (attempt - 1));

/** A Discord thread id names a thread of its own when its last part differs from the channel's: `discord:<guild>:<channel>:<thread>`. */
export function isDiscordNativeThread(id: string): boolean {
  const parts = id.split(':');
  return parts[0] === 'discord' && parts.length === 4 && parts[3] !== parts[2];
}
export function canonicalChannelThreadId(id: string): string {
  const parts = id.split(':');
  return parts[0] === 'discord' && parts.length === 4 && parts[3] === parts[2] ? parts.slice(0, 3).join(':') : id;
}

/** The first 10 hex digits of SHA-256 (5): a pairing request's button reference. */
export const shortIdRef = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 10);

// The names the pipeline, the outbox and the runtime import (written by the core thread before this file was rewritten).
export type ChannelPlatform = Platform;
/** The commands as the help lists them (3.4), in order. */
export const CHANNEL_COMMANDS: readonly {key: string; meaning: string}[] = Object.freeze([
  {key: 'model', meaning: 'Show or switch the model'},
  {key: 'effort', meaning: 'Show or set thinking effort'},
  {key: 'sessions', meaning: 'List or switch sessions in this thread'},
  {key: 'usage', meaning: 'Show context and subscription usage'},
  {key: 'new', meaning: 'Start a new conversation'},
]);
/** At 8 attempts an outbox row is `failed` (8). */
export const OUTBOX_MAX_ATTEMPTS = 8;
export function canonicalConversationId(platform: Platform, conversation: {transportThreadId: string; transportChannelId: string; kind?: string}): string {
  const parts = conversation.transportThreadId.split(':'), channelId = conversation.transportChannelId;
  if (platform === 'slack') {
    // The channel id: the whole channel id with no `:`, the part after `slack:`, else the thread id's channel, else encoded.
    const channel = !channelId.includes(':') ? channelId : /^slack:[^:]+$/.test(channelId) ? channelId.slice('slack:'.length)
      : parts[0] === 'slack' && parts[1] ? parts[1] : encodeURIComponent(channelId);
    const ts = parts[0] === 'slack' && parts.length > 2 ? parts.slice(2).join(':') : '';
    return ts ? `slack:${channel}:thread:${ts}` : `slack:${channel}`;
  }
  if (platform === 'discord') {
    // `discord:<guild>:<parent>:<thread>`: the thread when it differs from the parent, else the parent.
    const channel = parts.length >= 4 && parts[3] && parts[3] !== parts[2] ? parts[3] : parts[2] ?? parts.at(-1)!;
    return conversation.kind === 'direct' ? `discord:dm:${parts.at(-1)}` : `discord:${parts[1]}:${channel}`;
  }
  // Telegram: the chat, and a topic other than the general one (`1`).
  const chat = parts[0] === 'telegram' && parts[1] ? parts[1] : channelId.replace(/^telegram:/, ''), topic = parts[0] === 'telegram' ? parts[2] : undefined;
  return topic && topic !== '1' ? `telegram:${chat}:topic:${topic}` : `telegram:${chat}`;
}
/** The conversation key (3.2): `channel:<connection id>:<canonical id>`. */
export const conversationKeyOf = (connectionId: string, canonicalId: string): string => `channel:${connectionId}:${canonicalId}`;
