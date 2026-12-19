import {randomBytes, randomUUID} from 'node:crypto';
import type {RegistryLock, RegistryPublication} from '../native.ts';
import {mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {DaemonError, notFound} from '../errors.ts';
import {FileJsonStoreBackend} from './json-file.ts';
import type {Paths} from './paths.ts';

export interface Account {
  id: number;
  name: string;
  provider: 'anonymous' | 'email' | 'google';
  mode: 'local' | 'cloud';
  authStatus: string;
  authPausedReason?: string;
  analyticsId: string;
  createdAt: number;
  incarnationId: string;
  userId?: string;
  email?: string;
  profileUrl?: string;
  onboardingCompletedAt?: number;
  /** The signed-in user's Aux member number, as the service last gave it. */
  memberNumber?: number;
  /** When that user joined Aux (ISO 8601). */
  memberSince?: string;
  [key: string]: unknown;
}

/** A browser profile's account, kept by the daemon. */
export interface ProfileAccountBinding {
  accountId: number;
  profileId: string;
  profileIndex?: number;
  profilePath?: string;
  updatedAt: number;
}

/** A browser profile's signed-in user, as the browser reported it. */
export interface ProfileUserBinding {
  profileId: string;
  userId: string;
  accountId?: number;
  profileIndex?: number;
  profilePath?: string;
  updatedAt: number;
}

export interface RegistryState {
  version: 1;
  currentAccountId: number;
  installationAccountId?: number;
  lastAllocatedAccountId?: number;
  pendingAccountRemovals?: number[];
  accounts: Account[];
  sessions: Record<string, unknown>;
  profileBindings: Record<string, ProfileUserBinding>;
  profileAccountBindings: Record<string, ProfileAccountBinding>;
  localBootstraps: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ProfileContext {
  profileId: string;
  chromiumProfileId?: string | undefined;
  syncProfileId?: string | undefined;
  auxUserId?: string | undefined;
  boundUserId?: string | undefined;
  boundAccountId?: number | undefined;
  profileIndex?: number | undefined;
  profilePath?: string | undefined;
  bindingVersion?: number | undefined;
  localOnly?: boolean | undefined;
}

const EMPTY: RegistryState = {version: 1, currentAccountId: 0, accounts: [], sessions: {}, profileBindings: {}, profileAccountBindings: {}, localBootstraps: {}};
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isAccountId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** The file's contents as a registry, or an error naming what is wrong. Nothing is repaired silently. */
function checked(raw: unknown): RegistryState {
  if (!isRecord(raw)) throw Error('accounts.json is not an object');
  if (raw.version !== 1) throw Error(`accounts.json is version ${String(raw.version)}; this daemon reads version 1`);
  if (!Array.isArray(raw.accounts) || !raw.accounts.every(account => isRecord(account) && isAccountId(account.id))) throw Error('accounts.json has an account without an id');
  if (!isAccountId(raw.currentAccountId)) throw Error('accounts.json has no current account');
  for (const key of ['sessions', 'profileBindings', 'profileAccountBindings', 'localBootstraps'] as const) {
    if (raw[key] === undefined) raw[key] = {};
    else if (!isRecord(raw[key])) throw Error(`accounts.json: ${key} is not an object`);
  }
  if (raw.lastAllocatedAccountId !== undefined && !isAccountId(raw.lastAllocatedAccountId)) throw Error('accounts.json: invalid last allocated account id');
  if (raw.pendingAccountRemovals !== undefined && (!Array.isArray(raw.pendingAccountRemovals) || !raw.pendingAccountRemovals.every(isAccountId)))
    throw Error('accounts.json: invalid account retirement journal');
  return raw as RegistryState;
}

const isDefaultProfile = (binding: {profileId: string; profileIndex?: number | undefined; profilePath?: string | undefined}) =>
  binding.profilePath ? path.basename(binding.profilePath) === 'Default' : binding.profileId === 'Default' || binding.profileIndex === 0;

/** The installation's own account: the registry's `installationAccountId`, else the one account its Default profile
 * bindings claim, else the only account (`auxInstallationAccount`'s first step). Computer Use's identity uses it too. */
export function installationAccountId(state: RegistryState): number | undefined {
  if (state.installationAccountId !== undefined) return state.installationAccountId;
  const bindings = [...Object.values(state.profileAccountBindings), ...Object.values(state.profileBindings).filter(binding =>
    state.accounts.some(account => account.id === binding.accountId && account.userId === binding.userId))];
  const claimsFor = (knownFolder: boolean) => new Set(bindings.filter(binding => !!binding.profilePath === knownFolder && isDefaultProfile(binding)
    && state.accounts.some(account => account.id === binding.accountId)).map(binding => binding.accountId));
  const folders = claimsFor(true);
  const claims = folders.size ? folders : claimsFor(false);
  if (claims.size > 1) throw Error('The installation account has conflicting Default profile bindings.');
  return claims.values().next().value ?? (state.accounts.length === 1 ? state.accounts[0]!.id : undefined);
}

/** The installation's one account for a browser profile, or null when this profile has a claim on another.
 * Aux's rule (vendor/aux-daemon/installation-account.mjs, `auxInstallationAccount`): every Space shares the
 * installation's account unless a binding, the browser's own record or a sign-in says otherwise. */
export function installationAccount(state: RegistryState, context: ProfileContext): Account | null {
  const primaryId = installationAccountId(state);
  if (primaryId === undefined) return null;
  const account = state.accounts.find(row => row.id === primaryId);
  if (!account) throw Error('The installation account is missing.');
  const prior = Object.values(state.profileAccountBindings).filter(binding => binding.profileId === context.profileId || (!!context.profilePath && binding.profilePath === context.profilePath));
  if (prior.some(binding => binding.accountId !== primaryId) || (context.boundAccountId !== undefined && context.boundAccountId !== primaryId)
    || (!!context.boundUserId && context.boundUserId !== account.userId)) return null;
  const signedIn = state.profileBindings[context.profileId];
  if (signedIn && signedIn.userId !== account.userId) return null;
  return account;
}

export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  /** The session's refresh attempt key (cloud-account.ts): 32 random bytes in base64url, made when the session is stored
   * and kept with its tokens. A session stored before 702 has none until its next refresh stores one. */
  attemptKey?: string;
  /** The fingerprint of the installation key the service bound the session to (auth/device-registration.ts), when it is not
   * the installation's primary one: its post-quantum successor, from sign-in or a rebind. None: the primary. */
  installationKey?: string;
}
const ATTEMPT_KEY = /^[A-Za-z0-9_-]{43}$/, INSTALLATION_KEY = /^sha256:[a-f0-9]{64}$/;
/** The tokens, and the attempt key and installation key when they are well-formed. */
const tokensOf = (value: SessionTokens): SessionTokens => ({accessToken: value.accessToken, refreshToken: value.refreshToken, expiresAt: value.expiresAt,
  ...typeof value.attemptKey === 'string' && ATTEMPT_KEY.test(value.attemptKey) ? {attemptKey: value.attemptKey} : {},
  ...typeof value.installationKey === 'string' && INSTALLATION_KEY.test(value.installationKey) ? {installationKey: value.installationKey} : {}});

/** A session entry of `accounts.json` whose tokens are in the Keychain. */
const KEPT = Object.freeze({custody: 'keychain', version: 1});
const isKept = (entry: unknown) => isRecord(entry) && entry.custody === KEPT.custody && entry.version === KEPT.version;
/** An entry that carries a token itself: the format before the Keychain's, or a home whose Keychain has not taken it yet. */
const holdsTokens = (entry: unknown): entry is Record<string, unknown> => isRecord(entry) && ('accessToken' in entry || 'refreshToken' in entry);
const isTokens = (value: unknown): value is SessionTokens => isRecord(value) && typeof value.accessToken === 'string' && typeof value.refreshToken === 'string' && typeof value.expiresAt === 'number';
/** The registry with every token left out, for a backup: no file but an unmigrated `accounts.json` itself ever holds one. */
const withoutTokens = <S extends {sessions?: unknown}>(state: S): S =>
  isRecord(state.sessions) ? {...state, sessions: Object.fromEntries(Object.entries(state.sessions).map(([key, entry]) => [key, holdsTokens(entry) ? {...KEPT} : entry]))} : state;

export const sessionItem = (accountId: number) => `aux.session.v1_${accountId}`;
/** No Keychain: a daemon outside Aux, whose accounts.json holds the tokens. Only its caller chooses it. */
export const PLAIN_SESSIONS = 'plain';
/** Where a signed-in account's tokens are kept. Each call throws when the store fails; `read` answers undefined when the
 * account has no item, or the item is not a session or is another incarnation's (an account id given out again): either
 * way the person signs in again. */
export interface SessionCustody {
  read(accountId: number, incarnationId: string | undefined): SessionTokens | undefined;
  /** Saves, then reads the item back and throws unless it is what was saved. */
  save(accountId: number, incarnationId: string | undefined, tokens: SessionTokens): void;
  clear(accountId: number): void;
}
/** The custody on a secure store (the native host's inside Aux): one item per account, `{version: 1, incarnationId,
 * accessToken, refreshToken, expiresAt, attemptKey?, installationKey?}`. */
export function sessionCustody(store: {read(key: string): string | undefined; save(key: string, data: string): void; clear(key: string): void}): SessionCustody {
  const read = (accountId: number, incarnationId: string | undefined) => {
    const text = store.read(sessionItem(accountId));
    let item: unknown;
    try {
      item = text === undefined ? undefined : JSON.parse(text);
    } catch {
      return undefined;
    }
    if (!isRecord(item) || item.version !== 1 || item.incarnationId !== (incarnationId ?? null) || !isTokens(item)) return undefined;
    return tokensOf(item);
  };
  return {
    read,
    save(accountId, incarnationId, tokens) {
      const saved = tokensOf(tokens);
      store.save(sessionItem(accountId), JSON.stringify({version: 1, incarnationId: incarnationId ?? null, ...saved}));
      const kept = read(accountId, incarnationId);
      if (kept?.accessToken !== saved.accessToken || kept.refreshToken !== saved.refreshToken || kept.expiresAt !== saved.expiresAt
        || kept.attemptKey !== saved.attemptKey || kept.installationKey !== saved.installationKey) throw new Error('The account session item did not read back as saved');
    },
    clear: accountId => store.clear(sessionItem(accountId)),
  };
}

export interface RemovedBindings {
  profileBinding?: ProfileUserBinding;
  profileAccountBinding?: ProfileAccountBinding;
  removedAccountId?: number;
}

export interface AccountRegistry {
  /** Makes the first local account when the home has none, and moves tokens still in the file to the Keychain. Writes
   * nothing to a home that has an account, needs no repair and holds no token in a file. */
  ensureInitial(): void;
  /** Reads the file again (another process may have changed it). */
  reload(): void;
  /** The registry as clients may see it: what a signed-in session holds is left out. */
  getAll(): RegistryState;
  /** The installation's own account (`installationAccountId`), for Computer Use's identity. */
  installationAccountId(): number | undefined;
  getAccount(accountId: number): Account | undefined;
  requireAccount(accountId: number): Account;
  allAccountIds(): number[];
  getCurrentAccountId(): number;
  getSession(accountId: number): SessionTokens | undefined;
  getLocalBootstrap(accountId: number): Record<string, unknown> | undefined;
  getAccountIdForProfile(profileId: string): number | undefined;
  setCurrentAccountId(accountId: number): void;
  addAccount(input: {name: string; provider: Account['provider']; mode: Account['mode']; userId?: string | undefined; email?: string | undefined}): Account;
  updateAccount(accountId: number, changes: Partial<Pick<Account, 'name' | 'provider' | 'mode' | 'userId' | 'email' | 'profileUrl' | 'authStatus' | 'authPausedReason'>>): Account;
  /** Changes an account in one locked read-modify-write: `edit` may set or delete any field but the id. A cloud account may not
   * share its user with another signed-in one. */
  editAccount(accountId: number, edit: (account: Account) => void): Account;
  /** Removes the account, its tokens, its bootstrap record and every binding to it. If none is left, a new default account is made. */
  removeAccount(accountId: number): RegistryState;
  /** Pending profile-bound retirements, committed in the same write that removes the slot. */
  pendingAccountRemovals(): number[];
  /** Imports older MCP-only cleanup ids when their slot is no longer occupied. */
  reserveRetiredAccountIds(accountIds: number[]): number[];
  finishAccountRemoval(accountId: number): void;
  /** Stores the session, with `tokens.attemptKey` when it has a well-formed one (a refresh carries its session's), else the
   * key already stored with these same tokens (another daemon of the home stored this rotation first), else a new one. The
   * key is never made from the tokens. It is saved in the session's own Keychain item, written only with the tokens and
   * outside the registry's lock, as every Keychain call is: the native host refuses one made from inside it. Answers
   * whether it was saved: false when the Keychain refused it, and it is held in memory until the Keychain takes it. */
  setSession(accountId: number, tokens: SessionTokens): boolean;
  /** An optional account transition is published with the removal, before secure cleanup. */
  removeSession(accountId: number, transition?: (account: Account) => void): void;
  sessionSavePending(accountId: number): boolean;
  /** The account's analytics id, made and saved the first time. */
  resolveAnalyticsId(accountId: number): string;
  completeOnboarding(accountId: number): Account;
  upsertProfileBinding(input: {profileId: string; userId: string; accountId?: number | undefined; profileIndex?: number | undefined; profilePath?: string | undefined}): ProfileUserBinding;
  /** Removes a profile's bindings, by id or by folder. When no other binding then names the account, the account is
   * removed too (never the installation's own), unless `keepAccount`; `onRemove` gets the account before it goes. */
  /** What was removed (`null` when nothing was bound): the profile's user binding, its account binding, and the account
   * when removing the binding removed it too. */
  removeProfileBinding(input: {profileId?: string | undefined; profilePath?: string | undefined}, onRemove?: (account: Account) => void, options?: {keepAccount?: boolean}): RemovedBindings | null;
  clearProfileBindingsForAccount(accountId: number): void;
  ensureProfileAccount(context: ProfileContext): Account;
  /** Called after each change, with the account ids it touched. */
  onChange(listener: (accountIds: number[]) => void): () => void;
}

const competesForProfile = (user: ProfileUserBinding, other: ProfileAccountBinding | ProfileUserBinding, primary: number | undefined) =>
  user.accountId !== undefined && other.profileId !== user.profileId
    && ((!!user.profilePath && user.profilePath === other.profilePath) || (user.accountId === other.accountId && user.accountId !== primary));

function registerProfileUser(state: RegistryState, user: ProfileUserBinding): boolean {
  if (user.accountId === undefined || !state.accounts.some(account => account.id === user.accountId && account.userId === user.userId)) return false;
  const current = state.profileAccountBindings[user.profileId];
  if (current?.accountId === user.accountId && (current.profilePath || !user.profilePath)) return false;
  const binding: ProfileAccountBinding = {accountId: user.accountId, profileId: user.profileId, updatedAt: user.updatedAt};
  const profileIndex = user.profileIndex ?? current?.profileIndex, profilePath = user.profilePath ?? current?.profilePath;
  if (profileIndex !== undefined) binding.profileIndex = profileIndex;
  if (profilePath !== undefined) binding.profilePath = profilePath;
  state.profileAccountBindings[user.profileId] = binding;
  return true;
}

export function normalise(state: RegistryState): {changed: boolean; paused: number[]} {
  const exists = (accountId: number | undefined) => accountId !== undefined && state.accounts.some(account => account.id === accountId);
  let changed = false;
  const paused: number[] = [];
  for (const [key, binding] of Object.entries(state.profileBindings)) {
    if (binding.accountId !== undefined && !exists(binding.accountId)) {
      delete state.profileBindings[key];
      changed = true;
    }
  }
  const primary = installationAccountId(state);
  const users = Object.entries(state.profileBindings).filter(([key, user]) => key === user.profileId
    && state.accounts.some(account => account.id === user.accountId && account.userId === user.userId)).map(([, user]) => user);
  for (const [key, binding] of Object.entries(state.profileAccountBindings)) {
    const conflict = users.some(user => competesForProfile(user, binding, primary));
    if (!exists(binding.accountId) || conflict) {
      delete state.profileAccountBindings[key];
      changed = true;
    }
  }
  for (const user of users) if (registerProfileUser(state, user)) changed = true;
  const groups = new Map<string, Account[]>();
  for (const account of state.accounts) {
    if (account.mode !== 'cloud' || account.authStatus === 'paused') continue;
    for (const key of [account.userId && `user:${account.userId}`, account.email && `email:${account.email.trim().toLowerCase()}`]) {
      if (key) groups.set(key, [...groups.get(key) ?? [], account]);
    }
  }
  for (const group of groups.values()) {
    const [, ...later] = group.filter(account => account.authStatus !== 'paused').sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
    for (const account of later) {
      account.authStatus = 'paused';
      account.authPausedReason = 'duplicate_profile_account';
      delete state.sessions[String(account.id)];
      paused.push(account.id);
      changed = true;
    }
  }
  return {changed, paused};
}

const RETRY_SAVE_MS = 30_000;

export function createAccountRegistry(paths: Paths, {now = Date.now, uuid = randomUUID, onEvent = () => {}, registryLock = fn => fn(), write, writeAsync, publish, noteUntracked, custody: chosen}: {noteUntracked?: () => void; now?: () => number; uuid?: () => string; write?: <R>(work: () => R) => R; writeAsync?: <R>(work: () => R | Promise<R>) => Promise<R>;
  onEvent?: (message: string, fields: Record<string, unknown>) => void; registryLock?: RegistryLock | undefined; publish?: RegistryPublication | undefined; custody: SessionCustody | typeof PLAIN_SESSIONS}): AccountRegistry {
  if (!chosen) throw new Error('The account registry needs its session custody, or PLAIN_SESSIONS outside Aux');
  const custody = chosen === PLAIN_SESSIONS ? undefined : chosen;
  const backups = path.join(paths.controlHome, 'backups', 'accounts'), admit = write ?? (work => work());
  const backup = (state: RegistryState, reason: string, who: number | 'all') => {
    admit(() => mkdirSync(backups, {recursive: true, mode: 0o700}));
    admit(() => writeFileSync(path.join(backups, `${new Date(now()).toISOString().replaceAll(':', '-')}_${reason}_${who === 'all' ? 'all-accounts' : `account-${who}`}.json`), JSON.stringify(withoutTokens(state), null, 2), {mode: 0o600}));
  };
  /** The newest backup that is a registry, for a file that no longer parses. */
  const recover = (): RegistryState | undefined => {
    let names: string[];
    try {
      names = readdirSync(backups).filter(name => name.endsWith('.json')).sort().reverse();
    } catch {
      return undefined;
    }
    for (const name of names) {
      try {
        return checked(JSON.parse(readFileSync(path.join(backups, name), 'utf8')));
      } catch {
        // Not a registry: try the one before it.
      }
    }
    return undefined;
  };
  const storage = new FileJsonStoreBackend<RegistryState>(paths.accountsJson, EMPTY, {...write ? {write} : {}, ...writeAsync ? {writeAsync} : {}, ...publish ? {publish} : {}, ...noteUntracked ? {noteUntracked} : {}, recover,
    onCorrupt: (file, movedTo, error) => onEvent('accounts.json did not parse and was set aside', {file, movedTo, error})});
  const listeners = new Set<(accountIds: number[]) => void>();
  let cached: RegistryState | undefined, accountsById: Map<number, Account> | undefined;
  const setCached = (state: RegistryState | undefined) => {
    cached = state;
    accountsById = state ? new Map(state.accounts.map(account => [account.id, account])) : undefined;
  };
  const cloneAccount = (account: Account | undefined): Account | undefined => {
    if (!account) return undefined;
    for (const value of Object.values(account)) {
      if (value !== null && typeof value === 'object') return structuredClone(account);
    }
    return {...account};
  };
  /** The tokens of accounts whose entry is the marker, as last read from or saved to the Keychain; `unsaved` are those a
   * save was refused for, held here and offered again, never written to a file. */
  const held = new Map<number, SessionTokens>(), unsaved = new Map<number, number>(), refused = new Set<number>();

  const read = () => {
    if (!cached) setCached(checked(storage.read()));
    return cached!;
  };
  const incarnationOf = (state: RegistryState, accountId: number) => state.accounts.find(account => account.id === accountId)?.incarnationId as string | undefined;
  /** Whether the Keychain took the tokens (saved and read back). */
  const keep = (accountId: number, incarnationId: string | undefined, tokens: SessionTokens) => {
    if (!custody) return false;
    try {
      custody.save(accountId, incarnationId, tokens);
      unsaved.delete(accountId);
      return true;
    } catch (error) {
      // Said once per account: a store that refuses the item refuses it at every refresh.
      if (!refused.has(accountId)) onEvent('The Keychain did not take an account\'s session: it is held in memory, never written to a file, and offered again', {accountId, error});
      refused.add(accountId);
      return false;
    }
  };
  /** The account's Keychain item as it is now; undefined when there is none or it cannot be read. Never called under the
   * registry's lock: the native host refuses a Keychain call from inside it. */
  const stored = (accountId: number, incarnationId: string | undefined) => {
    try {
      return custody?.read(accountId, incarnationId);
    } catch {
      return undefined;
    }
  };
  /** A kept or held account's tokens. A store that cannot be read throws: an account is never signed out for it. */
  const kept = (state: RegistryState, accountId: number): SessionTokens | undefined => {
    const waiting = unsaved.get(accountId), entry = state.sessions[String(accountId)];
    let known = held.get(accountId);
    // A later rotation another daemon of this home wrote to the entry stands over the held one.
    if (known && waiting !== undefined && isTokens(entry) && entry.expiresAt > known.expiresAt) {
      [held, unsaved].forEach(map => map.delete(accountId));
      return tokensOf(entry);
    }
    if (known && waiting !== undefined && now() - waiting >= RETRY_SAVE_MS) {
      unsaved.set(accountId, now());
      // Another daemon of this home saved this same rotation, or a later one, meanwhile: its item stands, attempt key and all.
      const there = stored(accountId, incarnationOf(state, accountId));
      if (there && (there.refreshToken === known.refreshToken || there.expiresAt > known.expiresAt)) {
        held.set(accountId, known = there);
        unsaved.delete(accountId);
        settled(accountId);
        return there;
      }
      if (keep(accountId, incarnationOf(state, accountId), known)) settled(accountId);
    }
    if (known) return known;
    if (!custody) throw new DaemonError('INTERNAL_SERVER_ERROR', 'This account\'s session is in the Keychain, which this daemon cannot reach.');
    let tokens: SessionTokens | undefined;
    try {
      tokens = custody.read(accountId, incarnationOf(state, accountId));
    } catch (error) {
      throw new DaemonError('INTERNAL_SERVER_ERROR', 'This account\'s session could not be read from the Keychain.', {cause: error});
    }
    if (tokens) held.set(accountId, tokens);
    return tokens;
  };
  /** Held tokens the Keychain has now taken: the entry (one from before the move, or none for a first sign-in) becomes the marker. */
  const settled = (accountId: number) => {
    if (isKept(read().sessions[String(accountId)])) return;
    try {
      mutate(state => {
        const key = String(accountId), entry = state.sessions[key];
        if ((entry !== undefined && !holdsTokens(entry)) || !held.has(accountId) || !state.accounts.some(account => account.id === accountId))
          return {result: undefined, touched: null};
        state.sessions[key] = {...KEPT};
        return {result: undefined, touched: [accountId]};
      });
    } catch (error) {
      // Until the file says so the held tokens stay the ones answered, and this is tried again with them.
      unsaved.set(accountId, now());
      onEvent('An account\'s session is in the Keychain, but accounts.json could not be given its marker yet', {accountId, error});
    }
  };
  /** Forgets, here and in the Keychain, the sessions a written change removed. */
  const forget = (keys: string[]) => {
    for (const accountId of keys.map(Number).filter(isAccountId)) {
      held.delete(accountId);
      unsaved.delete(accountId);
      try {
        custody?.clear(accountId);
      } catch (error) {
        onEvent('A removed session\'s Keychain item could not be cleared', {accountId, error});
      }
    }
  };
  /** One locked change: validate and normalise what was read, apply, store in memory and write. `touched: null` writes
   * nothing unless normalisation itself changed something. */
  const mutate = <R>(change: (state: RegistryState) => {result: R; touched: number[] | null}): R => {
    let touched: number[] | null = null, gone: string[] = [];
    // The host's lock outside, the folder lock inside: the browser never sees the file mid-change.
    let result: R;
    try {
      result = registryLock(() => storage.withLock(raw => {
        const state = checked(raw), before = structuredClone(state), tidied = normalise(state);
        if (tidied.paused.length) {
          backup(before, 'duplicate-accounts-paused', 'all');
          onEvent('Signed-in accounts that share a user were paused, all but the oldest', {accountIds: tidied.paused});
        }
        const outcome = change(state);
        touched = outcome.touched ?? (tidied.changed ? [] : null);
        setCached(state);
        // Sessions the change removed, and held ones of accounts it removed (a first sign-in has no entry to remove).
        gone = touched ? [...Object.keys(before.sessions).filter(key => !(key in state.sessions)),
          ...[...unsaved.keys()].filter(id => !(String(id) in state.sessions) && !state.accounts.some(account => account.id === id)).map(String)] : [];
        return touched ? {result: outcome.result, next: state} : {result: outcome.result};
      }));
    } catch (error) {
      // A change whose write was refused is not kept: the next read is the file's.
      setCached(undefined);
      throw error;
    }
    forget(gone);
    if (touched) for (const listener of listeners) listener(touched);
    return result;
  };

  /** Above every id the file has ever mentioned, so a deleted account's id is not given out again. */
  const nextId = (state: RegistryState) => {
    const seen = [...state.accounts.map(account => account.id), ...Object.values(state.profileAccountBindings).map(binding => binding.accountId),
      ...[...Object.keys(state.sessions), ...Object.keys(state.localBootstraps)].map(Number).filter(isAccountId),
      ...state.pendingAccountRemovals ?? [],
      ...(isAccountId(state.installationAccountId) ? [state.installationAccountId] : []),
      ...(isAccountId(state.lastAllocatedAccountId) ? [state.lastAllocatedAccountId] : [])];
    const id = seen.length ? Math.max(...seen) + 1 : 0;
    if (!isAccountId(id)) throw Error('The installation has no available account slots.');
    return id;
  };
  const sameUser = (state: RegistryState, userId: string | undefined, except?: number) =>
    !!userId && state.accounts.some(account => account.id !== except && account.mode === 'cloud' && account.authStatus === 'active' && account.userId === userId);
  const makeAccount = (state: RegistryState, fields: Pick<Account, 'name' | 'provider' | 'mode'> & {userId?: string | undefined; email?: string | undefined}): Account => {
    const id = nextId(state);
    if (fields.mode === 'cloud' && sameUser(state, fields.userId)) throw new DaemonError('CONFLICT', 'Another account is already signed in as this user.');
    const account: Account = {id, name: fields.name, provider: fields.provider, mode: fields.mode, authStatus: 'active', analyticsId: uuid(), createdAt: now(), incarnationId: uuid()};
    if (fields.userId !== undefined) account.userId = fields.userId;
    if (fields.email !== undefined) account.email = fields.email;
    state.accounts.push(account);
    state.lastAllocatedAccountId = id;
    for (const folder of [paths.accountRoot(account.id), paths.accountTaskRoot(account.id)]) admit(() => mkdirSync(folder, {recursive: true, mode: 0o700}));
    return account;
  };
  const find = (state: RegistryState, accountId: number) => {
    const account = state.accounts.find(row => row.id === accountId);
    if (!account) throw notFound('Account not found');
    return account;
  };
  const drop = (state: RegistryState, accountId: number, reason = 'account-removed') => {
    const account = find(state, accountId);
    state.lastAllocatedAccountId = nextId(state) - 1;
    if (reason === 'remove_profile_bound_account') state.pendingAccountRemovals = [...new Set([...state.pendingAccountRemovals ?? [], accountId])];
    if (state.sessions[String(accountId)]) backup(state, reason, accountId);
    state.accounts = state.accounts.filter(row => row.id !== accountId);
    delete state.sessions[String(accountId)];
    delete state.localBootstraps[String(accountId)];
    for (const bindings of [state.profileBindings, state.profileAccountBindings] as Record<string, {accountId?: number; userId?: string}>[]) {
      for (const [key, binding] of Object.entries(bindings)) {
        if (binding.accountId === accountId || (binding.accountId === undefined && !!account.userId && binding.userId === account.userId)) delete bindings[key];
      }
    }
    if (!state.accounts.length) {
      const fresh = makeAccount(state, {name: 'Local Account', provider: 'anonymous', mode: 'local'});
      state.installationAccountId = fresh.id;
    }
    if (state.currentAccountId === accountId || !state.accounts.some(row => row.id === state.currentAccountId)) state.currentAccountId = state.accounts[0]!.id;
    if (state.installationAccountId === accountId) delete state.installationAccountId;
    return account;
  };
  /** Whether another profile than `profileId` is bound to the account. */
  const tiedElsewhere = (state: RegistryState, accountId: number, profileId: string) =>
    [...Object.values(state.profileBindings), ...Object.values(state.profileAccountBindings)].some(binding => binding.accountId === accountId && binding.profileId !== profileId);

  /** Every backup that still holds a token, rewritten in place without it (the entry becomes the marker). */
  const scrubBackups = () => {
    let names: string[];
    try {
      names = readdirSync(backups).filter(name => name.endsWith('.json'));
    } catch {
      return;
    }
    for (const name of names) {
      const file = path.join(backups, name), temporary = `${file}.${process.pid}.tmp`;
      try {
        const text = readFileSync(file, 'utf8');
        if (!text.includes('"accessToken"') && !text.includes('"refreshToken"')) continue;
        const state = JSON.parse(text) as {sessions?: unknown}, scrubbed = JSON.stringify(withoutTokens(state), null, 2);
        if (scrubbed.includes('"accessToken"') || scrubbed.includes('"refreshToken"')) throw new Error('a token is outside the sessions map');
        admit(() => writeFileSync(temporary, scrubbed, {mode: 0o600}));
        admit(() => renameSync(temporary, file));
      } catch (error) {
        admit(() => rmSync(temporary, {force: true}));
        onEvent('A backup of accounts.json still holds a session token and could not be rewritten', {file, error});
      }
    }
  };
  /** The versioned move of sessions from the file to the Keychain (the marker's `version`). For each entry that holds
   * tokens: they are saved and read back (the Keychain's own are kept instead when they are the later ones: a move that was
   * cut short after a refresh), then the entry becomes the marker in one locked write. An account the Keychain refuses keeps
   * its entry as it is and is tried again at the next start. Once no entry holds a token, the backups are rewritten. */
  const migrateSessions = () => {
    if (!custody) return;
    const state = read(), moved = new Map<string, SessionTokens>();
    for (const [key, entry] of Object.entries(state.sessions)) {
      const accountId = Number(key);
      if (!holdsTokens(entry) || !isAccountId(accountId)) continue;
      if (!isTokens(entry)) {
        onEvent('A session in accounts.json is not a session and was left as it is', {accountId});
        continue;
      }
      const incarnationId = incarnationOf(state, accountId);
      try {
        const there = custody.read(accountId, incarnationId);
        if (there && there.expiresAt >= entry.expiresAt) moved.set(key, there);
        else {
          custody.save(accountId, incarnationId, entry);
          moved.set(key, tokensOf(entry));
        }
      } catch (error) {
        onEvent('An account\'s session stays in accounts.json: the Keychain did not take it', {accountId, error});
      }
    }
    if (moved.size) {
      const found = new Map([...moved.keys()].map(key => [key, (state.sessions[key] as SessionTokens).refreshToken]));
      mutate(current => {
        const done: number[] = [];
        for (const [key, tokens] of moved) {
          // Only the entry that was moved: one changed meanwhile waits for the next start.
          const entry = current.sessions[key];
          if (!isTokens(entry) || entry.refreshToken !== found.get(key)) continue;
          current.sessions[key] = {...KEPT};
          held.set(Number(key), tokens);
          done.push(Number(key));
        }
        return {result: undefined, touched: done.length ? done : null};
      });
      onEvent('Account sessions were moved from accounts.json to the Keychain', {accountIds: [...moved.keys()].map(Number)});
    }
    if (!Object.values(read().sessions).some(holdsTokens)) scrubBackups();
  };

  return {
    ensureInitial() {
      const state = storage.exists() ? read() : undefined;
      if (!state?.accounts.length || normalise(structuredClone(state)).changed) {
        mutate(state => {
          if (state.accounts.length) return {result: undefined, touched: null};
          const account = makeAccount(state, {name: 'Local Account', provider: 'anonymous', mode: 'local'});
          state.currentAccountId = account.id;
          state.installationAccountId = account.id;
          return {result: undefined, touched: [account.id]};
        });
      }
      migrateSessions();
    },
    reload() {
      setCached(undefined);
      // What was saved is read again; what the Keychain has not taken yet is only here.
      for (const accountId of [...held.keys()]) if (!unsaved.has(accountId)) held.delete(accountId);
      read();
    },
    getAll() {
      const state = structuredClone(read());
      delete state.lastAllocatedAccountId;
      delete state.pendingAccountRemovals;
      // A held first sign-in counts as a session too, while this daemon holds it.
      state.sessions = Object.fromEntries([...new Set([...Object.keys(state.sessions), ...[...unsaved.keys()].map(String)])].map(key => [key, {}]));
      return state;
    },
    installationAccountId: () => installationAccountId(read()),
    getAccount: accountId => (read(), cloneAccount(accountsById!.get(accountId))),
    requireAccount: accountId => {
      read();
      const account = accountsById!.get(accountId);
      if (!account) throw notFound('Account not found');
      return cloneAccount(account)!;
    },
    allAccountIds: () => read().accounts.map(account => account.id),
    getCurrentAccountId: () => read().currentAccountId,
    getSession(accountId) {
      const state = read(), entry = state.sessions[String(accountId)];
      return structuredClone(isKept(entry) || unsaved.has(accountId) ? kept(state, accountId) : entry as SessionTokens | undefined);
    },
    getLocalBootstrap: accountId => structuredClone(read().localBootstraps[String(accountId)] as Record<string, unknown> | undefined),
    getAccountIdForProfile: profileId => read().profileBindings[profileId]?.accountId ?? read().profileAccountBindings[profileId]?.accountId,
    setCurrentAccountId(accountId) {
      mutate(state => {
        find(state, accountId);
        if (state.currentAccountId === accountId) return {result: undefined, touched: null};
        state.currentAccountId = accountId;
        return {result: undefined, touched: [accountId]};
      });
    },
    addAccount: input => mutate(state => {
      const account = makeAccount(state, input);
      return {result: structuredClone(account), touched: [account.id]};
    }),
    updateAccount: (accountId, changes) => mutate(state => {
      const account = find(state, accountId), merged = {...account, ...Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined))};
      if (merged.mode === 'cloud' && sameUser(state, merged.userId as string | undefined, accountId)) throw new DaemonError('CONFLICT', 'Another account is already signed in as this user.');
      Object.assign(account, merged);
      return {result: structuredClone(account), touched: [accountId]};
    }),
    editAccount: (accountId, edit) => mutate(state => {
      const account = find(state, accountId), changed = structuredClone(account);
      edit(changed);
      changed.id = accountId;
      if (changed.mode === 'cloud' && changed.authStatus !== 'paused' && sameUser(state, changed.userId, accountId)) throw new DaemonError('CONFLICT', 'Another account is already signed in as this user.');
      for (const key of Object.keys(account)) if (!(key in changed)) delete account[key];
      Object.assign(account, changed);
      return {result: structuredClone(account), touched: [accountId]};
    }),
    removeAccount: accountId => mutate(state => {
      drop(state, accountId);
      return {result: structuredClone(state), touched: [accountId]};
    }),
    pendingAccountRemovals: () => [...read().pendingAccountRemovals ?? []],
    reserveRetiredAccountIds: accountIds => mutate(state => {
      const valid = [...new Set(accountIds)].filter(id => isAccountId(id) && id !== installationAccountId(state) && !state.accounts.some(row => row.id === id));
      if (!valid.length) return {result: valid, touched: null};
      const highest = Math.max(nextId(state) - 1, ...valid);
      if (highest === state.lastAllocatedAccountId) return {result: valid, touched: null};
      state.lastAllocatedAccountId = highest;
      return {result: valid, touched: []};
    }),
    finishAccountRemoval: accountId => mutate(state => {
      if (!state.pendingAccountRemovals?.includes(accountId) || state.accounts.some(row => row.id === accountId)) return {result: undefined, touched: null};
      state.pendingAccountRemovals = state.pendingAccountRemovals.filter(id => id !== accountId);
      return {result: undefined, touched: []};
    }),
    setSession(accountId, tokens) {
      const given = tokensOf(tokens), incarnationId = find(read(), accountId).incarnationId;
      // Given without a key (a sign-in, or the first rotation of a session stored before 702), the session keeps the key
      // stored with these same tokens by a daemon of this home that stored this rotation first, so every daemon names the
      // next rotation alike; else it gets a new one. The Keychain is read here, outside the registry's lock.
      const sameTokens = (there: SessionTokens | undefined) => there?.refreshToken === given.refreshToken ? there.attemptKey : undefined;
      const next = {...given, attemptKey: given.attemptKey ?? sameTokens(stored(accountId, incarnationId)) ?? sameTokens(held.get(accountId)) ?? randomBytes(32).toString('base64url')};
      const saved = keep(accountId, incarnationId, next);
      mutate(state => {
        find(state, accountId);
        const key = String(accountId), entry = state.sessions[key];
        if (!custody) {
          // Outside Aux the file holds the tokens, and the same key rule is read from it, under its lock.
          if (!given.attemptKey && isTokens(entry)) next.attemptKey = sameTokens(tokensOf(entry)) ?? next.attemptKey;
          state.sessions[key] = next;
          return {result: undefined, touched: [accountId]};
        }
        // In the Keychain, or held in memory until it takes them. An entry from before the move that holds this account's
        // tokens is given their successor (the same key rule read from it); a marker stays; a first sign-in writes nothing.
        if (saved) state.sessions[key] = {...KEPT};
        else if (isTokens(entry)) {
          if (!given.attemptKey) next.attemptKey = sameTokens(tokensOf(entry)) ?? next.attemptKey;
          state.sessions[key] = next;
        }
        held.set(accountId, next);
        if (!saved) unsaved.set(accountId, now());
        return {result: undefined, touched: [accountId]};
      });
      return saved || !custody;
    },
    sessionSavePending: accountId => unsaved.has(accountId),
    removeSession(accountId, transition) {
      const key = String(accountId);
      const onlyHeld = unsaved.has(accountId) && !read().sessions[key];
      mutate(state => {
        if (state.sessions[key]) {
          backup(state, 'session-removed', accountId);
          delete state.sessions[key];
        } else if (!transition) return {result: undefined, touched: null};
        transition?.(find(state, accountId));
        return {result: undefined, touched: [accountId]};
      });
      if (onlyHeld && unsaved.has(accountId)) forget([key]);
    },
    resolveAnalyticsId(accountId) {
      const known = read().accounts.find(account => account.id === accountId)?.analyticsId;
      return known || mutate(state => {
        const account = find(state, accountId);
        if (account.analyticsId) return {result: account.analyticsId, touched: null};
        account.analyticsId = uuid();
        return {result: account.analyticsId, touched: [accountId]};
      });
    },
    completeOnboarding: accountId => mutate(state => {
      const account = find(state, accountId);
      if (account.onboardingCompletedAt != null) return {result: structuredClone(account), touched: null};
      account.onboardingCompletedAt = new Date(now()).toISOString() as never;
      return {result: structuredClone(account), touched: [accountId]};
    }),
    upsertProfileBinding: input => mutate(state => {
      if (input.accountId !== undefined) find(state, input.accountId);
      const previous = state.profileBindings[input.profileId];
      if (previous && previous.userId !== input.userId) throw new DaemonError('CONFLICT', 'This browser profile is already bound to a different account.', {appCode: 'AUX_PROFILE_ALREADY_BOUND_TO_DIFFERENT_ACCOUNT'});
      const binding: ProfileUserBinding = {profileId: input.profileId, userId: input.userId, updatedAt: now()};
      const accountId = input.accountId ?? previous?.accountId, profileIndex = input.profileIndex ?? previous?.profileIndex, profilePath = input.profilePath ?? previous?.profilePath;
      if (accountId !== undefined) binding.accountId = accountId;
      if (profileIndex !== undefined) binding.profileIndex = profileIndex;
      if (profilePath !== undefined) binding.profilePath = profilePath;
      const primary = installationAccountId(state);
      for (const [key, other] of Object.entries(state.profileBindings)) {
        if (competesForProfile(binding, other, primary)) delete state.profileBindings[key];
      }
      for (const [key, other] of Object.entries(state.profileAccountBindings)) {
        if (competesForProfile(binding, other, primary)) delete state.profileAccountBindings[key];
      }
      state.profileBindings[input.profileId] = binding;
      registerProfileUser(state, binding);
      return {result: structuredClone(binding), touched: accountId === undefined ? [] : [accountId]};
    }),
    removeProfileBinding: (input, onRemove, options) => mutate(state => {
      if (input.profileId === undefined && input.profilePath === undefined) throw new DaemonError('BAD_REQUEST', 'profileId or profilePath is required');
      const primary = installationAccountId(state);
      const matches = (binding: {profileId: string; profilePath?: string | undefined}) =>
        (input.profileId !== undefined && binding.profileId === input.profileId) || (!!input.profilePath && binding.profilePath === input.profilePath);
      const touched = new Set<number>(), result: RemovedBindings = {};
      for (const [field, bindings] of [['profileBinding', state.profileBindings], ['profileAccountBinding', state.profileAccountBindings]] as const) {
        for (const [key, binding] of Object.entries(bindings as Record<string, ProfileUserBinding | ProfileAccountBinding>)) {
          if (!matches(binding)) continue;
          delete (bindings as Record<string, unknown>)[key];
          // The first match of each kind is the profile's own; the answer names it.
          (result as Record<string, unknown>)[field] ??= structuredClone(binding);
          if (binding.accountId !== undefined) touched.add(binding.accountId);
        }
      }
      if (!result.profileBinding && !result.profileAccountBinding) return {result: null, touched: null};
      // An account no profile uses any more goes with its last binding; the installation's own account never does.
      const orphan = options?.keepAccount ? undefined : [...touched].find(accountId => accountId !== primary
        && ![...Object.values(state.profileBindings), ...Object.values(state.profileAccountBindings)].some(binding => binding.accountId === accountId));
      if (orphan !== undefined) {
        onRemove?.(structuredClone(find(state, orphan)));
        drop(state, orphan, 'remove_profile_bound_account');
        result.removedAccountId = orphan;
      }
      return {result, touched: [...touched]};
    }),
    clearProfileBindingsForAccount(accountId) {
      mutate(state => {
        const keys = Object.entries(state.profileBindings).filter(([, binding]) => binding.accountId === accountId).map(([key]) => key);
        for (const key of keys) delete state.profileBindings[key];
        return {result: undefined, touched: keys.length ? [accountId] : null};
      });
    },
    ensureProfileAccount: context => mutate(state => {
      const byFolder = <B extends {profileId: string; profilePath?: string | undefined}>(bindings: Record<string, B>) =>
        Object.values(bindings).filter(binding => binding.profileId === context.profileId || (!!context.profilePath && binding.profilePath === context.profilePath));
      if (context.localOnly) for (const binding of byFolder(state.profileBindings)) delete state.profileBindings[binding.profileId];
      const previous = state.profileAccountBindings[context.profileId];
      const eligible = (account: Account | undefined): account is Account => !!account && (!context.localOnly
        || (account.mode === 'local' && !account.userId && !state.sessions[String(account.id)] && (state.localBootstraps[String(account.id)] as {hasEverBoundCloudUser?: boolean} | undefined)?.hasEverBoundCloudUser !== true));
      const byId = (accountId: number | undefined) => accountId === undefined ? undefined : state.accounts.find(row => row.id === accountId);
      const userId = context.auxUserId ?? context.boundUserId;
      const isBound = (context.bindingVersion ?? 0) >= 1 && !context.localOnly && !!userId;
      const bound = isBound ? byId(context.boundAccountId) : undefined;
      if (isBound && (!bound || bound.userId !== userId || (context.boundUserId && context.boundUserId !== userId)
        || byFolder(state.profileAccountBindings).some(binding => binding.accountId !== bound.id))) {
        throw new DaemonError('CONFLICT', 'The account connected to this profile changed or is unavailable. Sign in again.');
      }
      const free = (account: Account | undefined) => account && !tiedElsewhere(state, account.id, context.profileId) ? account : undefined;
      const ofUser = (account: Account | undefined) => account && !!context.boundUserId && account.userId === context.boundUserId ? account : undefined;
      const pausedDuplicates = state.accounts.filter(account => ofUser(account) && account.authPausedReason === 'duplicate_profile_account');
      // Aux's rule first: every Space shares the installation's account unless this profile has a claim on another.
      const candidates: (Account | undefined)[] = [
        context.localOnly ? undefined : installationAccount(state, context) ?? undefined,
        byId(state.profileBindings[context.profileId]?.accountId),
        previous && (!previous.profilePath || !context.profilePath || previous.profilePath === context.profilePath) ? byId(previous.accountId) : undefined,
        ...byFolder(state.profileAccountBindings).filter(binding => binding.profileId !== context.profileId).map(binding => byId(binding.accountId)),
        pausedDuplicates.find(account => account.id === context.boundAccountId || account.id === context.profileIndex),
        ofUser(byId(context.boundAccountId)) && !tiedElsewhere(state, context.boundAccountId!, context.profileId) && previous?.accountId === context.boundAccountId ? byId(context.boundAccountId) : undefined,
        pausedDuplicates.length === 1 ? free(pausedDuplicates[0]) : undefined,
        free(state.accounts.find(account => ofUser(account) && account.mode === 'cloud' && account.authStatus === 'active')),
        free(context.boundUserId ? ofUser(byId(context.boundAccountId)) : byId(context.boundAccountId)),
        free(byId(context.profileIndex)),
      ];
      let account = bound ?? candidates.find(eligible), created = false;
      if (!account) {
        account = makeAccount(state, {name: 'Local Account', provider: 'anonymous', mode: 'local'});
        created = true;
        onEvent('A new local account was made for a browser profile', {accountId: account.id, profileId: context.profileId, reason: context.localOnly ? 'the profile is local only' : 'no account matched the profile'});
      }
      const profileIndex = context.profileIndex ?? previous?.profileIndex, profilePath = context.profilePath || previous?.profilePath;
      const unchanged = previous && previous.accountId === account.id && previous.profileIndex === profileIndex && previous.profilePath === profilePath;
      if (!unchanged) {
        const binding: ProfileAccountBinding = {accountId: account.id, profileId: context.profileId, updatedAt: now()};
        if (profileIndex !== undefined) binding.profileIndex = profileIndex;
        if (profilePath !== undefined) binding.profilePath = profilePath;
        // The browser may have replaced a legacy profile identifier for the
        // same folder. Keep distinct folders registered to the same account.
        for (const other of byFolder(state.profileAccountBindings)) {
          if (other.profileId === context.profileId) continue;
          delete state.profileAccountBindings[other.profileId];
          delete state.profileBindings[other.profileId];
        }
        state.profileAccountBindings[context.profileId] = binding;
        // When the account is the bound user's and the folder is known, the user binding follows.
        const user = state.profileBindings[context.profileId];
        if (user && ofUser(account) && profilePath && (user.accountId !== account.id || user.profilePath !== profilePath)) state.profileBindings[context.profileId] = {...user, accountId: account.id, profilePath, updatedAt: now()};
      }
      return {result: structuredClone(account), touched: created || !unchanged ? [account.id] : null};
    }),
    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
