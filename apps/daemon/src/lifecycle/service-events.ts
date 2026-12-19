import {annotateDevices, tokenSessionId} from '../auth/account-actions.ts';
import type {Daemon} from '../daemon.ts';

/** The account's settings store: `set` takes the change as a function of the current value (Aux's stores/settings.mjs). */
type Settings = {get(key: string): unknown; setAsync(key: string, update: (value: unknown) => unknown): Promise<unknown>};
export interface ServiceEventDeps {
  /** The account's call to the Aux service with its access token (auth/cloud.ts). */
  authenticated<T>(accountId: number, method: string, path: string): Promise<T>;
  settings(accountId: number): Settings;
  sync: {enabled(accountId: number): boolean; pass(accountId: number, options: {push: boolean}): Promise<unknown>};
  registration?(accountId: number): {ikSigKeyFingerprint?: string} | null;
  /** The routines' sync with the service (src/sync/routines.ts). */
  routines: {refreshRoutineTimezone(accountId: number): void; syncRoutines(accountId: number, isCurrent: () => boolean, pushLocal: boolean): Promise<void>};
}

export function serviceEventRefreshes(daemon: Daemon, deps: ServiceEventDeps) {
  return {
    /** `devices.changed` / `devices.removed`: the account's devices, each without its fingerprint and with `isCurrent` (this
     * Mac's registration's fingerprint), told to whoever shows them (8.4a). */
    async devices(accountId: number) {
      const reply = await deps.authenticated<{devices?: {id?: string; ikSigKeyFingerprint?: string}[]} | null>(accountId, 'GET', '/auth/devices');
      const devices = annotateDevices(reply?.devices ?? [], {
        sessionId: tokenSessionId(daemon.data?.accounts?.getSession?.(accountId)?.accessToken),
        fingerprint: deps.registration?.(accountId)?.ikSigKeyFingerprint,
      });
      await daemon.bus.emit('devices:updated' as never, {accountId, devices} as never);
    },
    /** `user-settings.updated` (the `sync` key): the service's user settings. With settings sync on, a different time zone is
     * taken and the routines' times follow it; the service's sync switch off turns this Mac's sync off and nothing more;
     * otherwise agent files are pulled, with routines. */
    async userSettings(accountId: number) {
      const remote = await deps.authenticated<{sync?: boolean; timezone?: unknown} | null>(accountId, 'GET', '/users/settings');
      const settings = deps.settings(accountId), experimental = (settings.get('experimental') ?? {}) as Record<string, unknown>;
      if (experimental.syncSettings !== false && typeof remote?.timezone === 'string' && remote.timezone.trim() && remote.timezone !== settings.get('timezone')) {
        const zone = remote.timezone;
        await settings.setAsync('timezone', () => zone);
        deps.routines.refreshRoutineTimezone(accountId);
      }
      if (remote?.sync === false) {
        if (experimental.sync === true) await settings.setAsync('experimental', value => ({...value as object, sync: false}));
        return;
      }
      if (deps.sync.enabled(accountId)) await Promise.all([deps.sync.pass(accountId, {push: false}), deps.routines.syncRoutines(accountId, () => true, false)]);
    },
  };
}
