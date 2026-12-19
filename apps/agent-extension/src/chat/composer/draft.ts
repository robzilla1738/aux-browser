import type {Attachment} from '../messages.ts';

export type Draft = {text: string; attachments: Attachment[]; model?: string; access?: string; isIncognito?: boolean; [choice: string]: unknown};

/** Nothing is saved for an incognito draft or in an incognito window. */
export const savesDraft = (draft: Draft, isIncognitoWindow: boolean): boolean => !draft.isIncognito && !isIncognitoWindow;

/** A saved new-chat draft as it comes back: the model and access choices give way to the current defaults, except the access choice while Settings is not remembering access. */
export function restored(saved: Draft, remembersAccess: boolean): Draft {
  const {model: _, access, ...rest} = saved;
  return remembersAccess || access === undefined ? rest : {...rest, access};
}

/** Walking back through the prompts sent in this chat with ↑ and ↓. `at` counts back from the newest; undefined is the user's own draft. */
export type History = {prompts: readonly string[]; at: number | undefined; draft: string};

export const historyOf = (sent: readonly string[]): History => ({prompts: sent.filter((prompt, index) => prompt !== sent[index - 1]), at: undefined, draft: ''});

/** ↑ with the caret on the first line: only from an empty input, or while already walking. Returns the text to show, or nothing when the key is not history's. */
export function recalled(history: History, direction: 'older' | 'newer', input: {text: string; isCaretOnFirstLine: boolean}): {history: History; text: string} | undefined {
  const isWalking = history.at !== undefined && input.text === history.prompts[history.prompts.length - 1 - history.at];
  if (!isWalking && (direction === 'newer' || input.text !== '' || !input.isCaretOnFirstLine)) return undefined;
  const at = (isWalking ? history.at! : -1) + (direction === 'older' ? 1 : -1);
  if (at >= history.prompts.length) return undefined;
  if (at < 0) return {history: {...history, at: undefined}, text: history.draft};
  return {history: {...history, at, draft: isWalking ? history.draft : input.text}, text: history.prompts[history.prompts.length - 1 - at]!};
}

/** Prompt history entry carrying both the prompt text and its mention/reference attachments so ArrowUp recalls mentions intact. */
export type PromptHistoryEntry = {text: string; attachments: readonly Attachment[]};
export type RichHistory = {
  entries: readonly PromptHistoryEntry[];
  at: number | undefined;
  draft: PromptHistoryEntry;
};

const MENTION_TYPES = new Set(['tab', 'model', 'chat', 'directory', 'file', 'selection', 'skill']);

/** Filters a sent message's attachments down to mention/reference attachments safe to recall cleanly. */
export function recallableAttachments(attachments: readonly Attachment[] | undefined): Attachment[] {
  if (!attachments?.length) return [];
  return attachments
    .filter(attachment => MENTION_TYPES.has(attachment.type) && attachment.id !== 'followed-tab')
    .map(attachment => ({...attachment}));
}

const sameEntry = (a: PromptHistoryEntry | undefined, b: PromptHistoryEntry | undefined): boolean =>
  Boolean(a && b && a.text === b.text && a.attachments.length === b.attachments.length &&
    a.attachments.every((att, idx) => att.id === b.attachments[idx]?.id));

export function richHistoryOf(sent: readonly PromptHistoryEntry[]): RichHistory {
  const deduped: PromptHistoryEntry[] = [];
  for (const entry of sent) {
    if (!entry.text && !entry.attachments.length) continue;
    if (!sameEntry(deduped.at(-1), entry)) {
      deduped.push({text: entry.text, attachments: recallableAttachments(entry.attachments)});
    }
  }
  return {entries: deduped, at: undefined, draft: {text: '', attachments: []}};
}

/** Walks sent prompt history (with mentions intact) via ↑ and ↓ from an empty composer or while walking. */
export function recalledEntry(
  history: RichHistory,
  direction: 'older' | 'newer',
  input: {text: string; attachments: readonly Attachment[]; isCaretOnFirstLine: boolean},
): {history: RichHistory; text: string; attachments: readonly Attachment[]} | undefined {
  const current = history.at !== undefined ? history.entries[history.entries.length - 1 - history.at] : undefined;
  const isWalking = current !== undefined && input.text === current.text;
  if (!isWalking && (direction === 'newer' || input.text !== '' || !input.isCaretOnFirstLine)) return undefined;
  const at = (isWalking ? history.at! : -1) + (direction === 'older' ? 1 : -1);
  if (at >= history.entries.length) return undefined;
  if (at < 0) {
    return {
      history: {...history, at: undefined},
      text: history.draft.text,
      attachments: history.draft.attachments,
    };
  }
  const target = history.entries[history.entries.length - 1 - at]!;
  return {
    history: {
      ...history,
      at,
      draft: isWalking ? history.draft : {text: input.text, attachments: [...input.attachments]},
    },
    text: target.text,
    attachments: target.attachments,
  };
}

/** The drafts of sent messages being edited, by chat and message, kept while the page lives so a row scrolled away and back keeps its text. */
export function editDrafts() {
  const drafts = new Map<string, string>();
  const key = (chatId: string, messageKey: string) => `${chatId}\n${messageKey}`;
  return {
    get: (chatId: string, messageKey: string) => drafts.get(key(chatId, messageKey)),
    set: (chatId: string, messageKey: string, text: string) => void drafts.set(key(chatId, messageKey), text),
    /** Cancel, or a successful send. */
    discard: (chatId: string, messageKey: string) => void drafts.delete(key(chatId, messageKey)),
  };
}

/** An edit can be sent with text, or without if the message had files or folders. */
export const canSendEdit = (text: string, attachments: readonly Attachment[]): boolean =>
  text.trim() !== '' || attachments.some(attachment => attachment.type === 'file' || attachment.type === 'folder' || attachment.type === 'directory');

/** The turn pages after an edit: the reply's overview, then only the turns that came before the edited one (11). */
export function turnsAfterEdit<Turn extends {id: string}>(cached: readonly Turn[], overview: readonly Turn[], editedTurnId: string): Turn[] {
  // Turn pages are newest first, so what came before the edited turn is what follows it in the list.
  const edited = cached.findIndex(turn => turn.id === editedTurnId);
  const earlier = edited < 0 ? [] : cached.slice(edited + 1);
  const known = new Set(overview.map(turn => turn.id));
  return [...overview, ...earlier.filter(turn => !known.has(turn.id))];
}
