export const SYNC_PAUSED = 'Sync is paused. Enable sync before retrying.', SYNC_PAUSED_REMOTE = 'Sync is paused for this account.';
export const ORGANIZATION_WAITING = 'Some Spaces or settings are waiting for native restore. Retry after the browser applies them.';
export const REGISTER_DEVICE = 'Register this device before syncing routines';

export type TriggerDeps = {
  isSyncEnabled(accountId: number): boolean;
  /** The account's `experimental` switches. */
  flags(accountId: number): {syncMemory?: boolean; syncSettings?: boolean};
  get<T>(accountId: number, path: string): Promise<T>;
  /** The Drive head, null when there is none yet. */
  head(accountId: number): Promise<unknown>;
  /** Which of the account's devices is this Mac (its registration), if any. */
  registered(devices: {ikSigKeyFingerprint?: string}[], accountId: number): unknown;
  agentPass(accountId: number): Promise<void>;
  discoverChats(accountId: number): Promise<void>;
  organization: {trigger(accountId: number): Promise<void>; status(accountId: number): {status: string; error: string | null; pending: Record<string, unknown>}};
};

export function createTrigger(deps: TriggerDeps) {
  return async (accountId: number) => {
    if (!deps.isSyncEnabled(accountId)) throw Error(SYNC_PAUSED);
    const remote = await deps.get<{sync?: boolean} | null>(accountId, '/users/settings');
    if (remote?.sync !== true) throw Error(SYNC_PAUSED_REMOTE);
    const flags = deps.flags(accountId), memory = flags.syncMemory !== false, settings = flags.syncSettings !== false;
    if (memory) await deps.get(accountId, '/projects?format=sealed');
    let devices: {ikSigKeyFingerprint?: string}[] | undefined;
    if (settings) {
      await deps.get(accountId, '/users/settings');
      devices = (await deps.get<{devices?: {ikSigKeyFingerprint?: string}[]} | null>(accountId, '/auth/devices'))?.devices ?? [];
    }
    await deps.head(accountId);
    await deps.head(accountId);
    if (devices && !deps.registered(devices, accountId)) throw Error(REGISTER_DEVICE);
    await deps.agentPass(accountId);
    await deps.discoverChats(accountId);
    await deps.organization.trigger(accountId);
    const after = deps.organization.status(accountId);
    if (after.status === 'error' || after.error) throw Error(after.error ?? 'Organization sync couldn’t finish.');
    if (Object.keys(after.pending).length) throw Error(ORGANIZATION_WAITING);
  };
}
