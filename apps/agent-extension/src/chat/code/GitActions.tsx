/* See THIRD_PARTY.md for applicable source credits. */
import {ChevronDown, X} from 'lucide-react';
import {useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode, type Ref} from 'react';
import {DialogError, Skeleton, Switch} from '../../settings/kit/Kit.tsx';
import {useTooltip} from '../../kit/Tooltip.tsx';
import {Menu} from '../composer/view/Menus.tsx';
import {providerName} from '../composer/models.ts';
import {t} from '../../strings/t.ts';
import {codeError, COMMENT_CHARS, type DraftWriter, type GitChoice, type PullRequestDraft} from './code.ts';
import {invalidateCode, useCode} from './data.ts';
import {CodeEmpty, CodeIconButton, CodeSpinner, useCodeHost} from './parts.tsx';
import {HOST_NAMES, requestWords, type HostRef} from './hosts.tsx';

type CommitScope = {all: true} | {staged: true} | {paths: string[]};
type CommitPreview = {revision: string; files: {path: string; status: string; previous?: string}[]; stagedFiles?: string[]};
type CommitInput = {scope: CommitScope; revision: string; message: string};
const writerLabel = (writer: DraftWriter) => t('Drafted with {1} · {2}', writer.name ?? writer.modelId, providerName(writer.provider));

// What was typed in a panel, per chat (and per pull request head), for the page's life.
const commitMessages = new Map<string, string>();
const pullRequestWords = new Map<string, {title: string; body: string}>();
/** A commit was made: its message is spent. */
export const forgetCommitMessage = (sessionId: string): boolean => commitMessages.delete(sessionId);

/**
 * The split button: its face runs the action that fits now, keeping its width while the action runs (the running
 * word sits in the same cell); ▾ opens `more`. With nothing to run, a quiet word says where the branch stands and
 * its tooltip says why.
 */
export function GitSplitButton({primary, resting, pendingWord, isPending, isDisabled, onRun, more, groupRef}: {
  primary: GitChoice | null; resting: {label: string; hint: string}; pendingWord: string; isPending: boolean; isDisabled: boolean;
  onRun(): void; more: ReactNode; groupRef: Ref<HTMLDivElement>;
}) {
  const tooltip = useTooltip(primary ? undefined : resting.hint);
  return (
    <div ref={groupRef} className="code-git" role="group" aria-label={t('Git')} data-split={primary ? '' : undefined}>
      {primary ? (
        <button type="button" className="kit-button kit-button--ghost kit-button--xs code-git__run" disabled={isDisabled} aria-busy={isPending || undefined}
          aria-label={isPending ? pendingWord : primary.label} onClick={() => (isPending ? undefined : onRun())}>
          <span className="code-git__face" data-shown={isPending ? undefined : ''} aria-hidden>{primary.label}</span>
          <span className="code-git__face" data-shown={isPending ? '' : undefined} aria-hidden><span className="kit-spinner" />{pendingWord}</span>
        </button>
      ) : (
        <span className="code-git__state" tabIndex={0} aria-description={resting.hint} {...tooltip.trigger}>{resting.label}{tooltip.tip}</span>
      )}
      {more ? (
        <Menu label={t('More git actions')} icon={ChevronDown} iconSize={14} isIconOnly width={240} triggerClassName="kit-button kit-button--ghost kit-button--xs code-git__more">
          {more}
        </Menu>
      ) : null}
    </div>
  );
}

/** A panel's frame: its title and line, Close, Escape to close, and the focus taken as it opens. */
function GitPanel({label, title, line, isPending, onClose, onSubmit, children, actions, error}: {
  label: string; title: string; line: string; isPending: boolean; onClose(): void; onSubmit(event: FormEvent): void;
  children: ReactNode; actions: ReactNode; error: string | undefined;
}) {
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    const element = form.current!;
    element.scrollIntoView({block: 'nearest'});
    if (!element.contains(document.activeElement)) element.focus({preventScroll: true});
  }, []);
  const closeOnEscape = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || isPending || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  };
  return (
    <form ref={form} className="code-git-panel" aria-label={label} tabIndex={-1} onSubmit={onSubmit} onKeyDown={closeOnEscape}>
      <div className="code-git-panel__head">
        <span className="code-git-panel__title">{title}</span>
        <CodeIconButton label={t('Close')} isDisabled={isPending} onClick={onClose}><X size={14} strokeWidth={1.75} aria-hidden /></CodeIconButton>
      </div>
      <p className="code-git-panel__line">{line}</p>
      {children}
      <DialogError message={error} />
      <div className="code-git-panel__actions">{actions}</div>
    </form>
  );
}

const statusWord = (status: string) => (status === 'D' ? t('Deleted') : status === 'A' ? t('Added') : status === 'R' ? t('Renamed') : t('Modified'));

/** Commit: the files to commit, chosen one by one or all, and the message, typed or suggested by the chat's model. */
export function CommitPanel({action, branch, canWrite, isPending, isAgentBusy, failure, onClose, onCommit}: {
  action: GitChoice; branch: string | null | undefined; canWrite: boolean; isPending: boolean; isAgentBusy: boolean;
  failure: string | null; onClose(): void; onCommit(input: CommitInput): void;
}) {
  const {api, sessionId} = useCodeHost();
  const {data, error} = useCode<CommitPreview>(api, sessionId, 'commitPreview', {}, {staleTime: Infinity});
  const [selection, setSelection] = useState<{revision: string; scope: CommitScope}>();
  const [message, setMessage] = useState(() => commitMessages.get(sessionId) ?? '');
  const [writer, setWriter] = useState<DraftWriter>();
  const [drafting, setDrafting] = useState(false);
  const [draftError, setDraftError] = useState<unknown>(null);
  const scope = selection?.revision === data?.revision ? selection?.scope : undefined;
  const staged = new Set(data?.stagedFiles);
  const stagedOnly = scope && 'staged' in scope;
  let selected: string[] = [];
  if (scope && 'all' in scope) selected = data?.files.map(file => file.path) ?? [];
  if (scope && 'paths' in scope) selected = scope.paths;
  if (stagedOnly) selected = data?.stagedFiles ?? [];
  const allSelected = !stagedOnly && selected.length === data?.files.length;
  const isLocked = isPending || isAgentBusy;
  const write = (value: string) => (commitMessages.set(sessionId, value), setMessage(value));
  const suggest = async () => {
    if (!data || !scope) return;
    setDrafting(true);
    setDraftError(null);
    try {
      const draft = await api.mutate<{message: string; writer?: DraftWriter}>('suggestCommit', {scope, revision: data.revision});
      write(draft.message);
      setWriter(draft.writer);
    } catch (error) {
      setDraftError(error);
      invalidateCode(sessionId, ['commitPreview']);
    } finally {
      setDrafting(false);
    }
  };
  const change = (scope: CommitScope) => {
    if (data) setSelection({revision: data.revision, scope});
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!isLocked && !drafting && !error && data && scope && selected.length && message.trim())
      onCommit({scope, revision: data.revision, message: message.trim()});
  };
  let confirmLabel = action.label;
  if (action.action === 'commit') {
    confirmLabel = scope && 'all' in scope ? t('Commit all') : t('Commit selected');
    if (stagedOnly) confirmLabel = t('Commit staged');
  }
  const problem = error || draftError || failure;
  return (
    <GitPanel label={t('Commit changes')} title={t('Commit changes')} line={branch ? t('Choose which changes to commit on {1}.', branch) : t('Choose which changes to commit.')}
      isPending={isPending} onClose={onClose} onSubmit={submit} error={problem ? codeError(problem) : undefined}
      actions={<>
        {canWrite && data?.files.length ? <button type="button" className="kit-button kit-button--outline kit-button--xs" disabled={isLocked || drafting || !!error || !selected.length}
          onClick={() => void suggest()}>{drafting ? <CodeSpinner /> : null}{t('Suggest message')}</button> : null}
        <span className="code-git-panel__end">
          <button type="button" className="kit-button kit-button--ghost kit-button--xs" disabled={isPending} onClick={onClose}>{t('Cancel')}</button>
          <button type="submit" className="kit-button kit-button--default kit-button--xs" disabled={isLocked || drafting || !!error || !selected.length || !message.trim()}>
            {isPending ? <CodeSpinner /> : null}{confirmLabel}
          </button>
        </span>
      </>}>
      {!data && !error ? <div className="code-git-panel__loading"><Skeleton width="60%" height={16} /><Skeleton width="100%" height={16} /><Skeleton width="100%" height={56} /></div> : null}
      {error ? <button type="button" className="kit-button kit-button--outline kit-button--xs code-git-panel__retry" onClick={() => invalidateCode(sessionId, ['commitPreview'])}>{t('Retry')}</button> : null}
      {data?.files.length === 0 ? <CodeEmpty>{t('Nothing to commit.')}</CodeEmpty> : null}
      {data && data.files.length > 0 ? <>
        <div className="code-form__row code-commit-scope">
          <span className="code-muted" aria-live="polite">{stagedOnly ? t('Only staged changes') : t('{1} of {2} files selected', selected.length, data.files.length)}</span>
          {staged.size > 0 ? <button type="button" className="kit-button kit-button--outline kit-button--xs" disabled={isLocked || drafting}
            aria-pressed={Boolean(stagedOnly)} onClick={() => change(stagedOnly ? {paths: data.stagedFiles ?? []} : {staged: true})}>{t('Staged only ({1})', staged.size)}</button> : null}
          <button type="button" className="kit-button kit-button--ghost kit-button--xs" disabled={isLocked || drafting}
            onClick={() => change(allSelected ? {paths: []} : {all: true})}>
            {allSelected ? t('Clear selection') : t('Select all')}
          </button>
        </div>
        <div className="code-commit-files" role="group" aria-label={t('Changed files')}>
          {data.files.map(file => {
            const checked = selected.includes(file.path);
            return <label className="code-form__check code-commit-file" key={file.path}>
              <input type="checkbox" className="kit-checkbox" checked={checked} disabled={isLocked || drafting || stagedOnly} onChange={() => change({
                paths: checked ? selected.filter(path => path !== file.path) : [...selected, file.path],
              })} />
              <span className="aux-ltr">{file.previous ? t('{1} → {2}', file.previous, file.path) : file.path}</span>
              {staged.has(file.path) ? <span className="code-staged">{t('Staged')}</span> : null}
              <span className="code-muted">{statusWord(file.status)}</span>
            </label>;
          })}
        </div>
        <textarea className="kit-input code-git-panel__field" rows={3} aria-label={t('Commit message')} placeholder={t('Commit message')} autoFocus maxLength={COMMENT_CHARS}
          value={message} disabled={isLocked || drafting} onChange={event => write(event.target.value)} />
        {writer ? <p className="code-git-panel__line" role="status">{writerLabel(writer)}</p> : null}
      </> : null}
    </GitPanel>
  );
}

/** The pull request the pushed branch would open, its title and description drafted, to read and change first: on GitHub
 * as it always has; on GitLab (a merge request) or Bitbucket, named as such, with a Draft switch, since those hosts take a
 * draft as they open one. */
export function PullRequestPanel({sessionId, draft, isPending, isAgentBusy, failure, onClose, onOpen}: {
  sessionId: string; draft: PullRequestDraft & {host?: HostRef}; isPending: boolean; isAgentBusy: boolean; failure: string | null;
  onClose(): void; onOpen(title: string, body: string, isDraft?: boolean): void;
}) {
  const key = `${sessionId}\u0000${draft.head}`;
  const [words, setWords] = useState(() => pullRequestWords.get(key) ?? {title: draft.title, body: draft.body});
  const change = (next: Partial<typeof words>) => setWords(current => {
    const changed = {...current, ...next};
    pullRequestWords.set(key, changed);
    return changed;
  });
  const [isDraft, setDraft] = useState(false);
  const isLocked = isPending || isAgentBusy;
  const host = draft.host, request = host ? requestWords(host.kind) : null;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!isLocked && words.title.trim()) onOpen(words.title.trim(), words.body.trim(), host ? isDraft : undefined);
  };
  const title = request?.review ?? t('Review pull request');
  return (
    <GitPanel label={title} title={title}
      line={host ? t('Open it on {1} from {2} into {3}.', HOST_NAMES[host.kind], draft.branch, draft.base) : t('Open a pull request from {1} into {2}.', draft.branch, draft.base)}
      isPending={isPending} onClose={onClose} onSubmit={submit} error={failure ? codeError(failure) : undefined}
      actions={<>
        <span className="code-git-panel__end">
          <button type="button" className="kit-button kit-button--ghost kit-button--xs" disabled={isPending} onClick={onClose}>{t('Cancel')}</button>
          <button type="submit" className="kit-button kit-button--default kit-button--xs" disabled={isLocked || !words.title.trim()}>
            {isPending ? <CodeSpinner /> : null}{request?.open ?? t('Open pull request')}
          </button>
        </span>
      </>}>
      {host ? <p className="code-git-panel__line">{`${host.host}/${host.path}`}</p> : null}
      {draft.repository ? <p className="code-git-panel__line">{draft.repository} · {draft.login ? `@${draft.login}` : t('GitHub CLI default')}</p> : null}
      {draft.writer ? <p className="code-git-panel__line">{writerLabel(draft.writer)}</p> : null}
      <input className="kit-input code-git-panel__field" aria-label={t('Title')} placeholder={t('Title')} autoFocus value={words.title} maxLength={300} disabled={isLocked}
        onChange={event => change({title: event.target.value})} />
      <textarea className="kit-input code-git-panel__field" aria-label={t('Description')} placeholder={t('Description')} rows={8} maxLength={COMMENT_CHARS} value={words.body}
        disabled={isLocked} onChange={event => change({body: event.target.value})} />
      {host ? <label className="code-merge__switch">
        <span>{t('Draft')}</span>
        <Switch label={t('Draft')} isOn={isDraft} isDisabled={isLocked} onChange={setDraft} />
      </label> : null}
    </GitPanel>
  );
}

/** Forgets a pull request's words once it is open. */
export const forgetPullRequestWords = (sessionId: string, head: string): boolean => pullRequestWords.delete(`${sessionId}\u0000${head}`);
