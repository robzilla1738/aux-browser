import {browserVisualHost} from '../visual/host.ts';
import {VisualHostContext} from '../visual/context.ts';
import '../../tokens/tokens.css';
import '../../kit/kit.css';
import '../view/chat.css';
import '../composer/view/composer.css';
import '../frame/frame.css';
import {lazy, Suspense, useMemo, useSyncExternalStore} from 'react';
import {createRoot} from 'react-dom/client';
import {ArrowUpRight, SquarePen, X} from 'lucide-react';
import {DictationContext} from '../composer/view/Dictation.tsx';
import {ChatQoLContext} from '../composer/qol-context.ts';
import {browserDictation} from '../composer/dictation-api.ts';
import {loadRichEditor, RichEditorContext} from '../composer/rich/context.ts';
import type {AuxChrome} from '../../platform/chrome.ts';
import {currentChatSpace} from '../../platform/document-space.ts';
import {browserBindingOf, pageBrowserBinding, type Binding, type BindingBrowser} from '../../platform/binding.ts';
import {createBridge} from '../../platform/bridge.ts';
import {createDaemon} from '../../platform/daemon.ts';
import {eventBus} from '../../platform/event-bus.ts';
import {slice} from '../../platform/slice.ts';
import {ChatFrame, chatKey} from '../frame/ChatFrame.tsx';
import {chatHost} from '../frame/hosts.ts';
import {chatFileActions, readChatFile} from '../../app/chat-files.ts';
import {FolderMenu, RunningServers, useChatFolder, useDevServers, type WorkspaceEnv} from '../../app/ChatFolder.tsx';
import type {PreviewItem} from '../view/subagents.ts';
import {startAttention} from '../session/attention.ts';
import {pageStream} from '../session/page-stream.ts';
import {claimFirstMessage, createDraftStore} from '../composer/draft-store.ts';
import type {Attachment} from '../messages.ts';
import {createChat, type Chat, type ComparedFailure} from '../session/store.ts';
import type {CompareHost} from '../compare/CompareView.tsx';

const CompareView = lazy(() => import('../compare/CompareView.tsx').then(module => ({default: module.CompareView})));
import type {ComparedChat} from '../compare/compare.ts';
import {panelTabOf, sourceTabOf, type PanelTabBrowser} from './panel-tab.ts';
import {failureText, whenReachable} from '../session/reach.ts';
import {ErrorBoundary, Toasts} from '../../settings/kit/Kit.tsx';
import {createToaster} from '../../settings/toasts.ts';
import {panelConversations, workflowChat, type Conversation, type Destination} from './panel-conversations.ts';
import {TASK_TABS_KEY} from '../../platform/panel-state.ts';
import {firstMessages} from './first-message.ts';
import {ChatProblem, PanelStarting} from './PanelStarting.tsx';
import {createRoutineChat} from '../../settings/pages/routine-chat.ts';
import {AgentTitle, type AgentCalls} from '../agent/AgentSheet.tsx';
import type {Agent} from '../../settings/pages/agent.ts';
import type {Routine} from '../../settings/pages/routines.ts';
import type {ChatItem} from '../../app/chat-row.ts';
import {t} from '../../strings/t.ts';
import {applyDocumentDirection} from '../../strings/dir.ts';
import {pageMentions} from '../composer/mentions.ts';
import {auxAddress} from '../../platform/pages.ts';
import {AudioBrainChatChip} from '../../audio-brain/PanelAudioBrainControls.tsx';
const loadAudioBrainSurface = () => import('../../audio-brain/PanelAudioBrain.tsx');
const AudioBrainPanelSurface = lazy(() => loadAudioBrainSurface().then(module => ({default: module.AudioBrainPanelSurface})));
import {serveChatActions} from '../keys/serve.ts';
const PanelChanges = lazy(() => import('../code/PanelChanges.tsx').then(module => ({default: module.PanelChanges})));
import type {ChatOpening} from '../../app/chat-row.ts';

declare const chrome: AuxChrome;

applyDocumentDirection();

const address = new URL(location.href);
const isPanel = address.searchParams.get('frame') === 'panel';
const daemon = createDaemon(chrome);
const browserBinding = (binding: Binding) => pageBrowserBinding(chrome as unknown as BindingBrowser, binding, 'panel-window');
const bridge = createBridge(daemon, chrome.extension.inIncognitoContext ? 'incognito' : 'default');
const workspaceEnv = (notify: (message: string) => void): WorkspaceEnv => ({daemon, account: async () => (await daemon.binding()).accountId, bridge, subscribe: eventBus(daemon),
  fail: notify, openPage: address => void (chrome as unknown as {tabs: {create(tab: {url: string}): Promise<unknown>}}).tabs.create({url: address})});
/** The header keeps its room for the title: only the folder's button follows it. */
function PanelFolder({chat}: {chat: Chat}) {
  const session = useSyncExternalStore(chat.session.subscribe, chat.session.get);
  const env = useMemo(() => workspaceEnv(message => chat.notify(message)), [chat]);
  const folder = useChatFolder(env, session?.projectId ? undefined : session?.id);
  if (!session || !folder) return null;
  return <FolderMenu env={env} sessionId={session.id} title={session.title || ''} folder={folder} look="icon"
    isBusy={session.status === 'running' || session.status === 'suspended'} onMoved={() => void chat.refresh()} />;
}
/** The servers the agent started, on a line over the composer. */
/** A coding chat's changes over the composer; they and the chat's code actions open its full page at their place. */
function PanelCode({chat}: {chat: Chat}) {
  const session = useSyncExternalStore(chat.session.subscribe, chat.session.get);
  if (!session || boundAccountId === undefined) return null;
  return (
    <Suspense fallback={null}>
      <PanelChanges daemon={daemon} accountId={boundAccountId} sessionId={session.id} isBusy={session.status === 'running' || session.status === 'suspended'}
        subscribe={eventBus(daemon)} onOpen={action => openFull(session.id, action)} />
    </Suspense>
  );
}
function PanelServers({chat}: {chat: Chat}) {
  const session = useSyncExternalStore(chat.session.subscribe, chat.session.get);
  const env = useMemo(() => workspaceEnv(message => chat.notify(message)), [chat]);
  const isBusy = session?.status === 'running' || session?.status === 'suspended';
  const {servers, reread} = useDevServers(env, session?.id, isBusy);
  return session ? <RunningServers env={env} sessionId={session.id} servers={servers} onStopped={reread} /> : null;
}

const storage = (place: 'sessionStorage' | 'localStorage') => {
  try {
    return window[place];
  } catch {
    return undefined;
  }
};
const conversations = panelConversations(chrome.storage.session, chrome.extension.inIncognitoContext);
let conversation: Conversation | undefined;
const drafts = createDraftStore({sessionFor: conversations.sessionFor, session: storage('sessionStorage') ?? {getItem: () => null, setItem() {}, removeItem() {}}, local: storage('localStorage')}, {later: (run, ms) => setTimeout(run, ms), cancel: handle => clearTimeout(handle as number)});
addEventListener('pagehide', drafts.flushAll);
addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && drafts.flushAll());
addEventListener('beforeunload', event => (drafts.hasUnsavedDraft() || conversations.hasUnsavedDraft()) && event.preventDefault());

const show = (sessionId: string | undefined) => {
  if (sessionId) address.searchParams.set('sessionId', sessionId);
  else address.searchParams.delete('sessionId');
  address.searchParams.delete('compare');
  history.replaceState({panel: true}, '', address);
  attention.update();
};

/** The compare group the panel shows in place of a chat, and what could not start when it was sent. */
let compared: {groupId: string; failed: readonly ComparedFailure[]} | undefined = address.searchParams.get('compare') ? {groupId: address.searchParams.get('compare')!, failed: []} : undefined;
// Which chat the panel shows, for the daemon's attention map: none while it shows a compare group.
const attention = startAttention(daemon, () => (compared ? undefined : address.searchParams.get('sessionId') ?? undefined));
function showCompare(groupId: string, failed: readonly ComparedFailure[] = []) {
  conversation?.select({groupId});
  address.searchParams.delete('sessionId');
  address.searchParams.set('compare', groupId);
  history.replaceState({panel: true}, '', address);
  compared = {groupId, failed};
  attention.update();
  draw();
}

/** A store for one of the compared chats: its column reads it and its stream, and sends nothing. */
const column = (sessionId: string) => {
  const opened = createChat({sessionId, pagedTranscript: true, source: 'sidepanel', daemon, subscribe: eventBus(daemon), openStream: pageStream(daemon), now: Date.now, later: (run, ms) => setTimeout(run, ms), onCreated() {}});
  void opened.open();
  return opened;
};
let boundAccountId: number | undefined;
const accountOf = async () => (await daemon.binding()).accountId;
const openSettings = (path: string) => void accountOf().then(accountId => openTab(auxAddress(`/u/${accountId}/settings/${path}`)));
const settingsHref = (path: string) => auxAddress(`/u/${boundAccountId ?? 0}/settings/${path}`);
const panelSubagents = {
  previews: async (sessionIds: readonly string[]) => ((await daemon.query('sessions.listPreviewItems', {accountId: await accountOf(), limit: Math.max(sessionIds.length, 1), order: 'desc', parent: 'all', sessionIds})) ?? []) as PreviewItem[],
  liveToolCalls: async (sessionId: string) => daemon.query('sessions.liveToolCalls', {accountId: await accountOf(), sessionId}),
  open: (sessionId: string) => openChat(sessionId),
};
const compareHost: CompareHost = {
  read: async () => ((await daemon.query('sessions.compareGroup', {accountId: await accountOf(), groupId: compared!.groupId})) ?? []) as ComparedChat[],
  openedChat: column,
  openChat: sessionId => openChat(sessionId),
  archive: async chatIds => {
    for (const sessionId of chatIds) await daemon.mutate('sessions.archive', {accountId: await accountOf(), sessionId});
  },
  subscribe: eventBus(daemon),
  openSettings,
  settingsHref,
  subagents: panelSubagents,
};
/** A chat's way back to the group it was sent in. */
const compareLink = {
  count: async (groupId: string) => (((await daemon.query('sessions.compareGroup', {accountId: await accountOf(), groupId})) ?? []) as unknown[]).length,
  open: (groupId: string) => showCompare(groupId),
};

function open(sessionId: string | undefined, tab: Conversation) {
  const initial = tab.saved.chosen;
  const windowId = panelWindowId;
  const remember = (destination: Destination) => {
    // Creation may finish after a tab switch. Never overwrite a later manual choice.
    if (tab.saved.chosen === initial) tab.select(destination);
  };
  const opened = createChat({
    pagedTranscript: true,
    sessionId,
    source: 'sidepanel',
    onCompared: (groupId, failed) => {
      if (opened === chat) showCompare(groupId, failed);
      else remember({groupId});
    },
    daemon,
    subscribe: eventBus(daemon),
    browserBinding: async binding => browserBindingOf(binding, chrome.extension.inIncognitoContext,
      {id: tab.tabId, windowId}, await chrome.debugger?.getTargets() ?? []),
    drafts,
    draftScope: tab.saved.scope,
    ...(storage('sessionStorage') ? {claimFirstMessage: (id: string) => claimFirstMessage(storage('sessionStorage')!, id, Date.now(), crypto.randomUUID())} : {}),
    openStream: pageStream(daemon),
    now: Date.now,
    later: (run, ms) => setTimeout(run, ms),
    onDeleted: () => {
      if (chat === opened) switchTo(undefined);
    },
    onCreated: sessionId => {
      remember({sessionId});
      if (opened === chat) show(sessionId);
    },
    followed: () => Promise.race([followIn(opened), new Promise(resolve => setTimeout(resolve, 1500))]),
  });
  void opened.open();
  return opened;
}

let chat: Chat | undefined;
/** The panel's toasts with a button: a file that runs code offers Open Anyway here, as on the chat's full page. */
const toaster = createToaster();
/** The files a turn made, as their cards (9.6): the panel has no file tabs, so one opens on this Mac. */
const files = chatFileActions(
  {daemon, accountId: async () => (await daemon.binding()).accountId, copy: text => navigator.clipboard.writeText(text), readFile: readChatFile(daemon), toast: (_kind, title) => chat?.notify(title),
    offer: (title, action) => toaster.show({kind: 'warning', title, action})},
  () => chat?.session.get()?.id ?? '',
);
const mentions = pageMentions(bridge, daemon, () => chat?.session.get()?.id);

type Port = {onMessage: {addListener(listener: (message: {type?: string; tabId?: number; selection?: Record<string, unknown> | null}) => void): void}};
type PanelChrome = {
  runtime: {connect(info: {name: string}): Port; sendMessage(message: object): Promise<{selection?: Record<string, unknown> | null} | undefined>};
  storage: {onChanged?: {addListener(listener: (changes: Record<string, unknown>, area: string) => void): void}};
  tabs: {
    onActivated?: {addListener(listener: (info: {windowId: number; tabId: number}) => void): void};
    onRemoved?: {addListener(listener: (tabId: number) => void): void};
    onDetached?: {addListener(listener: (tabId: number, info: {oldWindowId: number}) => void): void};
    onReplaced?: {addListener(listener: (added: number, removed: number) => void): void};
    onUpdated?: {addListener(listener: (tabId: number, change: {url?: string; title?: string; status?: string}) => void): void}};
};

/** The tab beside the panel, whose page and selection the panel follows. */
let besideTabId: number | undefined;
// Only explicit inline intents should take over the conversation. A recording
// started in Meeting Brain keeps the return chip without displacing chat.
const audioBrainModeByTab = new Map<number, boolean>();
const audioBrainDetails = new Map<number, {mode: 'live' | 'library'; sessionId: string | null}>();
let audioBrainSubmode: 'live' | 'library' = 'live';
let audioBrainSessionId: string | null = null;
let audioBrainAskSignal = 0;
let besideAudioState: {status: 'idle' | 'recording' | 'paused'; sessionId: string | null; title: string} = {status: 'idle', sessionId: null, title: ''};

function isShowingAudioBrain(): boolean {
  if (besideTabId === undefined) return audioBrainSubmode === 'library' && audioBrainModeByTab.get(-1) === true;
  return audioBrainModeByTab.get(besideTabId) === true;
}

function enterAudioBrain(submode: 'live' | 'library' = 'live', sessionId?: string | null, focusAsk = false) {
  const key = besideTabId ?? -1;
  audioBrainModeByTab.set(key, true);
  audioBrainSubmode = submode;
  if (sessionId !== undefined) audioBrainSessionId = sessionId;
  audioBrainDetails.set(key, {mode: submode, sessionId: audioBrainSessionId});
  if (focusAsk) audioBrainAskSignal += 1;
  draw();
}

function exitAudioBrain() {
  const key = besideTabId ?? -1;
  audioBrainModeByTab.set(key, false);
  draw();
}

async function syncAudioBrainForBesideTab() {
  const tabId = besideTabId;
  if (tabId === undefined) {
    if (besideAudioState.status !== 'idle' || besideAudioState.sessionId !== null || besideAudioState.title !== '') {
      besideAudioState = {status: 'idle', sessionId: null, title: ''};
      draw();
    }
    return;
  }
  const reply = await (chrome as unknown as PanelChrome).runtime.sendMessage({type: 'audio-brain:get-tab-context', tabId}).catch(() => null) as {
    spaceId?: string;
    status?: 'idle' | 'recording' | 'paused';
    activeSessionId?: string | null;
    meetingHint?: {suggestedTitle?: string; calendarEvent?: {title?: string}} | null;
  } | null;
  if (tabId !== besideTabId || reply?.spaceId !== currentChatSpace()?.spaceId) return;
  const status = reply?.status === 'recording' || reply?.status === 'paused' ? reply.status : 'idle';
  const sessionId = typeof reply?.activeSessionId === 'string' ? reply.activeSessionId : null;
  const title = reply?.meetingHint?.calendarEvent?.title || reply?.meetingHint?.suggestedTitle || t('Transcribe & Record');
  const changed =
    besideAudioState.status !== status ||
    besideAudioState.sessionId !== sessionId ||
    besideAudioState.title !== title;
  besideAudioState = {status, sessionId, title};
  if (sessionId) audioBrainSessionId = sessionId;
  if (changed) draw();
}

function connectAudioBrainEvents() {
  const browser = chrome as unknown as PanelChrome;
  const spaceId = currentChatSpace()?.spaceId;
  const applyIntent = (intent: {spaceId?: string; mode?: 'live' | 'library' | 'ask-aux'; sessionId?: string; tabId?: number} | null | undefined) => {
    if (!intent?.mode || intent.spaceId !== spaceId) return;
    if (typeof intent.tabId === 'number') {
      audioBrainModeByTab.set(intent.tabId, true);
      if (intent.tabId !== besideTabId) {
        audioBrainDetails.set(intent.tabId, {mode: intent.mode === 'library' ? 'library' : 'live', sessionId: intent.sessionId ?? null});
        return;
      }
    }
    if (intent.mode === 'library') {
      enterAudioBrain('library', intent.sessionId ?? null, false);
    } else if (intent.mode === 'ask-aux') {
      enterAudioBrain('live', intent.sessionId ?? null, true);
    } else {
      enterAudioBrain('live', intent.sessionId ?? null, false);
    }
  };
  void browser.runtime.sendMessage({type: 'audio-brain:take-intent', spaceId}).then(reply => {
    const intent = (reply as {intent?: {mode?: 'live' | 'library' | 'ask-aux'; sessionId?: string; tabId?: number} | null} | undefined)?.intent;
    applyIntent(intent);
  }).catch(() => undefined);
  browser.runtime.connect({name: 'audio-brain:subscribe'}).onMessage.addListener(msg => {
    const raw = msg as Record<string, unknown>;
    if (raw.spaceId && raw.spaceId !== spaceId) return;
    if (raw.type === 'audio-brain:intent') {
      applyIntent(raw.intent as {mode?: 'live' | 'library' | 'ask-aux'; sessionId?: string; tabId?: number});
    } else if (raw.type === 'audio-brain:state') {
      if (typeof raw.tabId === 'number' && raw.tabId === besideTabId) {
        void syncAudioBrainForBesideTab();
      }
    }
  });
}

/** A page selection as the worker keeps it, attached as it came (its tab id is the worker's, not the attachment's). */
const selectionOf = (kept: Record<string, unknown> | null | undefined): Attachment | undefined => {
  if (!kept || typeof kept.id !== 'string') return undefined;
  const {tabId, ...selection} = kept;
  // Its page goes with it: the tab it was made on, with the reference the panel holds for it (a text or an area alike).
  return {...selection, ...(tabId === besideTabId && besideTab ? {sourceTab: sourceTabOf(besideTab, besideTabId)} : {})} as Attachment;
};

let besideTab: Attachment | undefined;
let capture = 0;
async function followIn(into: Chat) {
  if (into !== chat) return;
  const mine = ++capture;
  const current = () => mine === capture && into === chat;
  try {
    const {tab, attachment} = await panelTabOf(chrome as unknown as PanelTabBrowser);
    if (!current() || tab?.id !== besideTabId || tab?.windowId !== panelWindowId) return;
    besideTab = attachment;
    into.followTab(attachment);
    const reply = await (chrome as unknown as PanelChrome).runtime.sendMessage({type: 'page-selection-context:get', tabId: besideTabId});
    if (current()) into.followSelection(selectionOf(reply?.selection));
  } catch {
    // A protected page can lack a reference. Never reuse the preceding page's capability.
    if (current() && besideTab === undefined) into.followTab(undefined);
  }
}

// Keep a submission alive through its acknowledgment, including a first prompt
// that opens a workflow tab before its new session id reaches the panel.
const submitting = new Map<Conversation, Chat>();
function leave() {
  const outgoing = chat, tab = conversation;
  chat = undefined;
  if (!outgoing) return;
  drafts.flushAll();
  if (!tab || !outgoing.hasPendingWork()) return outgoing.close();
  if (submitting.get(tab) === outgoing) return;
  submitting.set(tab, outgoing);
  const stop = outgoing.composer.subscribe(() => {
    if (outgoing.hasPendingWork()) return;
    stop();
    if (submitting.get(tab) === outgoing) submitting.delete(tab);
    if (chat !== outgoing) {
      drafts.flushAll();
      outgoing.close();
    }
  });
}

// The worker owns a submitted prompt. Keep unsubmitted startup text with
// its originating tab until that tab's composer can accept it.
const startupDrafts = new Map<number, string>();
let startupTab: number | undefined;
let activation = 0;
let startup = 0;
let audioConnected = false;
let previousSession: string | undefined;
const fromAddress = (): Destination | undefined => {
  if (history.state?.panel) return;
  const sessionId = address.searchParams.get('sessionId');
  return compared ? {groupId: compared.groupId} : sessionId ? {sessionId} : undefined;
};
let requested = fromAddress();
async function activate() {
  const turn = ++activation;
  const [active] = await chrome.tabs.query({active: true, currentWindow: true});
  if (turn !== activation || active?.id === undefined || (panelWindowId !== undefined && active.windowId !== panelWindowId)) return;
  panelWindowId = active.windowId;
  startupTab = active.id;
  if (!chat || isStarting) draw();
  const binding = await daemon.binding();
  if (turn !== activation) return;
  const tab = await conversations.get(active.id, binding, () => turn === activation);
  if (turn !== activation || !tab) return;
  if (tab === conversation && chat) return void followIn(chat);
  previousSession = chat?.session.get()?.id;
  boundAccountId = binding.accountId;
  leave();
  conversation = tab;
  besideTabId = active.id;
  besideTab = undefined;
  besideAudioState = {status: 'idle', sessionId: null, title: ''};
  const recording = audioBrainDetails.get(active.id);
  audioBrainSubmode = recording?.mode ?? 'live';
  audioBrainSessionId = recording?.sessionId ?? null;
  if (requested) tab.select(requested);
  requested = undefined;

  const choice = tab.saved.chosen;
  const sessionId = choice && 'sessionId' in choice ? choice.sessionId : undefined;
  compared = undefined;
  chat = submitting.get(tab) ?? open(sessionId, tab);
  if (!isStarting) restoreStartupText(chat, active.id);
  if (choice && 'groupId' in choice) showCompare(choice.groupId);
  else show(sessionId);
  draw();
  void followIn(chat);
  void syncAudioBrainForBesideTab();
  void inheritWorkflow();
  if (agent) deliverFirstMessage(chat, sessionId);
}

// The worker may learn ownership after Chromium's activation event. An explicit
// selection (including New Chat), typed draft or ongoing send always wins.
async function inheritWorkflow() {
  const tab = conversation, opened = chat;
  if (!tab || !opened || boundAccountId === undefined) return;
  const untouched = () => tab === conversation && !tab.saved.chosen && opened === chat && !opened.hasStashableDraft()
    && opened.composer.get().sender.phase === 'idle' && !opened.composer.get().reading && !opened.composer.get().uploading.length;
  if (!untouched()) return;
  const sessionId = await workflowChat(chrome, daemon, boundAccountId, tab.tabId, previousSession).catch(() => undefined);
  if (sessionId && untouched()) switchTo(sessionId);
}

function followBeside() {
  const browser = chrome as unknown as PanelChrome;
  const follow = () => void activate().catch(() => {});
  browser.runtime.connect({name: 'page-selection-context:subscribe'}).onMessage.addListener(message => {
    if (message.type === 'page-selection-context:event' && message.tabId === besideTabId) chat?.followSelection(selectionOf(message.selection));
  });
  browser.tabs.onActivated?.addListener(({windowId}) => {
    if (panelWindowId === undefined || panelWindowId === windowId) follow();
  });
  browser.tabs.onUpdated?.addListener((tabId, change) => {
    if (tabId === besideTabId && chat && (change.url || change.title || change.status === 'complete')) void followIn(chat);
  });
  const forget = (tabId: number) => {
    startupDrafts.delete(tabId);
    conversations.forget(tabId);
    audioBrainModeByTab.delete(tabId);
    audioBrainDetails.delete(tabId);
    if (tabId === besideTabId) follow();
  };
  browser.tabs.onRemoved?.addListener(forget);
  browser.tabs.onDetached?.addListener((tabId, {oldWindowId}) => {
    if (oldWindowId === panelWindowId) {
      drafts.flushAll();
      forget(tabId);
    }
  });
  browser.tabs.onReplaced?.addListener((added, removed) => {
    conversations.replace(added, removed);
    const text = startupDrafts.get(removed);
    if (text) startupDrafts.set(added, text);
    startupDrafts.delete(removed);
    if (startupTab === removed) startupTab = added;
    const mode = audioBrainModeByTab.get(removed);
    if (mode !== undefined) audioBrainModeByTab.set(added, mode);
    audioBrainModeByTab.delete(removed);
    const recording = audioBrainDetails.get(removed);
    if (recording) audioBrainDetails.set(added, recording);
    audioBrainDetails.delete(removed);
    if (besideTabId === removed) {
      besideTabId = added;
      follow();
    }
  });
  browser.storage.onChanged?.addListener((changes, area) => {
    if (area === 'session' && TASK_TABS_KEY in changes) void inheritWorkflow();
  });
  eventBus(daemon)(['session:tabs-updated'], inheritWorkflow, inheritWorkflow);
  daemon.onBindingChanged?.(() => {
    requested = undefined;
    leave();
    conversation = undefined;
    boundAccountId = undefined;
    projects = undefined;
    agent = undefined;
    startupDrafts.clear();
    startupTab = undefined;
    audioBrainModeByTab.clear();
    audioBrainDetails.clear();
    void startPanel(true);
  });
}

const panelChrome = chrome as unknown as {runtime: {sendMessage(message: object): Promise<{ok?: boolean; text?: string} | undefined>}; windows: {getCurrent(): Promise<{id?: number}>}; sidePanel: {close(options: {windowId: number}): Promise<void>}};
// ⌘K in this window, over a page that is no chat of its own, acts on the panel's chat (chat/keys/serve.ts).
let panelWindowId: number | undefined;
void panelChrome.windows.getCurrent().then(browserWindow => void (panelWindowId = browserWindow.id), () => {});
serveChatActions({chatId: () => chat?.session.get()?.id, title: () => chat?.session.get()?.title ?? '', windowId: () => panelWindowId});
const firstMessage = firstMessages({
  send: message => panelChrome.runtime.sendMessage({...message, spaceId: currentChatSpace()?.spaceId}),
  windowId: async () => (await panelChrome.windows.getCurrent()).id,
  queue: async (sessionId, prompt) => daemon.mutate('sessions.queue', {accountId: (await daemon.binding()).accountId, sessionId, prompt}),
});

let agent: ReturnType<typeof slice<Agent>> | undefined;
const accountInput = async () => ({accountId: (await daemon.binding()).accountId});
const agentCalls: AgentCalls = {
  readInstructions: async () => ((await daemon.query('settings.readContextFile', {...await accountInput(), fileName: 'AGENTS.md'})) as {content: string}).content,
  writeInstructions: async content => daemon.mutate('settings.writeContextFile', {...await accountInput(), fileName: 'AGENTS.md', content}),
  setDefault: async (key, value) => daemon.mutate('settings.set', {...await accountInput(), key, value}),
  routines: async () => (await daemon.query('routines.list', await accountInput())) as Routine[],
  startRoutineChat: async () => {await openTab(await createRoutineChat({daemon, browserBinding, localStorage: storage('localStorage')}));},
  setRoutineStatus: async (routine, status) => daemon.mutate('routines.update', {...await accountInput(), routineId: routine.id, revision: routine.revision ?? null, status}),
  openSettings: path => void daemon.binding().then(({accountId}) => openTab(auxAddress(`/u/${accountId}/settings/${path}`))),
};

/** The daemon did not answer the panel's first ask: the starting field shows until it does (3.6). */
let isStarting = false;
/** The daemon answered, and not with the agent (a changed or revoked account): said, with Retry, in place of the chat. */
let startFailure: string | undefined;

/** The account's Projects, which a new chat's composer offers; read once the agent answers. */
let projects: {id: string; name: string}[] | undefined;
const readProjects = async (whenStarted: number) => {
  const list = (await daemon.query('projects.list', {accountId: (await daemon.binding()).accountId}).catch(() => [])) as {id: string; name: string; archivedAt?: string | null}[];
  if (whenStarted !== startup) return;
  projects = (Array.isArray(list) ? list : []).filter(project => !project.archivedAt).map(({id, name}) => ({id, name}));
  draw();
};
const recentChats = async (limit: number) => (await daemon.query('sessions.listPreviewItems', {accountId: (await daemon.binding()).accountId, limit, order: 'desc'})) as ChatItem[];

/** The panel: its chat at once, the starting field if the agent does not answer, and any message typed meanwhile once it does. */
async function startPanel(isRetry = false) {
  // The tab and the agent load independently. A late answer cannot repaint another account.
  const whenStarted = ++startup;
  if (!isRetry) followBeside();
  startFailure = undefined;
  const initial = activate().catch(() => {});
  draw();
  let record: Agent;
  try {
    // Asked again only while the daemon does not answer; what it answers instead of the agent is shown.
    record = await whenReachable(async () => (await daemon.query('settings.agentGet', {accountId: await accountOf()})) as Agent, (run, ms) => setTimeout(run, ms), () => (whenStarted !== startup || isStarting ? undefined : ((isStarting = true), draw())));
  } catch (failure) {
    if (whenStarted !== startup) return;
    isStarting = false;
    startFailure = failureText(failure);
    return draw();
  }
  await initial;
  if (whenStarted !== startup) return;
  agent = slice(record);
  isStarting = false;
  if (!chat) await activate().catch(() => {});
  if (whenStarted !== startup) return;
  if (chat && besideTabId !== undefined) restoreStartupText(chat, besideTabId);
  if (!audioConnected) {
    audioConnected = true;
    connectAudioBrainEvents();
  }
  draw();
  if (chat) {
    deliverFirstMessage(chat, address.searchParams.get('sessionId') ?? undefined);
    void inheritWorkflow();
  }
  if (!chrome.extension.inIncognitoContext) void readProjects(whenStarted);
}

/** Another chat in this page: a new one or an existing parent. */
function switchTo(sessionId: string | undefined) {
  if (!conversation) return;
  compared = undefined;
  leave();
  submitting.delete(conversation);
  conversation.select(sessionId ? {sessionId} : {newChat: true});
  show(sessionId);
  const opened = (chat = open(sessionId, conversation));
  void followIn(opened);
  draw();
  deliverFirstMessage(opened, sessionId);
}

function restoreStartupText(opened: Chat, tabId: number) {
  const pending = startupDrafts.get(tabId);
  if (!pending) return;
  startupDrafts.delete(tabId);
  const existing = opened.composer.get().input.text;
  opened.typed(existing ? existing + '\n' + pending : pending);
}

function deliverFirstMessage(opened: Chat, sessionId?: string) {
  void firstMessage.deliver(opened, sessionId, besideTabId, () => opened === chat);
}
const dictation = browserDictation((chrome as unknown as {auxBrowserPreferences?: Record<string, unknown>}).auxBrowserPreferences);
const root = createRoot(document.getElementById('root')!);
// Visual blocks read the chat's pictures from the daemon and open their links beside this tab.
const visualHost = browserVisualHost(chrome, daemon);

/** One of the extension's own pages in a new tab. */
const openTab = (page: string) => (chrome as unknown as {tabs: {create(tab: {url: string}): Promise<unknown>}}).tabs.create({url: chrome.runtime.getURL(page)});
const closePanel = () => panelChrome.windows.getCurrent().then(browserWindow => (browserWindow.id === undefined ? undefined : panelChrome.sidePanel.close({windowId: browserWindow.id})));
const openFull = (sessionId: string, action?: ChatOpening) =>
  void accountOf().then(accountId => openTab(auxAddress(`/u/${accountId}/tasks/${encodeURIComponent(sessionId)}${action ? `?action=${action}` : ''}`))).then(closePanel);
/**
 * Another chat, from the panel's menus, links, sub-agents or a comparison: a coding chat (its folder a git repository,
 * or one that is gone: where the Code card shows) opens in its full page with its changes beside it; any other here.
 */
async function openChat(sessionId: string) {
  const origin = chat;
  const status = (await daemon.query('code.status', {accountId: await accountOf(), sessionId}).catch(() => undefined)) as {repo?: boolean; missing?: unknown} | undefined;
  if (origin !== chat) return;
  if (status?.repo || status?.missing) openFull(sessionId);
  else switchTo(sessionId);
}

/** A part of the page that throws while it draws leaves this, not a blank page. */
const broken = (reload: () => void) => <ChatProblem text={t('Reload this page to try again.')} action={t('Reload')} onAct={reload} />;

function draw() {
  const current = chat, origin = conversation;
  if (startFailure !== undefined) return root.render(<ChatProblem text={startFailure} action={t('Retry')} onAct={() => void startPanel(true)} />);
  if (!current || isStarting) {
    const id = startupTab, generation = startup;
    if (id === undefined) return root.render(<div className="chat-starting" role="status">{t('Getting your agent ready…')}</div>);
    return root.render(<PanelStarting key={id} initial={startupDrafts.get(id)}
      onEdit={text => startupDrafts.set(id, text)}
      onSave={async text => {
        startupDrafts.delete(id);
        const saved = await firstMessage.save(text, id);
        if (!saved && startup === generation && !startupDrafts.has(id)) {
          startupDrafts.set(id, text);
          if (chat && besideTabId === id && !isStarting) restoreStartupText(chat, id);
        }
        return saved;
      }} />);
  }
  const iconButton = 'kit-button kit-button--ghost kit-button--icon-sm kit-button--pill';
  if (compared)
    return root.render(
      <ErrorBoundary fallback={broken}>
        <VisualHostContext value={visualHost}>
          <Suspense fallback={null}>
            <CompareView
              key={compared.groupId}
              host={compareHost}
              failures={compared.failed}
              end={
                <div className="chat-frame__buttons">
                  <button type="button" className={iconButton} aria-label={t('New session')} title={t('New chat')} onClick={() => switchTo(undefined)}>
                    <SquarePen size={16} strokeWidth={1.75} aria-hidden />
                  </button>
                  <button type="button" className={iconButton} aria-label={t('Open full view')} title={t('Open full view')} onClick={() => void daemon.binding().then(({accountId}) => openTab(`aux-app.html#/u/${accountId}/compare/${encodeURIComponent(compared!.groupId)}`).then(closePanel))}>
                    <ArrowUpRight size={16} strokeWidth={1.75} aria-hidden />
                  </button>
                  <button type="button" className={iconButton} aria-label={t('Close side panel')} title={t('Close side panel')} onClick={() => void closePanel()}>
                    <X size={16} strokeWidth={1.75} aria-hidden />
                  </button>
                </div>
              }
            />
          </Suspense>
        </VisualHostContext>
      </ErrorBoundary>,
    );
  if (isShowingAudioBrain()) {
    return root.render(
      <ErrorBoundary fallback={broken}>
        <Suspense fallback={null}>
          <AudioBrainPanelSurface
            key={origin?.saved.scope}
            daemon={daemon}
            activeTabId={besideTabId}
            initialSubmode={audioBrainSubmode}
            initialSessionId={audioBrainSessionId}
            focusAskSignal={audioBrainAskSignal}
            onSwitchToChat={exitAudioBrain}
            onOpenChatSession={sessionId => {
              if (origin !== conversation) {
                if (origin) {
                  origin.select({sessionId});
                  audioBrainModeByTab.set(origin.tabId, false);
                }
                return;
              }
              if (current !== chat) return;
              exitAudioBrain();
              switchTo(sessionId);
            }}
            onOpenFullView={sessionId =>
              void daemon.binding().then(({accountId}) =>
                openTab(auxAddress(`/u/${accountId}/audio-brain${sessionId ? `/${encodeURIComponent(sessionId)}` : ''}`)).then(closePanel),
              )
            }
            onOpenSettings={openSettings}
            onOpenUrl={url => void (chrome as unknown as {tabs: {create(tab: {url: string}): Promise<unknown>}}).tabs.create({url})}
            onClosePanel={() => void closePanel()}
            onNotify={title => toaster.show({kind: 'success', title})}
          />
        </Suspense>
        <Toasts toaster={toaster} />
      </ErrorBoundary>,
    );
  }
  root.render(
    <ErrorBoundary fallback={broken}>
    <RichEditorContext value={loadRichEditor}>
      <ChatQoLContext value={{daemon, openSettings, ...(boundAccountId !== undefined ? {accountId: boundAccountId} : {})}}>
      <DictationContext value={dictation}>
      <VisualHostContext value={visualHost}>
      <ChatFrame
      key={chatKey(current)}
      chat={current}
      frame="panel"

      mentions={mentions}
      host={chatHost('panel', {
        newChat: () => switchTo(undefined),
        pickFolder: () => bridge('Aux.pickDirectory', {prompt: t('Attach a folder to this chat')}) as Promise<{status?: string; path?: string}>,
        openChat,
        // A sub-agent opens as its own chat here: this panel has no side panel of its own (6.3).
        subagents: panelSubagents,
        openSettings,
        files,
        openFullView: opening => void (current.session.get() ? openFull(current.session.get()!.id, opening) : undefined),
        ...(agent ? {headerStart: <AgentTitle chat={current} calls={agentCalls} />} : {}),
        close: () => void closePanel(),
        openSwarm: (swarmId: string) => void daemon.binding().then(({accountId}) => openTab(auxAddress(`/u/${accountId}/swarm/${encodeURIComponent(swarmId)}`)).then(closePanel)),
        headerAside: <PanelFolder chat={current} />,
        composerTop: (
          <>
            {besideAudioState.status !== 'idle' ? (
              <AudioBrainChatChip
                title={besideAudioState.title}
                paused={besideAudioState.status === 'paused'}
                onReturnToLive={() => enterAudioBrain('live', besideAudioState.sessionId)}
                onPreload={() => void loadAudioBrainSurface()}
              />
            ) : null}
            <PanelCode chat={current} />
            <PanelServers chat={current} />
          </>
        ),
        recentChats,
        compare: compareLink,
        ...(projects?.length ? {projects} : {}),
      })}
    />
      <Toasts toaster={toaster} />
      </VisualHostContext>
      </DictationContext>
      </ChatQoLContext>
    </RichEditorContext>
    </ErrorBoundary>,
  );
}
/** The chat's full page in the app, in place of this one; an answer that is not an account is said, with Retry. */
async function toFullPage() {
  try {
    const {accountId} = await whenReachable(() => daemon.binding(), (run, ms) => setTimeout(run, ms));
    const sessionId = address.searchParams.get('sessionId');
    location.replace(chrome.runtime.getURL(`aux-app.html#/u/${accountId}/tasks/${sessionId ? encodeURIComponent(sessionId) : 'new'}`));
  } catch (failure) {
    root.render(<ChatProblem text={failureText(failure)} action={t('Retry')} onAct={() => void toFullPage()} />);
  }
}
if (isPanel) void startPanel();
else void toFullPage();
