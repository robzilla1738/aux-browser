import {LoadingRows} from '../LoadingRows.tsx';
import {BookOpen} from 'lucide-react';
import {useState, useSyncExternalStore} from 'react';
import {t} from '../../strings/t.ts';
import {codeError} from './code.ts';
import {invalidateCode, useCode} from './data.ts';
import {CodeEmpty, CodeSpinner, useCodeHost} from './parts.tsx';

export type GuideFile = {path: string; anchor?: {side: 'LEFT' | 'RIGHT'; startLine: number; line: number; excerpt: string}};
type Guide = {version: 1; revision: {head: string; base: string}; model: {provider: string; modelId: string};
  coverage?: {files: number; totalFiles: number; lines: number; totalLines: number};
  stops: {title?: string; reason?: string; question?: string; files: GuideFile[]}[]};
type GuideReply = {guide: Guide | null; stale: boolean};

const noopSubscribe = () => () => {};

export function PullRequestGuide({number, head, base, locked, onOpen, onQuestion}: {number: number; head: string; base: string; locked: boolean;
  onOpen(file: GuideFile, note?: string): void; onQuestion(note: string): boolean}) {
  const {api, sessionId, chat} = useCodeHost();
  const [open, setOpen] = useState(false), [sending, setSending] = useState(false);
  const [questionAdded, setQuestionAdded] = useState<string>();
  const [failure, setFailure] = useState<unknown>(null);
  const {data, error} = useCode<GuideReply>(api, sessionId, 'reviewGuide', {number}, {enabled: open, refetchOnFocus: true, poll: () => 30_000});
  const guide = data?.guide?.revision.head === head && data.guide.revision.base === base ? data.guide : undefined;
  const modelId = useSyncExternalStore(chat?.session?.subscribe ?? noopSubscribe, () => chat?.session?.get()?.model?.modelId);
  const generate = async () => {
    setSending(true);
    setFailure(null);
    try {
      await api.mutate<GuideReply>('generateReviewGuide', {number, head, base});
      invalidateCode(sessionId, ['reviewGuide']);
    } catch (error) { setFailure(error); }
    finally { setSending(false); }
  };
  return <section className="code-review-guide" aria-label={t('Review guide')}>
    <button type="button" className="kit-button kit-button--outline kit-button--sm" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <BookOpen size={14} aria-hidden />{t('Review guide')}
    </button>
    {open && <div className="code-review-guide__content">
      {error || failure ? <CodeEmpty>{codeError(failure || error)}</CodeEmpty> : null}
      {data?.stale || data?.guide && !guide ? <p role="status">{t('This guide is from an earlier revision. Generate a new guide to see its excerpts.')}</p> : null}
      {guide ? <p className="code-muted">{t('Made with {1} · {2}', guide.model.modelId, guide.revision.head.slice(0, 7))}</p> : null}
      {guide?.coverage && <p role="status">{t('The model saw {1} of {2} files and {3} of {4} changed lines.',
        guide.coverage.files, guide.coverage.totalFiles, guide.coverage.lines, guide.coverage.totalLines)}</p>}
      {data && !guide ? <p>{modelId ? t('Generate a reading order from this diff with {1}.', modelId) : t('Generate a reading order from this diff with the chat’s selected model.')}</p> : null}
      {guide?.stops.map((stop, index) => <section key={index} className="code-review-guide__stop">
        <strong>{stop.title ?? t('Other changed files')}</strong>
        {stop.reason && <p>{stop.reason}</p>}
        {stop.question && <div className="code-review-guide__question">
          <span>{stop.question}</span>
          <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={questionAdded === stop.question} onClick={() => { if (onQuestion(stop.question!)) setQuestionAdded(stop.question); }}>{t('Ask in chat')}</button>
          {questionAdded === stop.question && <small role="status">{t('Added to chat draft')}</small>}
        </div>}
        <ul>{stop.files.map(file => <li key={file.path}>
          <button type="button" className="kit-button kit-button--ghost kit-button--sm code-review-guide__file" disabled={locked} onClick={() => onOpen(file)}>{file.path}
            {file.anchor && <small>{file.anchor.side === 'LEFT' ? t('Original') : t('Changed')} · {file.anchor.startLine === file.anchor.line ? file.anchor.line : `${file.anchor.startLine}–${file.anchor.line}`}</small>}
          </button>
          {file.anchor && <pre>{file.anchor.excerpt}</pre>}
          {stop.question && file.anchor ? <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={locked} onClick={() => onOpen(file, stop.question)}>{t('Draft line comment')}</button> : null}
        </li>)}</ul>
      </section>)}
      {data || error ? <button type="button" className="kit-button kit-button--secondary kit-button--sm" disabled={sending || locked}
        onClick={() => void generate()}>{sending ? <CodeSpinner /> : null}{guide ? t('Regenerate guide') : t('Generate guide')}</button> : <LoadingRows count={1} />}
    </div>}
  </section>;
}
