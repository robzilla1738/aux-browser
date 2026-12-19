// The open chat's actions as one vocabulary: a slash command, a coding shortcut, the ⌘K command
// bar and a button all ask for an action by name, and the part of the page that owns it (the Code card, the transcript,
// the composer) answers. Asking is a window event, so a surface can ask for an action whose owner it never imports; the
// owner that takes it calls `preventDefault()`, which is how the asker knows it was taken.
import {useEffect, useRef} from 'react';

export type ChatActionId =
  // The Code card (Changes and its git actions).
  | 'changes' | 'commit' | 'push' | 'pr' | 'review' | 'worktree'
  // The transcript and the session.
  | 'fork' | 'rewind' | 'undo' | 'redo' | 'take-back' | 'plan-panel' | 'export'
  // The composer.
  | 'plan-mode' | 'model' | 'access' | 'approve' | 'decline'
  // The page around the chat.
  | 'terminal' | 'next-needs-you';

export type ChatAction = {
  action: ChatActionId;
  /** The chat it is for; left out, the chat the page shows. */
  chatId?: string | undefined;
  /** A message it acts on (fork, rewind), by its key (messages.ts `messageKey`); left out, the latest that fits. */
  messageKey?: string | undefined;
  /** `export`: the format. */
  format?: 'markdown' | 'json' | undefined;
};

export const CHAT_ACTION_EVENT = 'aux:chat-action';

/** Asks for an action; true when a part of the page took it. */
export function runChatAction(detail: ChatAction, target: EventTarget = window): boolean {
  return !target.dispatchEvent(new CustomEvent<ChatAction>(CHAT_ACTION_EVENT, {detail, cancelable: true}));
}

export type ChatActionHandlers = Partial<Record<ChatActionId, (action: ChatAction) => boolean | void>>;

// What the page takes now, so a slash command, a shortcut or the ⌘K bar offers only what will run (never a dead row).
// An owner gives a handler only while it can act on it (a commit where there is a repository), so taking is offering.
type Taker = {chatId: string | undefined; target: EventTarget; actions: readonly ChatActionId[]};
const takers = new Set<Taker>();
const watchers = new Set<() => void>();
let version = 0;
const changed = () => ((version += 1), watchers.forEach(watcher => watcher()));

/** The actions something on the page takes for `chatId` now: an owner of that chat's, or of any for the chat the page
 * shows (`chatId` left out), as `useChatActions` takes them. */
export const offeredChatActions = (chatId: string | undefined, target: EventTarget = window): ReadonlySet<ChatActionId> =>
  new Set([...takers].filter(taker => taker.target === target && (chatId === undefined || taker.chatId === chatId)).flatMap(taker => taker.actions));

/** For `useSyncExternalStore`: the version rises whenever what is offered changes. */
export const chatActionsVersion = (): number => version;
export function subscribeChatActions(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => void watchers.delete(watcher);
}

/** Takes the actions this part of the page owns for `chatId` (and those for no chat in particular). A handler that
 * returns false leaves the action to another owner; anything else takes it. Give a handler only while it can act: the
 * actions with one are what the page offers (`offeredChatActions`). */
export function useChatActions(chatId: string | undefined, handlers: ChatActionHandlers, target: EventTarget = window): void {
  const current = useRef(handlers);
  current.current = handlers;
  const taken = (Object.keys(handlers) as ChatActionId[]).filter(action => handlers[action]).sort().join();
  useEffect(() => {
    if (!taken) return;
    const taker: Taker = {chatId, target, actions: taken.split(',') as ChatActionId[]};
    takers.add(taker);
    changed();
    return () => void (takers.delete(taker), changed());
  }, [chatId, target, taken]);
  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<ChatAction>).detail;
      if (event.defaultPrevented || !detail || (detail.chatId !== undefined && detail.chatId !== chatId)) return;
      const handler = current.current[detail.action];
      if (handler && handler(detail) !== false) event.preventDefault();
    };
    target.addEventListener(CHAT_ACTION_EVENT, listener);
    return () => target.removeEventListener(CHAT_ACTION_EVENT, listener);
  }, [chatId, target]);
}

/** `useChatActions` outside React (a stand-in, a page's plain script): takes the actions until the returned function is
 * called. */
export function takeChatActions(chatId: string | undefined, handlers: ChatActionHandlers, target: EventTarget = window): () => void {
  const taker: Taker = {chatId, target, actions: (Object.keys(handlers) as ChatActionId[]).filter(action => handlers[action])};
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<ChatAction>).detail;
    if (event.defaultPrevented || !detail || (detail.chatId !== undefined && detail.chatId !== chatId)) return;
    const handler = handlers[detail.action];
    if (handler && handler(detail) !== false) event.preventDefault();
  };
  takers.add(taker);
  target.addEventListener(CHAT_ACTION_EVENT, listener);
  changed();
  return () => {
    takers.delete(taker);
    target.removeEventListener(CHAT_ACTION_EVENT, listener);
    changed();
  };
}
