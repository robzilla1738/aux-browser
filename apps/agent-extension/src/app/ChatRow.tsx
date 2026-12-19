import './chats.css';
import dayjs from 'dayjs';
import {CircleAlert, CircleCheck, Clock, GitBranch, ListTodo, LoaderCircle, Pin, Repeat} from 'lucide-react';
import {useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type PointerEvent, type ReactNode, type SyntheticEvent} from 'react';
import {preloadMarkdown} from '../chat/view/Markdown.tsx';
import {SelectionCheck} from '../kit/Selection.tsx';
import type {Selecting} from '../kit/use-selection.ts';
import {RowMenu} from '../settings/kit/Kit.tsx';
import {messageOf} from '../settings/toasts.ts';
import {t, tSense} from '../strings/t.ts';
import {chatPage} from './App.tsx';
import {CHAT_MENU_WIDTH, useChatMenu} from './ChatMenu.tsx';
import {Elapsed} from './inbox-timer.tsx';
import {ago, answerOf, isAnswerable, isNeedsYouKind, isSettledChat, isSnoozedChat, needsYouKindOf, needsYouReasonLabel, questionsOf, rangeOf, rowStatus, SETTLE_UNDO_MS, statusMark, titleMarks, titleOf, verdictOf, worktreeBadgeOf, type ChatItem, type NeedsYouKind, type Question, type Suspension} from './chat-row.ts';
import type {ChatRowEnv} from './env.ts';

const THREAD_DRAG_MIME = 'application/x-aux-thread-id';
/* See THIRD_PARTY.md for applicable source credits. */
export const HOVER_INTENT_MS = 150;
const ICONS = {waiting: Clock, failed: CircleAlert, running: LoaderCircle, plan: ListTodo};

export function StatusMark({chat}: {chat: ChatItem}) {
  const mark = statusMark(chat);
  if (mark) {
    if (mark.kind === 'unread') return <span className="app-unread" role="img" aria-label={t('Unread task')} />;
    const timer = mark.since ? <Elapsed since={mark.since} /> : null;
    if (mark.kind === 'badge') return <span className="app-badge app-badge--awaiting">{mark.text}{timer}</span>;
    const Icon = ICONS[mark.tone];
    return (
      <span className="app-badge" data-tone={mark.tone}>
        <Icon size={12} strokeWidth={2} aria-hidden />
        {mark.text}
        {timer}
      </span>
    );
  }
  if (chat.needsYouReason === 'pr-ready') {
    return <span className="app-badge app-badge--awaiting">{needsYouReasonLabel(chat.needsYouReason)}</span>;
  }
  if (isSettledChat(chat)) return <span className="app-badge app-badge--outline">{t('Settled')}</span>;
  if (isSnoozedChat(chat)) return <span className="app-badge app-badge--outline">{t('Snoozed')}</span>;
  return null;
}

export type ChatRowLifecycleProps = {
  triageIndex?: number | undefined;
  isFocused?: boolean | undefined;
  onDropOnThread?: ((draggedId: string, targetId: string) => void) | undefined;
  /** Settling from the row: a press on its settle control begins a drag across rows (the page settles the range), and the
   * control pressed from the keyboard settles the row alone. */
  onSettlePress?: ((id: string, event: PointerEvent<HTMLButtonElement>) => void) | undefined;
  onSettle?: ((id: string) => void) | undefined;
  /** In the range a settle drag covers. */
  isSettling?: boolean | undefined;
};

/* See THIRD_PARTY.md for applicable source credits. */
export function useSettling(env: ChatRowEnv, orderedIds: readonly string[], callbacks: {onShow(ids: readonly string[], isSettled: boolean): void; reread(): void}) {
  const latest = useRef(callbacks);
  latest.current = callbacks;
  const lastSettle = useRef<{until: number; undo(): void} | null>(null);
  const [drag, setDrag] = useState<{from: string; to: string} | null>(null);
  const settleChats = useCallback((ids: readonly string[]) => {
    if (!ids.length) return;
    const {onShow, reread} = latest.current;
    const settleMany = (sessionIds: readonly string[], settled: boolean) => env.daemon.mutate('sessions.settleMany', {accountId: Number(env.accountId), sessionIds, settled}) as Promise<{changed: string[]}>;
    onShow(ids, true);
    void settleMany(ids, true).then(
      ({changed}) => {
        reread();
        if (!changed.length) return;
        const settle = {
          until: Date.now() + SETTLE_UNDO_MS,
          undo() {
            if (lastSettle.current !== settle) return;
            lastSettle.current = null;
            latest.current.onShow(changed, false);
            void settleMany(changed, false).then(latest.current.reread, error => (env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not reopen.')}), latest.current.reread()));
          },
        };
        lastSettle.current = settle;
        env.toaster.show({kind: 'success', title: changed.length === 1 ? t('Chat settled') : tSense('count', '{1} chats settled', changed.length),
          action: {label: t('Undo'), run: settle.undo}, ms: SETTLE_UNDO_MS});
      },
      error => (onShow(ids, false), env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not settle thread.')}), reread()),
    );
  }, [env]);
  // ⌘Z takes back the last settle while its Undo is offered, unless the key is a text field's own.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== 'z') return;
      const settle = lastSettle.current, target = event.target as HTMLElement | null;
      if (!settle || Date.now() > settle.until || target?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
      event.preventDefault();
      settle.undo();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  // A settle drag: pressed on a row's settle control, it covers the rows from there to the one under the pointer;
  // releasing settles them, Escape lets them be.
  const dragRef = useRef(drag);
  dragRef.current = drag;
  const settling = useMemo(() => new Set(drag ? rangeOf(orderedIds, drag.from, drag.to) : []), [drag, orderedIds]);
  const startDrag = useCallback((id: string, event: PointerEvent<HTMLButtonElement>) => {
    // The press is the drag's, not the row's (no text selected, no row dragged to group it).
    event.preventDefault();
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDrag({from: id, to: id});
  }, []);
  const isDragging = drag !== null;
  useEffect(() => {
    if (!isDragging) return;
    const move = (event: globalThis.PointerEvent) => {
      const id = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('.app-chat[data-row]')?.dataset.row;
      if (id && orderedIds.includes(id)) setDrag(current => (current && current.to !== id ? {...current, to: id} : current));
    };
    const release = () => {
      const current = dragRef.current;
      setDrag(null);
      if (current) settleChats(rangeOf(orderedIds, current.from, current.to));
    };
    const cancel = () => setDrag(null);
    const escape = (event: KeyboardEvent) => (event.key === 'Escape' ? (event.preventDefault(), event.stopPropagation(), cancel()) : undefined);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', escape, true);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', escape, true);
    };
  }, [isDragging, orderedIds, settleChats]);
  const settleOne = useCallback((id: string) => settleChats([id]), [settleChats]);
  return {isDragging, rowProps: (id: string) => ({onSettlePress: startDrag, onSettle: settleOne, isSettling: settling.has(id)})};
}

const keepInRow = (event: SyntheticEvent) => event.stopPropagation();

/** A Needs you row's answer in place (2.5): Approve and Deny for an approval or a confirmation, Reply for one plain
 * question, which opens a one-line reply under the title. Anything more (several questions, a secret) opens the chat.
 * A row from a preview list may lack the suspension's IDs or questions: they are read with `sessions.get` first. */
export function NeedsYouActions({env, chat, kind, onResolved, onChanged, onReplying, children}: {env: ChatRowEnv; chat: ChatItem; kind: NeedsYouKind; onResolved(chatId: string): void; onChanged(): void; onReplying(isReplying: boolean): void; children: ReactNode}) {
  const [pending, setPending] = useState<'allow' | 'deny' | 'reply' | 'send'>();
  const [asking, setAsking] = useState<{suspension: Suspension & {toolCallId: string}; question: Question}>();
  const [typed, setTyped] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const accountId = Number(env.accountId);
  useEffect(() => {
    onReplying(asking !== undefined);
  }, [asking]);
  const isComplete = (suspension: Suspension | null | undefined): suspension is Suspension & {toolCallId: string} =>
    isAnswerable(suspension) && (suspension.kind !== 'ask-user-question' || questionsOf(suspension.request).length > 0);
  const suspensionNow = async () => {
    if (isComplete(chat.suspension)) return chat.suspension;
    const session = (await env.daemon.query('sessions.get', {accountId, sessionId: chat.id})) as {suspension?: Suspension | null} | null;
    if (isComplete(session?.suspension)) return session.suspension;
    throw new Error(t('This chat is no longer waiting on you.'));
  };
  const run = async (step: NonNullable<typeof pending>, work: () => Promise<void>) => {
    if (pending) return;
    setPending(step);
    try {
      await work();
    } catch (failure) {
      env.toaster.show({kind: 'error', title: messageOf(failure) || t('Could not answer this chat.')});
    } finally {
      setPending(undefined);
    }
  };
  const resolve = async (suspension: Suspension & {toolCallId: string}, response: object, done: string) => {
    const suspensionId = suspension.suspensionId ?? suspension.id;
    await env.daemon.mutate('sessions.resolveSuspension', {accountId, sessionId: chat.id, toolCallId: suspension.toolCallId, ...(suspensionId ? {suspensionId} : {}), response});
    setAsking(undefined);
    onResolved(chat.id);
    env.toaster.show({kind: 'success', title: done});
    onChanged();
  };
  const decide = (isAllowed: boolean) => run(isAllowed ? 'allow' : 'deny', async () => {
    const suspension = await suspensionNow();
    const {kind} = suspension;
    if (!isNeedsYouKind(kind) || kind === 'ask-user-question') return env.openChat(chat.id);
    await resolve(suspension, verdictOf(kind, isAllowed), isAllowed ? t('Approved') : t('Denied'));
  });
  const reply = () => run('reply', async () => {
    const suspension = await suspensionNow();
    const questions = questionsOf(suspension.request);
    if (suspension.kind !== 'ask-user-question' || questions.length !== 1 || questions[0]!.secret) return env.openChat(chat.id);
    setAsking({suspension, question: questions[0]!});
    requestAnimationFrame(() => field.current?.focus());
  });
  const send = (answer: string, picked?: number) => asking && run('send', () => resolve(asking.suspension, answerOf(asking.question, answer, picked), t('Reply sent')));
  const cancel = () => (setAsking(undefined), setTyped(''));
  const options = asking?.question.options ?? [];
  return (
    <>
      <span className="app-chat__actions" onPointerDown={keepInRow} onClick={keepInRow}>
        {kind === 'ask-user-question' ? (
          <button type="button" className="kit-button kit-button--outline kit-button--xs" aria-expanded={asking !== undefined} aria-busy={pending === 'reply' || undefined} disabled={pending !== undefined || asking !== undefined} onClick={() => void reply()}>
            {t('Reply')}
          </button>
        ) : (
          <>
            <button type="button" className="kit-button kit-button--default kit-button--xs" aria-busy={pending === 'allow' || undefined} disabled={pending !== undefined} onClick={() => void decide(true)}>
              {t('Approve')}
            </button>
            <button type="button" className="kit-button kit-button--ghost kit-button--xs" aria-busy={pending === 'deny' || undefined} disabled={pending !== undefined} onClick={() => void decide(false)}>
              {t('Deny')}
            </button>
          </>
        )}
      </span>
      {children}
      {asking ? (
        <form className="app-chat__reply" aria-label={t('Reply to {1}', titleOf(chat))} onPointerDown={keepInRow} onClick={keepInRow} onSubmit={event => (event.preventDefault(), typed.trim() ? void send(typed.trim()) : undefined)}>
          <p className="app-chat__question">{asking.question.question}</p>
          {options.length ? (
            <div className="app-chat__choices" role="group" aria-label={t('Choices')}>
              {options.map((option, index) => (
                <button key={option.label} type="button" className="kit-button kit-button--outline kit-button--xs" title={option.description} disabled={pending !== undefined} onClick={() => void send(option.label, index)}>
                  {option.label}
                </button>
              ))}
            </div>
          ) : null}
          <div className="app-chat__reply-row">
            <input
              ref={field}
              className="kit-input app-chat__reply-input"
              type="text"
              aria-label={t('Your reply')}
              placeholder={t('Reply…')}
              value={typed}
              disabled={pending !== undefined}
              onChange={event => setTyped(event.target.value)}
              onKeyDown={event => (event.key === 'Escape' && !event.nativeEvent.isComposing ? (event.preventDefault(), event.stopPropagation(), cancel()) : undefined)}
            />
            <button type="submit" className="kit-button kit-button--default kit-button--xs" aria-busy={pending === 'send' || undefined} disabled={pending !== undefined || !typed.trim()}>
              {t('Send')}
            </button>
            <button type="button" className="kit-button kit-button--ghost kit-button--xs" disabled={pending !== undefined} onClick={cancel}>
              {t('Cancel')}
            </button>
          </div>
        </form>
      ) : null}
    </>
  );
}

/** Reads the row's chat ahead once the pointer rests on it `HOVER_INTENT_MS`, or at once on a press, and lets it go when
 * the pointer leaves (the prefetch holds it a second more) or the row goes. The chat page's code comes too. */
function useHoverIntent(env: ChatRowEnv, chatId: string) {
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined), release = useRef<(() => void) | undefined>(undefined);
  const warm = () => {
    clearTimeout(timer.current);
    if (release.current || !env.prefetchChat) return;
    release.current = env.prefetchChat(chatId);
    void chatPage().then(preloadMarkdown, () => {});
  };
  const leave = () => {
    clearTimeout(timer.current);
    release.current?.();
    release.current = undefined;
  };
  useEffect(() => () => leave(), [chatId]);
  return {
    onPointerEnter: (event: PointerEvent) => (event.pointerType === 'mouse' ? void (timer.current = setTimeout(warm, HOVER_INTENT_MS)) : undefined),
    onPointerLeave: leave,
    onPointerDown: warm,
  };
}

/** `selecting`: the list's selection mode (6.2). A press then chooses the row instead of opening it, as a ⌘- or ⇧-press
 * does at any time. `inlineNeedsYou`: a Needs you row, which answers what its chat asks in place (`onResolved` once it
 * has). `workspacePath`: the Project's folder, against which a worktree is told. */
export function ChatRow({
  env,
  chat,
  onChanged,
  selecting,
  triageIndex,
  isFocused,
  onDropOnThread,
  onSettlePress,
  onSettle,
  isSettling,
  inlineNeedsYou,
  workspacePath,
}: {env: ChatRowEnv; chat: ChatItem; onChanged(): void; selecting?: Selecting; inlineNeedsYou?: {onResolved(chatId: string): void} | undefined; workspacePath?: string | null | undefined} & ChatRowLifecycleProps) {
  const menu = useChatMenu(env, chat, onChanged, {onSelect: selecting && (() => selecting.start(chat.id))});
  const marks = titleMarks(chat);
  const isSelected = selecting?.ids.has(chat.id) === true;
  const [isDropTarget, setDropTarget] = useState(false);
  const open = () => (chat.compared ? env.navigate(`/u/${env.accountId}/compare/${encodeURIComponent(chat.compared.id)}`) : env.openChat(chat.id));
  const [isReplying, setReplying] = useState(false);
  const needsYouKind = inlineNeedsYou ? needsYouKindOf(chat) : undefined;
  const branch = worktreeBadgeOf(chat, workspacePath);
  const canDrag = Boolean(onDropOnThread) && !selecting?.isOn && !chat.compared && !isReplying;
  const canSettle = Boolean(onSettlePress) && !selecting?.isOn && !chat.compared && !isSettledChat(chat);
  const intent = useHoverIntent(env, chat.id);

  const handleDragStart = (event: DragEvent<HTMLDivElement>) => {
    if (!canDrag) return;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(THREAD_DRAG_MIME, chat.id);
    event.dataTransfer.setData('text/plain', chat.id);
  };
  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!onDropOnThread || !event.dataTransfer.types.includes(THREAD_DRAG_MIME)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    if (!isDropTarget) setDropTarget(true);
  };
  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    setDropTarget(false);
    const draggedId = event.dataTransfer.getData(THREAD_DRAG_MIME);
    if (!draggedId || draggedId === chat.id) return;
    event.preventDefault();
    onDropOnThread?.(draggedId, chat.id);
  };

  const unread = statusMark(chat)?.kind === 'unread';
  const trailing = (
    <span className="app-chat__trailing">
      {unread ? null : <StatusMark chat={chat} />}
      <time dateTime={chat.updatedAt} title={dayjs(chat.updatedAt).format('YYYY-MM-DD HH:mm:ss Z')}>
        {ago(chat.updatedAt, Date.now())}
      </time>
    </span>
  );

  return (
    <div
      className="app-chat"
      data-status={rowStatus(chat)}
      data-row={chat.id}
      data-selected={isSelected || undefined}
      data-leaving={selecting?.leaving.has(chat.id) || undefined}
      data-triage-focus={isFocused || undefined}
      data-drop-target={isDropTarget || undefined}
      data-settling={isSettling || undefined}
      data-replying={isReplying || undefined}
      draggable={canDrag || undefined}
      onDragStart={canDrag ? handleDragStart : undefined}
      onDragEnd={canDrag ? () => setDropTarget(false) : undefined}
      onDragOver={onDropOnThread ? handleDragOver : undefined}
      onDragLeave={onDropOnThread ? () => setDropTarget(false) : undefined}
      onDrop={onDropOnThread ? handleDrop : undefined}
    >
      {selecting ? <SelectionCheck label={t('Select {1}', titleOf(chat))} state={isSelected ? 'all' : 'none'} isOn={selecting.isOn} onPress={keys => selecting.press(chat.id, keys)} /> : null}
      <a className="app-chat__link" {...(chat.compared ? {} : intent)} href={env.href(chat.compared ? `/u/${env.accountId}/compare/${encodeURIComponent(chat.compared.id)}` : `/u/${env.accountId}/tasks/${chat.id}`)} onClick={event => (event.preventDefault(), selecting?.press(chat.id, event) ? undefined : open())}>
        {triageIndex !== undefined && triageIndex >= 1 && triageIndex <= 9 ? (
          <kbd className="app-triage-key" aria-hidden>{triageIndex}</kbd>
        ) : null}
        <span className="app-chat__label">
          <span className="app-chat__title">
            <span>{titleOf(chat)}</span>
            {unread ? <StatusMark chat={chat} /> : null}
            {marks.isRoutine ? <Repeat size={14} strokeWidth={1.75} aria-label={t('Routine')} /> : null}
            {marks.isPinned ? <Pin size={12} strokeWidth={1.75} aria-label={t('Pinned')} /> : null}
            {marks.isRemote ? <span className="app-badge app-badge--outline">{t('Remote')}</span> : null}
            {marks.isCode ? <span className="app-badge app-badge--outline">{t('Aux Code')}</span> : null}
            {chat.compared ? <span className="app-badge app-badge--outline" title={t('Sent to several models at once')}>{tSense('count', '{1} models', chat.compared.count)}</span> : null}
            {branch ? (
              <span className="app-badge app-badge--outline app-chat__branch" title={chat.cwd ?? branch}>
                <GitBranch size={11} strokeWidth={1.75} aria-hidden />
                <span>{branch}</span>
              </span>
            ) : null}
          </span>
        </span>
        {needsYouKind ? null : trailing}
      </a>
      {needsYouKind ? (
        <NeedsYouActions env={env} chat={chat} kind={needsYouKind} onResolved={inlineNeedsYou!.onResolved} onChanged={onChanged} onReplying={setReplying}>
          {trailing}
        </NeedsYouActions>
      ) : null}
      {canSettle ? (
        <button
          type="button"
          className="kit-button kit-button--ghost kit-button--icon-sm app-settle-control"
          aria-label={t('Settle {1}', titleOf(chat))}
          title={t('Settle · drag across rows to settle more')}
          draggable={false}
          onPointerDown={event => event.button === 0 && onSettlePress?.(chat.id, event)}
          onClick={event => (event.detail === 0 ? onSettle?.(chat.id) : undefined)}
        >
          <CircleCheck size={16} strokeWidth={1.75} aria-hidden />
        </button>
      ) : null}
      <RowMenu label={menu.label} width={CHAT_MENU_WIDTH} actions={menu.actions} />
      {menu.dialogs}
    </div>
  );
}

