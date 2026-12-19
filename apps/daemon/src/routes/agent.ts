import {agentProfile} from '../agent/profile.ts';
import {DaemonError} from '../errors.ts';
import {chats} from '../namespaces/chat-stores.ts';
import type {RouteHandler} from './index.ts';

export const avatar: RouteHandler = async (c, daemon, services) => {
  const png = agentProfile(daemon, chats(daemon, await services.bindings())).auxAgent.avatarPng(c.get('accountId') as number);
  if (!png) throw new DaemonError('NOT_FOUND', 'The agent has no custom avatar.');
  // A new picture has a new revision in the chats feed; this answer is never kept.
  return c.body(new Uint8Array(png), 200, {'content-type': 'image/png', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff'});
};
