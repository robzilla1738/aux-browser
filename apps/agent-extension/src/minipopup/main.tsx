import {ChatQoLContext} from '../chat/composer/qol-context.ts';
import {VisualHostContext, type VisualHost} from '../chat/visual/context.ts';
import '../tokens/tokens.css';
import '../kit/kit.css';
import './popup.css';
import './menu-window.css';
import {createRoot} from 'react-dom/client';
import {DictationContext} from '../chat/composer/view/Dictation.tsx';
import {browserDictation, createConfiguredDictation} from '../chat/composer/dictation-api.ts';
import {loadRichEditor, RichEditorContext} from '../chat/composer/rich/context.ts';
import {startAttention} from '../chat/session/attention.ts';
import type {Chat} from '../chat/session/store.ts';
import type {AuxChrome} from '../platform/chrome.ts';
import {browserBindingOf, pageBrowserBinding, type Binding, type BindingBrowser} from '../platform/binding.ts';
import {createBridge} from '../platform/bridge.ts';
import {createDaemon} from '../platform/daemon.ts';
import {eventBus} from '../platform/event-bus.ts';
import {createLauncher} from './launcher.ts';
import type {SlipstreamPreferences, SlipstreamRequests} from '../platform/slipstream.ts';
import {listenForSlipstreamRequests, onceWhileStarting, startSlipstreamSession, type SlipstreamStartOptions} from './slipstream.ts';
import {plainMessage} from '../settings/toasts.ts';
import {asContextReply} from '../tab-search/context.ts';
import type {ChatHandoff} from '../chat/session/handoff.ts';
import {MiniPopup, type PopupHost, type Profile} from './Popup.tsx';
import {chatAddress, draftScope, isContextLost, launcherScope, mayRecover, RECOVERY_KEY} from './popup.ts';
import {slice} from '../platform/slice.ts';
import {createDraftStore} from '../chat/composer/draft-store.ts';
import {t} from '../strings/t.ts';
import type {MentionList} from '../chat/composer/mentions.ts';
import type {PreviewItem} from '../chat/view/subagents.ts';
import {auxAddress} from '../platform/pages.ts';
import {applyDocumentDirection} from '../strings/dir.ts';

type PopupChrome = AuxChrome & {
  windows: AuxChrome['windows'] & {create(options:{url:string}):Promise<unknown>};
  notifications: {create(id: string, options: {type: 'basic'; title: string; message: string; iconUrl: string}): Promise<string>};
  auxMiniPopup: SlipstreamPreferences & SlipstreamRequests & {setSize(width: number, height: number, layout?: 'launcher' | 'selection'): Promise<unknown>; hide(options?:{restoreFocus:boolean}): Promise<unknown>; setOptionWindowSize(width: number, height: number): Promise<unknown>; switchProfile(profileIndex: number): Promise<unknown>};
  auxAccount: AuxChrome['auxAccount'] & {getProfiles(): Promise<Profile[]>};
};
declare const chrome: PopupChrome;

applyDocumentDirection();

const EMPTY_VISUAL_HOST: VisualHost = {};
const daemon = createDaemon(chrome);
const isIncognitoWindow = chrome.extension.inIncognitoContext;
const bridge = createBridge(daemon, isIncognitoWindow ? 'incognito' : 'default');
const drafts = isIncognitoWindow ? undefined : createDraftStore({session: sessionStorage, local: localStorage}, {later: (run, ms) => setTimeout(run, ms), cancel: handle => clearTimeout(handle as number)});
addEventListener('pagehide', () => drafts?.flushAll());
// What is typed in the launcher outlives hiding and redrawing Mini, and is kept like the new chat's draft (never in an
// incognito window) until an Ask or an opened result clears it.
const launcherText = slice('');
const modelSettings = chrome.runtime.getURL(auxAddress('/settings/model'));
const subscribe = eventBus(daemon);

/** A host call that fails because the extension was reloaded under the page reloads the page, once in ten seconds. */
function hostCall(call: () => Promise<unknown>) {
  void call().catch(failure => {
    // A refusal is not lost silently. One is expected while the host holds the page loaded but not yet shown, when it
    // takes no size from it, so it is a warning, not an error.
    if (!isContextLost(failure)) return console.warn('The mini popup host refused a call:', failure);
    if (!mayRecover(sessionStorage.getItem(RECOVERY_KEY), Date.now())) return;
    sessionStorage.setItem(RECOVERY_KEY, String(Date.now()));
    location.reload();
  });
}

/** How many chats the popup has opened: the popup is drawn afresh for each, so nothing of the chat before carries over
 * (its follow mode, scroll, find bar, prompt history). A new chat that gets its first message stays the same chat. */
let opened = 0;
const browserBinding = (binding: Binding) => pageBrowserBinding(chrome as unknown as BindingBrowser, binding, 'last-focused-window');
/** Which chat the popup shows, for the daemon's attention map, told again as each chat's record arrives. */
let chat: Chat | undefined;
const attention = startAttention(daemon, () => chat?.session.get()?.id);

type ChatRuntime = typeof import('./chat-runtime.ts');
let runtimeLoaded: ChatRuntime | undefined;
let runtimePromise: Promise<ChatRuntime> | undefined;
let visualHost: VisualHost = EMPTY_VISUAL_HOST;
let mentions: (() => Promise<MentionList>) | undefined;

function loadChatRuntime(): Promise<ChatRuntime> {
  return (runtimePromise ??= import('./chat-runtime.ts').then(mod => {
    runtimeLoaded = mod;
    visualHost = mod.browserVisualHost(chrome, daemon);
    mentions = mod.pageMentions(bridge, daemon, () => chat?.session.get()?.id);
    return mod;
  }));
}

function createWith(mod: ChatRuntime, sessionId: string | undefined, seed?: ChatHandoff): Chat {
  const created = mod.createChat({
    pagedTranscript: true,
    sessionId,
    source: 'mini-popup',
    daemon,
    subscribe,
    browserBinding,
    ...(seed ? {seed} : {}),
    ...(drafts ? {drafts, draftScope: binding => draftScope(binding.accountId)} : {}),
    openStream: mod.pageStream(daemon),
    now: Date.now,
    later: (run, ms) => setTimeout(run, ms),
    // The first message was sent: the popup is now that chat's.
    onCreated: () => draw(),
  });
  created.session.subscribe(() => attention.update());
  void created.open();
  return created;
}

function openWith(mod: ChatRuntime, sessionId: string | undefined, seed?: ChatHandoff): Chat {
  // An Ask result becomes the open chat inside the animated launcher shell.
  if (!seed) opened++;
  return createWith(mod, sessionId, seed);
}

let ensuringChat: Promise<Chat> | undefined;
function ensureChat(): Promise<Chat> {
  if (chat) return Promise.resolve(chat);
  return (ensuringChat ??= loadChatRuntime()
    .then(mod => {
      if (!chat) {
        chat = createWith(mod, undefined);
        draw();
      }
      return chat;
    })
    .finally(() => {
      ensuringChat = undefined;
    }));
}

if (drafts) void daemon.binding().then(({accountId}) => {
  if (!launcherText.get()) launcherText.set(drafts.read(launcherScope(accountId))?.text ?? '');
  if (drafts.read(draftScope(accountId))?.text) void ensureChat();
}, () => {});

const draftsInMini: Chat[] = [];
function hasDraft(store: Chat) {
  const {input, attachments, reading} = store.composer.get();
  return !!(input.text || attachments.length || reading);
}
function returnToDraft(index: number) {
  const target = draftsInMini.splice(index, 1)[0]!;
  if (chat && hasDraft(chat)) draftsInMini.push(chat);
  else chat?.close();
  chat = target;
  opened++;
  draw();
}

// Honor Settings › Voice (Custom API, downloaded Local models, Local CLI, or macOS native fallback) in ScreenQuestion too.
const browserFallbackDictation = browserDictation((chrome as unknown as {auxBrowserPreferences?: Record<string, unknown>}).auxBrowserPreferences);
const dictation = (browserFallbackDictation || (typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia)))
  ? createConfiguredDictation({loadDaemon: async () => daemon, fallback: browserFallbackDictation})
  : undefined;
const root = createRoot(document.getElementById('root')!);

const startLive = onceWhileStarting(async (options?: SlipstreamStartOptions) => {
  const previous = chat, generation = opened;
  const browser = chrome as unknown as BindingBrowser;
  await startSlipstreamSession({
    loadRuntime: loadChatRuntime,
    binding: () => daemon.binding(),
    commandContext: () => chrome.auxBrowserPreferences.getCommandContext().then(asContextReply),
    targets: () => browser.debugger.getTargets(),
    resolveAnchor: (binding, context, targets) => context.success
      ? browserBindingOf(binding, context.incognito, {id: context.activeTabId, windowId: context.windowId}, targets)
      : browserBinding(binding),
    createSession: async (mod, binding, anchor) => {
      const current = chat && !chat.session.get() ? chat : draftsInMini.findLast(draft => !draft.session.get());
      const source = current ?? createWith(mod, undefined);
      try {
        return await source.createLiveSession(binding, anchor, isIncognitoWindow || anchor?.browserMode === 'incognito');
      } finally {
        if (!current) source.close();
      }
    },
    startLive: sessionId => daemon.mutate('launcher.startLive', {sessionId}),
    attachSession: (mod, sessionId) => {
      // Reopening Mini goes to the transcript and any pending approval. Keep unsent drafts intact.
      if (chat !== previous || generation !== opened) return;
      if (previous && hasDraft(previous)) draftsInMini.push(previous);
      else previous?.close();
      chat = openWith(mod, sessionId);
      draw();
    },
  }, options);
});

const host: PopupHost = {
  preloadChat: () => void loadChatRuntime().catch(() => {}),
  ensureChat,
  launcher: {
    ...createLauncher(chrome, daemon),
    ...(typeof chrome.auxMiniPopup.getSlipstreamEnabled === 'function' && {slipstreamPreferences: chrome.auxMiniPopup}),
    startLive,
    ...(!isIncognitoWindow && {widgets: {
      loadDaemon: async () => daemon,
      open: (address: string) => {
        const url = address.startsWith('aux-settings.html#') ? chrome.runtime.getURL(address) : address;
        void bridge('Aux.openProfileUrl', {url}).catch(() => chat?.notify(t('There was an error opening the link.')));
      },
    }}),
    question(text) {
      const previous = chat;
      const generation = opened;
      return async () => {
        const mod = await loadChatRuntime();
        // The question is a new chat's first message, made as that chat's composer makes it (its Project, agent, access,
        // incognito and plan mode): the new chat Mini shows or holds, else a new one, as New session would open.
        let source = previous?.session.get() ? draftsInMini.findLast(store => !store.session.get()) : previous;
        const createdTemp = !source;
        if (!source) {
          source = createWith(mod, undefined);
          if (previous) draftsInMini.push(source);
        }
        const send = mod.launcherQuestion(text, source, daemon, async binding => {
          const context = asContextReply(await chrome.auxBrowserPreferences.getCommandContext());
          if (!context.success) return browserBinding(binding);
          const browser = chrome as unknown as BindingBrowser;
          return browserBindingOf(binding, context.incognito, {id: context.activeTabId, windowId: context.windowId}, await browser.debugger.getTargets());
        });
        let seed: ChatHandoff;
        try {
          seed = await send();
        } catch (error) {
          if (createdTemp && !previous && !hasDraft(source)) source.close();
          throw error;
        }
        // The new chat's choices went with this question, as a sent first message takes them: the next new chat starts
        // fresh unless the person left a draft of its own in it.
        const held = draftsInMini.indexOf(source);
        if (held >= 0 && !hasDraft(source)) draftsInMini.splice(held, 1)[0]!.close();
        if (chat !== previous || opened !== generation) {
          if (createdTemp && !previous && !hasDraft(source)) source.close();
          return;
        }
        // A new chat may still hold file bytes or a private draft that cannot live in storage.
        if (previous) {
          if (hasDraft(previous)) draftsInMini.push(previous);
          else previous.close();
        } else if (createdTemp && !hasDraft(source)) {
          source.close();
        }
        chat = openWith(mod, seed.session.id, seed);
        draw();
      };
    },
  },
  launcherText: {
    get: launcherText.get,
    subscribe: launcherText.subscribe,
    set(text) {
      launcherText.set(text);
      if (drafts) void daemon.binding().then(({accountId}) => drafts.write(launcherScope(accountId), text), () => {});
    },
  },
  finishLauncher: async restoreFocus => {await chrome.auxMiniPopup.hide({restoreFocus});},
  setSize: (width, height, layout) => hostCall(() => layout
    ? chrome.auxMiniPopup.setSize(width, height, layout)
    : chrome.auxMiniPopup.setSize(width, height)),
  hide: () => hostCall(() => chrome.auxMiniPopup.hide()),
  get previousDraft() {
    const index = draftsInMini.findLastIndex(hasDraft);
    return index >= 0 ? () => returnToDraft(index) : undefined;
  },
  newSession() {
    const index = draftsInMini.findLastIndex(store => !store.session.get());
    if (index >= 0) return returnToDraft(index);
    chat?.close();
    if (runtimeLoaded) {
      chat = openWith(runtimeLoaded, undefined);
      draw();
      return;
    }
    chat = undefined;
    opened++;
    const generation = opened;
    draw();
    void loadChatRuntime().then(mod => {
      if (opened !== generation || chat) return;
      chat = createWith(mod, undefined);
      draw();
    });
  },
  menuWindows: {
    // The options page carries the popup's own query string, then the place and size the host uses.
    open: query => window.open(`minipopup-options.html?${new URLSearchParams({...Object.fromEntries(new URLSearchParams(location.search)), ...query})}`, '_blank', 'popup=yes'),
    setSize: (menu, width, height) => hostCall(() => (menu as Window & {chrome: PopupChrome}).chrome.auxMiniPopup.setOptionWindowSize(width, height)),
  },
  pickFolder: () => bridge('Aux.pickDirectory', {prompt: t('Attach a folder to this chat')}) as Promise<{status?: string; path?: string}>,
  listProjects: async () => ((await daemon.query('projects.list', {accountId: (await daemon.binding()).accountId})) as {id: string; name: string; archivedAt?: string | null}[]).filter(project => !project.archivedAt),
  toast: message => chat?.notify(message),
  openChat(chatId) {
    const index = draftsInMini.findIndex(store => store.session.get()?.id === chatId);
    if (index >= 0) return returnToDraft(index);
    chat?.close();
    if (runtimeLoaded) {
      chat = openWith(runtimeLoaded, chatId);
      draw();
      return;
    }
    chat = undefined;
    opened++;
    const generation = opened;
    draw();
    void loadChatRuntime().then(mod => {
      if (opened !== generation) return;
      chat = createWith(mod, chatId);
      draw();
    });
  },
  subagents: {
    previews: async sessionIds => ((await daemon.query('sessions.listPreviewItems', {accountId: (await daemon.binding()).accountId, limit: Math.max(sessionIds.length, 1), order: 'desc', parent: 'all', sessionIds})) ?? []) as PreviewItem[],
    liveToolCalls: async sessionId => daemon.query('sessions.liveToolCalls', {accountId: (await daemon.binding()).accountId, sessionId}),
    open: chatId => host.openChat!(chatId),
  },
  profiles: {list: () => chrome.auxAccount.getProfiles(), switchTo: profileIndex => chrome.auxMiniPopup.switchProfile(profileIndex)},
  // The chat's full page opens in the browser, through the bridge command `Aux.openProfileUrl`.
  openInBrowser: chatId => void daemon.binding().then(({accountId}) => bridge('Aux.openProfileUrl', {url: chrome.runtime.getURL(chatAddress(accountId, chatId))})),
  // The error box's Reconnect and Open Models, through the same opener (9.5b).
  models: {href: modelSettings, open: () => void bridge('Aux.openProfileUrl', {url: modelSettings}).catch(() => chat?.notify(t('There was an error opening the link.')))},
};

function draw() {
  attention.update();
  root.render(
    <RichEditorContext value={loadRichEditor}>
      <DictationContext value={dictation}>
      <VisualHostContext value={visualHost}>
      <ChatQoLContext value={{daemon, openSettings: path => host.launcher?.widgets?.open(auxAddress('/settings/' + path))}}>
      <MiniPopup key={opened} chat={chat} host={host} {...(mentions ? {mentions} : {})} placeholder={t('Ask {1}', 'Aux')} />
      </ChatQoLContext>
      </VisualHostContext>
      </DictationContext>
    </RichEditorContext>,
  );
}
draw();
if (chrome.auxMiniPopup.onSlipstreamRequested && typeof chrome.auxMiniPopup.takeSlipstreamRequest === 'function') {
  listenForSlipstreamRequests(chrome.auxMiniPopup, {
    start: startLive,
    visible: () => !document.hidden && document.hasFocus(),
    dismiss: () => host.finishLauncher!(true),
    failed(error) {
      const message = plainMessage(error, t('Couldn’t start Slipstream. Try again.'));
      if (!document.hidden && chat) chat.notify(message);
      void chrome.notifications.create('slipstream-launch', {
        type: 'basic', title: 'Slipstream by Aux', message, iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
      }).catch(reason => console.warn('Could not display Slipstream launch error', reason));
    },
  });
}
