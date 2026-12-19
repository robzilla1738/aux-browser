/* See THIRD_PARTY.md for applicable source credits. */
import {LoadingRows} from '../LoadingRows.tsx';
import {ArrowDown, ArrowUp, Check, CircleDot, Columns2, Eye, ExternalLink, FileDiff, FolderGit2, GitBranch, GitBranchPlus, GitCommitHorizontal, GitMerge, GitPullRequestCreate, Layers, Play, Search, Square, X, type LucideIcon} from 'lucide-react';
import {lazy, Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode} from 'react';
import {Dialog} from '../../settings/kit/Kit.tsx';
import {Menu, useMenuClose} from '../composer/view/Menus.tsx';
import {MenuShortcut, menuShortcutAttrs} from '../../kit/menu-keys.ts';
import {moveBetweenTabs} from '../../kit/tabs.ts';
import {t} from '../../strings/t.ts';
import {chordKeys} from '../../kit/shortcut.ts';
import {
  CHECK_WORDS,
  buildConflictResolutionPrompt,
  codeError,
  CODE_WORDS,
  DIFF_STYLE_KEY,
  dispatchCodeCard,
  gitChoices,
  isCommitStep,
  OPEN_IN_KEY,
  PR_WORDS,
  resolveGitAction,
  type CardAction,
  type Card,
  type CardEffect,
  type CardEvent,
  type CardResult,
  type CardTab,
  type Changes,
  type CodeAsk,
  type Compare,
  type ConflictsReply,
  type DiffAgainst,
  type GitActionId,
  type GitChoice,
  type OpenTarget,
  type Run,
  type StagedFilesReply,
} from './code.ts';
import {PreviewServers} from './PreviewServers.tsx';
import {ProjectRepositoryReview} from './ProjectRepositoryReview.tsx';
import {CommitReviewDialog, DiffSearch, type CommitReview, type DiffHit, type DiffJump} from './DiffReviewTools.tsx';
import {ChangedFile, type OpenFile} from './ChangedFile.tsx';
import {DiffFileTree, HIDE_TESTS_KEY, isTestFile, useProgressiveBatch} from './DiffFileTree.tsx';
import {LineCommentsTray, useLineComments} from './LineComments.tsx';
import {invalidateCode, isRefusal, useCode, useRunOutput} from './data.ts';
import {GitHubAccountDialog, IssuesDialog, NewBranchDialog, OpenInMenu, WorktreesDialog} from './dialogs.tsx';
import {CommitPanel, forgetCommitMessage, forgetPullRequestWords, GitSplitButton, PullRequestPanel} from './GitActions.tsx';
import {setStored, useCodeCard, useOnScreen, useStored} from './hooks.ts';
import {CodeCaption, CodeEmpty, CodeIconButton, CodeTextButton, SetupCard, useCodeHost} from './parts.tsx';
// Merge a worktree; GitLab and Bitbucket beside GitHub.
import {FileList, MergeWorktree, ResolveConflictsButton} from './MergeWorktree.tsx';
import {HostMark, HostMenuRows, HostRequestChip, useHostStatus, withCodeHost} from './hosts.tsx';
import {useChatCode, useCodeStatus} from './use-chat-code.ts';
import {HostAgentNotice, SshHostChip, SshHostState} from './SshHostState.tsx'; // SSH Projects
// The Files editor and a turn's problems.
import {rememberFileTargetLine} from './code-editor-model.ts';
import {TurnProblems} from './TurnProblems.tsx';

export {useChatCode, useCodeStatus};

const loadReview = () => import('./review.tsx');
const ReviewDialog = lazy(() => loadReview().then(module => ({default: module.ReviewDialog})));
const noopSubscribe = () => () => {};
const QUIET = {staleTime: 30_000};
const CONFLICT_OPERATIONS = {merge: t('Merge conflicts'), rebase: t('Rebase conflicts'), 'cherry-pick': t('Cherry-pick conflicts'),
  revert: t('Revert conflicts'), 'worktree-merge': t('Worktree merge conflicts')};
const COMMIT_LABELS: Record<string, string> = {commit: CODE_WORDS.commit, commit_push: CODE_WORDS.commitPush, commit_push_pr: CODE_WORDS.commitPushPr};

function ViewChoice({label, isChosen, shortcutKey, onChoose}: {label: string; isChosen: boolean; shortcutKey?: string; onChoose(): void}) {
  const close = useMenuClose();
  return (
    <button type="button" className="kit-menu__item" role="menuitemradio" aria-checked={isChosen} {...menuShortcutAttrs(shortcutKey)} onClick={() => (onChoose(), close())}>
      <span className="code-menu__label">{label}</span>
      {isChosen ? <Check className="kit-menu__check" size={16} strokeWidth={1.75} aria-hidden /> : null}
      <MenuShortcut shortcutKey={shortcutKey} />
    </button>
  );
}

// Every git menu row leads with a 14px glyph, so the rows share one text edge: each action by what it ends in.
const GIT_GLYPHS: Record<GitActionId, LucideIcon> = {
  commit: GitCommitHorizontal, commit_push: ArrowUp, commit_push_pr: GitPullRequestCreate, push: ArrowUp, create_pr: GitPullRequestCreate, pull: ArrowDown,
};
const GIT_SHORTCUTS: Record<GitActionId, string> = {
  commit: 'c', commit_push: 'u', commit_push_pr: 'n', push: 'p', create_pr: 'o', pull: 'l',
};

function GitMenuAction({children, disabled, shortcutKey, onClick}: {children: ReactNode; disabled?: boolean; shortcutKey?: string; onClick(): void}) {
  const close = useMenuClose();
  return (
    <button className="kit-menu__item" type="button" role="menuitem" disabled={disabled} {...menuShortcutAttrs(shortcutKey)} onClick={() => (close(), onClick())}>
      {children}
      <MenuShortcut shortcutKey={shortcutKey} />
    </button>
  );
}

/** `onOpenFile` opens a repository file in the Files editor (at the line `rememberFileTargetLine` asked for). */
export function CodeCard({isEnabled = true, isAgentBusy, onOpenFile}: {isEnabled?: boolean; isAgentBusy: boolean; onOpenFile?: (path: string) => void}) {
  const host = useCodeHost();
  const {api, sessionId} = host;
  const card = useCodeCard(sessionId);
  const [commitDialog, setCommitDialog] = useState(false);
  const [commitReview, setCommitReview] = useState<CommitReview>();
  const [isSearchOpen, setSearchOpen] = useState(false);
  const [jump, setJump] = useState<DiffJump & {comparison: string}>();
  const [revealed, setRevealed] = useState<{path: string; seq: number}>();
  const hideTests = useStored(HIDE_TESTS_KEY, null) === '1';
  const sessionComments = useLineComments(sessionId);
  const commentCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const comment of sessionComments) map.set(comment.path, (map.get(comment.path) ?? 0) + 1);
    return map;
  }, [sessionComments]);
  const commit = commitReview?.commit;
  const showCommit = (review: CommitReview) => {
    setCommitReview(review);
    setCommitDialog(false);
    setJump(undefined);
  };
  // The git action last sent, for the word its button shows while it runs; the split button, for focus back from a panel.
  const sentGit = useRef<GitActionId | null>(null);
  const gitGroup = useRef<HTMLDivElement>(null);
  const answerAsk = useRef<(ask: CodeAsk) => void>(null);
  const [reviewRepositories, setReviewRepositories] = useState(false);
  const [stackMergeOpen, setStackMergeOpen] = useState(false);
  const [stackMergeMethod, setStackMergeMethod] = useState<'squash' | 'merge' | 'rebase'>('squash');
  const [stackConflict, setStackConflict] = useState<{branch: string; onto: string; files: string[]; message: string} | null>(null);
  const [stackBusy, setStackBusy] = useState<'rebase' | 'merge' | null>(null);
  const canReviewProject = useSyncExternalStore(host.chat?.session?.subscribe ?? noopSubscribe, () => {
    const session = host.chat?.session?.get();
    return !!session?.projectId && !session.incognito;
  });
  const [cardElement, setCardElement] = useState<HTMLElement | null>(null);
  const isOnScreen = useOnScreen(cardElement) && isEnabled;
  // Keep the mounted diff's data subscribed between visits, but poll only while visible.
  const {data: status, error: statusError} = useCodeStatus(isEnabled || cardElement !== null, isOnScreen ? {isBusy: isAgentBusy} : null);
  // SSH Projects: a chat on a host reviews its repository here; the Project review reads this Mac's folders.
  const reviewsProject = canReviewProject && !status?.host;
  // The code host beside GitHub, and the inline merge panel.
  const codeHost = useHostStatus(api, sessionId, status, isOnScreen);
  const [isMerging, setMerging] = useState(false);
  const changesQuery = useCode<Changes>(api, sessionId, 'changes', {}, {...QUIET, enabled: !!status?.repo});
  const changes = changesQuery.data;
  const repoQuery = {...QUIET, enabled: isEnabled && !!status?.repo};
  const staged = useCode<StagedFilesReply>(api, sessionId, 'stagedFiles', {}, repoQuery);
  const stagedFiles = staged.data?.files;
  const stagedByPath = useMemo(() => stagedFiles && new Map(stagedFiles.map(file => [file.path, file])), [stagedFiles]);
  const {data: conflicts} = useCode<ConflictsReply>(api, sessionId, 'conflicts', {}, repoQuery);
  // Once the chat has a turn checkpoint, this turn's changes and what isn't committed differ: the caption offers both.
  const isSinceTurn = changes?.since === 'turn';
  const diffStyle = useStored(DIFF_STYLE_KEY, 'unified') === 'split' ? 'split' : 'unified';
  const openInId = useStored(OPEN_IN_KEY, null);
  const targets = useCode<{targets: OpenTarget[]}>(api, sessionId, 'openTargets', {}, {enabled: !!status?.repo, staleTime: 60_000}).data?.targets ?? [];
  const isBranchView = card.view === 'branch' && !!status?.base;
  const isUncommittedView = card.view === 'uncommitted' && isSinceTurn;
  const compareQuery = useCode<Compare>(api, sessionId, 'compare', {}, {...QUIET, enabled: !!status?.base && (isBranchView || commitDialog) && card.tab === 'changes'});
  const compare = compareQuery.data;
  const uncommittedQuery = useCode<Changes>(api, sessionId, 'changes', {against: 'head'}, {...QUIET, enabled: isUncommittedView && card.tab === 'changes'});
  const against: DiffAgainst = isBranchView ? 'base' : isUncommittedView ? 'head' : 'turn';
  const comparison = commit?.hash ?? against;
  // The changes the turn or uncommitted view shows.
  const shown = isUncommittedView ? uncommittedQuery : changesQuery;
  const activeFiles = commit ? (commitReview?.files ?? []) : isBranchView ? (compare?.files ?? []) : (shown.data?.files ?? []);
  const visibleFiles = useMemo(
    () => (hideTests ? activeFiles.filter(file => !isTestFile(file.path)) : activeFiles),
    [activeFiles, hideTests],
  );
  const hiddenTestCount = activeFiles.length - visibleFiles.length;
  const batch = useProgressiveBatch(visibleFiles.length, `${sessionId}:${comparison}:${hideTests ? '1' : '0'}`);
  const output = useRef<HTMLPreElement>(null);
  const followsOutput = useRef(true);
  const turnMark = useRef<{sessionId: string; key: string | null} | null>(null);
  const refresh = () => invalidateCode(sessionId);

  const runEffect = (effect: CardEffect): Promise<unknown> | void => {
    switch (effect.type) {
      case 'run': {
        const commandId = crypto.randomUUID();
        const send = () => api.mutate<CardResult>(effect.action, {...effect.input, commandId});
        return send()
          .catch(error => (isRefusal(error) ? Promise.reject(error) : new Promise(resolve => setTimeout(resolve, 1_000)).then(send)))
          .then(
            result => {
              if (effect.action === 'gitAction' && result?.commit) forgetCommitMessage(sessionId);
              if (effect.action === 'pullRequest') forgetPullRequestWords(sessionId, String(effect.input.head));
              return perform({type: 'done', attempt: effect.attempt, result});
            },
            (error: Error) => {
              if (effect.action === 'gitAction' && effect.input.scope) invalidateCode(sessionId, ['commitPreview']);
              return perform({type: 'failed', attempt: effect.attempt, error: error.message});
            },
          );
      }
      case 'runScript':
        return api.mutate<{id: string}>('runScript', {name: effect.name}).then(
          ({id}) => perform({type: 'scriptStarted', name: effect.name, id}),
          (error: Error) => perform({type: 'scriptFailed', name: effect.name, error: error.message}),
        );
      case 'refresh':
        return refresh();
      case 'toast':
        return host.toast('error', codeError(effect.text));
      case 'open':
        return host.openTab(effect.url);
      case 'runsLeft':
        return host.toast('warning', t('Still running in your checkout: {1}', effect.names.join(', ')));
    }
  };
  const perform = (event: CardEvent): Promise<unknown> => Promise.all(dispatchCodeCard(sessionId, event).map(runEffect));
  const act = (action: CardAction, input?: Record<string, unknown>) => perform({type: 'act', action, ...(input ? {input} : {})});
  const quietly = (procedure: string, input: object = {}, onDone?: () => void) => void api.mutate(procedure, input).then(onDone, error => host.toast('error', codeError(error)));
  const editor = targets.find(target => target.id === openInId && target.kind === 'editor') ?? targets.find(target => target.kind === 'editor');
  const openTarget = (target: OpenTarget) => (setStored(OPEN_IN_KEY, target.kind === 'editor' ? target.id : openInId), quietly('openIn', {target: target.id}));
  const openFile: OpenFile | undefined = editor ? Object.assign((path: string, line?: number) => quietly('openIn', {target: editor.id, path, ...(line ? {line} : {})}), {label: editor.label}) : undefined;
  const runs = status?.runs ?? [];
  const isHere = (run: Run) => !run.root || run.root === status?.root;
  const outputRun = runs.find(run => run.id === card.shownRun) ?? runs.find(run => run.running && isHere(run));
  const outputText = useRunOutput(api, outputRun);

  // This turn's changes are worked out again when the status says the turn moved: a new turn (its checkpoint), files
  // changing state, the agent starting or ending. Never on a timer (E-1).
  const turnKey = status?.repo ? `${status.checkpoint?.at ?? 0}|${status.fingerprint}|${isAgentBusy}|${status.staged?.messageId ?? ''}` : null;
  useEffect(() => {
    const previous = turnMark.current;
    turnMark.current = {sessionId, key: turnKey};
    if (!previous || previous.sessionId !== sessionId || !previous.key || !turnKey || previous.key === turnKey) return;
    invalidateCode(sessionId, ['changes', 'compare', 'fileDiff', 'stagedFiles', 'conflicts']);
  }, [sessionId, turnKey]);
  // A script's output follows its newest line, unless the reader scrolled up to read it (E-15); another run's output
  // starts at its newest line again.
  useEffect(() => void (followsOutput.current = true), [outputRun?.id]);
  useEffect(() => {
    if (output.current && followsOutput.current) output.current.scrollTop = output.current.scrollHeight;
  }, [outputRun?.id, outputText]);
  // What the chat's actions asked of the card while it was away (chat-actions.ts, ChatPage), answered once it can.
  useEffect(() => {
    const ask = card.ask;
    if (!isEnabled || !ask || !status || !answerAsk.current) return;
    void perform({type: 'ask', ask: null});
    answerAsk.current(ask);
  }, [card.ask, status, isEnabled]);

  if (!status) return !isEnabled ? null : statusError ? <CodeEmpty>{codeError(statusError)}</CodeEmpty> : <LoadingRows />;
  if (!status.repo && !runs.length && !status.missing && !reviewsProject && !status.host) return null;
  // ── SSH Projects: begin ── A chat on an SSH host: how the host stands until the card can read the repository there.
  if (status.host && status.host.state !== 'connected' && !status.repo) {
    return (
      <section ref={setCardElement} className="code-card" aria-label={t('Code')}>
        <div className="code-card__head"><SshHostChip host={status.host} /></div>
        <SshHostState host={status.host} />
      </section>
    );
  }
  // ── SSH Projects: end ──
  const domId = (part: string) => `aux-code-${sessionId}-${part}`;
  // The chat's folder is gone (OC-19): back to the repository's checkout, or another folder.
  if (status.missing) {
    const missing = status.missing;
    const chooseFolder = async () => {
      const picked = await host.pickFolder?.().catch(() => null);
      if (picked?.status === 'cancelled') return;
      if (!picked?.path) return void host.toast('error', t('Folder picker is not available on this device.'));
      void act('relocate', {cwd: picked.path});
    };
    const isLocked = card.phase !== 'idle' || isAgentBusy;
    const recovery = status.missingRecovery;
    const isBranchGone = recovery?.reason === 'branch-deleted';
    const headline = isBranchGone
      ? t('This chat’s branch was deleted externally.')
      : t('This chat’s folder is gone.');
    const recreateLabel = recovery?.originalBranch
      ? t('Recreate {1}', recovery.originalBranch)
      : t('Recreate worktree');
    return (
      <section ref={setCardElement} className="code-card" aria-label={t('Code')}>
        <CodeEmpty>{headline}</CodeEmpty>
        <p className="code-card__missing" title={missing.cwd}>
          {missing.cwd}
        </p>
        <div className="code-card__actions">
          {missing.checkout ? (
            <button
              type="button"
              className="kit-button kit-button--default kit-button--sm code-button"
              disabled={isLocked}
              onClick={() => void act('recoverWorktree', {mode: 'recreate'})}
            >
              {recreateLabel}
            </button>
          ) : null}
          {missing.checkout ? (
            <button type="button" className="kit-button kit-button--secondary kit-button--sm code-button" disabled={isLocked} onClick={() => void act('relocate', {cwd: missing.checkout})}>
              {t('Use your checkout')}
            </button>
          ) : null}
          <button type="button" className="kit-button kit-button--outline kit-button--sm code-button" disabled={isLocked} onClick={() => void chooseFolder()}>
            {t('Choose folder')}
          </button>
        </div>
      </section>
    );
  }

  const files = shown.data?.files ?? [];
  const isActing = card.phase === 'acting' || card.phase === 'creating';
  const canAct = card.phase === 'idle' && !isAgentBusy;
  const isPending = (action: string) => isActing && card.action === action;
  const servers = status.servers ?? [];
  const liveRuns = runs.filter(run => run.running).length;
  const elsewhere = runs.filter(run => run.running && !isHere(run));
  // On GitLab or Bitbucket the steps read the host's request where GitHub's pull request would be.
  const hosted = withCodeHost(status, codeHost) ?? status;
  const gitAction = resolveGitAction(hosted);
  const primary: GitChoice | null = gitAction?.kind === 'run' ? {action: gitAction.action, label: gitAction.label} : null;
  const choices = gitChoices(hosted);
  // A commit step opens the commit panel; any other step runs. `isQueued` is a chat action's: it runs while the agent
  // works too, and the daemon says why it can't.
  const runGit = (choice: GitChoice, isQueued = false) => {
    if (isQueued ? card.phase !== 'idle' : !canAct) return;
    if (isCommitStep(choice.action)) return void (invalidateCode(sessionId, ['commitPreview']), perform({type: 'compose', action: choice.action}));
    sentGit.current = choice.action;
    void act('gitAction', {action: choice.action});
  };
  const isGitPending = card.action === 'gitAction' && isActing;
  const shownGit = isGitPending ? sentGit.current : primary?.action;
  const gitPendingWord = shownGit && isCommitStep(shownGit) ? CODE_WORDS.committing : shownGit === 'pull' ? CODE_WORDS.pulling : CODE_WORDS.pushing;
  const closeGitPanel = () => {
    void perform({type: 'dialog', dialog: null});
    gitGroup.current?.querySelector<HTMLElement>('button, [tabindex]')?.focus();
  };
  const setup = status.setup;
  const showsSetup = !!setup && card.phase !== 'creating' && (setup.phase !== 'done' || setup.stages.some(stage => stage.status === 'failed' || stage.status === 'warning'));
  const turnLabel = isSinceTurn ? CODE_WORDS.thisTurn : CODE_WORDS.uncommitted;
  const worktreeCount = status.worktrees ?? 0;
  // The caption chooses: this turn's changes; with a turn checkpoint, what isn't committed (without one the turn's view is
  // that already); with a base to compare with, everything on the branch.
  const views: {id: Card['view']; label: string; shortcutKey: string}[] = [
    {id: 'turn', label: turnLabel, shortcutKey: 't'},
    ...isSinceTurn ? [{id: 'uncommitted' as const, label: CODE_WORDS.uncommitted, shortcutKey: 'u'}] : [],
    ...status.base ? [{id: 'branch' as const, label: t('Since {1}', status.base), shortcutKey: 'b'}] : [],
  ];
  const shownView: Card['view'] = isBranchView ? 'branch' : isUncommittedView ? 'uncommitted' : 'turn';
  const showView = (view: Card['view']) => {
    setJump(undefined);
    void perform({type: 'view', view});
  };
  const viewMenu: ReactNode = views.length > 1 ? (
    <Menu label={views.find(item => item.id === shownView)!.label} width={208} triggerClassName="code-view-trigger">
      {views.map(item => (
        <ViewChoice key={item.id} label={item.label} shortcutKey={item.shortcutKey} isChosen={item.id === shownView} onChoose={() => showView(item.id)} />
      ))}
    </Menu>
  ) : (
    turnLabel
  );
  const diffToggle = (
    <CodeIconButton label={diffStyle === 'split' ? t('Unified view') : t('Split view')} isPressed={diffStyle === 'split'} onClick={() => setStored(DIFF_STYLE_KEY, diffStyle === 'split' ? 'unified' : 'split')}>
      <Columns2 size={14} strokeWidth={2} aria-hidden />
    </CodeIconButton>
  );
  const selectFileFromTree = (path: string) => {
    const index = visibleFiles.findIndex(file => file.path === path);
    if (index < 0 && hideTests) setStored(HIDE_TESTS_KEY, null);
    else if (index >= 0) batch.revealIndex(index);
    setRevealed(previous => ({path, seq: (previous?.seq ?? 0) + 1}));
  };
  const handleJump = (hit: DiffHit, query: string) => {
    const index = visibleFiles.findIndex(file => file.path === hit.path);
    if (index >= 0) batch.revealIndex(index);
    setJump(previous => ({...hit, query, comparison, request: (previous?.request ?? 0) + 1}));
  };
  const fileProps = (path: string) => ({
    diffStyle,
    stagedInfo: stagedByPath?.get(path),
    canStage: !!stagedByPath && !isAgentBusy && !commit && (against === 'turn' || against === 'head'),
    openIn: commit ? undefined : openFile,
    ...(onOpenFile && !commit ? {edit: (file: string, line?: number) => (rememberFileTargetLine(sessionId, file, line), onOpenFile(file))} : {}),
    ...(jump?.comparison === comparison && jump.path === path ? {jump} : {}),
    ...(revealed?.path === path ? {revealSeq: revealed.seq} : {}),
  }) as const;
  const renderFileRows = (against?: DiffAgainst, commitHash?: string) => (
    <>
      {activeFiles.length > 1 ? (
        <DiffFileTree
          key={`${comparison}:${activeFiles.length >= 4 ? 'open' : 'closed'}`}
          files={visibleFiles}
          hiddenTestCount={hiddenTestCount}
          hideTests={hideTests}
          onToggleHideTests={() => setStored(HIDE_TESTS_KEY, hideTests ? null : '1')}
          activePath={revealed?.path ?? (jump?.comparison === comparison ? jump.path : undefined)}
          commentCounts={commentCounts}
          defaultOpen={activeFiles.length >= 4}
          onSelectFile={selectFileFromTree}
        />
      ) : null}
      {visibleFiles.slice(0, batch.visibleCount).map(file => (
        <ChangedFile
          key={`${commitHash ?? against ?? 'turn'}:${file.path}`}
          file={file}
          {...(against ? {against} : {})}
          {...(commitHash ? {commit: commitHash} : {})}
          {...fileProps(file.path)}
        />
      ))}
      {batch.remaining > 0 ? (
        <div ref={batch.setSentinel} className="code-diff__more">
          <CodeTextButton onClick={batch.loadMore}>{t('Show {1} more', batch.remaining)}</CodeTextButton>
        </div>
      ) : null}
    </>
  );
  const branchList = (
    <>
      {compareQuery.error ? <CodeEmpty>{codeError(compareQuery.error)}</CodeEmpty> : !compare ? <LoadingRows /> : !compare.files.length ? <CodeEmpty>{t('Nothing here that {1} doesn’t have.', status.base ?? '')}</CodeEmpty> : renderFileRows('base')}
    </>
  );
  const tabs: {id: CardTab; label: string; count: number}[] = [
    {id: 'changes', label: t('Changes'), count: commitReview?.files.length ?? (isBranchView ? compare?.files.length ?? 0 : files.length)},
    {id: 'scripts', label: t('Scripts'), count: liveRuns},
    {id: 'preview', label: t('Preview'), count: servers.length},
  ];
  const moveTab = (event: KeyboardEvent<HTMLDivElement>) => moveBetweenTabs(event, tabs.map(item => item.id), card.tab, next => void perform({type: 'tab', tab: next}));
  const pr = status.pr;
  const prChecks = pr?.checks ? CHECK_WORDS[pr.checks] : undefined;
  const stack = status.stack?.stacked ? status.stack : undefined;
  const runStackRebase = async () => {
    setStackBusy('rebase');
    try {
      const result = await api.mutate<{
        ok: boolean;
        rebased: {branch: string}[];
        conflict?: {branch: string; onto: string; files: string[]; message: string};
      }>('stackRebase', {commandId: crypto.randomUUID()});
      refresh();
      if (!result.ok && result.conflict) {
        setStackConflict(result.conflict);
      } else {
        host.toast(
          'success',
          result.rebased.length > 0
            ? t('Restacked {1} branches.', result.rebased.length)
            : t('Stack is already up to date.'),
        );
      }
    } catch (error) {
      host.toast('error', codeError(error));
    } finally {
      setStackBusy(null);
    }
  };
  const runStackMerge = async () => {
    setStackBusy('merge');
    try {
      const result = await api.mutate<{
        ok: boolean;
        merged: {branch: string}[];
        failed?: {branch: string; message: string};
      }>('stackMerge', {method: stackMergeMethod, commandId: crypto.randomUUID()});
      setStackMergeOpen(false);
      refresh();
      if (!result.ok && result.failed) {
        host.toast('error', result.failed.message);
      } else {
        host.toast('success', t('Merged {1} stacked branches.', result.merged.length));
      }
    } catch (error) {
      host.toast('error', codeError(error));
    } finally {
      setStackBusy(null);
    }
  };
  const isPrOpen = pr?.state === 'open' || pr?.state === 'draft';
  // The head names where the branch's request lives by the host's mark, the same for GitHub as for GitLab and Bitbucket.
  const headRequest = pr ? {kind: 'github' as const, pr} : codeHost?.host && codeHost.host.kind !== 'github' && codeHost.pr ? {kind: codeHost.host.kind, pr: codeHost.pr} : null;
  // The split button's menu: the other git actions that can run now, then the branch's pull request.
  const otherChoices = choices.filter(choice => choice.action !== primary?.action);
  const gitMore = status.repo && (otherChoices.length || pr || gitAction?.kind === 'hint' || (status.github && !status.gh)) ? (
    <>
      {gitAction?.kind === 'hint' ? <div className="kit-menu__label">{gitAction.hint}</div> : null}
      {otherChoices.map(choice => {
        const Glyph = GIT_GLYPHS[choice.action];
        return <GitMenuAction key={choice.action} disabled={!canAct} shortcutKey={GIT_SHORTCUTS[choice.action]} onClick={() => runGit(choice)}><Glyph size={14} strokeWidth={2} aria-hidden />{choice.label}</GitMenuAction>;
      })}
      {pr ? (
        <GitMenuAction shortcutKey="g" onClick={() => host.openTab(pr.url)}>
          <HostMark kind="github" />
          <span>{t('PR #{1}', pr.number)}</span>
          {PR_WORDS[pr.state] ? <span className="code-muted">{PR_WORDS[pr.state]}</span> : null}
          {prChecks ? <span className="code-dot" data-checks={pr.checks} role="img" aria-label={prChecks} title={prChecks} /> : null}
          <ExternalLink className="code-muted" size={12} strokeWidth={2} aria-hidden />
        </GitMenuAction>
      ) : null}
      {isPrOpen ? (
        <GitMenuAction disabled={card.phase !== 'idle'} shortcutKey="w" onClick={() => void act('watchPullRequest', {watch: !status.prWatch})}>
          <Eye size={14} strokeWidth={2} aria-hidden />
          {status.prWatch ? t('Stop watching this pull request') : t('Watch pull request')}
        </GitMenuAction>
      ) : null}
      {isPrOpen ? <GitMenuAction shortcutKey="r" onClick={() => void perform({type: 'dialog', dialog: 'review'})}><FileDiff size={14} strokeWidth={2} aria-hidden />{t('Review changes')}</GitMenuAction> : null}
      {status.github && !status.gh ? <div className="kit-menu__label">{CODE_WORDS.needsGh}</div> : null}
    </>
  ) : null;
  const gitSplit = status.repo ? (
    <GitSplitButton primary={primary} resting={gitAction?.kind === 'hint' ? gitAction : {label: CODE_WORDS.noRemote, hint: CODE_WORDS.noRemoteHint}}
      pendingWord={gitPendingWord} isPending={isGitPending} isDisabled={!canAct && !isGitPending} onRun={() => primary && runGit(primary)} more={gitMore} groupRef={gitGroup} />
  ) : null;
  // The branch's own menu: a new branch, its stack, the issues linked to it, the worktrees and the GitHub account.
  const hasBranchItems = !status.worktree || !!stack || !!status.issues?.length || !!(status.github && status.gh) || worktreeCount > 0 || !!(status.gh && status.githubAccount);
  const branchMenu = !status.repo ? null : !hasBranchItems ? (
    <span className="kit-button kit-button--xs composer-trigger code-card__branch" title={status.branch}><GitBranch size={14} strokeWidth={1.75} aria-hidden /><span className="composer-trigger__label">{status.branch}</span></span>
  ) : (
    <Menu
      label={status.branch ?? t('Git')}
      title={status.branch ?? t('Git')}
      icon={GitBranch}
      width={224}
      triggerClassName="kit-button kit-button--ghost kit-button--xs composer-trigger code-card__branch"
    >
      {!status.worktree && !status.host ? <GitMenuAction disabled={!canAct} shortcutKey="n" onClick={() => void perform({type: 'openBranch'})}><GitBranchPlus size={14} strokeWidth={2} aria-hidden />{t('New branch')}</GitMenuAction> : null}
      {status.worktree && status.base ? <GitMenuAction disabled={!canAct} shortcutKey="m" onClick={() => setMerging(true)}>
        <GitMerge size={14} strokeWidth={2} aria-hidden />{t('Merge into {1}…', status.base)}
      </GitMenuAction> : null}
      {stack ? (
        <>
          <hr className="kit-menu__separator" />
          <div className="kit-menu__label">{t('Stack · {1} branches', stack.layers.length)}</div>
          <GitMenuAction disabled={!canAct || stackBusy !== null} shortcutKey="r" onClick={() => void runStackRebase()}>
            <Layers size={14} strokeWidth={2} aria-hidden />
            {stackBusy === 'rebase' ? t('Restacking…') : t('Stack rebase')}
          </GitMenuAction>
          <GitMenuAction disabled={!canAct || stackBusy !== null} shortcutKey="s" onClick={() => setStackMergeOpen(true)}>
            <GitMerge size={14} strokeWidth={2} aria-hidden />
            {t('Stack merge')}
          </GitMenuAction>
        </>
      ) : null}
      {(status.issues ?? []).map(issue => (
        <GitMenuAction key={issue.url} onClick={() => host.openTab(issue.url)}>
          <CircleDot size={14} strokeWidth={2} aria-hidden />
          <span>{t('Issue #{1}', issue.number)}</span>
          <span className="code-muted code-menu__label">{issue.title}</span>
          <ExternalLink className="code-muted" size={12} strokeWidth={2} aria-hidden />
        </GitMenuAction>
      ))}
      {status.github && status.gh ? (
        <GitMenuAction shortcutKey="i" onClick={() => void perform({type: 'dialog', dialog: 'issues'})}>
          <CircleDot size={14} strokeWidth={2} aria-hidden />
          {t('Issues')}
        </GitMenuAction>
      ) : null}
      {codeHost ? <HostMenuRows reply={codeHost} Row={GitMenuAction} isBusy={card.phase !== 'idle'} onOpen={host.openTab}
        onWatch={watch => quietly('hostWatchPullRequest', {watch}, () => invalidateCode(sessionId, ['codeHost']))}
        onIssues={() => void perform({type: 'dialog', dialog: 'issues'})} /> : null}
      {worktreeCount > 0 ? <GitMenuAction shortcutKey="w" onClick={() => void perform({type: 'dialog', dialog: 'worktrees'})}><FolderGit2 size={14} strokeWidth={2} aria-hidden />{t('Worktrees')} <span className="code-tabular">{worktreeCount}</span></GitMenuAction> : null}
      {status.gh && status.githubAccount ? <GitMenuAction disabled={!canAct} shortcutKey="a" onClick={() => void perform({type: 'dialog', dialog: 'github-account'})}>
        <HostMark kind="github" />{t('GitHub account')}{status.githubAccount.login ? <span className="code-muted code-menu__label">{`@${status.githubAccount.login}`}</span> : null}
      </GitMenuAction> : null}
    </Menu>
  );
  // A chat action asked for: Commit opens the commit panel (the primary's commit step, else a plain commit); Push and
  // Create pull request run as their buttons would, Review opens the pull request's review or the branch's changes, and
  // New branch its dialog. With nothing to do, the toast says why, as the button's tooltip would.
  const whyNot = () => host.toast('warning', status.github && !status.gh ? CODE_WORDS.needsGh : !status.upstream && !status.remote ? CODE_WORDS.noRemoteHint
    : gitAction?.kind === 'hint' ? gitAction.hint : CODE_WORDS.upToDate);
  const pick = (...actions: GitActionId[]) => choices.find(choice => actions.includes(choice.action));
  answerAsk.current = ask => {
    if (ask === 'review') return void (isPrOpen ? perform({type: 'dialog', dialog: 'review'}) : status.base ? perform({type: 'view', view: 'branch'}) : undefined);
    if (ask === 'worktree') return void perform(status.worktree ? {type: 'dialog', dialog: 'worktrees'} : {type: 'openBranch'});
    if (!status.repo) return;
    if (ask === 'commit') return runGit(primary && isCommitStep(primary.action) ? primary : {action: 'commit', label: CODE_WORDS.commit}, true);
    if (ask === 'pr' && isPrOpen) return host.openTab(pr!.url);
    const choice = ask === 'push' ? pick('push') : pick('commit_push_pr', 'create_pr');
    return choice ? runGit(choice, true) : whyNot();
  };
  const gitPanel = card.dialog === 'commit' && card.commitAction ? (
    <CommitPanel action={{action: card.commitAction, label: COMMIT_LABELS[card.commitAction] ?? CODE_WORDS.commit}} branch={status.branch} canWrite={!!status.canWrite}
      isPending={isGitPending} isAgentBusy={isAgentBusy} failure={card.failure} onClose={closeGitPanel}
      onCommit={input => ((sentGit.current = card.commitAction), void act('gitAction', {...input, action: card.commitAction}))} />
  ) : card.dialog === 'pull-request' && card.prDraft ? (
    <PullRequestPanel key={card.prDraft.head} sessionId={sessionId} draft={card.prDraft} isPending={isPending('pullRequest')} isAgentBusy={isAgentBusy} failure={card.failure}
      onClose={closeGitPanel}
      onOpen={(title, body, isDraft) => {
        const draft = card.prDraft!;
        void act('pullRequest', {title, body, head: draft.head, reviewedBranch: draft.branch, reviewedBase: draft.base,
          reviewedRepository: draft.repository, reviewedHeadRepository: draft.headRepository, reviewedLogin: draft.login, ...(isDraft ? {draft: isDraft} : {})});
      }} />
  ) : null;
  const changesTab = (
    <>
      {conflicts?.hasConflicts ? <section className="code-conflict-banner" aria-label={t('Git conflicts')}>
        <div className="code-conflict-banner__heading">
          <GitMerge size={15} strokeWidth={1.75} aria-hidden />
          <strong>{conflicts.operation ? CONFLICT_OPERATIONS[conflicts.operation] : t('Git conflicts')}</strong>
          <span className="code-muted">{conflicts.files.length === 1 ? t('1 file') : t('{1} files', conflicts.files.length)}</span>
        </div>
        <FileList files={conflicts.files} onOpenFile={onOpenFile} />
        <ResolveConflictsButton prompt={conflicts.prompt || buildConflictResolutionPrompt({...conflicts, files: conflicts.files.map(file => file.path)})} />
      </section> : null}
      {gitPanel}
      {status.repo ? (
        <CodeCaption
          action={
            <span className="code-caption__actions">
              <CodeIconButton label={t('Review a commit')} onClick={() => setCommitDialog(true)}><GitCommitHorizontal size={14} aria-hidden /></CodeIconButton>
              <CodeIconButton label={t('Search diffs')} isPressed={isSearchOpen} onClick={() => {setSearchOpen(open => !open); setJump(undefined);}}>
                <Search size={14} aria-hidden />
              </CodeIconButton>
              {(commitReview?.files.length ?? (isBranchView ? compare?.files.length : files.length)) ? diffToggle : null}
              {!commit && against === 'turn' && isSinceTurn && files.length > 0 ? (
                <button
                  type="button"
                  className="kit-button kit-button--ghost kit-button--xs code-restore"
                  disabled={!canAct}
                  onClick={() => host.confirm({title: t('Restore files?'), description: t('Puts the files back to how they were when this turn started. Aux keeps a copy of what it replaces in the repository.'), action: CODE_WORDS.restore}, () => act('restore'))}
                >
                  {isPending('restore') ? t('Restoring…') : CODE_WORDS.restore}
                </button>
              ) : null}
            </span>
          }
        >
          {commit ? <span className="code-commit-caption" title={commit.subject}>
            {t('Commit {1}', commit.hash.slice(0, 7))}
            <CodeIconButton label={t('Exit commit review')} onClick={() => {setCommitReview(undefined); setJump(undefined);}}><X size={12} aria-hidden /></CodeIconButton>
          </span> : viewMenu}
        </CodeCaption>
      ) : null}
      {commit ? <CodeCaption>{commit.subject}</CodeCaption> : null}
      {isSearchOpen ? <DiffSearch key={comparison} against={against}
        {...(commit ? {commit: commit.hash} : {})} onJump={handleJump} /> : null}
      {commit ? (
        <>
          {commitReview!.files.length ? renderFileRows(undefined, commit.hash) : <CodeEmpty>{t('This commit does not change files.')}</CodeEmpty>}
        </>
      ) : isBranchView ? branchList : shown.error && !files.length ? (
        <CodeEmpty>{codeError(shown.error)}</CodeEmpty>
      ) : files.length ? (
        renderFileRows(against)
      ) : !shown.data ? <LoadingRows /> : against === 'turn' && isSinceTurn ? (
        <CodeEmpty>
          {t('No changes this turn.')}
          {(status.dirty ?? 0) > 0 ? <CodeTextButton onClick={() => showView('uncommitted')}>{t('Show uncommitted changes')}</CodeTextButton> : null}
        </CodeEmpty>
      ) : (
        <CodeEmpty>{t('Nothing to commit.')}</CodeEmpty>
      )}
      {onOpenFile && !commit && against === 'turn' && isSinceTurn && files.length ? <TurnProblems changes={changes} isEnabled={!isAgentBusy} onOpenFile={onOpenFile} /> : null}
      <LineCommentsTray onSelectFile={selectFileFromTree}
        {...(pr ? {pr, onPublishToPr: async comments => (await loadReview()).saveLineCommentsToPr(host, pr.number, comments)} : {})} />
    </>
  );
  const scriptsTab = (
    <>
      {(status.scripts ?? []).length ? (
        status.scripts!.map(script => {
          const run = runs.find(entry => entry.name === script.name && entry.running && isHere(entry));
          const isStarting = card.starting.includes(script.name);
          return (
            <div key={script.name} className="code-row">
              <span className="code-dot" data-running={!!run || undefined} />
              <button type="button" className="code-script" title={script.command} disabled={isStarting} onClick={() => void perform(run ? {type: 'showRun', id: run.id} : {type: 'script', name: script.name})}>
                <span className="code-script__name">{script.name}</span>
                <span className="code-muted code-script__command">{script.command}</span>
              </button>
              {run ? (
                <CodeIconButton label={t('Stop {1}', script.name)} onClick={() => quietly('stopScript', {id: run.id}, refresh)}>
                  <Square size={12} strokeWidth={2} aria-hidden />
                </CodeIconButton>
              ) : (
                <CodeIconButton label={t('Run {1}', script.name)} isDisabled={isStarting} onClick={() => void perform({type: 'script', name: script.name})}>
                  <Play size={12} strokeWidth={2} aria-hidden />
                </CodeIconButton>
              )}
            </div>
          );
        })
      ) : (
        <CodeEmpty>{t('This project has no package.json scripts.')}</CodeEmpty>
      )}
      {/* Runs New branch left behind keep going in the checkout they started in, where Stop still reaches them. */}
      {elsewhere.length > 0 ? <CodeCaption>{t('Still running in your checkout')}</CodeCaption> : null}
      {elsewhere.map(run => (
        <div key={`elsewhere:${run.id}`} className="code-row">
          <span className="code-dot" data-running />
          <button type="button" className="code-script" title={run.root} onClick={() => void perform({type: 'showRun', id: run.id})}>
            <span className="code-script__command">{run.name}</span>
          </button>
          <CodeIconButton label={t('Stop {1}', run.name)} onClick={() => quietly('stopScript', {id: run.id}, refresh)}>
            <Square size={12} strokeWidth={2} aria-hidden />
          </CodeIconButton>
        </div>
      ))}
      {outputRun?.running ? <CodeCaption>{t('{1} output', outputRun.name)}</CodeCaption> : null}
      {outputRun && !outputRun.running && outputRun.exitCode === null ? <CodeCaption>{t('{1} exited', outputRun.name)}</CodeCaption> : null}
      {outputRun && !outputRun.running && outputRun.exitCode !== null ? <CodeCaption>{t('{1} exited with {2}', outputRun.name, outputRun.exitCode)}</CodeCaption> : null}
      {outputRun ? (
        <pre
          ref={output}
          className="code-well code-output"
          onScroll={event => {
            const element = event.currentTarget;
            followsOutput.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
          }}
        >
          {outputText || t('No output yet.')}
        </pre>
      ) : null}
    </>
  );
  return (
    <section ref={setCardElement} className="code-card" aria-label={t('Code')}>
      <div className="code-card__head">
        {branchMenu}
        {status.host ? <SshHostChip host={status.host} /> : null}
        {headRequest ? <HostRequestChip kind={headRequest.kind} pr={headRequest.pr} onOpen={() => host.openTab(headRequest.pr.url)} /> : null}
        <span className="code-card__space" />
        {reviewsProject ? <CodeIconButton label={t('Review Project repositories')} onClick={() => setReviewRepositories(true)}>
          <FolderGit2 size={16} strokeWidth={1.75} aria-hidden />
        </CodeIconButton> : null}
        {status.repo && targets.length > 0 ? <OpenInMenu targets={targets} onOpen={openTarget} /> : null}
        {status.repo ? (
          <CodeIconButton label={t('Go to file')} keys={chordKeys('Command+P')} onClick={() => void perform({type: 'finder', open: true})}>
            <Search size={14} strokeWidth={2} aria-hidden />
          </CodeIconButton>
        ) : null}
        {gitSplit}
      </div>
      {status.agent ? <HostAgentNotice agent={status.agent} /> : null}
      {showsSetup ? (
        <SetupCard
          setup={setup!}
          onCancel={() => quietly('cancelSetup')}
          onDismiss={() => quietly('dismissSetup', {}, refresh)}
          onShowOutput={setup!.runId ? () => void (perform({type: 'tab', tab: 'scripts'}), perform({type: 'showRun', id: setup!.runId!})) : null}
        />
      ) : null}
      {isMerging ? <MergeWorktree openFile={openFile} onOpenFile={onOpenFile} onClose={() => setMerging(false)} onCommit={() => {
        invalidateCode(sessionId, ['commitPreview']);
        void perform({type: 'compose', action: 'commit'});
      }} /> : null}
      <div role="tablist" aria-label={t('Code')} className="code-tabs" onKeyDown={moveTab}>
        {tabs.map(item => (
          <button
            key={item.id}
            type="button"
            role="tab"
            id={domId(item.id)}
            aria-selected={card.tab === item.id}
            aria-controls={domId('panel')}
            aria-label={item.count > 0 ? `${item.label} ${item.count}` : item.label}
            tabIndex={card.tab === item.id ? 0 : -1}
            className="code-tab"
            onClick={() => void perform({type: 'tab', tab: item.id})}
          >
            <span className="code-tab__label">{item.label}</span>
            {item.count > 0 ? (
              <span className="code-muted code-tabular" aria-hidden>
                {item.count}
              </span>
            ) : null}
          </button>
        ))}
      </div>
      {/* Rows keep their height and the card scrolls; a column would otherwise squeeze them to fit. */}
      <div role="tabpanel" id={domId('panel')} aria-labelledby={domId(card.tab)} className="code-panel">
        {card.tab === 'changes' ? (status.repo ? changesTab : reviewsProject ? (
          <CodeEmpty><button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => setReviewRepositories(true)}>{t('Review Project repositories')}</button></CodeEmpty>
        ) : <CodeEmpty>{t('This folder is not a git repository.')}</CodeEmpty>) : card.tab === 'scripts' ? scriptsTab : <PreviewServers servers={servers} isRemote={Boolean(status.host)} />}
      </div>
      {commitDialog ? <CommitReviewDialog commits={compare?.commits ?? []} onClose={() => setCommitDialog(false)} onOpen={showCommit} /> : null}
      {reviewRepositories && reviewsProject ? <ProjectRepositoryReview onClose={() => setReviewRepositories(false)} /> : null}
      {status.repo ? <NewBranchDialog card={card} perform={perform} status={status} onCancelSetup={() => quietly('cancelSetup')} /> : null}
      {status.repo ? <WorktreesDialog card={card} perform={perform} /> : null}
      {status.repo ? <IssuesDialog card={card} perform={perform} host={codeHost?.host?.kind === 'github' ? null : codeHost?.host ?? null} /> : null}
      {card.dialog === 'review' && pr ? <Suspense fallback={<LoadingRows kind="source" label={t('Loading review…')} />}>
        <ReviewDialog number={pr.number} onClose={() => void perform({type: 'dialog', dialog: null})} />
      </Suspense> : null}
      {card.dialog === 'github-account' ? <GitHubAccountDialog onClose={() => void perform({type: 'dialog', dialog: null})} /> : null}
      {stack && stackMergeOpen ? (
        <Dialog
          title={t('Stack merge')}
          description={t('Merges {1} stacked branches bottom-up into {2}.', stack.layers.length, stack.rootBase ?? 'main')}
          isOpen
          width={440}
          canDismiss={stackBusy === null}
          onClose={() => setStackMergeOpen(false)}
          footer={
            <>
              <button type="button" className="kit-button kit-button--secondary" disabled={stackBusy !== null} onClick={() => setStackMergeOpen(false)}>
                {t('Cancel')}
              </button>
              <button type="button" className="kit-button kit-button--default" disabled={stackBusy !== null} onClick={() => void runStackMerge()}>
                {stackBusy === 'merge' ? t('Merging…') : t('Merge stack')}
              </button>
            </>
          }
        >
          <div className="code-form">
            <ol className="code-stack-list">
              {stack.layers.map(layer => (
                <li key={layer.branch} className="aux-ltr">
                  <span title={layer.branch}>{layer.branch}</span>
                  <span className="code-muted" title={layer.base}>→ {layer.base}{layer.pr ? ` · #${layer.pr.number}` : ''}</span>
                </li>
              ))}
            </ol>
            <div className="code-form__row" role="radiogroup" aria-label={t('Merge method')}>
              {([
                ['squash', t('Squash')],
                ['merge', t('Merge commit')],
                ['rebase', t('Rebase')],
              ] as const).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={stackMergeMethod === value}
                  className={`kit-button kit-button--sm ${stackMergeMethod === value ? 'kit-button--default' : 'kit-button--outline'}`}
                  onClick={() => setStackMergeMethod(value)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </Dialog>
      ) : null}
      {stackConflict ? (
        <Dialog
          title={t('Stack rebase paused on conflict')}
          className="code-stack-conflict"
          description={t('Rebasing {1} onto {2} hit a conflict and was aborted cleanly.', stackConflict.branch, stackConflict.onto)}
          isOpen
          width={440}
          onClose={() => setStackConflict(null)}
          footer={<>
            <button type="button" className="kit-button kit-button--secondary kit-button--sm" onClick={() => setStackConflict(null)}>
              {t('Done')}
            </button>
            <ResolveConflictsButton prompt={buildConflictResolutionPrompt({operation: 'rebase', branch: stackConflict.branch,
              base: stackConflict.onto, files: stackConflict.files})} onDraft={() => setStackConflict(null)} />
          </>}
        >
          <div className="code-form">
            {stackConflict.files.length > 0 ? (
              <ul className="code-stack-list">
                {stackConflict.files.map(file => (
                  <li key={file}><code title={file}>{file}</code></li>
                ))}
              </ul>
            ) : (
              <p className="code-muted">{stackConflict.message}</p>
            )}
          </div>
        </Dialog>
      ) : null}
    </section>
  );
}
