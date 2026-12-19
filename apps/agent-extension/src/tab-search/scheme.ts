import type {AuxChrome} from '../platform/chrome.ts';

export const SCHEME_KEY = 'aux.browserColorScheme.v2';

export async function applyColorScheme(chrome: AuxChrome, root: HTMLElement, incognito = false): Promise<void> {
  const isIncognito = incognito || chrome.extension.inIncognitoContext;
  if (isIncognito) root.dataset.auxIncognito = '';
  else delete root.dataset.auxIncognito;
  const answer = isIncognito ? 'dark' : await chrome.auxBrowserPreferences.getBrowserColorScheme();
  const scheme = answer === 'light' || answer === 'dark' ? answer : undefined;
  if (root.dataset.auxScheme === scheme) return;
  // Colours change at once, not through each element's own transition: tokens.css turns transitions off
  // while data-aux-switching is set, and reading a computed style applies the new colours under it.
  root.dataset.auxSwitching = '';
  if (scheme) root.dataset.auxScheme = scheme;
  else delete root.dataset.auxScheme;
  void getComputedStyle(root).color;
  delete root.dataset.auxSwitching;
}
