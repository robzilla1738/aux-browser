import path from 'node:path';
import {agentRecords} from './record.ts';
import type {Daemon} from '../daemon.ts';
import type {SessionStore} from '../namespaces/chat-stores.ts';

type Chat = {id: string; title?: string; parentId?: string | null; archivedAt?: unknown; ephemeral?: boolean; incognito?: boolean};
type Profile = {homeSessionId?: string | null};
type Agent = {
  read(accountId: number): Profile;
  view(profile: Profile, usable: boolean): Record<string, unknown>;
  update(accountId: number, input: object): Profile;
  setAvatar(accountId: number, dataUrl: string): Profile;
  clearAvatar(accountId: number): Profile;
  avatarPng(accountId: number): Buffer | null;
  avatarDataUrl(accountId: number): string | null;
  setAskChat(accountId: number, sessionId: string): Profile;
  writeTaskFile(file: string, content: string): void;
};
/** The engine's loaded chats (settings.ts binds them to the engine; NONE_LOADED for a caller with no engine, such as a test). */
type LoadedAgents = {getLoadedAgent(accountId: number, sessionId: string): unknown; isRunning(accountId: number, sessionId: string): boolean;
  reloadLoadedAgentSession(accountId: number, sessionId: string): Promise<unknown>};
const NONE_LOADED: LoadedAgents = {getLoadedAgent: () => undefined, isRunning: () => false, reloadLoadedAgentSession: async () => undefined};

/** The two files every local account shares (SOUL.md and AGENTS.md); any other context file is the account's alone. */
const SHARED_CONTEXT_FILES = ['AGENTS.md', 'SOUL.md'];

export function agentProfile(daemon: Daemon, store: SessionStore, loaded: LoadedAgents = NONE_LOADED) {
  const {paths, accounts} = daemon.data;
  const auxAgent: Agent = agentRecords({accountFolder: paths.accountRoot, sharedFolder: () => path.join(daemon.config.controlHome, 'agent-shared', 'agent'), boundary: daemon.boundary});
  const chatOf = (accountId: number, sessionId: string) => store.get(accountId, sessionId) as Chat | undefined;
  /** A chat that can be the agent's own: still there, not archived, kept, and not incognito. */
  const usable = (chat: Chat | undefined): chat is Chat => !!chat && !chat.archivedAt && !chat.ephemeral && !chat.incognito;
  const askChat = (accountId: number, sessionId: string) => usable(chatOf(accountId, sessionId));
  const view = (accountId: number) => {
    const profile = auxAgent.read(accountId);
    return auxAgent.view(profile, !!(profile.homeSessionId && askChat(accountId, profile.homeSessionId)));
  };
  /** After a change: the agent's own chat is titled Aux, and the idle chats the engine has loaded are reloaded. */
  async function apply(accountId: number): Promise<void> {
    const {homeSessionId} = auxAgent.read(accountId), home = homeSessionId ? chatOf(accountId, homeSessionId) : undefined;
    if (usable(home) && home.title !== 'Aux') store.update(accountId, home.id, {title: 'Aux'});
    for (const chat of (store.listFull as (accountId: number) => Chat[])(accountId)) {
      if (!usable(chat) || chat.parentId || !loaded.getLoadedAgent(accountId, chat.id)) continue;
      try {
        if (!loaded.isRunning(accountId, chat.id)) await loaded.reloadLoadedAgentSession(accountId, chat.id);
      } catch (error) {
        daemon.logger.warn('[aux-agent] could not apply the agent profile', {error: error instanceof Error ? error.message : String(error)});
      }
    }
  }
  /** A context file written to the account's task folder; the shared two go to every local account (and this one) too. */
  function writeContext(accountId: number, fileName: string, content: string): void {
    const others = SHARED_CONTEXT_FILES.includes(fileName) ? accounts.getAll().accounts.filter(account => account.mode === 'local' || account.id === accountId).map(account => account.id) : [];
    for (const id of new Set([accountId, ...others])) {
      auxAgent.writeTaskFile(path.join(paths.accountTaskRoot(id), fileName), content);
      void apply(id);
    }
  }
  return {auxAgent, auxAgentView: view, auxAgentApply: apply, auxAgentUsable: usable, auxAgentWriteContext: writeContext};
}
