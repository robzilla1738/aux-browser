// The chat page's side of the ⌘K bar's questions (remote.ts): the page showing a chat says what something on it takes
// for that chat now (chat-actions.ts), with each action's keys from the keymap, and its chat menu's items; and runs one
// when asked, as a shortcut there would.
import {currentChatSpace, spaceLifetime} from '../../platform/document-space.ts';
import {useEffect, useRef} from 'react';
import {offeredChatActions, runChatAction, type ChatActionId} from '../chat-actions.ts';
import {t} from '../../strings/t.ts';
import {keyOf} from './keymap.ts';
import {ASK_CHAT_ACTIONS, messages, RUN_CHAT_ACTION, type ChatActionsAsk, type ChatActionsReply, type Listener, type RunChatActionAsk} from './remote.ts';
import {currentKeymap} from './use-keymap.ts';

/** What the actions without keys of their own are called. */
const TITLES: Partial<Record<ChatActionId, () => string>> = {
  review: () => t('Review changes'),
  worktree: () => t('Work in a new worktree'),
  'take-back': () => t('Take back message'),
  'plan-panel': () => t('Show plan'),
  export: () => t('Export chat'),
};
export const actionTitle = (action: ChatActionId): string => keyOf(action)?.title ?? TITLES[action]?.() ?? action;

/** A chat menu item (Kit's `MenuAction`); its key, else its label, names it. */
export type MenuEntry = {key?: string; label: string; isDestructive?: boolean; isDisabled?: boolean; onPress(): void};
const keyOfEntry = (entry: MenuEntry) => entry.key ?? entry.label;
export type Served = {chatId(): string | undefined; title(): string; windowId?(): number | undefined; menu?(): readonly MenuEntry[]};

/** The page answers the bar for its chat while `served` names one. Gives what stops it. */
export function serveChatActions(served: Served): () => void {
  const runtime = messages();
  if (!runtime?.onMessage) return () => {};
  const pageId = crypto.randomUUID();
  const listener: Listener = (message, _sender, respond) => {
    const asked = message as (Partial<Omit<ChatActionsAsk, 'type'> & Omit<RunChatActionAsk, 'type'>> & {type?: string}) | undefined;
    const chatId = served.chatId();
    if (!chatId || spaceLifetime.aborted) return;
    if (asked?.type === ASK_CHAT_ACTIONS) {
      if (asked.spaceId !== currentChatSpace()?.spaceId) return;
      const isMine = asked.chatId !== undefined ? asked.chatId === chatId : asked.windowId !== undefined && asked.windowId === served.windowId?.();
      if (!isMine) return;
      const keymap = currentKeymap();
      const actions = [...offeredChatActions(chatId)].map(id => ({id, title: actionTitle(id), ...(keymap.get(id) ? {chord: keymap.get(id)} : {})}));
      const menu = (served.menu?.() ?? []).filter(entry => !entry.isDisabled).map(entry => ({key: keyOfEntry(entry), label: entry.label, isDestructive: entry.isDestructive === true}));
      respond({pageId, chatId, title: served.title(), actions, menu} satisfies ChatActionsReply);
      return;
    }
    if (asked?.type === RUN_CHAT_ACTION && asked.pageId === pageId && asked.chatId === chatId) {
      if (asked.action) return void respond({ok: offeredChatActions(chatId).has(asked.action) && runChatAction({action: asked.action, chatId})});
      const entry = served.menu?.().find(each => !each.isDisabled && keyOfEntry(each) === asked.menuKey);
      entry?.onPress();
      respond({ok: entry !== undefined});
    }
  };
  runtime.onMessage.addListener(listener);
  return () => runtime.onMessage.removeListener(listener);
}

/** The chat page's side of it: its chat, its title and its chat menu, as they are now. */
export function useServedChatActions(chatId: string | undefined, title: string, menu: readonly MenuEntry[] = []): void {
  const latest = useRef({chatId, title, menu});
  latest.current = {chatId, title, menu};
  useEffect(() => {
    return serveChatActions({chatId: () => latest.current.chatId, title: () => latest.current.title, menu: () => latest.current.menu});
  }, []);
}

