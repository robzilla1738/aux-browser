import {existsSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import type {SyncKeyCustody} from '../auth/sync-key.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {accountBootstrap} from '../startup/accounts.ts';
import {LEGACY_INDEX} from './chat-index-name.ts';

const OWNER_FILE = 'owner.json';
const DRIVE_FILES = ['drive.db', 'drive.db-wal', 'drive.db-shm'];

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return value && typeof value === 'object' ? value as Record<string, unknown> : {};
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : {};
  }
}

export async function syncHygiene(daemon: Daemon, accountId: number, custody?: SyncKeyCustody) {
  const {accounts, paths} = daemon.data, write = <R>(work: () => R) => daemon.boundary.sync(work);
  const account = accounts.requireAccount(accountId), bootstrap = accounts.getLocalBootstrap(accountId) ?? {};
  const revoked = typeof bootstrap.revokedSyncKeyOwner === 'string' ? bootstrap.revokedSyncKeyOwner : undefined;
  const bound = typeof bootstrap.boundUserId === 'string' ? bootstrap.boundUserId : undefined;

  // A deleted owner's sync key, revoked by the native host (its row becomes `aux.csk.revoked.v1`).
  if (revoked && bound === revoked) {
    const revoker = custody ?? (await import('../auth/cloud.ts')).nativeSyncKeyCustody();
    const status = revoker ? revoker.revokeDeletedOwner(accountId, revoked) : 'native host unavailable';
    if (status !== 'revoked') throw new Error(`Deleted account Sync-key revocation is pending (${status})`);
  }

  // A signed-in slot with no session cannot refresh: paused, so the person can sign in again.
  if (account.mode === 'cloud' && account.authStatus !== 'paused' && !accounts.getSession(accountId)) {
    daemon.logger.warn('[Auth] A signed-in account has no session; pausing it so it can sign in again', {accountId, detail: 'orphaned_cloud_account_without_session'});
    accounts.editAccount(accountId, row => {
      row.authStatus = 'paused';
      row.authPausedReason = 'session_missing';
    });
  } else if (!(account.mode === 'local' || account.mode === 'cloud') || !(account.authStatus === 'active' || account.authStatus === 'paused')) {
    daemon.logger.warn('[Auth] An account is in a state start-up does not know', {accountId, mode: account.mode, authStatus: account.authStatus});
  }

  const owner = account.mode === 'cloud' ? account.userId : bound;
  if (!owner) return;
  const control = paths.accountRoot(accountId), syncDir = path.join(control, 'sync'), markerFile = path.join(syncDir, OWNER_FILE);
  const marker = readJson(markerFile), at = Date.now();
  const stale = marker ? marker.version !== 1 || marker.userId !== owner : !!revoked && revoked !== owner;
  const retire = (file: string) => {
    if (existsSync(file)) write(() => renameSync(file, `${file}.retired-${at}`));
  };
  if (stale) {
    daemon.data.close(accountId);
    for (const name of DRIVE_FILES) retire(path.join(syncDir, name));
  }
  const index = path.join(syncDir, LEGACY_INDEX), indexOwner = readJson(index)?.userId;
  if (typeof indexOwner === 'string' && indexOwner !== owner) retire(index);
  if (revoked) for (const name of ['organization-sync.json', 'organization-settings-sync.json']) {
    const file = path.join(control, name);
    if (readJson(file)?.userId === revoked) retire(file);
  }
  if (!marker || stale) {
    if (!existsSync(syncDir)) return;
    const temporary = `${markerFile}.${process.pid}.${at}.tmp`;
    write(() => {
      writeFileSync(temporary, JSON.stringify({version: 1, userId: owner}), {mode: 0o600, flag: 'wx'});
      renameSync(temporary, markerFile);
    });
  }
}

/** Fills start-up's steps 1 and 10 and sync's part of "forget". `custody` is for tests; inside Aux it is the native host's. */
export function registerSyncAccountSteps(daemon: Daemon, {bindings, custody}: {bindings(): Promise<Bindings>; custody?: SyncKeyCustody | undefined}) {
  const boot = accountBootstrap(daemon);
  boot.step('syncHygiene', ({id}) => syncHygiene(daemon, id, custody));
  boot.step('syncReconcile', async ({id}) => (await bindings()).notifyAgentFileChange(id, 'reconcile'));
  // "Forget" (sign-out and removal): agent file sync stops for the account.
  boot.onForget('agent file sync', async accountId => (await (await import('../namespaces/sync.ts')).agentSync(daemon, await bindings())).stop(accountId));
  boot.onForget('organization sync', async accountId => (await (await import('../namespaces/sync.ts')).organizationSync(daemon, await bindings())).stop(accountId));
}
