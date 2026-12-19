import path from 'node:path';
import type {Daemon} from './daemon.ts';
import type {ProfileAccountBinding} from './data/accounts.ts';
import {externalOwners, selectedAccountIdentity} from './auth/external-owner.ts';
import {DaemonError, type ErrorCode} from './errors.ts';
import {nativeBinding, nativeHostFunction} from './native.ts';
import type {OpenApp} from './open-apps.ts';

export type FileAction = 'open' | 'reveal' | 'copy' | 'open-with' | 'list-apps';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const nonNegativeInt = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** Whether a binding satisfies Swift's `AuxAccountsCskCoordinator.registeredSelectedAccount` contract. */
function isRegisteredNativeBinding(key: string, binding: ProfileAccountBinding): boolean {
  return binding.profileId === key
    && UUID.test(binding.profileId)
    && typeof binding.profilePath === 'string'
    && binding.profilePath.startsWith('/')
    && Buffer.byteLength(binding.profilePath, 'utf8') < 4096
    && !binding.profilePath.includes('\0')
    && nonNegativeInt(binding.updatedAt)
    && (binding.profileIndex === undefined || nonNegativeInt(binding.profileIndex));
}

/** Picks the best registered profile binding for `accountId` for native `file-action` custody,
 * preferring `Default`, then `profileIndex === 0`, then newest `updatedAt`. */
export function selectNativeProfileBinding(
  bindings: Readonly<Record<string, ProfileAccountBinding>>,
  accountId: number,
): ProfileAccountBinding | undefined {
  const entries = Object.entries(bindings).filter(([key, binding]) => binding.accountId === accountId && isRegisteredNativeBinding(key, binding));
  if (!entries.length) return undefined;
  const rank = ([, binding]: [string, ProfileAccountBinding]) => ({
    isDefault: path.basename(binding.profilePath!) === 'Default' ? 1 : 0,
    isFirstIndex: binding.profileIndex === 0 ? 1 : 0,
    updatedAt: binding.updatedAt,
    id: binding.profileId,
  });
  entries.sort((left, right) => {
    const a = rank(left), b = rank(right);
    return b.isDefault - a.isDefault
      || b.isFirstIndex - a.isFirstIndex
      || b.updatedAt - a.updatedAt
      || a.id.localeCompare(b.id);
  });
  return entries[0]![1];
}

/** A localhost file menu crosses the private-root boundary only through the native account's exact file selection.
 * `approved` lets `open` start a file that runs code with its default app (a Full access chat's); `open-with` opens any file
 * in the app the person chose. */
export function nativeFileActions(daemon: Daemon) {
  const binding = nativeBinding();
  if (!binding) return undefined;
  const run = nativeHostFunction<(command: string, input: string) => string>(binding, 'run');
  return (accountId: number, path: string, action: FileAction, sessionId?: string, appPath?: string, approved?: boolean): OpenApp[] => {
    const {accounts} = daemon.data;
    const profile = selectNativeProfileBinding(accounts.getAll().profileAccountBindings, accountId);
    if (!profile) throw new Error('The selected account/profile is unavailable.');
    const identity = selectedAccountIdentity(accounts, externalOwners(accounts), accountId, profile.profileId);
    const reply = JSON.parse(run('file-action', JSON.stringify({accountId, identity, path, action, ...sessionId && {sessionId}, ...appPath && {appPath}, ...approved && {approved: true}}))) as {success?: boolean; apps?: OpenApp[]; error?: string; code?: string};
    if (reply.error) throw new DaemonError((['BAD_REQUEST', 'FORBIDDEN', 'CONFLICT', 'NOT_FOUND'].includes(reply.code ?? '') ? reply.code : 'INTERNAL_SERVER_ERROR') as ErrorCode, reply.error);
    if (reply.success !== true) throw new Error('The native file action did not complete.');
    if (action === 'list-apps' && !Array.isArray(reply.apps)) throw new Error('The native application list is invalid.');
    return action === 'list-apps' ? reply.apps! : [];
  };
}
