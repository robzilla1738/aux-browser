import dayjs from 'dayjs';
import {Archive, ChevronLeft, ChevronRight, ListChecks, Trash2, Undo2} from 'lucide-react';
import {useEffect, useState} from 'react';
import type {Env} from '../env.ts';
import {Confirm, EmptyState, Group, Page, RowMenu, Skeleton} from '../kit/Kit.tsx';
import {pageNumber, pageOf, plainPreview, requestFor, type ChatPreview} from './archived.ts';
import {deletedLater, deleteQuestion, outcomeWords, PROCEDURE, type Bulk} from '../../app/bulk-chats.ts';
import {ago} from '../../app/chat-row.ts';
import {SelectionBar, SelectionCheck} from '../../kit/Selection.tsx';
import {useSelection, type Selecting} from '../../kit/use-selection.ts';
import {t} from '../../strings/t.ts';
import {auxAddress} from '../../platform/pages.ts';

type Loaded = {items: ChatPreview[]} | {failed: true} | undefined;

/** `selecting`: the page's selection mode (section 4a). A press then chooses the row instead of opening it, as a ⌘- or
 * ⇧-press does at any time. */
function ChatRow({chat, href, isBusy, selecting, onUnarchive, onDelete}: {chat: ChatPreview; href: string; isBusy: boolean; selecting: Selecting; onUnarchive(): void; onDelete(): void}) {
  const title = chat.title || t('Untitled chat');
  const isSelected = selecting.ids.has(chat.id);
  return (
    <div className="settings-row settings-chat" data-row={chat.id} data-selected={isSelected || undefined} data-leaving={selecting.leaving.has(chat.id) || undefined}>
      <SelectionCheck label={t('Select {1}', title)} state={isSelected ? 'all' : 'none'} isOn={selecting.isOn} onPress={keys => selecting.press(chat.id, keys)} />
      <a className="settings-chat__link" href={href} onClick={event => (selecting.press(chat.id, event) ? event.preventDefault() : undefined)}>
        <span className="settings-row__title">{title}</span>
        {chat.previewText ? <span className="settings-row__description">{plainPreview(chat.previewText)}</span> : null}
      </a>
      <time className="settings-chat__time" dateTime={chat.updatedAt} title={dayjs(chat.updatedAt).format('YYYY-MM-DD HH:mm:ss Z')}>
        {ago(chat.updatedAt, Date.now())}
      </time>
      <RowMenu
        label={t('Chat actions')}
        actions={[
          {label: t('Select'), icon: <ListChecks size={16} strokeWidth={1.75} aria-hidden />, shortcutKey: 's', onPress: () => selecting.start(chat.id)},
          {label: t('Unarchive'), icon: <Undo2 size={16} strokeWidth={1.75} aria-hidden />, shortcutKey: 'u', isDisabled: isBusy, onPress: onUnarchive},
          {label: t('Delete'), icon: <Trash2 size={16} strokeWidth={1.75} aria-hidden />, shortcutKey: 'd', isDestructive: true, isDisabled: isBusy, onPress: onDelete},
        ]}
      />
    </div>
  );
}

export function ArchivedChats({env}: {env: Env}) {
  const {daemon, toaster} = env;
  const page = pageNumber(env.query);
  const [loaded, setLoaded] = useState<Loaded>();
  const [asked, setAsked] = useState(0);
  const [busy, setBusy] = useState<string>();
  /** What Delete asks about: one chat from its row's menu, or the chosen ones from the bar. */
  const [deleting, setDeleting] = useState<{chats: ChatPreview | readonly ChatPreview[]; later: boolean}>();
  const askDelete = (chats: ChatPreview | readonly ChatPreview[]) => void deletedLater(env).then(later => setDeleting({chats, later}));
  const reread = () => setAsked(count => count + 1);
  const go = (to: number, how?: 'replace') => env.navigate('archived-chats', to > 1 ? {page: String(to)} : {}, how);

  useEffect(() => {
    let isCurrent = true;
    void (async () => {
      try {
        const {accountId} = await daemon.binding();
        const items = (await daemon.query('sessions.listPreviewItems', requestFor(accountId, page))) as ChatPreview[];
        if (!isCurrent) return;
        if (pageOf(items, page).goesToFirst) return go(1, 'replace');
        setLoaded({items});
      } catch {
        if (isCurrent) setLoaded({failed: true});
      }
    })();
    return () => void (isCurrent = false);
  }, [daemon, page, asked]);

  const act = async (chat: ChatPreview, procedure: string, failure: string) => {
    setBusy(chat.id);
    try {
      await daemon.mutate(procedure, {accountId: (await daemon.binding()).accountId, sessionId: chat.id});
      reread();
    } catch {
      toaster.show({kind: 'error', title: failure});
    }
    setBusy(undefined);
  };
  const view = loaded && 'items' in loaded ? pageOf(loaded.items, page) : undefined;
  const selecting = useSelection(view?.chats.map(chat => chat.id));
  const chosen = (view?.chats ?? []).filter(chat => selecting.ids.has(chat.id));
  /** Restores or deletes the chosen chats, a few at a time; the rows close up and the page is read again. */
  const actOnChosen = async (bulk: Bulk, chats: readonly ChatPreview[]) => {
    const {accountId} = await daemon.binding();
    const {done, failed} = await selecting.act(chats.map(chat => chat.id), id => daemon.mutate(PROCEDURE[bulk], {accountId, sessionId: id}), ids => (setLoaded(current => (current && 'items' in current ? {items: current.items.filter(chat => !ids.includes(chat.id))} : current)), reread()));
    const {success, failure} = outcomeWords(bulk, {done: done.length, failed: failed.length});
    if (success) toaster.show({kind: 'success', ...success});
    if (failure) toaster.show({kind: 'error', title: failure});
  };

  return (
    <Page
      title={t('Archived chats')}
      lead={t('Chats you archived are kept here until you delete them.')}
      beside={
        view?.chats.length ? (
          <button ref={selecting.opener} type="button" className="kit-button kit-button--ghost kit-button--icon-sm kit-selection-toggle settings-chats__select" aria-label={t('Select chats')} title={t('Select chats')} aria-pressed={selecting.isOn} onClick={() => (selecting.isOn ? selecting.stop() : selecting.start())}>
            <ListChecks size={16} strokeWidth={1.75} aria-hidden />
          </button>
        ) : undefined
      }
    >
      <div {...selecting.list}>
        <Group>
          {!loaded ? (
            Array.from({length: 8}, (_, row) => (
              <div key={row} className="settings-row">
                <Skeleton width="100%" height={32} radius="var(--aux-radius-lg)" />
              </div>
            ))
          ) : 'failed' in loaded ? (
            <EmptyState title={t('Couldn’t load archived chats')} description={t('Please try again.')}>
              <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => (setLoaded(undefined), reread())}>
                {t('Retry')}
              </button>
            </EmptyState>
          ) : !view!.chats.length ? (
            <EmptyState icon={<Archive size={20} strokeWidth={1.75} aria-hidden />} title={t('No archived chats')} description={t('Chats you archive will appear here.')} />
          ) : (
            view!.chats.map(chat => <ChatRow key={chat.id} chat={chat} href={auxAddress(`/u/${env.accountId}/tasks/${chat.id}`)} isBusy={busy === chat.id} selecting={selecting} onUnarchive={() => void act(chat, 'sessions.unarchive', t('Could not unarchive chat.'))} onDelete={() => askDelete(chat)} />)
          )}
        </Group>
      </div>
      {view?.showsControls ? (
        <nav className="settings-pager" aria-label={t('Archived chats pagination')}>
          <button type="button" className="kit-button kit-button--ghost kit-button--icon" aria-label={t('Previous page')} disabled={page === 1} onClick={() => go(page - 1)}>
            <ChevronLeft size={16} strokeWidth={1.75} aria-hidden />
          </button>
          <span className="settings-pager__page">{t('Page {1}', page)}</span>
          <button type="button" className="kit-button kit-button--ghost kit-button--icon" aria-label={t('Next page')} disabled={!view.hasNext} onClick={() => go(page + 1)}>
            <ChevronRight size={16} strokeWidth={1.75} aria-hidden />
          </button>
        </nav>
      ) : null}
      {selecting.isOn ? (
        <SelectionBar
          label={t('Selected chats')}
          count={chosen.length}
          isBusy={selecting.isBusy}
          actions={[
            {label: t('Restore'), icon: <Undo2 size={16} strokeWidth={1.75} aria-hidden />, onPress: () => void actOnChosen('restore', chosen)},
            {label: t('Delete'), icon: <Trash2 size={16} strokeWidth={1.75} aria-hidden />, isDestructive: true, onPress: () => askDelete(chosen)},
          ]}
          onSelectAll={selecting.selectAll}
          onCancel={selecting.stop}
        />
      ) : null}
      <Confirm
        question={deleting && deleteQuestion('length' in deleting.chats ? deleting.chats.length : 1, undefined, deleting.later)}
        onAnswer={isConfirmed => {
          if (isConfirmed && deleting) void ('length' in deleting.chats ? actOnChosen('delete', deleting.chats) : act(deleting.chats, 'sessions.delete', t('Could not delete chat.')));
          setDeleting(undefined);
        }}
      />
    </Page>
  );
}
