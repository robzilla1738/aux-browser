import type {Daemon} from './daemon.ts';
import {mayOpenProfiles, onAccount, openOtherProfile, routeAccount, type Profile, type Summary} from './profile-route.ts';

/** What this needs of the browser: the page's incognito flag and the account namespace's profile calls. */
export type AccountChrome = {
  extension: {inIncognitoContext: boolean};
  auxAccount: {getProfileContext(): Promise<Record<string, unknown> | null | undefined>; getProfiles?(): Promise<Profile[]>; openProfileRoute?(request: Record<string, string>): Promise<unknown>};
};

export async function followAccount(browser: AccountChrome, thisAccount: string, daemon: Pick<Daemon, 'query'>, onError: (message: string) => void): Promise<boolean> {
  const named = routeAccount(location.hash);
  if (named === undefined || named === thisAccount) return false;
  const page = {
    protocol: location.protocol,
    pathname: location.pathname,
    isVisible: document.visibilityState === 'visible',
    isIncognito: browser.extension.inIncognitoContext,
    navigation: (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type,
  };
  if (mayOpenProfiles(page)) {
    const error = await openOtherProfile(Number(named), {
      context: () => browser.auxAccount.getProfileContext(),
      profiles: async () => (await browser.auxAccount.getProfiles?.()) ?? [],
      summary: async () => (await daemon.query('accounts.summary')) as Summary,
      open: browser.auxAccount.openProfileRoute?.bind(browser.auxAccount),
      href: location.href,
    }).catch(() => undefined);
    if (error) onError(error);
  }
  location.replace(onAccount(location.hash, thisAccount));
  return true;
}
