// Stand-ins for the browser, the daemon and time, for node --test.
//
// A `Browser` is what outlives a service worker: storage, alarms, menus, tabs, debugger attachments. Each
// call of `browser.wake()` is one worker lifetime: a fresh `chrome` with no listeners over that same
// browser. Killing a worker is dropping its `chrome`; nothing it held in variables is seen again.
import type {Daemon} from '../../platform/daemon.ts';
import {ALL_ON, EXPERIMENT_CALLS, EXPERIMENTS, type Experiments} from '../../platform/experiments.ts';
import type {Route, Socket} from '../bridge.ts';
import type {FilterApi} from '../first-filters.ts';
import type {Alarm, Notice, DebuggerTarget, DownloadItem, FilenameSuggestion, Listenable, MenuClick, MenuItem, MessageListener, Port, RegisteredScript, Sender, StorageArea, StorageChanges, Tab, WorkerChrome} from '../chrome.ts';

// ---- Events

export type FakeEvent<Listener extends (...args: never[]) => unknown> = Listenable<Listener> & {fire(...args: Parameters<Listener>): ReturnType<Listener>[]; count(): number};

export function fakeEvent<Listener extends (...args: never[]) => unknown>(): FakeEvent<Listener> {
  const listeners = new Set<Listener>();
  return {
    addListener: listener => void listeners.add(listener),
    removeListener: listener => void listeners.delete(listener),
    fire: (...args) => [...listeners].map(listener => listener(...args) as ReturnType<Listener>),
    count: () => listeners.size,
  };
}

/** Lets every promise chain already started run to its next wait. */
export const settle = async (turns = 6) => {
  for (let turn = 0; turn < turns; turn++) await new Promise(resolve => setImmediate(resolve));
};

// ---- Time

export function fakeClock(start = 1_000_000) {
  let time = start;
  let timers: {at: number; fire(): void}[] = [];
  return {
    now: () => time,
    timer(fire: () => void, ms: number) {
      const entry = {at: time + ms, fire};
      timers.push(entry);
      return () => void (timers = timers.filter(other => other !== entry));
    },
    /** Moves time on, firing what falls due in order and letting each firing's consequences run. */
    async advance(ms: number) {
      const end = time + ms;
      for (;;) {
        await settle(2);
        const due = timers.filter(entry => entry.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers = timers.filter(entry => entry !== due);
        time = Math.max(time, due.at);
        due.fire();
      }
      time = end;
      await settle(2);
    },
    pending: () => timers.length,
  };
}

export function counter(prefix = '00000000-0000-4000-8000-') {
  let next = 0;
  return () => `${prefix}${String(++next).padStart(12, '0')}`;
}

// ---- Storage

function fakeStorage(data: Record<string, unknown>, changed: (changes: StorageChanges) => void, wrote: () => void): StorageArea {
  const area = {
    async get(keys?: string | string[] | null) {
      if (keys === undefined || keys === null) return structuredClone(data);
      return Object.fromEntries([keys].flat().filter(key => key in data).map(key => [key, structuredClone(data[key])]));
    },
    getKeys: async () => Object.keys(data),
    async set(items: Record<string, unknown>) {
      wrote();
      const changes: StorageChanges = {};
      for (const [key, value] of Object.entries(items)) {
        changes[key] = {oldValue: data[key], newValue: value};
        data[key] = structuredClone(value);
      }
      changed(changes);
    },
    async remove(keys: string | string[]) {
      const changes: StorageChanges = {};
      for (const key of [keys].flat()) {
        if (key in data) changes[key] = {oldValue: data[key]};
        delete data[key];
      }
      if (Object.keys(changes).length) changed(changes);
    },
  };
  return area;
}

// ---- Ports

export function fakePort(name: string, sender?: Sender) {
  const onMessage = fakeEvent<(message: unknown, port: Port) => void>();
  const onDisconnect = fakeEvent<(port: Port) => void>();
  const posted: unknown[] = [];
  const port: Port & {posted: unknown[]; receive(message: unknown): void; close(): void} = {
    name,
    ...(sender ? {sender} : {}),
    posted,
    postMessage: message => void posted.push(message),
    disconnect: () => {},
    onMessage,
    onDisconnect,
    receive: message => void onMessage.fire(message, port),
    close: () => void onDisconnect.fire(port),
  };
  return port;
}

// ---- The browser

export const EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';

export function fakeBrowser() {
  const session: Record<string, unknown> = {};
  const local: Record<string, unknown> = {};
  const alarms = new Map<string, Alarm>();
  const alarmCreations: string[] = [];
  const menus = new Map<string, MenuItem>();
  const menuCreations: string[] = [];
  const tabs = new Map<number, Tab>();
  const attached = new Set<number>();
  const tabMessages: {tabId: number; message: Record<string, unknown>}[] = [];
  const debuggerCommands: {tabId: number | undefined; sessionId: string | undefined; method: string; params: unknown}[] = [];
  const injected: {tabId: number; files: string[] | undefined; world?: string; args?: unknown[]; allFrames?: boolean}[] = [];
  const sidePanels: unknown[] = [];
  const leaseReplies: {requestId: string; operation: string; resultJson: string}[] = [];
  const historyUrls: string[] = [];
  const writes = {session: 0, local: 0};
  const groupsMade = new Map<number, {id: number; windowId: number; title?: string; collapsed?: boolean}>();
  let lastGroup = 0;
  const cookies = {allowed: true};
  /** The profile's cookie store, as chrome.cookies reads it. */
  const cookieJar: {name: string; value: string; domain: string; sameSite?: string}[] = [];
  const offscreen: string[] = [];
  const registeredScripts: RegisteredScript[] = [];
  const downloads: DownloadItem[] = [];
  const notices: ({id: string} & Notice)[] = [];
  /** Installed extensions, as chrome.management.getAll lists them. */
  const extensions: {name: string; enabled: boolean}[] = [];
  const native: {call: string; request: unknown}[] = [];
  const userScripts: object[] = [];
  let focusedWindow = 1;
  let wakes = 0;

  const browser = {
    session,
    local,
    alarms,
    alarmCreations,
    menus,
    menuCreations,
    tabs,
    attached,
    tabMessages,
    debuggerCommands,
    injected,
    sidePanels,
    leaseReplies,
    historyUrls,
    groups: groupsMade,
    cookies,
    cookieJar,
    offscreen,
    registeredScripts,
    downloads,
    notices,
    extensions,
    userScripts,
    /** Every call of a native pass-through, in order. */
    native,
    importReply: {complete: true} as unknown,
    /** The ad blocker, where a test gives the browser one. */
    adblock: undefined as FilterApi | undefined,
    /** Whether the worker is a private window's own. */
    isIncognito: false,
    /** What macOS says of notification permission. */
    systemStatus: 'notDetermined',
    /** Tabs the browser keeps a "since last visit" reading of (their site switched on), and the sites switched on. */
    sinceVisitTracked: new Set<number>(),
    sinceVisitSites: [] as string[],
    /** Split View / Ghost tab metadata returned by `getTabPaneMetadata`; replace in a test. */
    paneMetadata: [] as Array<{tabId: number; windowId: number; targetId?: string; splitId?: string; pane?: 'left' | 'right'; ghost: boolean; partnerTabId?: number; partnerTargetId?: string}>,
    /** Settings › Experiments' switches, as the browser holds them. */
    experiments: {...ALL_ON} as Experiments,
    /** The _locales table, by message name. */
    messages: {} as Record<string, string>,
    /** The profile's Spaces, as routeBrowserLink's list answers them. */
    spaceList: {ok: true, profile: {id: 'profile-1', name: 'Me', spacesReady: true, spaces: [{id: 'space-1', name: 'Work'}]}} as unknown,
    /** What getOrganizationSnapshot answers; replace in a test. */
    snapshot: (_request?: Record<string, unknown>): unknown => ({success: false, error: 'no window of this profile is in front'}),
    /** What the browser answers to a reference capture from a page; replace in a test. */
    captureReferences: (_request: Record<string, unknown>): {success: boolean; error?: string; references?: {targetId: string; url: string; documentCapability: string}[]; ownerGeneration?: string; targetId?: string; url?: string} => ({success: false, error: 'No click.'}),
    /** What the browser says of a chosen tab's reference; replace in a test. */
    validateReferences: (_references: object[]): {success: boolean; error?: string} => ({success: true}),
    /** rebindTabReference: `{active, windowId?}` captures the front tab of that window (else the focused one); `{named,
     * targetId}` the profile's own web tab by its target, as the browser does; any other request rebinds the same tab to its
     * new address. Replace in a test. */
    rebindReference(request: Record<string, unknown>): {success: boolean; error?: string; targetId?: string; url?: string; documentCapability?: string} {
      if (request.named === true) {
        const tab = [...tabs.values()].find(one => browser.targetOf(one.id!) === request.targetId);
        return tab && !tab.incognito && /^https?:\/\//.test(tab.url ?? '') ? {success: true, targetId: String(request.targetId), url: tab.url!, documentCapability: `cap-named-${tab.id}`}
          : {success: false, error: 'The tab isn\'t a web page of this profile that can be attached.'};
      }
      if (request.active !== true) return {success: true, targetId: String(request.targetId), url: String(request.url), documentCapability: `${String(request.documentCapability)}+`};
      const windowId = typeof request.windowId === 'number' ? request.windowId : focusedWindow;
      const front = [...tabs.values()].find(tab => tab.active && tab.windowId === windowId);
      return front ? {success: true, targetId: browser.targetOf(front.id!), url: front.url ?? '', documentCapability: `cap-active-${front.id}`} : {success: false, error: 'No active tab to attach.'};
    },
    /** How many times each storage area was written, over every worker lifetime. */
    writes,
    profile: {profileId: 'profile-1', chromiumProfileId: 'Default', boundAccountId: 7, isRegularProfile: true, isOffTheRecord: false, accountAuthPaused: false, cookieRestorePending: false, browserContextId: 'bc-1', cookieBindingEpoch: 'e1', cookieRestoreEpoch: 'r1', hasAccountSession: true} as Record<string, unknown>,
    /** What a tab's content script answers to a message; replace in a test. */
    answerTab: (_tabId: number, _message: Record<string, unknown>): unknown => ({ok: true}),
    /** What an extension page (the offscreen notification page) answers to the worker; replace in a test. */
    answerPage: (_message: Record<string, unknown>): unknown => undefined,
    /** What a function run in a page's own world returns; replace in a test. */
    mainWorld: (_args: unknown[]): unknown => undefined,
    /** What the debugger answers to a command; replace in a test. */
    answerDebugger: (_method: string, _params: unknown): unknown => ({}),
    /** As Chromium answers before a new tab's page commits: no `url` yet, the address as `pendingUrl`. */
    createsLoading: false,
    targetLag: 0,
    /** Tabs whose target the next reads still miss, with how many. */
    lagging: new Map<number, number>(),
    /** How many times the worker read the debugger targets. */
    targetReads: 0,
    addTab(tab: Partial<Tab> & {id: number}) {
      tabs.set(tab.id, {windowId: 1, active: false, url: `https://example.com/${tab.id}`, ...tab});
    },
    targetOf: (tabId: number) => `target-${tabId}`,
    setFocusedWindow: (windowId: number) => void (focusedWindow = windowId),
    wakes: () => wakes,
    /** One worker lifetime: a `chrome` with no listeners yet. */
    wake() {
      wakes++;
      const storageChanged = fakeEvent<(changes: StorageChanges, area: string) => void>();
      const events = {
        onMessage: fakeEvent<MessageListener>(),
        onMessageExternal: fakeEvent<MessageListener>(),
        onConnect: fakeEvent<(port: Port) => void>(),
        onInstalled: fakeEvent<(details?: {reason?: string}) => void>(),
        onStartup: fakeEvent<() => void>(),
        onUserScriptMessage: fakeEvent<MessageListener>(),
        onActionClicked: fakeEvent<(tab: Tab) => void>(),
        onAlarm: fakeEvent<(alarm: Alarm) => void>(),
        onMenuClicked: fakeEvent<(click: MenuClick, tab?: Tab) => void>(),
        onActivated: fakeEvent<(active: {tabId: number; windowId: number}) => void>(),
        onCreated: fakeEvent<(tab: Tab) => void>(),
        onCreatedNavigationTarget: fakeEvent<(details: {tabId: number; sourceTabId: number}) => void>(),
        onRemoved: fakeEvent<(tabId: number, info: {windowId: number; isWindowClosing: boolean}) => void>(),
        onReplaced: fakeEvent<(added: number, removed: number) => void>(),
        onUpdated: fakeEvent<(tabId: number, change: {status?: string; url?: string}, tab: Tab) => void>(),
        onZoomChange: fakeEvent<(change: {tabId: number; oldZoomFactor: number; newZoomFactor: number}) => void>(),
        onFocusChanged: fakeEvent<(windowId: number) => void>(),
        onDebuggerEvent: fakeEvent<(source: {tabId?: number; sessionId?: string}, method: string, params?: unknown) => void>(),
        onDebuggerDetach: fakeEvent<(source: {tabId?: number}, reason: string) => void>(),
        onDeterminingFilename: fakeEvent<(item: DownloadItem, suggest: (suggestion?: FilenameSuggestion) => void) => boolean | undefined>(),
        onVisited: fakeEvent<(visit: {url?: string}) => void>(),
        onVisitRemoved: fakeEvent<(removed: {allHistory: boolean; urls?: string[]}) => void>(),
        onSinceVisitRequested: fakeEvent<(request: {tabId?: number; kind: string; accent?: string; host?: string; begin?: number; end?: number; urls?: string[]}) => void>(),
        onNeuralFilterRequested: fakeEvent<(request: Record<string, unknown>) => void>(),
        onSmartPasteRequested: fakeEvent<(request: Record<string, unknown>) => void>(),
        onDownloadChanged: fakeEvent<(delta: {id: number; state?: {current?: string}}) => void>(),
        onNotificationClicked: fakeEvent<(id: string) => void>(),
        onNotificationClosed: fakeEvent<(id: string, byUser: boolean) => void>(),
        onProfileContextChanged: fakeEvent<() => void>(),
        onOrganizationSyncChanged: fakeEvent<(change: Record<string, unknown>) => void>(),
        onUiMigrationWorkerControl: fakeEvent<(request: unknown) => void>(),
        onElementPickerRequested: fakeEvent<(request: Record<string, unknown>) => void>(),
        storageChanged,
      };
      const chrome: WorkerChrome = {
        runtime: {
          id: EXTENSION_ID,
          getURL: path => `chrome-extension://${EXTENSION_ID}/${path}`,
          sendMessage: async message => browser.answerPage(message as Record<string, unknown>),
          onMessage: events.onMessage,
          onMessageExternal: events.onMessageExternal,
          onConnect: events.onConnect,
          onInstalled: events.onInstalled,
          onStartup: events.onStartup,
          onUserScriptMessage: events.onUserScriptMessage,
        },
        extension: {inIncognitoContext: browser.isIncognito},
        i18n: {getMessage: name => browser.messages[name] ?? '', getUILanguage: () => 'fr-FR'},
        action: {onClicked: events.onActionClicked},
        webNavigation: {onCreatedNavigationTarget: events.onCreatedNavigationTarget},
        sidePanel: {open: async options => void sidePanels.push(options), setOptions: async () => {}},
        alarms: {
          get: async name => alarms.get(name),
          async create(name, info) {
            alarmCreations.push(name);
            alarms.set(name, {name, ...(info.periodInMinutes === undefined ? {} : {periodInMinutes: info.periodInMinutes})});
          },
          onAlarm: events.onAlarm,
        },
        contextMenus: {
          create(item, done) {
            // As the browser does: a second item with an id is an error, reported and not thrown.
            if (!menus.has(item.id)) {
              menus.set(item.id, item);
              menuCreations.push(item.id);
            }
            done?.();
          },
          async update(id, change) {
            const item = menus.get(id);
            if (!item) throw new Error(`Cannot find menu item with id ${id}`);
            menus.set(id, {...item, ...change});
          },
          removeAll: async () => menus.clear(),
          onClicked: events.onMenuClicked,
        },
        storage: {
          session: fakeStorage(session, changes => void storageChanged.fire(changes, 'session'), () => writes.session++),
          local: {...fakeStorage(local, changes => void storageChanged.fire(changes, 'local'), () => writes.local++), onChanged: fakeEvent<(changes: Record<string, unknown>) => void>()},
          onChanged: storageChanged,
        },
        tabs: {
          async get(tabId) {
            const tab = tabs.get(tabId);
            if (!tab) throw new Error(`No tab with id: ${tabId}`);
            return tab;
          },
          async query(filter) {
            return [...tabs.values()].filter(
              tab =>
                (filter.active === undefined || tab.active === filter.active) &&
                (filter.windowId === undefined || tab.windowId === filter.windowId) &&
                (!filter.lastFocusedWindow || tab.windowId === focusedWindow) &&
                (filter.groupId === undefined || tab.groupId === filter.groupId) &&
                (filter.url === undefined || [filter.url].flat().some(url => (tab.url ?? '').startsWith(url.replace(/\*$/, '')))),
            );
          },
          async create(tab) {
            const id = Math.max(0, ...tabs.keys()) + 1;
            const made = {id, windowId: tab.windowId ?? focusedWindow, active: true, ...(browser.createsLoading ? {url: '', pendingUrl: tab.url, status: 'loading'} : {url: tab.url})};
            tabs.set(id, made);
            if (browser.targetLag) browser.lagging.set(id, browser.targetLag);
            return made;
          },
          async update(tabId, change) {
            const tab = {...(await chrome.tabs.get(tabId)), ...change};
            tabs.set(tabId, tab);
            return tab;
          },
          remove: async tabId => void [tabId].flat().forEach(id => tabs.delete(id)),
          async group({tabIds, groupId}) {
            const id = groupId ?? ++lastGroup;
            if (groupId === undefined) groupsMade.set(id, {id, windowId: tabs.get(tabIds[0]!)!.windowId});
            for (const tabId of tabIds) tabs.set(tabId, {...tabs.get(tabId)!, groupId: id});
            return id;
          },
          async sendMessage(tabId, message) {
            if (!tabs.has(tabId)) throw new Error('Could not establish connection. Receiving end does not exist.');
            tabMessages.push({tabId, message: message as Record<string, unknown>});
            return browser.answerTab(tabId, message as Record<string, unknown>);
          },
          onActivated: events.onActivated,
          onCreated: events.onCreated,
          onRemoved: events.onRemoved,
          onReplaced: events.onReplaced,
          onUpdated: events.onUpdated,
          onZoomChange: events.onZoomChange,
        },
        windows: {
          WINDOW_ID_NONE: -1,
          getLastFocused: async () => ({id: focusedWindow, focused: true, type: 'normal'}),
          getAll: async () => [...new Set([...tabs.values()].map(tab => tab.windowId))].map(id => ({id, type: 'normal', focused: id === focusedWindow, tabs: [...tabs.values()].filter(tab => tab.windowId === id)})),
          update: async () => {},
          onFocusChanged: events.onFocusChanged,
        },
        tabGroups: {
          query: async ({title, windowId}) => [...groupsMade.values()].filter(group => (title === undefined || group.title === title) && (windowId === undefined || group.windowId === windowId)),
          async get(groupId) {
            const group = groupsMade.get(groupId);
            if (!group) throw new Error(`No group with id: ${groupId}`);
            return group;
          },
          update: async (groupId, change) => void groupsMade.set(groupId, {...groupsMade.get(groupId)!, ...change}),
        },
        cookies: {getAll: async ({url}) => cookieJar.filter(cookie => new URL(url).hostname.endsWith(cookie.domain))},
        privacy: {websites: {thirdPartyCookiesAllowed: {get: async () => ({value: cookies.allowed, levelOfControl: 'controllable_by_this_extension'}), set: async ({value}) => void (cookies.allowed = value)}}},
        offscreen: {createDocument: async options => void offscreen.push(options.url), closeDocument: async () => void offscreen.splice(0)},
        scripting: {
          async executeScript({target, files, world, args}) {
            injected.push({tabId: target.tabId, files, ...(world ? {world, args} : {}), ...(target.allFrames ? {allFrames: true} : {})});
            return world === 'MAIN' ? [{result: browser.mainWorld(args ?? [])}] : undefined;
          },
          getRegisteredContentScripts: async filter => registeredScripts.filter(script => !filter?.ids || filter.ids.includes(script.id)).map(script => ({...script})),
          registerContentScripts: async scripts => void registeredScripts.push(...scripts.map(script => ({...script}))),
          async updateContentScripts(scripts) {
            for (const script of scripts) Object.assign(registeredScripts.find(registered => registered.id === script.id)!, script);
          },
          unregisterContentScripts: async ({ids}) => void registeredScripts.splice(0, registeredScripts.length, ...registeredScripts.filter(script => !ids.includes(script.id))),
        },
        debugger: {
          async attach({tabId}) {
            if (tabId === undefined || attached.has(tabId)) throw new Error('Another debugger is already attached to the tab.');
            attached.add(tabId);
          },
          async detach({tabId}) {
            if (tabId === undefined || !attached.delete(tabId)) throw new Error('Debugger is not attached to the tab.');
          },
          async sendCommand(source, method, params) {
            if (source.tabId === undefined || !attached.has(source.tabId)) throw new Error('Debugger is not attached to the tab.');
            debuggerCommands.push({tabId: source.tabId, sessionId: source.sessionId, method, params});
            return browser.answerDebugger(method, params);
          },
          getTargets: async (): Promise<DebuggerTarget[]> =>
            (browser.targetReads++, [...tabs.values()])
              .filter(tab => {
                const left = browser.lagging.get(tab.id!) ?? 0;
                if (left > 0) browser.lagging.set(tab.id!, left - 1);
                return left === 0;
              })
              .map(tab => ({id: browser.targetOf(tab.id!), type: 'page', tabId: tab.id!, url: tab.url ?? '', attached: attached.has(tab.id!)})),
          onEvent: events.onDebuggerEvent,
          onDetach: events.onDebuggerDetach,
        },
        downloads: {search: async () => downloads, onChanged: events.onDownloadChanged, onDeterminingFilename: events.onDeterminingFilename},
        history: {
          search: async () => historyUrls.map(url => ({url})),
          deleteUrl: async ({url}) => void historyUrls.splice(historyUrls.indexOf(url), 1),
          onVisited: events.onVisited,
          onVisitRemoved: events.onVisitRemoved,
        },
        management: {getAll: async () => extensions.map(extension => ({...extension}))},
        notifications: {create: async (id, notice) => (notices.push({id, ...notice}), id), clear: async () => true, onClicked: events.onNotificationClicked, onClosed: events.onNotificationClosed},
        auxAccount: {
          getProfileContext: async () => browser.profile,
          signDaemonAuthChallenge: async challenge => ({signedChallenge: `signed:${challenge}`}),
          verifyDaemonProof: async ({nonce, challenge, proof}) => ({verified: proof === `proof:${nonce}:${challenge}`}),
          setProfileAccount: true,
          onProfileContextChanged: events.onProfileContextChanged,
        },
        auxNotification: {
          requestPermission: async tabId => (native.push({call: 'requestPermission', request: {tabId}}), true),
          revokePermission: async origin => (native.push({call: 'revokePermission', request: {origin}}), true),
        },
        auxBrowserImport: {startImport: async options => (native.push({call: 'startImport', request: options}), browser.importReply)},
        ...(browser.adblock ? {auxAdblock: browser.adblock} : {}),
        userScripts: {
          getScripts: async filter => userScripts.map(script => ({...(script as {id: string; js?: {code?: string}[]})})).filter(script => !filter?.ids || filter.ids.includes(script.id)),
          async update(scripts) {
            for (const script of scripts as {id: string}[]) Object.assign(userScripts.find(registered => (registered as {id: string}).id === script.id)!, script);
          },
          register: async scripts => void userScripts.push(...scripts),
          unregister: async ({ids}) => void userScripts.splice(0, userScripts.length, ...userScripts.filter(script => !ids.includes((script as {id: string}).id))),
          configureWorld: async properties => void native.push({call: 'configureWorld', request: properties}),
        },
        tabCapture: {getMediaStreamId: async ({targetTabId}) => `stream-${targetTabId}`},
        auxBrowserPreferences: {
          getBrowserVersion: async () => '1.0.0 (791)',
          onElementPickerRequested: events.onElementPickerRequested,
          onSinceVisitRequested: events.onSinceVisitRequested,
          onNeuralFilterRequested: events.onNeuralFilterRequested,
          onSmartPasteRequested: events.onSmartPasteRequested,
          setNeuralFilterState: async state => void native.push({call: 'setNeuralFilterState', request: state}),
          getNeuralFilterState: async tabId => {
            native.push({call: 'getNeuralFilterState', request: {tabId}});
            return undefined;
          },
          getTabPaneMetadata: async options => {
            native.push({call: 'getTabPaneMetadata', request: options ?? {}});
            return options?.tabId !== undefined
              ? browser.paneMetadata.filter(row => row.tabId === options.tabId)
              : [...browser.paneMetadata];
          },
          getSinceVisitTab: async tabId => (native.push({call: 'getSinceVisitTab', request: {tabId}}), {tracked: browser.sinceVisitTracked.has(tabId)}),
          getSinceVisitSites: async () => (native.push({call: 'getSinceVisitSites', request: {}}), [...browser.sinceVisitSites]),
          setSinceVisitState: async (tabId, state) => void native.push({call: 'setSinceVisitState', request: {tabId, ...state}}),
          ...Object.fromEntries(EXPERIMENTS.map(experiment => [EXPERIMENT_CALLS[experiment].get, async () => browser.experiments[experiment]])),
          validateTabReferences: async request => browser.validateReferences((request.references as object[]) ?? []),
          captureTabReferences: async request => browser.captureReferences(request),
          rebindTabReference: async request => browser.rebindReference(request as Record<string, unknown>),
          routeBrowserLink: async request => (native.push({call: 'routeBrowserLink', request}), request.operation === 'list' ? browser.spaceList : {ok: true}),
          getOrganizationSnapshot: async request => (native.push({call: 'getOrganizationSnapshot', request: request ?? null}), browser.snapshot(request)),
          setFirstRestoreStatus: async request => void native.push({call: 'setFirstRestoreStatus', request}),
          getOrganizationSyncState: async request => (native.push({call: 'getOrganizationSyncState', request}), {exportRevision: 3}),
          applyRemoteOrganization: async request => (native.push({call: 'applyRemoteOrganization', request}), {applied: true}),
          getSystemNotificationStatus: async () => browser.systemStatus,
          requestSystemNotifications: async () => (native.push({call: 'requestSystemNotifications', request: {}}), 'granted'),
          playAlertSound: async sound => {
            native.push({call: 'playAlertSound', request: sound});
            if (sound.mimeType === 'audio/ogg') throw new Error("The system can't play this kind of sound");
          },
          startPageCapture: async request => void native.push({call: 'startPageCapture', request}),
          onOrganizationSyncChanged: events.onOrganizationSyncChanged,
          onUiMigrationWorkerControl: events.onUiMigrationWorkerControl,
          replyUiMigrationWorkerControl: async reply => void leaseReplies.push(reply),
        },
      };
      /** Sends the worker a message as a content script or page would; resolves with its answer, or `undefined` when it is left unanswered. */
      const send = (message: unknown, sender: Sender = {id: EXTENSION_ID}) =>
        new Promise<unknown>(resolve => {
          const kept = events.onMessage.fire(message, sender, resolve);
          if (!kept.includes(true)) resolve(undefined);
        });
      const listenerCount = () => Object.values(events).reduce((sum, event) => sum + event.count(), 0);
      return {chrome, events, send, listenerCount};
    },
  };
  return browser;
}

// ---- The daemon

type ServerSocket = Socket & {sent: Record<string, unknown>[]; route?: Route; connectionId?: string; receive(frame: object): void; serverClose(code: number, reason: string): void};

/** The daemon's end of the bridge, as vendor/aux-daemon/bridge/server.mjs behaves, and the client the worker calls. */
export function fakeDaemon() {
  const sockets: ServerSocket[] = [];
  const queries: {path: string; input: unknown}[] = [];
  const mutations: {path: string; input: unknown}[] = [];
  const current = new Map<string, ServerSocket>();
  const keyOf = (route: Route) => `${route.accountId}:${route.profileId}:${route.browserMode}`;
  const state = {
    isUp: true,
    /** Refuse this many socket opens before letting one through. */
    failOpens: 0,
    /** Whether a registration is answered. */
    answersRegister: true,
    accountId: 7,
    profileId: 'profile-1',
    answerQuery: (_path: string, _input: unknown): unknown => undefined,
    answerMutation: (_path: string, _input: unknown): unknown => ({}),
  };

  function openSocket(): Socket {
    const socket: ServerSocket = {
      readyState: 0,
      sent: [],
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send(data) {
        const frame = JSON.parse(data) as Record<string, unknown>;
        socket.sent.push(frame);
        if (frame.method === 'register') {
          socket.route = frame.route as Route;
          socket.connectionId = frame.connectionId as string;
          if (!state.answersRegister) return;
          const key = keyOf(socket.route);
          const previous = current.get(key);
          current.set(key, socket);
          if (previous && previous !== socket) previous.serverClose(1012, 'replaced by newer connection');
          socket.receive({method: 'registered', connectionId: socket.connectionId});
        } else if (frame.method === 'aux.bridgeStatus') {
          socket.receive({method: 'aux.bridgeStatus', id: frame.id, connected: socket.route !== undefined && current.get(keyOf(socket.route)) === socket});
        }
      },
      close(code = 1000, reason = '') {
        if (socket.readyState === 3) return;
        socket.readyState = 3;
        if (socket.route && current.get(keyOf(socket.route)) === socket) current.delete(keyOf(socket.route));
        queueMicrotask(() => socket.onclose?.({code, reason}));
      },
      receive: frame => queueMicrotask(() => socket.onmessage?.({data: JSON.stringify(frame)})),
      serverClose(code, reason) {
        socket.readyState = 3;
        if (socket.route && current.get(keyOf(socket.route)) === socket) current.delete(keyOf(socket.route));
        queueMicrotask(() => socket.onclose?.({code, reason}));
      },
    };
    sockets.push(socket);
    // As a real socket does: its first event comes in a later task, after the caller has set its handlers.
    setImmediate(() => {
      if (!state.isUp || state.failOpens-- > 0) {
        socket.readyState = 3;
        socket.onerror?.();
        return;
      }
      socket.readyState = 1;
      socket.onopen?.();
    });
    return socket;
  }

  const down = () => Promise.reject(new TypeError('fetch failed'));
  const daemon: Daemon = {
    binding: async () => ({accountId: state.accountId, browserProfile: {profileId: state.profileId}}),
    async query(path, input) {
      if (!state.isUp) return down();
      queries.push({path, input});
      return state.answerQuery(path, input);
    },
    async mutate(path, input) {
      if (!state.isUp) return down();
      mutations.push({path, input});
      return state.answerMutation(path, input);
    },
    async get(path, parameters) {
      if (!state.isUp) return down();
      if (path === '/extension-bridge') return {connected: current.has(`${state.accountId}:${parameters.profileId}:${parameters.browserMode}`), connectionCount: current.size};
      return {};
    },
    post: async () => (state.isUp ? new Response('Hello, world') : down()),
    // The worker uploads nothing; a stand-in so the client's shape is complete.
    upload: async () => Promise.reject(new Error('The worker does not upload.')),
    socketAddress: async path => (state.isUp ? {url: `ws://127.0.0.1:21520${path}?accountId=${state.accountId}`, protocol: 'aux.daemon.auth.token-1'} : down()),
  };

  return {
    daemon,
    state,
    sockets,
    queries,
    mutations,
    openSocket,
    /** The socket the daemon routes this profile's commands to. */
    connection: () => current.get(`${state.accountId}:${state.profileId}:default`),
    /** As if another worker registered for the same route. */
    displace: () => current.get(`${state.accountId}:${state.profileId}:default`)?.serverClose(1012, 'replaced by newer connection'),
    holdRoute(route: Route) {
      const other = {route, close() {}, serverClose() {}} as unknown as ServerSocket;
      current.set(keyOf(route), other);
      return () => void current.delete(keyOf(route));
    },
  };
}
