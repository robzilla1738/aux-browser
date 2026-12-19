import {createHash, createHmac, randomUUID} from 'node:crypto';
import type {Account, AccountRegistry, ProfileContext, SessionTokens} from '../data/accounts.ts';
import {DaemonError} from '../errors.ts';

/** Sign-in's reply when the Keychain did not take the session (encryption hardening A): signed in until Aux quits. */
export const SESSION_NOT_SAVED = 'Signed in, but the session was not saved: the Keychain is unavailable. You stay signed in until Aux quits, and Aux saves the session once the Keychain is back.';
import {isTransient, REQUEST_TIMEOUT_MS, SERVICE_API, ServiceError, type ServiceClient} from './service.ts';
import type {DeviceRegistration, InstallationIdentities, InstallationIdentity} from './device-registration.ts';
import {externalOwners} from './external-owner.ts';
import {watchedFetch} from './transfer-fetch.ts';

/** An access token within this of expiry is refreshed before use. */
export const REFRESH_MARGIN_MS = 60_000;
/** A forced refresh this soon after the last reuses its result. */
export const FORCED_REFRESH_REUSE_MS = 30_000;
export const REFRESH_ATTEMPTS = 3;
export const REFRESH_RETRY_DELAYS_MS: readonly number[] = [1000, 3000];
/** After three failures that were 408, 429 or 5xx, the same refresh token is not tried again for this long. */
export const REFRESH_BACKOFF_MS = 120_000;
export type FetchInit = RequestInit & {transfer?: boolean; timeoutMs?: number};
/** A sign-in attempt lives this long, and at most this many are kept. */
export const ATTEMPT_TTL_MS = 10 * 60_000, MAX_ATTEMPTS = 100;
const ATTEMPT_GONE = 'Sign-in attempt expired or the account changed. Start again.';
const PUBLICATION_DELAYS_MS = [50, 150, 350, 750, 1500, 3000];

const REVOKED = new Set(['REFRESH_TOKEN_REVOKED', 'REFRESH_TOKEN_COMPROMISED', 'REFRESH_TOKEN_EXPIRED']);
const DEVICE = new Set(['REFRESH_TOKEN_DEVICE_MISMATCH', 'REFRESH_TOKEN_DEVICE_REVOKED']);
/** The access token is no longer good: refresh once (bypassing the reuse window) and ask again. */
const STALE_ACCESS = new Set(['ACCESS_TOKEN_EXPIRED', 'ACCESS_TOKEN_INVALID', 'ACCESS_TOKEN_STALE_CLAIMS']);

export type RequestAccessToken = {token: string; replaceRejected(): Promise<string>};

/** The service session an access token names (its `sid`). */
const sessionOf = (accessToken: string): string | undefined => {
  try {
    const {sid} = JSON.parse(Buffer.from(accessToken.split('.')[1] ?? '', 'base64url').toString()) as {sid?: unknown};
    return typeof sid === 'string' ? sid : undefined;
  } catch {
    return undefined;
  }
};
/** A rebind's attempt id: a UUID (version 8) from the refresh secret it spends and the key it binds. */
export function rebindAttempt(refreshToken: string, newFingerprint: string) {
  const bytes = createHash('sha256').update(`aux.installation-rebind.attempt.v1\0${refreshToken}\0${newFingerprint}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
/** What both installation keys sign for a rebind, as the service builds it (installation-rebind.ts `installationRebindMessage`):
 * length-prefixed attempt, account, session, this Mac's local account (the slot whose Remote host moves), old and new
 * fingerprints and the refresh secret's hash, then both keys. */
export function installationRebindMessage({attemptId, userId, sessionId, localAccountId, refreshToken, oldPublicKey, newPublicKeyB64}: {attemptId: string; userId: string;
  sessionId: string; localAccountId: number; refreshToken: string; oldPublicKey: {x: string; y: string}; newPublicKeyB64: string}) {
  const field = (bytes: Buffer) => Buffer.concat([Buffer.from([0, 0, 0, 0].map((_, index) => (bytes.length >>> (24 - 8 * index)) & 0xff)), bytes]);
  const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
  const oldKey = Buffer.concat([Buffer.from([4]), Buffer.from(oldPublicKey.x, 'base64url'), Buffer.from(oldPublicKey.y, 'base64url')]), newKey = Buffer.from(newPublicKeyB64, 'base64');
  return Buffer.concat([Buffer.from('aux.installation-rebind.v1\0'), ...[attemptId, userId, sessionId, String(localAccountId), `sha256:${sha(oldKey)}`, `sha256:${sha(newKey)}`, sha(refreshToken)]
    .map(value => field(Buffer.from(value))), field(oldKey), field(newKey)]);
}

export async function accessTokenWasRejected(response: Response): Promise<boolean> {
  if (response.status !== 401) return false;
  const reply = await response.clone().json().catch(() => null) as {code?: string; error?: {code?: string}} | null;
  return STALE_ACCESS.has(reply?.code ?? reply?.error?.code ?? '');
}

/** A refresh the service could not answer: the slot is untouched and the caller may use what it has. */
export class RefreshUnavailableError extends Error {
  override name = 'RefreshUnavailableError';
}
export class RefreshRefusedError extends DaemonError {
  override name = 'RefreshRefusedError';
  constructor(message: string) {
    super('UNAUTHORIZED', message || 'Sign in to continue.', {appCode: 'ACCESS_TOKEN_INVALID'});
  }
}

interface ServiceUser {
  id: string;
  email?: string;
  name?: string;
  onboardingCompletedAt?: string | null;
  /** The account's place in the order accounts joined Aux (the service's migration 039); absent from a service before it. */
  memberNumber?: number | null;
  /** When the account joined Aux, as the service keeps it. */
  createdAt?: string | null;
  /** The account's photo: a short-lived link the service signs for each answer (two hours), so it is never kept with the slot. */
  profileUrl?: string | null;
  plan?: string;
  features?: string[];
}
/** The badge's fields from a service user (kit/badge.ts): only what the service gave. */
const memberFields = (user: ServiceUser): Pick<Account, 'memberNumber' | 'memberSince'> => ({
  ...(typeof user.memberNumber === 'number' ? {memberNumber: user.memberNumber} : {}),
  ...(user.createdAt ? {memberSince: new Date(user.createdAt).toISOString()} : {}),
});
interface SignedIn {
  user: ServiceUser;
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  provider?: Account['provider'];
}
type Rotated = {accessToken: string; refreshToken: string; expiresIn: number; recovered?: boolean};
interface Attempt {
  id: string;
  email: string;
  profileContext: ProfileContext | undefined;
  at: number;
}
/** Which attempt a callback names: a sign-in attempt, or an OAuth one (Aux starts none), or neither for a recovery flow. */
export interface CallbackAttempt {
  signInAttemptId?: string | undefined;
  oauthAttemptId?: string | undefined;
}

export interface CloudAccountOptions {
  registry: AccountRegistry;
  service: ServiceClient;
  /** The account's settings store; sync is switched on once at a slot's first sign-in. */
  settings(accountId: number): {get(key: string): unknown; setAsync(key: string, update: (value: unknown) => unknown): Promise<unknown>};
  /** This Mac's identities toward the service (device-registration.ts), when the native host gives them; none outside Aux. */
  identities?: Pick<InstallationIdentities, 'held' | 'registration' | 'identityOf' | 'prepare' | 'sign'> | undefined;
  progress?: import('../startup/run-log.ts').RunLog['progress'] | undefined;
  /** Told after each successful sign-in commit, once the account is active and bound (the first restore begins here). */
  onSignedIn?: ((accountId: number) => void) | undefined;
  /** Told after sign-out commits (in-memory secret caches are cleared here). */
  onSignedOut?: ((accountId: number) => void | Promise<void>) | undefined;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  logger?: {warn(message: string, fields?: object): void};
}

/** Aux's first-sign-in rule (vendor/aux-daemon/sync-preferences.mjs): sync is turned on once; an earlier owner's or the
 * person's own choice is kept. */
const initialSyncPreferences = (value: Record<string, unknown>, previousOwner: boolean) =>
  value.syncPreferencesVersion === 1 ? value : {...value, sync: previousOwner ? value.sync : true, syncPreferencesVersion: 1};

const accountOwner = (account: Account | undefined) =>
  account ? JSON.stringify([account.incarnationId, account.createdAt, account.userId, account.mode, account.provider, account.authStatus ?? 'active']) : null;

export function createCloudAccount({registry, progress, service, settings, identities, onSignedIn, onSignedOut, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), logger}: CloudAccountOptions) {
  const signInFirst = () => new DaemonError('UNAUTHORIZED', 'Sign in to continue.', {appCode: 'ACCESS_TOKEN_INVALID'});
  const attempts = new Map<number, Attempt>();
  /** A token exchange's attempt checks (6.2): at most one attempt id; one is needed unless the flow is a recovery; a sign-in
   * attempt must be this account's pending one; an OAuth attempt is never pending, since Aux starts no OAuth sign-in. */
  const checkCallbackAttempt = (accountId: number, {signInAttemptId, oauthAttemptId}: CallbackAttempt, recovery: boolean) => {
    if (signInAttemptId && oauthAttemptId) throw new DaemonError('BAD_REQUEST', 'Give one sign-in attempt, not two.');
    if (oauthAttemptId) throw new DaemonError('CONFLICT', ATTEMPT_GONE);
    if (!signInAttemptId) {
      if (recovery) return undefined;
      throw new DaemonError('BAD_REQUEST', 'A sign-in attempt is required.');
    }
    const attempt = attempts.get(accountId);
    if (!attempt || attempt.id !== signInAttemptId || now() - attempt.at > ATTEMPT_TTL_MS) throw new DaemonError('CONFLICT', ATTEMPT_GONE);
    return attempt;
  };
  const awaitingCustody = new Map<number, {owner: string | null; token: string}>();
  const pendingRotation = (id: number, session: SessionTokens) => {
    const pending = awaitingCustody.get(id);
    return pending?.token === session.refreshToken && pending.owner === owner(id) && registry.sessionSavePending(id);
  };
  const refreshing = new Map<number, Promise<string>>();
  /** A rebind in flight for an account (`rebind`): a refresh begun meanwhile waits for it, then refreshes. */
  const rebinding = new Map<number, Promise<void>>();
  const controllers = new Set<AbortController>();
  let stopped = false;
  const SHUTTING_DOWN = 'Aux is shutting down';
  // Shutdown's reason carries the stop's code, so a write that awaited this refresh ended as the stop asked (boundary.ts).
  const shutdownError = () => Object.assign(new RefreshUnavailableError(SHUTTING_DOWN), {code: 'AUX_BACKGROUND_ADMISSION_CLOSED'});
  const backoff = new Map<string, {until: number; error: unknown}>();
  const lastRefresh = new Map<number, {at: number; refreshToken: string}>();
  const attemptOf = ({attemptKey, refreshToken}: SessionTokens) =>
    attemptKey === undefined ? undefined : createHmac('sha256', Buffer.from(attemptKey, 'base64url')).update(refreshToken).digest('base64url');
  const withDevice = <T extends object>(body: T, registration: DeviceRegistration | null | undefined) => registration ? {...body, device: registration} : body;
  /** The identity `session` is bound to (none named: the primary); undefined while this Mac cannot use it. */
  const identityOf = (session: SessionTokens) => identities?.identityOf(session.installationKey);
  /** The registration of the identity `session` is bound to, when this Mac has it read. */
  const sessionRegistration = (session: SessionTokens) => {
    const identity = identityOf(session);
    return identity ? identities?.registration(identity) : undefined;
  };
  /** What a refresh sends as `device`. While this Mac's installation key cannot be read the refresh waits
   * (RefreshUnavailableError) rather than go out without one and be refused as another device's. A session bound to a key
   * this Mac has not read is looked up in the Keychain again: a successor it could not read at launch is read now. A key that
   * is not this Mac's at all (a home moved to another Mac) gets this Mac's own registration, as 767 sent, and the service's
   * answer stands. A daemon with no installation key (no native helper) sends none. */
  const refreshDevice = (session: SessionTokens) => {
    if (!identities?.held) return undefined;
    if (!identities.registration('primary')) throw new RefreshUnavailableError('This Mac\'s installation key is not available yet.');
    if (identityOf(session)) return sessionRegistration(session);
    try {
      identities.prepare();
    } catch {
      throw new RefreshUnavailableError('This Mac\'s installation key is not available yet.');
    }
    return identities.registration(identityOf(session) ?? 'primary');
  };
  /** The `installationKey` stored with a session bound to `identity`: the successor's fingerprint, nothing for the primary. */
  const boundTo = (identity: InstallationIdentity) => {
    const key = identity === 'successor' ? identities?.registration('successor')?.ikSigKeyFingerprint : undefined;
    return key ? {installationKey: key} : {};
  };
  /** Who owns the slot now: a refresh commits only while it is the same (refresh-commit.mjs). */
  const owner = (accountId: number) => accountOwner(registry.getAccount(accountId));

  const assertSlotFor = (account: Account, userId: string) => {
    if (account.userId && account.userId !== userId) throw new DaemonError('CONFLICT', 'This Mac retains data from another Aux account.', {appCode: 'AUX_ACCOUNT_SLOT_RETAINS_OTHER_USER'});
    const elsewhere = registry.getAll().accounts.find(other => other.id !== account.id && other.userId === userId && other.mode === 'cloud' && other.authStatus === 'active');
    if (elsewhere) throw new DaemonError('CONFLICT', 'This Aux account is already signed in on this device.', {appCode: 'AUX_ACCOUNT_ALREADY_SIGNED_IN_ON_DEVICE'});
  };

  /** Makes the slot signed in as `reply.user` (3.1 step 3). */
  const commitSignIn = async (accountId: number, signedIn: SignedIn, profileContext: ProfileContext | undefined, attempt?: Attempt) => {
    const before = registry.requireAccount(accountId);
    const originalOwner = accountOwner(before);
    const assertCurrent = () => {
      if (stopped) throw shutdownError();
      if (owner(accountId) !== originalOwner || (attempt && (attempts.get(accountId) !== attempt || now() - attempt.at > ATTEMPT_TTL_MS)))
        throw new DaemonError('CONFLICT', ATTEMPT_GONE);
      assertSlotFor(before, signedIn.user.id);
    };
    assertCurrent();
    const {reply, identity} = await signInMoved(accountId, signedIn);
    assertCurrent();
    const store = settings(accountId);
    await store.setAsync('experimental', value => initialSyncPreferences((value ?? {}) as Record<string, unknown>, !!before.userId));
    let account: Account;
    for (let retry = 0; ; retry++) {
      try {
        account = registry.editAccount(accountId, row => {
          if (accountOwner(row) !== originalOwner) throw new DaemonError('CONFLICT', ATTEMPT_GONE);
          row.mode = 'cloud';
          row.authStatus = 'active';
          delete row.authPausedReason;
          row.userId = reply.user.id;
          if (reply.user.email) {
            row.email = reply.user.email;
            row.name = reply.user.email;
          }
          row.provider = reply.provider ?? 'email';
          row.onboardingCompletedAt = (reply.user.onboardingCompletedAt ?? null) as never;
          Object.assign(row, memberFields(reply.user));
          if (typeof reply.user.memberNumber !== 'number') delete row.memberNumber;
          if (!reply.user.createdAt) delete row.memberSince;
        });
        break;
      } catch (error) {
        const delay = PUBLICATION_DELAYS_MS[retry];
        if (delay === undefined || !(error instanceof Error) || !('code' in error) || error.code !== 'AUX_MEMORY_ACCOUNT_PUBLICATION_BUSY') throw error;
        // The native registry asks old tasks to stop before accepting the new account owner.
        // Wait outside the write lock and keep the already-verified reply.
        await sleep(delay);
        assertCurrent();
      }
    }
    const saved = registry.setSession(accountId, {accessToken: reply.accessToken, refreshToken: reply.refreshToken, expiresAt: now() + reply.expiresIn * 1000, ...boundTo(identity)});
    if (profileContext) registry.upsertProfileBinding({profileId: profileContext.profileId, userId: reply.user.id, accountId, profileIndex: profileContext.profileIndex, profilePath: profileContext.profilePath});
    lastRefresh.delete(accountId);
    awaitingCustody.delete(accountId);
    onSignedIn?.(accountId);
    // A session the Keychain did not take is held for this run only (data/accounts.ts): the reply says so (`sessionWarning`).
    return saved ? account : {...account, sessionWarning: SESSION_NOT_SAVED};
  };

  /** The slot after a refused refresh (3.3, Failures): paused for a revoked token or another device's, else local with its data. */
  const refused = async (accountId: number, previous: string, held: string | null, code: string | undefined) => {
    for (let retry = 0; ; retry++) {
      registry.reload();
      if (owner(accountId) !== held || registry.getSession(accountId)?.refreshToken !== previous) return;
      try {
        registry.removeSession(accountId, row => {
          if (accountOwner(row) !== held) throw new RefreshRefusedError('The account changed during refresh.');
          if (code && (REVOKED.has(code) || DEVICE.has(code))) {
            row.authStatus = 'paused';
            row.authPausedReason = REVOKED.has(code) ? 'token_revoked' : 'device_mismatch';
          } else {
            row.mode = 'local';
            row.authStatus = 'active';
            delete row.authPausedReason;
          }
        });
        lastRefresh.delete(accountId);
        awaitingCustody.delete(accountId);
        progress?.('session.refused');
        logger?.warn('[Auth] The Aux service refused this account\'s session; it needs to sign in again', {accountId, code: code ?? null, retry});
        return;
      } catch (error) {
        const delay = PUBLICATION_DELAYS_MS[retry];
        if (delay === undefined || !(error instanceof Error) || !('code' in error) || error.code !== 'AUX_MEMORY_ACCOUNT_PUBLICATION_BUSY') throw error;
        await sleep(delay);
        if (stopped) throw shutdownError();
      }
    }
  };

  /** Stores a rotation's tokens (two-phase commit): only while the slot has the same owner and holds the old or the new
   * refresh token. Another daemon of this home that stored this rotation first (the service answered its try and this one
   * alike) stands, attempt key included, so every daemon names the next refresh the same. */
  const commitRotation = (accountId: number, held: string | null, session: SessionTokens, reply: Rotated, binding: Pick<SessionTokens, 'installationKey'>) => {
    const next: SessionTokens = {accessToken: reply.accessToken, refreshToken: reply.refreshToken, expiresAt: now() + reply.expiresIn * 1000,
      ...session.attemptKey ? {attemptKey: session.attemptKey} : {}, ...binding};
    registry.reload();
    const current = registry.getSession(accountId);
    if (!current || owner(accountId) !== held || (current.refreshToken !== session.refreshToken && current.refreshToken !== next.refreshToken)) throw new RefreshRefusedError('The account changed while its token was refreshed.');
    if (reply.recovered) lastRefresh.delete(accountId);
    else lastRefresh.set(accountId, {at: now(), refreshToken: next.refreshToken});
    if (current.refreshToken === next.refreshToken && (session.refreshToken !== next.refreshToken || current.accessToken !== session.accessToken))
      return current.accessToken;
    progress?.('session.saving');
    if (registry.setSession(accountId, next) === false) {
      progress?.('session.pending');
      awaitingCustody.set(accountId, {owner: held, token: next.refreshToken});
      logger?.warn('[Auth] Rotation awaiting secure storage', {accountId, recovered: !!reply.recovered});
    } else {
      awaitingCustody.delete(accountId);
      progress?.('session.saved');
    }
    return next.accessToken;
  };

  async function requestRebind(session: Pick<SessionTokens, 'accessToken' | 'refreshToken'>, userId: string, accountId: number, signal: AbortSignal) {
    const primary = identities?.registration('primary'), successor = identities?.registration('successor');
    if (!primary || !successor) throw new RefreshUnavailableError('This Mac\'s installation key is not available yet.');
    const sessionId = sessionOf(session.accessToken);
    if (!sessionId) throw new RefreshUnavailableError('The session names no service session.');
    const {x, y} = primary.ikSigPublicKeyJwk as {x: string; y: string};
    const fields = {attemptId: rebindAttempt(session.refreshToken, successor.ikSigKeyFingerprint), userId, sessionId, localAccountId: accountId, refreshToken: session.refreshToken,
      oldPublicKey: {kty: 'EC', crv: 'P-256', x, y}, newPublicKeyB64: String(successor.ikSigPublicKeyJwk.public_key_b64)};
    const message = installationRebindMessage(fields);
    const reply = await service.request<Rotated>('POST', '/auth/installation/rebind', {signal, sealed: true, body: {...fields,
      oldSignatureB64: identities!.sign('primary', message).toString('base64'), newSignatureB64: identities!.sign('successor', message).toString('base64')}});
    return {reply, installationKey: successor.ikSigKeyFingerprint};
  }

  /** Moves the stored session to the successor, its tokens stored as a refresh's are. A session already on the successor, or
   * a home without one, is left as it is. */
  async function rebindWith(accountId: number, signal: AbortSignal): Promise<string> {
    registry.reload();
    const session = registry.getSession(accountId), userId = registry.getAccount(accountId)?.userId;
    if (!session || !userId) throw signInFirst();
    const primary = identities?.registration('primary'), successor = identities?.registration('successor');
    if (!primary || !successor) throw new RefreshUnavailableError('This Mac\'s installation key is not available yet.');
    if (session.installationKey === successor.ikSigKeyFingerprint || identityOf(session) !== 'primary' || primary.installationScheme !== 'p256_v1') return session.accessToken;
    if (pendingRotation(accountId, session)) throw new RefreshUnavailableError('Waiting for secure storage before changing installation keys.');
    const held = owner(accountId), {reply, installationKey} = await requestRebind(session, userId, accountId, signal);
    const token = commitRotation(accountId, held, session, reply, {installationKey});
    logger?.warn('[Auth] This account\'s session moved to the installation\'s post-quantum key', {accountId});
    return token;
  }

  /** A sign-in binds the installation's primary key, as every sign-in before did: on a p256_v1 home that is its P-256 key, which
   * the service may already know from this account's earlier sessions, Remote host and kept links. The session is then moved
   * to the successor before it is stored, so nothing on this Mac uses the account under one key while the service knows it by
   * the other. A move that does not finish here is the background's (installation-succession.ts); the sign-in stands either way. */
  async function signInMoved(accountId: number, reply: SignedIn): Promise<{reply: SignedIn; identity: InstallationIdentity}> {
    if (!identities || identities.registration('primary')?.installationScheme !== 'p256_v1') return {reply, identity: 'primary'};
    const controller = new AbortController();
    controllers.add(controller);
    try {
      if (!identities.registration('successor')) identities.prepare();
      const moved = await requestRebind(reply, reply.user.id, accountId, controller.signal);
      return {reply: {...reply, ...moved.reply}, identity: 'successor'};
    } catch (error) {
      logger?.warn('[Auth] The new session stays on the installation\'s P-256 key for now', {accountId, code: error instanceof ServiceError ? error.code ?? null : null});
      return {reply, identity: 'primary'};
    } finally {
      controllers.delete(controller);
    }
  }

  async function refresh(accountId: number, force: boolean, rejectedToken?: string): Promise<string> {
    if (stopped) throw shutdownError();
    const controller = new AbortController();
    controllers.add(controller);
    try {
      // After a rebind in flight, whatever it answered: the refresh then reads the tokens it stored, if any.
      await rebinding.get(accountId)?.catch(() => undefined);
      if (stopped) throw shutdownError();
      return await refreshWith(accountId, force, controller.signal, rejectedToken);
    } finally {
      controllers.delete(controller);
    }
  }
  async function refreshWith(accountId: number, force: boolean, signal: AbortSignal, rejectedToken?: string): Promise<string> {
    registry.reload();
    const session = registry.getSession(accountId);
    if (!session) throw signInFirst();
    if (rejectedToken !== undefined && session.accessToken !== rejectedToken) return session.accessToken;
    const recent = lastRefresh.get(accountId);
    if (force && rejectedToken === undefined && recent && now() - recent.at < FORCED_REFRESH_REUSE_MS && recent.refreshToken === session.refreshToken)
      return session.accessToken;
    // Another process may have rotated the token already.
    if (!force && session.expiresAt - now() >= REFRESH_MARGIN_MS) return session.accessToken;
    // Spending an unsaved successor would retire the only reply the durable
    // predecessor can recover after a restart. Renew just its access instead.
    const continuing = pendingRotation(accountId, session);
    if (!continuing) awaitingCustody.delete(accountId);
    const previous = session.refreshToken, held = owner(accountId), waiting = backoff.get(previous);
    // A token the service kept failing for is not asked again until its backoff ends.
    if (waiting && waiting.until > now()) throw new RefreshUnavailableError(waiting.error instanceof Error ? waiting.error.message : 'The Aux service could not be reached.');
    backoff.delete(previous);
    progress?.('refresh.begin');
    const attemptId = attemptOf(session), registration = refreshDevice(session);
    const identity = registration && attemptId ? identityOf(session) : undefined;
    const path = continuing ? '/auth/token/continue' : '/auth/token/refresh';
    const storagePending = () => new RefreshUnavailableError('Waiting for secure storage to finish saving this rotation.');
    if (continuing && !identity) throw storagePending();
    const body = withDevice({refreshToken: previous, ...attemptId ? {attempt: attemptId} : {}, ...identity ? {recoveryVersion: 1} : {}}, registration);
    let last: unknown;
    const statuses: (number | undefined)[] = [];
    for (let attempt = 0; attempt < REFRESH_ATTEMPTS; attempt++) {
      try {
        progress?.('refresh.request');
        const reply = await service.request<Rotated>('POST', path, {body, signal, ...(continuing ? {sealed: true} : {})}).catch(error => {
          if (!(error instanceof ServiceError) || error.code !== 'ROTATION_PROOF_REQUIRED' || !identity || !identities) throw error;
          const challenge = (error.details as {challenge?: unknown} | undefined)?.challenge;
          if (typeof challenge !== 'string' || !/^[a-f0-9]{64}$/.test(challenge)) throw new RefreshUnavailableError('Invalid rotation challenge.');
          progress?.('refresh.proof');
          const signature = identities.sign(identity, Buffer.from((continuing ? 'aux.rotation-continuation.v1\0' : 'aux.rotation-recovery.v1\0') + challenge)).toString('base64');
          return service.request<Rotated>('POST', path, {body: {...body, proof: {challenge, signature}}, sealed: true, signal});
        });
        if (signal.aborted) throw shutdownError();
        progress?.('refresh.reply');
        if (continuing && (reply.refreshToken !== previous || reply.recovered || !(reply.expiresIn > 0))) throw storagePending();
        if (reply.recovered && (!identity || reply.refreshToken === previous || reply.expiresIn !== 0)) throw new RefreshUnavailableError('Invalid rotation recovery.');
        const token = commitRotation(accountId, held, session, reply, session.installationKey ? {installationKey: session.installationKey} : {});
        if (!reply.recovered) return token;
        // Never expose expired access. First commit the unspent successor so another
        // interruption resumes from it, then use the ordinary account checks.
        logger?.warn('[Auth] Resumed interrupted rotation', {accountId});
        return refreshWith(accountId, false, signal);
      } catch (error) {
        progress?.('refresh.error');
        if (error instanceof RefreshRefusedError || error instanceof RefreshUnavailableError) throw error;
        // This token's session moved to the successor (a rebind whose answer this Mac did not keep): asking the rebind again
        // gives that answer.
        if (error instanceof ServiceError && error.code === 'REFRESH_TOKEN_REBOUND') {
          try {
            return await rebindWith(accountId, signal);
          } catch (rebound) {
            if (rebound instanceof RefreshRefusedError || signal.aborted) throw signal.aborted ? shutdownError() : rebound;
            throw new RefreshUnavailableError(rebound instanceof Error ? rebound.message : 'The Aux service could not be reached.');
          }
        }
        // Shutdown ends the refresh where it is: no retry, no backoff, nothing stored.
        if (signal.aborted) throw shutdownError();
        if (error instanceof ServiceError && error.code === 'ROTATION_SUPERSEDED') {
          registry.reload();
          if (owner(accountId) === held && registry.getSession(accountId)?.refreshToken !== previous)
            return refreshWith(accountId, false, signal);
          throw new RefreshUnavailableError(error.message);
        }
        if (error instanceof ServiceError && (error.code === 'ROTATION_PROOF_REQUIRED' || error.code === 'AUX_SERVICE_NOT_PINNED'))
          throw new RefreshUnavailableError(error.message);
        last = error;
        if (error instanceof ServiceError && error.code && (REVOKED.has(error.code) || DEVICE.has(error.code))) break;
        if (continuing && !isTransient(error)) {
          if (!force && session.expiresAt > now()) return session.accessToken;
          throw storagePending();
        }
        statuses.push(error instanceof ServiceError ? error.status : undefined);
        // A refused attempt is asked again at once; one the service could not answer, after 1 s and then 3 s.
        if (attempt < REFRESH_ATTEMPTS - 1 && isTransient(error)) await Promise.race([sleep(REFRESH_RETRY_DELAYS_MS[attempt] ?? 0), new Promise(resolve => signal.addEventListener('abort', resolve, {once: true}))]);
        if (signal.aborted) throw shutdownError();
      }
    }
    if (isTransient(last)) {
      // Three failures that were 408, 429 or 5xx start the backoff; a network failure with no status does not.
      if (statuses.every(status => status === 408 || status === 429 || (status !== undefined && status >= 500))) backoff.set(previous, {until: now() + REFRESH_BACKOFF_MS, error: last});
      throw new RefreshUnavailableError(last instanceof Error ? last.message : 'The Aux service could not be reached.');
    }
    await refused(accountId, previous, held, (last as ServiceError).code);
    throw new RefreshRefusedError((last as Error).message);
  }

  /** The stored access token, refreshed first when it expires within a minute (3.3); one refresh per account at a time. */
  function getValidAccessToken(accountId: number, {force = false}: {force?: boolean} = {}): Promise<string> {
    const session = registry.getSession(accountId);
    if (!session) return Promise.reject(signInFirst());
    if (!force && session.expiresAt - now() >= REFRESH_MARGIN_MS && !refreshing.has(accountId)) return Promise.resolve(session.accessToken);
    return refreshing.get(accountId) ?? beginRefresh(accountId, force);
  }

  function beginRefresh(accountId: number, force: boolean, rejectedToken?: string) {
    const work = refresh(accountId, force, rejectedToken).finally(() => refreshing.delete(accountId));
    refreshing.set(accountId, work);
    return work;
  }

  /** `rebindWith` as one of the account's token rotations: after the refresh in flight, if any, and before any begun meanwhile.
   * It is kept out of `refreshing`, so a caller waiting for a token gets a refresh's answer, never the rebind's. */
  function rebind(accountId: number): Promise<void> {
    const running = rebinding.get(accountId);
    if (running) return running;
    const before = refreshing.get(accountId);
    const work = (async () => {
      await before?.catch(() => undefined);
      if (stopped) throw shutdownError();
      const controller = new AbortController();
      controllers.add(controller);
      try {
        await rebindWith(accountId, controller.signal);
      } finally {
        controllers.delete(controller);
      }
    })().finally(() => rebinding.delete(accountId));
    rebinding.set(accountId, work);
    return work;
  }

  async function afterRejection(accountId: number, rejectedToken: string, expectedOwner: string | null): Promise<string> {
    while (owner(accountId) === expectedOwner) {
      const running = refreshing.get(accountId);
      const token = await (running ?? beginRefresh(accountId, true, rejectedToken));
      if (owner(accountId) !== expectedOwner) break;
      if (!running || token !== rejectedToken) return token;
    }
    throw signInFirst();
  }

  /** Keep a retry tied to both the bearer the service saw and the account that sent it. */
  async function accessTokenForRequest(accountId: number): Promise<RequestAccessToken> {
    const expectedOwner = owner(accountId);
    const token = await getValidAccessToken(accountId);
    if (owner(accountId) !== expectedOwner) throw signInFirst();
    return {token, replaceRejected: () => afterRejection(accountId, token, expectedOwner)};
  }

  /** An authenticated call: a stale access token is refreshed once (bypassing the reuse window) and the call made again. */
  async function authenticated<T>(accountId: number, method: string, path: string, body?: unknown): Promise<T> {
    const {token, replaceRejected} = await accessTokenForRequest(accountId);
    try {
      return await service.request<T>(method, path, {token, ...body === undefined ? {} : {body}});
    } catch (error) {
      if (!(error instanceof ServiceError) || error.status !== 401 || !STALE_ACCESS.has(error.code ?? '')) throw error;
      return await service.request<T>(method, path, {token: await replaceRejected(), ...body === undefined ? {} : {body}});
    }
  }

  /** The service's raw answer for a call that needs the bytes, an ETag or a 304 (agent sync's drive): a stale access token
   * (401 with one of the stale-token codes) is refreshed once and the call made again. Each try has its own time limit. */
  async function authenticatedFetch(accountId: number, method: string, path: string, {transfer, timeoutMs = REQUEST_TIMEOUT_MS, ...init}: FetchInit = {}): Promise<Response> {
    const moving = transfer ?? (init.body != null && typeof init.body !== 'string');
    const send = (token: string) => {
      const headers = new Headers(init.headers);
      headers.set('authorization', `Bearer ${token}`);
      return watchedFetch(`${SERVICE_API}${path}`, {...init, method, headers, transfer: moving, timeoutMs});
    };
    const {token, replaceRejected} = await accessTokenForRequest(accountId);
    const answer = await send(token);
    if (!await accessTokenWasRejected(answer)) return answer;
    await answer.body?.cancel();
    init.signal?.throwIfAborted();
    return send(await replaceRejected());
  }

  const isSignedIn = (account: Account | undefined) => account?.mode === 'cloud' && account.authStatus !== 'paused';
  const identityFor = (accountId: number) => {
    const session = registry.getSession(accountId);
    return session ? identityOf(session) : 'primary';
  };
  function registration(accountId: number): DeviceRegistration | null {
    const identity = identityFor(accountId);
    return identity ? identities?.registration(identity) ?? null : null;
  }
  /** The current user from the slot's own copy; the photo from the service's answer when there is one, since its link expires. */
  const localUser = (account: Account, reply?: ServiceUser) => ({userId: account.userId, name: account.name, email: account.email ?? null, plan: reply?.plan ?? 'free',
    profileUrl: (reply ? reply.profileUrl : account.profileUrl) ?? null, onboardingCompletedAt: account.onboardingCompletedAt ?? null,
    // The badge's fields only where the service gave them: a service from before member numbers answers as it did.
    ...(account.memberNumber === undefined ? {} : {memberNumber: account.memberNumber}), ...(account.memberSince === undefined ? {} : {memberSince: account.memberSince}),
    features: reply?.features ?? []});

  return {
    /** The `refresh` stop: every refresh in flight is aborted ("Aux is shutting down") and waited for; none starts after. */
    async stop() {
      stopped = true;
      for (const controller of controllers) controller.abort(shutdownError());
      await Promise.allSettled([...refreshing.values(), ...rebinding.values()]);
    },
    /** This Mac's registration for the service as `accountId` is known there: its session's installation key, or the one a
     * sign-in would use; undefined without one. */
    device: (accountId: number) => registration(accountId) ?? undefined,
    /** The installation identity `accountId`'s session is bound to (the one a sign-in would use when signed out); undefined
     * while this Mac cannot use it. */
    identity: (accountId: number) => identityFor(accountId),
    rebind,
    getValidAccessToken,
    accessTokenForRequest,
    authenticated,
    authenticatedFetch,

    /** A sign-in from a browser profile (3.3a): marks the slot as needing it; a profile naming no user is refused while the slot holds one. */
    prepareChromiumSignIn(profileContext: ProfileContext, _email?: string): Account {
      const account = registry.ensureProfileAccount(profileContext);
      if (account.userId && profileContext.boundUserId !== account.userId)
        throw new DaemonError('CONFLICT', 'This account is already signed in on this device.', {appCode: 'AUX_LOCAL_ACCOUNT_ALREADY_SIGNED_IN'});
      return registry.editAccount(account.id, row => {
        row.browserSignInRequired = true;
      });
    },

    async startEmailAuth(accountId: number, email: string, intent: 'start' | 'resend' = 'start', signInAttemptId?: string, profileContext?: ProfileContext) {
      const account = registry.requireAccount(accountId);
      // On the account alone while it needs a browser sign-in, or from a context naming another user: 409, no app code (answer to question 43).
      if ((account.browserSignInRequired && !profileContext) || (profileContext?.boundUserId && account.userId && profileContext.boundUserId !== account.userId))
        throw new DaemonError('CONFLICT', ATTEMPT_GONE);
      const id = intent === 'resend' && signInAttemptId && attempts.get(accountId)?.id === signInAttemptId ? signInAttemptId : randomUUID();
      // The email start carries no device (3.6a).
      const reply = await service.request<{email?: string; requiresEmailVerification?: boolean}>('POST', '/auth/email/start',
        {body: {email, accountId, intent, signInAttemptId: id, emailSendAttemptId: randomUUID()}});
      attempts.set(accountId, {id, email, profileContext, at: now()});
      while (attempts.size > MAX_ATTEMPTS) attempts.delete(attempts.keys().next().value!);
      return {email: reply.email ?? email, requiresEmailVerification: true as const, signInAttemptId: id};
    },

    async verifyEmailCode(accountId: number, email: string, code: string, profileContext?: ProfileContext, signInAttemptId?: string, consent?: {termsVersion: string; ageConfirmed: true}, totpCode?: string) {
      const attempt = attempts.get(accountId);
      if (!attempt || !signInAttemptId || attempt.id !== signInAttemptId || now() - attempt.at > ATTEMPT_TTL_MS) throw new DaemonError('CONFLICT', ATTEMPT_GONE);
      const reply = await service.request<SignedIn>('POST', '/auth/email/verify-code', {body: withDevice({accountId, email, code, ...consent ? {consent} : {}, ...totpCode ? {totpCode} : {}}, identities?.registration('primary'))});
      const account = await commitSignIn(accountId, reply, profileContext ?? attempt.profileContext, attempt);
      if (attempts.get(accountId) === attempt) attempts.delete(accountId);
      return account;
    },

    /** `accounts.auth.exchangeToken` (6.2): a one-time token exchanged for a session by the flow's own exchange (3.1) and
     * committed as a typed code is. */
    async exchangeToken(accountId: number, supabaseAccessToken: string, {flow, ...named}: CallbackAttempt & {flow?: string | undefined}) {
      registry.requireAccount(accountId);
      const recovery = flow === 'recovery', attempt = checkCallbackAttempt(accountId, named, recovery);
      const reply = await service.request<SignedIn>('POST', recovery ? '/auth/recovery/token-exchange' : '/auth/token/exchange', {body: withDevice({supabaseAccessToken, accountId}, identities?.registration('primary'))});
      const account = await commitSignIn(accountId, reply, attempt?.profileContext, attempt);
      if (attempt && attempts.get(accountId) === attempt) attempts.delete(accountId);
      return account;
    },

    /** `auth.me`: null for a slot that is not signed in or whose refresh was refused; the slot's own copy while the service can't answer a refresh. */
    async fetchCurrentUser(accountId: number) {
      const account = registry.requireAccount(accountId);
      if (!isSignedIn(account)) return null;
      try {
        const reply = await authenticated<ServiceUser>(accountId, 'GET', '/auth/me');
        // The member number and join date are kept with the slot: New Tab and the badge read them there, without the service.
        const current = registry.requireAccount(accountId), fields = memberFields(reply);
        const isNew = Object.entries(fields).some(([key, value]) => current[key] !== value);
        return localUser(isNew ? registry.editAccount(accountId, row => void Object.assign(row, fields)) : current, reply);
      } catch (error) {
        if (error instanceof RefreshUnavailableError) return localUser(account);
        if (error instanceof RefreshRefusedError) return null;
        throw error;
      }
    },

    /** Sign-out (3.4): the service is told (a failure there is logged), the slot is local again without its user, its data kept. */
    async signOut(accountId: number, _strategy?: string) {
      const account = registry.requireAccount(accountId), session = registry.getSession(accountId);
      if (account.mode === 'local' && !session) return account;
      const resume = externalOwners(registry).suspend(accountId);
      try {
        if (session) {
          try {
            await service.request('POST', '/auth/signout', {token: session.accessToken, body: withDevice({refreshToken: session.refreshToken, revokeScope: 'refresh_token'}, sessionRegistration(session))});
          } catch (error) {
            logger?.warn('the Aux service did not take the sign-out', {accountId, error});
          }
        }
        registry.removeSession(accountId);
        registry.clearProfileBindingsForAccount(accountId);
        attempts.delete(accountId);
        lastRefresh.delete(accountId);
        const updated = registry.editAccount(accountId, row => {
          row.mode = 'local';
          row.authStatus = 'active';
          row.name = 'Local Account';
          row.provider = 'anonymous';
          for (const key of ['authPausedReason', 'userId', 'email', 'profileUrl', 'browserSignInRequired', 'memberNumber', 'memberSince'] as const) delete row[key];
        });
        await onSignedOut?.(accountId);
        return updated;
      } finally {
        resume();
      }
    },

    isSignedIn: (accountId: number) => isSignedIn(registry.getAccount(accountId)),

    deviceRegistration(devices: readonly {ikSigKeyFingerprint?: string}[], accountId: number) {
      const fingerprint = registration(accountId)?.ikSigKeyFingerprint;
      return fingerprint ? devices.find(device => device.ikSigKeyFingerprint === fingerprint) ?? null : null;
    },
    /** This Mac's registration for `accountId` (3.6a), or null without one. */
    registration,
  };
}
export type CloudAccount = ReturnType<typeof createCloudAccount>;
