import {initial, keyFor, type Hidden, type Style} from './model.ts';

type Registration = {id: string; matches: string[]; js: string[]; runAt: 'document_start'; persistAcrossSessions: true; allFrames: boolean};
type ContentScript = {id: string; matches: string[]; allFrames?: boolean; js?: string[]};
export type Scripting = {
  getRegisteredContentScripts(filter: {ids: string[]}): Promise<ContentScript[]>;
  registerContentScripts(items: Registration[]): Promise<void>;
  updateContentScripts(items: Registration[]): Promise<void>;
  unregisterContentScripts(filter: {ids: string[]}): Promise<void>;
};

export const hideScript = 'aux-content/studio-hide.js';
export const injection = 'aux-content/studio.js';
const hideId = (site: URL) => 'aux-studio-frame-' + encodeURIComponent(site.origin);
const codeId = (site: URL) => 'aux-studio-code-' + encodeURIComponent(site.origin);
const pattern = (site: URL) => site.protocol + '//' + site.hostname + '/*';
export const siteId = (site: URL) => 'aux-studio-' + encodeURIComponent(pattern(site));

// The editor and the worker serialize changes under siteId. Chromium's URL
// patterns ignore ports. The injected sheet checks both origins and the path.
export function registerSite(api: Scripting, site: URL, scripts?: Map<string, ContentScript>) {
  return register(api, siteId(site), [pattern(site)], false, injection, scripts);
}

type UserScript = {id: string; matches: string[]; js: {code: string}[]; world: 'USER_SCRIPT'; worldId: string; runAt: 'document_idle'};
type RegisteredCode = {id: string; js?: {code?: string}[]};
export type UserScripts = {
  getScripts(filter: {ids: string[]}): Promise<RegisteredCode[]>;
  register(scripts: UserScript[]): Promise<void>;
  update(scripts: UserScript[]): Promise<void>;
  unregister(filter: {ids: string[]}): Promise<void>;
};

export async function registerCode(api: UserScripts, site: URL, {enabled, javascript}: Pick<Style, 'enabled' | 'javascript'>, scripts?: Map<string, RegisteredCode>) {
  const id = codeId(site);
  const existing = scripts ? scripts.get(id) : (await api.getScripts({ids: [id]}))[0];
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
export async function registerHides(browser: Browser, site: URL, rules: Hidden[], scripts?: Map<string, ContentScript>) {
  const frames = rules.flatMap(rule => rule.frame ? [pattern(new URL(rule.frame))] : []);
  const matches = rules.length ? [...new Set([pattern(site), ...frames])].sort() : [];
  const allFrames = !!frames.length;
  if (!await register(browser.scripting, hideId(site), matches, allFrames, hideScript, scripts)) return;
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

async function register(api: Scripting, id: string, matches: string[], allFrames: boolean, file: string, scripts?: Map<string, ContentScript>) {
  const existing = scripts ? scripts.get(id) : (await api.getRegisteredContentScripts({ids: [id]}))[0];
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

type SavedSite = {site: URL; key: string};
type RestoreBrowser = Browser & {userScripts?: UserScripts; storage: {local: Storage}};
type Storage = {get(keys: string | string[]): Promise<Record<string, unknown>>; getKeys(): Promise<string[]>};

function byId<T extends {id: string}>(scripts: PromiseSettledResult<T[] | undefined>) {
  return scripts.status === 'fulfilled' && scripts.value ? new Map(scripts.value.map(script => [script.id, script])) : undefined;
}

async function snapshot(browser: RestoreBrowser, sites: SavedSite[]) {
  const ids = new Set(sites.flatMap(({site}) => [siteId(site), hideId(site)]));
  // If one bulk read fails, repeat just that lookup per site. A disabled
  // userScripts permission must not prevent restoring appearance or zaps.
  const [records, content, code] = await Promise.allSettled([
    Promise.resolve().then(() => browser.storage.local.get(sites.map(({key}) => key))),
    Promise.resolve().then(() => browser.scripting.getRegisteredContentScripts({ids: [...ids]})),
    Promise.resolve().then(() => browser.userScripts?.getScripts({ids: sites.map(({site}) => codeId(site))})),
  ]);
  return {records: records.status === 'fulfilled' ? records.value : undefined, content: byId(content), code: byId(code)};
}

// An update clears the extension's registrations. Restore each host under
// the same lock as the editor and zaps, including all ports of that host.
export async function restoreSites(browser: RestoreBrowser, failed: (error: unknown) => void) {
  const {local} = browser.storage;
  const prefix = keyFor('');
  const saved: SavedSite[] = [];
  for (const key of await local.getKeys()) {
    if (!key.startsWith(prefix)) continue;
    const site = URL.parse(key.slice(prefix.length));
    if (site) saved.push({key, site});
    else failed(new TypeError('Invalid Site Studio origin'));
  }

  if (!saved.length) return;

  type Snapshot = Awaited<ReturnType<typeof snapshot>>;
  async function restoreHost(sites: SavedSite[], current?: Snapshot) {
    let changed: boolean | undefined;
    for (const {site, key} of sites) {
      try {
        const record = (current?.records ?? await local.get(key))[key] as Partial<Style> | undefined;
        if (!record) continue;
        // One registration covers every port. Already-open pages still
        // need their own listener, except on sites with only direct zaps.
        if (Object.keys(record).some(name => name !== 'hidden')) {
          changed ??= await registerSite(browser.scripting, site, current?.content);
          if (changed) await bootstrapTabs(browser, site, injection, false);
        }
        await registerHides(browser, site, record.hidden ?? [], current?.content);
        if (browser.userScripts) await registerCode(browser.userScripts, site, {...initial, ...record}, current?.code);
      } catch (error) {
        failed(error);
      }
    }
  }

  // Snapshot only the locks we can take immediately. A site mid-edit waits
  // independently and reads fresh state once its writer releases the lock.
  const available: SavedSite[] = [];
  const batch = Promise.withResolvers<Snapshot>();
  const jobs = Array.from(Map.groupBy(saved, ({site}) => siteId(site)), ([id, sites]) => {
    const ready = Promise.withResolvers<void>();
    const done = navigator.locks.request(id, {ifAvailable: true}, async lock => {
      ready.resolve();
      if (!lock) return navigator.locks.request(id, () => restoreHost(sites));
      available.push(...sites);
      await restoreHost(sites, await batch.promise);
    }).catch(failed).finally(ready.resolve);
    return {ready: ready.promise, done};
  });
  await Promise.all(jobs.map(job => job.ready));
  if (available.length) batch.resolve(snapshot(browser, available));
  await Promise.all(jobs.map(job => job.done));
}

// Ports share Chromium's match pattern but have separate settings. Only
// retire the listener after the last origin using that pattern is gone.
export async function releaseSite(api: Scripting, site: URL, keys: string[]) {
  const prefix = keyFor('');
  const used = keys.some(key => key.startsWith(prefix) && pattern(new URL(key.slice(prefix.length))) === pattern(site));
  if (!used) await register(api, siteId(site), [], false, injection);
}
