// The daemon as the worker sees it: the pages' shared client (src/platform/daemon.ts) plus the route its
// bridge registers with.
import {profileIdsOf} from '../platform/binding.ts';
import type {Daemon} from '../platform/daemon.ts';
import type {Route} from './bridge.ts';

export type WorkerDaemon = Daemon & {
  accountId(): Promise<number>;
  route(): Promise<Route>;
};

export function createWorkerDaemon(daemon: Daemon, {isIncognito}: {isIncognito: boolean}): WorkerDaemon {
  const accountId = async () => (await daemon.binding()).accountId;
  return {
    ...daemon,
    accountId,
    async route() {
      const binding = await daemon.binding();
      // The pages' bridge names the same id (platform/bridge.ts).
      const [profileId] = profileIdsOf(binding);
      if (!profileId) throw new Error('Unable to identify the current browser profile.');
      return {accountId: binding.accountId, profileId, browserMode: isIncognito ? 'incognito' : 'default'};
    },
  };
}
