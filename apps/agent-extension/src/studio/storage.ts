import {t} from '../strings/t.ts';
import {bootstrapTabs, injection, registerCode, registerHides, registerSite, releaseSite, siteId, type UserScripts} from './registration.ts';
import {initial, keyFor, previewChannel, type Adjustment, type Style} from './model.ts';

type PreviewPort = {
  postMessage(message: {origin: string; adjustment: Adjustment}): void;
  disconnect(): void;
  onDisconnect: {addListener(listener: () => void): void};
};
type Tab = {id?: number; url?: string; windowId: number};
type StudioBrowser = {
  runtime: {getURL(path: string): string};
  storage: {
    onChanged: {addListener(callback: (changes: Record<string, {newValue?: Partial<Style>}>, area: string) => void): void};
    local: {
      get(key: string): Promise<Record<string, Partial<Style>>>;
      set(items: Record<string, Style>): Promise<void>;
      remove(key: string): Promise<void>;
      getKeys(): Promise<string[]>;
    };
  };
  windows: {update(id: number, options: {focused: true}): Promise<unknown>; getCurrent(): Promise<{id: number}>};
  tabs: {
    connect(tabId: number, options: {name: string; frameId: number}): PreviewPort;
    get(id: number): Promise<Tab>;
    query(options: {url: string}): Promise<Tab[]>;
    update(id: number, options: {active: true}): Promise<unknown>;
    reload(id: number): Promise<void>;
    onRemoved: {addListener(callback: (id: number) => void): void};
    onUpdated: {addListener(callback: (id: number, update: {url?: string}) => void): void};
  };
  scripting: Parameters<typeof registerSite>[0] & {
    executeScript<T>(options: {target: {tabId: number; allFrames?: boolean}; files?: string[]; func?: (...args: never[]) => T; args?: unknown[]; injectImmediately?: true}): Promise<{result?: Awaited<T>}[]>;
  };
  userScripts?: UserScripts;
  auxBrowserPreferences: {commitCommand(command: {kind: 'studioScripts'; enabled: boolean}): Promise<{enabled: boolean}>};
};
export const browser = (globalThis as typeof globalThis & {chrome: StudioBrowser}).chrome;
const local = browser.storage.local;

// Chromium can return object keys in a different order after serialization.
export function sameStyle(a: Style, b: Style) {
  for (const key of Object.keys(initial) as (keyof Style)[]) {
    if (key !== 'hidden' && a[key] !== b[key]) return false;
  }
  return sameRules(a.hidden, b.hidden);
}

function sameRules(a: Style['hidden'], b: Style['hidden']) {
  return a.length === b.length && a.every((rule, i) => {
    const other = b[i]!;
    return rule.selector === other.selector && rule.path === other.path &&
      rule.page === other.page && rule.zap === other.zap && rule.frame === other.frame && JSON.stringify(rule.hosts) === JSON.stringify(other.hosts) &&
      rule.label === other.label && rule.count === other.count && !!rule.paused === !!other.paused;
  });
}

export function studio(url: URL, tabId: number) {
  const {origin} = url;
  const key = keyFor(origin);
  const id = siteId(url);
  const target = {tabId};
  let connected = false;
  const read = async (): Promise<Style> => ({...initial, ...(await local.get(key))[key]});
  function watch(update: () => void) {
    browser.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !Object.hasOwn(changes, key)) return;
      if (!changes[key]?.newValue) connected = false;
      update();
    });
  }

  async function page() {
    const tab = await browser.tabs.get(tabId);
    if (!tab.url || new URL(tab.url).origin !== origin) throw new Error(t('This tab changed sites. Reopen Site Studio.'));
    return tab;
  }

  async function connect() {
    if (connected) return;
    await registerSite(browser.scripting, url);
    // Existing documents predate the registration. The bootstrap is idempotent.
    await bootstrapTabs(browser, url, injection, false);
    connected = true;
  }

  function beginPreview() {
    let closed = false;
    let port: PreviewPort | undefined;
    let frame = 0;
    let latest: Adjustment | undefined;
    function send() {
      frame = 0;
      if (!port || !latest) return;
      port.postMessage({origin, adjustment: latest});
    }
    // On an unstyled site, install just the idempotent document listener.
    // Persistent registration waits until the first committed edit.
    async function start() {
      await page();
      if (!connected) await browser.scripting.executeScript({target, files: [injection], injectImmediately: true});
      if (closed) return;
      port = browser.tabs.connect(tabId, {name: previewChannel, frameId: 0});
      port.onDisconnect.addListener(() => {port = undefined;});
      send();
    }
    // Navigation can destroy the document before the connection opens.
    // The save path rechecks the target and reports any injection failure.
    void start().catch(() => {});
    return {
      update({brightness, contrast, saturation, hue, size, spacing}: Style) {
        latest = {brightness, contrast, saturation, hue, size, spacing};
        if (port && !frame) frame = requestAnimationFrame(send);
      },
      close() {
        closed = true;
        cancelAnimationFrame(frame);
        port?.disconnect();
      },
    };
  }

  async function script(style: Style) {
    const js = browser.userScripts;
    if (!js) {
      if (style.javascript.trim() && style.enabled) throw new Error(t('Allow user scripts in Code first.'));
      return;
    }
    await registerCode(js, url, style);
  }

  async function save(style: Style, expected: Style) {
    // A page that can't take the changes says so before anything is saved.
    // Wait outside the lock, as a frozen document answers only once it thaws.
    await page();
    if (!connected && !sameStyle(style, initial)) await browser.scripting.executeScript({target, files: [injection], injectImmediately: true});
    return navigator.locks.request(id, async () => {
      await page();
      const previous = await read();
      if (!sameStyle(previous, expected)) return previous;
      const reset = sameStyle(style, initial);
      if (!reset) await connect();
      const changed = previous.javascript !== style.javascript || (previous.enabled !== style.enabled && !!style.javascript);
      const rulesChanged = !sameRules(previous.hidden, style.hidden);
      try {
        if (rulesChanged) await registerHides(browser, url, style.hidden);
        if (changed) await script(style);
        if (reset) await local.remove(key);
        else await local.set({[key]: style});
      } catch (error) {
        if (rulesChanged) await registerHides(browser, url, previous.hidden);
        if (changed) await script(previous);
        throw error;
      }
      if (reset) {
        connected = false;
        await releaseSite(browser.scripting, url, await local.getKeys());
      }
      return null;
    });
  }
  return {read, watch, page, save, beginPreview};
}
