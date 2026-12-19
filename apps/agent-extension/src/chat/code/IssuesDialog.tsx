import {LoadingRows} from '../LoadingRows.tsx';
import {CircleDot, CircleDotDashed, ExternalLink, Pencil, Plus, RotateCcw} from 'lucide-react';
import {useEffect, useId, useState, type FormEvent} from 'react';
import {Dialog, RowMenu, Select} from '../../settings/kit/Kit.tsx';
import {DaemonError} from '../../platform/daemon.ts';
import {t} from '../../strings/t.ts';
import {codeError, COMMENT_CHARS, type Card, type CardEvent, type Issue} from './code.ts';
import {invalidateCode, useCode} from './data.ts';
import {CodeEmpty, CodeSpinner, useCodeHost} from './parts.tsx';
import {HOST_NAMES, type HostRef} from './hosts.tsx';
import './issues.css';

type Status = 'open' | 'closed' | 'all';
type Action = 'create' | 'edit' | 'close' | 'reopen';
type Reason = 'completed' | 'not planned';
type NameField = 'addLabels' | 'removeLabels' | 'addAssignees' | 'removeAssignees';
type Draft = {action: Action; number?: number; title?: string; body?: string; reason?: Reason} & Partial<Record<NameField, string[]>>;
type IssueDetail = {number: number; title: string; body: string; url: string; labels: {name: string}[]; assignees: {login: string}[]};
type Preview = {revision: string; repository: string; login: string; number?: number; title?: string; fields: Omit<Draft, 'action' | 'number'>};
type Editor = {action: Action; issue?: Issue; detail?: IssueDetail};
type Publication = {draft: Draft; preview: Preview; commandId: string};
type Completion = {url: string};
const STATUS: readonly {value: Status; label: string}[] = [{value: 'open', label: t('Open')}, {value: 'closed', label: t('Closed')}, {value: 'all', label: t('All')}];
const REASONS: readonly {value: Reason; label: string}[] = [{value: 'completed', label: t('Completed')}, {value: 'not planned', label: t('Not planned')}];
const TITLE = {create: t('New issue'), edit: t('Edit issue'), close: t('Close issue'), reopen: t('Reopen issue')};
const CONFIRM = {...TITLE, create: t('Create issue'), edit: t('Update issue')};
const NAME_FIELDS = [
  {key: 'addLabels', label: t('Add labels')},
  {key: 'removeLabels', label: t('Remove labels')},
  {key: 'addAssignees', label: t('Assign to')},
  {key: 'removeAssignees', label: t('Remove assignees')},
] as const;
const names = (lines: string) => [...new Set(lines.split('\n').map(line => line.trim()).filter(Boolean))];

function IssueForm({editor, formId, disabled, onPrepare}: {editor: Editor; formId: string; disabled: boolean; onPrepare(draft: Draft): void}) {
  const [title, setTitle] = useState(editor.detail?.title ?? '');
  const [body, setBody] = useState(editor.detail?.body ?? '');
  const [reason, setReason] = useState<Reason>('completed');
  const [changes, setChanges] = useState<Partial<Record<NameField, string>>>({});
  const [failure, setFailure] = useState<string>();
  const {action, issue, detail} = editor;
  const editsText = action === 'create' || action === 'edit';
  const nameFields = NAME_FIELDS.filter(field => action === 'edit' || field.key.startsWith('add'));
  const hasEdits = action !== 'edit' || title.trim() !== detail?.title || body !== (detail?.body ?? '') || Object.values(changes).some(lines => names(lines).length > 0);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (disabled || !hasEdits) return;
    const draft: Draft = {action, ...(issue ? {number: issue.number} : {})};
    if (editsText) {
      if (!title.trim()) return setFailure(t('Give the issue a title.'));
      if (title.trim() !== detail?.title) draft.title = title.trim();
      if (body !== detail?.body) draft.body = body;
      for (const {key} of nameFields) {
        const values = names(changes[key] ?? '');
        if (values.length > 20 || values.some(value => value.length > 100)) {
          setFailure(t('Use up to 20 labels or GitHub usernames per field, each at most 100 characters.'));
          return;
        }
        if (values.length) draft[key] = values;
      }
    }
    if (action === 'close') draft.reason = reason;
    setFailure(undefined);
    onPrepare(draft);
  };
  return (
    <form className="code-form code-issues-editor" id={formId} onSubmit={submit}>
      {issue ? <p className="code-issues-target"><span className="code-muted">#{issue.number}</span> {issue.title}</p> : null}
      {editsText ? <>
        <label>{t('Title')}<input autoFocus className="kit-input" value={title} required maxLength={256} onChange={event => setTitle(event.target.value)} disabled={disabled} /></label>
        <label>{t('Description')}<textarea className="kit-input" rows={4} value={body} maxLength={COMMENT_CHARS} onChange={event => setBody(event.target.value)} disabled={disabled} /></label>
        {detail?.labels.length || detail?.assignees.length ? <p className="code-issues-target code-muted">
          {detail.labels.length ? t('Labels · {1}', detail.labels.map(label => label.name).join(', ')) : null}
          {detail.labels.length && detail.assignees.length ? ' · ' : null}
          {detail.assignees.length ? t('Assigned to {1}', detail.assignees.map(person => `@${person.login}`).join(', ')) : null}
        </p> : null}
        <details className="code-issues-meta">
          <summary>{t('Labels and assignees')}</summary>
          <p className="code-muted">{t('Enter one exact label or GitHub username per line.')}</p>
          <div className="code-issues-fields">
            {nameFields.map(({key, label}) => <label key={key}>{label}
              <textarea className="kit-input" rows={2} value={changes[key] ?? ''}
                onChange={event => setChanges(previous => ({...previous, [key]: event.target.value}))} disabled={disabled} />
            </label>)}
          </div>
        </details>
      </> : null}
      {action === 'close' ? <label>{t('Reason')}<Select label={t('Reason')} value={reason} options={REASONS} onChange={setReason} isDisabled={disabled} /></label> : null}
      {!hasEdits ? <p className="code-muted code-issues-target">{t('Make a change to review it.')}</p> : null}
      {failure ? <p className="code-issues-target" role="alert">{failure}</p> : null}
    </form>
  );
}

function ReviewIssue({preview}: {preview: Preview}) {
  const {fields, login, repository, number, title} = preview;
  return (
    <div className="code-form code-issues-editor">
      <div className="code-issues-target">
        <strong>{repository}{number ? ` #${number}` : ''}</strong> <span className="code-muted">{`· @${login}`}</span>
        {title ? <div>{title}</div> : null}
      </div>
      <dl className="code-issues-review">
        {fields.title !== undefined ? <><dt>{t('Title')}</dt><dd>{fields.title}</dd></> : null}
        {fields.body !== undefined ? <><dt>{t('Description')}</dt><dd>{fields.body || t('Empty description')}</dd></> : null}
        {fields.reason ? <><dt>{t('Reason')}</dt><dd>{REASONS.find(reason => reason.value === fields.reason)?.label}</dd></> : null}
        {NAME_FIELDS.map(({key, label}) => fields[key]?.length ? <div key={key}><dt>{label}</dt><dd>
          <ul>{fields[key].map(value => <li key={value}>{value}</li>)}</ul>
        </dd></div> : null)}
      </dl>
    </div>
  );
}

/** The repository's issues. `host`: a repository on GitLab or Bitbucket, whose issues are listed, opened and linked to the
 * chat; writing them stays on the host's own pages. */
export function IssuesDialog({card, perform, host}: {card: Card; perform(event: CardEvent): Promise<unknown>; host?: HostRef | null}) {
  if (host) return <HostIssuesDialog card={card} perform={perform} host={host} />;
  return <GitHubIssuesDialog card={card} perform={perform} />;
}

function GitHubIssuesDialog({card, perform}: {card: Card; perform(event: CardEvent): Promise<unknown>}) {
  const {api, sessionId, openTab} = useCodeHost();
  const formId = useId();
  const isOpen = card.dialog === 'issues';
  const [typed, setTyped] = useState('');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<Status>('open');
  const [editor, setEditor] = useState<Editor>();
  const [review, setReview] = useState<Publication>();
  const [failure, setFailure] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [done, setDone] = useState<Completion>();

  useEffect(() => {
    const timer = setTimeout(() => setQuery(typed.trim()), 300);
    return () => clearTimeout(timer);
  }, [typed]);
  useEffect(() => {
    if (!isOpen) {
      setTyped(''); setQuery(''); setStatus('open'); setEditor(undefined); setReview(undefined);
      setFailure(undefined); setDone(undefined); setUncertain(false);
    }
  }, [isOpen]);
  const issues = useCode<{issues: Issue[]}>(api, sessionId, 'issues', {...query ? {query} : {}, ...status !== 'open' ? {state: status} : {}}, {enabled: isOpen && !editor, staleTime: 30_000});
  const isLinking = card.phase === 'acting' && card.action === 'linkIssue';

  const back = () => {
    if (busy) return;
    setFailure(undefined);
    if (review && !uncertain) setReview(undefined);
    else if (editor) { setEditor(undefined); setReview(undefined); setUncertain(false); }
    else void perform({type: 'dialog', dialog: null});
  };
  const edit = async (action: Action, issue?: Issue) => {
    setDone(undefined);
    setFailure(undefined);
    if (action !== 'edit' || !issue) return setEditor({action, ...(issue ? {issue} : {})});
    setBusy(true);
    try {
      const detail = await api.query<IssueDetail>('issueDetails', {number: issue.number});
      setEditor({action, issue, detail});
    } catch (error) { setFailure(error); }
    finally { setBusy(false); }
  };
  const prepare = async (draft: Draft) => {
    setBusy(true);
    setFailure(undefined);
    try {
      const preview = await api.mutate<Preview>('issuePreview', {draft});
      setReview({draft, preview, commandId: crypto.randomUUID()});
    } catch (error) { setFailure(error); }
    finally { setBusy(false); }
  };
  const publish = async (given: Publication) => {
    setBusy(true);
    setFailure(undefined);
    try {
      setDone(await api.mutate<Completion>('issuePublish', {draft: given.draft, revision: given.preview.revision, commandId: given.commandId}));
      invalidateCode(sessionId, ['issues']);
      setReview(undefined);
      setEditor(undefined);
    } catch (error) {
      setFailure(error);
      if (!(error instanceof DaemonError) || error.code === 'TIMEOUT') setUncertain(true);
    } finally { setBusy(false); }
  };

  return (
    <Dialog title={review ? t('Review issue changes') : editor ? TITLE[editor.action] : t('Issues')}
      description={!editor ? t('Manage this repository’s issues and link the ones this chat works on.') : undefined}
      isOpen={isOpen} canDismiss={!busy} onClose={back} width={495}
      error={uncertain ? t('Aux lost the response from GitHub. Check the repository before trying again.') : failure || card.failure ? codeError(failure || card.failure) : undefined}
      footer={<>
        <button type="button" className="kit-button kit-button--secondary" disabled={busy} onClick={back}>
          {review && !uncertain ? t('Back') : editor && !uncertain ? t('Cancel') : t('Done')}
        </button>
        {review && !uncertain ? <button type="button" className="kit-button kit-button--default" disabled={busy} onClick={() => void publish(review)}>
          {busy ? <CodeSpinner /> : null}{CONFIRM[review.draft.action]}
        </button> : null}
        {!review && editor ? <button type="submit" form={formId} className="kit-button kit-button--default" disabled={busy}>
          {busy ? <CodeSpinner /> : null}{t('Review changes')}
        </button> : null}
        {!editor ? <button type="button" className="kit-button kit-button--default" disabled={busy} onClick={() => void edit('create')}>
          <Plus size={16} aria-hidden />{t('New issue')}
        </button> : null}
      </>}>
      {editor ? <div hidden={!!review}><IssueForm editor={editor} disabled={busy} formId={formId} onPrepare={draft => void prepare(draft)} /></div> : null}
      {review ? <ReviewIssue preview={review.preview} /> : null}
      {!editor ? <div className="code-form">
        {done ? <div className="code-issues-actions" role="status">
          <span>{t('Issue updated on GitHub.')}</span>
          {done.url ? <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => openTab(done.url)}>
            {t('Open on GitHub')}<ExternalLink size={13} aria-hidden />
          </button> : null}
        </div> : null}
        <div className="code-issues-actions">
          <input className="kit-input" autoFocus aria-label={t('Search issues')} placeholder={t('Search issues')} maxLength={200}
            value={typed} onChange={event => setTyped(event.target.value)} />
          <Select label={t('Issue status')} value={status} options={STATUS} onChange={setStatus} />
        </div>
        <div className="code-worktrees">
          {issues.error ? <CodeEmpty>{codeError(issues.error)}</CodeEmpty> : !issues.data ? <LoadingRows /> :
            !issues.data.issues.length ? <CodeEmpty>{t('No issues match.')}</CodeEmpty> :
            issues.data.issues.map(issue => {
              const closed = issue.state === 'CLOSED' || status === 'closed', Icon = closed ? CircleDotDashed : CircleDot;
              return (
                <div key={issue.number} className="code-worktree" title={issue.url}>
                  <Icon className="code-muted" size={14} strokeWidth={2} aria-hidden />
                  <button type="button" className="code-worktree__words code-issue" onClick={() => openTab(issue.url)}>
                    <span>{issue.title}</span><span className="code-muted">{`#${issue.number}`}</span>
                  </button>
                  <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={busy || isLinking}
                    onClick={() => void perform({type: 'act', action: 'linkIssue', input: {number: issue.number, link: !issue.linked}})}>
                    {issue.linked ? t('Unlink') : t('Link')}
                  </button>
                  <RowMenu label={t('Issue #{1} actions', issue.number)} actions={[
                    {label: TITLE.edit, icon: <Pencil size={16} aria-hidden />, shortcutKey: 'e', isDisabled: busy, onPress: () => void edit('edit', issue)},
                    {label: closed ? TITLE.reopen : TITLE.close, icon: closed ? <RotateCcw size={16} aria-hidden /> : <CircleDotDashed size={16} aria-hidden />,
                      shortcutKey: closed ? 'r' : 'c', isDisabled: busy, onPress: () => void edit(closed ? 'reopen' : 'close', issue)},
                  ]} />
                </div>
              );
            })}
        </div>
      </div> : null}
    </Dialog>
  );
}

type HostIssue = Issue & {linked: boolean};

function HostIssuesDialog({card, perform, host}: {card: Card; perform(event: CardEvent): Promise<unknown>; host: HostRef}) {
  const {api, sessionId, openTab} = useCodeHost();
  const isOpen = card.dialog === 'issues';
  const [typed, setTyped] = useState('');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<Status>('open');
  const [linking, setLinking] = useState<number | null>(null);
  const [failure, setFailure] = useState<unknown>();
  useEffect(() => {
    const timer = setTimeout(() => setQuery(typed.trim()), 300);
    return () => clearTimeout(timer);
  }, [typed]);
  useEffect(() => {
    if (!isOpen) { setTyped(''); setQuery(''); setStatus('open'); setFailure(undefined); }
  }, [isOpen]);
  const issues = useCode<{available: boolean; issues: HostIssue[]}>(api, sessionId, 'hostIssues', {...query ? {query} : {}, ...status !== 'open' ? {state: status} : {}},
    {enabled: isOpen, staleTime: 30_000});
  const link = async (issue: HostIssue) => {
    setLinking(issue.number);
    setFailure(undefined);
    try {
      await api.mutate('hostLinkIssue', {number: issue.number, link: !issue.linked, commandId: crypto.randomUUID()});
      invalidateCode(sessionId, ['hostIssues', 'status']);
    } catch (error) { setFailure(error); }
    finally { setLinking(null); }
  };
  const name = HOST_NAMES[host.kind];
  return (
    <Dialog title={t('Issues')} description={t('This repository’s issues on {1}. Link the ones this chat works on.', name)}
      isOpen={isOpen} onClose={() => void perform({type: 'dialog', dialog: null})} width={495} error={failure ? codeError(failure) : undefined}
      footer={<button type="button" className="kit-button kit-button--secondary" onClick={() => void perform({type: 'dialog', dialog: null})}>{t('Done')}</button>}>
      <div className="code-form">
        <div className="code-issues-actions">
          <input className="kit-input" autoFocus aria-label={t('Search issues')} placeholder={t('Search issues')} maxLength={200}
            value={typed} onChange={event => setTyped(event.target.value)} />
          <Select label={t('Issue status')} value={status} options={STATUS} onChange={setStatus} />
        </div>
        <div className="code-worktrees">
          {issues.error ? <CodeEmpty>{codeError(issues.error)}</CodeEmpty> : !issues.data ? <LoadingRows /> :
            !issues.data.available ? <CodeEmpty>{t('This repository keeps no issues on {1}.', name)}</CodeEmpty> :
            !issues.data.issues.length ? <CodeEmpty>{t('No issues match.')}</CodeEmpty> :
            issues.data.issues.map(issue => {
              const Icon = issue.state === 'CLOSED' ? CircleDotDashed : CircleDot;
              return (
                <div key={issue.number} className="code-worktree" title={issue.url}>
                  <Icon className="code-muted" size={14} strokeWidth={2} aria-hidden />
                  <button type="button" className="code-worktree__words code-issue" onClick={() => openTab(issue.url)}>
                    <span>{issue.title}</span><span className="code-muted">{`#${issue.number}`}</span>
                  </button>
                  <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={linking !== null} onClick={() => void link(issue)}>
                    {linking === issue.number ? <CodeSpinner /> : null}{issue.linked ? t('Unlink') : t('Link')}
                  </button>
                </div>
              );
            })}
        </div>
      </div>
    </Dialog>
  );
}
