// The ⌘K bar acts on the chat in front: it asks the page showing that chat what it can do
// now, and asks it to do one. The chat's page (a tab's or the window's agent panel) answers over `chrome.runtime`
// messages with the actions something on it takes (chat-actions.ts) and its chat menu's items; running one happens on
// that page, as a shortcut there would. A page that shows no such chat stays silent, so the bar offers nothing for it.
// This file is the protocol and the bar's side, and imports nothing it runs, so the bar's first paint carries none of the
// chat; the page's side is serve.ts.
import type {ChatActionId} from '../chat-actions.ts';

export type {ChatActionId};

export const ASK_CHAT_ACTIONS = 'aux:chat-actions';
export const RUN_CHAT_ACTION = 'aux:run-chat-action';

/** Which chat: the one a tab shows by its ID, else the one the window's agent panel shows. */
export type ChatActionsAsk = {type: typeof ASK_CHAT_ACTIONS; spaceId?: string; chatId?: string; windowId?: number};
export type OfferedAction = {id: ChatActionId; title: string; chord?: string};
export type OfferedMenuItem = {key: string; label: string; isDestructive: boolean};
export type ChatActionsReply = {pageId: string; chatId: string; title: string; actions: OfferedAction[]; menu: OfferedMenuItem[]};
/** Runs one on the page that answered (`pageId`): a chat action, or a chat menu item by its key. */
export type RunChatActionAsk = {type: typeof RUN_CHAT_ACTION; pageId: string; chatId: string; action?: ChatActionId; menuKey?: string};

type Respond = (reply: unknown) => void;
export type Listener = (message: unknown, sender: unknown, respond: Respond) => boolean | void;
export type Messages = {onMessage: {addListener(listener: Listener): void; removeListener(listener: Listener): void}; sendMessage?(message: object): Promise<unknown>};
export const messages = (): Messages | undefined => (globalThis as {chrome?: {runtime?: Messages}}).chrome?.runtime;
/** What the bar sends on: the extension's `chrome.runtime`. */
export type Sender = {sendMessage?(message: object): Promise<unknown>};

const ANSWER_WAIT_MS = 400;

/** The bar's side: what the page showing this chat (or this window's panel's) can do, or none when no page answers. */
export async function askChatActions(ask: Omit<ChatActionsAsk, 'type'>, runtime: Sender | undefined = messages()): Promise<ChatActionsReply | undefined> {
  if (!runtime?.sendMessage) return undefined;
  const reply = await Promise.race([runtime.sendMessage({type: ASK_CHAT_ACTIONS, ...ask}).catch(() => undefined), new Promise(resolve => setTimeout(resolve, ANSWER_WAIT_MS))]);
  const answer = reply as Partial<ChatActionsReply> | undefined;
  return answer && typeof answer.pageId === 'string' && typeof answer.chatId === 'string' && Array.isArray(answer.actions) && Array.isArray(answer.menu) ? (answer as ChatActionsReply) : undefined;
}

/** Runs one on the page that answered; true when it ran. */
export async function runRemoteChatAction(run: Omit<RunChatActionAsk, 'type'>, runtime: Sender | undefined = messages()): Promise<boolean> {
  const reply = (await runtime?.sendMessage?.({type: RUN_CHAT_ACTION, ...run}).catch(() => undefined)) as {ok?: boolean} | undefined;
  return reply?.ok === true;
}

/** The chat an address shows: Aux's chat page, `…/aux-app.html#/u/<account>/tasks/<id>` (or main.html's). */
export function chatShownAt(url: string | undefined, extensionId: string): string | undefined {
  const page = URL.parse(url ?? '');
  if (!page || page.protocol !== 'chrome-extension:' || page.host !== extensionId || !['/main.html', '/aux-app.html'].includes(page.pathname)) return undefined;
  const id = /^#\/u\/[^/]+\/tasks\/([^/?#]+)/.exec(page.hash)?.[1];
  return id && id !== 'new' ? decodeURIComponent(id) : undefined;
}
