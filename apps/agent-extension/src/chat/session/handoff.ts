import {chatStorageKey} from '../../platform/document-space.ts';
import type {AvailableModel} from '../composer/models.ts';
import type {Message} from '../messages.ts';
import type {Session} from './store.ts';

export type ChatHandoff = {accountId: string; session: Session; messages: Message[]; models?: AvailableModel[]; at: number};

const KEY = 'aux.chat-handoff.v1';
/** Long enough for the page to load; a handoff left by a page that never got there is not taken later. */
const FRESH_MS = 30_000;

function attempt<Value>(run: () => Value, otherwise: Value): Value {
  try {
    return run();
  } catch {
    return otherwise;
  }
}

export const handOpenedChat = (storage: Pick<Storage, 'setItem'>, handoff: ChatHandoff): boolean => attempt(() => {
  storage.setItem(chatStorageKey(KEY), JSON.stringify(handoff));
  return true;
}, false);

/** The source and destination of a newly sent message opt into the composer handoff together. */
export function openHandedChat(address: string, source: 'home' | 'new') {
  const destination = new URL(address, location.href);
  destination.searchParams.set('opening', 'chat');
  document.documentElement.dataset.chatHandoff = source;
  location.replace(destination);
}

/** The handoff for this chat of this account, taken; none when it is for another chat, another account or stale. */
export function takeOpenedChat(storage: Pick<Storage, 'getItem' | 'removeItem'>, sessionId: string, accountId: string, now: number): ChatHandoff | undefined {
  const kept = attempt(() => JSON.parse(storage.getItem(chatStorageKey(KEY)) ?? 'null') as ChatHandoff | null, null);
  if (!kept || kept.session?.id !== sessionId) return undefined;
  attempt(() => storage.removeItem(chatStorageKey(KEY)), undefined);
  return String(kept.accountId) === accountId && now - kept.at >= 0 && now - kept.at < FRESH_MS && Array.isArray(kept.messages) ? kept : undefined;
}
