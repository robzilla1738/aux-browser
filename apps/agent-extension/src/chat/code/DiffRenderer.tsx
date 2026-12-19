// The diff renderer (@pierre/diffs) for one changed file: off-main-thread WorkerPoolManager (dual word-line / plain
// pools), ref-counted Virtualizer for diffs over 200 lines, search jump expansion, and inline line-comment annotations.
import {getFiletypeFromFileName, parseDiffFromFile, type DiffLineAnnotation, type FileDiffMetadata, type Hunk, type SelectedLineRange, type SupportedLanguages} from '@pierre/diffs';
import {FileDiff, VirtualizerContext, WorkerPoolContext} from '@pierre/diffs/react';
import {useEffect, useMemo, useRef, type ReactNode} from 'react';
import {t} from '../../strings/t.ts';
import {hitSide, MatchedSnippet, type DiffJump} from './DiffReviewTools.tsx';
import {diffLanguage} from './languages.ts';
import {InlineCommentCard, InlineCommentEditor, type LineComment} from './LineComments.tsx';
import {shouldVirtualizeDiff, useDiffVirtualizer} from './pierre-virtualizer.ts';
import {selectDiffPoolMode, usePierreWorkerPool} from './pierre-worker.ts';
import type {StageHunkReply} from './code.ts';

export type DraftLineComment = {
  side: 'additions' | 'deletions';
  startLine: number;
  endLine: number;
  snippet?: string;
};

type Props = {
  name: string;
  previous: string;
  diffStyle: 'unified' | 'split';
  themeType: 'light' | 'dark' | 'system';
  scrollContainer?: HTMLElement | null;
  jump?: DiffJump;
  comments?: readonly LineComment[];
  draftComment?: DraftLineComment | undefined;
  renderDraft?(draft: DraftLineComment): ReactNode;
  canStage?: boolean;
  isStaged?: boolean;
  isUnstaged?: boolean;
  stagingBusy?: boolean;
  onStageHunk?(action: StageHunkReply['action'], hunkIndex: number, body: string): void;
  selectedLines?: SelectedLineRange | null;
  onSelection?(range: SelectedLineRange | null): void;
  onSaveDraft?(body: string): void;
  onCancelDraft?(): void;
  onUpdateComment?(id: string, body: string): void;
  onRemoveComment?(id: string): void;
} & (
  | {fileDiff: FileDiffMetadata; before?: never; after?: never; cacheKey?: never}
  | {fileDiff?: undefined; before: string; after: string; cacheKey: string}
);

type AnnotationData =
  | {kind: 'search'; jump: DiffJump}
  | {kind: 'comment'; comment: LineComment}
  | {kind: 'draft'; draft: DraftLineComment};

const file = (name: string, contents: string, cacheKey: string) => ({
  name,
  contents,
  cacheKey,
  lang: diffLanguage(getFiletypeFromFileName(name)) as SupportedLanguages,
});

const MAX_EXPANSION = 240;
type Expansion = {index: number; direction: 'up' | 'down'; count: number};

/** A displayed turn or working-tree hunk can have a different index in Git's staged or unstaged diff. */
function hunkPatchBody(diff: FileDiffMetadata, hunk: Hunk, header: string): string {
  const body = [header + '\n'];
  const append = (prefix: string, lines: string[], start: number, count: number) => {
    for (const line of lines.slice(start, start + count)) {
      body.push(prefix, line);
      if (!line.endsWith('\n')) body.push('\n\\ No newline at end of file\n');
    }
  };
  for (const span of hunk.hunkContent) {
    if (span.type === 'context') append(' ', diff.additionLines, span.additionLineIndex, span.lines);
    else {
      append('-', diff.deletionLines, span.deletionLineIndex, span.deletions);
      append('+', diff.additionLines, span.additionLineIndex, span.additions);
    }
  }
  return body.join('');
}

/** A nearby match in folded context has one hunk to expand. Very distant matches get an excerpt without unfolding thousands of lines. */
function expansionOf(hunks: readonly Hunk[], {line, side}: DiffJump): Expansion | 'visible' | undefined {
  const candidates: Expansion[] = [];
  let previousEnd = 0;
  for (const [index, hunk] of hunks.entries()) {
    const start = side === 'deletions' ? hunk.deletionStart : hunk.additionStart;
    const lines = side === 'deletions' ? hunk.deletionCount : hunk.additionCount;
    const first = lines ? start : start + 1;
    if (line >= first && line < first + lines) return 'visible';
    if (line > previousEnd && line < first) {
      candidates.push({index, direction: 'down', count: first - line + 2});
      if (index > 0) candidates.push({index, direction: 'up', count: line - previousEnd + 2});
      break;
    }
    previousEnd = first + lines - 1;
  }
  if (!candidates.length && hunks.length && line > previousEnd) candidates.push({index: hunks.length, direction: 'up', count: line - previousEnd + 2});
  const nearest = candidates.sort((a, b) => a.count - b.count)[0];
  return nearest && nearest.count <= MAX_EXPANSION ? nearest : undefined;
}

export default function DiffRenderer({
  name,
  previous,
  fileDiff,
  before,
  after,
  cacheKey,
  diffStyle,
  themeType,
  scrollContainer,
  jump,
  comments,
  draftComment,
  renderDraft,
  canStage = true,
  isStaged,
  isUnstaged = true,
  stagingBusy,
  onStageHunk,
  selectedLines,
  onSelection,
  onSaveDraft,
  onCancelDraft,
  onUpdateComment,
  onRemoveComment,
}: Props) {
  const diff = useMemo(
    () => fileDiff ?? parseDiffFromFile(file(previous, before, `${cacheKey}:before`), file(name, after, `${cacheKey}:after`)),
    [fileDiff, name, previous, before, after, cacheKey],
  );
  const poolMode = useMemo(() => selectDiffPoolMode(diff), [diff]);
  const pool = usePierreWorkerPool(poolMode);
  const virtualized = useMemo(() => shouldVirtualizeDiff(diff), [diff]);
  const virtualizer = useDiffVirtualizer(scrollContainer, virtualized);
  const expansion = jump && expansionOf(diff.hunks, jump);
  const requested = useRef<{jump: DiffJump; expanded: boolean; shown: boolean}>(undefined);
  const scheduled = useRef<{jump: DiffJump; frame: number}>(undefined);
  const excerpt = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!jump || expansion || !excerpt.current) return;
    excerpt.current.scrollIntoView?.({block: 'center'});
    excerpt.current.focus({preventScroll: true});
  }, [jump, expansion]);

  useEffect(() => () => {
    if (scheduled.current && scheduled.current.jump === jump) cancelAnimationFrame(scheduled.current.frame);
  }, [jump]);

  const location = jump ? `${hitSide(jump)} · ${t('Line {1}', jump.line)}` : '';

  const lineAnnotations = useMemo<DiffLineAnnotation<AnnotationData>[] | undefined>(() => {
    const items: DiffLineAnnotation<AnnotationData>[] = [];
    if (jump && expansion) {
      items.push({side: jump.side, lineNumber: jump.line, metadata: {kind: 'search', jump}});
    }
    for (const comment of comments ?? []) {
      const side = comment.side === 'deletions' ? 'deletions' : 'additions';
      items.push({side, lineNumber: comment.endLine, metadata: {kind: 'comment', comment}});
    }
    if (draftComment) {
      items.push({side: draftComment.side, lineNumber: draftComment.endLine, metadata: {kind: 'draft', draft: draftComment}});
    }
    return items.length ? items : undefined;
  }, [jump, expansion, comments, draftComment]);

  const renderAnnotation = (annotation: DiffLineAnnotation<AnnotationData>): ReactNode => {
    const data = annotation.metadata;
    if (!data) return null;
    if (data.kind === 'search') {
      return (
        <div className="code-diff__search-hit" data-diff-match={data.jump.request} tabIndex={-1}>
          <span>{location}</span>
          <pre><MatchedSnippet text={data.jump.snippet} query={data.jump.query} /></pre>
        </div>
      );
    }
    if (data.kind === 'comment') {
      return (
        <InlineCommentCard
          comment={data.comment}
          onUpdate={onUpdateComment}
          onRemove={onRemoveComment}
        />
      );
    }
    if (renderDraft) return renderDraft(data.draft);
    return (
      <InlineCommentEditor
        path={data.draft.side === 'deletions' ? previous : name}
        startLine={data.draft.startLine}
        endLine={data.draft.endLine}
        side={data.draft.side}
        onSave={body => onSaveDraft?.(body)}
        onCancel={() => onCancelDraft?.()}
      />
    );
  };

  const lineDiffType = poolMode === 'word-line' ? 'word-line' : 'none';

  return (
    <WorkerPoolContext.Provider value={pool}>
      <VirtualizerContext.Provider value={virtualizer}>
        {canStage && onStageHunk && diff.hunks.length > 0 && (isStaged || isUnstaged) ? (
          <div className="code-diff__hunks" aria-label={t('Diff hunks')} role="group">
            {diff.hunks.map((hunk, index) => {
              const label = `@@ -${hunk.deletionStart},${hunk.deletionCount} +${hunk.additionStart},${hunk.additionCount} @@`;
              return (
                <div key={index} className="code-diff__hunk" role="group" aria-label={label}>
                  {diff.hunks.length > 1 ? <code dir="ltr">{label}</code> : null}
                  {isUnstaged ? <button className="kit-button kit-button--ghost kit-button--xs" type="button" disabled={stagingBusy}
                    onClick={() => onStageHunk('stage', index, hunkPatchBody(diff, hunk, label))}>{t('Stage hunk')}</button> : null}
                  {isStaged ? <button className="kit-button kit-button--ghost kit-button--xs" type="button" disabled={stagingBusy}
                    onClick={() => onStageHunk('unstage', index, hunkPatchBody(diff, hunk, label))}>{t('Unstage hunk')}</button> : null}
                </div>
              );
            })}
          </div>
        ) : null}
        {jump && !expansion ? (
          <div className="code-diff__search-hit" ref={excerpt} tabIndex={-1}>
            <span>{location}</span>
            <pre><MatchedSnippet text={jump.snippet} query={jump.query} /></pre>
          </div>
        ) : null}
        <FileDiff<AnnotationData>
          className="code-diff__renderer"
          fileDiff={diff}
          selectedLines={selectedLines}
          {...(lineAnnotations ? {lineAnnotations, renderAnnotation} : {})}
          options={{
            diffStyle,
            diffIndicators: 'classic',
            lineDiffType,
            theme: {light: 'github-light', dark: 'github-dark'},
            disableFileHeader: true,
            overflow: 'scroll',
            themeType,
            ...(onSelection ? {enableLineSelection: true, onLineSelectionEnd: onSelection} : {}),
            ...(jump && expansion ? {
              onPostRender(node, instance, phase) {
                if (phase === 'unmount') return;
                if (requested.current?.jump !== jump) requested.current = {jump, expanded: false, shown: false};
                const current = requested.current;
                if (current.shown) return;
                if (scheduled.current) cancelAnimationFrame(scheduled.current.frame);
                const frame = requestAnimationFrame(() => {
                  if (requested.current !== current || !node.isConnected) return;
                  const match = node.querySelector<HTMLElement>(`[data-diff-match="${jump.request}"]`);
                  if (match?.getClientRects().length) {
                    current.shown = true;
                    match.scrollIntoView({block: 'center'});
                    match.focus({preventScroll: true});
                  } else if (expansion !== 'visible' && !current.expanded) {
                    current.expanded = true;
                    instance.expandHunk(expansion.index, expansion.direction, expansion.count);
                  }
                });
                scheduled.current = {jump, frame};
              },
            } : {}),
          }}
        />
      </VirtualizerContext.Provider>
    </WorkerPoolContext.Provider>
  );
}
