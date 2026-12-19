/* See THIRD_PARTY.md for applicable source credits. */
import {History} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';
import {fileAsBase64} from '../chat/composer/attachments.ts';
import {plainMessage} from '../settings/toasts.ts';
import {t} from '../strings/t.ts';
import type {SheetHost} from './ContinueSheet.tsx';
import {isSessionFile, joined, nativeSessions, outcome, type Continued, type SessionFile} from './native-sessions.ts';

const carriesFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') === true;

/** Continues dropped session files, each read as the daemon takes it, then opens the one chat or says what came of them. A
 * web page's drop comes this way too, by its files' paths, once the browser hands them over (App.tsx AppContinue). */
export async function continueSessionFiles(host: SheetHost, files: readonly {name: string; read(): Promise<SessionFile>}[]) {
  const {daemon, accountId, toaster, openChat, showChats} = host;
  const api = nativeSessions(daemon, accountId);
  const answers: Continued[] = [];
  for (const file of files) {
    try {
      answers.push(await api.importFile(await file.read()));
    } catch (failure) {
      answers.push({chats: [], failed: [{key: file.name, reason: plainMessage(failure, t('Aux couldn’t read {1} as a session.', file.name))}]});
    }
  }
  const said = outcome(joined(answers));
  if (said.opens) return openChat(said.opens);
  if (said.toast) toaster.show({kind: said.toast.kind, title: said.toast.title, ...(said.toast.description ? {description: said.toast.description} : {}), ...(said.toast.showsChats ? {action: {label: t('Show'), run: showChats}} : {})});
}

export function SessionDrop({host}: {host: SheetHost}) {
  const [isOver, setOver] = useState(false);
  const current = useRef(host);
  current.current = host;
  useEffect(() => {
    const over = (event: DragEvent) => {
      if (!carriesFiles(event) || event.defaultPrevented) return setOver(false);
      event.preventDefault();
      event.dataTransfer!.dropEffect = 'copy';
      setOver(true);
    };
    const leave = (event: DragEvent) => void (event.relatedTarget === null && setOver(false));
    const drop = (event: DragEvent) => {
      setOver(false);
      if (!carriesFiles(event) || event.defaultPrevented) return;
      event.preventDefault();
      void take([...event.dataTransfer!.files]);
    };
    const end = () => setOver(false);
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    window.addEventListener('dragend', end);
    return () => {
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
      window.removeEventListener('dragend', end);
    };
  }, []);
  const take = async (files: File[]) => {
    const sessions = files.filter(file => isSessionFile(file.name));
    if (!sessions.length) return current.current.toaster.show({kind: 'warning', title: t('Aux can continue a session file from Claude Code, Codex or OpenCode'), description: t('Drop a Claude Code .jsonl, a Codex rollout or an opencode session export.')});
    await continueSessionFiles(current.current, sessions.map(file => ({name: file.name, read: async () => ({file: {name: file.name, base64: await fileAsBase64(file)}})})));
  };
  return isOver ? (
    <div className="continue-drop" aria-hidden>
      <span className="continue-drop__label">
        <History size={16} strokeWidth={1.75} />
        {t('Drop a session file to continue it in Aux')}
      </span>
    </div>
  ) : null;
}
