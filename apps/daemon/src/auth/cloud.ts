// One cloud-account runtime per daemon (cloud-account.ts on the service client), for the namespaces that sign in, read
// the user or talk to the service on an account's behalf: accounts and sync.
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {nativeSecureStore} from '../secure-store.ts';
import {nativeBinding, nativeHostFunction} from '../native.ts';
import {nativeRun} from '../native-host.ts';
import {clearSecretReferences} from '../secret-references.ts';
import {createCloudAccount, type CloudAccount} from './cloud-account.ts';
import {installationIdentities} from './device-registration.ts';
import {startInstallationSuccession} from './installation-succession.ts';
import {createServiceClient} from './service.ts';
import {createSyncKeys, nativeCustody, type PendingClaim, type SyncKeyCustody, type SyncKeys} from './sync-key.ts';
import {snapshotIds} from '../sync/projects.ts';

const PENDING_CLAIM = 'sync-key-claim';

const made = new WeakMap<Daemon, CloudAccount>();
export function cloudAccount(daemon: Daemon, bindings: Bindings): CloudAccount {
  const found = made.get(daemon);
  if (found) return found;
  const identities = installationIdentities({run: nativeRun(), version: daemon.config.version, logger: daemon.logger});
  const account = createCloudAccount({progress: daemon.progress, registry: daemon.data.accounts, service: createServiceClient(), settings: bindings.settings, logger: daemon.logger, identities,
    onSignedIn: accountId => void import('../namespaces/sync.ts').then(sync => sync.syncProgress(daemon, bindings)).then(progress => {
      progress.beginFirstRestore(accountId);
      progress.reconcile(accountId);
    }).catch(error => daemon.logger.warn('[Sync] The first restore did not begin', {accountId, error})),
    onSignedOut: () => clearSecretReferences(daemon)});
  made.set(daemon, account);
  // A p256_v1 installation's move to its post-quantum successor, in the background (installation-succession.ts).
  const succession = startInstallationSuccession({identities, account, registry: daemon.data.accounts, logger: daemon.logger});
  daemon.onStop('refresh', async () => {
    const pass = succession.stop();
    await account.stop();
    await pass;
  });
  return account;
}

/** This Mac's sync keys (sync-key.ts), on the cloud account's service calls. Inside Aux they are kept through the native
 * host; outside it there is no store, so a key can be read from the service but not kept, and nothing encrypted syncs. */
const keys = new WeakMap<Daemon, SyncKeys>();
export function syncKeys(daemon: Daemon, bindings: Bindings, custody: SyncKeyCustody | undefined = nativeSyncKeyCustody()): SyncKeys {
  let found = keys.get(daemon);
  if (!found) {
    const account = cloudAccount(daemon, bindings);
    // The id a first key is being claimed under, kept in the account's sync bookkeeping (drive.db) from before the claim until
    // the key is kept (sync-key.ts `provision`).
    const pendingClaims = {
      get(accountId: number) {
        const [userId, generation, keyId] = snapshotIds(daemon.data.driveState(accountId).snapshot(PENDING_CLAIM));
        return userId && keyId && /^\d+$/.test(generation ?? '') ? {userId, generation: Number(generation), keyId} : undefined;
      },
      set(accountId: number, claim: PendingClaim | undefined) {
        daemon.boundary.sync(() => daemon.data.driveState(accountId).saveSnapshot(PENDING_CLAIM, claim ? [claim.userId, String(claim.generation), claim.keyId] : []));
      },
    };
    const runtime = createSyncKeys({registry: daemon.data.accounts, request: account.authenticated, custody, identity: account.identity, pendingClaims, logger: daemon.logger});
    const unsubscribe = daemon.data.accounts.onChange(ids => runtime.reconcile(ids));
    daemon.boundary.registerProducerStop(() => { unsubscribe(); runtime.stop(); });
    keys.set(daemon, found = runtime);
  }
  return found;
}
/** The native host's custody for sync keys, or none outside Aux. */
export function nativeSyncKeyCustody(): SyncKeyCustody | undefined {
  const binding = nativeBinding(), run = nativeRun(binding);
  if (!binding || !run) return undefined;
  const atomic = typeof Object.getOwnPropertyDescriptor(binding, 'withAccountRegistryLock')?.value === 'function';
  return nativeCustody(run, nativeSecureStore((command, json) => nativeHostFunction<(command: string, json: string) => string>(binding, 'run')(command, json)), {atomic});
}
