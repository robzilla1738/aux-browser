import {readChatSpace} from '../platform/chat-space.ts';
import type {CommandContext} from './bridge.ts';
import type {BrowserWindow, DownloadItem, Tab, WorkerChrome} from './chrome.ts';
import type {Lease} from './lease.ts';
import type {ShowParams} from './notify.ts';

type Params = Record<string, unknown>;
export type Command = (params: Params, context: CommandContext) => Promise<unknown>;

type TabFolderProjection = {
  folders: {id: string; title: string; parentId?: string}[];
  memberships: {tabId: number; folderId: string}[];
};

export type CommandsDeps = {
  chrome: Pick<WorkerChrome, 'tabs' | 'windows' | 'tabGroups' | 'history' | 'privacy' | 'downloads' | 'runtime' | 'extension' | 'auxBrowserPreferences'>;
  /** The browser's namespaces by name, for `Aux.callExtensionMV3Api`. */
  api: Record<string, unknown>;
  lease: Lease;
  /** The title the agent's tab group is given; the group is found again by it, so nothing about it is stored. */
  groupTitle: string;
  /** Whether a tab is in the other browser mode than this worker's. */
  isOtherMode(tab: Tab): boolean;
  /** The account of this worker's profile, for `listTabs`'s `accountId`. */
  accountId(): Promise<number>;
  warn(message: string, detail?: unknown): void;
  targetOf(tabId: number): Promise<string | undefined>;
  /** One read of the browser's targets: tab id to its first page target. */
  targetsNow(): Promise<Record<string, string>>;
  targetFor(tabIds: number[]): Promise<{tabId: number; targetId: string}>;
  tabOfTarget(targetId: string): Promise<number | undefined>;
  notifier: {show(params: ShowParams, windowId: number | undefined): Promise<unknown>; play(params: {sound?: string}): Promise<unknown>};
  timer(fire: () => void, ms: number): () => void;
};

export const MV3_ALLOWED = new Set(
  Object.entries({
    bookmarks: 'create get getChildren getRecent getSubTree getTree move remove removeTree search update',
    downloads: 'cancel download erase pause resume search',
    history: 'addUrl deleteRange deleteUrl getVisits search',
    runtime: 'getManifest',
    sessions: 'restore',
    tabGroups: 'get move query update',
    tabs: 'captureVisibleTab connect create discard duplicate get goBack goForward group highlight insertCSS move query reload remove removeCSS sendMessage sendRequest setZoom setZoomSettings ungroup update',
    topSites: 'get',
    windows: 'create get getAll getCurrent getLastFocused remove update',
  }).flatMap(([namespace, members]) => members.split(' ').map(member => `chrome.${namespace}.${member}`)),
);
export const DOWNLOAD_LIMIT_MS = 30_000;
const NO_GROUP = -1;

const text = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${what} is required.`);
  return value.trim();
};

export function createCommands({chrome, api, lease, groupTitle, isOtherMode, accountId, warn, targetOf, targetsNow, targetFor, tabOfTarget, notifier, timer}: CommandsDeps): Record<string, Command> {
  const write = <Result>(kind: string, work: () => Promise<Result>) => lease.physical(kind, work);
  const tabOf = async (targetId: unknown) => {
    const tabId = await tabOfTarget(text(targetId, 'targetId'));
    if (tabId === undefined) throw new Error('The tab was not found.');
    return chrome.tabs.get(tabId);
  };

  /** A tab the agent opens (12d.5): a web page or about:blank, its target read until it has one, else closed again. */
  async function openTab(url: string, active: boolean, windowId: number | undefined, signal?: AbortSignal, groupTitle?: string) {
    if (!/^https?:\/\//i.test(url) && url !== 'about:blank') throw new Error('The task can open only web pages or about:blank.');
    signal?.throwIfAborted();
    const tab = await write('chrome-tabs-create', () => chrome.tabs.create({url, active, ...(windowId === undefined ? {} : {windowId})}));
    if (tab.id === undefined) throw new Error('The browser did not create a task tab.');
    try {
      signal?.throwIfAborted();
      // Group an agent tab as soon as Chrome creates it. Waiting for its target
      // first can show the page in the regular tab list for several frames.
      const grouped = groupTitle === undefined ? undefined :
        intoGroup(tab, groupTitle).catch(failure => warn('The agent tab was not grouped', failure));
      const [{targetId}] = await Promise.all([targetFor([tab.id]), grouped]);
      signal?.throwIfAborted();
      return {tab, targetId};
    } catch (failure) {
      await write('chrome-tabs-remove', () => chrome.tabs.remove(tab.id!)).catch(() => {});
      throw failure;
    }
  }

  /** The agent's groups: every group so titled, in one window when one is named. */
  const resolveGroupTitle = (title?: unknown) => (typeof title === 'string' && title.trim() ? title.trim() : groupTitle);
  const createdGroupTitles = new Set<string>([groupTitle]);
  const agentGroups = (windowId?: number, title = groupTitle) => chrome.tabGroups.query({title, ...(windowId === undefined ? {} : {windowId})});

  /** One grouping at a time: two first tabs opened at once would each find no group and make one (TOOL-106). */
  let grouping: Promise<unknown> = Promise.resolve();
  function intoGroup(tab: Tab, title?: unknown): Promise<number> {
    const targetTitle = resolveGroupTitle(title);
    createdGroupTitles.add(targetTitle);
    const run = grouping.then(() => group(tab, targetTitle));
    grouping = run.catch(() => undefined);
    return run;
  }
  async function group(tab: Tab, targetTitle: string): Promise<number> {
    const [existing] = await agentGroups(tab.windowId, targetTitle);
    if (existing && tab.groupId === existing.id) return existing.id;
    const groupId = await write('chrome-tabs-group', () => chrome.tabs.group({tabIds: [tab.id!], ...(existing ? {groupId: existing.id} : {createProperties: {windowId: tab.windowId}})}));
    // Collapse only at creation. Later reads respect the person's expansion.
    if (!existing) await write('chrome-tab-groups-update', () => chrome.tabGroups.update(groupId, {title: targetTitle, collapsed: true}));
    return groupId;
  }

  const extensionPage = (url: string) => /^chrome-extension:\/\/([^/]+)/.exec(url)?.[1];
  /** A tab the agent may be shown: with a target and an address, not the browser's own pages, not another extension's. */
  function isListed(tab: Tab, targetId: string | undefined, extensionId: unknown): targetId is string {
    const url = tab.url || tab.pendingUrl || '';
    if (!targetId || !url || isOtherMode(tab)) return false;
    const owner = extensionPage(url);
    if (owner !== undefined) return owner === extensionId;
    return !/^(?:chrome|devtools|chrome-untrusted|edge|about):/.test(url) || url === 'about:blank';
  }

  async function describe(tab: Tab, targetId: string, focusedWindowId: number | undefined, groupWindowId: unknown, groups: Map<number, Promise<{id: number; title?: string} | undefined>>) {
    let group: {id: number; title?: string} | undefined;
    if (tab.groupId !== undefined && tab.groupId !== NO_GROUP && tab.windowId === groupWindowId) {
      let pending = groups.get(tab.groupId);
      if (!pending) groups.set(tab.groupId, (pending = chrome.tabGroups.get(tab.groupId).catch(() => undefined)));
      group = await pending;
    }
    const url = tab.url || tab.pendingUrl || '';
    return {
      id: `tab:${targetId}`,
      targetId,
      title: tab.title?.trim() || url || 'about:blank',
      url,
      faviconUrl: tab.favIconUrl ?? '',
      active: tab.active === true,
      windowId: tab.windowId,
      focusedWindow: tab.windowId === focusedWindowId,
      ...(group ? {group: {id: group.id, title: group.title?.trim() || 'Untitled group'}} : {}),
    };
  }

  async function bindingWindow({spaceId, preferredWindowId}: Params) {
    const all = await chrome.windows.getAll({populate: true});
    const candidates = all.filter(window => window.type === 'normal' && window.id !== undefined);
    // Several Spaces may share a profile. Focus is only a tie-breaker after
    // native membership has been resolved for every candidate window.
    const ownsWindow = async (window: BrowserWindow) => {
      const address = await readChatSpace(chrome, {windowId: window.id!}).catch(() => undefined);
      return address?.spaceId === spaceId;
    };
    const matches = spaceId ? await Promise.all(candidates.map(ownsWindow)) : undefined;
    const normal = matches ? candidates.filter((_, index) => matches[index]) : candidates;
    const windowCountByType: Record<string, number> = {};
    for (const window of all) windowCountByType[window.type ?? 'unknown'] = (windowCountByType[window.type ?? 'unknown'] ?? 0) + 1;
    let lastFocusedError: string | undefined;
    const lastFocused = await chrome.windows.getLastFocused({windowTypes: ['normal']}).catch((failure: unknown): BrowserWindow | undefined => void (lastFocusedError = String(failure)));
    const diagnostics = {windowCount: all.length, windowCountByType, tabCount: all.reduce((count, window) => count + (window.tabs?.length ?? 0), 0), ...(lastFocusedError ? {lastFocusedError} : {})};
    if (normal.length === 0) return {status: diagnostics.tabCount ? 'tabs-without-normal-window' : 'no-normal-window', diagnostics};
    const focused = normal.filter(window => window.focused);
    const preferred = spaceId ? normal.find(window => window.id === preferredWindowId) : undefined;
    const chosen =
      (preferred && {window: preferred, via: 'preferred'}) ||
      (normal.some(window => window.id === lastFocused?.id) && {window: normal.find(window => window.id === lastFocused?.id)!, via: 'last-focused'}) ||
      (normal.length === 1 && {window: normal[0]!, via: 'single-window'}) ||
      (focused.length === 1 && {window: focused[0]!, via: 'focused-flag'});
    if (!chosen) return {status: 'ambiguous-windows', candidateWindowIds: normal.map(window => window.id), diagnostics};
    const active = chosen.window.tabs?.find(tab => tab.active);
    const anchorTargetId = active?.id === undefined ? undefined : await targetOf(active.id);
    if (spaceId && !await ownsWindow(chosen.window)) return {status: 'no-normal-window', diagnostics};
    return {status: 'ok', windowId: chosen.window.id, ...(spaceId ? {spaceId} : {}), via: chosen.via, ...(anchorTargetId ? {anchorTargetId} : {}), diagnostics};
  }

  /** Every 200 ms, the 20 newest downloads since a second before; the newest with the name, and the referrer when one matches (12c point 21). */
  function waitForDownload({startedAfterMs, timeoutMs, expectedFilename, referrerUrl}: Params, signal: AbortSignal) {
    const since = Number(startedAfterMs) - 1_000;
    const name = typeof expectedFilename === 'string' ? expectedFilename : undefined;
    const referrer = typeof referrerUrl === 'string' ? referrerUrl : undefined;
    const lastPart = (path: string) => path.split(/[\\/]/).pop() ?? path;
    const candidate = (items: DownloadItem[]) => {
      const named = items.filter(item => Date.parse(item.startTime ?? '') >= since && (name === undefined || lastPart(item.filename) === name));
      // The referrer narrows only when a download matches it; one from elsewhere is still found.
      return (referrer === undefined ? undefined : named.find(item => item.referrer === referrer)) ?? named[0];
    };
    return new Promise((resolve, reject) => {
      let isDone = false;
      const finish = (settle: () => void) => {
        if (isDone) return;
        isDone = true;
        cancelDeadline();
        cancelPoll();
        settle();
      };
      let cancelPoll = () => {};
      const look = () =>
        void chrome.downloads.search({orderBy: ['-startTime'], limit: 20}).then(items => {
          const found = candidate(items);
          if (found?.state === 'complete') return finish(() => resolve({downloadId: found.id, absolutePath: found.filename}));
          if (found?.state === 'interrupted') return finish(() => reject(new Error(`Download interrupted: ${found.error ?? 'unknown error'}`)));
          if (!isDone) cancelPoll = timer(look, 200);
        }, () => !isDone && (cancelPoll = timer(look, 200)));
      const cancelDeadline = timer(() => finish(() => reject(new Error(`Timed out waiting for download: ${name ?? 'any file'}`))), typeof timeoutMs === 'number' ? timeoutMs : DOWNLOAD_LIMIT_MS);
      signal.addEventListener('abort', () => finish(() => reject(signal.reason)), {once: true});
      look();
    });
  }

  return {
    async 'Aux.listTabs'({accountId: asked, groupWindowId, extensionId, includeFolders, liveSelection}) {
      if (typeof asked === 'number' && asked !== (await accountId())) return {items: []};
      const last = await chrome.windows.getLastFocused(liveSelection === true ? {windowTypes: ['normal']} : undefined).catch(() => undefined);
      const focused = last?.focused ? last.id : undefined;
      const folderProjection = includeFolders === true && !chrome.extension.inIncognitoContext
        ? chrome.auxBrowserPreferences.getOrganizationSnapshot?.({remoteTabs: true}).catch(() => undefined) as Promise<TabFolderProjection | undefined> | undefined
        : undefined;
      const paneProjection = !chrome.extension.inIncognitoContext
        ? chrome.auxBrowserPreferences.getTabPaneMetadata?.().catch(() => undefined)
        : undefined;
      const [targets, queried, organization, paneRows] = await Promise.all([targetsNow(), chrome.tabs.query({}), folderProjection, paneProjection]);
      const foldersByTab = new Map<number, string>(organization?.memberships?.map(row => [row.tabId, row.folderId]));
      const panesByTab = new Map((paneRows ?? []).map(row => [row.tabId, row]));
      const groups = new Map<number, Promise<{id: number; title?: string} | undefined>>();
      const items = await Promise.all(
        queried
          .filter((tab): tab is Tab & {id: number} => tab.id !== undefined && isListed(tab, targets[tab.id], extensionId))
          .map(async tab => {
            const item = await describe(tab, targets[tab.id]!, focused, groupWindowId, groups);
            const folderId = foldersByTab.get(tab.id);
            const pane = panesByTab.get(tab.id);
            const partnerTargetId = pane?.partnerTargetId ?? (pane?.partnerTabId !== undefined ? targets[pane.partnerTabId] : undefined);
            return {
              ...item,
              ...(folderId === undefined ? {} : {folderId}),
              ...(pane ? {
                ghost: pane.ghost === true,
                ...(pane.pane ? {pane: pane.pane} : {}),
                ...(pane.splitId ? {splitId: pane.splitId} : {}),
                ...(partnerTargetId ? {partnerTargetId} : {}),
              } : {}),
            };
          }),
      );
      // Slipstream needs the actual strip selection even on an internal page. Keep
      // the page list unchanged and expose no content from those internal tabs.
      const selected = liveSelection === true && last?.id !== undefined
        ? queried.find(tab => tab.active && tab.windowId === last.id && !isOtherMode(tab)) : undefined;
      // Active tabs first, the browser's order otherwise.
      return {items: [...items.filter(item => item.active), ...items.filter(item => !item.active)],
              ...(selected?.id === undefined ? {} : {selection: {id: selected.id, windowId: selected.windowId}}),
              ...(organization?.folders === undefined ? {} : {folders: organization.folders})};
    },
    async 'Aux.ownsTarget'({targetId}) {
      // Bare, a target is owned when it is a tab of this profile; a browser task narrows it (tasks.ts).
      const tab = await tabOf(targetId).catch(() => undefined);
      return {owned: tab !== undefined && !isOtherMode(tab)};
    },
    'Aux.resolveBindingWindow': bindingWindow,
    async 'Aux.createAgentTab'({url, anchorTargetId, groupTitle: requestedTitle}, context) {
      // In a task, the task's window; bare, the anchor's.
      const anchor = context.windowId === undefined && anchorTargetId !== undefined ? await tabOf(anchorTargetId) : undefined;
      const opened = await openTab(text(url, 'url'), false, context.windowId ?? anchor?.windowId, context.signal, resolveGroupTitle(requestedTitle));
      return {targetId: opened.targetId, tabId: opened.tab.id, windowId: opened.tab.windowId};
    },
    async 'Aux.openProfileUrl'({url}, context) {
      const opened = await openTab(text(url, 'url'), true, context.windowId, context.signal);
      return {success: true, tabId: opened.tab.id, targetId: opened.targetId};
    },
    async 'Aux.controlTab'({action, url, targetId, skipIfActive, groupTitle: requestedTitle}, context) {
      if (action === 'open') {
        // Switch to the named tab, else to a tab of the window already at the address; only then open one. The named tab is never navigated.
        const address = text(url, 'url');
        const withoutFragment = (value: string | undefined) => (value ?? '').replace(/#.*$/, '');
        const named = targetId === undefined ? undefined : await tabOf(targetId).catch(() => undefined);
        const inWindow = named ? undefined : (await chrome.tabs.query(context.windowId === undefined ? {} : {windowId: context.windowId})).find(tab => (tab.url || tab.pendingUrl) === address || withoutFragment(tab.url || tab.pendingUrl) === withoutFragment(address));
        const existing = named ?? inWindow;
        if (existing?.id !== undefined) {
          await write('chrome-tabs-update', () => chrome.tabs.update(existing.id!, {active: true}));
          await write('chrome-windows-update', () => chrome.windows.update(existing.windowId, {focused: true}));
          return {success: true, action, created: false, tabId: existing.id, targetId: await targetOf(existing.id)};
        }
        const tab = await write('chrome-tabs-create', () => chrome.tabs.create({url: address, active: true, ...(context.windowId === undefined ? {} : {windowId: context.windowId})}));
        if (tab.id !== undefined) {
          await intoGroup(tab, requestedTitle).catch(failure => warn('The agent tab was not grouped', failure));
        }
        return {success: true, action, created: true, tabId: tab.id, targetId: await targetOf(tab.id!)};
      }
      if (action !== 'close') throw new Error('Unknown tab action.');
      // Only by target: a target that no longer resolves is not an error.
      const tab = typeof targetId === 'string' ? await tabOf(targetId).catch(() => undefined) : undefined;
      if (tab?.id === undefined) return {action, closed: false, ...(typeof targetId === 'string' ? {gone: true, targetId} : {})};
      if (skipIfActive && tab.active) return {action, closed: false, tabId: tab.id, targetId};
      await write('chrome-tabs-remove', () => chrome.tabs.remove(tab.id!));
      return {action, closed: true, tabId: tab.id, targetId};
    },
    async 'Aux.ensureTabInAiTabsGroup'({targetId, groupTitle: requestedTitle}) {
      const tab = await tabOf(targetId);
      return {success: true, groupId: await intoGroup(tab, requestedTitle), tabId: tab.id};
    },
    async 'Aux.clearAiTabsGroup'({keepTargetIds, groupTitle: requestedTitle}, {windowId}) {
      const keep = new Set(Array.isArray(keepTargetIds) ? keepTargetIds : []);
      const titles = new Set(typeof requestedTitle === 'string' && requestedTitle.trim() ? [requestedTitle.trim()] : createdGroupTitles);
      // The groups are found from the tabs: chrome.tabGroups.query answers "No current window" whenever the profile has no
      // window, even asked for none (Chromium's TabGroupsQueryFunction), and the daemon clears at the bridge's first connect,
      // which at start-up comes before the first window. chrome.tabs.query lists tabs with or without one.
      const [listed, targets] = await Promise.all([chrome.tabs.query(windowId === undefined ? {} : {windowId}), targetsNow()]);
      const grouped = listed.filter(tab => tab.groupId !== undefined && tab.groupId !== NO_GROUP);
      const groups = await Promise.all([...new Set(grouped.map(tab => tab.groupId!))].map(id => chrome.tabGroups.get(id).catch(() => undefined)));
      const agents = new Set(groups.filter(group => group && titles.has(group.title ?? '')).map(group => group!.id));
      const closing: number[] = [];
      for (const tab of grouped) {
        if (tab.id === undefined || !agents.has(tab.groupId!)) continue;
        const target = targets[tab.id] ?? (await targetOf(tab.id));
        if (!keep.has(target)) closing.push(tab.id);
      }
      if (closing.length) await write('chrome-tabs-remove', () => chrome.tabs.remove(closing));
      return {success: true, closedCount: closing.length};
    },
    async 'Aux.searchHistory'({query, ...rest}) {
      // `query` is the search text; the other fields go to chrome.history.search as they are.
      const found = await chrome.history.search({...rest, text: typeof query === 'string' ? query.trim() : ''} as {text: string});
      return {items: found.map(visit => ({id: visit.id ?? '', url: visit.url ?? '', title: visit.title ?? '', faviconUrl: '', visitCount: visit.visitCount ?? 0, typedCount: visit.typedCount ?? 0, lastVisitTime: visit.lastVisitTime ?? 0}))};
    },
    async 'Aux.getThirdPartyCookies'() {
      const setting = await chrome.privacy.websites.thirdPartyCookiesAllowed.get({}).catch(() => undefined);
      return setting ? {value: setting.value ? 'allow' : 'block', levelOfControl: setting.levelOfControl, isAvailable: true} : {value: null, levelOfControl: null, isAvailable: false};
    },
    async 'Aux.setThirdPartyCookies'({value}) {
      if (value !== 'allow' && value !== 'block') throw new Error('value must be allow or block.');
      await write('chrome-privacy-set', () => chrome.privacy.websites.thirdPartyCookiesAllowed.set({value: value === 'allow'}));
      return {success: true};
    },
    'Aux.waitForDownload': (params, {signal}) => waitForDownload(params, signal),
    async 'Aux.callExtensionMV3Api'({method, args}) {
      if (typeof method !== 'string' || !MV3_ALLOWED.has(method.trim())) throw new Error(`Chrome extension method is outside the allowed API: ${String(method)}`);
      const [, namespace, member] = method.trim().split('.') as [string, string, string];
      const call = (api[namespace] as Record<string, (...given: unknown[]) => unknown> | undefined)?.[member];
      if (typeof call !== 'function') throw new Error(`Chrome MV3 API method is unavailable: ${method}`);
      const given = Array.isArray(args) ? args : [];
      // A write through this door is still a write: counted by the lease like any other.
      return write('chrome-mv3-api', async () => call.apply(api[namespace], given));
    },
    'Aux.showNotification': (params, {windowId}) => notifier.show({...(params as ShowParams), title: text(params.title, 'title'), message: text(params.message, 'message')}, windowId),
    'Aux.playNotificationSound': params => notifier.play(params as {sound?: string}),
  };
}
