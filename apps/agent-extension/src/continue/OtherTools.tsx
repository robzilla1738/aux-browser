import {ArrowUpRight} from 'lucide-react';
import {useEffect, useMemo, useState} from 'react';
import type {Daemon} from '../platform/daemon.ts';
import type {Subscribe} from '../platform/event-bus.ts';
import {ago} from '../settings/pages/shared.ts';
import {plainMessage, type Toaster} from '../settings/toasts.ts';
import {t} from '../strings/t.ts';
import {CHANGED_EVENT, isHeldElsewhere, nativeSessions, openContinueInAux, sessionTitle, stateLabel, toolName, turnCount, type Folder, type NativeSession} from './native-sessions.ts';
import {ToolMark} from './ToolMark.tsx';

/** The rows shown before "Show all": the rest are a press away, in the sheet. */
const SHOWN = 5;

export function OtherTools({daemon, accountId, projectId, toaster, subscribe, openChat}: {daemon: Daemon; accountId: number; projectId: string; toaster: Toaster; subscribe?: Subscribe | undefined; openChat(chatId: string): void}) {
  const api = useMemo(() => nativeSessions(daemon, accountId), [daemon, accountId]);
  const [found, setFound] = useState<{folders: Folder[]; sessions: NativeSession[]}>();
  const [asked, setAsked] = useState(0);
  const [busy, setBusy] = useState<string>();
  useEffect(() => {
    let isCurrent = true;
    void (async () => {
      const scan = await api.scan();
      const folders = scan.folders.filter(folder => folder.projectId === projectId);
      const pages = await Promise.all(folders.map(folder => api.list({folder: folder.key, limit: SHOWN})));
      if (isCurrent) setFound({folders, sessions: pages.flatMap(page => page.sessions).sort((a, b) => b.lastActive - a.lastActive).slice(0, SHOWN)});
      // The first look at every store takes a moment: ask again while the daemon is still looking.
      if (isCurrent && scan.state === 'scanning') setTimeout(() => isCurrent && setAsked(count => count + 1), 1_000);
    })().catch(() => undefined);
    return () => void (isCurrent = false);
  }, [api, projectId, asked]);
  useEffect(() => {
    return subscribe?.([CHANGED_EVENT], () => setAsked(count => count + 1));
  }, [subscribe]);
  // Nothing from another tool here (or nothing could be read): the section isn't drawn, so a Project of Aux's own stays as it was.
  if (!found?.sessions.length) return null;
  const total = found.folders.reduce((sum, folder) => sum + folder.total, 0);
  const folder = found.folders[0]!.key;
  const go = async (session: NativeSession) => {
    if (session.state === 'inAux' && session.chatId) return openChat(session.chatId);
    setBusy(session.key);
    try {
      const {chats, failed} = await api.continue([session.key], isHeldElsewhere(session) ? 'follow' : 'same');
      if (chats[0]) return openChat(chats[0].chatId);
      toaster.show({kind: 'error', title: t('The session couldn’t continue in Aux'), ...(failed[0] ? {description: plainMessage(new Error(failed[0].reason), '')} : {})});
    } catch (failure) {
      toaster.show({kind: 'error', title: t('The session couldn’t continue in Aux'), description: plainMessage(failure, '')});
    } finally {
      setBusy(undefined);
    }
  };
  return (
    <section className="app-other-tools" aria-labelledby="app-other-tools">
      <div className="app-other-tools__heading">
        <h2 id="app-other-tools">{t('In other tools')}</h2>
        <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => openContinueInAux({folder})}>
          {total > SHOWN ? t('Show all {1}', total) : t('Choose…')}
        </button>
      </div>
      <ul className="app-list app-other-tools__list">
        {found.sessions.map(session => {
          const title = sessionTitle(session);
          const state = stateLabel(session);
          const details = [toolName(session.tool), session.branch, turnCount(session.turns), session.model].filter(Boolean).join(' · ');
          return (
            <li key={session.key} className="app-other-tools__row">
              <button type="button" className="app-plain-row app-other-tools__open" title={t('Open in Continue in Aux')} onClick={() => openContinueInAux({folder, session: session.key})}>
                <span>
                  <strong>
                    <ToolMark tool={session.tool} size={16} />
                    <span dir="auto">{title}</span>
                  </strong>
                  <time dateTime={new Date(session.lastActive).toISOString()}>{state ?? ago(new Date(session.lastActive).toISOString(), Date.now())}</time>
                </span>
                <small>{details}</small>
              </button>
              <button type="button" className="kit-button kit-button--secondary kit-button--xs app-other-tools__continue" aria-label={session.state === 'inAux' ? t('Open {1}', title) : t('Continue {1} in Aux', title)} disabled={busy === session.key} aria-busy={busy === session.key} onClick={() => void go(session)}>
                {session.state === 'inAux' ? <>{t('Open')}<ArrowUpRight size={14} strokeWidth={1.75} aria-hidden /></> : t('Continue')}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
