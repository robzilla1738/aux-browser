import type {AccountRegistry} from '../data/accounts.ts';

export const EXTERNAL_OWNER_UNAVAILABLE = 'EXTERNAL_OWNER_UNAVAILABLE';
type Snapshot = {mode: unknown; authStatus: unknown; userId: unknown; session: boolean};

export interface ExternalOwners {
  epoch(accountId: number): number;
  suspended(accountId: number): boolean;
  revoke(accountId: number): void;
  suspend(accountId: number): () => void;
  /** Told of each auth change of the account (`onAccountAuthChange`). */
  onAuthChange(accountId: number, listener: () => void): () => void;
}

const owners = new WeakMap<object, ExternalOwners>();
/** The registry's external owners, made once and following its changes. */
export function externalOwners(registry: Pick<AccountRegistry, 'getAccount' | 'getSession' | 'allAccountIds' | 'onChange'>): ExternalOwners {
  const existing = owners.get(registry);
  if (existing) return existing;
  const epochs = new Map<number, number>(), suspended = new Set<number>(), listeners = new Map<number, Set<() => void>>();
  const snapshot = (id: number): Snapshot | undefined => {
    const account = registry.getAccount(id) as {mode?: unknown; authStatus?: unknown; userId?: unknown} | undefined;
    return account && {mode: account.mode, authStatus: account.authStatus, userId: account.userId, session: !!registry.getSession(id)};
  };
  const seen = new Map<number, Snapshot | undefined>(registry.allAccountIds().map(id => [id, snapshot(id)]));
  const tell = (id: number) => {
    for (const listener of [...listeners.get(id) ?? []]) listener();
  };
  const made: ExternalOwners = {
    epoch: id => epochs.get(id) ?? 0,
    suspended: id => suspended.has(id),
    revoke(id) {
      epochs.set(id, (epochs.get(id) ?? 0) + 1);
      tell(id);
    },
    suspend(id) {
      if (suspended.has(id)) throw Object.assign(new Error('The account is being signed out.'), {code: EXTERNAL_OWNER_UNAVAILABLE});
      made.revoke(id);
      suspended.add(id);
      return () => void suspended.delete(id);
    },
    onAuthChange(id, listener) {
      let set = listeners.get(id);
      if (!set) listeners.set(id, set = new Set());
      set.add(listener);
      return () => void set.delete(listener);
    },
  };
  registry.onChange(ids => {
    for (const id of ids) {
      const before = seen.get(id), after = snapshot(id);
      seen.set(id, after);
      const revoked = !!before && (!after || before.mode !== after.mode || before.authStatus !== after.authStatus || before.userId !== after.userId || (before.session && !after.session));
      if (revoked) made.revoke(id);
      else if (before?.session !== after?.session) tell(id);
    }
  });
  owners.set(registry, made);
  return made;
}

type Registry = Pick<AccountRegistry, 'getAccount' | 'getAll' | 'getCurrentAccountId'>;
const ACCOUNT_KEYS = ['id', 'mode', 'provider', 'userId', 'authStatus', 'createdAt', 'incarnationId'] as const;
const BINDING_OWNER_KEYS = ['profileId', 'accountId', 'profilePath'] as const;
const BINDING_KEYS = ['profileId', 'accountId', 'profileIndex', 'profilePath', 'updatedAt'] as const;
const pick = (from: Record<string, unknown>, keys: readonly string[]) => Object.fromEntries(keys.filter(key => Object.hasOwn(from, key) && from[key] !== undefined).map(key => [key, from[key]]));
const safe = (value: unknown) => Number.isSafeInteger(value);

export function selectedAccountIdentity(registry: Registry, owner: ExternalOwners, accountId: number, profileId: string) {
  const account = registry.getAccount(accountId) as unknown as Record<string, unknown> | undefined;
  if (!account || !safe(account.id) || (account.id as number) < 0 || !safe(account.createdAt) || typeof account.incarnationId !== 'string' || typeof profileId !== 'string' || !profileId
    || owner.suspended(accountId)) throw new Error('The selected account/profile is unavailable.');
  const current = registry.getAccount(accountId) as unknown as Record<string, unknown>;
  if (ACCOUNT_KEYS.some(key => current[key] !== account[key])) throw new Error('The selected account changed.');
  const binding = registry.getAll().profileAccountBindings[profileId] as unknown as Record<string, unknown> | undefined;
  if (!binding || binding.profileId !== profileId || binding.accountId !== accountId) throw new Error('The selected profile binding changed.');
  return Object.freeze({account: Object.freeze(pick(account, ACCOUNT_KEYS)), profileBinding: Object.freeze(pick(binding, BINDING_KEYS))});
}

export function productivityGuard({registry, owner, assertOwner}: {registry: Registry; owner: ExternalOwners; assertOwner(): void},
  accountId: number, profileId: string, controller: AbortController) {
  const account = registry.getAccount(accountId) as unknown as Record<string, unknown> | undefined;
  if (!account || account.id !== accountId || !safe(account.createdAt) || typeof profileId !== 'string' || !profileId) throw new Error('The originating profile account is unavailable.');
  const identityOf = (from: Record<string, unknown> | undefined) => JSON.stringify(['id', 'mode', 'userId', 'authStatus', 'provider'].map(key => from?.[key] ?? null));
  const bindingOf = () => {
    const binding = registry.getAll().profileAccountBindings[profileId] as unknown as Record<string, unknown> | undefined;
    return binding && binding.profileId === profileId && binding.accountId === accountId ? JSON.stringify(BINDING_OWNER_KEYS.map(key => binding[key] ?? null)) : undefined;
  };
  const createdAt = account.createdAt, incarnation = account.incarnationId, epoch = owner.epoch(accountId), identity = identityOf(account), binding = bindingOf();
  const assertCurrent = () => {
    assertOwner();
    const now = registry.getAccount(accountId) as unknown as Record<string, unknown> | undefined;
    if (now?.createdAt !== createdAt) throw Object.assign(new Error('The selected Aux account changed. Start a new CLI or MCP process and try again.'), {code: 'CONFLICT'});
    if (now?.incarnationId !== incarnation || identityOf(now) !== identity || owner.epoch(accountId) !== epoch || owner.suspended(accountId) || !binding || bindingOf() !== binding)
      throw new Error('The originating profile account changed. Start the request again.');
    controller.signal.throwIfAborted();
  };
  assertCurrent();
  const off = owner.onAuthChange(accountId, () => {
    try {
      assertCurrent();
    } catch (error) {
      controller.abort(error);
    }
  });
  return {assertCurrent, dispose: off, createdAt, incarnation, profileId};
}
