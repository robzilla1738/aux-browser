import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {DaemonError} from '../errors.ts';
import {clearSecretReferences} from '../secret-references.ts';
import {RefreshRefusedError, type CloudAccount} from './cloud-account.ts';
import {cloudAccount} from './cloud.ts';
import {deviceCodeProof} from '../remote/pairing-sign-in.ts';

const signInFirst = (appCode?: string) => new DaemonError('UNAUTHORIZED', 'Sign in to continue.', appCode ? {appCode} : {});

type RawDevice = {id: string; appVersion?: string; createdAt?: string; deviceName?: string; ikSigKeyFingerprint?: string; lastSeenAt?: string; lastUsedAt?: string; platform?: string; updatedAt?: string};
export type AccountDevice = Omit<RawDevice, 'ikSigKeyFingerprint'> & {isCurrent: boolean};

/** The session id (`sid`) an Aux access token JWT carries, or undefined. */
export function tokenSessionId(accessToken: string | undefined): string | undefined {
  try {
    const payload = JSON.parse(Buffer.from(String(accessToken).split('.')[1] ?? '', 'base64url').toString('utf8')) as {sid?: unknown};
    return typeof payload.sid === 'string' && payload.sid ? payload.sid : undefined;
  } catch {
    return undefined;
  }
}

/** Strips `ikSigKeyFingerprint` from `/auth/devices` entries and marks the current device by matching the active
 * session JWT `sid` (`device.id === sessionId`), falling back to `ikSigKeyFingerprint` when `sid` has no match. */
export function annotateDevices<T extends {id?: string; ikSigKeyFingerprint?: string}>(
  devices: readonly T[],
  current: {sessionId?: string | undefined; fingerprint?: string | undefined},
): (Omit<T, 'ikSigKeyFingerprint'> & {isCurrent: boolean})[] {
  const sidMatches = !!current.sessionId && devices.some(device => device.id === current.sessionId);
  return devices.map(({ikSigKeyFingerprint, ...device}) => ({
    ...device,
    isCurrent: sidMatches ? device.id === current.sessionId : !!current.fingerprint && current.fingerprint === ikSigKeyFingerprint,
  }));
}

/** A sign-in request waiting on the account. `sealed`: a pairing request, opened by the invitation a phone scanned or by the
 * code a device shows (remote/pairing-sign-in.ts). */
export type DeviceCodeRequest = {requestId: string; deviceName: string; createdAt: number; expiresAt: number; sealed?: string};
type Profile = {userId: string; name: string; email: string; plan: string; profileUrl: string | null; onboardingCompletedAt: string | null; features: string[]};

export function accountActions(daemon: Pick<Daemon, 'data'>, bindings: Bindings, account: Pick<CloudAccount, 'authenticated' | 'isSignedIn'> & Partial<Pick<CloudAccount, 'registration'>> = cloudAccount(daemon as Daemon, bindings)) {
  const registry = daemon.data.accounts;
  /** The call on a signed-in account; on any other, `local()` answers. */
  const signedIn = <T>(accountId: number, call: () => Promise<T>, local: () => T): Promise<T> => {
    registry.requireAccount(accountId);
    // A session refused during the call leaves the account paused or local: its answer is then the signed-out one.
    return account.isSignedIn(accountId) ? call().catch(error => {
      if (error instanceof RefreshRefusedError) return local();
      throw error;
    }) : Promise.resolve().then(local);
  };

  return {
    /** The devices signed in to the account, newest first, without fingerprints and with `isCurrent`. */
    devices: (accountId: number) => signedIn(accountId, async () => {
      const reply = await account.authenticated<{devices?: RawDevice[]} | null>(accountId, 'GET', '/auth/devices');
      return annotateDevices(reply?.devices ?? [], {
        sessionId: tokenSessionId(registry.getSession?.(accountId)?.accessToken),
        fingerprint: account.registration?.(accountId)?.ikSigKeyFingerprint,
      });
    }, () => [] as AccountDevice[]),

    /** Signs another device out; this one signs out with `signOut`. */
    signOutDevice: (accountId: number, deviceId: string) => signedIn(accountId, () => account.authenticated<{success: true}>(accountId, 'POST', `/auth/devices/${encodeURIComponent(deviceId)}/signout`), () => {
      throw signInFirst('ACCESS_TOKEN_INVALID');
    }),

    /** The account's name, on the service and in this Mac's copy; answers the profile. */
    updateProfile: (accountId: number, name: string) => signedIn(accountId, async () => {
      const profile = await account.authenticated<Profile>(accountId, 'POST', '/auth/me', {name});
      registry.editAccount(accountId, row => {
        row.name = profile.name;
      });
      return profile;
    }, () => {
      throw signInFirst('ACCESS_TOKEN_INVALID');
    }),

    /** Deletes the Aux account on the service, then returns this Mac's slot to local, keeping its data and which user it was
     * (3.5): only that user, or a fresh adoption, syncs it again. */
    deleteAccount: async (accountId: number) => {
      registry.requireAccount(accountId);
      if (!account.isSignedIn(accountId)) throw signInFirst();
      await account.authenticated(accountId, 'DELETE', '/auth/me');
      registry.removeSession(accountId);
      registry.clearProfileBindingsForAccount(accountId);
      registry.editAccount(accountId, row => {
        row.mode = 'local';
        row.authStatus = 'active';
        for (const key of ['authPausedReason', 'browserSignInRequired', 'memberNumber', 'memberSince'] as const) delete row[key];
      });
      await clearSecretReferences(daemon as Daemon);
      return {accountId, currentAccountId: registry.getCurrentAccountId()};
    },

    /** CLI and iPhone sign-in requests waiting on this account's approval. */
    deviceCodePending: (accountId: number) => signedIn(accountId, () => account.authenticated<{requests: DeviceCodeRequest[]}>(accountId, 'POST', '/auth/device-code/pending', {}), () => ({requests: [] as DeviceCodeRequest[]})),

    /** What a typed code is asking: the device and the user it would sign in. The service is sent the code's proof, never the
     * code: whatever was typed, a pairing code or part of one, it can't be read back while the request lives. */
    deviceCodeLookup: (accountId: number, {id, userCode}: {id: string; userCode: string}) => signedIn(accountId, async () => {
      const found = await account.authenticated<{id: string; deviceName: string; email: string; accountId: string}>(accountId, 'POST', '/auth/device-code/lookup', {id, ...await deviceCodeProof(userCode, id)});
      return {requestId: found.id, deviceName: found.deviceName, email: found.email, userId: found.accountId};
    }, () => {
      throw signInFirst('ACCESS_TOKEN_INVALID');
    }),

    /** Approves or denies it, for the user the lookup showed (`expectedAccountId`), by its typed code's proof (the code itself is
     * never sent) or, for a sealed request, by the proof inside it (base64url of `k`); `{status: "approved" | "denied"}`. An
     * approval by `k` may carry `answer`, sealed for the device, which the service hands it with its session
     * (remote/pairing-sign-in.ts). */
    deviceCodeDecide: (accountId: number, {expectedAccountId, ...request}: {id: string; expectedAccountId: string; decision: 'approve' | 'deny'} & ({userCode: string} | {proof: string; answer?: string; repeatable?: true})) =>
      signedIn(accountId, async () => {
        const {userCode, ...rest} = request as typeof request & {userCode?: string};
        return account.authenticated<{status: 'approved' | 'denied'}>(accountId, 'POST', '/auth/device-code/decide',
          {...rest, ...(userCode === undefined ? {} : await deviceCodeProof(userCode, request.id)), accountId: expectedAccountId});
      }, () => {
        throw signInFirst('ACCESS_TOKEN_INVALID');
      }),
  };
}

/** Sign-in is by email code (beta decision 6); Google is refused by name, as the service does. */
export const GOOGLE_UNAVAILABLE = () => new DaemonError('NOT_FOUND', 'Sign in with Google isn\'t available yet. Use your email address.', {appCode: 'SIGN_IN_METHOD_UNAVAILABLE'});
