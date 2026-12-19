// The worktree cockpit without a screen: which chats it shows as panes, how many columns they take, what a pane
// keeps of its transcript, and whether its quick bar steers or sends.
import {plainText} from '../chat/plain-text.ts';
import {isNeedsYouChat, isSettledChat, isWorkingChat, worktreeBadgeOf, type ChatItem} from './chat-row.ts';

/** How many panes the cockpit fills on its own when the person has not chosen any. More can always be added. */
export const MAX_DEFAULT_PANES = 4;
/** The chats the cockpit lists: the newest 50 (sessions.listPreviewItems). */
export const COCKPIT_LIST_LIMIT = 50;

type PaneStorage = Pick<Storage, 'getItem' | 'setItem'> | undefined;

/** The chosen panes are kept per account and per Project, or for every Project at once. */
export const panesKey = (accountId: string, projectId: string | null | undefined): string => `aux.cockpit.panes.v1:${accountId}:${projectId || 'global'}`;

/** The panes the person chose here, or undefined when they never chose (or storage cannot be read). */
export function readPanes(storage: PaneStorage, accountId: string, projectId: string | null | undefined): string[] | undefined {
  try {
    const kept: unknown = JSON.parse(storage?.getItem(panesKey(accountId, projectId)) ?? 'null');
    return Array.isArray(kept) ? [...new Set(kept.filter((id): id is string => typeof id === 'string' && id.length > 0))] : undefined;
  } catch {
    return undefined;
  }
}

export function savePanes(storage: PaneStorage, accountId: string, projectId: string | null | undefined, ids: readonly string[]): void {
  try {
    storage?.setItem(panesKey(accountId, projectId), JSON.stringify([...new Set(ids)]));
  } catch {
    // Blocked site data keeps nothing; the panes stay for this visit.
  }
}

const isCodingChat = (chat: ChatItem): boolean => Boolean(worktreeBadgeOf(chat) || chat.worktree || chat.isCoder);
/** A chat's place in the cockpit's order: what needs the person, then what works, then coding work, then the rest. */
function tierOf(chat: ChatItem, now: number): number {
  if (isNeedsYouChat(chat, now)) return 0;
  if (isWorkingChat(chat)) return 1;
  if (isSettledChat(chat)) return 4;
  return isCodingChat(chat) ? 2 : 3;
}

/** The chats in the cockpit's order, latest change first within each tier. */
export function byPriority(chats: readonly ChatItem[], now = Date.now()): ChatItem[] {
  return chats
    .map(chat => ({chat, tier: tierOf(chat, now), at: Date.parse(chat.updatedAt) || 0}))
    .sort((a, b) => a.tier - b.tier || b.at - a.at)
    .map(each => each.chat);
}

/** The panes the cockpit opens with when none were chosen: up to `MAX_DEFAULT_PANES` chats, compared chats left out
 * (their group has its own page), settled ones only to fill. */
export function defaultPanes(chats: readonly ChatItem[], now = Date.now()): string[] {
  return byPriority(chats.filter(chat => !chat.compared), now).slice(0, MAX_DEFAULT_PANES).map(chat => chat.id);
}

/** How many columns `paneCount` panes take in a container `containerWidth` wide: one below 760, up to two below 1240,
 * up to three below 1680, then up to four; never more than there are panes. */
export function cockpitColumns(paneCount: number, containerWidth: number): number {
  const maxForWidth = containerWidth >= 1680 ? 4 : containerWidth >= 1240 ? 3 : containerWidth >= 760 ? 2 : 1;
  return Math.max(1, Math.min(maxForWidth, paneCount));
}

/** A running or waiting agent takes a steer; any other gets a follow-up queued. */
export const isSteerStatus = (status: ChatItem['status']): boolean => status === 'running' || status === 'suspended';

/** A pane's counts: its panes, those working, those waiting on the person. */
export function cockpitCounts(chats: readonly ChatItem[], now = Date.now()): {panes: number; running: number; waiting: number} {
  return {panes: chats.length, running: chats.filter(isWorkingChat).length, waiting: chats.filter(chat => isNeedsYouChat(chat, now)).length};
}

export type Turn = {id: string; role: 'user' | 'assistant'; text: string; tools: string[]};

/** How much of a turn's words a pane shows; the chat itself has the rest. */
export const TURN_EXCERPT = 480;
/** How many of a turn's latest tool names its chip names. */
const TURN_TOOLS = 3;

type Row = {id?: unknown; msg?: unknown};
type Part = {type?: unknown; text?: unknown; name?: unknown};

const excerpt = (text: string): string => {
  const plain = plainText(text);
  return plain.length > TURN_EXCERPT ? `${plain.slice(0, TURN_EXCERPT - 1).trimEnd()}…` : plain;
};
const textOf = (content: unknown): string =>
  typeof content === 'string' ? content : Array.isArray(content) ? content.filter((part: Part) => part?.type === 'text' && typeof part.text === 'string').map((part: Part) => part.text).join('\n') : '';

/** The latest `maxTurns` turns of a chat as a pane shows them, from `sessions.transcriptPage` rows: what the person
 * asked (or steered), and what the agent answered with the names of its latest tools, never their arguments or output.
 * With no turns to show, the chat's preview stands in, when it has one. */
export function extractRecentTurns(rows: readonly unknown[] | undefined, maxTurns = 4, previewText?: string): Turn[] {
  const turns: (Turn & {raw: string})[] = [];
  for (const row of rows ?? []) {
    const {id, msg} = (row ?? {}) as Row;
    const message = msg as {role?: unknown; content?: unknown; sourceRole?: unknown} | undefined;
    const isPerson = message?.role === 'user' || (message?.role === 'steering' && !message.sourceRole);
    if (isPerson) {
      turns.push({id: String(id), role: 'user', raw: textOf(message.content), text: '', tools: []});
      continue;
    }
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
    // One answer spans the assistant messages of its tool loop: they make one turn until the person speaks again.
    const last = turns.at(-1);
    const turn = last?.role === 'assistant' ? last : turns[turns.push({id: String(id), role: 'assistant', raw: '', text: '', tools: []}) - 1]!;
    const words = textOf(message.content);
    if (words.trim()) turn.raw = words;
    for (const part of message.content as Part[]) {
      if (part?.type !== 'toolCall' || typeof part.name !== 'string') continue;
      turn.tools = [...turn.tools.filter(name => name !== part.name), part.name].slice(-TURN_TOOLS);
    }
  }
  const shown = turns.map(({raw, ...turn}) => ({...turn, text: excerpt(raw)})).filter(turn => turn.text || turn.tools.length).slice(-Math.max(1, maxTurns));
  if (shown.length) return shown;
  const preview = excerpt(previewText ?? '');
  return preview ? [{id: 'preview', role: 'assistant', text: preview, tools: []}] : [];
}
