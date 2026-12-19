import {LoadingRows} from '../LoadingRows.tsx';
import {getFiletypeFromFileName, parsePatchFiles, type FileDiffMetadata, type SelectedLineRange, type SupportedLanguages} from '@pierre/diffs';
import {Columns2, GitBranch, GitCommitHorizontal, Trash2} from 'lucide-react';
import {lazy, Suspense, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent} from 'react';
import {Dialog, Select} from '../../settings/kit/Kit.tsx';
import {t} from '../../strings/t.ts';
import {PullRequestGuide, type GuideFile} from './PullRequestGuide.tsx';
import {PullRequestStack} from './PullRequestStack.tsx';
import {codeError, COMMENT_CHARS, DIFF_STYLE_KEY} from './code.ts';
import {invalidateCode, useCode} from './data.ts';
import {CodeEmpty, CodeSpinner, focusMainComposer, useCodeHost, type CodeHost} from './parts.tsx';
import {InlineCommentEditor, type LineComment} from './LineComments.tsx';
import {diffLanguage} from './languages.ts';
import {usePageScheme} from './pierre-worker.ts';
import {setStored, useStored} from './stored.ts';

const DiffRenderer = lazy(() => import('./DiffRenderer.tsx'));

type Side = 'LEFT' | 'RIGHT';
type Verdict = 'comment' | 'approve' | 'requestChanges';
type Note = {path: string; side: Side; line: number; startLine?: number; body: string};
type Revision = {number: number; repository: {selector: string}; login: string; head: string; base: string; title: string; author?: string; open: boolean};
type Draft = {id: string; revision: Revision; verdict: Verdict; body: string; notes: Note[]; submitting?: boolean};
export type ReviewHunk = {header: string; lines: {text: string; left?: number; right?: number}[]};
type Snapshot = {revision: Revision; draft: Draft | null; files: {path: string; status: string}[]; file?: {path: string; hunks: ReviewHunk[]} | null};
type Anchor = {side: Side; line: number; startLine?: number; hunk: number};

export function buildReviewFileDiff(path: string, hunks: readonly ReviewHunk[]): FileDiffMetadata | null {
  if (!hunks.length) return null;
  const quoted = (prefix: string) => /[\s"\\]/.test(path) ? JSON.stringify(prefix + path) : prefix + path;
  const before = quoted('a/'), after = quoted('b/');
  const patch = [`diff --git ${before} ${after}`, `--- ${before}`, `+++ ${after}`,
    ...hunks.flatMap(hunk => [hunk.header, ...hunk.lines.map(line => line.text)])].join('\n');
  try {
    const file = parsePatchFiles(patch + '\n', undefined, true)[0]?.files[0];
    if (!file || file.hunks.length !== hunks.length) return null;
    return {...file, lang: diffLanguage(getFiletypeFromFileName(path)) as SupportedLanguages};
  } catch {
    // Incomplete patches still have the daemon's line coordinates for the plain view.
    return null;
  }
}

function sameRevision(a: Revision, b: Revision) {
  return a.number === b.number && a.head === b.head && a.base === b.base &&
    a.repository.selector === b.repository.selector && a.login.toLowerCase() === b.login.toLowerCase();
}

export async function saveLineCommentsToPr({api, sessionId}: Pick<CodeHost, 'api' | 'sessionId'>, number: number, comments: readonly LineComment[]): Promise<boolean> {
  if (!comments.length) return false;
  const {revision, draft} = await api.query<Snapshot>('reviewSnapshot', {number});
  if (!revision.open || (draft && !sameRevision(draft.revision, revision))) throw new Error(t('The pull request changed. Open its review to check the current revision.'));
  if (draft?.submitting) throw new Error(t('Finish the pending review before adding comments.'));
  const notes = [...(draft?.notes ?? [])];
  for (const comment of comments) {
    const side = comment.side === 'deletions' ? 'LEFT' : 'RIGHT';
    if (notes.some(note => note.path === comment.path && note.side === side && firstLine(note) === comment.startLine &&
      note.line === comment.endLine && note.body === comment.body)) continue;
    notes.push({path: comment.path, side, line: comment.endLine, body: comment.body,
      ...(comment.startLine !== comment.endLine ? {startLine: comment.startLine} : {})});
  }
  if (notes.length !== draft?.notes.length) {
    await api.mutate('reviewDraft', {number, action: 'save', head: revision.head, base: revision.base,
      ...(draft ? {draftId: draft.id} : {}), verdict: draft?.verdict ?? 'comment', body: draft?.body ?? '', notes});
  }
  invalidateCode(sessionId, ['reviewSnapshot']);
  return true;
}

// Sending one comment to chat closes the modal. Keep unrelated edits until this chat reopens the same review draft.
type SuspendedReview = {revision: Revision; draftId?: string; verdict: Verdict; body: string; notes: Note[]; path: string};
const suspendedReviews = new WeakMap<CodeHost['chat'], SuspendedReview>();

const firstLine = (note: Pick<Note, 'line' | 'startLine'>) => note.startLine ?? note.line;
const fits = (anchor: Anchor | null, hunk: number, side: Side, line: number) =>
  anchor?.hunk === hunk && anchor.side === side && line >= firstLine(anchor) && line <= anchor.line;
const described = (note: Pick<Note, 'side' | 'line' | 'startLine'>) => {
  const range = note.startLine && note.startLine !== note.line ? `${note.startLine}–${note.line}` : String(note.line);
  return note.side === 'LEFT' ? t('Original · {1}', range) : t('Changed · {1}', range);
};

export function ReviewDialog({number, onClose}: {number: number; onClose(): void}) {
  const {api, sessionId} = useCodeHost();
  const {data, error} = useCode<Snapshot>(api, sessionId, 'reviewSnapshot', {number});
  return data ? <ReviewForm snapshot={data} onClose={onClose} /> : (
    <Dialog title={t('Review pull request #{1}', number)} isOpen width={720} onClose={onClose} error={error ? codeError(error) : undefined}
      footer={<button type="button" className="kit-button kit-button--secondary" onClick={onClose}>{t('Cancel')}</button>}>
      {error ? null : <LoadingRows />}
    </Dialog>
  );
}

function ReviewForm({snapshot, onClose}: {snapshot: Snapshot; onClose(): void}) {
  const host = useCodeHost(), {api, sessionId} = host;
  const [opened] = useState(snapshot.revision), [saved, setSaved] = useState(snapshot.draft);
  const [suspended] = useState(() => {
    const previous = suspendedReviews.get(host.chat);
    return previous && previous.draftId === saved?.id && sameRevision(previous.revision, opened) ? previous : undefined;
  });
  useEffect(() => { suspendedReviews.delete(host.chat); }, [host.chat]);
  const [verdict, setVerdict] = useState<Verdict>(suspended?.verdict ?? saved?.verdict ?? 'comment');
  const [body, setBody] = useState(suspended?.body ?? saved?.body ?? '');
  const [notes, setNotes] = useState<Note[]>(suspended?.notes ?? saved?.notes ?? []);
  const [filePath, setFilePath] = useState(suspended?.path ?? snapshot.files[0]?.path ?? '');
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const [lineDraft, setLineDraft] = useState('');
  const [limit, setLimit] = useState(180);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const [number, head, base] = [opened.number, opened.head, opened.base];
  const stale = !snapshot.revision.open || !sameRevision(opened, snapshot.revision) || (saved && !sameRevision(opened, saved.revision));
  const locked = pending || Boolean(stale || saved?.submitting);
  const single = useCode<Snapshot>(api, sessionId, 'reviewSnapshot', {number, path: filePath}, {enabled: !!filePath});
  const file = single.data && sameRevision(single.data.revision, opened) ? single.data.file : null;
  const parsedDiff = useMemo(() => file ? buildReviewFileDiff(file.path, file.hunks) : null, [file]);
  const themeType = usePageScheme();
  const diffStyle = useStored(DIFF_STYLE_KEY, 'unified') === 'split' ? 'split' : 'unified';
  const [keyboard, setKeyboard] = useState<SelectedLineRange>();
  const diffElement = useRef<HTMLDivElement>(null);
  const inlineNotes = useMemo(() => notes.flatMap((note, i): LineComment[] => note.path === filePath ? [{
    id: String(i), createdAt: 0, path: note.path, startLine: firstLine(note), endLine: note.line,
    side: note.side === 'LEFT' ? 'deletions' : 'additions', body: note.body,
  }] : []), [notes, filePath]);
  const [jump, setJump] = useState<{file: GuideFile; note?: string} | null>(null);
  const staged = anchor && lineDraft.trim() ? {path: filePath, side: anchor.side, line: anchor.line,
    ...(anchor.startLine !== undefined ? {startLine: anchor.startLine} : {}), body: lineDraft.trim()} : undefined;
  const reviewNotes = staged ? [...notes, staged] : notes;
  const clearLine = () => {
    setAnchor(null);
    setLineDraft('');
    setKeyboard(undefined);
  };
  const stageLine = () => {
    if (staged) setNotes(reviewNotes);
    clearLine();
  };
  const openFile = (path: string) => {
    stageLine();
    setFilePath(path);
    setLimit(180);
    setJump(null);
  };
  const showGuideFile = (guideFile: GuideFile, note?: string) => {
    openFile(guideFile.path);
    setJump({file: guideFile, note});
  };
  useEffect(() => {
    if (!jump || file?.path !== jump.file.path) return;
    const marked = jump.file.anchor;
    if (marked) {
      const key = marked.side === 'LEFT' ? 'left' : 'right';
      const hunk = file.hunks.findIndex(group => group.lines.some(line => line[key] === marked.line));
      if (hunk >= 0) {
        setLimit(Math.max(180, file.hunks.slice(0, hunk + 1).reduce((sum, each) => sum + each.lines.length, 0)));
        setAnchor({side: marked.side, startLine: marked.startLine, line: marked.line, hunk});
        if (jump.note) setLineDraft(jump.note);
      }
    }
    const scheduled = requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(marked ? '.code-review-diff .code-line-comment--editor, .code-review-diff button[aria-pressed="true"]' : '.code-review-diff')?.scrollIntoView?.({block: 'nearest'});
      setJump(null);
    });
    return () => cancelAnimationFrame(scheduled);
  }, [jump, file]);
  const askInChat = (question: string) => {
    const prompt = [t('Help me answer this question about pull request #{1} at {2}.', number, head.slice(0, 7)), question].join('\n\n');
    try {
      host.chat.addDraft(prompt);
      return true;
    } catch (error) {
      setFailure(error);
      return false;
    }
  };
  const isOwn = opened.author?.toLowerCase() === opened.login.toLowerCase();
  const hasCompleteNotes = reviewNotes.every(note => note.body.trim());
  const canSave = hasCompleteNotes && (verdict === 'approve' || (verdict === 'requestChanges' ? body.trim() : body.trim() || reviewNotes.length));
  const edited = !saved || verdict !== saved.verdict || body !== saved.body || JSON.stringify(reviewNotes) !== JSON.stringify(saved.notes);
  const publishable = Boolean(saved && !stale && !pending && !edited);
  const choose = (event: MouseEvent<HTMLButtonElement>, hunk: number, side: Side, line: number) => {
    if (event.shiftKey && anchor?.hunk === hunk && anchor.side === side) {
      const start = anchor.startLine ?? anchor.line;
      setAnchor({side, hunk, startLine: Math.min(start, line), line: Math.max(start, line)});
    } else if (anchor?.side !== side || anchor.hunk !== hunk || anchor.line !== line) {
      stageLine();
      setAnchor({side, hunk, line});
    }
  };
  const selectLines = (selection: SelectedLineRange | null, viaKeyboard = false) => {
    if (!file || locked) return;
    if (!selection) { stageLine(); return; }
    const {side = 'additions', endSide = side, start, end} = selection;
    if (side !== endSide) return;
    const left = side === 'deletions';
    const key = left ? 'left' : 'right';
    const first = Math.min(start, end), last = Math.max(start, end);
    const hunk = file.hunks.findIndex(group => group.lines.some(row => row[key] === first) && group.lines.some(row => row[key] === last));
    if (hunk < 0) return;
    const reviewSide = left ? 'LEFT' : 'RIGHT';
    const overlaps = anchor && anchor.hunk === hunk && anchor.side === reviewSide && first <= anchor.line && last >= firstLine(anchor);
    if (!overlaps) stageLine();
    setAnchor({hunk, side: reviewSide, line: last, ...(first !== last ? {startLine: first} : {})});
    setKeyboard(viaKeyboard ? selection : undefined);
  };
  const reviewKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || locked || !file) return;
    if (event.key === 'Enter' && anchor) {
      event.preventDefault();
      diffElement.current?.querySelector<HTMLTextAreaElement>('.code-line-comment__input')?.focus();
      return;
    }
    if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    const left = event.key === 'ArrowLeft' || (event.key !== 'ArrowRight' && anchor?.side === 'LEFT');
    const field = left ? 'left' : 'right';
    const numbers = file.hunks.flatMap(hunk => hunk.lines.flatMap(row => row[field] ?? []));
    const current = numbers.indexOf(keyboard?.end ?? anchor?.line ?? -1);
    let index = current;
    if (event.key === 'ArrowDown') index++;
    if (event.key === 'ArrowUp') index--;
    const line = numbers[Math.max(0, Math.min(index, numbers.length - 1))];
    if (line !== undefined) selectLines({side: left ? 'deletions' : 'additions', start: event.shiftKey && anchor ? keyboard?.start ?? firstLine(anchor) : line, end: line}, true);
  };
  const draftComment = anchor && !locked ? {side: anchor.side === 'LEFT' ? 'deletions' as const : 'additions' as const,
    startLine: firstLine(anchor), endLine: anchor.line} : undefined;
  useEffect(() => {
    if (keyboard) diffElement.current?.querySelector('.code-line-comment--editor')?.scrollIntoView?.({block: 'nearest'});
  }, [keyboard]);
  const sendLineToChat = (text: string) => {
    if (!anchor) return;
    try {
      host.chat.addDraft([`${opened.repository.selector}#${number} · ${head.slice(0, 7)}`, `${filePath} · ${described(anchor)}`, text].join('\n\n'));
      if (body !== (saved?.body ?? '') || verdict !== (saved?.verdict ?? 'comment') || JSON.stringify(notes) !== JSON.stringify(saved?.notes ?? [])) {
        suspendedReviews.set(host.chat, {revision: opened, draftId: saved?.id, notes, body, verdict, path: filePath});
      }
      onClose();
      requestAnimationFrame(focusMainComposer);
    } catch (error) {
      setFailure(error);
    }
  };
  const editor = draftComment && <InlineCommentEditor key={`${filePath}:${draftComment.side}:${draftComment.endLine}`} path={filePath} {...draftComment}
    value={lineDraft} onBodyChange={setLineDraft} maxLength={COMMENT_CHARS} autoFocus={!keyboard}
    submitLabel={t('Add to PR review')} secondaryAction={{label: t('Send to chat'), onAction: sendLineToChat}}
    onSave={stageLine} onCancel={clearLine} />;
  const write = async (action: 'save' | 'publish' | 'discard') => {
    setPending(true);
    setFailure(null);
    try {
      const input = {number, action, ...(saved ? {draftId: saved.id} : {}), ...(action === 'save' ? {head, base, verdict, body, notes: reviewNotes} : {})};
      const result = await api.mutate<Draft | {url?: string}>('reviewDraft', input);
      if (action === 'save' && 'id' in result) {
        setSaved(result);
        setBody(result.body);
        setNotes(result.notes);
        clearLine();
      }
      else {
        if ('url' in result && result.url) host.openTab(result.url);
        onClose();
      }
      invalidateCode(sessionId, ['reviewSnapshot']);
    } catch (error) {
      setFailure(error);
      if (action === 'publish') {
        const current = await api.query<Snapshot>('reviewSnapshot', {number}).catch(() => null);
        if (current?.draft?.id === saved?.id) setSaved(current?.draft ?? null);
      }
    } finally {
      setPending(false);
    }
  };
  const remove = () => host.confirm({title: t('Discard review draft?'), description: saved?.submitting ? t('Aux will also remove its pending GitHub review if it is still open.') : t('This removes the saved review and its line comments.'), action: t('Discard')}, () => write('discard'));
  let remaining = limit;
  return (
    <Dialog className="code-review-dialog" title={t('Review pull request #{1}', number)} description={opened.title} isOpen width={720} canDismiss={!pending} onClose={onClose}
      error={failure ? codeError(failure) : undefined} footer={<>
        {saved ? <button type="button" className="kit-button kit-button--ghost" disabled={pending} onClick={remove}>{t('Discard draft')}</button> : null}
        <button type="button" className="kit-button kit-button--secondary" disabled={pending} onClick={onClose}>{t('Cancel')}</button>
        {edited ? <button type="button" className="kit-button kit-button--default" disabled={locked || !canSave} onClick={() => void write('save')}>{t('Save draft')}</button>
          : <button type="button" className="kit-button kit-button--default" disabled={!publishable} onClick={() => void write('publish')}>{t('Submit review')}</button>}
        {pending ? <CodeSpinner /> : null}
      </>}>
      <div className="code-form code-review-form">
        <div className="code-review-revision">
          <span><GitBranch size={14} strokeWidth={1.75} aria-hidden />{opened.repository.selector}</span>
          <span>@{opened.login}</span>
          <span title={head}><GitCommitHorizontal size={14} strokeWidth={1.75} aria-hidden /><code>{head.slice(0, 7)}</code></span>
        </div>
        {stale ? <p role="status">{t('The pull request or GitHub account changed. Discard this draft before reviewing the new revision.')}</p> : null}
        {!stale && <div className="code-review-tools">
          <PullRequestStack number={number} head={head} base={base} />
          <PullRequestGuide number={number} head={head} base={base} locked={locked} onOpen={showGuideFile} onQuestion={askInChat} />
        </div>}
        {saved?.submitting && !stale ? <p role="status">{t('Submit again to finish the same pending GitHub review.')}</p> : null}
        <label className="code-commit-message">
          <span>{t('Changed file')}</span>
          <Select label={t('Changed file')} value={filePath} placeholder={t('No changed files')}
            options={snapshot.files.map(({path}) => ({value: path, label: path}))}
            isDisabled={locked || !snapshot.files.length} onChange={openFile} />
        </label>
        {single.error ? <CodeEmpty>{codeError(single.error)}</CodeEmpty> : !file && filePath ? <LoadingRows /> : null}
        {file && parsedDiff ? <>
          <div className="code-review-diff__toolbar">
            <span className="code-muted">{t('Select lines to comment.')}</span>
            <button type="button" className="kit-button kit-button--outline kit-button--xs" aria-pressed={diffStyle === 'split'}
              onClick={() => setStored(DIFF_STYLE_KEY, diffStyle === 'split' ? 'unified' : 'split')}>
              <Columns2 size={14} strokeWidth={1.75} aria-hidden />{diffStyle === 'split' ? t('Unified view') : t('Split view')}
            </button>
          </div>
          <div className="code-review-diff" ref={diffElement} role="group" aria-label={t('File diff')} tabIndex={0}
            aria-description={t('Use the arrow keys to select a line or side, Shift to extend, and Enter to write a comment.')} onKeyDown={reviewKeys}>
            <Suspense fallback={<LoadingRows kind="source" label={t('Loading diff…')} />}>
              <DiffRenderer name={file.path} previous={file.path} fileDiff={parsedDiff} diffStyle={diffStyle} themeType={themeType}
                selectedLines={draftComment ? {side: draftComment.side, start: draftComment.startLine, end: draftComment.endLine} : null}
                comments={inlineNotes} draftComment={draftComment} renderDraft={() => editor} onSelection={locked ? undefined : selectLines}
                onUpdateComment={locked ? undefined : (id, body) => setNotes(current => current.map((note, i) => i === Number(id) ? {...note, body} : note))}
                onRemoveComment={locked ? undefined : id => setNotes(current => current.filter((_, i) => i !== Number(id)))} />
            </Suspense>
          </div>
        </> : file?.hunks.length ? (
          <>
          <p className="code-muted code-pr-target">{t('Click a line number. Shift-click to select a range.')}</p>
          <div className="code-review-diff" aria-label={t('File diff')} role="group">
            {file.hunks.map((hunk, hunkIndex) => {
              if (remaining <= 0) return null;
              const visible = hunk.lines.slice(0, remaining);
              remaining -= visible.length;
              return (
                <div key={hunkIndex}>
                  <div className="code-patch__line" data-kind="hunk">{hunk.header}</div>
                  {visible.map((line, index) => (
                    <div className="code-review-line" key={index} data-kind={line.text.startsWith('+') ? 'added' : line.text.startsWith('-') ? 'removed' : undefined}>
                      {(['LEFT', 'RIGHT'] as const).map(side => {
                        const at = side === 'LEFT' ? line.left : line.right;
                        return at === undefined ? <span key={side} /> : <button key={side} type="button" disabled={locked}
                          aria-label={described({side, line: at})} aria-pressed={fits(anchor, hunkIndex, side, at)}
                          onClick={event => choose(event, hunkIndex, side, at)}>{at}</button>;
                      })}
                      <span>{line.text}</span>
                    </div>
                  ))}
                </div>
              );
            })}
            {file.hunks.reduce((count, hunk) => count + hunk.lines.length, 0) > limit ? <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => setLimit(limit + 180)}>{t('Show more')}</button> : null}
          </div>
          </>
        ) : file ? <CodeEmpty>{t('This file has no reviewable diff.')}</CodeEmpty> : null}
        {filePath ? <ReviewActivityControls revision={opened} filePath={filePath} locked={locked} /> : null}
        {!parsedDiff && editor}
        {notes.map((note, index) => parsedDiff && note.path === filePath ? null : (
          <div className="code-commit-message" key={index}>
            <span className="code-form__row">
              <span>{note.path} · {described(note)}</span>
              <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs" aria-label={t('Remove line comment')} disabled={locked}
                onClick={() => setNotes(notes.filter((_, current) => current !== index))}><Trash2 size={14} strokeWidth={1.75} aria-hidden /></button>
            </span>
            <textarea className="kit-input" rows={2} maxLength={COMMENT_CHARS} disabled={locked} aria-label={`${note.path} · ${described(note)}`} value={note.body}
              onChange={event => setNotes(notes.map((item, current) => current === index ? {...item, body: event.target.value} : item))} />
          </div>
        ))}
        <label className="code-commit-message">
          <span>{t('Review verdict')}</span>
          <Select<Verdict> label={t('Review verdict')} value={verdict} isDisabled={locked} onChange={setVerdict}
            options={[
              {value: 'comment', label: t('Comment')},
              {value: 'approve', label: t('Approve'), isDisabled: isOwn},
              {value: 'requestChanges', label: t('Request changes'), isDisabled: isOwn},
            ]} />
        </label>
        <label className="code-commit-message">
          <span>{t('Review summary')}</span>
          <textarea className="kit-input" rows={3} maxLength={COMMENT_CHARS} disabled={locked} value={body} onChange={event => setBody(event.target.value)} />
        </label>
      </div>
    </Dialog>
  );
}

type Thread = {
  id: string; path: string; line: number | null; startLine?: number | null; diffSide: Side;
  isResolved: boolean; isOutdated: boolean; viewerCanReply: boolean; viewerCanResolve: boolean; viewerCanUnresolve: boolean;
  recent: {nodes: {id: string; body: string; author?: {login: string}; url: string}[]; totalCount: number};
};
type ReviewActivity = {revision: Revision; viewed: {path: string; viewerViewedState: string}[]; threads: Thread[]};
type ActivityInput =
  | {action: 'markViewed' | 'markUnviewed'; path: string}
  | {action: 'resolveThread' | 'reopenThread'; threadId: string}
  | {action: 'replyThread'; threadId: string; body: string};

function ReviewActivityControls({revision, filePath, locked}: {revision: Revision; filePath: string; locked: boolean}) {
  const {api, sessionId} = useCodeHost(), {number, head, base, login} = revision;
  const {data, error} = useCode<ReviewActivity>(api, sessionId, 'reviewActivity', {number}, {refetchOnFocus: true});
  const [updated, setUpdated] = useState<{before: ReviewActivity | undefined; result: ReviewActivity}>();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<unknown>();
  const latest = updated && updated.before === data ? updated.result : data;
  const current = latest?.revision.head === head && latest.revision.base === base && latest.revision.login.toLowerCase() === login.toLowerCase() ? latest : undefined;
  const viewed = current?.viewed.find(file => file.path === filePath);
  const threads = current?.threads.filter(thread => thread.path === filePath) ?? [];
  const willMark = viewed?.viewerViewedState !== 'VIEWED';
  const change = async (input: ActivityInput) => {
    if (locked || pending) return false;
    setPending(true);
    setFailure(undefined);
    try {
      await api.mutate('reviewOperation', {number, head, base, commandId: crypto.randomUUID(), ...input});
      const result = await api.query<ReviewActivity>('reviewActivity', {number}).catch(() => undefined);
      if (result) setUpdated({before: data, result});
      invalidateCode(sessionId, ['reviewActivity']);
      return true;
    } catch (error) {
      setFailure(error);
      invalidateCode(sessionId, ['reviewActivity']);
      return false;
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="code-form">
      {error || failure ? <p role="alert" className="code-muted">{codeError(error || failure)}</p> : null}
      {viewed ? (
        <div className="code-form__row">
          <span className="code-muted">{viewed.viewerViewedState === 'DISMISSED' ? t('Changed since you viewed it') : willMark ? t('Not viewed') : t('Viewed')}</span>
          <button className="kit-button kit-button--outline kit-button--sm" type="button" disabled={locked || pending}
            onClick={() => void change({action: willMark ? 'markViewed' : 'markUnviewed', path: filePath})}>
            {willMark ? t('Mark viewed') : t('Mark unviewed')}
          </button>
        </div>
      ) : null}
      {threads.length ? (
        <details className="code-review-discussion">
          <summary>{t('Review discussion ({1})', threads.length)}</summary>
          {threads.map(thread => <ReviewThread key={thread.id} thread={thread} locked={locked || pending} change={change} />)}
        </details>
      ) : null}
    </div>
  );
}

function ReviewThread({thread, locked, change}: {thread: Thread; locked: boolean; change(input: ActivityInput): Promise<boolean>}) {
  const [reply, setReply] = useState('');
  const at = thread.line !== null ? described({side: thread.diffSide, line: thread.line, startLine: thread.startLine ?? undefined}) : thread.path;
  return (
    <section className="code-form code-review-thread" aria-label={at}>
      <div className="code-form__row">
        <span>{at}{thread.isOutdated ? ` · ${t('Outdated')}` : ''}{thread.isResolved ? ` · ${t('Resolved')}` : ''}</span>
        {thread.isResolved ? thread.viewerCanUnresolve ? (
          <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={locked}
            onClick={() => void change({action: 'reopenThread', threadId: thread.id})}>{t('Reopen thread')}</button>
        ) : null : thread.viewerCanResolve ? (
          <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={locked}
            onClick={() => void change({action: 'resolveThread', threadId: thread.id})}>{t('Resolve thread')}</button>
        ) : null}
      </div>
      {thread.recent.nodes.map(comment => (
        <div className="code-review-comment" key={comment.id}>
          <a href={comment.url} target="_blank" rel="noreferrer">@{comment.author?.login ?? t('Unknown')}</a>
          <p>{comment.body}</p>
        </div>
      ))}
      {thread.viewerCanReply ? <>
        <textarea className="kit-input" rows={2} maxLength={COMMENT_CHARS} aria-label={t('Reply to thread')} value={reply} disabled={locked} onChange={event => setReply(event.target.value)} />
        <button type="button" className="kit-button kit-button--outline kit-button--sm code-review-reply" disabled={locked || !reply.trim()}
          onClick={() => void change({action: 'replyThread', threadId: thread.id, body: reply.trim()}).then(sent => { if (sent) setReply(''); })}>{t('Reply')}</button>
      </> : null}
    </section>
  );
}
