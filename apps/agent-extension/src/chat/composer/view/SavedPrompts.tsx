import {Trash2} from 'lucide-react';
import {useEffect, useState} from 'react';
import {Dialog} from '../../../settings/kit/Kit.tsx';
import {t} from '../../../strings/t.ts';
import type {Chat} from '../../session/store.ts';
import type {StashEntry} from '../prompt-stash.ts';

const failureText = (error: unknown) => error instanceof Error && error.message ? error.message : t('Could not access saved prompts.');

export function SavedPrompts({chat, canRestore, onClose, onRestore}: {chat: Chat; canRestore: boolean; onClose(): void; onRestore(): void}) {
  const [prompt, setPrompt] = useState('');
  const [entries, setEntries] = useState<StashEntry[]>();
  const [failure, setFailure] = useState('');
  const [busy, setBusy] = useState(false);
  const [load, setLoad] = useState(0);
  useEffect(() => {
    let isOpen = true;
    void chat.listStashedPrompts().then(value => {
      if (isOpen) setEntries(value);
    }, error => {
      if (isOpen) setFailure(failureText(error));
    });
    return () => { isOpen = false; };
  }, [chat, load]);

  async function change(action: () => Promise<void>) {
    setBusy(true);
    setFailure('');
    try {
      await action();
    } catch (error) {
      setFailure(failureText(error));
    } finally {
      setBusy(false);
    }
  }

  const restore = (id: string) => change(async () => {
    await chat.restoreStashedPrompt(id);
    onRestore();
  });
  const remove = (id: string) => change(async () => {
    await chat.removeStashedPrompt(id);
    setEntries(entries?.filter(entry => entry.id !== id));
  });

  return (
    <Dialog title={t('Saved prompts')} isOpen canDismiss={!busy} width={420} onClose={onClose} error={failure}
      footer={<>
        <button type="button" className="kit-button kit-button--secondary" disabled={busy} onClick={onClose}>{t('Done')}</button>
        <button type="button" className="kit-button kit-button--default" disabled={busy || !entries || !prompt.trim()} onClick={() => void change(async () => {
          await chat.savePromptText(prompt);
          setPrompt('');
          setLoad(value => value + 1);
        })}>{t('Save prompt')}</button>
      </>}>
      <textarea className="kit-input composer-new-prompt" rows={3} aria-label={t('New prompt')} placeholder={t('Write a prompt to use again')} value={prompt} disabled={busy} onChange={event => setPrompt(event.target.value)} />
      {entries?.length ? (
        <>
          {!canRestore ? <p>{t('Save or clear the current prompt before restoring another.')}</p> : null}
          <ul className="composer-saved-prompts">
            {entries.map(entry => (
              <li key={entry.id} className="composer-saved-prompt">
                <div className="composer-saved-prompt__body">
                  <span title={entry.preview}>{entry.preview || t('Untitled prompt')}</span>
                  <small>
                    <time dateTime={new Date(entry.savedAt).toISOString()}>{new Date(entry.savedAt).toLocaleString()}</time>
                    {entry.attachmentCount > 0 ? <span>{entry.attachmentCount === 1 ? t('1 attachment') : t('{1} attachments', entry.attachmentCount)}</span> : null}
                  </small>
                </div>
                <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={!canRestore || busy} onClick={() => void restore(entry.id)}>{t('Restore')}</button>
                <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Remove saved prompt')} disabled={busy} onClick={() => void remove(entry.id)}>
                  <Trash2 size={16} strokeWidth={1.75} aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : entries ? null : failure ? (
        <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => { setFailure(''); setLoad(load + 1); }}>{t('Retry')}</button>
      ) : <p role="status">{t('Loading…')}</p>}
    </Dialog>
  );
}
