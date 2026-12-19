import {LoadingRows} from '../LoadingRows.tsx';
import {ChevronRight, MessageSquare} from 'lucide-react';
import type {SelectedLineRange} from '@pierre/diffs';
import {lazy, Suspense, useEffect, useMemo, useRef, useState} from 'react';
import {sha256, t} from '../../strings/t.ts';
import {codeError, firstChangedLine, reviewBody, type ChangedFileEntry, type DiffAgainst, type FileDiff, type StageHunkReply, type StagedFileEntry} from './code.ts';
import {invalidateCode, useCode} from './data.ts';
import {useNearView} from './hooks.ts';
import {attachToChat, CodeTextButton, LineCounts, PatchLines, useCodeHost} from './parts.tsx';
import {hitSide, MatchedSnippet, type DiffJump} from './DiffReviewTools.tsx';
import {codeExcerpt, lineRange} from './excerpt.ts';
import {addLineComment, removeLineComment, updateLineComment, useLineComments} from './LineComments.tsx';
import {usePageScheme} from './pierre-worker.ts';
import type {DraftLineComment} from './DiffRenderer.tsx';

/** Opens a file of the chat in the editor Open in… used last, at a line. */
export type OpenFile = ((path: string, line?: number) => void) & {label: string};

/** The diff renderer (@pierre/diffs), loaded with the first diff shown. */
const DiffRenderer = lazy(() => import('./DiffRenderer.tsx'));

type Staging = {canStage?: boolean; stagedInfo?: Pick<StagedFileEntry, 'staged' | 'unstaged'>};

/**
 * Two versions of a file, unified or split, on the workerized @pierre/diffs renderer: no file header,
 * sideways scrolling, shared scheme store, ref-counted virtualization for >200-line diffs, and inline line comments.
 */
function FileDiffView({
  diff,
  diffStyle,
  name,
  previous,
  cacheKey,
  scrollContainer,
  canStage,
  stagedInfo,
  jump,
}: {
  diff: FileDiff;
  diffStyle: 'unified' | 'split';
  name: string;
  previous: string;
  cacheKey: string;
  scrollContainer: HTMLElement | null;
  jump?: DiffJump;
} & Staging) {
  const themeType = usePageScheme();
  const {api, chat, sessionId, toast} = useCodeHost();
  const allComments = useLineComments(sessionId);
  const fileComments = useMemo(
    () => allComments.filter(comment => comment.path === name || comment.path === previous),
    [allComments, name, previous],
  );
  const [selection, setSelection] = useState<{diff: FileDiff; range: SelectedLineRange}>();
  const [draftComment, setDraftComment] = useState<DraftLineComment>();
  const [stagingBusy, setStagingBusy] = useState(false);
  const selected = selection?.diff === diff ? selection.range : undefined;
  const before = selected?.side === 'deletions';
  const mixed = !!selected?.endSide && selected.side !== selected.endSide;
  const content = before ? diff.before : diff.after;

  const selectedLines = () => {
    if (!selected || mixed || content === null) return undefined;
    const lines = content.replace(/\n$/, '').split('\n');
    const range = lineRange(selected.start, selected.end, lines.length);
    if (!range) return undefined;
    return {lines, range, side: (before ? 'deletions' : 'additions') as 'additions' | 'deletions'};
  };

  const copy = () => {
    const picked = selectedLines();
    if (!picked || content === null) return;
    const revision = (before ? diff.beforeRevision : diff.afterRevision) ?? `diff snapshot (SHA-256: ${sha256(content)})`;
    void attachToChat(chat, [codeExcerpt({path: before ? previous : name, revision, lines: picked.lines, range: picked.range})]);
  };

  const openComment = () => {
    const picked = selectedLines();
    if (!picked) return;
    const snippet = picked.lines.slice(picked.range.first - 1, picked.range.last).join('\n');
    setDraftComment({side: picked.side, startLine: picked.range.first, endLine: picked.range.last, snippet});
  };

  const stage = async (action: StageHunkReply['action'], target: {patch: string} | {hunkIndex: number} | {lineRange: {start: number; end: number}}) => {
    if (!canStage || stagingBusy) return;
    setStagingBusy(true);
    try {
      await api.mutate<StageHunkReply>('stageHunk', {path: name, action, ...target, commandId: crypto.randomUUID()});
      invalidateCode(sessionId, ['stagedFiles', 'commitPreview', 'status', 'changes', 'fileDiff']);
    } catch (error) {
      toast('error', codeError(error));
    } finally {
      setStagingBusy(false);
    }
  };
  const stageHunk = (action: StageHunkReply['action'], hunkIndex: number, body: string) => {
    const headerEnd = diff.diff.indexOf('\n@@ ');
    const target = headerEnd < 0 ? {hunkIndex} : {patch: diff.diff.slice(0, headerEnd + 1) + body};
    void stage(action, target);
  };
  const stageLines = (action: StageHunkReply['action']) => {
    const picked = selectedLines();
    if (picked) void stage(action, {lineRange: {start: picked.range.first, end: picked.range.last}});
  };

  return (
    <>
      {selected ? (
        <div className="code-diff__open">
          {mixed ? (
            <span className="code-muted">{t('Select lines on one side of the diff.')}</span>
          ) : content !== null ? (
            <>
              <CodeTextButton onClick={openComment}>{t('Add line comment')}</CodeTextButton>
              <CodeTextButton onClick={copy}>{t('Add selection to message')}</CodeTextButton>
              {canStage ? <button type="button" className="kit-button kit-button--ghost kit-button--xs"
                disabled={stagingBusy || stagedInfo?.unstaged === false} onClick={() => stageLines('stage')}>{t('Stage lines')}</button> : null}
              {canStage && stagedInfo?.staged ? <button type="button" className="kit-button kit-button--ghost kit-button--xs"
                disabled={stagingBusy} onClick={() => stageLines('unstage')}>{t('Unstage lines')}</button> : null}
            </>
          ) : null}
        </div>
      ) : null}
      <Suspense fallback={<PatchLines patch={diff.diff} />}>
        <DiffRenderer
          name={name}
          previous={previous}
          before={diff.before ?? ''}
          after={diff.after ?? ''}
          cacheKey={cacheKey}
          diffStyle={diffStyle}
          themeType={themeType}
          scrollContainer={scrollContainer}
          comments={fileComments}
          draftComment={draftComment}
          canStage={canStage}
          isStaged={Boolean(stagedInfo?.staged)}
          isUnstaged={stagedInfo?.unstaged ?? true}
          stagingBusy={stagingBusy}
          onStageHunk={canStage ? stageHunk : undefined}
          {...(jump ? {jump} : {})}
          onSelection={range => setSelection(range ? {diff, range} : undefined)}
          onSaveDraft={body => {
            if (!draftComment) return;
            addLineComment(sessionId, {
              path: draftComment.side === 'deletions' ? previous : name,
              side: draftComment.side,
              startLine: draftComment.startLine,
              endLine: draftComment.endLine,
              ...(draftComment.snippet ? {snippet: draftComment.snippet} : {}),
              body,
            });
            setDraftComment(undefined);
            setSelection(undefined);
          }}
          onCancelDraft={() => setDraftComment(undefined)}
          onUpdateComment={(id, body) => updateLineComment(sessionId, id, body)}
          onRemoveComment={id => removeLineComment(sessionId, id)}
        />
      </Suspense>
    </>
  );
}

export function ChangedFile({
  file,
  against = 'turn',
  commit,
  jump,
  revealSeq,
  diffStyle,
  openIn,
  edit,
  canStage,
  stagedInfo,
}: {
  file: ChangedFileEntry;
  against?: DiffAgainst;
  commit?: string;
  jump?: DiffJump;
  revealSeq?: number;
  diffStyle: 'unified' | 'split';
  openIn: OpenFile | undefined;
  /** Opens the file in the Files editor, at a line. */
  edit?: (path: string, line?: number) => void;
} & Staging) {
  const {api, sessionId} = useCodeHost();
  const [isOpen, setOpen] = useState(!!jump || !!revealSeq);
  const rowRef = useRef<HTMLButtonElement>(null);
  const match = useRef<HTMLDivElement>(null);
  useEffect(() => { if (jump) setOpen(true); }, [jump]);
  useEffect(() => {
    if (!revealSeq) return;
    setOpen(true);
    requestAnimationFrame(() => rowRef.current?.scrollIntoView?.({block: 'nearest'}));
  }, [revealSeq]);
  const [isForced, setForced] = useState(false);
  const [bodyElement, setBodyElement] = useState<HTMLDivElement | null>(null);
  const isNear = useNearView(isOpen ? bodyElement : null);
  const allComments = useLineComments(sessionId);
  const commentCount = useMemo(
    () => allComments.filter(comment => comment.path === file.path || (file.from && comment.path === file.from)).length,
    [allComments, file.path, file.from],
  );
  const changedLines = (file.added ?? 0) + (file.removed ?? 0);
  const body = reviewBody({open: isOpen, changedLines, forced: isForced || !!jump, near: isNear || !!jump || !!revealSeq});
  const {data, error} = useCode<FileDiff>(
    api,
    sessionId,
    'fileDiff',
    {path: file.path, ...(file.from ? {previous: file.from} : {}), against, includeRevisions: true, ...(commit ? {commit} : {})},
    {enabled: body === 'mounted', staleTime: 2_000},
  );
  const matchedText = jump?.side === 'deletions' ? data?.before : data?.after;
  const matchedLine = jump && matchedText?.split('\n')[jump.line - 1];
  const matchChanged = jump && typeof matchedText === 'string' && (matchedLine === undefined || sha256(matchedLine) !== jump.digest);
  const name = file.path.split('/').pop()!;
  const folder = file.path.slice(0, -name.length).replace(/\/$/, '');
  const isRendered = data && !data.binary && (data.before !== null && data.after !== null || file.status === 'added' && data.after !== null || file.status === 'deleted' && data.before !== null);
  const inlineJump = jump && isRendered && typeof matchedText === 'string' && !matchChanged ? jump : undefined;
  const excerpt = jump && (error || data && !inlineJump);
  useEffect(() => {
    if (!excerpt || !isOpen || !match.current) return;
    match.current.scrollIntoView?.({block: 'center'});
    match.current.focus({preventScroll: true});
  }, [excerpt, jump, isOpen]);
  const note = (text: string) => <div className="code-diff__note">{text}</div>;
  return (
    <>
      <button ref={rowRef} type="button" className="code-row" aria-expanded={isOpen} title={file.path} onClick={() => setOpen(value => !value)}>
        <ChevronRight className="code-chevron" data-open={isOpen || undefined} size={14} strokeWidth={1.75} aria-hidden />
        <span className="code-row__name">
          <span data-deleted={file.status === 'deleted' || undefined}>{name}</span>
          {folder ? <span className="code-muted">{` ${folder}`}</span> : null}
        </span>
        {commentCount > 0 ? (
          <span className="code-tree__comments code-tabular" title={t('Comments')}>
            <MessageSquare size={11} strokeWidth={1.75} aria-hidden />
            {commentCount}
          </span>
        ) : null}
        {file.status === 'added' && file.added === null ? <span className="code-muted">{t('New')}</span> : null}
        {stagedInfo?.staged ? <span className="code-staged">{t('Staged')}</span> : null}
        <LineCounts added={file.added} removed={file.removed} />
      </button>
      {isOpen ? (
        <div ref={setBodyElement} className="code-well code-diff">
          {/* Open the file where it changes, in the editor Open in… used last. */}
          {(openIn || edit) && file.status !== 'deleted' ? (
            <div className="code-diff__open">
              {edit ? (
                <CodeTextButton onClick={() => edit(file.path, jump?.side === 'additions' && !matchChanged ? jump.line : firstChangedLine(data?.diff))}>
                  {t('Edit')}
                </CodeTextButton>
              ) : null}
              {openIn ? (
                <CodeTextButton onClick={() => openIn(file.path, jump?.side === 'additions' && !matchChanged ? jump.line : firstChangedLine(data?.diff))}>
                  {t('Open in {1}', openIn.label)}
                </CodeTextButton>
              ) : null}
            </div>
          ) : null}
          {jump && excerpt ? (
            <div ref={match} className="code-diff__search-hit" tabIndex={-1}>
              <span>{hitSide(jump)} · {t('Line {1}', jump.line)}</span>
              {matchChanged ? <span>{t('The file changed. Search the diff again.')}</span> : <pre><MatchedSnippet text={jump.snippet} query={jump.query} /></pre>}
            </div>
          ) : null}
          {body === 'too-large' ? (
            <div className="code-diff__guard">
              <span>{t('This diff has {1} changed lines.', changedLines)}</span>
              <CodeTextButton onClick={() => setForced(true)}>{t('Show diff')}</CodeTextButton>
            </div>
          ) : null}
          {body !== 'mounted'
            ? null
            : error
              ? note(codeError(error))
              : !data
                ? <LoadingRows kind="source" />
                : isRendered
                  ? (
                    <FileDiffView
                      diff={data}
                      diffStyle={diffStyle}
                      name={file.path}
                      previous={file.from ?? file.path}
                      cacheKey={`${sessionId}:${commit ?? against}:${file.path}:${data.beforeRevision ?? ''}:${data.afterRevision ?? ''}`}
                      scrollContainer={bodyElement}
                      canStage={canStage}
                      stagedInfo={stagedInfo}
                      {...(inlineJump ? {jump: inlineJump} : {})}
                    />
                  )
                  : data.binary
                    ? note(t('Binary file not shown.'))
                    : <PatchLines patch={data.diff} />}
        </div>
      ) : null}
    </>
  );
}
