import {DeferredFileMark} from '../../kit/DeferredFileMark.tsx';
import {useContext, useEffect, useState} from 'react';
import {t} from '../../strings/t.ts';
import {runOf} from '../runs.ts';
import {changedFiles, FileActionsContext, isImage, nameOf, TurnInlineImagesContext, type FileActions, type FileChange} from './changed-files.ts';
import {FileMenu} from './FileMenu.tsx';
import {withoutInlineImages} from './image-gen.ts';
import {RowActionsContext} from './row-actions.ts';

/** An image file as itself, anything else as the file mark. */
function Thumbnail({actions, path}: {actions: FileActions; path: string}) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!isImage(path)) return;
    const reading = new AbortController();
    let made: string | undefined;
    void actions.read(path, reading.signal).then(blob => {
      if (!reading.signal.aborted) setUrl((made = URL.createObjectURL(blob)));
    }, () => {});
    return () => (reading.abort(), made ? URL.revokeObjectURL(made) : undefined);
  }, [actions, path]);
  return url ? <span className="chat-file__thumbnail"><img src={url} alt="" /></span> : <DeferredFileMark path={path} size={34} />;
}

function FileCard({actions, change}: {actions: FileActions; change: FileChange}) {
  return (
    <div className="chat-file">
      <button type="button" className="chat-file__open" onClick={() => actions.open(change.path)}>
        <Thumbnail actions={actions} path={change.path} />
        <span className="chat-file__words">
          <span className="chat-file__name">{nameOf(change.path)}</span>
          <span className="chat-file__kind">{t('Created file')}</span>
        </span>
      </button>
      <FileMenu actions={actions} path={change.path} isCard />
    </div>
  );
}

/** The changes of the run that `endKey` (the turn's last assistant message) belongs to, once the turn has ended. */
export function ChangedFiles({endKey, inlineImages}: {endKey: string; inlineImages?: readonly string[]}) {
  const actions = useContext(FileActionsContext);
  const turnInlineImages = useContext(TurnInlineImagesContext);
  const run = runOf(useContext(RowActionsContext)?.rowIndex, endKey);
  if (!actions || !run?.finishedAt) return null;
  const changes = withoutInlineImages(changedFiles(run), inlineImages ?? turnInlineImages ?? []);
  if (!changes.length) return null;
  if (changes.length === 1 && changes[0]!.type === 'created') return <FileCard actions={actions} change={changes[0]!} />;
  return (
    <section className="chat-files" aria-label={t('Changed files')}>
      <h3 className="chat-files__heading">{t('Changed files')}</h3>
      <ul className="chat-files__list">
        {changes.map(change => (
          <li key={change.path} className="chat-files__row">
            <button type="button" className="chat-files__open" title={change.path} onClick={() => actions.open(change.path)}>
              <DeferredFileMark path={change.path} size={18} />
              <span className="chat-files__name">{nameOf(change.path)}</span>
            </button>
            <FileMenu actions={actions} path={change.path} />
          </li>
        ))}
      </ul>
    </section>
  );
}
