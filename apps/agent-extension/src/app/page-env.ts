// What an app page gives the pages it draws (env.ts), over the real browser and daemon: aux-app.html for every page it
// serves, and New Tab for its New chat section (newtab/new-chat.tsx), which draws the same new chat as aux-app.html's
// draft. The two differ only in how they reach another of the app's addresses: aux-app.html changes its hash, New Tab
// goes to aux-app.html.
import {currentChatSpace} from '../platform/document-space.ts';
import {bindDeskChat, deskForSession, deskScope, deskPrompt, observeDesk, readDraft, type DeskDraft} from '../desk/context.ts';
import {pageStream} from '../chat/session/page-stream.ts';
import {claimFirstMessage, type DraftStore} from '../chat/composer/draft-store.ts';
import {createChat, type StoreOptions} from '../chat/session/store.ts';
import {pageBrowserBinding, type BindingBrowser} from '../platform/binding.ts';
import {createBridge} from '../platform/bridge.ts';
import type {AuxChrome} from '../platform/chrome.ts';
import type {Daemon, RawReader} from '../platform/daemon.ts';
import {browserDevPreview} from '../platform/dev-preview.ts';
import {eventBus} from '../platform/event-bus.ts';
import {browserTabs} from '../chat/agent-tabs/browser.ts';
import type {ChatHandoff} from '../chat/session/handoff.ts';
import type {Toaster} from '../settings/toasts.ts';
import {readChatFile} from './chat-files.ts';
import {createChatPrefetch} from './chat-prefetch.ts';
import type {AppEnv} from './env.ts';
import {t} from '../strings/t.ts';
import {DIAGNOSTIC_DRAFT, diagnosticDraft} from '../feedback/diagnostics.ts';
import {GITHUB_TASK_STORAGE} from '../chat/code/github-task.ts';

export type PageEnvOptions = {
  chrome: AuxChrome;
  daemon: Daemon & RawReader;
  toaster: Toaster;
  accountId: string;
  /** The account of the address the page shows now, which a chat it opens belongs to. */
  currentAccount?(): string;
  drafts: DraftStore;
  taskDrafts: DraftStore;
  navigate: AppEnv['navigate'];
  href: AppEnv['href'];
  githubTask?: AppEnv['githubTask'];
  /** The chat New Tab made, which its store starts from, once. */
  handed?: ChatHandoff;
};

export const githubTaskKey = (id: string) => `${GITHUB_TASK_STORAGE}.${id}`;

export function pageEnv({chrome, daemon, toaster, accountId, currentAccount = () => accountId, drafts, taskDrafts, navigate, href, githubTask, handed}: PageEnvOptions): AppEnv {
  const tabs = browserTabs(chrome as unknown as Parameters<typeof browserTabs>[0]);
  /** A chat's store on this page: its stream, its draft, and the first message another page left for it. */
  // A chat row rested on is read ahead, and its chat opens on what was read (2.5, hover-intent prefetch).
  const prefetch = createChatPrefetch(daemon, eventBus(daemon));
  const space = currentChatSpace();
  const deskAccount = () => space ? deskScope(currentAccount(), space.spaceId, space.homeSpaceId) : currentAccount();
  const deskOptions = (desk: DeskDraft) => ({
    deskContext: desk.id,
    deskTabs: desk.tabs,
    watchDesk: (receive: (tabs: DeskDraft['tabs']) => void) => observeDesk(deskAccount(), desk, receive),
  });
  const opened = (given: Pick<StoreOptions, 'sessionId' | 'onCreated'> & Partial<StoreOptions>) => {
    const chat = createChat({
      pagedTranscript: true,
      source: 'tasks-page',
      daemon: given.sessionId ? prefetch.daemon : daemon,
      subscribe: eventBus(daemon),
      browserBinding: binding => pageBrowserBinding(chrome as unknown as BindingBrowser, binding, 'own-tab'),
      openStream: pageStream(daemon),
      now: Date.now,
      later: (run, ms) => setTimeout(run, ms),
      drafts,
      claimFirstMessage: id => claimFirstMessage(sessionStorage, id, Date.now(), crypto.randomUUID()),
      ...given,
    });
    void chat.open();
    return chat;
  };
  const openDevPreview = browserDevPreview(chrome as unknown as Parameters<typeof browserDevPreview>[0]);
  const preferences = chrome.auxBrowserPreferences;
  const workspaceEvents = preferences?.onWorkspaceBrowserAction;
  const env: AppEnv = {
    accountId,
    daemon,
    toaster,
    bridge: createBridge(daemon, chrome.extension.inIncognitoContext ? 'incognito' : 'default'),
    isMac: navigator.platform.startsWith('Mac'),
    isIncognito: chrome.extension.inIncognitoContext,
    href,
    navigate,
    openClonedProject(projectId, text) {
      if (text) {
        drafts.write(`project:${projectId}`, text, [], true);
        if (drafts.hasUnsavedDraft()) return false;
      }
      navigate(`/u/${accountId}/tasks/new?${new URLSearchParams({projectId})}`, 'replace');
      return true;
    },
    openChat: chatId => navigate(`/u/${currentAccount()}/tasks/${encodeURIComponent(chatId)}`),
    prefetchChat: prefetch.hold,
    open: address => void window.open(address, '_blank'),
    ...(workspaceEvents ? {subscribeWorkspaceBrowser: listener => {
      workspaceEvents.addListener(listener);
      return () => workspaceEvents.removeListener(listener);
    }} : {}),
    ...(chrome.auxOmnibox ? {workspaceOmnibox: chrome.auxOmnibox} : {}),
    async workspaceBrowser(id, action, destination) {
      const result = await preferences.commitCommand({
        kind: 'workspace-browser', id, action,
        ...(action === 'search' && destination && 'query' in destination ? {url: destination.query} : destination),
      });
      if (result.error) throw new Error(String(result.error));
      if (action !== 'close' && action !== 'discard' && typeof result.guestId !== 'string') throw new Error(t('The workspace browser is unavailable.'));
      return {guestId: String(result.guestId ?? ''), url: String(result.url ?? ''), title: String(result.title ?? ''),
        back: result.back === true, forward: result.forward === true, loading: result.loading === true,
        crashed: result.crashed === true, fullscreen: result.fullscreen === true, closing: result.closing === true,
        stateEvents: result.stateEvents === true};
    },
    openBeside(address) {
      const split = (preferences as {openInSplitView?(request: {url: string}): Promise<unknown>} | undefined)?.openInSplitView;
      if (!split) return void window.open(address, '_blank');
      split({url: address}).catch(() => window.open(address, '_blank'));
    },
    ...(openDevPreview ? {openDevPreview} : {}),
    ...(preferences?.takeDroppedSessions ? {takeDroppedSessions: token => preferences.takeDroppedSessions!(token)} : {}),
    copy: text => navigator.clipboard.writeText(text),
    ...(githubTask ? {githubTask} : {}),
    newChat: (projectId, onCreated, onCompared, task, diagnosticId, deskId) => {
      const done = () => {
        if (task) sessionStorage.removeItem(githubTaskKey(task.id));
        if (diagnosticId) sessionStorage.removeItem(`${DIAGNOSTIC_DRAFT}.${diagnosticId}`);
      };
      const query = new URLSearchParams(globalThis.location?.hash.split('?')[1]);
      const developer = query.get('developer');
      const draftAccount = deskAccount();
      const draft = readDraft(draftAccount, deskId ?? null);
      const desk = draft?.session ? undefined : draft;
      const diagnostic = diagnosticId && !chrome.extension.inIncognitoContext ? diagnosticDraft(sessionStorage, diagnosticId, Number(accountId), Date.now()) : undefined;
      const chat = opened({sessionId: undefined, projectId, handoffOnCreate: true,
        draftScope: desk ? 'desk:' + desk.id : developer ? 'developer:' + developer : task ? `github:${task.id}` : diagnosticId ? `diagnostic:${diagnosticId}` : projectId ? `project:${projectId}` : 'account',
        ...(desk ? {...deskOptions(desk), initialDraft: deskPrompt(desk.mode)} : {}),
        ...(task || diagnosticId || developer || desk ? {githubTask: task, drafts: taskDrafts} : {}),
        ...(diagnostic ? {initialDraft: [t('Help me troubleshoot this Aux build.'), diagnostic].join('\n\n')} : {}),
        onCreated(id, made) {
          done();
          if (desk) bindDeskChat(draftAccount, id, desk.id);
          if (made) {
            const models = chat.models.get();
            handed = {accountId, session: made.session, messages: [...made.messages], ...(models ? {models} : {}), at: Date.now()};
          }
          onCreated(id, made);
        },
        ...(onCompared ? {onCompared: (group, failed) => (done(), onCompared(group, failed))} : {})});
      return chat;
    },
    newSideChat: (parentId, projectId, onCreated) => opened({sessionId: undefined, projectId, draftScope: `side-chat:${parentId}`, onCreated}),
    readFile: readChatFile(daemon),
    openedChat: chatId => {
      const seed = handed?.session.id === chatId && handed.accountId === currentAccount() ? handed : undefined;
      if (seed) handed = undefined;
      const desk = deskForSession(deskAccount(), chatId);
      return opened({sessionId: chatId, onCreated() {}, ...(desk ? deskOptions(desk) : {}), ...(seed ? {seed} : {})});
    },
    pickFolder: () => env.bridge!('Aux.pickDirectory', {prompt: t('Attach a folder to this chat')}) as Promise<{status?: string; path?: string}>,
    subscribe: eventBus(daemon),
    ...(tabs ? {browserTabs: tabs} : {}),
  };
  return env;
}
