import type {AccountRegistry} from '../data/accounts.ts';

type Registry = Pick<AccountRegistry, 'allAccountIds' | 'getAccount' | 'getSession' | 'onChange'>;

/** What a page shows of the account, as one string; null once it is gone. */
function shapeOf(accounts: Registry, accountId: number): string | null {
  const found = accounts.getAccount(accountId);
  return found ? JSON.stringify([found.mode, found.authStatus, found.authPausedReason, found.userId, found.email, found.name, !!accounts.getSession(accountId)]) : null;
}

/** Emits `account:updated` for each account whose shape changed; answers the unsubscribe. */
export function followAccountChanges(accounts: Registry, emit: (accountId: number) => void): () => void {
  const seen = new Map(accounts.allAccountIds().map(id => [id, shapeOf(accounts, id)]));
  return accounts.onChange(ids => {
    for (const id of ids) {
      const now = shapeOf(accounts, id);
      if ((seen.get(id) ?? null) === now) continue;
      if (now === null) seen.delete(id);
      else seen.set(id, now);
      emit(id);
    }
  });
}
