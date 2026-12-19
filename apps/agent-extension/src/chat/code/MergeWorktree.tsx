// Merge a worktree into its base, inline in the Code card or a Worktrees row: by a merge commit,
// one squashed commit or a rebase, then remove the worktree if the person keeps that on. What blocks it is said plainly,
// a conflict changes nothing and names its files, and a finished merge closes the panel and says so in a toast, as the
// Code card says a stacked merge, whose Undo works while nothing else moved the base.
import {GitMerge, X} from 'lucide-react';
import {useEffect, useId, useRef, useState, type KeyboardEvent} from 'react';
import {moveBetweenRadios, Switch} from '../../settings/kit/Kit.tsx';
import {t} from '../../strings/t.ts';
import {buildConflictResolutionPrompt, codeError, type ConflictFile, type ConflictsReply} from './code.ts';
import {invalidateCode, isRefusal, useCode} from './data.ts';
import type {OpenFile} from './ChangedFile.tsx';
import {CodeIconButton, CodeSpinner, focusMainComposer, useCodeHost} from './parts.tsx';

export type Strategy = 'merge' | 'squash' | 'rebase';
type Blocked = {reason: 'dirty'; checkout: string; count: number; files: string[]} | {reason: 'busy'; checkout: string; operation: 'merge' | 'rebase' | 'cherry-pick'}
  | {reason: 'running'} | {reason: 'git'; checkout: string | null; message: string};
export type MergePlan = {worktree: string; branch: string; base: string; main: string; checkout: string | null; own: boolean; ahead: number; behind: number;
  changes: number; blocked: Blocked | null; locked: boolean; removeAfter: boolean};
type MergeResult = {status: 'merged' | 'up-to-date'; strategy: Strategy; base: string; branch: string; removed: boolean; moved: string | null; undo: string | null}
  | {status: 'conflict'; files: string[]} | {status: 'blocked'; blocked: Blocked};
type DoneResult = Extract<MergeResult, {status: 'merged' | 'up-to-date'}>;

const STRATEGIES: readonly Strategy[] = ['merge', 'squash', 'rebase'];
const STRATEGY_WORDS: Record<Strategy, string> = {merge: t('Merge'), squash: t('Squash'), rebase: t('Rebase')};
const SHOWN_FILES = 6;
const home = (folder: string) => folder.replace(/^\/Users\/[^/]+/, '~');

/** One request with a command id, asked once more with the same id when its answer is lost on the way. */
function once<Reply>(send: (commandId: string) => Promise<Reply>): Promise<Reply> {
  const commandId = crypto.randomUUID();
  return send(commandId).catch(error => (isRefusal(error) ? Promise.reject(error) : new Promise(resolve => setTimeout(resolve, 1_000)).then(() => send(commandId))));
}

/** What a finished merge did, in one line. */
function doneLine(result: DoneResult): string {
  const merged = result.status === 'up-to-date' ? t('Nothing to bring in: {1} already has everything here.', result.base) : t('Merged into {1}.', result.base);
  return result.removed ? `${merged} ${result.moved ? t('The worktree is gone and this chat works in {1} again.', home(result.moved)) : t('The worktree is gone.')}` : merged;
}

function strategyLine(strategy: Strategy, base: string): string {
  if (strategy === 'squash') return t('Puts every commit into one on {1}.', base);
  if (strategy === 'rebase') return t('Replays each commit on top of {1}, without a merge commit.', base);
  return t('Keeps each commit and adds a merge commit to {1}.', base);
}

function blockedLine(blocked: Blocked, base: string): string {
  if (blocked.reason === 'dirty') return t('Can’t merge into {1}: it has changes that aren’t committed in {2}. Commit or stash them there, then merge.', base, home(blocked.checkout));
  if (blocked.reason === 'busy') return {merge: t('A merge is in progress in {1}. Finish it there first.', home(blocked.checkout)),
    rebase: t('A rebase is in progress in {1}. Finish it there first.', home(blocked.checkout)),
    'cherry-pick': t('A cherry-pick is in progress in {1}. Finish it there first.', home(blocked.checkout))}[blocked.operation];
  if (blocked.reason === 'running') return t('The agent is working in this worktree. Stop it first.');
  return blocked.message;
}

/** The files, each opening in Files when the card has it (`onOpenFile`), and in the chosen editor beside that. */
export function FileList({files, openFile, onOpenFile}: {files: readonly (string | ConflictFile)[]; openFile?: OpenFile | undefined; onOpenFile?: ((path: string) => void) | undefined}) {
  return (
    <ul className="code-merge__files">
      {files.map(file => {
        const path = typeof file === 'string' ? file : file.path;
        return <li key={path}>
          <div className="code-merge__file">
            {onOpenFile ? <button type="button" className="code-merge__path code-merge__path--open" title={t('Open {1} in Files', path)} onClick={() => onOpenFile(path)}>{path}</button>
              : <span className="code-merge__path" title={path}>{path}</span>}
            {typeof file !== 'string' ? <span className="code-muted">{file.conflictMarkers
              ? (file.conflictMarkers === 1 ? t('1 conflict') : t('{1} conflicts', file.conflictMarkers))
              : t('No conflict markers')}</span> : null}
            {openFile ? <button type="button" className="kit-button kit-button--ghost kit-button--xs" onClick={() => openFile(path)}>{t('Open in {1}', openFile.label)}</button> : null}
          </div>
          {typeof file !== 'string' && file.preview ? <details className="code-conflict-preview">
            <summary aria-label={t('Conflict preview for {1}', path)}>{t('Conflict preview')}</summary>
            <pre>{file.preview}</pre>
          </details> : null}
        </li>;
      })}
    </ul>
  );
}

export function ResolveConflictsButton({prompt, onDraft, disabled}: {prompt: string; onDraft?(): void; disabled?: boolean}) {
  const {chat, toast} = useCodeHost();
  return <button type="button" className="kit-button kit-button--default kit-button--sm" disabled={disabled} onClick={() => {
    try {
      chat.addDraft(prompt);
    } catch (error) {
      toast('error', codeError(error));
      return;
    }
    onDraft?.();
    requestAnimationFrame(focusMainComposer);
  }}>{t('Ask agent to resolve conflicts')}</button>;
}

/** The merge panel for the worktree at `worktree` (the chat's own when none). `onCommit` opens the card's commit dialog,
 * offered when the chat's own worktree has work that isn't committed; a conflicting file opens in Files (`onOpenFile`)
 * or the chosen editor (`openFile`). */
export function MergeWorktree({worktree, onClose, onDraft, onCommit, openFile, onOpenFile}: {worktree?: string; onClose(): void; onDraft?(): void; onCommit?: () => void;
  openFile?: OpenFile | undefined; onOpenFile?: ((path: string) => void) | undefined}) {
  const {api, sessionId, toast} = useCodeHost();
  const input = worktree ? {worktree} : {};
  const plan = useCode<MergePlan>(api, sessionId, 'mergeWorktreePlan', input, {staleTime: 5_000, refetchOnFocus: true});
  const [strategy, setStrategy] = useState<Strategy>('merge');
  const [message, setMessage] = useState<string | null>(null);
  const [isWriting, setWriting] = useState(false);
  const [remove, setRemove] = useState<boolean | null>(null);
  const [isPending, setPending] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const [conflict, setConflict] = useState<string[] | null>(null);
  const {data: conflictsData} = useCode<ConflictsReply>(api, sessionId, 'conflicts', input, {enabled: !!conflict});
  const asked = useRef(false);
  const titleId = useId(), panel = useRef<HTMLElement>(null);
  const data = plan.data;
  const removes = remove ?? data?.removeAfter ?? true;

  // Focus comes to the panel as it opens and goes back to where it was as it closes.
  useEffect(() => {
    const previous = document.activeElement;
    panel.current?.focus();
    return () => void (previous instanceof HTMLElement && previous.isConnected && previous.focus());
  }, []);
  // The squash message is written once, as the commit dialog writes one, the first time Squash is chosen.
  useEffect(() => {
    if (strategy !== 'squash' || asked.current || !data?.ahead) return;
    asked.current = true;
    setWriting(true);
    api.mutate<{message: string}>('mergeWorktreeMessage', input).then(
      reply => setMessage(current => current ?? reply.message),
      error => setFailure(error),
    ).finally(() => setWriting(false));
  }, [strategy, data?.ahead]);

  const merge = async (andRemove: boolean) => {
    if (!data || isPending) return;
    setPending(true);
    setFailure(null);
    try {
      const result = await once(commandId => api.mutate<MergeResult>('mergeWorktree', {...input, strategy, remove: andRemove && !data.locked, commandId,
        ...(strategy === 'squash' && message?.trim() ? {message: message.trim()} : {})}));
      invalidateCode(sessionId);
      if (result.status === 'conflict') setConflict(result.files);
      else if (result.status === 'blocked') invalidateCode(sessionId, ['mergeWorktreePlan']);
      else {
        // Done: the panel closes and the toast is the one report, with the one Undo.
        const undo = result.undo;
        toast('success', doneLine(result), undo ? {label: t('Undo'), run: () => void undoMerge(undo, result.base)} : undefined);
        onClose();
      }
    } catch (error) {
      setFailure(error);
    } finally {
      setPending(false);
    }
  };
  /** Undoes a finished merge from its toast; the panel is closed by then, so the answer is a toast too. */
  const undoMerge = (id: string, mergedInto: string) => once(commandId => api.mutate('undoMergeWorktree', {undo: id, commandId})).then(
    () => (invalidateCode(sessionId), toast('success', t('Merge undone: {1} is back where it was.', mergedInto))),
    error => toast('error', codeError(error)),
  );
  const close = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && !isPending) (event.stopPropagation(), onClose());
  };

  const base = data?.base ?? '';
  const title = data ? t('Merge {1} into {2}', data.branch, data.base) : t('Merge into base');
  let body;
  if (plan.error && !data) body = <p className="code-merge__line" role="alert" data-error>{codeError(plan.error)}</p>;
  else if (!data) body = <p className="code-merge__line code-muted"><CodeSpinner />{t('Loading…')}</p>;
  else if (conflict) {
    // Git may already have aborted the attempted merge, leaving no active operation to inspect.
    const activeConflict = conflictsData?.hasConflicts ? conflictsData : undefined;
    const details = new Map(activeConflict?.files.map(file => [file.path, file]));
    const prompt = activeConflict?.prompt || buildConflictResolutionPrompt({operation: strategy === 'rebase' ? 'rebase' : 'worktree-merge',
      branch: data.branch, base, worktree: data.worktree, files: conflict});
    body = (
      <>
        <p className="code-merge__line">{t('These files conflict with {1}. Nothing was changed.', base)}</p>
        <FileList files={conflict.map(path => details.get(path) ?? path)} openFile={openFile} onOpenFile={onOpenFile} />
        <div className="code-merge__actions">
          <button type="button" className="kit-button kit-button--secondary kit-button--sm" onClick={() => (setConflict(null), invalidateCode(sessionId, ['mergeWorktreePlan']))}>{t('Back')}</button>
          <ResolveConflictsButton prompt={prompt} onDraft={onDraft ?? onClose} disabled={isPending} />
        </div>
      </>
    );
  } else if (data.blocked) {
    body = (
      <>
        <p className="code-merge__line">{blockedLine(data.blocked, base)}</p>
        {data.blocked.reason === 'dirty' ? <>
          <FileList files={data.blocked.files.slice(0, SHOWN_FILES)} />
          {data.blocked.files.length > SHOWN_FILES ? <span className="code-muted">{t('and {1} more', data.blocked.files.length - SHOWN_FILES)}</span> : null}
        </> : null}
        <div className="code-merge__actions">
          <button type="button" className="kit-button kit-button--default kit-button--sm" onClick={() => invalidateCode(sessionId, ['mergeWorktreePlan'])}>{t('Check again')}</button>
        </div>
      </>
    );
  } else if (data.changes) {
    body = (
      <>
        <p className="code-merge__line">{t('This worktree has {1} changes that aren’t committed. Commit them first, so they go with it.', data.changes)}</p>
        <div className="code-merge__actions">
          {data.own && onCommit ? <button type="button" className="kit-button kit-button--default kit-button--sm" onClick={onCommit}>{t('Commit changes…')}</button>
            : <button type="button" className="kit-button kit-button--default kit-button--sm" onClick={() => invalidateCode(sessionId, ['mergeWorktreePlan'])}>{t('Check again')}</button>}
        </div>
      </>
    );
  } else {
    const isEmpty = data.ahead === 0;
    body = (
      <>
        <p className="code-merge__line code-muted">
          {isEmpty ? t('Nothing to bring in: {1} already has everything here.', base) : data.ahead === 1 ? t('1 commit to bring in.') : t('{1} commits to bring in.', data.ahead)}
          {!isEmpty && data.behind ? ` ${data.behind === 1 ? t('1 new commit on {1} since.', base) : t('{1} new commits on {2} since.', data.behind, base)}` : ''}
        </p>
        {isEmpty ? null : <>
          <div className="code-merge__segment" role="radiogroup" aria-label={t('How to merge')}
            onKeyDown={event => moveBetweenRadios(event, STRATEGIES, strategy, setStrategy)}>
            {STRATEGIES.map(each => (
              <button key={each} type="button" role="radio" aria-checked={strategy === each} tabIndex={strategy === each ? 0 : -1} disabled={isPending}
                className="code-merge__segment-button" onClick={() => setStrategy(each)}>{STRATEGY_WORDS[each]}</button>
            ))}
          </div>
          <p className="code-merge__line code-muted">{strategyLine(strategy, base)}</p>
          {strategy === 'squash' ? (
            <label className="code-merge__message">
              <span className="code-muted">{t('Commit message')}</span>
              <textarea className="kit-input" rows={3} value={message ?? ''} placeholder={isWriting ? t('Writing…') : undefined} disabled={isPending}
                onChange={event => setMessage(event.target.value)} />
            </label>
          ) : null}
        </>}
        {isEmpty || data.locked ? null : <label className="code-merge__switch">
          <span>{t('Remove worktree after')}</span>
          <Switch label={t('Remove worktree after')} isOn={removes} isDisabled={isPending} onChange={setRemove} />
        </label>}
        {isEmpty && data.locked ? null : <div className="code-merge__actions">
          <button type="button" className="kit-button kit-button--default kit-button--sm code-merge__go" disabled={isPending || (strategy === 'squash' && !isEmpty && isWriting)}
            data-pending={isPending ? '' : undefined} onClick={() => void merge(isEmpty || removes)}>
            <span className="code-merge__go-label" aria-hidden={isPending}>{isEmpty ? t('Remove worktree') : t('Merge into {1}', base)}</span>
            {isPending ? <span className="code-merge__go-pending">{isEmpty ? t('Removing…') : t('Merging…')}</span> : null}
          </button>
        </div>}
      </>
    );
  }
  return (
    <section ref={panel} tabIndex={-1} className="code-merge" aria-labelledby={titleId} onKeyDown={close}>
      <div className="code-merge__head">
        <GitMerge size={14} strokeWidth={1.75} aria-hidden />
        <span id={titleId} className="code-merge__title">{title}</span>
        <CodeIconButton label={t('Close')} isDisabled={isPending} onClick={onClose}><X size={14} strokeWidth={1.75} aria-hidden /></CodeIconButton>
      </div>
      {body}
      {failure ? <p className="code-merge__line" role="alert" data-error>{codeError(failure)}</p> : null}
    </section>
  );
}
