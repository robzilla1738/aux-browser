// Profile-bound retirement is journaled in the registry before the account disappears. An
// interrupted pass can reopen the retired connection catalog to recover the exact credential keys.
import {lstatSync, readdirSync, rmSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {channelSecretKey} from '../channels/secrets.ts';
import type {Daemon} from '../daemon.ts';
import {sessionItem, type Account} from '../data/accounts.ts';
import {FileJsonStoreBackend} from '../data/json-file.ts';
import {daemonSecureStore} from '../secure-store.ts';
import {remoteDevicesKey} from '../remote/custody.ts';
import {allowedSecureKey} from '../secure-families.ts';
import {clearSecretReferences} from '../secret-references.ts';

export const MCP_CLEANUP_FILE = 'mcp-credential-cleanup.json';
const legacyFile = (daemon: Daemon) => path.join(path.dirname(daemon.config.controlHome), MCP_CLEANUP_FILE);

/** Connection identities from the retired workspace, with no token or live account state opened. */
function retiredConnections(daemon: Daemon, accountId: number): {id: string; platform: string}[] {
  const file = daemon.data.paths.stateDb(accountId), found = lstatSync(file, {throwIfNoEntry: false});
  if (!found) return [];
  if (!found.isFile()) throw new Error('The retired account’s connection catalog is unavailable.');
  const database = new DatabaseSync(file, {readOnly: true});
  try {
    if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'channel_connections'").get()) return [];
    return database.prepare('SELECT id, platform FROM channel_connections').all() as {id: string; platform: string}[];
  } finally {
    database.close();
  }
}

async function clearSecrets(daemon: Daemon, accountId: number, connections: {id: string; platform: string}[]) {
  const {clearAccountMcpCredentials} = await import('../namespaces/mcp.ts'), secure = daemonSecureStore(daemon);
  const keys = [sessionItem(accountId), `aux.credentials_${accountId}`, `aux.models_${accountId}`, remoteDevicesKey(accountId),
    ...connections.flatMap(({id, platform}) => [channelSecretKey(accountId, id, platform, 'bot'),
      ...platform === 'slack' ? [channelSecretKey(accountId, id, platform, 'app')] : []]).filter(allowedSecureKey)];
  const errors: unknown[] = [];
  try { await clearSecretReferences(daemon); } catch (error) { errors.push(error); }
  for (const key of keys) {
    try { secure.clear(key); } catch (error) { errors.push(error); }
  }
  try { await clearAccountMcpCredentials(daemon, accountId); } catch (error) { errors.push(error); }
  // CSK stays under its typed coordinator. Installation-wide items never enter this list.
  if (errors.length) throw new AggregateError(errors, 'Some retired account credentials could not be cleared.');
}

const running = new WeakMap<Daemon, Map<number, Promise<void>>>();
function clearRetiredAccount(daemon: Daemon, id: number, stopContextAwareness?: (accountId: number) => unknown): Promise<void> {
  let active = running.get(daemon);
  if (!active) running.set(daemon, active = new Map());
  const current = active.get(id);
  if (current) return current;
  const {accounts, paths} = daemon.data;
  if (accounts.getAccount(id) || accounts.installationAccountId() === id || !accounts.pendingAccountRemovals().includes(id)) return Promise.resolve();
  const work = (async () => {
    await stopContextAwareness?.(id);
    const {closeAccountMemory} = await import('../memory/index.ts');
    await closeAccountMemory(daemon, id);
    const connections = retiredConnections(daemon, id);
    if (daemon.channelRuntime) await Promise.all(connections.map(({id: connection}) => daemon.channelRuntime!.stopConnection(id, connection, {retired: true})));
    await clearSecrets(daemon, id, connections);
    daemon.data.close(id);
    daemon.boundary.sync(() => {
      const control = paths.accountRoot(id);
      let entries: string[];
      try { entries = readdirSync(control); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        entries = [];
      }
      // Local saved passwords retain their existing separation from Aux account data.
      for (const name of entries) if (name !== 'passwords') rmSync(path.join(control, name), {recursive: true, force: true});
      rmSync(paths.accountTaskRoot(id), {recursive: true, force: true});
    });
    accounts.finishAccountRemoval(id);
  })().catch(error => daemon.logger.warn('[accounts] Retired account cleanup is pending', {accountId: id, error}))
    .finally(() => active.delete(id));
  active.set(id, work);
  return work;
}

export const removeAccountLocalArtifacts = (daemon: Daemon, {id}: Account, stopContextAwareness?: (accountId: number) => unknown) =>
  clearRetiredAccount(daemon, id, stopContextAwareness);

/** The old journal only held ids. An occupied id could have been reused by an earlier release, so keep its current owner. */
export async function retryPendingAccountRemovals(daemon: Daemon) {
  const {accounts} = daemon.data;
  const legacy = new FileJsonStoreBackend<{accountIds: number[]}>(legacyFile(daemon), {accountIds: []},
    {write: work => daemon.boundary.sync(work), noteUntracked: () => daemon.boundary.noteUntracked()});
  if (legacy.exists()) {
    try {
      const {accountIds} = legacy.read();
      if (!Array.isArray(accountIds)) throw Error('Invalid legacy account cleanup list');
      const retired = accounts.reserveRetiredAccountIds(accountIds);
      const failed: number[] = [];
      for (const accountId of retired) {
        try { await (await import('../namespaces/mcp.ts')).clearAccountMcpCredentials(daemon, accountId); } catch (error) {
          failed.push(accountId);
          daemon.logger.warn('[accounts] Legacy MCP credential cleanup is pending', {accountId, error});
        }
      }
      // What is left waits for the next start; an empty list goes, so a start with nothing to clean never loads this.
      legacy.withLock(raw => {
        if (!Array.isArray(raw.accountIds)) return {result: undefined};
        const left = [...raw.accountIds.filter(id => !accountIds.includes(id)), ...failed];
        if (left.length) return {result: undefined, next: {accountIds: left}};
        daemon.boundary.sync(() => rmSync(legacy.file, {force: true}));
        return {result: undefined};
      });
    } catch (error) {
      daemon.logger.warn('[accounts] The legacy account cleanup list could not be migrated', {error});
    }
  }
  await Promise.all(accounts.pendingAccountRemovals().map(accountId => clearRetiredAccount(daemon, accountId)));
}
