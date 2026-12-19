import {savedAccessFields} from '../chat/composer/access.ts';
import {browserBindingOf} from '../platform/binding.ts';
import {localPreviewAddress} from '../platform/dev-preview.ts';
import type {Tab, WorkerChrome} from './chrome.ts';
import type {Daemon} from '../platform/daemon.ts';
import type {Lease} from './lease.ts';

export type DeveloperAction = {
  op: 'preview' | 'server' | 'terminal';
  tabId: number;
  accountId: number;
  sessionId: string;
  origin?: string;
};

type Destination = {chatTabId: number; sessionId: string};

// An explicit split wins. Outside a split only a unique, live server record can associate a local page
// with an open chat. Never choose the first tab at a similar address or infer a project from a title.
async function destination(chrome: WorkerChrome, daemon: Daemon, source: Tab, chatTabId: number, base: string, accountId: number) {
  const prefix = base + '/tasks/';
  function chat(tab: Tab): Destination | undefined {
    if (!tab.id || !tab.url?.startsWith(prefix) || tab.pendingUrl || tab.windowId !== source.windowId || !!tab.incognito !== !!source.incognito) return;
    const path = tab.url.slice(prefix.length).split('?')[0];
    const id = path?.endsWith('/') ? path.slice(0, -1) : path;
    if (!id || id === 'new' || id.includes('/')) return;
    try { return {chatTabId: tab.id, sessionId: decodeURIComponent(id)}; }
    catch { return; }
  }
  if (chatTabId) {
    const adjacent = await chrome.tabs.get(chatTabId).then(chat, () => undefined);
    if (adjacent) {
      if (!daemon.forTarget) return adjacent;
      const other = await daemon.forTarget({tabId: adjacent.chatTabId});
      if ((await other.binding()).chatSpace?.spaceId === (await daemon.binding()).chatSpace?.spaceId) return adjacent;
    }
  }
  const port = Number(localPreviewAddress(source.url)?.port);
  if (!port) return;
  const tabs = await chrome.tabs.query({windowId: source.windowId});
  const candidates = new Map<string, Destination>();
  for (const tab of tabs) {
    const target = chat(tab);
    if (target) candidates.set(target.sessionId, target);
  }
  const matches = await Promise.all([...candidates.values()].map(async target => {
    const status = await daemon.query('code.status', {accountId, sessionId: target.sessionId, serversOnly: true}).catch(() => null) as {devServers?: {ports: number[]}[]} | null;
    return status?.devServers?.some(server => server.ports.includes(port)) ? target : undefined;
  }));
  const owners = matches.filter(match => !!match);
  return owners.length === 1 ? owners[0] : undefined;
}

export async function openDeveloperAction(chrome: WorkerChrome, lease: Lease, daemon: Daemon, {op, tabId, chatTabId}: {op: unknown; tabId: number; chatTabId: number}) {
  if (op !== 'preview' && op !== 'server' && op !== 'terminal' && op !== 'project') return;
  const source = await chrome.tabs.get(tabId);
  if (!source.url || source.pendingUrl || !['http:', 'https:'].includes(new URL(source.url).protocol)) return;
  const binding = await daemon.binding();
  const {accountId} = binding;
  const base = chrome.runtime.getURL('aux-app.html') + '#/u/' + accountId;
  const target = await destination(chrome, daemon, source, chatTabId, base, accountId);
  const open = async (url: string) => {
    if (!chatTabId && chrome.auxBrowserPreferences.openInSplitView) {
      try {
        await lease.physical('chrome-open-split', () => chrome.auxBrowserPreferences.openInSplitView!({url, tabId}));
        return;
      } catch { /* Older native builds and popup windows cannot split an Aux page. */ }
    }
    await lease.physical('chrome-tabs-create', () => chrome.tabs.create({windowId: source.windowId, url, active: true}));
  };
  if (op === 'project') {
    const session = target && await daemon.query('sessions.get', {accountId, sessionId: target.sessionId}) as {projectId?: string} | null;
    return open(base + '/projects' + (session?.projectId ? '/' + encodeURIComponent(session.projectId) : ''));
  }

  let sessionId = target?.sessionId;
  if (!sessionId) {
    const browserBinding = browserBindingOf(binding, !!source.incognito, source, await chrome.debugger.getTargets());
    const access = await savedAccessFields(chrome.storage.local);
    const session = await lease.physical('daemon-mutate', () => daemon.mutate('sessions.create', {
      accountId, ...access, trigger: {type: 'user', source: 'new-tab'},
      ...(source.incognito ? {incognito: true} : {}), ...(browserBinding ? {browserBinding} : {}),
    })) as {id: string};
    sessionId = session.id;
  }
  const origin = localPreviewAddress(source.url)?.origin;
  const action: DeveloperAction = {op, tabId, sessionId, accountId, ...(origin ? {origin} : {})};
  if (target) {
    const accepted = await lease.physical('developer-action', () => chrome.runtime.sendMessage({type: 'developer:action', chatTabId: target.chatTabId, action})).catch(() => false);
    if (accepted === true) {
      if (target.chatTabId !== chatTabId || op === 'terminal') await lease.physical('chrome-tabs-update', () => chrome.tabs.update(target.chatTabId, {active: true}));
      return;
    }
  }
  // A one-use key gets the tool to a newly created page without encoding the inspected URL in history.
  const key = 'developer-action-' + crypto.randomUUID();
  await lease.physical('chrome-session-set', () => chrome.storage.session.set({[key]: action}));
  try {
    await open(base + '/tasks/' + encodeURIComponent(sessionId) + '?devTool=' + key);
  } catch (failure) {
    await lease.physical('chrome-session-remove', () => chrome.storage.session.remove(key));
    throw failure;
  }
}
