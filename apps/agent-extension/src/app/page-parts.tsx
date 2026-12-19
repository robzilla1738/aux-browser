// Shared header/composer helpers for ChatsPage and ProjectPage, kept small so ChatsPage does not pull
// ProjectsPage or ProjectPage code.
import {Inbox, LayoutGrid, Network} from 'lucide-react';
import {useEffect, useMemo, useState, useSyncExternalStore} from 'react';
import {Composer} from '../chat/composer/view/Composer.tsx';
import {pageMentions} from '../chat/composer/mentions.ts';
import type {Chat} from '../chat/session/store.ts';
import {auxAddress} from '../platform/pages.ts';
import type {Project} from '../settings/pages/projects.ts';
import {t} from '../strings/t.ts';
import {createSwarmClient} from '../swarm/api.ts';
import {ComposerSkeleton} from './ChatSkeleton.tsx';
import {toCompare} from './compare-route.ts';
import type {AppEnv} from './env.ts';

const noSubscription = () => () => {};

/** A composer for a chat not yet created; sending creates it and opens it. */
export function NewChat({env, projectId, projects}: {env: AppEnv; projectId: string | null; projects?: readonly Project[]}) {
  const [chat, setChat] = useState<Chat>();
  useEffect(() => {
    const made = env.newChat(projectId, env.openChat, toCompare(env));
    setChat(made);
    return () => made.close();
  }, [env, projectId]);
  const incognito = useSyncExternalStore(chat?.choices.subscribe ?? noSubscription, () => chat?.choices.get().incognito === true);
  const mentions = useMemo(() => pageMentions(env.bridge, env.daemon, () => chat?.session.get()?.id), [env, chat]);
  if (!chat) return <ComposerSkeleton />;
  return <Composer chat={chat} placeholder={t('Message {1}, @ for context', 'Aux')} mentions={mentions}
    attach={{incognito: {isOn: incognito, canChange: true, onChange: chat.setIncognito}, ...(env.pickFolder ? {pickFolder: env.pickFolder} : {})}}
    onCommand={() => {
      const project = chat.choices.get().projectId;
      env.navigate(`/u/${env.accountId}/tasks/new${project ? `?${new URLSearchParams({projectId: project})}` : ''}`);
    }}
    onModelSettings={() => env.open(auxAddress(`/u/${env.accountId}/settings/model`))} {...(projects ? {projects} : {})} />;
}

export function GitHubInboxLink({env}: {env: AppEnv}) {
  return env.isIncognito ? null : (
    <a className="kit-button kit-button--ghost kit-button--sm" href={env.href(`/u/${env.accountId}/projects?view=github-inbox`)}>
      <Inbox size={16} strokeWidth={1.75} aria-hidden />{t('GitHub inbox')}
    </a>
  );
}

/** The worktree cockpit across every Project: the account's agents side by side. */
export function CockpitLink({env}: {env: AppEnv}) {
  return (
    <a className="kit-button kit-button--ghost kit-button--sm" href={env.href(`/u/${env.accountId}/projects?view=cockpit`)}>
      <LayoutGrid size={16} strokeWidth={1.75} aria-hidden />{t('Cockpit')}
    </a>
  );
}

export function SwarmsLink({env}: {env: AppEnv}) {
  const [hasSwarms, setHasSwarms] = useState(false);
  useEffect(() => {
    let isCurrent = true;
    const client = createSwarmClient(env.daemon, env.subscribe);
    const read = () => void client.hasAny().then(has => isCurrent && setHasSwarms(has), () => {});
    read();
    const stop = client.watch(read, read);
    return () => (isCurrent = false, stop());
  }, [env.daemon, env.subscribe, env.accountId]);
  return hasSwarms ? (
    <a className="kit-button kit-button--ghost kit-button--sm" href={env.href(`/u/${env.accountId}/swarm`)}>
      <Network size={16} strokeWidth={1.75} aria-hidden />{t('Swarms')}
    </a>
  ) : null;
}
