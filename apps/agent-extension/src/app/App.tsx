// The app's pages by address: `#/u/<account>/tasks/` is the Chats page, `…/tasks/<id>` a chat, `…/tasks/new` a
// new chat, `#/u/<account>/compare/<group>` a message compared across models, `#/u/<account>/projects` the Projects
// page, and `#/u/<account>/projects/<id>` one Project.
import {useEffect, useMemo, useRef, useState, type ReactNode} from 'react';
import {ContinueHost} from '../continue/ContinueHost.tsx';
import {continueSessionFiles, SessionDrop} from '../continue/SessionDrop.tsx';
import {continueRequestOf, droppedOf, takeDropped, withoutContinue, withoutDrop} from '../continue/native-sessions.ts';
import {t} from '../strings/t.ts';
import {Failed, Group} from '../settings/kit/Kit.tsx';
import {AppSkeleton} from './AppSkeleton.tsx';
import {routeOf, type ContinueIn} from './chat-row.ts';
import type {AppEnv} from './env.ts';

let chatsModule: typeof import('./ChatsPage.tsx') | undefined;
const chatsPage = async () => (chatsModule ??= await import('./ChatsPage.tsx'));
let projectsModule: typeof import('./Pages.tsx') | undefined;
const projectsPages = async () => (projectsModule ??= await import('./Pages.tsx'));
let chatModule: typeof import('./ChatPage.tsx') | undefined;
/** The chat page's chunk; once loaded it draws in the same frame as its route. */
export const chatPage = async () => (chatModule ??= await import('./ChatPage.tsx'));
export const setChatPage = (page: typeof import('./ChatPage.tsx')) => { chatModule = page; };
const terminalPage = () => import('./TerminalPage.tsx');
const comparePage = () => import('./ComparePage.tsx');
const githubInbox = () => import('./GitHubInbox.tsx');
const cockpitPage = () => import('./WorktreeCockpit.tsx');
const audioBrainPage = () => import('../audio-brain/AudioBrainPage.tsx');
const swarmPage = () => import('../swarm/SwarmPage.tsx');

// Cache code only. Each keyed page still binds its own account, session and
// data, but revisiting an imported view needs no intermediate loading frame.
const routeModules = new WeakMap<() => Promise<unknown>, unknown>();

/** Route chunks load on demand. Showing their pending state directly avoids Suspense's fallback throttle. */
function DeferredRoute<Module>({load, loaded, pending, children}: {load(): Promise<Module>; loaded?: Module | undefined; pending: ReactNode; children(module: Module): ReactNode}) {
  const ready = loaded ?? routeModules.get(load) as Module | undefined;
  const [result, setResult] = useState<{module: Module} | {failure: unknown}>();
  useEffect(() => {
    if (ready) return;
    let current = true;
    void load().then(module => {
      routeModules.set(load, module);
      if (current) setResult({module});
    }, failure => {
      if (current) setResult({failure});
    });
    return () => { current = false; };
  }, [load, ready]);
  if (ready) return children(ready);
  if (!result) return pending;
  if ('failure' in result) throw result.failure;
  return children(result.module);
}

/** An aux://continue link (chat-row.ts `linkTarget`): the Library hands it to the importer once, as the composer's
 * /continue does, and the address forgets it. */
function ContinueRequest({env, ask}: {env: AppEnv; ask: ContinueIn}) {
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('aux:continue-in-aux', {detail: ask}));
    env.navigate(`/u/${env.accountId}/tasks/`, 'replace');
  }, []);
  return null;
}

export function App({env, hash}: {env: AppEnv; hash: string}) {
  const route = routeOf(hash) ?? {accountId: env.accountId, page: 'chats' as const};
  const pending = <AppSkeleton page={route.page} />;
  const page = (() => {
    switch (route.page) {
      case 'terminal':
        return <DeferredRoute pending={pending} key="terminal" load={terminalPage}>{({TerminalPage}) => (
          <TerminalPage key={route.sessionId} env={env} sessionId={route.sessionId} />
        )}</DeferredRoute>;
      case 'chats':
        return <DeferredRoute pending={pending} key="chats" load={chatsPage} loaded={chatsModule}>{({ChatsPage}) => (
          <>
            <ChatsPage env={env} {...(route.filter ? {initialFilter: route.filter} : {})} {...(route.selected ? {initialSelection: route.selected} : {})} />
            {route.continueIn ? <ContinueRequest env={env} ask={route.continueIn} /> : null}
          </>
        )}</DeferredRoute>;
      case 'chat':
        return <DeferredRoute pending={pending} key="chat" load={chatPage} loaded={chatModule}>{({ChatPage}) => <ChatPage key={route.chatId} env={env} chatId={route.chatId} target={route.target} action={route.action} />}</DeferredRoute>;
      case 'compare':
        return <DeferredRoute pending={pending} key="compare" load={comparePage}>{({ComparePage}) => <ComparePage key={route.groupId} env={env} groupId={route.groupId} />}</DeferredRoute>;
      case 'new': {
        const githubTask = route.githubTaskId && env.githubTask?.id === route.githubTaskId ? env.githubTask : undefined;
        if (route.githubTaskId && !githubTask) return (
          <div className="app-column"><Group>
            <Failed title={t('This GitHub draft has expired')} description={t('Open the pull request or issue in GitHub and choose Work in Aux again.')}
              action={t('New chat')} onRetry={() => env.navigate(`/u/${env.accountId}/tasks/new`, 'replace')} />
          </Group></div>
        );
        return <DeferredRoute pending={pending} key="chat" load={chatPage} loaded={chatModule}>{({NewChatPage}) => (
          <NewChatPage key={githubTask?.id ?? route.diagnosticId ?? route.deskId ?? route.projectId ?? ''} env={env} projectId={route.projectId ?? githubTask?.projectId ?? null}
            picksProject={route.picksProject} githubTask={githubTask} diagnosticId={route.diagnosticId} deskId={route.deskId} />
        )}</DeferredRoute>;
      }
      case 'projects':
        return <DeferredRoute pending={pending} key="projects" load={projectsPages} loaded={projectsModule}>{({ProjectsPage}) => (
          <ProjectsPage env={env} isCreating={route.isCreating} {...(route.cloneSource === undefined ? {} : {cloneSource: route.cloneSource})} />
        )}</DeferredRoute>;
      case 'github-inbox':
        return env.isIncognito ? (
          <DeferredRoute pending={pending} key="projects" load={projectsPages} loaded={projectsModule}>{({ProjectsPage}) => <ProjectsPage env={env} isCreating={false} />}</DeferredRoute>
        ) : <DeferredRoute pending={pending} key="github-inbox" load={githubInbox}>{({GitHubInbox}) => <GitHubInbox env={env} key={env.accountId} />}</DeferredRoute>;
      case 'cockpit':
        return <DeferredRoute pending={pending} key="cockpit" load={cockpitPage}>{({WorktreeCockpitPage}) => <WorktreeCockpitPage key={`${env.accountId}:${route.projectId ?? ''}`} env={env} projectId={route.projectId ?? null} />}</DeferredRoute>;
      case 'audio-brain':
        return <DeferredRoute pending={pending} key="audio-brain" load={audioBrainPage}>{({AudioBrainPage}) => (
          <AudioBrainPage env={env} {...(route.sessionId ? {sessionId: route.sessionId} : {})} />
        )}</DeferredRoute>;
      case 'swarm':
        return <DeferredRoute pending={pending} key="swarm" load={swarmPage}>{({SwarmPage}) => <SwarmPage key={route.swarmId ?? ''} env={env} {...(route.swarmId ? {swarmId: route.swarmId} : {})} />}</DeferredRoute>;
      case 'project':
        return <DeferredRoute pending={pending} key="projects" load={projectsPages} loaded={projectsModule}>{({ProjectPage}) => <ProjectPage key={route.projectId} env={env} projectId={route.projectId} />}</DeferredRoute>;
    }
  })();
  return <div className="app-shell">
    <main className="app" data-chat={route.page === 'chat' || route.page === 'new' || route.page === 'compare' || undefined} data-page={route.page}>
      {page}
    </main>
    <AppContinue env={env} hash={hash} projectId={route.page === 'project' || route.page === 'cockpit' ? route.projectId : undefined} />
  </div>;
}

/** Continue in Aux over any of the app's pages: asked for by a page, or by the address (`?continue=1`, the Library's + menu
 * and ⌘K open it so), which goes back to the page alone once it closes. A session file dropped where no composer takes it
 * continues too, and so do those dropped on a web page, which the browser keeps for this page under the token its address
 * carries (`?drop=`). */
function AppContinue({env, hash, projectId}: {env: AppEnv; hash: string; projectId: string | undefined}) {
  const asked = useMemo(() => continueRequestOf(hash), [hash]);
  const shown = useRef(hash);
  shown.current = hash;
  const host = useMemo(() => ({
    daemon: env.daemon, accountId: Number(env.accountId), toaster: env.toaster, subscribe: env.subscribe, projectId,
    openChat: env.openChat, showChats: () => env.navigate(`/u/${env.accountId}/tasks/`),
  }), [env, projectId]);
  const dropped = useMemo(() => droppedOf(hash), [hash]);
  useEffect(() => {
    if (!dropped) return;
    // The token is good once: the address lets go of it before anything else, so going back or reloading asks nothing.
    env.navigate(withoutDrop(shown.current), 'replace');
    void takeDropped(env.takeDroppedSessions, dropped).then(paths => paths.length
      ? continueSessionFiles(host, paths.map(path => ({name: path.split('/').at(-1) || path, read: async () => ({path})})))
      : undefined);
  }, [dropped]);
  return <>
    <ContinueHost host={host} initial={asked} onClosed={() => (continueRequestOf(shown.current) ? env.navigate(withoutContinue(shown.current), 'replace') : undefined)} />
    <SessionDrop host={host} />
  </>;
}
