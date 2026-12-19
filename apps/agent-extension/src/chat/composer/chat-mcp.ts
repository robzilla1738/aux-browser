// A chat's MCP servers: which of the person's servers its agent gets. The chat follows its Project's
// choice until it makes its own (`runtimeConfig.mcpOff`, daemon `mcp.chatServers` / `mcp.setChatServers`); a new chat's
// choice is made with it (`mcp.newChatServers`, `sessions.create*`). CLI chats also receive user MCP servers and surface
// duplicate warnings when the same server is already configured in the CLI's native config.
import {useEffect, useState, useSyncExternalStore} from 'react';
import {DaemonError, type Daemon} from '../../platform/daemon.ts';
import {failureText} from '../session/reach.ts';
import {t} from '../../strings/t.ts';
import type {Chat} from '../session/store.ts';

export type McpCliDuplicateSource = {
  cliId: string;
  label: string;
  configPath: string;
  serverName: string;
  matchBy: 'name' | 'command' | 'url';
};

export type McpCliDuplicate = {
  name: string;
  cliId: string;
  label: string;
  configPath: string;
  cliServerName: string;
  matchBy: 'name' | 'command' | 'url';
};

export type McpServerChoice = {
  name: string;
  on: boolean;
  duplicateInCli?: boolean;
  cliSources?: readonly McpCliDuplicateSource[];
};

type Reply = {
  reaches: boolean;
  own: boolean;
  inProject: boolean;
  cliId?: string | null;
  servers: McpServerChoice[];
  duplicates?: McpCliDuplicate[];
};

/** What the + menu shows: the servers, whether the chat chose its own, CLI duplicate info, and the ways to change them. */
export type McpChoices = {
  servers: readonly McpServerChoice[];
  duplicates: readonly McpCliDuplicate[];
  cliId: string | null;
  isOwn: boolean;
  inProject: boolean;
  isSaving: boolean;
  error: string;
  onChange(name: string, on: boolean): void;
  /** Back to the Project's choice (every server, in no Project). */
  onFollow(): void;
};

/** The servers left out once `name` is turned on or off. */
export const offAfter = (servers: readonly McpServerChoice[], name: string, on: boolean): string[] =>
  servers.filter(server => server.name === name ? !on : !server.on).map(server => server.name);

/** The servers as `off` leaves them: each on unless it is in the list. */
const withOff = (servers: readonly McpServerChoice[], off: readonly string[]) =>
  servers.map(server => ({...server, on: !off.includes(server.name)}));

const isMissingProcedure = (error: unknown) =>
  error instanceof DaemonError && (error.code === 'NOT_FOUND' || /No procedure found/i.test(error.message));

/** `provider`: the model the composer shows, which for a chat not made yet decides whether the person's servers reach it. */
export function useChatMcp(chat: Chat, daemon: Daemon | undefined, provider?: string): McpChoices | undefined {
  const session = useSyncExternalStore(chat.session.subscribe, () => chat.session.get());
  const choices = useSyncExternalStore(chat.choices.subscribe, chat.choices.get);
  const sessionId = session?.id, own = JSON.stringify((session?.runtimeConfig as {mcpOff?: unknown} | undefined)?.mcpOff ?? null);
  // A chat not made yet: its Project's servers from the daemon, its own choice kept with its other choices until it is made.
  const isNew = !sessionId && chat.chatState() === 'new', projectId = isNew ? choices.projectId : undefined;
  const [reply, setReply] = useState<Reply>();
  const [isSaving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!daemon || !(sessionId || isNew)) return setReply(undefined);
    let isCurrent = true;
    void daemon.binding().then(({accountId}) => sessionId ? daemon.query('mcp.chatServers', {accountId, sessionId})
      : daemon.query('mcp.newChatServers', {accountId, ...projectId ? {projectId} : {}, ...provider ? {provider} : {}}))
      .then(next => void (isCurrent && setReply(next as Reply)), () => void (isCurrent && setReply(undefined)));
    return () => void (isCurrent = false);
  }, [daemon, sessionId, isNew, projectId, provider, session?.projectId, session?.model?.provider, own]);
  if (!daemon || !reply || !reply.servers.length) return undefined;
  // Support CLI chats even on older daemons that set `reaches: false` while still listing servers.
  const reaches = reply.reaches || Boolean(reply.cliId) || Boolean(reply.duplicates?.length);
  if (!reaches) return undefined;
  const duplicates = reply.duplicates ?? [];
  const cliId = reply.cliId ?? null;
  if (!sessionId) {
    if (!isNew) return undefined;
    const chosen = choices.mcpOff, servers = Array.isArray(chosen) ? withOff(reply.servers, chosen) : reply.servers;
    return {
      servers, duplicates, cliId, isOwn: Array.isArray(chosen), inProject: reply.inProject, isSaving: false, error: '',
      onChange: (name, on) => chat.chooseMcpOff(offAfter(servers, name, on)),
      onFollow: () => chat.chooseMcpOff(null),
    };
  }
  const save = async (mcpOff: string[] | null) => {
    setSaving(true);
    setError('');
    try {
      const {accountId} = await daemon.binding();
      try {
        const updated = (await daemon.mutate('mcp.setChatServers', {accountId, sessionId, off: mcpOff})) as Reply;
        if (updated && Array.isArray(updated.servers)) {
          setReply(updated);
          setSaving(false);
          return;
        }
      } catch (err) {
        if (!isMissingProcedure(err)) throw err;
        await daemon.mutate('sessions.update', {accountId, sessionId, runtimeConfig: {mcpOff}});
      }
      setReply((await daemon.query('mcp.chatServers', {accountId, sessionId})) as Reply);
    } catch (failure) {
      setError(failureText(failure) || t('Could not change this chat’s MCP servers.'));
    }
    setSaving(false);
  };
  return {
    servers: reply.servers, duplicates, cliId, isOwn: reply.own, inProject: reply.inProject, isSaving, error,
    onChange: (name, on) => void save(offAfter(reply.servers, name, on)),
    onFollow: () => void save(null),
  };
}
