import {profileIdsOf} from './binding.ts';
import type {Daemon} from './daemon.ts';
import {t} from '../strings/t.ts';

export type Bridge = (method: string, params: object) => Promise<unknown>;

export function createBridge(daemon: Pick<Daemon, 'binding' | 'post'>, browserMode: 'default' | 'incognito'): Bridge {
  return async (method, params) => {
    const binding = await daemon.binding();
    // The id the worker's connection is registered under (worker/daemon.ts). Without it the daemon has only the
    // account, which on a home with several Spaces names several connections, and the command is refused.
    const [profileId] = profileIdsOf(binding);
    const response = await daemon.post('/extension-bridge/command', {command: {method, params}, route: {accountId: binding.accountId, ...(profileId ? {profileId} : {}), browserMode}});
    const reply = (await response.json().catch(() => undefined)) as {error?: string} | undefined;
    if (!response.ok || reply?.error) throw new Error(reply?.error || t('The browser did not answer ({1}).', response.status));
    return reply;
  };
}
