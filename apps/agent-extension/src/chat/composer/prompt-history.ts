// ⌃R's prompt history: what the person sent from any chat on this device (kept in localStorage, never an incognito
// chat's), with this chat's own messages, saved prompts and the daemon's message search (`chats.search`), as one ranked list.
import {chatStorageKey} from '../../platform/document-space.ts';
export const PROMPT_HISTORY_KEY = 'aux.prompt-history.v1';
/** The most prompts kept on this device: the oldest go first. */
export const MOST_REMEMBERED_PROMPTS = 500;

export type RememberedPrompt = {text: string; at: number; sessionId?: string; sessionTitle?: string};
type Store = Pick<Storage, 'getItem' | 'setItem'>;

const deviceStorage = (): Store | undefined => {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
};

const isRemembered = (value: unknown): value is RememberedPrompt =>
  typeof value === 'object' && value !== null && typeof (value as RememberedPrompt).text === 'string' && typeof (value as RememberedPrompt).at === 'number';

/** The prompts kept on this device, the latest first. */
export function rememberedPrompts(store: Store | undefined = deviceStorage()): RememberedPrompt[] {
  try {
    const kept: unknown = JSON.parse(store?.getItem(chatStorageKey(PROMPT_HISTORY_KEY)) ?? '[]');
    return Array.isArray(kept) ? kept.filter(isRemembered) : [];
  } catch {
    return [];
  }
}

/** A sent prompt, first in the list; the same text sent before moves up rather than being kept twice. An incognito chat's is not kept. */
export function rememberPrompt(prompt: RememberedPrompt & {isIncognito?: boolean}, store: Store | undefined = deviceStorage()): void {
  const {isIncognito, ...entry} = prompt;
  const text = entry.text.trim();
  if (isIncognito || !text || !store) return;
  const kept = [{...entry, text}, ...rememberedPrompts(store).filter(each => each.text.trim() !== text)].slice(0, MOST_REMEMBERED_PROMPTS);
  try {
    store.setItem(chatStorageKey(PROMPT_HISTORY_KEY), JSON.stringify(kept));
  } catch {
    // A full or refused store keeps what it had.
  }
}

/** Where a found prompt came from: this chat, this device's history, a saved prompt, or the daemon's search of every chat. */
export type FoundPrompt = {text: string; source: 'chat' | 'history' | 'saved' | 'search'; at?: number; sessionId?: string; title?: string; savedId?: string};

export type PromptSources = {
  local: readonly RememberedPrompt[];
  /** This chat's messages, in the order sent. */
  transcriptMessages: readonly {text: string; at?: number}[];
  stashed: readonly {id: string; savedAt: number; preview: string}[];
  daemonMatches: readonly {chatId: string; title: string; snippet: string; updatedAt: number}[];
  sessionId?: string | undefined;
};

const SOURCE_RANK: Record<FoundPrompt['source'], number> = {chat: 0, history: 1, saved: 2, search: 3};

/** Every word of the query, in any order and case. */
const matches = (text: string, words: readonly string[]) => {
  const haystack = text.toLocaleLowerCase();
  return words.every(word => haystack.includes(word));
};

/** The prompts that hold every word typed: those starting with the query first, then by source (this chat, this device,
 * saved, every chat), the latest first in each; one text is listed once, where it ranks best. */
export function searchPromptHistory(query: string, sources: PromptSources): FoundPrompt[] {
  const needle = query.trim().toLocaleLowerCase(), words = needle.split(/\s+/).filter(Boolean);
  const all: FoundPrompt[] = [
    ...sources.transcriptMessages.map((message, index) => ({text: message.text, source: 'chat' as const, at: message.at ?? index, ...(sources.sessionId ? {sessionId: sources.sessionId} : {})})).reverse(),
    ...sources.local.map(entry => ({text: entry.text, source: 'history' as const, at: entry.at, ...(entry.sessionId ? {sessionId: entry.sessionId} : {}), ...(entry.sessionTitle ? {title: entry.sessionTitle} : {})})),
    ...sources.stashed.map(entry => ({text: entry.preview, source: 'saved' as const, at: entry.savedAt, savedId: entry.id})),
    ...(needle ? sources.daemonMatches.map(hit => ({text: hit.snippet, source: 'search' as const, at: hit.updatedAt, sessionId: hit.chatId, title: hit.title})) : []),
  ];
  const isPrefix = (found: FoundPrompt) => (needle && found.text.trim().toLocaleLowerCase().startsWith(needle) ? 0 : 1);
  const ranked = all
    .filter(found => found.text.trim() && matches(found.text, words))
    .map((found, order) => ({found, order}))
    .sort((a, b) => isPrefix(a.found) - isPrefix(b.found) || SOURCE_RANK[a.found.source] - SOURCE_RANK[b.found.source] || (a.found.source === 'chat' ? a.order - b.order : (b.found.at ?? 0) - (a.found.at ?? 0)));
  const seen = new Set<string>();
  return ranked.flatMap(({found}) => {
    const key = found.text.trim();
    if (seen.has(key)) return [];
    seen.add(key);
    return [found];
  });
}
