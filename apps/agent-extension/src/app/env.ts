// What the app's pages are given: the daemon, the toaster, the way to another address, and a new chat's store.
import type {GitHubDraft} from '../chat/code/github-task.ts';
import type {Chat, MadeChat, StoreOptions} from '../chat/session/store.ts';
import type {Bridge} from '../platform/bridge.ts';
import type {BrowserTabs} from '../chat/agent-tabs/agent-tabs.ts';
import type {DevPreview} from '../platform/dev-preview.ts';
import type {Daemon} from '../platform/daemon.ts';
import type {Subscribe} from '../platform/event-bus.ts';
import type {Toaster} from '../settings/toasts.ts';
import type {SubscribeWorkspaceBrowser, WorkspaceBrowserCommand} from './WorkspaceBrowser.tsx';
import type {WorkspaceOmnibox} from './workspace-search.ts';

/** Navigation and actions available on a chat row. */
export type ChatRowEnv = Pick<AppEnv, 'accountId' | 'daemon' | 'toaster' | 'navigate' | 'openChat' | 'open' | 'copy' | 'href' | 'bridge' | 'prefetchChat'>;

export type AppEnv = {
  accountId: string;
  daemon: Daemon;
  toaster: Toaster;
  bridge: Bridge | undefined;
  isMac: boolean;
  isIncognito?: boolean;
  /** Goes to an address inside the app (`/u/<account>/…`), or replaces the current one. */
  navigate(path: string, how?: 'replace'): void;
  /** The link for an address inside the app: a hash in the app, the app's page from elsewhere. */
  href(path: string): string;
  /** Opens a chat by its id. */
  openChat(chatId: string): void;
  /** Reads a chat ahead while a row is rested on, so opening it draws at once; the returned release lets it go. */
  prefetchChat?(chatId: string): () => void;
  openClonedProject?(projectId: string, draft: string): boolean;
  /** Opens an address outside the app's own pages. */
  open(address: string): void;
  workspaceBrowser: WorkspaceBrowserCommand;
  subscribeWorkspaceBrowser?: SubscribeWorkspaceBrowser;
  workspaceOmnibox?: WorkspaceOmnibox;
  openBeside?(address: string): void;
  /** A web page's dropped session files the browser holds under a one-time token, as paths (auxBrowserPreferences.takeDroppedSessions). */
  takeDroppedSessions?(token: string): Promise<unknown>;
  openDevPreview?(address: string): Promise<DevPreview | null>;
  copy(text: string): Promise<void>;
  /** A store for a chat not yet created, in a Project or in none; `onCreated` is told its id, and `onCompared` its
   * compare group where its message went to several models at once (the model menu offers it only then). */
  newChat(projectId: string | null, onCreated: (chatId: string, made?: MadeChat) => void, onCompared?: StoreOptions['onCompared'], githubTask?: GitHubDraft, diagnosticId?: string, deskId?: string): Chat;
  githubTask?: GitHubDraft & {projectId?: string};
  newSideChat(parentId: string, projectId: string | null, onCreated: (chatId: string) => void): Chat;
  /** One of a chat's files as the daemon serves it (its bytes and type). */
  readFile(chatId: string, path: string, signal?: AbortSignal): Promise<Response>;
  /** A store for an open chat, with its draft kept. */
  openedChat(chatId: string): Chat;
  /** The browser's folder picker. */
  pickFolder?(): Promise<{status?: string; path?: string}>;
  subscribe?: Subscribe;
  browserTabs?: BrowserTabs;
};
