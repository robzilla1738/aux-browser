// A page opened in Little Aux, the small window over the browser window (auxBrowserPreferences.openInLittleAux): a
// link in a chat (link-open.ts). Outside Aux, or where the browser can’t, it opens as a new tab.
type Preferences = {openInLittleAux?(url: string): Promise<void>};

export function openInLittleAux(url: string): void {
  const preferences = (globalThis as {chrome?: {auxBrowserPreferences?: Preferences}}).chrome?.auxBrowserPreferences;
  if (!preferences?.openInLittleAux) return void window.open(url, '_blank', 'noopener');
  preferences.openInLittleAux(url).catch(() => window.open(url, '_blank', 'noopener'));
}
