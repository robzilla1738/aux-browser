// What a chat does to itself, as the chat's actions (chat-actions.ts) and in the pill row over its
// composer: Fork, Rewind, Undo, Redo, take back (Esc), Export, and the plan panel where the frame can show it. The pill
// says a turn being undone, a fork or an export on its way, and turns undone and staged, with Redo, until the next
// message commits them. Undo and Redo are reversible, so neither asks.
import {GitBranch, Redo2} from 'lucide-react';
import {lazy, Suspense, useContext, useEffect, useState, useSyncExternalStore} from 'react';
import {RowActionsContext} from '../view/row-actions.ts';
import {useChatActions, type ChatActionHandlers} from '../chat-actions.ts';
import {useTooltip} from '../../kit/Tooltip.tsx';
import {t} from '../../strings/t.ts';
import {saveFile} from '../../platform/save-file.ts';
import type {Chat} from './store.ts';

const ForkTreeDialog = lazy(() => import('../view/ForkTreeDialog.tsx').then(module => ({default: module.ForkTreeDialog})));

/** `/branches` (menus.ts) asks the pill row of the chat named in its detail to open Branches and checkpoints. */
export const OPEN_BRANCHES_EVENT = 'aux:open-branches';

/** Whether the chat is part of a fork tree: a fork says so itself; else the chats forked from it are asked once as it
 * opens. An ordinary chat with checkpoints keeps the row calm; `/branches` still opens the dialog for it. */
function useHasForks(chat: Chat): boolean {
  const sessionId = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.id);
  const isFork = useSyncExternalStore(chat.session.subscribe, () => Boolean(chat.session.get()?.branchedFrom));
  const [found, setFound] = useState<{sessionId: string; has: boolean}>();
  useEffect(() => {
    if (!sessionId || isFork) return;
    let isOpen = true;
    void chat.listChats().catch(() => []).then(chats => (isOpen ? setFound({sessionId, has: chats.some(each => each.branchedFrom === sessionId)}) : undefined));
    return () => void (isOpen = false);
  }, [chat, sessionId, isFork]);
  return isFork || (found !== undefined && found.sessionId === sessionId && found.has);
}

/** The chat's file in `format`, saved; a failure is said over the composer. */
export async function exportChatFile(chat: Chat, format: 'markdown' | 'json') {
  try {
    saveFile(await chat.exportChat(format));
  } catch (failure) {
    chat.notify(t('Couldn’t export this chat. {1}', failure instanceof Error ? failure.message : ''));
  }
}

type Offered = {fork: boolean; undo: boolean; redo: boolean; takeBack: boolean};
const offeredOf = (chat: Chat): string => {
  const working = ['running', 'suspended'].includes(chat.session.get()?.status ?? '');
  const has = chat.session.get() !== undefined;
  return JSON.stringify({fork: has && chat.canFork(), undo: has && !working && chat.canUndo(), redo: chat.undone.get() !== undefined, takeBack: has && chat.canTakeBack()} satisfies Offered);
};

/** The chat's own actions, offered while each can act. `openChat` opens a fork; `openPlan` shows the plan panel where
 * this frame can't (the panel beside a tab opens the chat's page with it). */
export function useSessionActions(chat: Chat, chatId: string | undefined, host: {openChat?: ((sessionId: string) => void) | undefined; openPlan?: (() => void) | undefined}) {
  const subscribe = (changed: () => void) => {
    const stops = [chat.session.subscribe(changed), chat.transcript.subscribe(changed), chat.undone.subscribe(changed)];
    return () => stops.forEach(stop => stop());
  };
  const offered = JSON.parse(useSyncExternalStore(subscribe, () => offeredOf(chat))) as Offered;
  const handlers: ChatActionHandlers = {
    ...(offered.fork && host.openChat ? {fork: ({messageKey}) => void chat.fork(messageKey).then(id => (id ? host.openChat!(id) : undefined))} : {}),
    ...(offered.undo ? {rewind: ({messageKey}) => void (messageKey ? chat.rewind(messageKey) : chat.undo()), undo: () => void chat.undo()} : {}),
    ...(offered.redo ? {redo: () => void chat.redo()} : {}),
    ...(offered.takeBack ? {'take-back': () => void chat.takeBack()} : {}),
    ...(chatId ? {export: ({format}) => void exportChatFile(chat, format ?? 'markdown')} : {}),
    ...(host.openPlan ? {'plan-panel': () => host.openPlan!()} : {}),
  };
  useChatActions(chatId, handlers);
}

/** The pill row's word on what the chat is doing to itself, and the turns undone with Redo. */
export function SessionPills({chat}: {chat: Chat}) {
  const undone = useSyncExternalStore(chat.undone.subscribe, chat.undone.get);
  const busy = useSyncExternalStore(chat.busy.subscribe, chat.busy.get);
  const isWorking = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.status === 'running');
  const kept = useTooltip(undone && !undone.files ? (undone.filesKept ?? t('Only the conversation went back: its files stay as they are.')) : undefined);
  const waiting = useTooltip(isWorking ? t('Redo when the chat stops.') : undefined);
  const actions = useContext(RowActionsContext);
  const hasForks = useHasForks(chat);
  const [showsBranches, setShowsBranches] = useState(false);
  const branchesTip = useTooltip(t('Branches and checkpoints'));
  useEffect(() => {
    const open = (event: Event) => void ((event as CustomEvent<{chatId?: string}>).detail?.chatId === chat.session.get()?.id && setShowsBranches(true));
    window.addEventListener(OPEN_BRANCHES_EVENT, open);
    return () => window.removeEventListener(OPEN_BRANCHES_EVENT, open);
  }, [chat]);
  const working = busy?.kind === 'fork' ? t('Forking…') : busy?.kind === 'export' ? t('Exporting…') : busy?.kind === 'undo' ? t('Undoing…') : undefined;
  return (
    <>
      {working ? (
        <span className="chat-frame__pill chat-frame__pill--text chat-frame__toast session-pill" role="status">
          <span className="kit-spinner" aria-hidden />
          {working}
        </span>
      ) : null}
      {undone && busy?.kind !== 'undo' ? (
        <span className="chat-frame__pill chat-frame__pill--text chat-frame__toast session-pill" role="status">
          {undone.files
            ? undone.turns === 1 ? t('Undid 1 turn and its file changes') : t('Undid {1} turns and their file changes', undone.turns)
            : undone.turns === 1 ? t('Undid 1 turn') : t('Undid {1} turns', undone.turns)}
          {undone.files ? null : (
            <span className="session-pill__kept" tabIndex={0} {...kept.trigger}>
              {t('Conversation only')}
              {kept.tip}
            </span>
          )}
          <span {...waiting.trigger}>
            <button type="button" className="kit-button kit-button--ghost kit-button--xs kit-button--pill" disabled={isWorking || busy !== undefined} aria-busy={busy?.kind === 'redo'} onClick={() => void chat.redo()}>
              {busy?.kind === 'redo' ? <span className="kit-spinner" aria-hidden /> : <Redo2 size={14} strokeWidth={1.75} aria-hidden />}
              {t('Redo')}
            </button>
            {waiting.tip}
          </span>
        </span>
      ) : null}
      {hasForks ? (
        <>
          <button type="button" className="kit-button kit-button--outline kit-button--icon-xs kit-button--pill chat-frame__pill" aria-label={t('Branches and checkpoints')} onClick={() => setShowsBranches(true)} {...branchesTip.trigger}>
            <GitBranch size={14} strokeWidth={1.75} aria-hidden />
          </button>
          {branchesTip.tip}
        </>
      ) : null}
      {showsBranches ? (
        <Suspense fallback={null}>
          <ForkTreeDialog chat={chat} openChat={actions?.openChat} onClose={() => setShowsBranches(false)} />
        </Suspense>
      ) : null}
    </>
  );
}
