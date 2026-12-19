// What setup's pages are given: the daemon, the browser's own APIs, the two stores it remembers in, and
// the way out. One argument, so the pages draw under a test or the preview with plain objects.
import type {Daemon} from '../platform/daemon.ts';
import type {Api, KeyValue, ProfileStore} from '../settings/env.ts';
import type {Toaster} from '../settings/toasts.ts';
import type {ProfileContext} from './auth.ts';

export type SetupEnv = {
  daemon: Daemon;
  toaster: Toaster;
  /** chrome.auxBrowserPreferences and chrome.auxBrowserImport, each absent where the browser lacks it. */
  prefs: Api | undefined;
  importer: Api | undefined;
  /** chrome.auxMiniPopup (Done's Customize appearance), absent where the browser lacks it. */
  popup?: Api;
  /** localStorage and sessionStorage. */
  storage: KeyValue;
  /** chrome.storage.local, where the chosen theme is kept for the other pages; absent outside the extension. */
  extensionStorage?: ProfileStore;
  session: KeyValue;
  isMac: boolean;
  isWindows: boolean;
  /** The address inside setup: `/onboarding/<step>` or `/auth/<page>`, with its query. */
  path: string;
  query: URLSearchParams;
  go(path: string, query?: Record<string, string>, how?: 'replace'): void;
  /** Opens an address outside setup. */
  open(address: string): void;
  /** Setup is over: the setup window hands off to the browser; a tab opens where the person goes next. */
  leave(): void;
  /** An address outside setup in place of this page: an account's chats from the entry, Account settings after a recovery. */
  openInPlace(address: string): void;
  /** The browser profile: its context, and binding an account to it (`chrome.auxAccount`); absent outside Aux. */
  profile?: {context(): Promise<ProfileContext | null>; bind?: (accountId: number) => Promise<unknown>};
  /** Whether this page is in a popup window, which closes after signing in. */
  isPopupWindow?(): Promise<boolean>;
  closeWindow?(): void;
};
