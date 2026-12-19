// Slipstream's explicit tab-strip gestures. A task may never pass a destination or
// claim ownership of a user's tab. Resolve the neighbour in Chromium strip order,
// including internal pages that deliberately aren't in the agent's page listing.
import type {WorkerChrome} from './chrome.ts';
import type {Command} from './commands.ts';
import type {Lease} from './lease.ts';

export function liveTab(chrome: Pick<WorkerChrome, 'windows' | 'tabs'>, lease: Lease): Command {
  return async ({action, activeTabId}, {windowId, signal}) => {
    if (windowId === undefined || typeof activeTabId !== 'number' || (action !== 'nextTab' && action !== 'previousTab' && action !== 'closeTab')) {
      throw new Error('Choose the Aux tab to control.');
    }
    const [front, tabs] = await Promise.all([
      chrome.windows.getLastFocused({windowTypes: ['normal']}),
      chrome.tabs.query({windowId}),
    ]);
    const ordered = tabs.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    const current = ordered.findIndex(tab => tab.active);
    if (front.id !== windowId || front.incognito || ordered[current]?.id !== activeTabId || ordered.some(tab => tab.incognito || tab.windowId !== windowId)) {
      throw new Error('The selected Aux tab changed. Try again in the intended window.');
    }
    signal.throwIfAborted();
    if (action === 'closeTab') {
      await lease.physical('chrome-tabs-remove', () => chrome.tabs.remove(activeTabId));
      if ((await chrome.tabs.query({})).some(tab => tab.id === activeTabId)) throw new Error('The tab is still open. Check for a prompt.');
      return {closed: true, tabId: activeTabId};
    }
    if (ordered.length === 1) throw new Error('This window has only one tab.');
    const neighbour = ordered[(current + ordered.length + (action === 'nextTab' ? 1 : -1)) % ordered.length]?.id;
    if (neighbour === undefined || neighbour === activeTabId) throw new Error('The next tab is unavailable.');
    await lease.physical('chrome-tabs-update', () => chrome.tabs.update(neighbour, {active: true}));
    const [selected] = await chrome.tabs.query({active: true, windowId});
    if (selected?.id !== neighbour) throw new Error('The tab did not switch. Check the selected tab.');
    return {tabId: neighbour};
  };
}
