import {LoadingRows} from '../LoadingRows.tsx';
import {Check, ExternalLink, GitBranch} from 'lucide-react';
import {useEffect, useState, type FormEvent} from 'react';
import {Dialog} from '../../settings/kit/Kit.tsx';
import {Menu, useMenuClose} from '../composer/view/Menus.tsx';
import {t} from '../../strings/t.ts';
import {codeError, CODE_WORDS, type Card, type CardEvent, type CodeStatus, type OpenTarget, type Worktree} from './code.ts';
import {invalidateCode, useCode} from './data.ts';
import {CodeEmpty, CodeSpinner, SetupStages, useCodeHost} from './parts.tsx';
import {MergeWorktree} from './MergeWorktree.tsx';

type Perform = (event: CardEvent) => Promise<unknown>;

export function GitHubAccountDialog({onClose}: {onClose(): void}) {
  const {api, sessionId} = useCodeHost();
  const {data, error} = useCode<{login: string | null; accounts: {login: string; active: boolean}[]}>(api, sessionId, 'githubAccounts', {}, {refetchOnFocus: true});
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const choose = async (login: string | null) => {
    setPending(true);
    setFailure(null);
    try {
      await api.mutate('setGithubAccount', {login});
      invalidateCode(sessionId);
      onClose();
    } catch (error) {
      setPending(false);
      setFailure(error);
    }
  };
  const choices = [{login: null, label: t('GitHub CLI default')}, ...(data?.accounts ?? []).map(account => ({
    login: account.login, label: `@${account.login}`,
  }))];
  return (
    <Dialog title={t('GitHub account')} description={t('Choose which GitHub CLI account Aux uses for this Project.')}
      isOpen canDismiss={!pending} onClose={onClose} error={error || failure ? codeError(error || failure) : undefined}
      footer={<button type="button" className="kit-button kit-button--secondary" disabled={pending} onClick={onClose}>{t('Cancel')}</button>}>
      <div className="code-form">
        {!data && !error ? <LoadingRows /> : null}
        {choices.map(({login, label}) => (
          <button key={login ?? ''} type="button" className="kit-button kit-button--outline code-form__row"
            disabled={pending || (!data && login !== null)} aria-pressed={data?.login === login} onClick={() => void choose(login)}>
            {label}{data?.login === login ? <Check size={14} aria-hidden /> : null}
          </button>
        ))}
      </div>
    </Dialog>
  );
}

function MenuChoice({label, isChosen, onChoose}: {label: string; isChosen?: boolean; onChoose(): void}) {
  const close = useMenuClose();
  return (
    <button type="button" className="kit-menu__item" role="menuitem" onClick={() => (onChoose(), close())}>
      <span className="code-menu__label">{label}</span>
      {isChosen ? <Check size={14} strokeWidth={2} aria-hidden /> : null}
    </button>
  );
}

/**
 * New branch: a worktree for this chat on a new branch, from the branch the user picks, with the project's setup
 * script when it has one. While it's made, its stages show here, and Cancel stops it.
 */
export function NewBranchDialog({card, perform, status, onCancelSetup}: {card: Card; perform: Perform; status: CodeStatus; onCancelSetup(): void}) {
  const {api, sessionId} = useCodeHost();
  const isOpen = card.phase === 'branching' || card.phase === 'creating';
  const isCreating = card.phase === 'creating';
  const branches = useCode<{branches: string[]}>(api, sessionId, 'branches', {}, {enabled: isOpen, staleTime: 5_000}).data;
  const [name, setName] = useState('');
  const [from, setFrom] = useState<string | null>(null);
  const [runsSetup, setRunsSetup] = useState(true);
  const start = from ?? status.base ?? status.branch ?? '';
  const script = status.setupScript;
  const choices = [...new Set([status.branch, status.base, ...(branches?.branches ?? [])].filter((branch): branch is string => !!branch && branch !== 'HEAD'))];
  const formId = `new-branch-${sessionId}`;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!isCreating) void perform({type: 'create', input: {base: start, ...(name.trim() ? {name: name.trim()} : {}), ...(script ? {setup: runsSetup} : {})}});
  };
  useEffect(() => {
    if (isOpen) setName(''), setFrom(null), setRunsSetup(true);
  }, [isOpen]);
  return (
    <Dialog
      title={t('New branch')}
      description={start === status.branch ? t('The agent works in a worktree on the new branch from now on. Your checkout, and any changes in it, stay as they are.') : t('The agent works in a worktree on the new branch from now on, starting from {1}. Your checkout, and any changes in it, stay as they are.', start)}
      isOpen={isOpen}
      error={card.failure ? codeError(card.failure) : undefined}
      canDismiss={card.phase === 'branching'}
      onClose={() => (card.phase === 'branching' ? void perform({type: 'closeBranch'}) : undefined)}
      footer={
        <>
          {isCreating ? (
            <button type="button" className="kit-button kit-button--outline" onClick={onCancelSetup}>
              {t('Cancel')}
            </button>
          ) : (
            <button type="button" className="kit-button kit-button--secondary" onClick={() => void perform({type: 'closeBranch'})}>
              {t('Cancel')}
            </button>
          )}
          <button type="submit" form={formId} className="kit-button kit-button--default" disabled={isCreating}>
            {isCreating ? <CodeSpinner /> : null}
            <span>{t('Create branch')}</span>
          </button>
        </>
      }
    >
      {isCreating && status.setup?.phase === 'running' ? (
        <SetupStages setup={status.setup} />
      ) : (
        <form id={formId} className="code-form" onSubmit={submit}>
          <input className="kit-input" autoFocus aria-label={t('Branch name')} placeholder={t('Branch name (optional)')} value={name} disabled={isCreating} onChange={event => setName(event.target.value)} />
          <div className="code-form__row">
            <span className="code-muted">{t('From')}</span>
            <Menu label={start} icon={GitBranch} width={224} maxHeight={288} triggerClassName="kit-button kit-button--outline kit-button--sm code-branch-trigger">
              {choices.map(branch => (
                <MenuChoice key={branch} label={branch} isChosen={branch === start} onChoose={() => setFrom(branch)} />
              ))}
            </Menu>
          </div>
          {script ? (
            <label className="code-form__check">
              <input type="checkbox" checked={runsSetup} onChange={event => setRunsSetup(event.target.checked)} />
              <span>{t('Run {1} once it’s made', script)}</span>
            </label>
          ) : null}
        </form>
      )}
    </Dialog>
  );
}

export function WorktreesDialog({card, perform}: {card: Card; perform: Perform}) {
  const {api, sessionId, confirm} = useCodeHost();
  const isOpen = card.dialog === 'worktrees';
  const query = useCode<{worktrees: Worktree[]}>(api, sessionId, 'worktrees', {}, {enabled: isOpen});
  const [merging, setMerging] = useState<string | null>(null);
  useEffect(() => { if (!isOpen) setMerging(null); }, [isOpen]);
  const worktrees = query.data?.worktrees ?? [];
  const isRemoving = card.phase === 'acting' && (card.action === 'removeWorktree' || card.action === 'cleanupWorktrees');
  const cleanableCount = worktrees.filter(worktree => worktree.removable && (worktree.merged || worktree.missing)).length;
  const remove = (worktree: Worktree) =>
    confirm({title: t('Remove worktree?'), description: t('Deletes the folder of {1}. The branch and its commits stay.', worktree.branch ?? ''), action: CODE_WORDS.remove}, () => perform({type: 'act', action: 'removeWorktree', input: {path: worktree.path}}));
  const cleanupMerged = () =>
    confirm({
      title: t('Clean up merged worktrees?'),
      description: t('Removes {1} clean merged or missing worktrees. Branches and dirty worktrees stay untouched.', cleanableCount),
      action: t('Clean up'),
    }, () => perform({type: 'act', action: 'cleanupWorktrees'}));
  const states = (worktree: Worktree) =>
    [
      worktree.current && CODE_WORDS.thisChat,
      worktree.running && CODE_WORDS.working,
      worktree.dirty && CODE_WORDS.hasChanges,
      worktree.locked && CODE_WORDS.locked,
      worktree.merged && CODE_WORDS.merged,
      worktree.archived && CODE_WORDS.archivedChat,
      worktree.deleted && CODE_WORDS.deletedChat,
      worktree.missing && CODE_WORDS.folderMissing,
    ].filter((word): word is string => !!word);
  return (
    <Dialog
      title={t('Worktrees')}
      description={t('The worktrees New branch made in this repository. Removing one deletes its folder; its branch stays.')}
      isOpen={isOpen}
      error={card.failure ? codeError(card.failure) : undefined}
      onClose={() => void perform({type: 'dialog', dialog: null})}
      footer={
        <>
          {cleanableCount > 0 ? (
            <button type="button" className="kit-button kit-button--outline settings-form__left" disabled={isRemoving} onClick={cleanupMerged}>
              {t('Clean up merged ({1})', cleanableCount)}
            </button>
          ) : null}
          <button type="button" className="kit-button kit-button--secondary" onClick={() => void perform({type: 'dialog', dialog: null})}>
            {t('Done')}
          </button>
        </>
      }
    >
      {merging ? <MergeWorktree worktree={merging} onClose={() => (setMerging(null), invalidateCode(sessionId, ['worktrees']))}
        onDraft={() => void perform({type: 'dialog', dialog: null})} /> : <div className="code-worktrees">
        {query.error ? (
          <CodeEmpty>{codeError(query.error)}</CodeEmpty>
        ) : !query.data ? (
          <LoadingRows />
        ) : (
          worktrees.map(worktree => (
            <div key={worktree.path} className="code-worktree" title={worktree.path}>
              <GitBranch className="code-muted" size={14} strokeWidth={2} aria-hidden />
              <div className="code-worktree__words">
                <span>{worktree.branch ?? worktree.path.split('/').pop()}</span>
                <span className="code-muted">{[worktree.title, ...states(worktree)].filter(Boolean).join(' · ')}</span>
              </div>
              {worktree.branch && !worktree.merged && !worktree.missing ? (
                <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={isRemoving} onClick={() => setMerging(worktree.path)}>{t('Merge…')}</button>
              ) : null}
              <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={!worktree.removable || isRemoving} onClick={() => remove(worktree)}>
                {CODE_WORDS.remove}
              </button>
            </div>
          ))
        )}
      </div>}
    </Dialog>
  );
}

export {IssuesDialog} from './IssuesDialog.tsx';

export function OpenInMenu({targets, onOpen}: {targets: OpenTarget[]; onOpen(target: OpenTarget): void}) {
  return (
    <Menu label={t('Open in…')} icon={ExternalLink} isIconOnly width={192} triggerClassName="kit-button kit-button--ghost kit-button--icon-xs code-icon-button">
      {targets.map(target => (
        <MenuChoice key={target.id} label={target.label} onChoose={() => onOpen(target)} />
      ))}
    </Menu>
  );
}
