import {useEffect, useRef, useState, useSyncExternalStore} from 'react';
import {failureText, RETRY_MS} from '../chat/session/reach.ts';
import {isNotReady, isUnreachable, type Daemon} from '../platform/daemon.ts';
import type {Binding, BrowserBinding} from '../platform/binding.ts';
import type {Subscribe} from '../platform/event-bus.ts';
import type {DaemonSettings} from './daemon-settings.ts';
import type {OpenTab} from './pages/experimental.ts';
import type {Health} from './pages/general.ts';
import type {Toaster} from './toasts.ts';
import {createSetting, type Setting, type SettingOptions, type ValueState} from './value.ts';

/** One of Aux's private browser APIs, called by name: a build without a call does not have the property. */
export type Api = Record<string, ((...parameters: never[]) => unknown) | undefined>;

export const has = (api: Api | undefined, ...names: string[]): api is Api => api !== undefined && names.every(name => typeof api[name] === 'function');
export const call = <Reply,>(api: Api, name: string, ...parameters: unknown[]): Promise<Reply> => Promise.resolve((api[name] as (...parameters: unknown[]) => unknown)(...parameters)) as Promise<Reply>;

export type BrowserData = {
  /** chrome.browsingData.remove. */
  removeData?(options: {since?: number}, kinds: Record<string, true>): Promise<void>;
  /** Up to `limit` history entries' addresses since a time. */
  historyUrls?(since: number | undefined, limit: number): Promise<string[]>;
  cookieDomains?(): Promise<string[]>;
  downloadsSince?(since: number | undefined): Promise<number>;
  /** chrome.privacy.websites.thirdPartyCookiesAllowed. */
  thirdPartyCookies?: {get(): Promise<{value: boolean; levelOfControl?: string}>; set(value: boolean): Promise<void>};
  /** chrome.tabs: the open tabs and this page's own, and a call on every tab change; settles to the unsubscribe. */
  tabs?: {list(): Promise<OpenTab[]>; current(): Promise<number | undefined>; onChange(listener: () => void): () => void};
  /** A `webview` element that can show another tab (`attachTab`), where extension pages have one. */
  webview?(): HTMLElement & {attachTab(tabId: number): Promise<void>};
};

export type ProfileStore = {get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void>; resetRanking?(): Promise<void>};
export type KeyValue = {getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void};

/** What only the app around the page can do. A part that is missing leaves its row out. */
export type Host = {
  appIconUrl?(index: number): string;
  channelsPictureUrl?: string;
  lassoPictureUrl?: string;
  cliPictureUrl?: string;
  miniPopupPictureUrl?: string;
  /** The window is an incognito one. */
  isIncognito?: boolean;
};

export type Env = {
  accountId: string;
  daemon: Daemon;
  browserBinding?(binding: Binding): Promise<BrowserBinding | undefined>;
  subscribe?: Subscribe;
  settings: DaemonSettings;
  toaster: Toaster;
  /** chrome.auxBrowserPreferences, chrome.auxMiniPopup and chrome.auxBrowserImport, each absent where the browser lacks it. */
  prefs: Api | undefined;
  popup: Api | undefined;
  importer: Api | undefined;
  /** chrome.storage.local. */
  profile: ProfileStore | undefined;
  localStorage: KeyValue;
  manifestVersion: string;
  isMac: boolean;
  /** The daemon's `GET /health`, or null when it does not answer within two seconds. */
  health(): Promise<Health | null>;
  query: URLSearchParams;
  navigate(page: string, query?: Record<string, string>, how?: 'replace'): void;
  /** Opens an address outside Settings. */
  open(address: string): void;
  /** Leaves Settings for an address another page serves, in place of this one (a redirect). */
  replaceWith(address: string): void;
  /** Opens an address in a small window of its own, and settles when that window closes. */
  openPopup(address: string): Promise<void>;
  /** One of the daemon's own help pages (`/help/<name>.md`), as text. */
  fetchHelp(name: string): Promise<string>;
  /** The clipboard, and a file saved from text. */
  copy(text: string): Promise<void>;
  saveFile(filename: string, content: string): void;
  /** chrome.auxAdblock, absent where the browser has no ad blocker. */
  adblock: Api | undefined;
  /** The browser's own data, as far as Security & Privacy uses it; a part is absent where its API is. */
  browser: BrowserData;
  /** This extension's id, and a site's icon from the browser at this size. */
  extensionId: string;
  favicon(pageUrl: string, size: number): string;
  /** One of the browser's `Aux.*` commands, through the extension's native-call helper; absent where the page has none. */
  bridge: ((command: string, parameters: object) => Promise<unknown>) | undefined;
  host: Host;
  /** A switch on Experiments was saved: the menu, the worker and Aux's other pages read the switches again. */
  experimentChanged(): void;
};

export const useSlice = <Value,>(slice: {get(): Value; subscribe(listener: () => void): () => void}): Value => useSyncExternalStore(slice.subscribe, slice.get);

const ABSENT: ValueState<never> = {value: undefined, isLoaded: false, isSaving: false};

const browserRows = new Set<() => void>();
/** Every browser and profile setting row reads its value again: the agent changed one from a chat (`aux_settings`, which the
 * daemon announces as `browser-settings:changed`). */
export const browserSettingsChanged = () => { for (const refresh of browserRows) refresh(); };

/** One browser or profile setting for a row: read when the row first draws, and again when the agent changes one. `undefined` options are a row whose calls are missing. */
export function useSetting<Value>(options: SettingOptions<Value> | undefined, subscribe?: (refresh: () => void) => () => void): [ValueState<Value>, (next: Value) => void] {
  const [setting] = useState<Setting<Value> | undefined>(() => (options ? createSetting(options) : undefined));
  useEffect(() => {
    if (!setting) return;
    const refresh = () => void setting.load();
    refresh();
    browserRows.add(refresh);
    const unsubscribe = subscribe?.(refresh);
    return () => {
      browserRows.delete(refresh);
      unsubscribe?.();
    };
  }, [setting, subscribe]);
  const state = useSyncExternalStore(setting ? setting.state.subscribe : () => () => {}, setting ? setting.state.get : () => ABSENT);
  return [state, next => void setting?.set(next)];
}

/** A row kept in the extension's own storage (`env.localStorage`), read as the row draws and again when it changes elsewhere:
 * another page or the agent's settings tool writing it (the `storage` event every other page of the extension hears), or
 * the agent changing a browser setting (`browser-settings:changed`). `shared`: the row's value is the profile's copy when
 * there is one (`chrome.storage.local`, as for Actions, chat/composer/access.ts), which the page's own follows. */
export function useStored(env: Pick<Env, 'localStorage' | 'profile'>, key: string, {shared = false} = {}): [string | null, (value: string) => void] {
  const [value, setValue] = useState(() => env.localStorage.getItem(key));
  useEffect(() => {
    const reread = () => setValue(env.localStorage.getItem(key));
    const refresh = shared && env.profile ? () => void env.profile!.get(key).then(kept => (typeof kept === 'string' ? setValue(kept) : reread()), reread) : reread;
    const heard = (event: StorageEvent) => void (event.key === key || event.key === null ? reread() : undefined);
    browserRows.add(refresh);
    window.addEventListener('storage', heard);
    return () => {
      browserRows.delete(refresh);
      window.removeEventListener('storage', heard);
    };
  }, [env, key, shared]);
  return [value, next => (env.localStorage.setItem(key, next), setValue(next))];
}

export type Loaded<Value> = {value: Value | undefined; failure: string | undefined; retry(): void; reread(): void};

/** A page's read of the daemon, the same for every page that waits on one. Until it answers the page shows its
 * placeholder, and keeps it while the daemon is still starting. A first read that fails is `failure`, which the page shows
 * as the shell's `PageFailed` with `retry`; while the daemon is not answering it is also asked again every 2 s, so the
 * page comes back on its own. A later read
 * (`reread`, or a changed `deps`) that fails keeps what the page shows and tells `onStale`. */
export function useLoaded<Value>(read: () => Promise<Value>, deps: readonly unknown[] = [], onStale?: (failure: unknown) => void): Loaded<Value> {
  const [state, setState] = useState<{value: Value} | {failure: string}>();
  const [asked, setAsked] = useState(0);
  const hasValue = useRef(false);
  useEffect(() => {
    let isCurrent = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = () =>
      void read().then(
        value => (isCurrent ? ((hasValue.current = true), setState({value})) : undefined),
        failure => {
          if (!isCurrent) return;
          if (hasValue.current) return onStale?.(failure);
          // A daemon that is still starting is not a failure to show: the placeholder stays until it answers.
          if (!isNotReady(failure)) setState({failure: failureText(failure)});
          if (isUnreachable(failure)) timer = setTimeout(ask, RETRY_MS);
        },
      );
    ask();
    return () => {
      isCurrent = false;
      clearTimeout(timer);
    };
    // `read` and `onStale` are the page's own functions and do not change what is read.
  }, [asked, ...deps]);
  return {
    value: state && 'value' in state ? state.value : undefined,
    failure: state && 'failure' in state ? state.failure : undefined,
    retry: () => (setState(undefined), setAsked(count => count + 1)),
    reread: () => setAsked(count => count + 1),
  };
}

/** Asks again every so often while the page is in front; `everyMs` reads the latest answer. */
export function usePolled<Answer>(ask: () => Promise<Answer>, everyMs: (answer: Answer | undefined) => number, isPaused = false): [Answer | undefined, () => void] {
  const [answer, setAnswer] = useState<Answer>();
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    if (isPaused) return;
    let isCurrent = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let latest: Answer | undefined;
    const once = async () => {
      if (document.hidden) return void (timer = setTimeout(once, 1_000));
      // An ask that fails (the daemon away, the account not resolved) keeps the last answer and is asked again in turn.
      const next = await ask().then(answer => ({answer}), () => undefined);
      if (!isCurrent) return;
      if (next) setAnswer((latest = next.answer));
      timer = setTimeout(once, everyMs(latest));
    };
    void once();
    return () => {
      isCurrent = false;
      clearTimeout(timer);
    };
    // `ask` and `everyMs` are the page's own functions and do not change what is polled.
  }, [asked, isPaused]);
  return [answer, () => setAsked(count => count + 1)];
}
