import {Archive, Trash2} from 'lucide-react';
import {useState} from 'react';
import {SelectionBar} from '../kit/Selection.tsx';
import {actOnEach} from '../kit/selection.ts';
import type {Selecting} from '../kit/use-selection.ts';
import {Confirm, Dialog} from '../settings/kit/Kit.tsx';
import {t} from '../strings/t.ts';
import {archiveQuestion, deletedLater, deleteQuestion, heldBack, outcomeWords, PROCEDURE, type Bulk} from './bulk-chats.ts';
import {titleOf, type ChatItem} from './chat-row.ts';
import type {ChatRowEnv} from './env.ts';

/** `chats`: the rows on show. `onRemoved`: takes archived or deleted chats off the page's list. `onRestored`: an Undo
 * brought chats back, so the list is read again. */
export function ChatsSelection({env, selecting, chats, onRemoved, onRestored}: {env: ChatRowEnv; selecting: Selecting; chats: readonly ChatItem[]; onRemoved(ids: readonly string[]): void; onRestored(): void}) {
  // What a dialog says is what its answer does: it keeps the chats it was opened for, whatever the list reads meanwhile.
  const [asking, setAsking] = useState<{bulk: 'archive' | 'delete'; chats: readonly ChatItem[]; later?: boolean}>();
  const chosen = chats.filter(chat => selecting.ids.has(chat.id));
  const question = asking?.bulk === 'archive' ? archiveQuestion(asking.chats) : undefined;
  const send = (bulk: Bulk) => (id: string) => env.daemon.mutate(PROCEDURE[bulk], {accountId: Number(env.accountId), sessionId: id});
  const undo = async (ids: readonly string[]) => {
    const {failed} = await actOnEach(ids, send('restore'));
    onRestored();
    const {failure} = outcomeWords('restore', {done: 0, failed: failed.length});
    if (failure) env.toaster.show({kind: 'error', title: failure});
  };
  const run = async (bulk: 'archive' | 'delete', targets: readonly ChatItem[], from: readonly ChatItem[] = targets) => {
    setAsking(undefined);
    const {done, failed} = await selecting.act(targets.map(chat => chat.id), send(bulk), onRemoved);
    const {success, failure} = outcomeWords(bulk, {done: done.length, failed: failed.length, skipped: from.filter(chat => !targets.includes(chat)).map(titleOf)});
    if (success) env.toaster.show({kind: 'success', ...success, ...(bulk === 'archive' ? {action: {label: t('Undo'), run: () => void undo(done)}} : {})});
    if (failure) env.toaster.show({kind: 'error', title: failure});
  };
  const close = () => setAsking(undefined);
  return (
    <>
      <SelectionBar
        label={t('Selected chats')}
        count={chosen.length}
        isBusy={selecting.isBusy}
        actions={[
          {label: t('Archive'), icon: <Archive size={16} strokeWidth={1.75} aria-hidden />, onPress: () => (archiveQuestion(chosen) ? setAsking({bulk: 'archive', chats: chosen}) : void run('archive', chosen))},
          {label: t('Delete'), icon: <Trash2 size={16} strokeWidth={1.75} aria-hidden />, isDestructive: true, onPress: () => void deletedLater(env).then(later => setAsking({bulk: 'delete', chats: chosen, later}))},
        ]}
        onSelectAll={selecting.selectAll}
        onCancel={selecting.stop}
      />
      <Dialog
        title={question?.title ?? ''}
        {...(question ? {description: question.description} : {})}
        isOpen={question !== undefined}
        onClose={close}
        footer={
          question && asking ? (
            <>
              <button type="button" className="kit-button kit-button--secondary" onClick={close}>
                {t('Cancel')}
              </button>
              {question.others.length ? (
                <button type="button" className="kit-button kit-button--secondary" onClick={() => void run('archive', asking.chats)}>
                  {t('Archive all')}
                </button>
              ) : null}
              <button type="button" className="kit-button kit-button--default" data-confirm onClick={() => void run('archive', question.others.length ? question.others : asking.chats, asking.chats)}>
                {question.others.length ? t('Archive the other {1}', question.others.length) : asking.chats.length === 1 ? t('Archive') : t('Archive all')}
              </button>
            </>
          ) : null
        }
      />
      <Confirm question={asking?.bulk === 'delete' ? deleteQuestion(asking.chats.length, heldBack(asking.chats), asking.later) : undefined} onAnswer={isConfirmed => (isConfirmed && asking ? void run('delete', asking.chats) : close())} />
    </>
  );
}
