import path from 'node:path';
import type {Daemon} from '../daemon.ts';
import {FileJsonStoreBackend} from '../data/json-file.ts';

type Registry = {version: number; accounts: unknown[]; connections: unknown[]; selections?: Record<string, string>};
export const REGISTRY_RECOVERY = 'Password Manager account registry requires recovery.';

const registryOf = (daemon: Daemon) => new FileJsonStoreBackend<Registry>(path.join(daemon.data.paths.controlHome, 'password-manager', 'accounts.json'),
  {version: 1, accounts: [], connections: []}, {write: work => daemon.boundary.sync(work), noteUntracked: () => daemon.boundary.noteUntracked()});

/** Every connection for the profile `app-account:<id>` removed, under the file's lock, and the file written back. A missing
 * registry is left missing (it reads the same as an empty one); a registry of another shape needs recovery. */
export function detachPwmProfile(daemon: Daemon, accountId: number) {
  const registry = registryOf(daemon);
  if (!registry.exists()) return;
  const profileId = `app-account:${accountId}`;
  registry.withLock(raw => {
    if (!raw || typeof raw !== 'object' || raw.version !== 1 || !Array.isArray(raw.accounts) || !Array.isArray(raw.connections)) throw new Error(REGISTRY_RECOVERY);
    const isConnection = (entry: unknown): entry is {profileId: string} => !!entry && typeof entry === 'object' && typeof (entry as {profileId?: unknown}).profileId === 'string'
      && (entry as {profileId: string}).profileId.length > 0 && typeof (entry as {pwmAccountId?: unknown}).pwmAccountId === 'string';
    return {result: undefined, next: {...raw, connections: raw.connections.filter(entry => !(isConnection(entry) && entry.profileId === profileId))}};
  });
}
