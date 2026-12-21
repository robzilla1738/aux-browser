
import type {FilterApi} from './first-filters.ts';

export type Listenable<Listener> = {addListener(listener: Listener): void; removeListener(listener: Listener): void};

export type Tab = {
  id?: number;
  windowId: number;
  index?: number;
  active?: boolean;
  url?: string;
  pendingUrl?: string;
  title?: string;
  status?: string;
  incognito?: boolean;
  openerTabId?: number;
  width?: number;
  height?: number;
  groupId?: number;
  favIconUrl?: string;
  documentId?: string;
  pinned?: boolean;
};

export type Sender = {id?: string; tab?: Tab; frameId?: number; documentId?: string; url?: string; origin?: string};

export type Port = {
  name: string;
  sender?: Sender;
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: Listenable<(message: unknown, port: Port) => void>;
  onDisconnect: Listenable<(port: Port) => void>;
};

export type Debuggee = {tabId?: number; targetId?: string};
export type DebuggerSession = Debuggee & {sessionId?: string};
export type DebuggerTarget = {id: string; type: string; tabId?: number; url: string; attached: boolean};

export type Alarm = {name: string; scheduledTime?: number; periodInMinutes?: number};
export type MenuItem = {id: string; title?: string; contexts?: string[]; documentUrlPatterns?: string[]; visible?: boolean};
export type MenuClick = {menuItemId: string | number; selectionText?: string; linkUrl?: string; pageUrl?: string};
export type TabChange = {status?: string; url?: string; pinned?: boolean};
export type ZoomChange = {tabId: number; oldZoomFactor: number; newZoomFactor: number};
export type DownloadItem = {id: number; filename: string; state?: string; startTime?: string; error?: string; mime?: string; url?: string; finalUrl?: string; referrer?: string; incognito?: boolean; byExtensionId?: string};
export type FilenameSuggestion = {filename: string; conflictAction?: 'uniquify' | 'overwrite' | 'prompt'};
export type BrowserWindow = {id?: number; focused?: boolean; state?: string; type?: string; incognito?: boolean; tabs?: Tab[]};
export type Notice = {type: string; title: string; message: string; iconUrl: string; contextMessage?: string; requireInteraction?: boolean; silent?: boolean; buttons?: {title: string}[]; imageUrl?: string; progress?: number; items?: {title: string; message: string}[]};
export type RegisteredScript = {id: string; matches: string[]; js: string[]; runAt?: string; allFrames?: boolean; world?: 'ISOLATED' | 'MAIN'; persistAcrossSessions?: boolean};
export type StorageChanges = Record<string, {oldValue?: unknown; newValue?: unknown}>;

export type StorageArea = {
  get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
  getKeys(): Promise<string[]>;
};

export type MessageListener = (message: unknown, sender: Sender, sendResponse: (response: unknown) => void) => boolean | undefined;

export type WorkerChrome = {
  runtime: {
    id: string;
    lastError?: {message?: string};
    getURL(path: string): string;
    sendMessage(message: object): Promise<unknown>;
    onMessage: Listenable<MessageListener>;
    onMessageExternal: Listenable<MessageListener>;
    onConnect: Listenable<(port: Port) => void>;
    onInstalled: Listenable<(details?: {reason?: string}) => void>;
    onStartup: Listenable<() => void>;
    onUserScriptMessage?: Listenable<MessageListener>;
  };
  extension: {inIncognitoContext: boolean};
  i18n: {getMessage(name: string): string; getUILanguage(): string};
  /** This profile's own cookie store: read only for an https address the daemon fetches (fetch-cookies.ts). */
  cookies: {getAll(details: {url: string}): Promise<{name: string; value: string; sameSite?: string}[]>};
  action: {onClicked: Listenable<(tab: Tab) => void>};
  sidePanel: {open(options: {windowId?: number; tabId?: number}): Promise<void>; setOptions(options: {tabId?: number; path?: string; enabled?: boolean}): Promise<void>};
  alarms: {
    get(name: string): Promise<Alarm | undefined>;
    create(name: string, info: {delayInMinutes?: number; periodInMinutes?: number}): Promise<void>;
    onAlarm: Listenable<(alarm: Alarm) => void>;
  };
  contextMenus: {
    create(item: MenuItem, done?: () => void): unknown;
    update(id: string, change: Omit<MenuItem, 'id'>): Promise<void>;
    removeAll(): Promise<void>;
    onClicked: Listenable<(click: MenuClick, tab?: Tab) => void>;
  };
  storage: {
    session: StorageArea;
    local: StorageArea & {onChanged: Listenable<(changes: Record<string, unknown>) => void>};
    onChanged: Listenable<(changes: StorageChanges, area: string) => void>;
  };
  webNavigation: {onCreatedNavigationTarget: Listenable<(details: {tabId: number; sourceTabId: number}) => void>};
  tabs: {
    get(tabId: number): Promise<Tab>;
    query(filter: {active?: boolean; windowId?: number; lastFocusedWindow?: boolean; url?: string | string[]; groupId?: number}): Promise<Tab[]>;
    group(options: {tabIds: number[]; groupId?: number; createProperties?: {windowId?: number}}): Promise<number>;
    create(tab: {url: string; windowId?: number; active?: boolean}): Promise<Tab>;
    update(tabId: number, change: {active?: boolean; url?: string}): Promise<Tab>;
    remove(tabId: number | number[]): Promise<void>;
    sendMessage(tabId: number, message: object, options?: {frameId?: number; documentId?: string}): Promise<unknown>;
    getZoom?(tabId: number): Promise<number>;
    onActivated: Listenable<(active: {tabId: number; windowId: number}) => void>;
    onCreated: Listenable<(tab: Tab) => void>;
    onRemoved: Listenable<(tabId: number, info: {windowId: number; isWindowClosing: boolean}) => void>;
    onReplaced: Listenable<(addedTabId: number, removedTabId: number) => void>;
    onUpdated: Listenable<(tabId: number, change: TabChange, tab: Tab) => void>;
    onZoomChange: Listenable<(change: ZoomChange) => void>;
  };
  windows: {
    WINDOW_ID_NONE: number;
    create?(options: {url: string; type: 'popup'; width: number; height: number; left?: number; top?: number; focused: boolean}): Promise<BrowserWindow>;
    get?(id: number): Promise<{width?: number; height?: number; top?: number; left?: number}>;
    getLastFocused(filter?: {windowTypes?: string[]}): Promise<BrowserWindow>;
    getAll(filter?: {populate?: boolean; windowTypes?: string[]}): Promise<BrowserWindow[]>;
    update(windowId: number, change: {focused: true}): Promise<unknown>;
    onFocusChanged: Listenable<(windowId: number) => void>;
    onRemoved?: Listenable<(windowId: number) => void>;
  };
  scripting: {
    executeScript(injection: {target: {tabId: number; frameIds?: number[]; documentIds?: string[]; allFrames?: boolean}; files?: string[]; func?: (...args: never[]) => unknown; args?: unknown[]; world?: 'ISOLATED' | 'MAIN'; injectImmediately?: boolean}): Promise<unknown>;
    getRegisteredContentScripts(filter?: {ids?: string[]}): Promise<RegisteredScript[]>;
    registerContentScripts(scripts: RegisteredScript[]): Promise<void>;
    updateContentScripts(scripts: RegisteredScript[]): Promise<void>;
    unregisterContentScripts(filter: {ids: string[]}): Promise<void>;
  };
  tabGroups: {query(filter: {title?: string; windowId?: number}): Promise<{id: number; windowId: number; title?: string}[]>; update(groupId: number, change: {title?: string; color?: string; collapsed?: boolean}): Promise<unknown>; get(groupId: number): Promise<{id: number; windowId: number; title?: string}>};
  privacy: {websites: {thirdPartyCookiesAllowed: {get(details: object): Promise<{value: boolean; levelOfControl: string}>; set(details: {value: boolean}): Promise<void>}}};
  offscreen: {createDocument(options: {url: string; reasons: string[]; justification: string}): Promise<void>; closeDocument(): Promise<void>; hasDocument?(): Promise<boolean>};
  debugger: {
    attach(target: Debuggee, version: string): Promise<void>;
    detach(target: Debuggee): Promise<void>;
    sendCommand(target: DebuggerSession, method: string, params?: object): Promise<unknown>;
    getTargets(): Promise<DebuggerTarget[]>;
    onEvent: Listenable<(source: DebuggerSession, method: string, params?: unknown) => void>;
    onDetach: Listenable<(source: Debuggee, reason: string) => void>;
  };
  downloads: {
    search(query: {orderBy?: string[]; limit?: number}): Promise<DownloadItem[]>;
    onChanged: Listenable<(delta: {id: number; state?: {current?: string}}) => void>;
    onDeterminingFilename: Listenable<(item: DownloadItem, suggest: (suggestion?: FilenameSuggestion) => void) => boolean | undefined>;
  };
  history: {
    search(query: {text: string; maxResults?: number; startTime?: number; endTime?: number}): Promise<{id?: string; url?: string; title?: string; visitCount?: number; typedCount?: number; lastVisitTime?: number}[]>;
    deleteUrl(details: {url: string}): Promise<void>;
    onVisited: Listenable<(visit: {url?: string}) => void>;
    onVisitRemoved: Listenable<(removed: {allHistory: boolean; urls?: string[]}) => void>;
  };
  /** The `management` permission: the login hint looks for an enabled password manager extension. */
  management: {getAll(): Promise<{name: string; enabled: boolean}[]>};
  notifications: {
    create(id: string, notice: Notice): Promise<string>;
    clear(id: string): Promise<boolean>;
    onClicked: Listenable<(id: string) => void>;
    onClosed: Listenable<(id: string, byUser: boolean) => void>;
  };
  auxAccount: {
    getProfileContext(): Promise<Record<string, unknown> | null | undefined>;
    signDaemonAuthChallenge(challenge: string): Promise<{signedChallenge: string}>;
    verifyDaemonProof(input: {nonce: string; challenge: string; proof: string}): Promise<{verified: boolean}>;
    setProfileAccount?: unknown;
    onProfileContextChanged?: Listenable<() => void>;
  };
  auxNotification?: {requestPermission(tabId: number): Promise<boolean>; revokePermission(origin: string): Promise<boolean>};
  auxBrowserImport?: {startImport(options: Record<string, unknown>): Promise<unknown>};
  /** The ad blocker, absent where the browser has none. */
  auxAdblock?: FilterApi & {getPausedSites?(): Promise<string[]>};
  userScripts?: {
    getScripts(filter?: {ids?: string[]}): Promise<{id: string; js?: {code?: string}[]}[]>;
    register(scripts: object[]): Promise<void>;
    update(scripts: object[]): Promise<void>;
    unregister(filter: {ids: string[]}): Promise<void>;
    configureWorld(properties: {messaging: boolean}): Promise<void>;
  };
  tabCapture: {getMediaStreamId(options: {targetTabId: number}): Promise<string>};
  auxBrowserPreferences: {
    /** "1.0.0 (791)": the browser's version, its build in brackets. */
    getBrowserVersion?(): Promise<string>;
    commitCommand?(request: Record<string, unknown>): Promise<unknown>;
    onElementPickerRequested?: Listenable<(request: Record<string, unknown>) => void>;
    getSinceVisitTab?(tabId: number): Promise<{tracked: boolean}>;
    getSinceVisitSites?(): Promise<string[]>;
    setSinceVisitState?(tabId: number, state: {changes: number; active: boolean; current: number; url: string}): Promise<void>;
    onSinceVisitRequested?: Listenable<(request: {tabId?: number; kind: string; accent?: string; host?: string; begin?: number; end?: number; urls?: string[]}) => void>;
    /** On-device Neural Web Filter Site Panel state & action bridge. */
    onNeuralFilterRequested?: Listenable<(request: Record<string, unknown>) => void>;
    setNeuralFilterState?(state: Record<string, unknown>): Promise<void>;
    getNeuralFilterState?(tabId?: number): Promise<Record<string, unknown> | undefined>;
    /** Smart Paste (`⌘⇧V` / Edit & Context menu) native trigger with optional NSPasteboard snapshot. */
    onSmartPasteRequested?: Listenable<(request: Record<string, unknown>) => void>;
    /** Silent Audio Brain native tab-audio / mic / calendar capture & status bridge. */
    startAudioBrain?(options: {tabId?: number; openPanel?: boolean; includeMic?: boolean; language?: string; sttMode?: 'apple' | 'pcm-bridge'}): Promise<{success?: boolean; error?: string; tabId?: number}>;
    stopAudioBrain?(options?: {tabId?: number}): Promise<{success?: boolean; error?: string}>;
    pauseAudioBrain?(options?: {tabId?: number}): Promise<{success?: boolean; error?: string}>;
    resumeAudioBrain?(options?: {tabId?: number}): Promise<{success?: boolean; error?: string}>;
    setAudioBrainMic?(options: {tabId?: number; enabled: boolean}): Promise<{success?: boolean; enabled?: boolean; error?: string}>;
    getAudioBrainStatus?(options?: {tabId?: number}): Promise<{success?: boolean; sessions?: unknown[]; speechAuthorized?: string; micAuthorized?: string; onDeviceSupported?: boolean}>;
    getAudioBrainMeetingHint?(options?: {tabId?: number}): Promise<{success?: boolean; hint?: import('./audio-brain.ts').NativeMeetingHint | null}>;
    dismissAudioBrainNudge?(options?: {tabId?: number}): Promise<{success?: boolean}>;
    syncAudioBrainUiState?(state: {tabId: number; status: string; elapsedMs?: number; micEnabled?: boolean; segmentCount?: number; title?: string}): Promise<{success?: boolean}>;
    onAudioBrainEvent?: Listenable<(event: Record<string, unknown>) => void>;
    /** Split with Ghost per-tab pane & isolation metadata. */
    getTabPaneMetadata?(options?: {tabId?: number}): Promise<Array<{tabId: number; windowId: number; targetId?: string; splitId?: string; pane?: 'left' | 'right'; ghost: boolean; partnerTabId?: number; partnerTargetId?: string}>>;
    openInSplitView?(request: {url: string; tabId?: number; ghost?: boolean}): Promise<unknown>;
    validateTabReferences?(request: Record<string, unknown>): Promise<{success?: boolean; error?: string; references?: unknown[]}>;
    captureTabReferences?(request: Record<string, unknown>): Promise<{success?: boolean; error?: string; references?: {targetId: string; url: string; documentCapability: string}[]; ownerGeneration?: string; targetId?: string; url?: string}>;
    routeBrowserLink?(request: Record<string, unknown>): Promise<unknown>;
    setFirstRestoreStatus?(request: Record<string, unknown>): Promise<unknown>;
    getOrganizationSyncState?(request: Record<string, unknown>): Promise<unknown>;
    applyRemoteOrganization?(request: Record<string, unknown>): Promise<unknown>;
    getOrganizationSnapshot?(request?: Record<string, unknown>): Promise<unknown>;
    getSystemNotificationStatus?(): Promise<string>;
    requestSystemNotifications?(): Promise<string>;
    /** Plays one short sound file (base64) through the system's sound server, replacing the one still playing. */
    playAlertSound?(sound: {mimeType: string; data: string}): Promise<unknown>;
    /** Native capture over a tab's page (its right-click Capture); with `press`, the ⇧⌘ press the page holds, to follow. */
    startPageCapture?(request: {tabId: number; documentId?: string; press?: true;
      element?: {left: number; top: number; right: number; bottom: number}}): Promise<string | void>;
    rebindTabReference?(reference: object): Promise<{success?: boolean; error?: string; targetId?: string; url?: string; documentCapability?: string}>;
    onOrganizationSyncChanged?: Listenable<(change: Record<string, unknown>) => void>;
    onUiMigrationWorkerControl?: Listenable<(request: unknown) => void>;
    replyUiMigrationWorkerControl?(reply: {requestId: string; operation: string; resultJson: string}): Promise<unknown>;
  };
};
