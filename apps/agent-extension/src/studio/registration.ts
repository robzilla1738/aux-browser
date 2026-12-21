import {initial, keyFor, type Hidden, type Style} from './model.ts';

type Registration = {id: string; matches: string[]; js: string[]; runAt: 'document_start'; persistAcrossSessions: true; allFrames: boolean};
export type Scripting = {
  getRegisteredContentScripts(filter: {ids: string[]}): Promise<{matches: string[]; allFrames?: boolean; js?: string[]}[]>;
  registerContentScripts(items: Registration[]): Promise<void>;
  updateContentScripts(items: Registration[]): Promise<void>;
  unregisterContentScripts(filter: {ids: string[]}): Promise<void>;
};

export const hideScript = 'aux-content/studio-hide.js';
export const injection = 'aux-content/studio.js';
const pattern = (site: URL) => site.protocol + '//' + site.hostname + '/*';
export const siteId = (site: URL) => 'aux-studio-' + encodeURIComponent(pattern(site));

// The editor and the worker serialize changes under siteId. Chromium's URL
// patterns ignore ports. The injected sheet checks both origins and the path.
export function registerSite(api: Scripting, site: URL) {
  return register(api, siteId(site), [pattern(site)], false, injection);
}

type UserScript = {id: string; matches: string[]; js: {code: string}[]; world: 'USER_SCRIPT'; worldId: string; runAt: 'document_idle'};
export type UserScripts = {
  getScripts(filter: {ids: string[]}): Promise<{js?: {code?: string}[]}[]>;
  register(scripts: UserScript[]): Promise<void>;
  update(scripts: UserScript[]): Promise<void>;
  unregister(filter: {ids: string[]}): Promise<void>;
};

export async function registerCode(api: UserScripts, site: URL, {enabled, javascript}: Pick<Style, 'enabled' | 'javascript'>) {
  const id = 'aux-studio-code-' + encodeURIComponent(site.origin);
  const [existing] = await api.getScripts({ids: [id]});
  if (!enabled || !javascript.trim()) {
    if (existing) await api.unregister({ids: [id]});
    return;
  }
  // Chromium match patterns omit ports. Limit execution to this exact origin.
  const code = 'if (location.origin === ' + JSON.stringify(site.origin) + ') {\n' + javascript + '\n}';
  const item: UserScript = {id, matches: [pattern(site)], js: [{code}], world: 'USER_SCRIPT', worldId: 'aux-studio', runAt: 'document_idle'};
  if (!existing) await api.register([item]);
  else if (existing.js?.[0]?.code !== code) await api.update([item]);
}

type Browser = {
  tabs: {query(filter: {url: string}): Promise<{id?: number; url?: string; discarded?: boolean}[]>};
  scripting: Scripting & {
    executeScript(options: {target: {tabId: number; allFrames: boolean}; files: string[]; injectImmediately: true}): Promise<unknown>;
  };
};

// Keep hiding independent of the appearance editor. A site with only a
// direct zap never needs the design renderer or its preview port.
export async function registerHides(browser: Browser, site: URL, rules: Hidden[]) {
  const frames = rules.flatMap(rule => rule.frame ? [pattern(new URL(rule.frame))] : []);
  const matches = rules.length ? [...new Set([pattern(site), ...frames])].sort() : [];
  const allFrames = !!frames.length;
  const id = 'aux-studio-frame-' + encodeURIComponent(site.origin);
  if (!await register(browser.scripting, id, matches, allFrames, hideScript)) return;
  // The first registration only covers future documents. Bootstrap other
  // open copies, including the top document for an embedded target.
  await bootstrapTabs(browser, site, hideScript, allFrames);
}

// Discarded tabs will pick up the registration on load. A frozen document
// can defer execution until thaw, so never hold the save lock on its reply.
// A page can also load forever, so don't wait for it to finish.
// Each listener reads the current record on startup as well as on changes.
export async function bootstrapTabs(browser: Browser, site: URL, file: string, allFrames: boolean) {
  const tabs = await browser.tabs.query({url: pattern(site)});
  for (const tab of tabs) {
    if (tab.discarded || tab.id === undefined || URL.parse(tab.url ?? '')?.origin !== site.origin) continue;
    const target = {tabId: tab.id, allFrames};
    void browser.scripting.executeScript({target, files: [file], injectImmediately: true}).catch(() => {});
  }
}

async function register(api: Scripting, id: string, matches: string[], allFrames: boolean, file: string) {
  const [existing] = await api.getRegisteredContentScripts({ids: [id]});
  if (!matches.length) {
    if (existing) await api.unregisterContentScripts({ids: [id]});
    return;
  }
  const item: Registration = {id, matches, js: [file], runAt: 'document_start', persistAcrossSessions: true, allFrames};
  if (existing?.js?.length === 1 && existing.js[0] === file &&
      !!existing.allFrames === allFrames && existing.matches.join() === matches.join()) return false;
  if (existing) await api.updateContentScripts([item]);
  else await api.registerContentScripts([item]);
  return true;
}

// An update of the extension clears everything it registered, while the saved
// settings stay. Register each site again and reach the pages already open.
export async function restoreSites(browser: Browser & {userScripts?: UserScripts; storage: {local: Storage}}, failed: (error: unknown) => void) {
  const {local} = browser.storage;
  const prefix = keyFor('');
  await Promise.all((await local.getKeys()).filter(key => key.startsWith(prefix)).map(async key => {
    const site = new URL(key.slice(prefix.length));
    await navigator.locks.request(siteId(site), async () => {
      const record = (await local.get(key))[key] as Partial<Style> | undefined;
      if (!record) return;
      // A record of direct zaps alone has no appearance to apply.
      if (Object.keys(record).some(name => name !== 'hidden') && await registerSite(browser.scripting, site)) {
        await bootstrapTabs(browser, site, injection, false);
      }
      await registerHides(browser, site, record.hidden ?? []);
      if (browser.userScripts) await registerCode(browser.userScripts, site, {...initial, ...record});
    });
  }).map(site => site.catch(failed)));
}
type Storage = {get(key: string): Promise<Record<string, unknown>>; getKeys(): Promise<string[]>};

// Ports share Chromium's match pattern but have separate settings. Only
// retire the listener after the last origin using that pattern is gone.
export async function releaseSite(api: Scripting, site: URL, keys: string[]) {
  const prefix = keyFor('');
  const used = keys.some(key => key.startsWith(prefix) && pattern(new URL(key.slice(prefix.length))) === pattern(site));
  if (!used) await register(api, siteId(site), [], false, injection);
}
