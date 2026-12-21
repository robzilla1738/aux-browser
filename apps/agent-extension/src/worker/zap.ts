import {keyFor, type Hidden, type Style} from '../studio/model.ts';
import {registerHides, siteId} from '../studio/registration.ts';
import type {Sender, WorkerChrome} from './chrome.ts';
import type {Message} from './router.ts';

// Only the isolated script injected by the native menu sends this message.
// Resolve both origins from Chromium. Never take a storage key from the page.
export async function saveZap(chrome: WorkerChrome, message: Message, sender: Sender) {
  const site = URL.parse(sender.tab?.url ?? '');
  const source = URL.parse(sender.url ?? '');
  const web = (url: URL | null): url is URL => url?.protocol === 'https:' || url?.protocol === 'http:';
  if (!web(site) || !web(source) ||
      sender.origin !== source.origin || sender.frameId === undefined || !sender.documentId) return;
  const frame = sender.frameId ? source.origin : undefined;
  if (!frame && source.origin !== site.origin) return;
  const page = frame ? site.pathname : undefined;
  const key = keyFor(site.origin);
  return navigator.locks.request(siteId(site), async () => {
    const style = (await chrome.storage.local.get(key))[key] as Partial<Style> | undefined;
    const previous = style?.hidden ?? [];
    let hidden: Hidden[];
    let zap: string | undefined;
    if (typeof message.undo === 'string') {
      hidden = previous.filter(rule => rule.zap !== message.undo || rule.frame !== frame);
      if (hidden.length === previous.length) return {ok: true};
    } else {
      if (style?.enabled === false) return {paused: true};
      // Nothing from a private window outlives it.
      if (sender.tab?.incognito) return {temporary: true};
      const {selector, label, path, hosts} = message;
      if (typeof selector !== 'string' || !selector || typeof label !== 'string' || path !== source.pathname) return;
      if (hosts !== undefined && (!Array.isArray(hosts) || !hosts.every(host => typeof host === 'string'))) return;
      const duplicate = previous.some(rule => !rule.paused && rule.selector === selector &&
        rule.frame === frame && (!rule.page || rule.page === page) && (!rule.path || rule.path === path) &&
        JSON.stringify(rule.hosts) === JSON.stringify(hosts));
      if (duplicate) {
        await registerHides(chrome, site, previous);
        return {duplicate: true};
      }
      zap = crypto.randomUUID();
      hidden = [{selector, hosts, label, count: 1, path: source.pathname, frame, page, zap}, ...previous];
    }
    const empty = !hidden.length && style && Object.keys(style).length === 1;
    try {
      await registerHides(chrome, site, hidden);
      if (empty) await chrome.storage.local.remove(key);
      else await chrome.storage.local.set({[key]: {...style, hidden}});
    } catch (error) {
      await registerHides(chrome, site, previous);
      throw error;
    }
    return {ok: true, zap};
  });
}
