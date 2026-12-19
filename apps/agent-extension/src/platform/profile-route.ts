import {t} from '../strings/t.ts';

export type Profile = {accountId?: number; isLocked?: boolean; chromiumProfileId?: string; profilePath?: string};
type Binding = {profileId?: string; profilePath?: string};
export type Summary = {accounts?: {id: number; profileBindings?: Binding[]}[]};

export type ProfileRouteHost = {
  /** `chrome.auxAccount.getProfileContext()`. */
  context(): Promise<Record<string, unknown> | null | undefined>;
  /** `chrome.auxAccount.getProfiles()`, for a profile bound at version 1 or later. */
  profiles(): Promise<Profile[]>;
  /** `accounts.summary()`, for an older binding. */
  summary(): Promise<Summary>;
  /** `chrome.auxAccount.openProfileRoute`; absent outside Aux. */
  open: ((request: Record<string, string>) => Promise<unknown>) | undefined;
  /** This page's full address when the route began. */
  href: string;
};

/** The account a `#/u/<n>…` address names, when it names one by number. */
export const routeAccount = (hash: string): string | undefined => /^#\/u\/(\d+)(?=[/?]|$)/.exec(hash)?.[1];

/** The same address on another account. */
export const onAccount = (hash: string, accountId: string): string => hash.replace(/^#\/u\/[^/?]+/, `#/u/${accountId}`);

/** Whether a page may open another profile: an extension page serving main.html's routes, shown, not incognito,
 * and reached by a fresh navigation (not a reload or a step back or forward). */
export function mayOpenProfiles(page: {protocol: string; pathname: string; isVisible: boolean; isIncognito: boolean; navigation: string | undefined}): boolean {
  return page.protocol === 'chrome-extension:' && ['/main.html', '/newtab.html', '/aux-app.html', '/aux-settings.html'].includes(page.pathname) && page.isVisible && !page.isIncognito && page.navigation === 'navigate';
}

/** Opens account `n`'s own profile at this address's path. Settles with an error to show when the choice is not the
 * page's to make (several profiles fit); with nothing when it opened one, or when none fits. */
export async function openOtherProfile(n: number, host: ProfileRouteHost): Promise<string | undefined> {
  if (!host.open) return undefined;
  const path = new URL(host.href).hash.slice(1);
  const request = {sourceUrl: host.href, url: `${new URL('main.html', host.href).href}#${path}`};
  const context = await host.context();
  if (Number(context?.bindingVersion ?? 0) >= 1) {
    const fitting = (await host.profiles()).filter(profile => profile.accountId === n && !profile.isLocked);
    if (fitting.length > 1) return t('Select the browser profile to open from the profile menu.');
    const [profile] = fitting;
    if (!profile?.chromiumProfileId || !profile.profilePath) return undefined;
    await host.open({profileId: profile.chromiumProfileId, chromiumProfileId: profile.chromiumProfileId, profilePath: profile.profilePath, ...request});
    return undefined;
  }
  const bindings = ((await host.summary()).accounts?.find(account => account.id === n)?.profileBindings ?? []).filter(binding => binding.profilePath);
  if (bindings.length > 1) return t('This account uses several browser profiles. Choose the one you want to open.');
  const [binding] = bindings;
  if (!binding?.profileId || !binding.profilePath) return undefined;
  await host.open({profileId: binding.profileId, profilePath: binding.profilePath, ...request});
  return undefined;
}
