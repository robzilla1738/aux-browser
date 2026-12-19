import type {AuxChrome, HostReply} from '../platform/chrome.ts';
import type {Daemon} from '../platform/daemon.ts';
import {browserTabs} from './chats.ts';
import {asContextReply, type CommandContext} from './context.ts';
import type {ClosingItem, Item} from './items.ts';
import type {Text} from './strings.ts';
import {runRemoteChatAction, type Sender} from '../chat/keys/remote.ts';
import {auxAddress} from '../platform/pages.ts';

export type CommitTools = {chrome: AuxChrome; text: Text; copy(text: string): Promise<void>; loadDaemon(): Promise<Daemon>; now(): number};

/** What a Ghost can open (section 9.2): an address or search, a site the person uses, and a bookmark's, visit's or
 * memory's page. */
export const opensInGhost = (item: Item | undefined): boolean =>
  item?.kind === 'aux-navigate' || item?.kind === 'aux-site' || item?.kind === 'bookmark' || item?.kind === 'history' ||
  item?.kind === 'memory';

export async function commit(item: ClosingItem, context: CommandContext, tools: CommitTools, ghost = false): Promise<void> {
  const {chrome, text} = tools;
  // A Ghost the host does not offer here is a plain open.
  const asGhost = ghost && context.ghostAvailable === true ? {ghost: true} : {};
  const {generation} = context;
  const host = chrome.auxBrowserPreferences;
  const targetWindow = !context.incognito && context.windowId !== undefined ? {windowId: context.windowId} : {};
  const settled = <Reply extends HostReply>(reply: Reply, fallback = text('errorNotCompleted')) => {
    if (!reply.success) throw new Error(reply.error || fallback);
    return reply;
  };
  const run = async (request: {kind: string} & Record<string, unknown>) => settled(await host.commitCommand({generation, ...request}));
  const inOrganization = (kind: string, id: string) => {
    if (!context.organization) throw new Error(text('errorOrganizationExpired'));
    return run({kind, id, organizationOwner: context.organization.ownerGeneration, organizationRevision: context.organization.revision});
  };
  const requireSameOpening = async () => {
    const latest = asContextReply(await host.getCommandContext());
    if (!latest.success || latest.generation !== generation) throw new Error(text('errorContextExpired'));
  };

  /** A chat's page: not the navigate commit, which would open the chat again: the tab already showing it comes forward
   * and goes to `url` when that is a place in it (a message found in it). */
  const showChat = async (url: string, goesTo = false) => {
    await requireSameOpening();
    const chatKey = (address: string | undefined) => {
      const page = URL.parse(address ?? '');
      if (!page || page.protocol !== 'chrome-extension:' || !['/main.html', '/aux-app.html'].includes(page.pathname)) return;
      const route = /^#\/u\/([^/]+)\/tasks\/([^/?#]+)/.exec(page.hash);
      if (route) return JSON.stringify([page.host, route[1], route[2]]);
    };
    const target = chatKey(url);
    const showing = (await browserTabs(chrome, {})).find(tab => target && chatKey(tab.url ?? tab.pendingUrl) === target);
    await requireSameOpening();
    if (showing?.id === undefined) {
      await chrome.tabs.create({...targetWindow, url});
      return;
    }
    if (goesTo) await chrome.tabs.update(showing.id, {url});
    await chrome.tabs.update(showing.id, {active: true});
    await chrome.windows.update(showing.windowId, {focused: true});
  };
  switch (item.kind) {
    case 'aux-navigate':
      await run({kind: 'navigate', text: item.text, ...asGhost});
      return;
    case 'aux-site':
    case 'bookmark':
    case 'history':
    case 'memory':
      await run({kind: 'navigate', text: item.url, ...asGhost});
      return;
    case 'open-tab':
      await run({kind: 'activate-tab', tabId: item.tabId});
      return;
    case 'aux-logical-tab':
      // A loaded tab is already bound to this window. Unrelated organization
      // revisions must not invalidate its tab ID while the user is choosing.
      if (item.nativeTabId !== undefined && context.windowTabIds?.includes(item.nativeTabId)) {
        await run({kind: 'activate-tab', tabId: item.nativeTabId});
        return;
      }
      await inOrganization('activate-logical-tab', item.logicalId);
      return;
    case 'aux-space':
      await inOrganization('select-space', item.spaceId);
      return;
    case 'aux-command':
      await run({kind: 'command', commandId: item.commandId});
      return;
    case 'aux-new-blank-tab':
      await run({kind: 'new-blank-tab'});
      return;
    case 'aux-ask-query': {
      const {askAux} = await import('./ask.ts');
      await askAux(item.text, context, tools, requireSameOpening);
      return;
    }
    case 'aux-context-action': {
      const {askWithContext} = await import('./context-ask.ts');
      await askWithContext(item, context, tools);
      return;
    }
    case 'aux-answer':
      await tools.copy(item.text);
      return;
    case 'aux-settings':
      await chrome.tabs.create({...targetWindow, url: chrome.runtime.getURL(item.url)});
      return;
    case 'aux-pip':
      settled(await host.togglePictureInPicture({generation}));
      return;
    case 'aux-audio-brain-start': {
      const [activeTab] = await chrome.tabs.query({active: true, windowId: context.windowId});
      const reply = await (chrome.runtime as unknown as {sendMessage(msg: object): Promise<{ok?: boolean; error?: string} | undefined>}).sendMessage({
        type: 'audio-brain:start',
        ...(activeTab?.id !== undefined ? {tabId: activeTab.id} : {}),
        includeMic: false,
        openPanel: true,
      });
      if (reply && reply.ok === false) throw new Error(reply.error || text('errorNotCompleted'));
      return;
    }
    case 'aux-audio-brain-library': {
      const daemon = await tools.loadDaemon();
      const {accountId} = await daemon.binding();
      await chrome.tabs.create({...targetWindow, url: chrome.runtime.getURL(`aux-app.html#/u/${accountId}/audio-brain`)});
      return;
    }
    case 'aux-swarms': {
      const daemon = await tools.loadDaemon();
      const {accountId} = await daemon.binding();
      await chrome.tabs.create({...targetWindow, url: chrome.runtime.getURL(`aux-app.html#/u/${accountId}/swarm`)});
      return;
    }
    case 'aux-developer-tools':
      settled(await host.openDeveloperTools({generation}));
      return;
    case 'aux-developer-extensions':
      settled(await host.openExtensionManager({generation}));
      return;
    case 'recently-closed':
      await requireSameOpening();
      await chrome.sessions.restore(item.restoreSessionId);
      return;
    case 'extension':
      await requireSameOpening();
      if (item.isApp) await chrome.management.launchApp(item.extensionId);
      else if (chrome.management.launchExtension) await chrome.management.launchExtension(item.extensionId);
      else await chrome.tabs.create({...targetWindow, url: `chrome-extension://${item.extensionId}/popup.html`});
      return;
    case 'aux-chat-action': {
      await requireSameOpening();
      const ran = await runRemoteChatAction({pageId: item.pageId, chatId: item.chatId, ...(item.action ? {action: item.action} : {}), ...(item.menuKey ? {menuKey: item.menuKey} : {})}, chrome.runtime as Sender);
      if (!ran) throw new Error(text('errorNotCompleted'));
      return;
    }
    case 'chat':
      return showChat(item.url);
    case 'aux-message':
      return showChat(item.url, true);
    case 'aux-continue':
      await requireSameOpening();
      await chrome.tabs.create({...targetWindow, url: item.url});
      return;
    case 'native-session': {
      await requireSameOpening();
      if (item.previews) {
        await chrome.tabs.create({...targetWindow, url: item.previewUrl});
        return;
      }
      if (item.chatUrl) return showChat(item.chatUrl);
      // The same session, followed where its tool still has it open (plan 1.3); the chat it continues in opens.
      const daemon = await tools.loadDaemon();
      const {chats, failed} = (await daemon.mutate('nativeSessions.continue', {accountId: item.accountId, keys: [item.sessionKey], mode: item.held ? 'follow' : 'same'})) as {chats: {chatId: string}[]; failed: {reason: string}[]};
      if (!chats[0]) throw new Error(failed[0]?.reason || text('errorNotCompleted'));
      return showChat(chrome.runtime.getURL(auxAddress(`/u/${item.accountId}/tasks/${encodeURIComponent(chats[0].chatId)}`)));
    }
  }
}
