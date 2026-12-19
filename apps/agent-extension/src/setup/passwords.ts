import {t} from '../strings/t.ts';

export type ProviderId = '1password' | 'apple-passwords' | 'bitwarden' | 'dashlane' | 'lastpass' | 'nordpass' | 'proton-pass';
export type Provider = {id: ProviderId; name: string; /** Its Chrome extension (Apple Passwords' is iCloud Passwords). */ extension: string};

/** The provider list (5.4), fixed and in this order. */
export const PROVIDERS: readonly Provider[] = [
  {id: '1password', name: '1Password', extension: 'aeblfdkhhhdcdjpifhhbdiojplfjncoa'},
  {id: 'apple-passwords', name: 'Apple Passwords', extension: 'pejdijmoenmkgeppbflobdenhhabjlaj'},
  {id: 'bitwarden', name: 'Bitwarden', extension: 'nngceckbapebfimnlniiiahkandclblb'},
  {id: 'dashlane', name: 'Dashlane', extension: 'fdjamakpfbbddfjaooikfcpapjohcfmg'},
  {id: 'lastpass', name: 'LastPass', extension: 'hdokiejnpimakedhajhdlcegeplioahd'},
  {id: 'nordpass', name: 'NordPass', extension: 'eiaeiblijfjekdanodkjadfinkhbfgcd'},
  {id: 'proton-pass', name: 'Proton Pass', extension: 'ghmbeldphafepmbegfdlkpapadhbakde'},
];
/** Open the manager's extension from setup. */
export const storePage = (provider: Provider): string => `https://chromewebstore.google.com/detail/${provider.extension}`;

export type Found = {id: string; metadata?: {currentProfileInstalled?: boolean}};
export type Connection = {connectionId: string; provider: string};

/** The list (5.2): the found managers first, in the order found, then those connected here, then the others in the list's order. */
export function tiles(found: readonly Found[], connected: readonly string[] = []): {detected: Provider[]; others: Provider[]} {
  // A manager connected here is listed at the top with the found ones, so its state and its extension stay in view.
  const ids = [...new Set([...found.map(each => each.id), ...connected])];
  const detected = ids.flatMap(id => PROVIDERS.filter(provider => provider.id === id));
  return {detected, others: PROVIDERS.filter(provider => !detected.includes(provider))};
}

/** The dialog's main button: "Next" with a selection (it connects the chosen manager) or while nothing is connected, else
 * "Finish"; disabled with neither a selection nor a connection. */
export function mainButton(selected: string | undefined, connectedCount: number): {label: string; isDisabled: boolean; goes: 'connect' | 'finish'} {
  return {label: selected || !connectedCount ? t('Next') : t('Finish'), isDisabled: !selected && !connectedCount, goes: selected ? 'connect' : 'finish'};
}

export const isInstalled = (provider: Provider, found: readonly Found[]): boolean =>
  found.some(each => each.id === provider.id && each.metadata?.currentProfileInstalled);

/** Saving a preference does not install the extension in this Space. */
export function connectedToast(provider: Provider, found: readonly Found[]): string {
  return isInstalled(provider, found) ? t('{1} preference saved. Its extension is installed.', provider.name) : t('{1} preference saved. Add its extension to use it in this Space.', provider.name);
}
