// `Aux.browserSetting`: the agent's settings tool reaching the browser's own settings (apps/daemon/src/agent/settings-control.ts),
// through the same calls Settings' pages make. Only the getters, setters and calls the shared list names run
// (shared/browser-settings.ts), and only the storage keys a setting is kept under: the profile's, and the extension's own
// `localStorage`, which the worker reaches through its offscreen page (notification/page.ts).
import {settingAccess} from './setting-access.ts';
import type {BrowserSettingApi} from '../../../shared/browser-settings.ts';
import type {Command} from './commands.ts';
import type {Lease} from './lease.ts';

type Namespace = Record<string, unknown> | undefined;
type Store = {get(key: string): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void>};
export type BrowserSettingDeps = {
  /** chrome.auxBrowserPreferences, chrome.auxMiniPopup and chrome.auxAdblock, each absent where the browser lacks it. */
  apis: Record<Exclude<BrowserSettingApi, 'storage' | 'pageStorage'>, Namespace>;
  storage: Store;
  /** The extension's `localStorage`, through the offscreen page, made when it is not there. */
  pageStorage: Store;
  lease: Lease;
  /** After a browser call the agent made, as Settings tells the worker after its own saves (Experiments' switches). */
  called?(method: string): Promise<void>;
};

export function browserSettingCommand({apis, storage, pageStorage, lease, called}: BrowserSettingDeps): Command {
  return async params => {
    const {BROWSER_METHODS, BROWSER_STORAGE_KEYS, PAGE_STORAGE_KEYS} = await settingAccess();
    const {api, method, args, key} = params as {api?: BrowserSettingApi; method?: string; args?: unknown[]; key?: string};
    if (api === 'storage' || api === 'pageStorage') {
      const [store, keys] = api === 'storage' ? [storage, BROWSER_STORAGE_KEYS] : [pageStorage, PAGE_STORAGE_KEYS];
      if (!key || !keys.has(key)) throw new Error(`${String(key)} is not a setting Aux keeps.`);
      if (!Object.hasOwn(params, 'value')) return {value: (await store.get(key))[key] ?? null};
      if (api === 'pageStorage' && typeof params.value !== 'string') throw new Error(`${key} is kept as text.`);
      await lease.physical(api === 'storage' ? 'chrome-local-set' : 'page-local-set', () => store.set({[key]: params.value}));
      return {value: params.value};
    }
    const name = `${api}.${method}`;
    if (!api || !method || BROWSER_METHODS.get(name) !== api) throw new Error(`${name} is not a browser setting Aux offers.`);
    const namespace = apis[api], call = namespace?.[method];
    if (typeof call !== 'function') throw new Error(`This browser has no ${name}.`);
    const value = await lease.physical(`native-setting-${method}`, () => Promise.resolve((call as (...given: unknown[]) => unknown).apply(namespace, args ?? [])));
    await called?.(method);
    return {value: value ?? null};
  };
}
