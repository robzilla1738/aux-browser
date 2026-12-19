import '../chat/view/chat.css';
import {useMemo, useSyncExternalStore} from 'react';
import type {Chat} from '../chat/session/store.ts';
import {ActivityAnnouncements} from '../chat/view/ActivityAnnouncements.tsx';
import {Conversation} from '../chat/view/Conversation.tsx';
import {ErrorActionsContext} from '../chat/view/row-actions.ts';
import {SubagentsContext, useSubagents} from '../chat/view/SubagentRows.tsx';
import type {PopupHost} from './Popup.tsx';

export default function PopupTranscript({chat, host}: {chat: Chat; host: PopupHost}) {
  const transcript = useSyncExternalStore(chat.transcript.subscribe, chat.transcript.get);
  const session = useSyncExternalStore(chat.session.subscribe, chat.session.get);
  const isStreaming = transcript.stream.isStreaming || session?.status === 'running';
  const errorActions = useMemo(() => ({retry: chat.retry, onAuthShown: chat.refreshModels, resume: {limit: chat.limit, arm: chat.resumeAtReset, cancel: chat.cancelResume}, available: chat.models, ...(host.models ? {models: host.models} : {})}), [chat, host]);
  const subagents = useSubagents(chat, host.subagents);
  return (
    <ErrorActionsContext value={errorActions}>
      <SubagentsContext value={subagents}>
        <ActivityAnnouncements session={session} rows={transcript.rows} isStreaming={isStreaming} />
        <Conversation rows={transcript.rows} isStreaming={isStreaming} suspension={session?.suspension ?? undefined} initialViewport={420} />
      </SubagentsContext>
    </ErrorActionsContext>
  );
}
