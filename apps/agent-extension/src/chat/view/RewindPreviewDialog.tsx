// Before a rewind: what it takes back, the turns from the message on and the files changed since its
// checkpoint with their diffs, and the choice to take the files back with the chat or leave them as they are.
import {useEffect, useState, useSyncExternalStore} from 'react';
import {Dialog, Spinner} from '../../settings/kit/Kit.tsx';
import {t} from '../../strings/t.ts';
import type {Chat, RewindPreview} from '../session/store.ts';

/** A file's status as the daemon names it (a word or git's letter), in a word. */
export function statusWord(status: string): string {
  if (/^(a|added|new|untracked|\?\?)/i.test(status)) return t('added');
  if (/^(d|deleted|removed)/i.test(status)) return t('deleted');
  if (/^(r|renamed)/i.test(status)) return t('renamed');
  return t('modified');
}

type PatchLine = {kind: 'added' | 'removed' | 'gap' | 'context'; text: string};
/** A unified diff's lines, each as what it does; its file headers left out. */
export const patchLines = (patch: string): PatchLine[] =>
  patch.split('\n').flatMap((text): PatchLine[] => {
    if (/^(diff --git|index |--- |\+\+\+ |new file mode|deleted file mode|similarity index|rename (from|to) )/.test(text)) return [];
    if (text.startsWith('@@')) return [{kind: 'gap', text}];
    if (text.startsWith('+')) return [{kind: 'added', text: text.slice(1)}];
    if (text.startsWith('-')) return [{kind: 'removed', text: text.slice(1)}];
    return [{kind: 'context', text: text.startsWith(' ') ? text.slice(1) : text}];
  });

const MARKS = {added: '+', removed: '−', context: ' ', gap: ''} as const;

function FileChange({file}: {file: RewindPreview['files'][number]}) {
  const counts = file.additions !== undefined || file.deletions !== undefined ? (
    <span className="rewind-preview__counts">
      {file.additions ? <span>+{file.additions}</span> : null}
      {file.deletions ? <span>−{file.deletions}</span> : null}
    </span>
  ) : null;
  const summary = (
    <>
      <bdi className="rewind-preview__path" title={file.path}>{file.path}</bdi>
      <span className="rewind-preview__status">{statusWord(file.status)}</span>
      {counts}
    </>
  );
  if (!file.patch) return <li className="rewind-preview__file"><div className="rewind-preview__summary">{summary}</div></li>;
  return (
    <li className="rewind-preview__file">
      <details>
        <summary className="rewind-preview__summary">{summary}</summary>
        <pre className="chat-diff__lines rewind-preview__diff">
          {patchLines(file.patch).map((line, index) => (
            <span key={index} className="chat-diff__line" {...(line.kind === 'context' ? {} : {'data-change': line.kind})}>
              {line.kind === 'gap' ? line.text : <><span className="chat-diff__mark" aria-hidden>{MARKS[line.kind]}</span>{line.text || ' '}</>}
            </span>
          ))}
        </pre>
      </details>
    </li>
  );
}

export function RewindPreviewDialog({chat, messageKey, onClose}: {chat: Chat; messageKey: string; onClose(): void}) {
  const [preview, setPreview] = useState<RewindPreview>();
  const [failure, setFailure] = useState('');
  const [rewinding, setRewinding] = useState<'chat' | 'files'>();
  const excerpt = useSyncExternalStore(chat.transcript.subscribe, () => {
    const row = chat.transcript.get().rows.find(each => each.key === messageKey);
    return row?.type === 'user-message' ? row.text.trim().replace(/\s+/g, ' ') : '';
  });
  useEffect(() => {
    let isOpen = true;
    void chat.previewRewind(messageKey).then(next => void (isOpen && setPreview(next)), error => void (isOpen && setFailure(error instanceof Error && error.message ? error.message : t('Couldn’t read what this rewind would change.'))));
    return () => void (isOpen = false);
  }, [chat, messageKey]);

  async function rewind(files: boolean) {
    setRewinding(files ? 'files' : 'chat');
    await chat.rewind(messageKey, files ? undefined : {files: false});
    onClose();
  }

  const hasFiles = preview?.canRewindFiles === true && preview.files.length > 0;
  // The agent working (no checkpoint missing) refuses the rewind itself, as the daemon says.
  const isRefused = preview !== undefined && preview.reason !== undefined && !preview.checkpointMissing;
  const turns = preview ? (preview.turnsToRewind === 1 ? t('1 turn will be taken back.') : t('{1} turns will be taken back.', preview.turnsToRewind)) : '';
  return (
    <Dialog title={t('Rewind to this message?')} isOpen width={560} canDismiss={rewinding === undefined} onClose={onClose} error={failure}
      footer={<>
        <button type="button" className="kit-button kit-button--secondary" disabled={rewinding !== undefined} onClick={onClose}>{t('Cancel')}</button>
        {hasFiles ? (
          <>
            <button type="button" className="kit-button kit-button--outline" aria-busy={rewinding === 'chat'} disabled={rewinding !== undefined} onClick={() => void rewind(false)}>{t('Rewind chat only')}</button>
            <button type="button" className="kit-button kit-button--default" data-autofocus aria-busy={rewinding === 'files'} disabled={rewinding !== undefined} onClick={() => void rewind(true)}>{t('Rewind chat & files')}</button>
          </>
        ) : (
          <button type="button" className="kit-button kit-button--default" data-autofocus aria-busy={rewinding !== undefined} disabled={!preview || isRefused || rewinding !== undefined} onClick={() => void rewind(true)}>{t('Rewind chat')}</button>
        )}
      </>}>
      {excerpt ? <blockquote className="rewind-preview__message" title={excerpt}>{excerpt}</blockquote> : null}
      {!preview ? (
        failure ? null : <p className="rewind-preview__loading" role="status"><Spinner />{t('Reading changes…')}</p>
      ) : (
        <>
          <p className="rewind-preview__note">{turns}</p>
          {hasFiles ? (
            <>
              <p className="rewind-preview__note">{preview.files.length === 1 ? t('1 file changed since then:') : t('{1} files changed since then:', preview.files.length)}</p>
              <ul className="rewind-preview__files">
                {preview.files.map(file => <FileChange key={file.path} file={file} />)}
              </ul>
            </>
          ) : preview.canRewindFiles ? (
            <p className="rewind-preview__note">{t('No workspace file changes to revert.')}</p>
          ) : (
            <p className="rewind-preview__note">{!preview.isRepo ? t('This folder isn’t a git repository, so only conversation messages will rewind.') : preview.reason ?? t('This turn has no checkpoint; only conversation messages will rewind.')}</p>
          )}
        </>
      )}
    </Dialog>
  );
}
