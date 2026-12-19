// Import a chat: a chat's JSON from Export as JSON comes back as a chat of this account, from the
// Library's Import button or a file dropped on the page. Importing the same file again opens the chat it made.
import {FileUp} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';
import {messageOf} from '../settings/toasts.ts';
import {t} from '../strings/t.ts';
import type {AppEnv} from './env.ts';

type ImportEnv = Pick<AppEnv, 'accountId' | 'daemon' | 'toaster' | 'navigate'>;

/** Reads the file and asks the daemon to import it; the chat opens, or the daemon's words say why not. */
async function importFile(env: ImportEnv, file: File) {
  try {
    const {session} = (await env.daemon.mutate('chats.import', {accountId: Number(env.accountId), text: await file.text()})) as {session: {id: string}; created: boolean};
    env.navigate(`/u/${env.accountId}/tasks/${encodeURIComponent(session.id)}`);
  } catch (failure) {
    env.toaster.show({kind: 'error', title: t('Couldn’t import {1}', file.name), description: messageOf(failure) || t('Please try again.')});
  }
}

const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') === true;

export function ChatImport({env}: {env: ImportEnv}) {
  const picker = useRef<HTMLInputElement>(null);
  const [isImporting, setImporting] = useState(false);
  const [isOver, setOver] = useState(false);
  const run = (file: File | undefined) => {
    if (!file || isImporting) return;
    setImporting(true);
    void importFile(env, file).finally(() => setImporting(false));
  };
  // A file dragged over the Library is taken anywhere on it, and the page says so; the composer's own drop zone, which
  // attaches what is dropped on it, keeps its files (it takes the event first).
  const current = useRef(run);
  current.current = run;
  useEffect(() => {
    const over = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      if (event.defaultPrevented) return setOver(false);
      event.preventDefault();
      setOver(true);
    };
    const leave = (event: DragEvent) => void (event.relatedTarget === null && setOver(false));
    const clear = () => setOver(false);
    const drop = (event: DragEvent) => {
      setOver(false);
      if (!hasFiles(event) || event.defaultPrevented) return;
      event.preventDefault();
      current.current(event.dataTransfer?.files[0]);
    };
    const listeners = [['dragover', over], ['dragleave', leave], ['drop', drop], ['dragend', clear]] as const;
    listeners.forEach(([name, listener]) => document.addEventListener(name, listener));
    window.addEventListener('blur', clear);
    return () => (listeners.forEach(([name, listener]) => document.removeEventListener(name, listener)), window.removeEventListener('blur', clear));
  }, []);
  return (
    <>
      <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill" aria-label={isImporting ? t('Importing…') : t('Import a chat')} title={t('Import a chat')}
        aria-busy={isImporting} disabled={isImporting} onClick={() => picker.current?.click()}>
        {isImporting ? <span className="kit-spinner" aria-hidden /> : <FileUp size={16} strokeWidth={1.75} aria-hidden />}
      </button>
      <input ref={picker} type="file" accept=".json,application/json" hidden onChange={event => (run(event.target.files?.[0]), (event.target.value = ''))} />
      {isOver ? (
        <div className="app-import-drop" role="status">
          <FileUp size={20} strokeWidth={1.75} aria-hidden />
          <span>{t('Drop a chat’s JSON to import it')}</span>
        </div>
      ) : null}
    </>
  );
}
