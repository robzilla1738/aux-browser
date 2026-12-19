// What the lists beside a chat follow: its sub-agents, its Aux Code agents, and the Summary's routines and files.
import {useSyncExternalStore} from 'react';
import type {Chat} from '../chat/session/store.ts';

/** How often a list with work under way is read again, while the page is visible. */
export const UNDER_WAY_MS = 1_000;

/** Keep supporting reads behind the initial transcript, then follow new rows and status changes. */
export function useChatProgress(chat: Chat): string | undefined {
  const rowCount = useSyncExternalStore(chat.transcript.subscribe, () => chat.transcriptReady ? chat.transcript.get().rows.length : undefined);
  const status = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.status);
  return rowCount === undefined ? undefined : `${rowCount}:${status ?? ''}`;
}
