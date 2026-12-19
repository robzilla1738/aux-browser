import {Folder, FolderOpen, FolderPlus} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';
import './chat-folder.css';
import type {DevServer} from '../chat/code/code.ts';
import type {Bridge} from '../platform/bridge.ts';
import type {Daemon} from '../platform/daemon.ts';
import type {Subscribe} from '../platform/event-bus.ts';
import {messageOf} from '../settings/toasts.ts';
import {RowMenu} from '../settings/kit/Kit.tsx';
import {t} from '../strings/t.ts';

/** `sessions.chatFolder`: where the folder is (`shown` from `~`), whether it is still there, and whether another chat or a
 * Project holds it too (then a delete never takes it). */
export type ChatFolder = {path: string; shown: string; exists: boolean; shared: boolean};

/** What the folder and the chips need of the page they are on: the full page's or the panel's. */
export type WorkspaceEnv = {
  daemon: Daemon;
  account(): Promise<number>;
  bridge: Bridge | undefined;
  subscribe?: Subscribe | undefined;
  /** Says a failure. */
  fail(message: string): void;
  /** Opens a server's page: beside the chat on its full page, in a tab from the panel. */
  openPage(url: string): void;
};

export const readChatFolder = (daemon: Pick<Daemon, 'query'>, accountId: number, sessionId: string): Promise<ChatFolder | null> =>
  daemon.query('sessions.chatFolder', {accountId, sessionId}).then(found => (found as ChatFolder | null) ?? null);

/** The chat's own folder while it has one, read again when its working folder or Project changes (the folder is made
 * before the chat's first coding turn). */
export function useChatFolder(env: WorkspaceEnv, sessionId: string | undefined): ChatFolder | null {
  const [folder, setFolder] = useState<ChatFolder | null>(null);
  useEffect(() => {
    setFolder(null);
    if (!sessionId) return;
    let isCurrent = true, seen: string | undefined;
    const read = () => void env.account().then(accountId => readChatFolder(env.daemon, accountId, sessionId)).then(found => isCurrent && setFolder(found), () => {});
    read();
    const stop = env.subscribe?.(['session:updated'], ({data}) => {
      const session = data.session as {cwd?: string; projectId?: string | null} | undefined;
      if (data.sessionId !== sessionId || !session) return;
      const now = `${session.cwd ?? ''}\u0000${session.projectId ?? ''}`;
      if (now !== seen) read();
      seen = now;
    }, read);
    return () => {
      isCurrent = false;
      stop?.();
    };
  }, [env, sessionId]);
  return folder?.exists ? folder : null;
}

/** The panel's dev servers: the chat's code status asked for them alone (`serversOnly`), polled every 4 s only while
 * servers are running or the chat is busy, and refreshed on visibility and `code:changed` bus events. */
export function useDevServers(env: WorkspaceEnv, sessionId: string | undefined, isBusy = false): {servers: readonly DevServer[]; reread(): void} {
  const [servers, setServers] = useState<readonly DevServer[]>([]);
  const reread = useRef(() => {});
  const shouldPoll = servers.length > 0 || isBusy;
  useEffect(() => {
    setServers([]);
    if (!sessionId) return;
    // Only the newest read is shown: a slow poll that answers after Stop's read would show the stopped server again.
    let isCurrent = true, asked = 0;
    const read = () => {
      const ask = ++asked;
      void env.account().then(accountId => env.daemon.query('code.status', {accountId, sessionId, serversOnly: true}))
        .then(status => isCurrent && ask === asked && setServers((status as {devServers?: DevServer[]} | null)?.devServers ?? []), () => {});
    };
    const whenShown = () => void (document.hidden || read());
    reread.current = read;
    read();
    document.addEventListener('visibilitychange', whenShown);
    const stop = env.subscribe?.(['code:changed'], ({data}) => (data.sessionId === sessionId ? read() : undefined));
    return () => {
      isCurrent = false;
      document.removeEventListener('visibilitychange', whenShown);
      stop?.();
    };
  }, [env, sessionId]);
  useEffect(() => {
    if (!sessionId || !shouldPoll) return;
    const timer = setInterval(() => void (document.hidden || reread.current()), 4000);
    return () => clearInterval(timer);
  }, [sessionId, shouldPoll]);
  return {servers, reread: () => reread.current()};
}

/** The folder's menu: as the crumb before the title on the full page, an icon button in the panel. Make it a Project
 * creates a Project on the folder, named after the chat (else the folder), and moves the chat in. A chat that is working is
 * asked to finish first, and a move the daemon refuses takes the Project just made away again, so none is left on the
 * folder. */
export function FolderMenu({env, sessionId, title, folder, isBusy, look, onMoved}: {env: WorkspaceEnv; sessionId: string; title: string; folder: ChatFolder; isBusy: boolean; look: 'crumb' | 'icon'; onMoved(): void}) {
  const [making, setMaking] = useState(false);
  const name = folder.path.split('/').at(-1) || folder.path;
  const openInFinder = () => void env.account().then(accountId => env.daemon.mutate('code.openIn', {accountId, sessionId, target: 'finder'}))
    .catch(error => env.fail(messageOf(error) || t('Could not open the folder.')));
  const makeProject = async () => {
    if (isBusy) return env.fail(t('Stop or finish this chat’s work, then make its folder a Project.'));
    setMaking(true);
    let accountId!: number, project: {id: string} | undefined;
    try {
      const {DEFAULTS, idOf, NAME_LIMIT, nameError} = await import('../settings/pages/project-form.ts');
      const projectName = (nameError(title) ? name : title.trim()).slice(0, NAME_LIMIT);
      accountId = await env.account();
      project = await env.daemon.mutate('projects.create', {accountId, id: idOf(projectName), name: projectName, icon: DEFAULTS.icon, color: DEFAULTS.color,
        workspacePath: folder.path, sourceFolders: [folder.path]}) as {id: string};
      await env.daemon.mutate('sessions.moveToProject', {accountId, sessionId, projectId: project.id});
      onMoved();
    } catch (error) {
      // A move whose answer was lost may have happened: the chat is read again, and a Project it is in is kept.
      const moved = project && await env.daemon.query('sessions.get', {accountId, sessionId}).then(chat => (chat as {projectId?: string | null} | null)?.projectId === project!.id, () => false);
      if (moved) return onMoved();
      if (project) await env.daemon.mutate('projects.archive', {accountId, projectId: project.id}).then(() => env.daemon.mutate('projects.delete', {accountId, projectId: project!.id})).catch(() => {});
      env.fail(messageOf(error) || t('Could not make the folder a Project.'));
    } finally {
      setMaking(false);
    }
  };
  return (
    <RowMenu
      label={t('Chat folder {1}', folder.shown)}
      align={look === 'crumb' ? 'start' : 'end'}
      width={280}
      trigger={look === 'crumb'
        ? {className: 'app-crumb app-crumb--folder', icon: <><Folder size={14} strokeWidth={1.75} aria-hidden /><span>{name}</span></>}
        : {className: 'kit-button kit-button--ghost kit-button--icon-sm kit-button--pill app-folder-button', icon: <Folder size={16} strokeWidth={1.75} aria-hidden />}}
      heading={<span className="app-folder-menu__path" title={folder.path}>{folder.shown}</span>}
      actions={[
        {label: t('Open in Finder'), icon: <FolderOpen size={16} strokeWidth={1.75} aria-hidden />, shortcutKey: 'o', onPress: openInFinder},
        {label: t('Make it a Project'), icon: <FolderPlus size={16} strokeWidth={1.75} aria-hidden />, shortcutKey: 'p', isDisabled: making, onPress: () => void makeProject()},
      ]}
    />
  );
}

/** The dev servers the chat's agent started, on a quiet line over the composer: a green dot, the address (it opens the
 * page beside the chat once the server listens, else the command while it starts), and Stop at the line's end. */
export function RunningServers({env, sessionId, servers, onStopped}: {env: WorkspaceEnv; sessionId: string; servers: readonly DevServer[]; onStopped(): void}) {
  const [stopping, setStopping] = useState<string>();
  if (!servers.length) return null;
  const stop = (server: DevServer) => {
    setStopping(server.id);
    void env.account().then(accountId => env.daemon.mutate('code.clearScript', {accountId, sessionId, id: server.id}))
      .catch(error => env.fail(messageOf(error) || t('Could not stop the server.')))
      .finally(() => (setStopping(undefined), onStopped()));
  };
  return (
    <ul className="app-servers" aria-label={t('Running servers')}>
      {servers.map(server => {
        const port = server.ports[0], address = port ? `localhost:${port}` : server.command;
        return (
          <li key={server.id} className="app-server" data-stopping={stopping === server.id ? '' : undefined}>
            <span className="app-server__dot" aria-hidden />
            {port ? (
              <button type="button" className="app-server__open" title={t('Open {1} beside the chat', `http://localhost:${port}`)} onClick={() => env.openPage(`http://localhost:${port}`)}>
                {t('Running: {1}', address)}
              </button>
            ) : (
              <span className="app-server__open" title={server.command}>
                {t('Running: {1}', address)}
              </span>
            )}
            <button type="button" className="app-server__stop" aria-label={t('Stop {1}', address)} disabled={stopping === server.id} onClick={() => stop(server)}>
              {t('Stop')}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
