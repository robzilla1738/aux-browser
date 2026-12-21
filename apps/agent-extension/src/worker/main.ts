import type {Daemon} from '../platform/daemon.ts';
import {createBridge, type Bridge, type BridgeState, type Commands, type Socket} from './bridge.ts';
import {DEV_PREVIEW_PORT} from '../platform/dev-preview.ts';
import {LASSO_SETTINGS_PREFIX} from '../platform/lasso-cache.ts';
import {selectPreviewComponent} from './dev-preview-picker.ts';
import {connectDevPreview} from './dev-preview.ts';
import type {Port, Sender, WorkerChrome} from './chrome.ts';
import {createWorkerDaemon} from './daemon.ts';
import {createCommands, type Command} from './commands.ts';
import {fetchCookies} from './fetch-cookies.ts';
import {createNative, ERRORS as ERRORS_NATIVE} from './native.ts';
import {browserSettingCommand} from './browser-settings.ts';
import {createTidy, type Plan, type Snapshot} from './tidy.ts';
import {waitBoundDownload} from './bound-downloads.ts';
import {createDownloadNamer, ENABLED_KEY} from './downloads.ts';
import {giveFirstLists} from './first-filters.ts';
import {ALARMS, createHistoryCleanup, ensureAlarms, syncProfileMetadata} from './housekeeping.ts';
import {languageOf} from './languages.ts';
import {createLasso, TRANSFORM_PORT, type KnownSettings} from './lasso.ts';
import {deskNote, type NoteRequest} from '../desk/storage.ts';
import {liveTab} from './live-tab.ts';
import {createLease, type Lease} from './lease.ts';
import {createLoginHint} from './login-hint.ts';
import {GITHUB_TASK_FRESH_MS, GITHUB_TASK_STORAGE, githubProjectLink, githubTaskUrl, type GitHubDraftHandoff} from '../chat/code/github-task.ts';
import {CAPTURE_ENABLED_KEY, createMenus} from './menus.ts';
import {inboxEntry, MAIN_PAGES, openClickPath, permissionChange} from './notifications.ts';
import {addPath, collectionToAdd, focusRefresher} from './collections.ts';
import {auxAddress} from '../platform/pages.ts';
import {createNotifier, createOffscreenPage, OFFSCREEN, pageStorageThrough, playAlertSound, type Clicks} from './notify.ts';
// Aux's own picker module (aux-picker.test.mjs holds its rules).
import {openDeveloperAction} from './developer-actions.ts';
import {restoreSites} from '../studio/registration.ts';
import {saveZap} from './zap.ts';
import {developerDrafts, devToolsRecord, pickedEvidence, viewportFraction} from './developer.ts';
import {auxCreatePicker} from './aux-picker.mjs';
import {createPicks, PICKER_KEY, type Pick, type Picks} from './picks.ts';
import {createPreview, PREVIEW_PORT} from './preview.ts';
import {panelTabKey} from '../platform/panel-state.ts';
import {createTasks, ERRORS as TASK_ERRORS, TASK_TABS_KEY, type ProfileFacts, type Tasks, type TaskTabs} from './tasks.ts';
import {createRemix, type RemixArgs} from './remix.ts';
import {readChatSpace} from '../platform/chat-space.ts';
import {createHandOffs, firstMessageKey} from './hand-offs.ts';
import {createTrace, TRACE_KEY, traceSwitchOf} from './trace.ts';
import {readReact} from '../content/region-code.ts';
import {createRelay, EMPTY_RELAY, PROTOCOL_VERSION, type RelayState} from './relay.ts';
import {createReproController, REPRO_PENDING_KEY, REPRO_PORT} from './repro.ts';
import {createTeachCoordinator} from './teach.ts';
import type {CompiledStep} from '../platform/playbooks.ts';
import {createRouter, messageOf} from './router.ts';
import {createSelectionContext, type Selections} from './selection.ts';
import {createState, type Slot} from './state.ts';
import {translator} from './strings.ts';
import {terminalTabs} from './terminal-tabs.ts';
import {createTabs, showsZoom, type Targets} from './tabs.ts';
import {createTranslation, type Languages, type Translations} from './translation.ts';
import {createSinceVisit, readingTab, sinceVisitRequest} from './since-visit.ts';
import {createNeuralFilterWorker} from './neural-filter.ts';
import {createSmartPasteWorker, type SmartPasteNativeRequest} from './smart-paste.ts';
import {createAudioBrainWorker} from './audio-brain.ts';
import {EXPERIMENTS_CHANGED, readExperiments} from '../platform/experiments.ts';
import {createSnapshots, indexedDbBackend} from './since-visit-store.ts';
import type {PageBlock} from './since-visit-diff.ts';
import {buildOf, WHATS_NEW_KEY} from '../newtab/page-rules.ts';

export type WorkerEnv = {
  chrome: WorkerChrome;
  daemon: Daemon;
  openSocket(url: string, protocol: string): Socket;
  /** navigator.userAgent, carried in a task's context. */
  userAgent: string;
  now(): number;
  timer(fire: () => void, ms: number): () => void;
  uuid(): string;
  isServiceWorker: boolean;
  warn(message: string, detail?: unknown): void;
  /** What a person debugging the worker reads in its console. */
  info?(message: string, detail?: unknown): void;
  config: {
    /** The text the daemon puts before a Lasso error sent in place of an answer; not in the specs yet. */
    lassoErrorMarker: string | undefined;
    /** The extension's own icon, for a notification the worker shows itself. */
    notificationIcon: string;
    /** The title of the agent's tab group. */
    agentGroupTitle: string;
  };
};

export type Worker = {bridge: Bridge; lease: Lease; /** Settles when the start-up work after the listeners has finished. */ started: Promise<void>; stop(): void};

/** The content features the worker will inject on request, each one file under aux-content/. */
export const CONTENT_FEATURES = ['zoom', 'selection', 'translate', 'since-visit', 'neural-filter', 'smart-paste', 'audio-brain', 'repro-recorder', 'teach'];
const AUDIO_BRAIN_PORT = 'audio-brain:subscribe';
export {LOGIN_HINT_KEY} from './login-hint.ts';
export const SYSTEM_ASKED_KEY = 'aux.systemNotificationsAsked.v1';
export const TIDY_PROMPT_KEY = 'aux.tabsTidy.customPrompt.v2';
const KEEP_ALIVE_PORT = 'translate-page-keep-alive';
const SELECTION_PORT = 'page-selection-context:subscribe';

export function startWorker(env: WorkerEnv): Worker {
  const {chrome, now, timer, uuid, warn} = env;
  const info = env.info ?? (() => {});
  const extensionOrigin = chrome.runtime.getURL('');
  // The lease may not report closed while a page is watching a tab.
  let isWatched = () => false;
  const lease = createLease({uuid, isServiceWorker: env.isServiceWorker, inspect: () => !isWatched()});
  const state = createState(chrome.storage.session, lease);
  const preferences = chrome.auxBrowserPreferences;
  const daemon = createWorkerDaemon(env.daemon, {isIncognito: chrome.extension.inIncognitoContext});
  const mutate = (path: string, input: object) => lease.physical('daemon-mutation', () => daemon.mutate(path, input));
  const forTab = async (tabId: number) => {
    const client = await daemon.forTarget?.({tabId}) ?? daemon;
    return {...client, mutate: (path: string, input: object) => lease.physical('daemon-mutation', () => client.mutate(path, input))};
  };
  const terminals = terminalTabs(state, extensionOrigin, {query: daemon.query, mutate});
  const ids = async () => {
    const {accountId, profileId} = await daemon.route();
    return {accountId, profileId};
  };
  const sendToTab = (tabId: number, message: object) => lease.physical('chrome-tabs-message', () => chrome.tabs.sendMessage(tabId, message));
  const activeTab = async () => {
    const [tab] = await chrome.tabs.query({active: true, lastFocusedWindow: true});
    return tab?.id === undefined ? undefined : {id: tab.id, url: tab.url ?? ''};
  };
  const quietly = (what: string, work: Promise<unknown> | undefined) => void work?.catch(failure => warn(what, messageOf(failure)));
  // Opt-in: `chrome.storage.session.set({"aux.worker.trace.v1": true})` in the worker's console (trace.ts).
  const trace = createTrace(line => env.info?.(`trace ${line}`));

  // ---- The pieces

  const isGhostTab = async (tabId: number): Promise<boolean> => {
    const rows = await preferences.getTabPaneMetadata?.({tabId}).catch(() => undefined);
    return rows?.some(row => row.tabId === tabId && row.ghost === true) === true;
  };
  const spaceIdForTab = async (tabId?: number): Promise<string | undefined> => {
    if (preferences.commitCommand) return (await readChatSpace(chrome, tabId === undefined ? {} : {tabId}))?.spaceId;
    const snapshot = await preferences.getOrganizationSnapshot?.().catch(() => undefined) as {success?: boolean; spaceId?: unknown} | undefined;
    return snapshot?.success && typeof snapshot.spaceId === 'string' && snapshot.spaceId ? snapshot.spaceId : undefined;
  };

  const tabs = createTabs({
    forTab,
    readTargets: () => chrome.debugger.getTargets(),
    targets: state.slot<Targets>('targets', {}),
    accountId: daemon.accountId,
    query: daemon.query,
    mutate,
    activeTab,
    isGhostTab,
    now,
    timer,
    warn,
  });

  const debug = {
    attach: (tabId: number) => lease.physical('browser-debugger-command', () => chrome.debugger.attach({tabId}, PROTOCOL_VERSION)),
    detach: (tabId: number) => lease.physical('browser-debugger-command', () => chrome.debugger.detach({tabId})),
    send: (tabId: number, method: string, params?: object) => lease.physical('browser-debugger-command', () => chrome.debugger.sendCommand({tabId}, method, params)),
  };
  /** A slot under a key of its own in session storage: a format other parts of Aux read. */
  const keyed = <Value>(key: string, initial: Value): Slot<Value> => {
    let queue: Promise<unknown> = Promise.resolve();
    const read = async () => ((await chrome.storage.session.get(key))[key] as Value | undefined) ?? initial;
    return {
      read,
      update(change) {
        const done = queue.then(async () => {
          const before = await read();
          const after = change(before);
          if (after !== before) await lease.physical('chrome-session-set', () => chrome.storage.session.set({[key]: after}));
          return after;
        });
        queue = done.catch(() => {});
        return done;
      },
    };
  };
  // The worker's own attachments (the picker's) are written down while they last: a
  // debugger attachment outlives the worker, and one nobody remembers would hold its tab for good.
  const ownAttachments = state.slot<number[]>('own-attachments', []);
  const ownDebug = {
    ...debug,
    async attach(tabId: number) {
      await ownAttachments.update(held => {
        if (held.includes(tabId)) throw new Error('in-use');
        return [...held, tabId];
      });
      await debug.attach(tabId).catch(async failure => {
        await ownAttachments.update(held => held.filter(id => id !== tabId));
        throw failure;
      });
    },
    async detach(tabId: number) {
      try {
        await debug.detach(tabId);
      } finally {
        await ownAttachments.update(held => (held.includes(tabId) ? held.filter(id => id !== tabId) : held));
      }
    },
  };
  const developer = developerDrafts(chrome, lease, daemon.accountId, uuid, now);
  const destination = new Map<number, number>();
  let picks: ReturnType<typeof createPicks>;
  const picker = auxCreatePicker({
    ...ownDebug,
    send: (tabId: number, method: string, params?: object) => debug.send(tabId, method, params),
    async target(tabId: number) {
      const tab = await chrome.tabs.get(tabId);
      return {targetId: await tabs.targetOf(tabId), url: tab.url || tab.pendingUrl || '', incognito: tab.incognito, windowId: tab.windowId};
    },
    refuse: (_: number, tab: {incognito?: boolean}) => (tab.incognito ? 'The picker doesn’t run in private windows.' : null),
    async save(pick: Pick) {
      const tabId = Number(pick.tabId);
      const chatTabId = destination.get(tabId);
      if (chatTabId !== undefined) {
        destination.delete(tabId);
        const {data, image} = pickedEvidence(pick);
        quietly('Could not open developer draft', developer.deliver(tabId, chatTabId, String(pick.targetId), data, image));
      }
      await picks.save(pick);
    },
    report: (tabId: number, state: {phase: string}) => {
      if (state.phase === 'off') destination.delete(tabId);
      return chrome.runtime.sendMessage({type: 'aux-picker-state', tabId, ...state}).catch(() => {});
    },
    newId: () => `pick_${uuid().replaceAll('-', '').slice(0, 16)}`,
    now,
  }) as {start(tabId: number, options: {owner: unknown; developer?: boolean}): Promise<void>; stop(tabId: number): void; picking(tabId: number): boolean; event(tabId: number, method: string, params: unknown): void; detached(tabId: number): void; closed(tabId: number): void};
  /** A target's tab: checks the warm targetId->tabId cache first (validated via tabs.get) before falling back to live getTargets() retries. */
  const tabOfTarget = async (targetId: string): Promise<number | undefined> => {
    const cached = await tabs.knownTabFor(targetId).catch(() => undefined);
    if (cached !== undefined) {
      const live = await chrome.tabs.get(cached).catch(() => undefined);
      if (live?.id === cached) return cached;
      tabs.debuggerDetached(cached);
    }
    return tabs.tabFor(targetId).catch(() => undefined);
  };

  let bridge: Bridge;
  let bridgeState: (BridgeState & {at: number}) | undefined;
  const relay = createRelay({
    trace,
    state: state.slot<RelayState>('relay', EMPTY_RELAY),
    lease,
    uuid,
    now,
    tabOfTarget,
    async hasTab(tabId) {
      try {
        await chrome.tabs.get(tabId);
        return true;
      } catch {
        return (await chrome.tabs.query({})).some(tab => tab.id === tabId);
      }
    },
    attach: tabId => chrome.debugger.attach({tabId}, PROTOCOL_VERSION),
    detach: tabId => chrome.debugger.detach({tabId}),
    closeTaskAdmission: taskId => tasks.fence(taskId),
    send: (source, method, params) => chrome.debugger.sendCommand(source, method, params),
    isPicking: picker.picking,
    validate: chrome.auxBrowserPreferences.validateTabReferences && (async reference => {
      const reply = await chrome.auxBrowserPreferences.validateTabReferences!({references: [reference]});
      return reply.success ? undefined : reply.error || 'The selected tab document changed; select it again.';
    }),
    async tabUrl(tabId) {
      return (await chrome.tabs.get(tabId)).url;
    },
    async rebind(reference) {
      const reply = await chrome.auxBrowserPreferences.rebindTabReference?.(reference);
      return reply?.success && reply.targetId && reply.url && reply.documentCapability ? {targetId: reply.targetId, url: reply.url, documentCapability: reply.documentCapability} : undefined;
    },
    emit: message => bridge.emit(message),
  });

  const offscreen = createOffscreenPage({
    send: message => chrome.runtime.sendMessage(message),
    createDocument: () => lease.physical('chrome-offscreen-create', () => chrome.offscreen.createDocument(OFFSCREEN)),
    closeDocument: () => lease.physical('chrome-offscreen-close', () => chrome.offscreen.closeDocument()),
    timer,
  });
  const notifier = createNotifier({
    page: offscreen,
    createNotification: (id, notice) => lease.physical('chrome-notification', () => chrome.notifications.create(id, notice)),
    iconUrl: chrome.runtime.getURL(env.config.notificationIcon),
    clicks: state.slot<Clicks>('notification-clicks', {}),
    uuid,
    warn,
    async askSystemOnce() {
      // Today's record is the time it asked; any value at all means it has asked (an earlier Aux build wrote `true`).
      if ((await chrome.storage.local.get(SYSTEM_ASKED_KEY))[SYSTEM_ASKED_KEY] !== undefined || !preferences.requestSystemNotifications) return undefined;
      if ((await chrome.windows.getLastFocused().catch(() => undefined))?.focused) return undefined;
      // Only a question macOS has not had answered is asked.
      if ((await preferences.getSystemNotificationStatus?.().catch(() => undefined)) !== 'notDetermined') return undefined;
      await lease.physical('chrome-local-set', () => chrome.storage.local.set({[SYSTEM_ASKED_KEY]: now()}));
      // Not awaited: the prompt is answered when the person gets to it (notify.ts).
      return {answered: lease.physical('native-system-notifications', () => preferences.requestSystemNotifications!())};
    },
  });
  let contextEpoch = 0;
  let profileGen = 0;
  let inFlightProfile: Promise<Record<string, unknown>> | undefined;
  const profileContext = (): Promise<Record<string, unknown>> => {
    if (inFlightProfile) return inFlightProfile;
    const gen = profileGen;
    const work = chrome.auxAccount.getProfileContext().then(
      raw => (raw ?? {}) as Record<string, unknown>,
    ).finally(() => {
      if (inFlightProfile === work) inFlightProfile = undefined;
    });
    if (gen === profileGen) inFlightProfile = work;
    return work;
  };
  const windowCache = new Map<number, {type?: string; incognito?: boolean}>();
  let windowGen = 0;
  let inFlightWindows: {gen: number; promise: Promise<void>} | undefined;
  const cachedWindow = async (windowId: number): Promise<{type?: string; incognito?: boolean} | undefined> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const hit = windowCache.get(windowId);
      if (hit) return hit;
      let pending = inFlightWindows;
      if (!pending) {
        const gen = windowGen;
        const promise = chrome.windows.getAll({}).then(list => {
          if (gen !== windowGen) return;
          windowCache.clear();
          for (const win of list) {
            if (win.id !== undefined) {
              windowCache.set(win.id, {
                ...(win.type !== undefined ? {type: win.type} : {}),
                ...(win.incognito !== undefined ? {incognito: win.incognito} : {}),
              });
            }
          }
        }).finally(() => {
          if (inFlightWindows?.promise === promise) inFlightWindows = undefined;
        });
        pending = {gen, promise};
        if (gen === windowGen) inFlightWindows = pending;
      }
      await pending.promise;
      const resolved = windowCache.get(windowId);
      if (resolved || pending.gen === windowGen) return resolved;
    }
    return windowCache.get(windowId);
  };
  const direct: Record<string, Command> = {
    ...createCommands({
      chrome,
      api: chrome as unknown as Record<string, unknown>,
      lease,
      groupTitle: env.config.agentGroupTitle,
      isOtherMode: tab => (tab.incognito === true) !== chrome.extension.inIncognitoContext,
      accountId: daemon.accountId,
      warn,
      targetOf: tabs.targetOf,
      targetsNow: tabs.refresh,
      targetFor: tabs.targetFor,
      tabOfTarget,
      notifier,
      timer,
    }),
    ...createNative({
      profileContext,
      // Bound, since the browser's functions expect their namespace as `this`.
      preferences: Object.fromEntries((['validateTabReferences', 'routeBrowserLink', 'setFirstRestoreStatus', 'getOrganizationSyncState', 'applyRemoteOrganization', 'getOrganizationSnapshot'] as const).filter(name => preferences[name]).map(name => [name, (request?: Record<string, unknown>) => (request === undefined ? (preferences[name] as (given?: object) => Promise<unknown>)() : preferences[name]!(request))])),
      notification: chrome.auxNotification,
      startImport: chrome.auxBrowserImport && (options => chrome.auxBrowserImport!.startImport(options)),
      tabOfTarget,
      lease,
    }),
    'Aux.audioBrainSeek': async params => {
      const tabId = Number(params.tabId);
      const seconds = Number(params.seconds);
      if (!Number.isInteger(tabId) || !Number.isFinite(seconds)) return {ok: false, error: 'tabId and seconds are required.'};
      if (!audioBrain) return {ok: false, error: 'Audio Brain is unavailable in Incognito.'};
      return audioBrain.seekTab(tabId, seconds, params.play !== false);
    },
    'Aux.browserSetting': browserSettingCommand({
      apis: {preferences: chrome.auxBrowserPreferences as unknown as Record<string, unknown>, miniPopup: (chrome as unknown as {auxMiniPopup?: Record<string, unknown>}).auxMiniPopup,
        adblock: chrome.auxAdblock as unknown as Record<string, unknown> | undefined},
      storage: {get: key => chrome.storage.local.get(key), set: items => chrome.storage.local.set(items)},
      pageStorage: pageStorageThrough(offscreen),
      lease,
      // The agent switching an experiment takes effect as a switch in Settings does.
      called: async method => (method.startsWith('setExperiment') ? experimentsChanged() : undefined),
    }),
    'Aux.agentCursor': async () => ({ok: true, shown: false}),
  };
  picks = createPicks({
    store: keyed<Picks>(PICKER_KEY, {picks: []}),
    picker: {
      async start(tabId, options) {
        if ((await relay.holds(tabId)) || (await tasks.holds(tabId))) throw new Error('An agent is working in this tab, so the picker stays off it.');
        await picker.start(tabId, options);
      },
      stop: picker.stop,
    },
    tab: tabId => chrome.tabs.get(tabId).catch(() => undefined),
    tabsIn: windowId => chrome.tabs.query({windowId}),
  });
  const tasks = createTasks({
    async facts(): Promise<ProfileFacts> {
      const context = await profileContext();
      const text = (key: string) => (typeof context[key] === 'string' && context[key] ? (context[key] as string) : undefined);
      return {
        ...(text('profileId') ? {profileId: text('profileId')!} : {}),
        ...(typeof context.boundAccountId === 'number' ? {boundAccountId: context.boundAccountId} : {}),
        // The four flags as the browser names them (native-apis.md, extension-data-client.md "The profile context").
        // Each is read so that a missing one counts against running: a task needs all four to say yes.
        isRegular: context.isRegularProfile === true,
        isOffTheRecord: context.isOffTheRecord !== false || chrome.extension.inIncognitoContext,
        isSignInPaused: context.accountAuthPaused === true,
        isCookieRestorePending: context.cookieRestorePending !== false,
        ...(text('browserContextId') ? {browserContextId: text('browserContextId')!} : {}),
        ...(text('cookieBindingEpoch') ? {cookieBindingEpoch: text('cookieBindingEpoch')!} : {}),
        ...(text('cookieRestoreEpoch') ? {cookieRestoreEpoch: text('cookieRestoreEpoch')!} : {}),
        hasAccountSession: context.hasAccountSession === true,
      };
    },
    window: cachedWindow,
    contextEpoch: () => contextEpoch,
    userAgent: env.userAgent,
    tasks: state.slot<Tasks>('tasks', {}),
    taskTabs: keyed<TaskTabs>(TASK_TABS_KEY, {}),
    // The task's target check: warm cache + tabs.get validation first, then retrying read, and the worker's own browser mode (12d.2).
    async tabOfTarget(targetId) {
      const cached = await tabs.knownTabFor(targetId).catch(() => undefined);
      let tab = cached !== undefined ? await chrome.tabs.get(cached).catch(() => undefined) : undefined;
      if (!tab) {
        if (cached !== undefined) tabs.debuggerDetached(cached);
        tab = await chrome.tabs.get(await tabs.tabFor(targetId));
      }
      if ((tab.incognito === true) !== chrome.extension.inIncognitoContext) throw new Error('The target tab belongs to a different browser mode.');
      return tab;
    },
    targetsNow: tabs.refresh,
    targetFor: async tabId => (await tabs.targetFor([tabId])).targetId,
    debug: (taskId, context, method, params, signal) => relay.run(taskId, context, method, params, signal),
    closeDebugger: taskId => relay.closeTask(taskId),
    async waitBoundDownload(taskId, tabId, params, signal) {
      const {lease: downloadLease, send} = await relay.downloadsOf(taskId, tabId);
      return waitBoundDownload(downloadLease, params, signal, {send, now, wait: ms => new Promise<void>(resolve => timer(resolve, ms))});
    },
    async captureActive(windowId) {
      const reply = await chrome.auxBrowserPreferences.rebindTabReference?.({active: true, ...(windowId === null ? {} : {windowId})});
      return reply?.success && reply.targetId && reply.url && reply.documentCapability ? {targetId: reply.targetId, url: reply.url, documentCapability: reply.documentCapability} : undefined;
    },
    async captureNamed(targetId) {
      const reply = await chrome.auxBrowserPreferences.rebindTabReference?.({named: true, targetId});
      if (reply?.success && reply.targetId && reply.url && reply.documentCapability) return {targetId: reply.targetId, url: reply.url, documentCapability: reply.documentCapability};
      throw new Error(reply?.error || TASK_ERRORS.tab);
    },
    async isActiveSplitPartner(targetId, windowId) {
      const rows = await preferences.getTabPaneMetadata?.().catch(() => undefined);
      if (!rows?.length) return false;
      const targets = await tabs.refresh().catch(() => ({} as Record<string, string>));
      const candidate = rows.find(row => (row.targetId ?? targets[row.tabId]) === targetId && row.splitId);
      if (!candidate) return false;
      if (windowId !== null && candidate.windowId !== windowId) return false;
      const [active] = await chrome.tabs.query({active: true, windowId: candidate.windowId}).catch(() => []);
      if (active?.id === undefined) return false;
      return candidate.partnerTabId === active.id || rows.some(row => row.tabId === active.id && row.splitId === candidate.splitId);
    },
    async validates(reference) {
      const reply = (await direct['Aux.validateTabReferences']!({references: [reference]}, {isExplicit: true} as never).catch(() => undefined)) as {success?: boolean} | undefined;
      return reply?.success === true;
    },
    commands: {
      ...direct,
      'Aux.liveTab': liveTab(chrome, lease),
      'Aux.deskNote': (params, context) => lease.physical('desk-note', () => deskNote(context.route.accountId, params as NoteRequest, context.signal)),
      'Aux.readPick': params => picks.readPick(params),
      'Aux.uiLanguage': async () => ({language: chrome.i18n.getUILanguage()}),
      'Aux.fetchCookies': params => fetchCookies(details => chrome.cookies.getAll(details), params),
    },
    closeTab: tabId => lease.physical('chrome-tabs-remove', () => chrome.tabs.remove(tabId)),
    emit: message => bridge.emit(message),
  });
  const commands: Commands = {
    has: method => method === 'Aux.runBoundBrowserAction' || method === 'Aux.getBrowserActionContext' || method in direct,
    run(method, params, context) {
      if (method === 'Aux.runBoundBrowserAction') return tasks.run(params, context);
      if (method === 'Aux.getBrowserActionContext') return tasks.context(params, context);
      return direct[method]!(params, context);
    },
  };

  bridge = createBridge({
    trace,
    resolveRoute: daemon.route,
    async openSocket() {
      const {url, protocol} = await daemon.socketAddress('/extension-bridge/extension');
      return env.openSocket(url, protocol);
    },
    httpStatus: async ({profileId, browserMode}) => ((await daemon.get('/extension-bridge', {profileId, browserMode})) as {connected?: boolean}).connected === true,
    commands,
    lease,
    displaced: state.slot<string | null>('bridge-displaced', null),
    now,
    timer,
    uuid,
    heard: () => daemon.heard?.(),
    onDisconnected: () => quietly('Browser tasks were not closed', tasks.closeAll().then(relay.closeAll)),
    warn,
    report(state) {
      bridgeState = {...state, at: now()};
      // The route is what the daemon files this connection under; it is the first thing to compare with the daemon's log.
      info(`bridge ${state.phase}`, state);
      if (state.phase === 'connected') quietly('Could not finish closing terminal tabs', terminals.retry());
      if (state.phase === 'connected') quietly('The daemon was not told the Live folders switch', tellLiveFolders());
      // Clipboard history keeps watching while Aux runs, not only while Mini is open; the daemon keeps one watcher.
      if (state.phase === 'connected' && !chrome.extension.inIncognitoContext) quietly('Mini clipboard history did not start', mutate('mini.clipboardWatch', {}));
    },
  });

  const translation = createTranslation({
    state: state.slot<Translations>('translations', {}),
    uuid,
    tabUrl: async tabId => (await chrome.tabs.get(tabId)).url,
    send: sendToTab,
  });
  // Settings › Experiments' switches (platform/experiments.ts): read at start, and again when a page says one changed.
  let experiments = readExperiments(preferences);
  // "Since last visit" (since-visit.md): never in a private window, only where the browser offers it, and only while its
  // experiment is on.
  const sinceVisit = !chrome.extension.inIncognitoContext && preferences.getSinceVisitTab && preferences.getSinceVisitSites && preferences.setSinceVisitState && globalThis.indexedDB
    ? createSinceVisit({
        snapshots: createSnapshots(indexedDbBackend(globalThis.indexedDB)),
        tracked: async tabId => (await experiments).sinceLastVisit && !(await isGhostTab(tabId)) && (await preferences.getSinceVisitTab!(tabId)).tracked,
        sites: () => preferences.getSinceVisitSites!(),
        report: (tabId, sinceVisitState) => lease.physical('native-since-visit-state', () => preferences.setSinceVisitState!(tabId, sinceVisitState)),
        send: (tabId, message) => lease.physical('chrome-tabs-message', () => chrome.tabs.sendMessage(tabId, message, {frameId: 0})),
        tabs: () => chrome.tabs.query({}),
        tabUrl: async tabId => (await chrome.tabs.get(tabId)).url,
        wait: ms => new Promise<void>(resolve => timer(resolve, ms)),
      })
    : undefined;
  const selection = createSelectionContext(state.slot<Selections>('selections', {}));
  const lasso = createLasso({daemon, local: chrome.storage.local, lease, errorMarker: env.config.lassoErrorMarker, known: state.slot<KnownSettings>('lasso-settings', null), now});
  const language = () => {
    const ui = chrome.i18n.getUILanguage();
    const code = languageOf(ui);
    return {code, name: new Intl.DisplayNames([ui], {type: 'language'}).of(code) ?? code};
  };

  // Read only the selected discussion anchor. The selection text comes from the browser's menu click.
  const githubAnchor = async (tabId: number) => {
    const [{result} = {}] = (await chrome.scripting.executeScript({target: {tabId, frameIds: [0]}, func: () => {
      if (location.protocol !== 'https:' || location.hostname !== 'github.com' || location.port) return undefined;
      const selected = document.getSelection()?.anchorNode;
      const element = selected instanceof Element ? selected : selected?.parentElement;
      return element?.closest('[id^="discussion_r"],[id^="issuecomment-"],[id^="pullrequestreview-"],[id^="diff-"]')?.id;
    }})) as {result?: string}[];
    return result;
  };
  let githubHandoff = Promise.resolve();
  const openGitHubTask = (click: import('./chrome.ts').MenuClick, tab: import('./chrome.ts').Tab) => {
    const launch = githubHandoff.then(async () => {
      if (tab.incognito || chrome.extension.inIncognitoContext) return;
      const isLinked = githubTaskUrl(click.linkUrl);
      const target = isLinked ?? githubTaskUrl(click.pageUrl ?? tab.url);
      if (!target || tab.id === undefined) return;
      const url = new URL(target.url);
      if (!isLinked && click.selectionText) {
        const anchor = await githubAnchor(tab.id).catch(() => undefined);
        if (anchor && /^[\w-]{1,150}$/.test(anchor)) url.hash = anchor;
      }
      const accountId = await daemon.accountId();
      const spaceId = await spaceIdForTab(tab.id);
      const id = uuid(), at = now();
      const stored = (await chrome.storage.session.get(GITHUB_TASK_STORAGE))[GITHUB_TASK_STORAGE] as Record<string, GitHubDraftHandoff> | undefined;
      const entries = Object.entries(stored ?? {}).filter(([, draft]) => at - draft.at <= GITHUB_TASK_FRESH_MS).slice(-19);
      const drafts = Object.fromEntries(entries);
      drafts[id] = {...target, url: url.href, id, accountId, ...(spaceId && {spaceId}), selected: click.selectionText?.trim().slice(0, 4000) ?? '', at};
      await lease.physical('chrome-session-set', () => chrome.storage.session.set({[GITHUB_TASK_STORAGE]: drafts}));
      await lease.physical('chrome-tabs-create', () => chrome.tabs.create({windowId: tab.windowId, url: `${chrome.runtime.getURL('aux-app.html')}#/u/${accountId}/tasks/new?githubTask=${id}`}));
    });
    githubHandoff = launch.catch(() => {});
    return launch;
  };
  const openGitHubProject = async (click: import('./chrome.ts').MenuClick, tab: import('./chrome.ts').Tab) => {
    if (tab.incognito || chrome.extension.inIncognitoContext) return;
    const source = githubProjectLink(click.linkUrl) ?? githubProjectLink(click.pageUrl ?? tab.url);
    if (!source) return;
    const accountId = await daemon.accountId();
    const query = new URLSearchParams({mode: 'clone', source});
    await lease.physical('chrome-tabs-create', () => chrome.tabs.create({windowId: tab.windowId, url: `${chrome.runtime.getURL('aux-app.html')}#/u/${accountId}/projects?${query}`}));
  };
  const repro = createReproController({
    async activeTab(windowId) {
      const candidates = await chrome.tabs.query(windowId !== undefined ? {windowId} : {lastFocusedWindow: true});
      const activeWeb = candidates.find(tab => tab.active && tab.id !== undefined && tab.url && !tab.url.startsWith(extensionOrigin));
      if (activeWeb) return activeWeb;
      return candidates.find(tab => tab.id !== undefined && tab.url && /^https?:|^file:/i.test(tab.url));
    },
    getTab: tabId => chrome.tabs.get(tabId),
    streamId: tabId => chrome.tabCapture.getMediaStreamId({targetTabId: tabId}),
    sendToTab,
    openSidePanel: (tabId, windowId) => lease.physical('chrome-side-panel-open', () => chrome.sidePanel.open({tabId, ...(windowId !== undefined ? {windowId} : {})})),
    savePending: entry => lease.physical('chrome-session-set', () => chrome.storage.session.set({[REPRO_PENDING_KEY]: entry})),
    notifyPages: message => chrome.runtime.sendMessage(message).then(() => {}),
    now,
  });
  const localizedText = translator(name => chrome.i18n.getMessage(name));
  const neuralFilter = !chrome.extension.inIncognitoContext
    ? createNeuralFilterWorker({
        accountId: daemon.accountId,
        query: daemon.query,
        mutate,
        sendToTab: (tabId, message) => lease.physical('chrome-tabs-message', () => chrome.tabs.sendMessage(tabId, message, {frameId: 0})),
        tabs: () => chrome.tabs.query({}),
        spaceIdForTab,
        isGhostTab,
        pausedSites: async () => (await chrome.auxAdblock?.getPausedSites?.().catch(() => [])) ?? [],
        syncNativeState: async next => {
          if (preferences.setNeuralFilterState) {
            await lease.physical('native-neural-filter-state', () => preferences.setNeuralFilterState!(next as unknown as Record<string, unknown>));
          }
        },
        openSettings: async () => {
          const accountId = await daemon.accountId();
          await lease.physical('chrome-tabs-create', () => chrome.tabs.create({url: `${chrome.runtime.getURL('aux-settings.html')}#/u/${accountId}/settings/privacy`, active: true}));
        },
        strings: () => ({
          mutedFormat: localizedText('neuralMutedFormat', '{1}'),
          mutedPrefix: localizedText('neuralMuted'),
          show: localizedText('neuralShow'),
          hide: localizedText('neuralHide'),
        }),
        warn,
      })
    : undefined;
  const audioBrainPorts = new Set<Port>();
  const broadcastAudioBrain = (message: object) => {
    for (const port of audioBrainPorts) {
      try {
        port.postMessage(message);
      } catch {
        audioBrainPorts.delete(port);
      }
    }
  };
  const spaceForTab = async (tabId: number): Promise<{spaceId: string | null; spaceName: string}> => {
    const spaceId = await spaceIdForTab(tabId);
    if (!spaceId) return {spaceId: null, spaceName: ''};
    const listed = await preferences.routeBrowserLink?.({operation: 'list'}).catch(() => undefined) as {ok?: boolean; profile?: {spaces?: Array<{id?: string; name?: string}>}} | undefined;
    const match = listed?.profile?.spaces?.find(s => s.id === spaceId);
    return {spaceId, spaceName: typeof match?.name === 'string' ? match.name : ''};
  };
  const audioBrain = !chrome.extension.inIncognitoContext
    ? createAudioBrainWorker({
        forTab,
        accountId: daemon.accountId,
        query: daemon.query,
        mutate,
        native: preferences,
        sendToTab: (tabId, message) => lease.physical('chrome-tabs-message', () => chrome.tabs.sendMessage(tabId, message, {frameId: 0})),
        getTab: tabId => chrome.tabs.get(tabId),
        spaceForTab,
        openSidePanel: windowId => lease.physical('chrome-side-panel-open', () => chrome.sidePanel.open({windowId})),
        broadcastToPanels: broadcastAudioBrain,
        warn,
      })
    : undefined;
  const smartPaste = createSmartPasteWorker({
    accountId: daemon.accountId,
    targetOf: tabs.targetOf,
    spaceIdForTab,
    isGhostTab,
    mutate,
    sendToTab: (tabId, message) => lease.physical('chrome-tabs-message', () => chrome.tabs.sendMessage(tabId, message, {frameId: 0})),
    tabUrl: async tabId => (await chrome.tabs.get(tabId)).url,
    strings: () => ({
      filledOne: localizedText('smartPasteFilledOne'),
      filledMany: localizedText('smartPasteFilledMany'),
      undo: localizedText('smartPasteUndo'),
      dismiss: localizedText('smartPasteDismiss'),
      reverted: localizedText('smartPasteReverted'),
    }),
    warn,
  });
  const menus = createMenus({
    menus: chrome.contextMenus,
    lease,
    text: localizedText,
    language,
    isCaptureEnabled: async () => (await chrome.storage.local.get(CAPTURE_ENABLED_KEY))[CAPTURE_ENABLED_KEY] !== false,
    isIncognito: chrome.extension.inIncognitoContext,
    githubTask: openGitHubTask,
    githubProject: openGitHubProject,
    startCapture: tabId => lease.physical('native-page-capture', async () => void await preferences.startPageCapture!({tabId})),
    recordClip: tab => repro.startFromMenu(tab),
    sendToTab,
    translatePage: (tabId, targetLanguage) => translation.start(tabId, {targetLanguage}),
    smartPaste: async tabId => { await smartPaste.trigger({tabId, source: 'context-menu'}); },
  });
  const history = createHistoryCleanup({extensionOrigin, search: query => chrome.history.search(query), deleteUrl: details => chrome.history.deleteUrl(details), lease, now});
  // Smart download naming lives in chrome.storage.local (off by default); mirror it in memory so
  // downloads.onDeterminingFilename returns synchronously when off without holding downloads or hitting storage.
  let downloadNamesEnabled: boolean | undefined;
  let downloadNamesRead: Promise<boolean> | undefined;
  let downloadNamesGen = 0;
  const readDownloadNamesEnabled = (): Promise<boolean> => {
    if (downloadNamesEnabled !== undefined) return Promise.resolve(downloadNamesEnabled);
    if (!downloadNamesRead) {
      const gen = downloadNamesGen;
      downloadNamesRead = chrome.storage.local.get(ENABLED_KEY).then(
        stored => {
          downloadNamesRead = undefined;
          const value = stored[ENABLED_KEY] === true;
          if (gen === downloadNamesGen) downloadNamesEnabled = value;
          return downloadNamesEnabled ?? value;
        },
        () => {
          downloadNamesRead = undefined;
          return false;
        },
      );
    }
    return downloadNamesRead;
  };
  const nameDownload = createDownloadNamer({
    extensionId: chrome.runtime.id,
    isEnabled: readDownloadNamesEnabled,
    isEnabledSync: () => downloadNamesEnabled,
    ids,
    tabs: () => chrome.tabs.query({}),
    visibleText: async tabId => String(((await chrome.scripting.executeScript({target: {tabId, frameIds: [0]}, func: () => document.body?.innerText.slice(0, 2000) ?? ''})) as {result?: unknown}[])[0]?.result ?? ''),
    mutate,
    uuid,
    timer,
  });

  const remix = createRemix({
    forTab,
    route: daemon.route,
    tabUrl: async tabId => (await chrome.tabs.get(tabId)).url,
    targetOf: tabs.targetOf,
    mutate,
    query: daemon.query,
    local: chrome.storage.local,
    openPanel: tabId => chrome.sidePanel.open({tabId}),
    setPanelPath: (tabId, path) => chrome.sidePanel.setOptions({tabId, path, enabled: true}),
    scripts: {
      registered: ids => chrome.scripting.getRegisteredContentScripts({ids}),
      register: scripts => chrome.scripting.registerContentScripts(scripts),
      update: scripts => chrome.scripting.updateContentScripts(scripts),
      unregister: ids => chrome.scripting.unregisterContentScripts({ids}),
    },
    async injectOpen(match, file, allFrames) {
      const open = await chrome.tabs.query({url: match});
      await Promise.all(open.map(tab => tab.id !== undefined && chrome.scripting.executeScript({target: {tabId: tab.id, allFrames}, files: [file]}).catch(() => {})));
    },
    userScripts: chrome.userScripts && {
      registered: async () => (await chrome.userScripts!.getScripts()).map(script => script.id),
      register: scripts => chrome.userScripts!.register(scripts),
      unregister: ids => chrome.userScripts!.unregister({ids}),
      allowMessaging: () => chrome.userScripts!.configureWorld({messaging: true}),
    },
    lease,
    now,
    captureReference: preferences.captureTabReferences && (async origin => {
      const reply = await lease.physical('native-capture-references', () => preferences.captureTabReferences!({origin, references: []}));
      return reply.success && reply.references && reply.ownerGeneration ? {references: reply.references, ownerGeneration: reply.ownerGeneration} : {error: reply.error ?? ''};
    }),
    validateReferences: preferences.validateTabReferences && (async (origin, references, ownerGeneration) => {
      const reply = await preferences.validateTabReferences!({origin, references, ownerGeneration});
      return reply.success ? undefined : reply.error ?? '';
    }),
  });
  const openClick = (message: Record<string, unknown>) =>
    openClickPath(
      {
        mainUrl: chrome.runtime.getURL('main.html'),
        tabsOnMain: windowId => chrome.tabs.query({url: MAIN_PAGES.map(page => `${chrome.runtime.getURL(page)}*`), ...(windowId === undefined ? {} : {windowId})}),
        update: (tabId, change) => lease.physical('chrome-tabs-update', () => chrome.tabs.update(tabId, change)),
        create: tab => lease.physical('chrome-tabs-create', () => chrome.tabs.create(tab)),
        focus: windowId => lease.physical('chrome-windows-update', () => chrome.windows.update(windowId, {focused: true})),
      },
      {type: 'extension-notification:clicked', ...message},
    );

  // ---- Messages and ports

  const router = createRouter();
  const isOwn = (sender: Sender) => sender.id === chrome.runtime.id;
  /** One of the extension's own pages (a tab, the panel, the offscreen page, an in-page frame), by the address or origin the
   * browser gives for it. A content script's sender carries its web page's, so what only a page may ask is refused to one. */
  const isOwnPage = (sender: Sender | undefined) => sender !== undefined && isOwn(sender) && [sender.url, sender.origin === undefined ? undefined : `${sender.origin}/`].some(address => address?.startsWith(extensionOrigin));
  const fromPage = (sender: Sender) => readingTab(sender, isOwnPage(sender));
  const NOT_A_PAGE = 'Only an Aux page may ask.';
  /** A port only a page opens: any other sender's is closed unanswered. */
  const pagePort = (accept: (port: Port) => void) => (port: Port) => (isOwnPage(port.sender) ? accept(port) : port.disconnect());
  router.on('extension-bridge:ensure', async (_, sender) => {
    if (!isOwn(sender)) return {ok: false, skipped: true};
    // core.js sends this right after attaching its message listener at document_idle, closing the race where
    // tabs.onUpdated(complete) fires before core.js is ready on fast reloads.
    const tabId = fromPage(sender);
    if (tabId !== undefined) quietly('A page was not considered for since last visit', sinceVisit?.consider(tabId, sender.tab?.url ?? sender.url));
    await bridge.ensure();
    return {ok: true};
  });
  // Settings › Experiments saved a switch: read them again, and a Since last visit switched stops or starts the pages at once.
  async function experimentsChanged() {
    const before = await experiments;
    const after = await (experiments = readExperiments(preferences));
    if (after.sinceLastVisit !== before.sinceLastVisit) await sinceVisit?.switched(after.sinceLastVisit);
    if (after.liveFolders !== before.liveFolders) quietly('The daemon was not told the Live folders switch', tellLiveFolders());
  }
  async function tellLiveFolders() {
    await mutate('liveFolders.setSwitchedOn', {accountId: await daemon.accountId(), on: (await experiments).liveFolders});
  }
  router.on(EXPERIMENTS_CHANGED, async (_, sender) => {
    if (!isOwnPage(sender)) return {ok: false, error: NOT_A_PAGE};
    await experimentsChanged();
    return {ok: true};
  });
  // Settings changed Context Awareness on/off/pause/resume: drop the worker's cached switch immediately.
  router.on('context-awareness:refresh', (_, sender) => (isOwnPage(sender) ? (tabs.invalidateContextAwareness(), {ok: true}) : {ok: false, error: NOT_A_PAGE}));
  // For whoever is looking into a trial: the bridge's last state, its route, and the lease.
  router.on('aux-worker:state', async (_, sender) => (isOwnPage(sender) ? {ok: true, bridge: bridgeState ?? {phase: 'not-started'}, lease: await lease.control({requestId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', operation: 'read'})} : {ok: false, error: NOT_A_PAGE}));
  // Capture's ⇧⌘ press on a page (content/core.ts), for the browser to follow from its own record of the press the
  // page holds: capture starts once it travels.
  router.on('capture:press', async (_, sender) => {
    if (sender.tab?.id === undefined || sender.frameId !== 0 || !sender.documentId) return {ok: false, error: 'Capture must start from the current page.'};
    const request = {tabId: sender.tab.id, documentId: sender.documentId, press: true as const};
    await lease.physical('native-page-capture', () => preferences.startPageCapture!(request));
    return {ok: true};
  });
  const handOffs = createHandOffs({
    ...(preferences.commitCommand && {spaceId: async (windowId, tabId) => (await readChatSpace(chrome, tabId === undefined ? {windowId} : {tabId}))?.spaceId}),
    session: chrome.storage.session,
    lease,
    now,
  });
  const isPanelFrame = (sender: Sender) => /\/sidepanel\.html(?:[?#]|$)|\/aux-chat\.html\?(?:[^#]*&)?frame=panel(?:[&#]|$)/.test(String(sender.url ?? ''));
  router.on('aux-panel:first-message', (message, sender) => {
    const {op, text, windowId} = message as {op?: unknown; text?: unknown; windowId?: unknown};
    if (!isOwnPage(sender) || !Number.isInteger(windowId)) return {ok: false, error: 'Only an Aux page may keep the first message.'};
    const tabId = Number.isInteger(message.tabId) ? message.tabId as number : undefined;
    const spaceId = typeof message.spaceId === 'string' ? message.spaceId : undefined;
    if (op === 'take') {
      if (!isPanelFrame(sender)) return {ok: false, error: 'Only the agent panel takes the first message.'};
      return handOffs.takeFirstMessage(windowId as number, tabId, spaceId).then(found => ({ok: true, ...found}));
    }
    if (typeof text !== 'string') return {ok: false, error: 'The message is required.'};
    if (op === 'save') return handOffs.saveFirstMessage(text, windowId as number, tabId, spaceId).then(saved => ({ok: saved}));
    if (op === 'put-back') return handOffs.putBackFirstMessage(text, windowId as number, tabId, spaceId).then(() => ({ok: true}));
    return {ok: false, error: 'Unknown first-message operation.'};
  });
  router.on('developer:take', (message, sender) => isOwnPage(sender) && sender.tab?.id && typeof message.id === 'string'
    ? developer.take(message.id, sender.tab.id) : undefined);
  router.on('aux-picker', (message, sender) => (isOwnPage(sender) ? picks.request(message, sender) : {ok: false, error: 'Only an Aux page may use the picker.'}));
  router.on('aux-repro:start-tab', async (message, sender) => {
    if (!isOwnPage(sender)) return {ok: false, error: NOT_A_PAGE};
    const {tabId, windowId} = (message ?? {}) as {tabId?: unknown; windowId?: unknown};
    return repro.startTab({
      ...(typeof tabId === 'number' ? {tabId} : {}),
      ...(typeof windowId === 'number' ? {windowId} : {}),
    });
  });
  router.on('aux-repro:stop-tab', async (message, sender) => {
    if (!isOwnPage(sender)) return {ok: false, error: NOT_A_PAGE};
    const {tabId} = (message ?? {}) as {tabId?: unknown};
    return typeof tabId === 'number' ? repro.stopTab(tabId) : {ok: true};
  });
  router.on('aux-repro:event', (message, sender) => {
    if (sender.tab?.id === undefined || sender.frameId !== 0) return {ok: false};
    repro.forwardEvent(sender.tab.id, (message as {event?: unknown})?.event);
    return {ok: true};
  });
  router.on('lasso:get-account-id', lasso.accountId);
  router.on('lasso:get-settings', lasso.settings);
  router.on('translate:toast-change-languages', async (message, sender) => {
    const {targetLanguage, sourceLanguage} = message as unknown as Languages;
    // The run is dismissed and started again with the new pair, unless there is nothing to translate between.
    if (sender.tab?.id !== undefined && sourceLanguage !== targetLanguage) {
      await translation.close(sender.tab.id);
      await translation.start(sender.tab.id, {targetLanguage, ...(sourceLanguage ? {sourceLanguage} : {})});
    }
    return {ok: true};
  });
  router.on('translate:toast-close', async (_, sender) => {
    if (sender.tab?.id !== undefined) await translation.close(sender.tab.id);
    return {ok: true};
  });
  router.on('page-selection-context:update', (message, sender) => selection.update(sender.tab?.id, message.selection));
  // Any tab's selection: for the chat pages, never for a content script.
  router.on('page-selection-context:get', (message, sender) => (isOwnPage(sender) ? selection.get(message.tabId) : {selection: null}));
  const loginHint = createLoginHint({local: chrome.storage.local, lease, extensions: () => chrome.management.getAll(), show: (notice, windowId) => notifier.show(notice, windowId)});
  const blocksOf = (blocks: unknown) => (Array.isArray(blocks) ? (blocks as PageBlock[]).filter(block => typeof block?.text === 'string') : []);
  router.on('since-visit:visit', async ({url, blocks}, sender) => {
    const tabId = fromPage(sender);
    return sinceVisit && tabId !== undefined && typeof url === 'string' ? sinceVisit.visit(tabId, url, blocksOf(blocks)) : {tracked: false};
  });
  router.on('since-visit:seen', async ({url, blocks}, sender) => {
    const tabId = fromPage(sender);
    if (sinceVisit && tabId !== undefined && typeof url === 'string') await sinceVisit.seen(tabId, url, blocksOf(blocks));
    return {ok: true};
  });
  router.on('since-visit:state', async ({changes, active, current, url}, sender) => {
    const tabId = fromPage(sender);
    if (sinceVisit && tabId !== undefined) await sinceVisit.state(tabId, {changes: Number(changes) || 0, active: active === true, current: Number(current) || 0, url: String(url ?? '')});
    return {ok: true};
  });
  const isAgentTab = async (tabId: number, knownTab?: {groupId?: number}) => {
    if (await relay.attachedTo(tabId).catch(() => undefined)) return true;
    const groupId = knownTab?.groupId ?? (await chrome.tabs.get(tabId).catch(() => undefined))?.groupId;
    if (groupId !== undefined && groupId >= 0) {
      const group = await chrome.tabGroups.get(groupId).catch(() => undefined);
      if (group?.title === env.config.agentGroupTitle) return true;
    }
    return false;
  };
  const teach = createTeachCoordinator({chrome, daemon: env.daemon, sendToTab, isAgentTab});
  const isTopFramePage = (sender: Sender) => fromPage(sender) !== undefined && sender.frameId === 0;
  router.on('aux-teach:start', ({space}, sender) => (isOwnPage(sender) ? teach.start(typeof space === 'string' ? space : undefined) : {active: false, stepCount: 0, steps: []}));
  router.on('aux-teach:stop', ({name, description}, sender) => (isOwnPage(sender) || isTopFramePage(sender)
    ? teach.stop({...(typeof name === 'string' ? {name} : {}), ...(typeof description === 'string' ? {description} : {})})
    : {saved: false}));
  router.on('aux-teach:cancel', (_message, sender) => (isOwnPage(sender) || isTopFramePage(sender) ? teach.cancel() : {cancelled: false}));
  router.on('aux-teach:status', (_message, sender) => (isOwnPage(sender) ? teach.status() : {active: false, stepCount: 0, steps: []}));
  router.on('aux-teach:step', ({step}, sender) => (
    isTopFramePage(sender) && step && typeof step === 'object' && !Array.isArray(step) && (step as {domain?: unknown}).domain === 'browser'
      ? teach.recordStep(step as CompiledStep)
      : {active: false, stepCount: 0}
  ));
  router.on('neural-filter:score', async ({host, items}, sender) => {
    const tabId = fromPage(sender);
    if (!neuralFilter || tabId === undefined || !Array.isArray(items)) return {available: false, matches: []};
    const validItems = items
      .filter((item): item is {id: string; text: string} => typeof (item as {id?: unknown})?.id === 'string' && typeof (item as {text?: unknown})?.text === 'string')
      .slice(0, 64);
    return neuralFilter.score(tabId, typeof host === 'string' ? host : '', validItems);
  });
  router.on('neural-filter:count', async ({mutedCount}, sender) => {
    const tabId = fromPage(sender);
    if (neuralFilter && tabId !== undefined) await neuralFilter.reportCount(tabId, Number(mutedCount) || 0);
    return {ok: true};
  });
  router.on('neural-filter:sync-settings', async (_message, sender) => {
    if (!isOwnPage(sender)) return {ok: false, error: NOT_A_PAGE};
    await neuralFilter?.syncFromSettings();
    return {ok: true};
  });
  router.on('audio-brain:start', async (msg, sender) => {
    if (!isOwnPage(sender) || !audioBrain) return {ok: false, error: NOT_A_PAGE};
    const tabId = typeof msg.tabId === 'number' ? msg.tabId : (await activeTab())?.id;
    if (tabId === undefined) return {ok: false, error: 'No active tab to listen to.'};
    const source = typeof msg.sourceUrl === 'string' && sender.tab ? {url: msg.sourceUrl, windowId: sender.tab.windowId} : null;
    if (msg.sourceUrl !== undefined && (!source || msg.tabId !== tabId)) return {ok: false, error: NOT_A_PAGE};
    return audioBrain.startForTab({
      tabId,
      ...(source ? {source} : {}),
      includeMic: msg.includeMic === true,
      ...(typeof msg.language === 'string' ? {language: msg.language} : {}),
      ...(msg.sttBackend === 'whisper-local' || msg.sttBackend === 'custom-api' ? {sttBackend: msg.sttBackend} : {}),
      openPanel: msg.openPanel !== false,
    });
  });
  router.on('audio-brain:stop', async (msg, sender) => {
    if (!isOwnPage(sender) || !audioBrain) return {ok: false};
    const tabId = typeof msg.tabId === 'number' ? msg.tabId : (await activeTab())?.id;
    return tabId !== undefined ? audioBrain.stopForTab(tabId, 'user') : {ok: false};
  });
  router.on('audio-brain:pause', async (msg, sender) => {
    if (!isOwnPage(sender) || !audioBrain) return {ok: false};
    const tabId = typeof msg.tabId === 'number' ? msg.tabId : (await activeTab())?.id;
    return tabId !== undefined ? audioBrain.pauseForTab(tabId) : {ok: false};
  });
  router.on('audio-brain:resume', async (msg, sender) => {
    if (!isOwnPage(sender) || !audioBrain) return {ok: false};
    const tabId = typeof msg.tabId === 'number' ? msg.tabId : (await activeTab())?.id;
    return tabId !== undefined ? audioBrain.resumeForTab(tabId) : {ok: false};
  });
  router.on('audio-brain:set-mic', async (msg, sender) => {
    if (!isOwnPage(sender) || !audioBrain) return {ok: false, enabled: false};
    const tabId = typeof msg.tabId === 'number' ? msg.tabId : (await activeTab())?.id;
    return tabId !== undefined ? audioBrain.setMicForTab(tabId, msg.enabled === true) : {ok: false, enabled: false};
  });
  router.on('audio-brain:mark-moment', async (msg, sender) => {
    if (!isOwnPage(sender) || !audioBrain) return {ok: false};
    const tabId = typeof msg.tabId === 'number' ? msg.tabId : (await activeTab())?.id;
    return tabId !== undefined ? audioBrain.markMomentForTab(tabId, typeof msg.label === 'string' ? msg.label : undefined) : {ok: false};
  });
  router.on('audio-brain:seek-tab', async (msg, sender) => {
    if (!isOwnPage(sender) || !audioBrain) return {ok: false};
    const tabId = typeof msg.tabId === 'number' ? msg.tabId : (await activeTab())?.id;
    return tabId !== undefined ? audioBrain.seekTab(tabId, Number(msg.seconds), msg.play !== false) : {ok: false};
  });
  router.on('audio-brain:get-tab-context', async (msg, sender) => {
    if (!isOwnPage(sender) || !audioBrain) return null;
    const tabId = typeof msg.tabId === 'number' ? msg.tabId : (await activeTab())?.id;
    return tabId !== undefined ? audioBrain.getTabContext(tabId) : null;
  });
  router.on('audio-brain:dismiss-nudge', async (msg, sender) => {
    if (!isOwnPage(sender) || !audioBrain) return {ok: false};
    const tabId = typeof msg.tabId === 'number' ? msg.tabId : (await activeTab())?.id;
    if (tabId !== undefined) await preferences.dismissAudioBrainNudge?.({tabId}).catch(() => undefined);
    return {ok: true};
  });
  router.on('audio-brain:take-intent', (msg, sender) => (isOwnPage(sender) && audioBrain ? {intent: audioBrain.takeIntent(typeof msg.spaceId === 'string' ? msg.spaceId : undefined)} : {intent: null}));
  router.on('audio-brain:open-panel', async (msg, sender) => {
    if (!isOwnPage(sender) || !audioBrain) return {ok: false};
    const tab = typeof msg.tabId === 'number' ? await chrome.tabs.get(msg.tabId).catch(() => undefined) : await activeTab();
    if (tab?.id !== undefined) {
      const mode = msg.mode === 'library' || msg.mode === 'ask-aux' ? msg.mode : 'live';
      await audioBrain.handleNativeEvent({kind: 'ui-action', tabId: tab.id, action: mode === 'ask-aux' ? 'ask-aux' : 'open-panel'});
    }
    return {ok: true};
  });
  router.on('aux-login-form-seen', async (_message, sender) => {
    await loginHint(sender.tab?.windowId);
    return {ok: true};
  });
  // All three from the notification page alone.
  router.on('extension-notification:clicked', (message, sender) => (isOwnPage(sender) ? openClick(message) : {success: false, error: NOT_A_PAGE}));
  router.on('extension-notification:play-alert-sound', (message, sender) => (isOwnPage(sender) ? playAlertSound(preferences.playAlertSound && (sound => lease.physical('native-alert-sound', () => preferences.playAlertSound!(sound))), message.sound) : {ok: false, error: NOT_A_PAGE}));
  router.on('extension-notification:offscreen-ready', (_, sender) => (isOwnPage(sender) ? (offscreen.pageReady(), {ok: true}) : {ok: false, error: NOT_A_PAGE}));
  router.on('remix:get-enabled', () => remix.isEnabled());
  router.on('remix:prompt', ({args}, sender) => remix.prompt((args ?? {}) as RemixArgs, sender));
  router.on('remix:sync', ({enabled}, sender) => (isOwnPage(sender) ? remix.sync(enabled === true) : {ok: false, error: NOT_A_PAGE}));
  router.on('studio:zap', (message, sender) => saveZap(chrome, message, sender));
  router.on('studio:scope', async (_, {tab, frameId}) => {
    if (tab?.id === undefined || !tab.url) return;
    const path = new URL(tab.url).pathname;
    if (frameId === 0) await chrome.tabs.sendMessage(tab.id, {type: 'studio:scope', path}).catch(() => {});
    return path;
  });
  // A content script asking for one of its features: injected here, so no page can load it by address.
  router.on('aux-content:load', async ({feature}, sender) => {
    if (sender.tab?.id === undefined || typeof feature !== 'string' || !CONTENT_FEATURES.includes(feature)) return {ok: false, error: 'Unknown content feature.'};
    const target = {tabId: sender.tab.id, frameIds: [0]};
    await lease.physical('chrome-scripting-execute', () => chrome.scripting.executeScript({target, files: [`aux-content/${feature}.js`]}));
    return {ok: true};
  });
  // A Lasso region's React components, read in the page's own world where React keeps them (src/content/region-code.ts).
  router.on('region-code:read', async ({selectors}, sender) => {
    if (sender.tab?.id === undefined || sender.frameId !== 0 || !Array.isArray(selectors)) return {isReact: false, components: []};
    const given = selectors.filter((selector): selector is string => typeof selector === 'string').slice(0, 20);
    const [first] = (await chrome.scripting.executeScript({target: {tabId: sender.tab.id, frameIds: [0]}, world: 'MAIN', func: readReact, args: [given]})) as {result?: unknown}[];
    return first?.result ?? {isReact: false, components: []};
  });
  router.onPort(SELECTION_PORT, pagePort(selection.subscribe));
  router.onPort(AUDIO_BRAIN_PORT, pagePort(port => {
    audioBrainPorts.add(port);
    port.onDisconnect.addListener(() => audioBrainPorts.delete(port));
  }));
  router.onPort(TRANSFORM_PORT, pagePort(lasso.transform));
  // Holding the port open is the whole point: it keeps this worker alive while a long translation runs.
  router.onPort(KEEP_ALIVE_PORT, () => {});
  const preview = createPreview({
    async tabOfTarget(targetId) {
      const tabId = await tabOfTarget(targetId);
      return tabId === undefined ? undefined : chrome.tabs.get(tabId).catch(() => undefined);
    },
    streamId: tabId => chrome.tabCapture.getMediaStreamId({targetTabId: tabId}),
  });
  isWatched = preview.isActive;
  router.onPort(PREVIEW_PORT, pagePort(preview.connect));
  router.onPort(REPRO_PORT, pagePort(repro.connect));
  router.onPort(DEV_PREVIEW_PORT, pagePort(port => {
    if (URL.parse(port.sender?.url ?? '')?.pathname !== '/aux-app.html') return port.disconnect();
    connectDevPreview({
      ...ownDebug, tab: tabId => chrome.tabs.get(tabId), targets: () => chrome.debugger.getTargets(),
      updated: chrome.tabs.onUpdated, removed: chrome.tabs.onRemoved, detached: chrome.debugger.onDetach,
      onEvent: chrome.debugger.onEvent,
      pick: (tabId, url, signal) => selectPreviewComponent({onEvent: chrome.debugger.onEvent, send: ownDebug.send}, tabId, url, signal),
    }, port);
  }));

  const external = createRouter(error => ({success: false, error}));
  external.on('aux.notificationPermissionChanged', async message => (await mutate('inbox.syncNotificationPermission', permissionChange(await daemon.accountId(), message)), {success: true}));
  const tidy = createTidy({
    snapshot: async scopeToken => (preferences.getOrganizationSnapshot ? ((await preferences.getOrganizationSnapshot({scopeToken})) as Snapshot | {success: false; error?: string}) : {success: false, error: ERRORS_NATIVE.unavailable('auxBrowserPreferences.getOrganizationSnapshot')}),
    plan: async input => (await mutate('models.productivityPlan', input)) as Plan,
    cancel: input => mutate('models.productivityCancel', input),
    profileId: async () => (await daemon.route()).profileId,
    async customPrompt() {
      const stored = (await chrome.storage.local.get(TIDY_PROMPT_KEY))[TIDY_PROMPT_KEY];
      return typeof stored === 'string' ? stored : undefined;
    },
    uuid,
    timer,
    warn,
  });
  external.on('aux.verticalTabsTidy', message => lease.producer('tidy', {scopeToken: message.scopeToken}, ({scopeToken}) => tidy.request(scopeToken)));
  external.on('aux.inboxNotification', async message => (await mutate('inbox.ingest', inboxEntry(await daemon.accountId(), message)), {success: true}));

  // ---- Listeners: all attached in this pass

  chrome.runtime.onMessage.addListener(router.listener);
  // A person's own Remix script may ask for one thing only: a Remix prompt, from the page it runs in.
  const userScriptRouter = createRouter();
  userScriptRouter.on('remix:prompt', ({args}, sender) => remix.prompt((args ?? {}) as RemixArgs, sender));
  chrome.runtime.onUserScriptMessage?.addListener(userScriptRouter.listener);
  chrome.runtime.onMessageExternal.addListener((message, sender, respond) => {
    const collection = sender.tab ? collectionToAdd(message, sender) : undefined;
    if (collection !== undefined) {
      const tab = sender.tab!;
      void daemon.accountId()
        .then(accountId => lease.physical('chrome-tabs-create', () => chrome.tabs.create({url: chrome.runtime.getURL(auxAddress(addPath(accountId, collection))), active: true, ...tab.incognito ? {} : {windowId: tab.windowId}})))
        .then(() => respond({success: true}), error => respond({success: false, error: String((error as Error)?.message ?? error)}));
      return true;
    }
    return sender.id === undefined && sender.tab === undefined ? external.listener(message, sender, respond) : false;
  });
  chrome.runtime.onConnect.addListener(port => {
    router.connect(port);
  });
  const studioFailed = (error: unknown) => warn('A site’s Studio changes were not restored', messageOf(error));
  chrome.runtime.onInstalled.addListener(details => {
    quietly('Context menus were not rebuilt', menus.rebuild());
    quietly('Site Studio was not restored', restoreSites(chrome, studioFailed));
    if (details?.reason === 'install') quietly('What\u2019s new was not started', startWhatsNew(chrome));
  });
  chrome.runtime.onStartup.addListener(() => {
    quietly('Context menus were not updated', menus.sync());
    quietly('Site Studio was not restored', restoreSites(chrome, studioFailed));
  });
  chrome.action.onClicked.addListener(tab => quietly('The side panel did not open', lease.physical('chrome-side-panel-open', () => chrome.sidePanel.open({windowId: tab.windowId}))));
  chrome.contextMenus.onClicked.addListener((click, tab) => quietly('A context menu item failed', menus.clicked(click, tab)));
  chrome.alarms.onAlarm.addListener(({name}) => {
    if (name === ALARMS.keepalive.name) quietly('The extension bridge is not connected', bridge.ensure());
    else if (name === ALARMS.historyCleanup.name) quietly('History was not cleaned', history.clean());
    else if (name === ALARMS.profileMetadata.name) quietly('Profile metadata was not synced', syncProfileMetadata({ids, query: daemon.query, mutate: daemon.mutate, local: chrome.storage.local, lease, now}));
  });
  chrome.auxAccount.onProfileContextChanged?.addListener(() => {
    contextEpoch++;
    profileGen++;
    windowGen++;
    inFlightProfile = undefined;
    inFlightWindows = undefined;
    windowCache.clear();
    lease.noteUnknown('profile-context-changed');
    tabs.profileChanged();
    quietly('Lasso settings were not forgotten', lasso.forget());
    quietly('Browser tasks were not closed', tasks.closeAll());
    quietly('The extension bridge did not follow the profile', bridge.profileChanged());
  });
  chrome.auxBrowserPreferences.onOrganizationSyncChanged?.addListener(change => {
    if (change.kind === 'chatSpace') return;
    if (!chrome.extension.inIncognitoContext) bridge.emit({...change, method: 'aux.organizationSyncChanged'});
  });
  // Native actions identify the inspected tab even when another pane owns focus.
  async function developerAction(request: Record<string, unknown>) {
    const tabId = Number(request.tabId), chatTabId = Number(request.chatTabId ?? 0);
    if (request.op === 'stop' || (request.op === 'start' && picker.picking(tabId))) {
      picker.stop(tabId);
      return;
    }
    const tab = await chrome.tabs.get(tabId);
    if (!tab.url || !['http:', 'https:'].includes(new URL(tab.url).protocol)) return;
    if (request.op === 'zap' && typeof request.documentId === 'string') {
      const target = {tabId, documentIds: [request.documentId]};
      return lease.physical('chrome-scripting-execute', () => chrome.scripting.executeScript({
        target, files: ['aux-content/studio-hide.js', 'aux-content/zap.js'], injectImmediately: true,
      }));
    }
    if (request.op === 'siteStudio') {
      const url = chrome.runtime.getURL('aux-studio.html#' + tabId + '@' + encodeURIComponent(new URL(tab.url).origin));
      const existing = (await chrome.tabs.query({url: url.split('#')[0]})).find(t => t.url === url);
      if (existing) return chrome.windows.update(existing.windowId, {focused: true});
      const parent = await chrome.windows.get?.(tab.windowId);
      const width = 386;
      const height = Math.min(706, parent?.height ?? 706);
      const left = (parent?.left ?? 0) + Math.max(0, (parent?.width ?? width) - width - 12);
      const top = (parent?.top ?? 0) + Math.min(48, Math.max(0, (parent?.height ?? height) - height));
      return chrome.windows.create?.({url, type: 'popup', focused: true, width, height, left, top});
    }
    if (request.op !== 'start' && request.op !== 'evidence') {
      return openDeveloperAction(chrome, lease, await daemon.forTarget?.({tabId}) ?? daemon, {op: request.op, tabId, chatTabId});
    }
    const info = (await chrome.debugger.getTargets()).find(target => target.tabId === tabId);
    if (request.op === 'evidence' && typeof request.evidence === 'string') {
      return developer.deliver(tabId, chatTabId, info?.id, devToolsRecord(request.evidence));
    }
    if (request.op !== 'start' || picker.picking(tabId)) return;
    if (info?.attached || tab.incognito || await relay.holds(tabId) || await tasks.holds(tabId)) {
      const target = {tabId, frameIds: [0]};
      await lease.physical('chrome-scripting-execute', () =>
        chrome.scripting.executeScript({target, files: ['aux-content/developer-pick.js']}));
      const rows = await lease.physical('chrome-scripting-execute', () =>
        chrome.scripting.executeScript({target, func: () => (globalThis as typeof globalThis & {
          auxDeveloperPick: typeof import('../content/developer-pick.ts').pickInDocument;
        }).auxDeveloperPick()})) as {result?: Record<string, unknown>; documentId?: string}[];
      const item = rows[0]?.result;
      const documentId = rows[0]?.documentId;
      if (!item || item.url !== (await chrome.tabs.get(tabId)).url) return;
      const element = viewportFraction(item);
      const image = documentId && element && preferences.startPageCapture
        ? await lease.physical('native-page-capture', () => preferences.startPageCapture!({tabId, documentId, element})).catch(() => undefined)
        : undefined;
      return developer.deliver(tabId, chatTabId, info?.id, {kind: 'element', documentId, ...item}, image || undefined);
    }
    destination.set(tabId, chatTabId);
    try { await picker.start(tabId, {owner: chatTabId ? await picks.ownerOf({chatTabId}, {}) : null, developer: true}); }
    catch (error) { destination.delete(tabId); throw error; }
  }
  chrome.auxBrowserPreferences.onElementPickerRequested?.addListener(request => {
    developerAction(request ?? {}).catch(failure => chrome.runtime.sendMessage({type: 'aux-picker-state', tabId: request?.tabId, phase: 'off', error: messageOf(failure)}).catch(() => {}));
  });
  chrome.auxBrowserPreferences.onUiMigrationWorkerControl?.addListener(async request => {
    const {requestId, operation} = (request ?? {}) as {requestId?: unknown; operation?: unknown};
    const resultJson = lease.encode(await lease.control(request));
    quietly('The worker lease reply was not delivered', chrome.auxBrowserPreferences.replyUiMigrationWorkerControl?.({requestId: String(requestId), operation: String(operation), resultJson}));
  });
  chrome.debugger.onEvent.addListener((source, method, params) => {
    if (source.tabId !== undefined && !source.sessionId) picker.event(source.tabId, method, params);
    relay.onEvent(source, method, params);
  });
  chrome.debugger.onDetach.addListener((source, reason) => {
    if (source.tabId !== undefined) {
      const gone = source.tabId;
      tabs.debuggerDetached(gone);
      picker.detached(gone);
      void ownAttachments.update(held => (held.includes(gone) ? held.filter(id => id !== gone) : held));
    }
    quietly('A debugger detach was not recorded', relay.onDetach(source, reason));
  });
  chrome.notifications.onClicked.addListener(id => quietly('A notification click was not handled', notifier.taken(id).then(click => (click?.clickPath ? openClick(click) : undefined))));
  chrome.notifications.onClosed.addListener(id => quietly('A closed notification was not forgotten', notifier.taken(id)));
  chrome.downloads.onDeterminingFilename.addListener((item, suggest) => nameDownload.handle(item, suggest));
  chrome.history.onVisited.addListener(({url}) => quietly('History was not cleaned', history.visited(url)));
  // Clearing history clears the readings of the pages it names: a page you erased has no "last visit".
  chrome.history.onVisitRemoved.addListener(removed => quietly('Since-last-visit readings were not cleared', sinceVisit?.historyRemoved(removed)));
  chrome.auxBrowserPreferences.onSinceVisitRequested?.addListener(raw => {
    const request = sinceVisitRequest(raw);
    if (request) quietly('The since-last-visit request was not handled', sinceVisit?.request(request));
  });
  chrome.auxBrowserPreferences.onNeuralFilterRequested?.addListener(raw => {
    quietly('The neural filter request was not handled', neuralFilter?.handleNativeRequest(raw));
  });
  chrome.auxBrowserPreferences.onAudioBrainEvent?.addListener(raw => {
    quietly('The Audio Brain event was not handled', audioBrain?.handleNativeEvent(raw));
  });
  chrome.auxBrowserPreferences.onSmartPasteRequested?.addListener(raw => {
    const req = (raw ?? {}) as Partial<SmartPasteNativeRequest>;
    if (typeof req.tabId === 'number') {
      quietly('Smart Paste failed', smartPaste.trigger({
        tabId: req.tabId,
        ...(typeof req.frameId === 'number' ? {frameId: req.frameId} : {}),
        source: req.source === 'context-menu' || req.source === 'edit-menu' ? req.source : 'shortcut',
        ...(typeof req.accent === 'string' ? {accent: req.accent} : {}),
        ...(req.clipboard && typeof req.clipboard === 'object' ? {clipboard: req.clipboard} : {}),
      }));
    }
  });
  // Readings are kept only of sites switched on: any other site's (read under an older rule, or switched off while
  // this worker missed it) go each time it starts.
  quietly('Readings of sites not switched on were not forgotten', sinceVisit?.sweep());
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && TRACE_KEY in changes) {
      trace.set(changes[TRACE_KEY]!.newValue);
      env.info?.(`trace ${trace.isOn ? 'on' : 'off'}`);
    }
    if (area !== 'local') return;
    if (CAPTURE_ENABLED_KEY in changes) quietly('Context menus were not updated', menus.sync());
    if (ENABLED_KEY in changes) {
      downloadNamesGen++;
      downloadNamesEnabled = changes[ENABLED_KEY]!.newValue === true;
      downloadNamesRead = undefined;
    }
    for (const [key, change] of Object.entries(changes)) if (key.startsWith(LASSO_SETTINGS_PREFIX)) quietly('Lasso settings were not followed', lasso.cacheChanged(key, change.newValue));
  });

  const tabGone = (tabId: number) => {
    picker.closed(tabId);
    preview.tabClosed(tabId);
    repro.tabClosed(tabId);
    teach.onTabRemoved(tabId);
    neuralFilter?.tabClosed(tabId);
    audioBrain?.tabClosed(tabId);
    quietly('A closed tab was not cleared', Promise.all([translation.navigated(tabId), selection.clear(tabId)]));
  };
  const inFront = (tabId: number) => void activeTab().then(active => (active?.id === tabId ? tabs.activated(tabId, active.url) : undefined)).catch(failure => warn('An activation was not handled', messageOf(failure)));
  chrome.tabs.onActivated.addListener(({tabId}) => {
    teach.onTabActivated(tabId);
    inFront(tabId);
    quietly('An activated tab was not synced for neural filter', chrome.tabs.get(tabId).then(tab => neuralFilter?.onTabActivated(tabId, tab.url)));
  });
  /** `chrome-extension://<id>/aux-app.html?aux-worker-trace=1` (or `=0`) opened in any tab sets the trace (trace.ts). */
  const followTraceSwitch = (url: string | undefined) => {
    const asked = traceSwitchOf(url, extensionOrigin);
    if (asked !== undefined && asked !== trace.isOn) quietly('The trace was not switched', lease.physical('chrome-session-set', () => chrome.storage.session.set({[TRACE_KEY]: asked})));
  };
  chrome.tabs.onCreated.addListener(tab => {
    followTraceSwitch(tab.pendingUrl || tab.url);
    if (tab.id !== undefined && (tab.pendingUrl || tab.url)?.startsWith(extensionOrigin))
      quietly('Could not track terminal tab', terminals.follow(tab.id, tab.pendingUrl || tab.url));
  });
  // tabs.onCreated.openerTabId is the tab strip's return target, often the foreground tab
  // when the agent acts in the background. Only the navigation names the actual source.
  chrome.webNavigation.onCreatedNavigationTarget.addListener(({sourceTabId, tabId}) => {
    quietly('A tab opened by an agent tab was not adopted', (async () => {
      const opener = await relay.attachedTo(sourceTabId);
      if (!opener || sourceTabId === tabId) return;
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      if (!tab || tab.id !== tabId) return;
      const targetId = await tasks.adopt(tab, opener);
      if (!targetId) return;
      const openerTab = await chrome.tabs.get(sourceTabId).catch(() => undefined);
      const openerGroup = openerTab?.groupId !== undefined && openerTab.groupId >= 0
        ? await chrome.tabGroups.get(openerTab.groupId).catch(() => undefined)
        : undefined;
      await direct['Aux.ensureTabInAiTabsGroup']!(
        {targetId, ...(openerGroup?.title ? {groupTitle: openerGroup.title} : {})},
        {isExplicit: false} as never,
      ).catch(failure => warn('An adopted agent tab was not grouped', failure));
    })());
  });
  chrome.tabs.onRemoved.addListener(tabId => {
    destination.delete(tabId);
    quietly('Could not close terminal tab', terminals.follow(tabId));
    quietly('Could not clear pending Side Chat prompt', lease.physical('chrome-session-remove', () => chrome.storage.session.remove(firstMessageKey(tabId))));
    quietly('Could not clear Side Chat', lease.physical('chrome-session-remove', () => chrome.storage.session.remove(panelTabKey(tabId))));
    quietly('Could not clear developer draft', developer.closed(tabId));
    tabGone(tabId);
    quietly('A closed tab was not recorded', (async () => {
      const [relayTarget, taskTargets] = await Promise.all([
        relay.targetOfTab(tabId).catch(() => undefined),
        tasks.closed(tabId).catch(failure => {
          warn('A closed task tab was not reported', failure);
          return [] as string[];
        }),
      ]);
      const known = [...new Set([...(relayTarget ? [relayTarget] : []), ...taskTargets])];
      if (known.length) preview.tabClosed(tabId, known);
      await tabs.removed(tabId, known);
    })());
  });
  chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
    // A prerender swap is still the same tab. This runs even while the panel is closed.
    quietly('Could not transfer Side Chat', (async () => {
      for (const key of [panelTabKey, firstMessageKey]) {
        const from = key(removedTabId), to = key(addedTabId);
        const saved = await chrome.storage.session.get([from, to]);
        if (!saved[from]) continue;
        if (!saved[to]) await lease.physical('chrome-session-set', () => chrome.storage.session.set({[to]: saved[from]}));
        await lease.physical('chrome-session-remove', () => chrome.storage.session.remove(from));
      }
    })());
    tabs.replaced(addedTabId, removedTabId);
    quietly('Could not transfer terminal tab', terminals.replace(addedTabId, removedTabId));
    tabGone(removedTabId);
  });
  chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
    if (change.status === 'complete') {
      teach.onTabUpdated(tabId, tab.url, tab);
      quietly('A page was not considered for since last visit', sinceVisit?.consider(tabId, tab.url));
      quietly('A page was not considered for neural filter', neuralFilter?.consider(tabId, tab.url, {force: true}));
    }
    if (change.url === undefined && change.status === undefined) return;
    followTraceSwitch(change.url);
    if (change.url !== undefined) {
      quietly('Could not update terminal tab', terminals.follow(tabId, change.url));
      quietly('A developer draft was not cleared', developer.navigated(tabId, change.url));
      quietly('A navigation was not cleared', translation.navigated(tabId, change.url));
      repro.tabNavigated(tabId, change.url, tab.title ?? '');
      quietly('An SPA navigation was not considered for neural filter', neuralFilter?.consider(tabId, change.url));
    }
    if (change.url !== undefined || change.status === 'loading') quietly('A selection was not cleared', selection.clear(tabId));
    if (change.status === 'complete' && tab.active) inFront(tabId);
  });
  chrome.tabs.onZoomChange.addListener(change => {
    void chrome.tabs.get(change.tabId).then(tab => (showsZoom(change, tab, extensionOrigin) ? sendToTab(change.tabId, {type: 'current-zoom-indicator:show', zoomFactor: change.newZoomFactor}) : undefined), () => {});
  });
  const refreshCollections = focusRefresher('Followed collections', async () => mutate('collections.refresh', {accountId: await daemon.accountId()}), now, warn);
  const refreshLiveFolders = focusRefresher('Live folders', async () => ((await experiments).liveFolders ? mutate('liveFolders.refresh', {accountId: await daemon.accountId(), stale: true}) : undefined), now, warn);
  chrome.windows.onFocusChanged.addListener(windowId => {
    if (windowId === chrome.windows.WINDOW_ID_NONE) return tabs.blurred();
    refreshCollections();
    refreshLiveFolders();
    void chrome.tabs.query({active: true, windowId}).then(([tab]) => (tab?.id === undefined ? undefined : tabs.activated(tab.id, tab.url ?? '')), () => {});
  });
  chrome.windows.onRemoved?.addListener(windowId => {
    contextEpoch++;
    windowGen++;
    inFlightWindows = undefined;
    windowCache.delete(windowId);
  });
  (chrome.windows as {onCreated?: {addListener(fn: (win: {id?: number; type?: string; incognito?: boolean}) => void): void}}).onCreated?.addListener(win => {
    windowGen++;
    inFlightWindows = undefined;
    if (win.id !== undefined) {
      windowCache.set(win.id, {
        ...(win.type !== undefined ? {type: win.type} : {}),
        ...(win.incognito !== undefined ? {incognito: win.incognito} : {}),
      });
    }
  });

  // ---- After the listeners: what a wake may need, cheapest first, none of it blocking an event

  const started = (async () => {
    // Batch the startup session-storage reads into one IPC; trace is applied first so a worker restarted mid-trial traces its first commands too.
    const startupSession = await chrome.storage.session.get(neuralFilter ? [TRACE_KEY, 'aux.neuralFilter.warmed'] : TRACE_KEY).catch((): Record<string, unknown> => ({}));
    trace.set(startupSession[TRACE_KEY]);
    // A debugger attachment outlives the worker; the socket that directed it did not, so its tasks are over.
    await Promise.all([
      tasks.closeAll(),
      relay.closeAll(),
      ownAttachments.read().then(tabIds =>
        Promise.all(tabIds.map(async tabId => {
          await ownDebug.detach(tabId).catch(() => {});
          // The pages that showed the picker as armed are told it is off.
          void chrome.runtime.sendMessage({type: 'aux-picker-state', tabId, phase: 'off'}).catch(() => {});
        })),
      ),
    ]);
    // Then the bridge first (section 2), beside the rest: the daemon can drive this profile as soon as it can,
    // and a menu, an alarm or the Remix setting that fails cannot hold it up.
    await Promise.all([
      bridge.ensure().catch(failure => warn('The extension bridge did not connect at start-up', messageOf(failure))),
      ensureAlarms(chrome.alarms, lease).catch(failure => warn('Alarms were not created', messageOf(failure))),
      menus.sync().catch(failure => warn('Context menus were not updated', messageOf(failure))),
      readDownloadNamesEnabled().catch(() => {}),
      remix.start().catch(failure => warn('Remix scripts were not registered', messageOf(failure))),
      neuralFilter && !startupSession['aux.neuralFilter.warmed']
        ? neuralFilter.warm()
            .then(async warmed => {
              if (warmed) {
                await lease.physical('chrome-session-set', () => chrome.storage.session.set({'aux.neuralFilter.warmed': true}));
              }
            })
            .catch(failure => warn('Neural filter state was not warmed', messageOf(failure)))
        : undefined,
      // The profile's own worker gives its blocker the first lists; a private window's never does.
      chrome.auxAdblock && !chrome.extension.inIncognitoContext
        ? giveFirstLists({adblock: chrome.auxAdblock, local: chrome.storage.local, lease, wait: ms => new Promise<void>(resolve => timer(resolve, ms))}).then(outcome => info(`first filter lists: ${outcome}`), failure => warn('The first filter lists were not added', messageOf(failure)))
        : undefined,
    ]);
  })().catch(failure => warn('Worker start-up did not finish', messageOf(failure)));

  return {bridge, lease, started, stop: () => bridge.stop()};
}

/** A profile Aux just made (a new Space's, or the first) starts on this build: What's new on New Tab is for the builds it
 * updates to, never the one it began on. Setup's own welcome does the same for the first profile; a record already there
 * is kept. */
async function startWhatsNew(chrome: WorkerChrome) {
  const build = buildOf(await chrome.auxBrowserPreferences.getBrowserVersion?.());
  if (build === undefined || (await chrome.storage.local.get(WHATS_NEW_KEY))[WHATS_NEW_KEY] !== undefined) return;
  await chrome.storage.local.set({[WHATS_NEW_KEY]: build});
}
