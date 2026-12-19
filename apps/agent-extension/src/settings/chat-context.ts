import {auxAddress} from '../platform/pages.ts';
import {newChatAccessFields, NOT_CHOSEN, type AccessStorage} from '../chat/composer/access.ts';
import type {Env} from './env.ts';

export type ChatEnv = Pick<Env, 'daemon' | 'browserBinding'> & {localStorage: AccessStorage};

/** Read the launching tab at send time, before the new chat can start tools or open in another tab. */
export async function settingsChatContext(env: ChatEnv) {
  const binding = await env.daemon.binding();
  const browserBinding = await env.browserBinding?.(binding).catch(() => undefined);
  const {accountId} = binding;
  async function create(title: string, content: string) {
    const chat = await env.daemon.mutate('sessions.createAndPrompt', {
      accountId, title,
      ...(browserBinding ? {browserBinding} : {}),
      trigger: {type: 'user', source: 'settings'},
      ...newChatAccessFields(NOT_CHOSEN, undefined, env.localStorage),
      message: [{role: 'user', timestamp: Date.now(), content}],
    }) as {id: string};
    return auxAddress(`/u/${accountId}/tasks/${encodeURIComponent(chat.id)}`);
  }
  return {accountId, create};
}
