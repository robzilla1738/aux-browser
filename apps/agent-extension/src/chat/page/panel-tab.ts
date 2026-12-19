import type {Attachment} from '../messages.ts';
import {captureReference, type ReferenceApi} from '../composer/mentions.ts';
import {FOLLOWED_TAB} from '../session/store.ts';

export type PanelTab = {id?: number; windowId?: number; url?: string; title?: string; favIconUrl?: string};
export type PanelTabBrowser = {
  tabs: {query(filter: object): Promise<PanelTab[]>};
  debugger?: {getTargets(): Promise<{id: string; type?: string; tabId?: number}[]>};
  auxBrowserPreferences?: ReferenceApi;
};

/** The active tab of the panel's window, and its attachment when it is a web page the browser gives a reference for. */
export async function panelTabOf(browser: PanelTabBrowser): Promise<{tab: PanelTab | undefined; attachment?: Attachment}> {
  const [tab] = await browser.tabs.query({active: true, currentWindow: true});
  if (!tab?.url || tab.id === undefined || /^(chrome|chrome-extension|aux):/.test(tab.url)) return {tab};
  const targetId = (await browser.debugger?.getTargets().catch(() => []))?.find(target => target.tabId === tab.id && (target.type ?? 'page') === 'page')?.id;
  const reference = targetId ? await captureReference(targetId, tab.url, browser.auxBrowserPreferences) : undefined;
  if (!reference) return {tab};
  return {tab, attachment: {id: FOLLOWED_TAB, type: 'tab', targetId: reference.targetId, name: tab.title || tab.url, url: reference.url, documentCapability: reference.documentCapability, ...(tab.favIconUrl ? {faviconUrl: tab.favIconUrl} : {})}};
}

/** The page a selection was made on, as the selection carries it to the agent: the tab's browser id, title, address and
 * the reference that lets the agent work in it (the tab attachment's own fields), beside the selection's text and, for an
 * area, its picture (`previewImage`). */
export const sourceTabOf = (tab: Attachment, tabId: number | undefined) =>
  ({...(tabId === undefined ? {} : {tabId}), targetId: tab.targetId, name: tab.name, url: tab.url, documentCapability: tab.documentCapability});
