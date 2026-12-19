// The draft handoff lives in the same extension profile. No page titles,
// addresses, capabilities or note text go into a chat URL.
import {uuid, safeLink} from './document.ts';
import type {Attachment} from '../chat/messages.ts';

// Only the stable home Space owns the original account-only namespace.
// A separate prefix and escaped separators also isolate prefix scans.
export function deskScope(account: string | number, spaceId: string, homeSpaceId: string) {
  if (typeof spaceId !== 'string' || !spaceId || typeof homeSpaceId !== 'string' || !homeSpaceId)
    throw new Error('Aux could not identify this Space.');
  return spaceId === homeSpaceId ? String(account) : `space:${account}:${encodeURIComponent(spaceId).replaceAll('.', '%2E')}`;
}

export type DeskDraft = {id: string; session?: string; mode: 'chat' | 'agent' | 'gather'; tabs: Attachment[]};
const key = (account: string, id: string) => `aux.desk.draft.${account}.${id}`;
const sessionKey = (account: string, id: string) => `aux.desk.chat.${account}.${id}`;

function deskTabId(id: unknown) {
  const prefix = 'desk-tab:';
  if (typeof id !== 'string' || !id.startsWith(prefix)) return false;
  const key = id.slice(prefix.length);
  // Both supported PageIdentity formats, including restored older pages.
  return uuid(key) || /^p_[a-z0-9_]{6,126}$/.test(key);
}

export function parseDraft(id: string, value: string | null): DeskDraft | undefined {
  if (!value) return undefined;
  try {
    const draft = JSON.parse(value) as DeskDraft;
    if (draft?.id !== id || !['chat', 'agent', 'gather'].includes(draft.mode) || !Array.isArray(draft.tabs)) return undefined;
    if (draft.session !== undefined && typeof draft.session !== 'string') return undefined;
    if (!draft.tabs.every(tab => tab?.type === 'tab' && deskTabId(tab.id) && typeof tab.name === 'string' &&
      safeLink(tab.url) && (typeof tab.targetId === 'string' || tab.unreachable === true) && !tab.documentCapability && !tab.isChatTab)) return undefined;
    return draft;
  } catch {
    // A damaged draft, or unavailable page storage, must not break chat.
    return undefined;
  }
}

export function readDraft(account: string, id: string | null): DeskDraft | undefined {
  if (!uuid(id)) return undefined;
  try { return parseDraft(id, localStorage.getItem(key(account, id))); } catch { return undefined; }
}

export function putDraft(account: string, draft: DeskDraft) {
  localStorage.setItem(key(account, draft.id), JSON.stringify(draft));
}

export function bindDeskChat(account: string, session: string, id: string) {
  const draft = readDraft(account, id);
  if (!draft || (draft.session && draft.session !== session)) return;
  try {
    putDraft(account, {...draft, session});
    localStorage.setItem(sessionKey(account, session), id);
  } catch {
    // Creation already succeeded. Unavailable storage must not strand the chat.
  }
}

export function deskForSession(account: string, session: string) {
  if (typeof window === 'undefined') return undefined;
  try {
    const draft = readDraft(account, localStorage.getItem(sessionKey(account, session)));
    return draft?.session === session ? draft : undefined;
  } catch { return undefined; }
}

export function observeDesk(account: string, desk: DeskDraft, receive: (tabs: Attachment[]) => void) {
  const update = (event: StorageEvent) => {
    if (event.key === key(account, desk.id)) receive(readDraft(account, desk.id)?.tabs ?? []);
  };
  window.addEventListener('storage', update);
  return () => window.removeEventListener('storage', update);
}

export function deskPrompt(mode: DeskDraft['mode']) {
  if (mode === 'gather') return 'Gather the context from these tabs and Desk notes. Summarize the key facts, cite the sources and flag any open questions.';
  if (mode === 'agent') return 'Use the browser to ';
  return '';
}
