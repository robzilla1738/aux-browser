// A chat as a file: Markdown to read or paste, and Aux's own JSON, which imports back as the same chat.
// The JSON is versioned (`kind` and `version`); an import of one export is the same chat however often it is dropped
// (its id is the export's digest), and a newer Aux's version is refused with what to do.
import {createHash} from 'node:crypto';

export const CHAT_EXPORT_KIND = 'aux.chat';
export const CHAT_EXPORT_VERSION = 1;

type Block = {type?: unknown; text?: unknown; thinking?: unknown; id?: unknown; name?: unknown; arguments?: unknown; mimeType?: unknown};
export type ExportedMessage = {role: string; content?: unknown; [field: string]: unknown};
export type ExportedChat = {id: string; title: string; createdAt: string; model: Record<string, unknown>; cwd?: string};
export type ChatExport = {kind: typeof CHAT_EXPORT_KIND; version: number; exportedAt: string; chat: ExportedChat; messages: ExportedMessage[]};
type Chat = {id: string; title?: unknown; createdAt: Date | string; model?: unknown; cwd?: string};

/** The rows that make the conversation: what was said, the tool calls with their results, and a compaction's summary.
 * Run bookkeeping (turn lifecycle, metadata rows, notes) stays with the chat it came from. */
const CONVERSATION = new Set(['user', 'assistant', 'toolResult', 'compaction']);

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const blocksOf = (content: unknown): Block[] => typeof content === 'string' ? [{type: 'text', text: content}] : Array.isArray(content) ? content.filter(isRecord) : [];
const textOf = (content: unknown) => blocksOf(content).filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n\n');

/** A user message's attachments name files in the chat's own folder, so the export keeps only their names. */
const portable = (message: ExportedMessage): ExportedMessage => {
  if (message.role !== 'user' || !Array.isArray(message.attachments)) return message;
  const {attachments, ...rest} = message;
  const names = attachments.filter(isRecord).map(each => each.name).filter((name): name is string => typeof name === 'string');
  return names.length ? {...rest, attachmentNames: names} : rest;
};

export const conversationOf = (messages: readonly unknown[]): ExportedMessage[] =>
  messages.filter((message): message is ExportedMessage => isRecord(message) && typeof message.role === 'string' && CONVERSATION.has(message.role)).map(portable);

const iso = (value: Date | string) => new Date(value).toISOString();
const titleOf = (chat: Chat) => (typeof chat.title === 'string' && chat.title.trim()) || 'Chat';

export function chatJson(chat: Chat, messages: readonly unknown[], now = new Date()): string {
  const exported: ChatExport = {kind: CHAT_EXPORT_KIND, version: CHAT_EXPORT_VERSION, exportedAt: now.toISOString(),
    chat: {id: chat.id, title: titleOf(chat), createdAt: iso(chat.createdAt), model: isRecord(chat.model) ? chat.model : {}, ...chat.cwd ? {cwd: chat.cwd} : {}},
    messages: conversationOf(messages)};
  return `${JSON.stringify(exported, null, 2)}\n`;
}

/** A fence longer than any run of backticks in `text`, so a code block can hold anything. */
const fenced = (text: string, language = '') => {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map(match => match[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${language}\n${text}\n${fence}`;
};
const argumentsOf = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value ?? {}, null, 2);

export function chatMarkdown(chat: Chat, messages: readonly unknown[], now = new Date()): string {
  const conversation = conversationOf(messages);
  const results = new Map(conversation.filter(message => message.role === 'toolResult' && typeof message.toolCallId === 'string').map(message => [message.toolCallId as string, message]));
  const called = new Set<string>();
  const model = isRecord(chat.model) && typeof chat.model.modelId === 'string' ? chat.model.modelId : undefined;
  const parts = [`# ${titleOf(chat)}`, `_Exported from Aux on ${now.toISOString().slice(0, 10)}${model ? ` · ${model}` : ''}_`];
  const result = (message: ExportedMessage) => {
    const output = textOf(message.content);
    return `${message.isError === true ? 'Failed' : 'Result'}:\n\n${fenced(output || '(no output)')}`;
  };
  for (const message of conversation) {
    if (message.role === 'user') {
      const names = Array.isArray(message.attachmentNames) ? message.attachmentNames : [];
      const images = blocksOf(message.content).filter(block => block.type === 'image').length;
      parts.push('## You', [textOf(message.content), ...names.map(name => `Attached: ${name}`), ...images ? [`(${images} ${images === 1 ? 'image' : 'images'})`] : []].filter(Boolean).join('\n\n'));
    } else if (message.role === 'assistant') {
      const body: string[] = [];
      for (const block of blocksOf(message.content)) {
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) body.push(block.text);
        if (block.type === 'toolCall' && typeof block.name === 'string') {
          body.push(`**Tool: ${block.name}**\n\n${fenced(argumentsOf(block.arguments), 'json')}`);
          const answer = typeof block.id === 'string' ? results.get(block.id) : undefined;
          if (answer) {
            called.add(block.id as string);
            body.push(result(answer));
          }
        }
      }
      if (body.length) parts.push('## Aux', body.join('\n\n'));
    } else if (message.role === 'toolResult' && !called.has(String(message.toolCallId))) {
      parts.push(`**${typeof message.toolName === 'string' ? message.toolName : 'Tool'}**\n\n${result(message)}`);
    } else if (message.role === 'compaction' && typeof message.summary === 'string') {
      parts.push('## Summary of earlier messages', message.summary);
    }
  }
  return `${parts.join('\n\n')}\n`;
}

/** A file name from the chat's title: letters, digits and dashes, never empty. */
export const exportFileName = (chat: Chat, extension: 'md' | 'json') =>
  `${titleOf(chat).normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'chat'}.${extension}`;

export class ChatImportError extends Error {}

/** Reads Aux's JSON export, or says plainly why the file isn't one this Aux can open. */
export function parseChatExport(text: string): ChatExport {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new ChatImportError('This file isn’t a chat exported from Aux. Choose a .json file from Export as JSON.'); }
  if (!isRecord(value) || value.kind !== CHAT_EXPORT_KIND) throw new ChatImportError('This file isn’t a chat exported from Aux. Choose a .json file from Export as JSON.');
  if (typeof value.version !== 'number' || !Number.isInteger(value.version) || value.version < 1) throw new ChatImportError('This chat file is damaged: it has no version.');
  if (value.version > CHAT_EXPORT_VERSION) throw new ChatImportError('This chat was exported by a newer Aux. Update Aux to import it.');
  const {chat, messages} = value;
  if (!isRecord(chat) || typeof chat.id !== 'string' || !chat.id || !Array.isArray(messages)) throw new ChatImportError('This chat file is damaged: its chat or messages are missing.');
  return {kind: CHAT_EXPORT_KIND, version: value.version, exportedAt: typeof value.exportedAt === 'string' ? value.exportedAt : new Date(0).toISOString(),
    chat: {id: chat.id, title: typeof chat.title === 'string' && chat.title.trim() ? chat.title : 'Imported chat',
      createdAt: typeof chat.createdAt === 'string' && !Number.isNaN(Date.parse(chat.createdAt)) ? chat.createdAt : new Date().toISOString(),
      model: isRecord(chat.model) ? chat.model : {}, ...typeof chat.cwd === 'string' && chat.cwd ? {cwd: chat.cwd} : {}},
    messages: conversationOf(messages)};
}

/** The imported chat's id: the same export imports as the same chat, for this account. */
export const importedChatId = (accountId: number, exported: ChatExport) =>
  `i_${createHash('sha256').update(JSON.stringify([accountId, exported.chat.id, exported.messages])).digest('base64url').slice(0, 26)}`;
