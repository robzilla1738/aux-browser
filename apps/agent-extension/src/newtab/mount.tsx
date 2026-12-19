import {createRoot} from 'react-dom/client';
import {pageStorage} from '../chat/composer/access.ts';
import {browserBindingOf} from '../platform/binding.ts';
import {createBridge} from '../platform/bridge.ts';
import type {Daemon, RawReader} from '../platform/daemon.ts';
import {createToaster} from '../settings/toasts.ts';
import type {EditorHandle} from './editor.ts';
import {navigate} from './navigate.ts';
import {openHandedChat} from '../chat/session/handoff.ts';
import {createOmnibox, type OmniboxApi} from './omnibox/controller.ts';
import type {Match} from './omnibox/match.ts';
import type {Around} from './view/Around.tsx';
import {NewTab} from './view/NewTab.tsx';
import {t} from '../strings/t.ts';
import {serviceGet} from '../platform/service.ts';
import {auxAddress} from '../platform/pages.ts';
import {WELCOME_KEY, WHATS_NEW_KEY} from './page-rules.ts';
import {BADGE_SEEN_KEY} from '../kit/badge.ts';
import type {AuxChrome} from '../platform/chrome.ts';
import type {NewChatPlace} from './new-chat.tsx';

type Listenable<Listener> = {addListener(listener: Listener): void};
export type NewTabChrome = {
  extension?: {inIncognitoContext?: boolean};
  runtime: {getManifest(): {version: string}};
  tabs?: {create(tab: {url: string}): Promise<unknown>; getCurrent?(): Promise<{id?: number; windowId?: number} | undefined>};
  debugger?: {getTargets(): Promise<{id: string; type: string; tabId?: number}[]>};
  topSites?: {get(): Promise<{title?: string; url: string}[]>};
  history?: {deleteUrl(details: {url: string}): Promise<void>};
  storage?: {
    session?: {get(key: string): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void>};
    local?: {get(key: string): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void>; remove(key: string): Promise<void>};
  };
  auxBrowserPreferences?: Around['prefs'];
  auxOmnibox?: OmniboxApi & {
    onAutocompleteResultChanged: Listenable<(id: string, answer: {input: string; matches: Match[]}) => void>;
    onInputTextChanged: Listenable<(id: string, change: {inputText: string}) => void>;
    onKeywordSelectedChanged: Listenable<(id: string, change: {keyword?: string; shortName?: string; isKeywordSelected?: boolean; selected?: boolean}) => void>;
    onSessionInvalidated: Listenable<(id: string) => void>;
  };
};

const RUNTIME_FAILURE_KEY = 'auxRuntimeFailure';
const RUNTIME_CHECK_MS = 2_000;

/** Mounts the page script's parts into the page's slots, over this browser and this way to the daemon. New chat's new chat
 * runs over this browser too, unless `place` gives another (the preview's). */
export function mountNewTab(chrome: NewTabChrome, editor: EditorHandle, loadDaemon: () => Promise<Daemon & RawReader>, place?: () => Promise<NewChatPlace>) {
  const api = chrome.auxOmnibox;
  const toaster = createToaster();
  const isIncognito = chrome.extension?.inIncognitoContext === true;

  const box = createOmnibox({
    api,
    editor,
    later(run, ms) {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
    nextFrame: run => void requestAnimationFrame(run),
    navigate: url => void navigate(url),
    topSites: async () => (await chrome.topSites?.get()) ?? [],
    deleteVisit: chrome.history ? url => chrome.history!.deleteUrl({url}) : undefined,
    toast: title => toaster.show({kind: 'error', title}),
    setMode: editor.setMode,
    ownOrigin: location.origin,
  });
  api?.onAutocompleteResultChanged.addListener(box.answered);
  api?.onInputTextChanged.addListener((id, change) => box.inputText(id, change.inputText));
  api?.onKeywordSelectedChanged.addListener(box.keyword);
  api?.onSessionInvalidated.addListener(box.invalidated);

  // In Search mode every key goes through the omnibox; its state shows in the hint and on the block.
  editor.handlers.key = event => box.key(event);
  const followMode = () => (editor.mode() === 'search' ? box.start() : box.stop());
  editor.subscribe(what => (what === 'mode' ? followMode() : editor.mode() === 'search' ? box.textChanged() : undefined));
  editor.field.addEventListener('focus', () => box.focusChanged(true));
  editor.field.addEventListener('blur', () => box.focusChanged(false));
  editor.field.addEventListener('pointerdown', box.fieldPressed);
  editor.field.addEventListener('compositionstart', box.compositionStarted);
  window.addEventListener('pagehide', box.stop);
  window.addEventListener('pageshow', event => {
    delete document.documentElement.dataset.chatHandoff;
    if (event.persisted) followMode();
  });
  const block = document.getElementById('nt-omnibox')!;
  box.state.subscribe(() => {
    const {isTabArmed, isBusy, rows, selected, shownText} = box.state.get();
    editor.arm(isTabArmed);
    block.toggleAttribute('data-busy', isBusy);
    editor.field.toggleAttribute('data-covered', shownText !== undefined);
    // Omnibox results stay cached on blur. Match what Results actually displays.
    const expanded = editor.isFocused() && rows.length > 0;
    editor.field.setAttribute('aria-expanded', String(expanded));
    if (!expanded || selected === undefined) editor.field.removeAttribute('aria-activedescendant');
    else editor.field.setAttribute('aria-activedescendant', `nt-row-${selected}`);
  });
  followMode();
  if (editor.mode() === 'search' && editor.text()) box.textChanged();

  // A prompt from elsewhere in the page goes into the field, in Aux mode.
  const ask = (prompt: string) => (editor.setMode('ask'), editor.write(prompt));
  window.addEventListener('message', event => (event.source === window && event.data?.id === '@browser-aux/new-tab/onboarding-prompt' && typeof event.data.payload?.prompt === 'string' ? ask(event.data.payload.prompt) : undefined));

  if (!isIncognito) setTimeout(() => void checkRuntime(chrome, loadDaemon, toaster), RUNTIME_CHECK_MS);

  createRoot(document.getElementById('root')!).render(
    <NewTab
      editor={editor}
      box={box}
      isIncognito={isIncognito}
      slot={id => document.getElementById(id)}
      loadAskRich={() => import('./view/AskRich.tsx')}
      showChat={(accountId, chatId, opening) => {
        const address = auxAddress(`/u/${accountId}/tasks/${encodeURIComponent(chatId)}/`);
        if (opening === 'handed') openHandedChat(address, 'home');
        else location.replace(address);
      }}
      loadNewChat={() => import('./new-chat.tsx').then(module => module.newChatSection(place?.() ?? module.browserPlace(chrome as unknown as AuxChrome, loadDaemon, toaster)))}
      welcome={{isDue: async () => (await chrome.storage?.local?.get(WELCOME_KEY))?.[WELCOME_KEY] === true, clear: () => void chrome.storage?.local?.remove(WELCOME_KEY).catch(() => {})}}
      badgeSeen={{get: async () => (await chrome.storage?.local?.get(BADGE_SEEN_KEY))?.[BADGE_SEEN_KEY], set: number => void chrome.storage?.local?.set({[BADGE_SEEN_KEY]: number}).catch(() => {})}}
      whatsNewSeen={{get: async () => (await chrome.storage?.local?.get(WHATS_NEW_KEY))?.[WHATS_NEW_KEY], set: build => void chrome.storage?.local?.set({[WHATS_NEW_KEY]: build}).catch(() => {})}}
      around={{loadDaemon, fetchService: serviceGet, storage: pageStorage() ?? localStorage, toaster, manifestVersion: chrome.runtime.getManifest().version, now: Date.now, prefs: chrome.auxBrowserPreferences ?? {}, open: address => void (chrome.tabs?.create({url: address}) ?? window.open(address)), ask, bridge: createBridge({binding: async () => (await loadDaemon()).binding(), post: async (path, body, signal) => (await loadDaemon()).post(path, body, signal)}, isIncognito ? 'incognito' : 'default'), browserBinding: async binding => browserBindingOf(binding, isIncognito, await chrome.tabs?.getCurrent?.(), (await chrome.debugger?.getTargets()) ?? [])}}
    />,
  );
}

/** The agent runtime's setup job: a failure is said once per browser session for each distinct error. */
async function checkRuntime(chrome: NewTabChrome, loadDaemon: () => Promise<Daemon>, toaster: ReturnType<typeof createToaster>) {
  const job = (await (await loadDaemon()).query('agentRuntime.job').catch(() => undefined)) as {state: string; error?: string} | undefined;
  if (job?.state === 'running') return void setTimeout(() => void checkRuntime(chrome, loadDaemon, toaster), RUNTIME_CHECK_MS);
  if (job?.state !== 'failed') return;
  const session = chrome.storage?.session;
  const error = job.error ?? '';
  if ((await session?.get(RUNTIME_FAILURE_KEY))?.[RUNTIME_FAILURE_KEY] === error) return;
  await session?.set({[RUNTIME_FAILURE_KEY]: error});
  toaster.show({kind: 'error', title: t('Agent tools aren\'t available.'), ...(error ? {description: error} : {})});
}
