// A page's icon, as Aux's own pages draw it. The pages' policy admits no host's pictures,
// so an icon is never drawn by a site's address: it comes from the browser's own favicon store, through the extension's
// `/_favicon/` route (the `favicon` permission), which answers from what the browser already holds and asks no site.

declare const chrome: {runtime?: {getURL?(path: string): string}} | undefined;

const route = (): string | undefined => (typeof chrome !== 'undefined' ? chrome.runtime?.getURL?.('/_favicon/') : undefined);
const isWeb = (address: string): boolean => /^https?:\/\//i.test(address);

/** The browser's icon for a web page, at 16, 32, 64 or 96; nothing for an address that is no web page, or outside the extension. */
export function faviconOf(pageUrl: string | undefined, size = 32, base = route()): string | undefined {
  return base && pageUrl && isWeb(pageUrl) ? `${base}?${new URLSearchParams({pageUrl, size: String(size)})}` : undefined;
}

/** A tab's icon: the one it carries when that is bytes or one of the browser's own files (`data:`, `chrome:`, an
 * extension's), never a site's address; else the browser's icon for the tab's page. */
export function tabIconOf(tab: {url?: string | undefined; faviconUrl?: string | undefined}, size = 32, base = route()): string | undefined {
  const carried = tab.faviconUrl && /^(?:data|blob|chrome|chrome-extension):/i.test(tab.faviconUrl) ? tab.faviconUrl : undefined;
  return carried ?? faviconOf(tab.url, size, base);
}
