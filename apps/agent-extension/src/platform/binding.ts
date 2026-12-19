
import type {ChatSpace} from './chat-space.ts';

/** The browser profile behind a page, as chrome.auxAccount.getProfileContext() describes it (4.2). */
export type ProfileContext = {
  profileId?: string;
  chromiumProfileId?: string;
  syncProfileId?: string;
  auxUserId?: string;
  boundUserId?: string;
  boundAccountId?: number;
  profileIndex?: number;
  bindingVersion?: number;
  profilePath?: string;
  localOnly?: boolean;
};

/** Where the last good binding of this browser profile is kept, as a JSON string with its `accountId` (4.3). */
export const LAST_BINDING_KEY = 'lastResolvedProfileAccount';

/** Which daemon account this page's browser profile uses (4.3). */
export type Binding = {accountId: number; browserProfile: ProfileContext | null; chatSpace?: ChatSpace};

/** The ids other parts of Aux know this page's profile by: its profileId, then its chromiumProfileId. */
export const profileIdsOf = (binding: Binding): string[] => [binding.browserProfile?.profileId, binding.browserProfile?.chromiumProfileId].filter(id => id !== undefined);

/** A new chat's `browserBinding`: this page's profile and mode, and its tab's window and debugger target. */
export type BrowserBinding = {profileId: string; spaceId?: string; browserMode: 'default' | 'incognito'; windowId: number; anchorTargetId: string};

type BindingTab = {id?: number; windowId?: number};
type Target = {id: string; type: string; tabId?: number};

export function browserBindingOf(binding: Binding, isIncognito: boolean, tab: BindingTab | undefined, targets: readonly Target[]): BrowserBinding | undefined {
  const profileId = binding.browserProfile?.profileId;
  const anchorTargetId = targets.find(target => target.type === 'page' && target.tabId !== undefined && target.tabId === tab?.id)?.id;
  if (!profileId || tab?.windowId === undefined || !anchorTargetId) return undefined;
  return {profileId, ...(binding.chatSpace && {spaceId: binding.chatSpace.spaceId}), browserMode: isIncognito ? 'incognito' : 'default', windowId: tab.windowId, anchorTargetId};
}

/** What a page reads to bind a new chat. Every call answers for the page's own profile only. */
export type BindingBrowser = {
  extension: {inIncognitoContext: boolean};
  tabs: {get?(id: number): Promise<BindingTab>; getCurrent?(): Promise<BindingTab | undefined>; query(filter: {active: true; currentWindow?: true; windowId?: number}): Promise<BindingTab[]>};
  windows: {getLastFocused(filter: {windowTypes: string[]}): Promise<{id?: number}>};
  debugger: {getTargets(): Promise<Target[]>};
};

export type Anchor = 'own-tab' | 'panel-window' | 'last-focused-window' | {tabId: number};

/** A new chat's `browserBinding` from the page that makes it, so the daemon never has to pick among an account's profiles. */
export async function pageBrowserBinding(browser: BindingBrowser, binding: Binding, anchor: Anchor): Promise<BrowserBinding | undefined> {
  const activeIn = async (windowId: number | undefined) => (windowId === undefined ? undefined : (await browser.tabs.query({active: true, windowId}))[0]);
  const tab =
    typeof anchor === 'object' ? await browser.tabs.get?.(anchor.tabId)
    : anchor === 'own-tab' ? await browser.tabs.getCurrent?.()
    : anchor === 'panel-window' ? (await browser.tabs.query({active: true, currentWindow: true}))[0]
    : await activeIn((await browser.windows.getLastFocused({windowTypes: ['normal']})).id);
  return browserBindingOf(binding, browser.extension.inIncognitoContext, tab, await browser.debugger.getTargets());
}
