// The bridge commands that are a pass-through to one of Aux's native browser calls: background-worker.md
// 12c point 22, with the reply shapes of native-apis.md. The worker checks who is asking and for which
// profile, and neither builds nor reads the payload beyond that.
import type {CommandContext} from './bridge.ts';
import type {Command} from './commands.ts';
import type {Lease} from './lease.ts';

type Params = Record<string, unknown>;
type Native = (request: Params) => Promise<unknown>;

export type NativeDeps = {
  /** chrome.auxAccount.getProfileContext(), as the browser gives it. */
  profileContext(): Promise<Record<string, unknown>>;
  preferences: {validateTabReferences?: Native; routeBrowserLink?: Native; setFirstRestoreStatus?: Native; getOrganizationSyncState?: Native; applyRemoteOrganization?: Native; getOrganizationSnapshot?: (request?: Params) => Promise<unknown>};
  notification: {requestPermission?(tabId: number): Promise<boolean>; revokePermission?(origin: string): Promise<boolean>} | undefined;
  startImport: Native | undefined;
  tabOfTarget(targetId: string): Promise<number | undefined>;
  lease: Lease;
};

export const ERRORS = {
  otherProfile: 'Tab references belong to another browser profile.',
  regular: 'Regular profile binding required',
  /** Carries the daemon's code, so organization sync waits for the browser instead of failing (organizationSync.mjs). */
  notSignedIn: 'BROWSER_NOT_READY: this profile does not show the account’s sign-in yet.',
  cookies: 'Regular native cookie profile context is unavailable.',
  restore: 'The cookie restore did not complete.',
  unavailable: (call: string) => `This browser has no ${call}.`,
  noSpaces: 'Spaces unavailable in this build',
  spaceCancelled: 'Space lookup cancelled',
  noFrontWindow: 'no window of this profile is in front',
};

/** The eleven fields a cookie sync reads from the profile context. */
const COOKIE_FIELDS = ['profileId', 'boundAccountId', 'boundUserId', 'isRegularProfile', 'isOffTheRecord', 'hasAccountSession', 'accountAuthPaused', 'cookieRestorePending', 'browserContextId', 'cookieBindingEpoch', 'cookieRestoreEpoch'];

const isRegular = (context: Params) => context.isRegularProfile === true && context.isOffTheRecord === false;

export function createNative({profileContext, preferences, notification, startImport, tabOfTarget, lease}: NativeDeps): Record<string, Command> {
  const call = (name: keyof NativeDeps['preferences'], request: Params) => {
    const native = preferences[name];
    if (!native) throw new Error(ERRORS.unavailable(`auxBrowserPreferences.${name}`));
    return lease.physical(`native-${name}`, () => native(request));
  };

  /** A command for this regular profile only, named by the daemon itself. */
  async function regularRoute({route, isExplicit}: CommandContext) {
    if (route.browserMode !== 'default' || !isExplicit || !isRegular(await profileContext())) throw new Error(ERRORS.regular);
  }

  /** Organization sync writes for the signed-in account. Chromium binds the account to the profile a moment after the code
   * is accepted, and holds that binding while organization writes are pending; a restore applied before it delays it, then
   * is cut short by it. So an apply waits until this profile shows the route's account signed in. Reading the state stays
   * open to any account: memory lists a local account's Spaces with it. */
  async function signedInRoute(context: CommandContext) {
    await regularRoute(context);
    const profile = await profileContext();
    if (profile.boundAccountId !== context.route.accountId || profile.hasAccountSession !== true || profile.accountAuthPaused === true)
      throw new Error(ERRORS.notSignedIn);
  }

  /** Organization writes for a signed-out local account (live folders, Spaces import, shared collections).
   * Refuses any profile that shows a cloud sign-in, a paused sign-in, or a binding to another account. */
  async function localOrganizationRoute(context: CommandContext) {
    await regularRoute(context);
    const profile = await profileContext();
    if (profile.hasAccountSession === true || profile.accountAuthPaused === true)
      throw new Error(ERRORS.notSignedIn);
    if (profile.boundAccountId !== undefined && profile.boundAccountId !== null && profile.boundAccountId !== context.route.accountId)
      throw new Error(ERRORS.notSignedIn);
  }

  /** The profile context, when it is the one a cookie sync may use for this profile, account and user. */
  async function cookieContext({profileId, accountId, userId}: Params): Promise<Params> {
    const context = await profileContext();
    const usable =
      context.profileId === profileId &&
      context.boundAccountId === accountId &&
      context.boundUserId === userId &&
      isRegular(context) &&
      context.hasAccountSession === true &&
      context.accountAuthPaused !== true &&
      context.cookieRestorePending === false &&
      ['browserContextId', 'cookieBindingEpoch', 'cookieRestoreEpoch'].every(field => typeof context[field] === 'string' && context[field] !== '');
    if (!usable) throw new Error(ERRORS.cookies);
    return Object.fromEntries(COOKIE_FIELDS.map(field => [field, context[field]]));
  }

  return {
    async 'Aux.validateTabReferences'(params, {isExplicit}) {
      if (!isExplicit) throw new Error(ERRORS.otherProfile);
      return call('validateTabReferences', {references: params.references});
    },
    async 'Aux.routeBrowserLink'(params, context) {
      await regularRoute(context);
      return call('routeBrowserLink', {...params, boundProfileId: context.route.profileId});
    },
    async 'Aux.setFirstRestoreStatus'(params, context) {
      await regularRoute(context);
      await call('setFirstRestoreStatus', params);
      return {ok: true};
    },
    async 'Aux.getOrganizationSyncState'(params, context) {
      await regularRoute(context);
      return call('getOrganizationSyncState', params);
    },
    async 'Aux.applyRemoteOrganization'(params, context) {
      const {scope, ...nativeParams} = params;
      if (scope === 'local') await localOrganizationRoute(context);
      else await signedInRoute(context);
      return call('applyRemoteOrganization', nativeParams);
    },
    async 'Aux.grantNotificationPermission'({targetId}) {
      const tabId = typeof targetId === 'string' ? await tabOfTarget(targetId) : undefined;
      if (tabId === undefined) throw new Error('The tab was not found.');
      if (!notification?.requestPermission) throw new Error(ERRORS.unavailable('auxNotification.requestPermission'));
      await lease.physical('native-notification-permission', () => notification.requestPermission!(tabId));
      return {success: true};
    },
    async 'Aux.revokeNotificationPermission'({origin}) {
      if (!notification?.revokePermission) throw new Error(ERRORS.unavailable('auxNotification.revokePermission'));
      return {revoked: await lease.physical('native-notification-permission', () => notification.revokePermission!(String(origin)))};
    },
    /** Which Space a chat is in, for its memory (12c point 29): the front window's, else the profile's only one. */
    async 'Aux.memorySpace'(params, context) {
      if (Object.keys(params).length) throw new Error('Aux.memorySpace takes no parameters.');
      await regularRoute(context);
      const {getOrganizationSnapshot, routeBrowserLink} = preferences;
      if (!getOrganizationSnapshot || !routeBrowserLink) throw new Error(ERRORS.noSpaces);
      const quietly = (work: Promise<unknown>) => work.catch(failure => ({success: false, error: failure instanceof Error ? failure.message : String(failure)}));
      // Asked together; a failure of either is an empty answer, not an error.
      const [snapshot, list] = (await Promise.all([quietly(getOrganizationSnapshot()), quietly(routeBrowserLink({operation: 'list', boundProfileId: context.route.profileId}))])) as [
        {success?: boolean; spaceId?: unknown; error?: string},
        {ok?: boolean; profile?: {spaces?: {id?: unknown; name?: unknown}[]}},
      ];
      if (context.signal.aborted) throw new Error(ERRORS.spaceCancelled);
      const spaces = (list.ok ? (list.profile?.spaces ?? []) : []).filter(space => typeof space.id === 'string' && space.id).map(space => ({id: String(space.id), name: typeof space.name === 'string' ? space.name : ''}));
      const nameOf = (id: string) => spaces.find(space => space.id === id)?.name ?? '';
      if (snapshot.success && typeof snapshot.spaceId === 'string' && snapshot.spaceId) return {spaceId: snapshot.spaceId, how: 'window', name: nameOf(snapshot.spaceId), spaces, detail: ''};
      const detail = (snapshot.success === false && snapshot.error) || ERRORS.noFrontWindow;
      if (spaces.length === 1) return {spaceId: spaces[0]!.id, how: 'only', name: spaces[0]!.name, spaces, detail};
      return {spaceId: null, how: 'none', spaces, detail};
    },
    'Aux.getCookieSyncContext': params => cookieContext(params),
    async 'Aux.restoreCookieSnapshot'(params) {
      // Checked before and after: a binding that changes while cookies are restored has them restored into the wrong one.
      const before = await cookieContext(params);
      if (params.cookieBindingEpoch !== before.cookieBindingEpoch || params.browserContextId !== before.browserContextId) throw new Error(ERRORS.cookies);
      if (!startImport) throw new Error(ERRORS.unavailable('auxBrowserImport.startImport'));
      const reply = (await lease.physical('native-cookie-restore', () => startImport({...params, source: 'aux-cloud-cookies'}))) as Params | undefined;
      const after = await cookieContext(params);
      if (after.cookieBindingEpoch !== before.cookieBindingEpoch || after.browserContextId !== before.browserContextId) throw new Error(ERRORS.cookies);
      if (reply?.complete !== true) throw new Error(ERRORS.restore);
      return reply;
    },
  };
}
