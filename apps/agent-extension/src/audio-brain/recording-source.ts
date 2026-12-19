import {readChatSpace, type ChatSpaceBrowser} from '../platform/chat-space.ts';
import type {AuxChrome, Tab} from '../platform/chrome.ts';

export type RecordingSource = {id: number; url: string; label: string};
export type RecordingChoices = {tabs: RecordingSource[]; selected: RecordingSource | null};

type SourceBrowser = ChatSpaceBrowser & {tabs: Pick<AuxChrome['tabs'], 'query'>};

// tabs.query includes hidden Spaces in a shared profile. The Desk snapshot
// describes the foreground Space, which can differ from a background recorder.
export async function recordingTabs(browser: SourceBrowser, page: Tab): Promise<Tab[]> {
  if (page.id === undefined || !browser.auxBrowserPreferences?.commitCommand) return [];
  const windowId = page.windowId;
  const [owner, snapshot, tabs] = await Promise.all([
    readChatSpace(browser, {tabId: page.id}),
    browser.auxBrowserPreferences.commitCommand({kind: 'desk', operation: 'snapshot', windowId}),
    browser.tabs.query({windowId}),
  ]);
  const view = snapshot as {available?: boolean; space?: string; tabs?: {id: number; url: string}[]} | undefined;
  if (!owner || !view?.available || view.space !== owner.spaceId || !Array.isArray(view.tabs)) return [];
  const visible = new Map(view.tabs.map(tab => [tab.id, tab.url]));
  return tabs.filter(tab => tab.id !== undefined && !!tab.url && visible.get(tab.id) === tab.url);
}

export function recordingChoices(page: Tab, tabs: Tab[], previous?: RecordingChoices): RecordingChoices {
  const sources: RecordingSource[] = [];
  for (const tab of tabs) {
    if (tab.windowId !== page.windowId || tab.id === undefined || tab.id === page.id || tab.incognito ||
        tab.discarded || !tab.url || (tab.pendingUrl && tab.pendingUrl !== tab.url)) continue;
    const url = URL.parse(tab.url);
    if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) continue;
    const title = tab.title?.trim();
    const label = title && title !== url.host ? `${url.host} · ${title}` : url.host;
    sources.push({id: tab.id, url: tab.url, label});
  }
  // Use the opener exactly once. Never switch to a new page behind the person's back.
  const selected = previous
    ? sources.find(tab => tab.id === previous.selected?.id && tab.url === previous.selected.url)
    : sources.find(tab => tab.id === page.openerTabId);
  return {tabs: sources, selected: selected ?? null};
}
