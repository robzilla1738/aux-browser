import {useContext, useEffect, useState} from 'react';
import {base64ToBytes} from '../../platform/base64.ts';
import {Dialog} from '../../settings/kit/Kit.tsx';
import {t} from '../../strings/t.ts';
import {parseSourceExcerpt, SOURCE_EXCERPT_MIME} from '../code/excerpt.ts';
import type {Attachment} from '../messages.ts';
import {VisualChatContext, VisualHostContext} from '../visual/context.ts';

const storedPath = /^(?:\.\/)?attachments\/(?!\.{1,2}$)[^/\\\0]+$/;

export function SourceExcerptActions({attachments}: {attachments: readonly Attachment[]}) {
  const [chosen, choose] = useState<Attachment>();
  const files = attachments.filter(attachment => attachment.type === 'file' && attachment.mimeType === SOURCE_EXCERPT_MIME);
  if (!files.length) return null;
  return (
    <>
      <div className="chat-source-excerpt-links">
        {files.map(file => {
          const label = t('Open excerpt {1}', file.name ?? '');
          return <button key={file.id} type="button" className="chat-button chat-button--ghost" aria-label={label} onClick={() => choose(file)}>
            {files.length === 1 ? t('Open excerpt') : label}
          </button>;
        })}
      </div>
      {chosen && <SourceExcerptDialog key={chosen.id} attachment={chosen} close={() => choose(undefined)} />}
    </>
  );
}

function SourceExcerptDialog({attachment, close}: {attachment: Attachment; close(): void}) {
  const chatId = useContext(VisualChatContext), {readFile} = useContext(VisualHostContext);
  const [excerpt, setExcerpt] = useState<ReturnType<typeof parseSourceExcerpt> | null>(null);
  const {data, path} = attachment;
  useEffect(() => {
    const request = new AbortController();
    const text = async () => {
      if (typeof data === 'string') return new TextDecoder().decode(base64ToBytes(data));
      if (!chatId || !readFile || typeof path !== 'string' || !storedPath.test(path)) return '';
      const response = await readFile(chatId, path, {}, request.signal);
      return response.ok ? response.text() : '';
    };
    void text().then(value => { if (!request.signal.aborted) setExcerpt(parseSourceExcerpt(value)); },
      () => { if (!request.signal.aborted) setExcerpt(undefined); });
    return () => request.abort();
  }, [chatId, data, path, readFile]);
  const name = excerpt?.kind === 'terminal' ? t('Terminal {1}', excerpt.source) : excerpt?.source ?? t('Source excerpt');
  const range = excerpt?.kind === 'terminal' ? t('Rows {1}–{2}', excerpt.first, excerpt.last)
    : excerpt ? t('Lines {1}–{2}', excerpt.first, excerpt.last) : undefined;
  const count = excerpt?.kind === 'code' ? excerpt.last - excerpt.first + 1 : 0;
  const numbers = count && excerpt ? Array.from({length: count}, (_, index) => excerpt.first + index).join('\n') : '';
  return (
    <Dialog isOpen onClose={close} title={name} {...range ? {description: range} : {}} width={680} footer={
      <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={close}>{t('Close')}</button>
    }>
      {excerpt ? (
        <>
          {excerpt.context && <div className="chat-source-excerpt__context">{excerpt.context}</div>}
          <div className="chat-source-excerpt__body" tabIndex={0}>
            {numbers && <pre aria-hidden>{numbers}</pre>}
            <pre>{excerpt.body}</pre>
          </div>
        </>
      ) : <p role="status">{excerpt === null ? t('Loading…') : t('This source excerpt is unavailable.')}</p>}
    </Dialog>
  );
}
