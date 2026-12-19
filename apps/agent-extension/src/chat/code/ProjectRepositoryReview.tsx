import {LoadingRows} from '../LoadingRows.tsx';
import {ChevronRight, FolderGit2, GitBranch, RefreshCw, X} from 'lucide-react';
import {useState} from 'react';
import {Dialog} from '../../settings/kit/Kit.tsx';
import {t} from '../../strings/t.ts';
import {codeError} from './code.ts';
import {invalidateCode, useCode} from './data.ts';
import {CodeEmpty, PatchLines, useCodeHost} from './parts.tsx';
import './project-repository-review.css';

type Repository = {id: string; name: string; root: string; selected: boolean; canRemove: boolean; worktreeChatId: string | null};
type Membership = {repositories: Repository[]; additionalCount: number; limit: number};
type File = {path: string; status: 'added' | 'modified' | 'deleted' | 'renamed' | 'conflict'; from?: string};
type Group = {id: string; name: string} & ({branch: string | null; files: File[]; total: number} | {error: true});
const FILE_STATE = {added: t('Added'), modified: t('Modified'), deleted: t('Deleted'), renamed: t('Renamed'), conflict: t('Conflict')};
const READS = ['projectReviewRepositories', 'projectReviewChanges', 'projectReviewFile'];

function ReviewFile({repositoryId, file}: {repositoryId: string; file: File}) {
  const {api, sessionId} = useCodeHost();
  const [open, setOpen] = useState(false);
  const {data, error} = useCode<{patch: string; truncated: boolean}>(api, sessionId, 'projectReviewFile', {repositoryId, path: file.path},
    {enabled: open, staleTime: 1_000});
  return (
    <>
      <button type="button" className="code-row" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        <ChevronRight className="code-chevron" data-open={open || undefined} size={14} strokeWidth={2} aria-hidden />
        <span className="code-row__name project-repository-review__path">{file.from ? t('{1} → {2}', file.from, file.path) : file.path}</span>
        <span className="code-muted">{FILE_STATE[file.status]}</span>
      </button>
      {open ? (
        <div className="code-well code-diff">
          {error ? <CodeEmpty>{codeError(error)}</CodeEmpty> : !data ? <LoadingRows kind="source" /> :
            data.patch ? <PatchLines patch={data.patch} /> : <CodeEmpty>{t('No text diff to show.')}</CodeEmpty>}
          {data?.truncated ? <CodeEmpty>{t('Showing the first part of this large diff.')}</CodeEmpty> : null}
        </div>
      ) : null}
    </>
  );
}

export function ProjectRepositoryReview({onClose}: {onClose(): void}) {
  const {api, sessionId, pickFolder, openChat} = useCodeHost();
  const membership = useCode<Membership>(api, sessionId, 'projectReviewRepositories', {}, {staleTime: 1_000});
  const changed = useCode<{groups: Group[]}>(api, sessionId, 'projectReviewChanges', {}, {enabled: !!membership.data, staleTime: 1_000});
  const [local, setLocal] = useState<Membership>();
  const [error, setError] = useState<unknown>();
  const [pending, setPending] = useState(false);
  const [opening, setOpening] = useState<string>();
  const current = local ?? membership.data;
  const selected = current?.repositories.filter(repository => repository.selected).map(repository => repository.id) ?? [];
  const apply = async (action: () => Promise<Membership | undefined>) => {
    if (pending) return;
    setError(undefined);
    setPending(true);
    try {
      const next = await action();
      if (next) {
        setLocal(next);
        invalidateCode(sessionId, READS);
      }
    } catch (failure) {
      setError(failure);
    } finally {
      setPending(false);
    }
  };
  const add = () => apply(async () => {
    const chosen = await pickFolder?.();
    return chosen?.path ? api.mutate<Membership>('addProjectReviewRepository', {path: chosen.path}) : undefined;
  });
  const select = (id: string) => apply(() => api.mutate<Membership>('selectProjectReviewRepositories', {
    repositoryIds: selected.includes(id) ? selected.filter(repo => repo !== id) : [...selected, id],
  }));
  const openWorktree = (id: string) => apply(async () => {
    setOpening(id);
    try {
      const {chatId} = await api.mutate<{chatId: string}>('openProjectRepositoryWorktree', {repositoryId: id});
      invalidateCode(sessionId, READS);
      onClose();
      openChat?.(chatId);
    } finally {
      setOpening(undefined);
    }
    return undefined;
  });
  const groups = changed.data?.groups.filter(group => selected.includes(group.id));
  return (
    <Dialog title={t('Project repositories')} description={t('Choose which checkouts to review in this chat. Diffs show their current working trees.')}
      isOpen canDismiss={!pending} onClose={onClose} width={660} error={error || membership.error ? codeError(error || membership.error) : undefined}
      footer={<>
        <button type="button" className="kit-button kit-button--ghost kit-button--icon" title={t('Refresh')} aria-label={t('Refresh')} disabled={pending}
          onClick={() => { setLocal(undefined); invalidateCode(sessionId, READS); }}><RefreshCw size={16} aria-hidden /></button>
        {pickFolder && current ? <button type="button" className="kit-button kit-button--outline" disabled={pending || current.additionalCount >= current.limit}
          onClick={() => void add()}><FolderGit2 size={16} aria-hidden />{t('Add repository')}</button> : null}
        <button type="button" className="kit-button kit-button--default" disabled={pending} onClick={onClose}>{t('Done')}</button>
      </>}>
      {!current ? !membership.error ? <LoadingRows /> : null : (
        <div className="project-repository-review">
          {!current.repositories.length ? <CodeEmpty>{t('Add a Git repository to start reviewing changes.')}</CodeEmpty> : (
            <div className="code-commit-files" role="group" aria-label={t('Selected repositories')}>
              {current.repositories.map(repo => (
                <div className="project-repository-review__choice" key={repo.id}>
                  <label className="code-form__check" title={repo.root}>
                    <input className="kit-checkbox" type="checkbox" checked={repo.selected} disabled={pending} onChange={() => void select(repo.id)} />
                    <span className="project-repository-review__caption">{repo.name}<small className="code-muted">{repo.root}</small></span>
                  </label>
                  {repo.canRemove ? <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs" disabled={pending}
                    aria-label={t('Remove {1} from Project', repo.name)} title={t('Remove {1} from Project', repo.name)}
                    onClick={() => void apply(() => api.mutate<Membership>('removeProjectReviewRepository', {repositoryId: repo.id}))}>
                    <X size={15} aria-hidden />
                  </button> : null}
                </div>
              ))}
            </div>
          )}
          {selected.length && changed.error ? <CodeEmpty>{codeError(changed.error)}</CodeEmpty> : null}
          {selected.length && !changed.error && !groups?.length ? <LoadingRows /> : null}
          {groups?.map(group => {
            const worktreeChatId = current.repositories.find(repo => repo.id === group.id)?.worktreeChatId;
            return (
              <section key={group.id} className="project-repository-review__group">
                <div className="project-repository-review__heading">
                  <h3>{group.name}{'branch' in group && group.branch ? <span className="code-muted">{group.branch}</span> : null}</h3>
                  {openChat && !('error' in group) && worktreeChatId !== sessionId ?
                    <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={pending}
                      onClick={() => void openWorktree(group.id)} title={t('Work in a separate checkout for this repository.')}>
                      <GitBranch size={15} aria-hidden />
                      {opening === group.id ? t('Opening…') : worktreeChatId ? t('Open chat') : t('Open worktree chat')}
                    </button> : null}
                </div>
                {'error' in group ? <CodeEmpty>{t('This checkout could not be read. Check its folder and refresh.')}</CodeEmpty> :
                  !group.files.length ? <CodeEmpty>{t('No changed files.')}</CodeEmpty> : (
                    <>
                      {group.files.map(file => <ReviewFile key={file.path} repositoryId={group.id} file={file} />)}
                      {group.files.length < group.total ? <CodeEmpty>{t('Showing {1} of {2} files', group.files.length, group.total)}</CodeEmpty> : null}
                    </>
                  )}
              </section>
            );
          })}
        </div>
      )}
    </Dialog>
  );
}
