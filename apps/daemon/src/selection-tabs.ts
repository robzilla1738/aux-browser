import {Type} from 'typebox';
import {z} from 'zod';

export const selectionBrowser = z.object({
  accountId: z.number().int(), profileId: z.string().min(1), browserMode: z.enum(['default', 'incognito']),
  windowId: z.number().int(), tabId: z.number().int(),
});

type Tab = {id?: number; windowId?: number};
type TabsApi = (method: 'chrome.tabs.get' | 'chrome.tabs.create', input: number | {windowId: number; active: false; url: string}) => Promise<Tab>;

/** One transform can have several, even concurrent, tool calls. Keep successful opens
 * through the turn and let the model retry just the destinations that failed. */
export function selectionTabs({tabId, windowId}: z.infer<typeof selectionBrowser>, api: TabsApi, allowed: (url: string) => boolean) {
  const opened = new Map<string, Promise<number>>();
  async function create(url: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const tab = await api('chrome.tabs.create', {windowId, active: false, url});
    if (tab.id === undefined || tab.windowId !== windowId) throw Error('The browser did not confirm the new tab.');
    return tab.id;
  }
  return {
    name: 'open_tabs', label: 'Open tabs',
    description: 'Open the web pages the user requested in new background tabs in the selection’s window. For named sites, use their official addresses. Report only confirmed opens.',
    parameters: Type.Object({urls: Type.Array(Type.String(), {minItems: 1})}),
    async execute(_id: string, {urls}: {urls: string[]}, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const source = await api('chrome.tabs.get', tabId);
      if (source.id !== tabId || source.windowId !== windowId) throw Error('The selection’s tab moved or closed.');
      const results = new Map<string, {tabId: number} | {error: string}>();
      for (const address of urls) {
        signal?.throwIfAborted();
        const parsed = URL.parse(address);
        if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) {
          results.set(address, {error: 'Provide a complete web address.'});
          continue;
        }
        const url = parsed.href;
        if (results.has(url)) continue;
        if (!allowed(url)) {
          results.set(url, {error: 'Browser access for this page is restricted by your settings.'});
          continue;
        }
        const opening = opened.get(url) ?? create(url, signal);
        opened.set(url, opening);
        try {
          results.set(url, {tabId: await opening});
        } catch (error) {
          if (opened.get(url) === opening) opened.delete(url);
          results.set(url, {error: error instanceof Error ? error.message : 'Could not open the page.'});
        }
      }
      const details = Array.from(results, ([url, result]) => ({url, ...result}));
      return {content: [{type: 'text' as const, text: JSON.stringify(details)}], details};
    },
  };
}
