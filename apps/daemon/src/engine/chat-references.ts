/* See THIRD_PARTY.md for applicable source credits. */
import {Type} from 'typebox';
import type {ChatSpace} from '../chat-space.ts';
import {historyItems, readItems} from '../provider-cli/handoff.mjs';
import {READ_CHAT_TEXT} from '../prompts/chat-references.ts';
import {text, type Tool} from '../tools/common.ts';

export type ReferencedChat = {id: string; title?: string | null; incognito?: boolean; ephemeral?: boolean; parentId?: string | null; archivedAt?: unknown; updatedAt?: unknown;
  trigger?: {type?: string} | null; toolState?: unknown; browserBinding?: unknown};
type Row = {id: string; msg: Record<string, unknown>};
export interface ReferenceStore {
  get(accountId: number, id: string): ReferencedChat | undefined;
  listPreviewItems(accountId: number, options: object): ReferencedChat[];
  listAllMessageRows(accountId: number, id: string): Promise<Row[]>;
}
/** The memory folder a chat sees (memoryCuration's scope): two chats are in the same Space when it is the same one. */
export type SpaceOf = (accountId: number, chat: ReferencedChat) => Promise<{prefix: string; closed?: boolean}>;

/** How many recent chats the `@` list offers. */
export const LISTED = 200;

/** A chat the user may hand to another: their own conversation, kept, not setup. A sub-agent, a routine run and an
 * incognito or ephemeral chat are not. */
const referable = (chat: ReferencedChat | undefined): chat is ReferencedChat =>
  !!chat && !chat.incognito && !chat.ephemeral && chat.trigger?.type !== 'onboarding' && chat.trigger?.type !== 'subagent';

/** Every chat id the user attached as a reference to this chat's messages (a `chat` attachment). */
const referencedIn = (rows: readonly Row[]) => new Set(rows.flatMap(({msg}) => (Array.isArray(msg.attachments) ? msg.attachments : [])
  .flatMap(attachment => (attachment?.type === 'chat' && typeof attachment.chatId === 'string' ? [attachment.chatId as string] : []))));

export function chatReferences(store: ReferenceStore, spaceOf: SpaceOf) {
  const sameSpace = async (accountId: number, one: ReferencedChat, other: ReferencedChat) => {
    const [a, b] = await Promise.all([spaceOf(accountId, one), spaceOf(accountId, other)]);
    return !a.closed && !b.closed && a.prefix === b.prefix;
  };
  return {
    /** The recent chats `@` lists for `from` (the chat being written in, or a new chat of a browser profile), newest first. */
    async list(accountId: number, from: ReferencedChat, chatSpace?: ChatSpace): Promise<{id: string; title: string; updatedAt?: unknown}[]> {
      if (from.incognito) return [];
      const candidates = store.listPreviewItems(accountId, {parent: 'root', order: 'desc', pinnedFirst: false, limit: LISTED * 2, chatSpace})
        .map(item => store.get(accountId, item.id)).filter(chat => chat?.id !== from.id && referable(chat)) as ReferencedChat[];
      const kept = chatSpace ? candidates : await Promise.all(candidates.map(async chat => (await sameSpace(accountId, from, chat) ? chat : undefined)));
      return kept.filter(chat => chat !== undefined).slice(0, LISTED).map(chat => ({id: chat.id, title: chat.title || '', ...chat.updatedAt ? {updatedAt: chat.updatedAt} : {}}));
    },
    /** `read_chat` for `readerId`: the referenced chat's messages by number, the newest when `from` is not given. */
    async read(accountId: number, readerId: string, input: {chat?: string; from?: number; count?: number; offset?: number; maxChars?: number}): Promise<string> {
      const reader = store.get(accountId, readerId), id = input.chat?.trim() ?? '', target = id ? store.get(accountId, id) : undefined;
      if (!reader || !referencedIn(await store.listAllMessageRows(accountId, readerId)).has(id)) throw new Error(READ_CHAT_TEXT.notReferenced);
      if (!referable(target) || reader.incognito || !await sameSpace(accountId, reader, target)) throw new Error(READ_CHAT_TEXT.unavailable);
      const messages = (await store.listAllMessageRows(accountId, id)).map(row => row.msg);
      // A fork of this chat holds this chat's history up to the fork, then its own: its own work is what was found.
      const branch = messages.findIndex(message => message.role === 'session-branch' && (message.parentSession as {id?: string} | undefined)?.id === readerId);
      const items = historyItems(messages, {full: true}), shared = branch < 0 ? 0 : historyItems(messages.slice(0, branch), {full: true}).length;
      const count = Math.max(1, Math.trunc(input.count ?? 10) || 10);
      const from = input.from ?? Math.max(shared + 1, items.length - count + 1);
      return [READ_CHAT_TEXT.heading(target.title || '', items.length, shared), readItems(items, {...input, from, count})].join('\n\n');
    },
  };
}
export type ChatReferences = ReturnType<typeof chatReferences>;

export const READ_CHAT_TOOL_NAME = 'read_chat';
type ReadInput = Parameters<ChatReferences['read']>[2];
/** `read_chat`, bound to the chat that reads. */
export const readChatTool = (read: (input: ReadInput) => Promise<string>): Tool<ReadInput> => {
  const {params} = READ_CHAT_TEXT;
  return {name: READ_CHAT_TOOL_NAME, label: 'Read Chat', description: READ_CHAT_TEXT.description,
    parameters: Type.Object({chat: Type.String({minLength: 1, description: params.chat}), from: Type.Optional(Type.Integer({minimum: 1, description: params.from})),
      count: Type.Optional(Type.Integer({minimum: 1, description: params.count})), offset: Type.Optional(Type.Integer({minimum: 0, description: params.offset})),
      maxChars: Type.Optional(Type.Integer({minimum: 200, description: params.maxChars}))}),
    execute: async (_toolCallId, input) => text(await read(input))};
};
