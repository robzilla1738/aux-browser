import {readChatSpace} from './chat-space.ts';
import type {AuxChrome, Tab} from './chrome.ts';
import {documentChatSpace} from './document-space.ts';

/** A tab search can span windows. Internal pages use the native tab's Space,
 * even if both windows share the same Chromium profile and account. */
export async function visibleTabs(browser: AuxChrome, tabs: Tab[]) {
  const current = await documentChatSpace(browser);
  const visible = await Promise.all(tabs.map(async tab => {
    if (!(tab.url || tab.pendingUrl)?.startsWith('chrome-extension://' + browser.runtime.id + '/')) return true;
    if (!current || tab.id === undefined) return false;
    const owner = await readChatSpace(browser, {tabId: tab.id}).catch(() => undefined);
    return owner?.spaceId === current.spaceId && owner.profileId === current.profileId;
  }));
  return tabs.filter((_, index) => visible[index]);
}
