import type {AuxChrome} from '../platform/chrome.ts';
import type {Daemon} from '../platform/daemon.ts';

export type ChatPreview = {id: string; title: string; updatedAt: number};

// recents gives updatedAt as epoch milliseconds, search as an ISO string.
const previews = (rows: unknown) => (rows as {id: string; title: string; updatedAt: number | string}[]).map(({id, title, updatedAt}) => ({id, title, updatedAt: new Date(updatedAt).getTime()}));

export const recentChats = async (daemon: Daemon, signal: AbortSignal): Promise<ChatPreview[]> => previews(await daemon.get('/session/for-chrome/recents', {}, signal));

/** `query` must not be empty: the route answers 500 without one. */
export const searchChats = async (daemon: Daemon, query: string, limit: number, signal: AbortSignal): Promise<ChatPreview[]> =>
  previews(await daemon.get('/session/for-chrome/search', {q: query, limit: String(limit)}, signal));

export async function browserTabs(browser: AuxChrome, filter: object) {
  const tabs = await browser.tabs.query(filter);
  if (!browser.auxAccount?.setProfileAccount) return tabs;
  return (await import('../platform/chat-tabs.ts')).visibleTabs(browser, tabs);
}
