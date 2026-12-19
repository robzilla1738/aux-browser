// A message compared across models, on its own page in the app (`#/u/<account>/compare/<group>`): the group's chats side
// by side (chat/compare/CompareView.tsx), with New chat at the header's start as on a chat's page.
import {SquarePen} from 'lucide-react';
import {useEffect, useMemo} from 'react';
import {CompareView, type CompareHost} from '../chat/compare/CompareView.tsx';
import {takeFailures, type ComparedChat} from '../chat/compare/compare.ts';
import type {PreviewItem} from '../chat/view/subagents.ts';
import type {AppEnv} from './env.ts';
import {t} from '../strings/t.ts';
import {auxAddress} from '../platform/pages.ts';

export function ComparePage({env, groupId}: {env: AppEnv; groupId: string}) {
  const accountId = Number(env.accountId);
  const failures = useMemo(() => takeFailures(groupId), [groupId]);
  useEffect(() => void (document.title = `${t('Compare')} ⋅ ${t('Chats')}`), []);
  const host = useMemo<CompareHost>(() => ({
    read: async () => ((await env.daemon.query('sessions.compareGroup', {accountId, groupId})) ?? []) as ComparedChat[],
    openedChat: env.openedChat,
    openChat: env.openChat,
    async archive(chatIds) {
      for (const sessionId of chatIds) await env.daemon.mutate('sessions.archive', {accountId, sessionId});
      env.toaster.show({kind: 'success', title: t('The other chats are in Archived chats.')});
    },
    subscribe: env.subscribe,
    openSettings: path => env.open(auxAddress(`/u/${env.accountId}/settings/${path}`)),
    settingsHref: path => auxAddress(`/u/${env.accountId}/settings/${path}`),
    subagents: {
      previews: async sessionIds => ((await env.daemon.query('sessions.listPreviewItems', {accountId, limit: Math.max(sessionIds.length, 1), order: 'desc', parent: 'all', sessionIds})) ?? []) as PreviewItem[],
      liveToolCalls: sessionId => env.daemon.query('sessions.liveToolCalls', {accountId, sessionId}),
      open: env.openChat,
    },
  }), [groupId]);
  return (
    <div className="app-chat-page">
      <CompareView
        host={host}
        failures={failures}
        start={
          <button type="button" className="kit-button kit-button--ghost kit-button--icon kit-button--pill" aria-label={t('New chat')} title={t('New chat')} onClick={() => env.navigate(`/u/${env.accountId}/tasks/new`)}>
            <SquarePen size={16} strokeWidth={1.75} aria-hidden />
          </button>
        }
      />
    </div>
  );
}
