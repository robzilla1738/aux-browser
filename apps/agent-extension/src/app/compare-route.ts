import {rememberFailures} from '../chat/compare/compare.ts';
import type {ComparedFailure} from '../chat/session/store.ts';
import type {AppEnv} from './env.ts';

/** What a new chat on an app page does once its message went to several models: it goes to their page, in place of a
 * new chat's own page (`replace`), as a created chat's does. */
export const toCompare = (env: AppEnv, how?: 'replace') => (groupId: string, failed: readonly ComparedFailure[]) => {
  rememberFailures(groupId, failed);
  env.navigate(`/u/${env.accountId}/compare/${encodeURIComponent(groupId)}`, how);
};

/** A chat's way back to the group it was sent in: how many of it are listed, and their page. */
export const compareLink = (env: AppEnv) => ({
  count: async (groupId: string) => (((await env.daemon.query('sessions.compareGroup', {accountId: Number(env.accountId), groupId})) ?? []) as unknown[]).length,
  open: (groupId: string) => env.navigate(`/u/${env.accountId}/compare/${encodeURIComponent(groupId)}`),
});
