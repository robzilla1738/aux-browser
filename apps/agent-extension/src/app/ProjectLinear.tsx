import {ExternalLink, ListChecks} from 'lucide-react';
import {useEffect, useId, useState} from 'react';
import {Dialog, Select, Spinner} from '../settings/kit/Kit.tsx';
import {isReference} from '../settings/pages/connect.ts';
import {messageOf} from '../settings/toasts.ts';
import {t} from '../strings/t.ts';
import type {AppEnv} from './env.ts';
import './project-linear.css';

type Named = {id: string; name: string};
type Team = Named & {key: string};
type Identity = {organization: Named; viewer: Named};
type Connection = Identity & {version: string; team: Team};
type Teams = Identity & {teams: Team[]; next: string | null};
type Issue = {id: string; identifier: string; title: string; updatedAt: string; url: string; priority: number; state: Named; assignee: Named | null};
type IssuePage = {issues: Issue[]; next: string | null};
type Detail = {issue: Issue & {description: string}; states: Named[]};
type Draft = {stateId?: string; priority?: number; assignment?: 'me' | 'unassigned'};
type Preview = {token: string; target: Connection; issue: Issue; after: Pick<Issue, 'state' | 'priority' | 'assignee'>};
type Context = {env: AppEnv; projectId: string};

const priorityText = (priority: number) => [t('No priority'), t('Urgent'), t('High'), t('Medium'), t('Low')][priority] ?? t('No priority');

function request({env, projectId}: Context) {
  const account = {accountId: Number(env.accountId), projectId};
  return {
    query: <T,>(path: string, input = {}) => env.daemon.query(`projects.${path}`, {...account, ...input}) as Promise<T>,
    mutate: <T,>(path: string, input = {}) => env.daemon.mutate(`projects.${path}`, {...account, ...input}) as Promise<T>,
  };
}

export function ProjectLinear({env, projectId}: Context) {
  const [connection, setConnection] = useState<Connection | null>();
  const [mode, setMode] = useState<'connect' | 'issues'>();
  const [failure, setFailure] = useState('');
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let current = true;
    void request({env, projectId}).query<Connection | null>('linearProject').then(result => {
      if (current) { setConnection(result); setFailure(''); }
    }, error => { if (current) setFailure(messageOf(error) || t('Could not load Linear settings.')); });
    return () => { current = false; };
  }, [env.daemon, env.accountId, projectId, attempt]);
  return <section className="app-card" aria-label={t('Linear issues')}>
    <header>
      <strong>{t('Linear issues')}</strong>
      {connection !== undefined ? <div className="app-card__buttons project-linear__actions">
        {connection ? <button className="kit-button kit-button--secondary kit-button--xs" onClick={() => setMode('issues')}>
          <ListChecks size={14} aria-hidden />{t('Browse issues')}
        </button> : null}
        <button className="kit-button kit-button--outline kit-button--xs" onClick={() => setMode('connect')}>
          {connection ? t('Change connection') : t('Connect Linear')}
        </button>
      </div> : null}
    </header>
    <div className="app-card__body settings-form">
      {failure ? <div role="alert">
        <p>{failure}</p>
        <button className="kit-button kit-button--outline kit-button--xs" onClick={() => retry(value => value + 1)}>{t('Retry')}</button>
      </div> : connection === undefined ? <Spinner /> : connection ?
        <span>{t('{1} · {2}', connection.organization.name, connection.team.name)}</span> :
        <span>{t('Connect a Linear team to review and triage its issues here.')}</span>}
    </div>
    {mode === 'connect' ? <ConnectLinear env={env} projectId={projectId} connection={connection ?? null} onClose={() => setMode(undefined)}
      onSaved={result => { setConnection(result); setMode(undefined); }} /> : null}
    {mode === 'issues' && connection ? <LinearIssues env={env} projectId={projectId} connection={connection} onClose={() => setMode(undefined)} /> : null}
  </section>;
}

function ConnectLinear({env, projectId, connection, onClose, onSaved}: Context & {
  connection: Connection | null; onClose(): void; onSaved(result: Connection | null): void;
}) {
  const [reference, setReference] = useState('');
  const [results, setResults] = useState<Teams>();
  const [teamId, setTeamId] = useState('');
  const [pending, setPending] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [failure, setFailure] = useState('');
  const controlId = useId();
  const api = request({env, projectId});
  const typed = reference.trim();
  const perform = async (work: () => Promise<void>) => {
    if (pending) return;
    setPending(true); setFailure('');
    try { await work(); }
    catch (error) { setFailure(messageOf(error) || t('Could not connect Linear.')); }
    finally { setPending(false); }
  };
  const find = (after?: string) => perform(async () => {
    const found = await api.mutate<Teams>('findLinearTeams', {...typed ? {reference: typed} : {}, ...(after ? {after} : {})});
    if (after && results && (found.organization.id !== results.organization.id || found.viewer.id !== results.viewer.id)) {
      setResults(undefined); setTeamId('');
      throw new Error(t('The Linear account changed. Find teams again.'));
    }
    setResults({...found, teams: after && results ? [...new Map([...results.teams, ...found.teams].map(each => [each.id, each])).values()] : found.teams});
  });
  const save = () => perform(async () => {
    if (!disconnecting && (!results || !teamId)) return;
    const result = await api.mutate<Connection | null>('setLinearProject', {
      expected: connection?.version ?? null,
      connection: disconnecting || !results ? null : {
        ...typed ? {reference: typed} : {}, workspaceId: results.organization.id, viewerId: results.viewer.id, teamId,
      },
    });
    onSaved(result);
  });
  return <Dialog title={disconnecting ? t('Disconnect Linear from this Project?') : t('Connect Linear')} isOpen onClose={onClose} canDismiss={!pending}
    width={500} error={failure} footer={<>
      <button className="kit-button kit-button--outline" onClick={disconnecting ? () => setDisconnecting(false) : onClose} disabled={pending}>{t('Cancel')}</button>
      <button className="kit-button kit-button--default" disabled={pending || (!disconnecting && (results ? !teamId : !typed && !connection))}
        onClick={() => void (disconnecting || results ? save() : find())}>{pending ? <Spinner /> : null}
        {disconnecting ? t('Disconnect') : results ? t('Connect team') : t('Find teams')}</button>
    </>}>
    <div className="settings-form">
      {disconnecting ? <p>{t('This Project’s Linear team connection will be removed from this Mac.')}</p> : <>
        {!results ? <label className="settings-field" htmlFor={controlId}>
          <span>{t('Linear API key reference')}</span>
          <input id={controlId} className="kit-input" type={isReference(reference) ? 'text' : 'password'} value={reference} placeholder={connection ? t('Leave blank to keep existing') : 'op://vault/Linear/API key'} autoComplete="off" spellCheck={false}
            disabled={pending} onChange={event => setReference(event.currentTarget.value)} onKeyDown={event => {
              if (event.key === 'Enter' && (typed || connection) && !event.nativeEvent.isComposing) void find();
            }} />
          <small>{t('Paste the 1Password secret reference for your Linear personal API key.')}</small>
        </label> : <>
          <p>{t('{1} · {2}', results.organization.name, results.viewer.name)}</p>
          <Select label={t('Linear team')} value={teamId} isDisabled={pending} onChange={setTeamId}
            options={[{value: '', label: t('Choose a team')}, ...results.teams.map(each => ({value: each.id, label: t('{1} · {2}', each.name, each.key)}))]} />
          {results.next ? <button className="kit-button kit-button--outline kit-button--sm" disabled={pending}
            onClick={() => void find(results.next!)}>{t('More teams')}</button> : null}
          <button className="kit-button kit-button--ghost kit-button--sm" disabled={pending}
            onClick={() => { setResults(undefined); setTeamId(''); setFailure(''); }}>{t('Use a different key')}</button>
        </>}
        {connection ? <button className="kit-button kit-button--ghost kit-button--sm" disabled={pending}
          onClick={() => { setDisconnecting(true); setFailure(''); }}>{t('Disconnect Linear')}</button> : null}
      </>}
    </div>
  </Dialog>;
}

function LinearIssues({env, projectId, connection, onClose}: Context & {connection: Connection; onClose(): void}) {
  const {version, organization, team, viewer} = connection;
  const api = request({env, projectId});
  const [typed, setTyped] = useState('');
  const [query, setQuery] = useState('');
  const [showClosed, setShowClosed] = useState(false);
  const [page, setPage] = useState<IssuePage>();
  const [detail, setDetail] = useState<Detail>();
  const [draft, setDraft] = useState<Draft>({});
  const [preview, setPreview] = useState<Preview>();
  const [applied, setApplied] = useState<Issue>();
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState('');
  const [attempt, reload] = useState(0);
  const refresh = () => reload(value => value + 1);
  useEffect(() => {
    const timer = setTimeout(() => setQuery(typed.trim()), 250);
    return () => clearTimeout(timer);
  }, [typed]);
  useEffect(() => {
    let live = true;
    setPage(undefined);
    setProblem('');
    void request({env, projectId}).query<IssuePage>('linearIssues', {version, query, showClosed}).then(result => {
      if (live) setPage(result);
    }, error => { if (live) setProblem(messageOf(error) || t('Could not load Linear issues.')); });
    return () => { live = false; };
  }, [env.daemon, env.accountId, projectId, version, query, showClosed, attempt]);

  const perform = async (work: () => Promise<void>) => {
    if (pending) return;
    setPending(true); setProblem('');
    try { await work(); }
    catch (error) { setProblem(messageOf(error) || t('Could not update the Linear issue.')); }
    finally { setPending(false); }
  };
  const pick = (row: Issue) => perform(async () => {
    const result = await api.query<Detail>('linearIssue', {version, issueId: row.id});
    setDetail(result); setDraft({}); setPreview(undefined); setApplied(undefined);
  });
  const prepare = () => perform(async () => {
    if (!detail) return;
    setPreview(await api.mutate<Preview>('previewLinearTriage', {version, issueId: detail.issue.id, updatedAt: detail.issue.updatedAt, draft}));
  });
  const publish = () => perform(async () => {
    if (!preview) return;
    const {issue} = await api.mutate<{issue: Issue}>('applyLinearTriage', {token: preview.token});
    setApplied(issue); setPreview(undefined); setDetail(undefined); setDraft({}); refresh();
  });
  const more = () => perform(async () => {
    if (!page?.next) return;
    const result = await api.query<IssuePage>('linearIssues', {version, query, showClosed, after: page.next});
    setPage({...result, issues: [...new Map([...page.issues, ...result.issues].map(each => [each.id, each])).values()]});
  });
  const back = () => {
    setProblem('');
    if (preview) setPreview(undefined);
    else if (detail) { setDetail(undefined); setDraft({}); }
    else onClose();
  };
  return <Dialog title={preview ? t('Review Linear changes') : detail ? detail.issue.identifier : t('Linear issues')}
    description={t('{1} · {2} · {3}', organization.name, team.name, viewer.name)} width={620} isOpen onClose={onClose} canDismiss={!pending}
    error={problem} footer={<>
      <button className="kit-button kit-button--outline" onClick={back} disabled={pending}>{detail || preview ? t('Back') : t('Close')}</button>
      {preview ? <button className="kit-button kit-button--default" disabled={pending} onClick={() => void publish()}>{t('Apply to Linear')}</button> :
        detail ? <button className="kit-button kit-button--default" disabled={pending || !Object.keys(draft).length} onClick={() => void prepare()}>{t('Review changes')}</button> : null}
    </>}>
    <div className="settings-form project-linear">
      {preview ? <div className="project-linear__preview">
        <strong>{t('{1} · {2}', preview.issue.identifier, preview.issue.title)}</strong>
        <dl>
          {preview.after.state.id !== preview.issue.state.id ? <><dt>{t('Status')}</dt><dd>{t('{1} → {2}', preview.issue.state.name, preview.after.state.name)}</dd></> : null}
          {preview.after.priority !== preview.issue.priority ? <><dt>{t('Priority')}</dt><dd>{t('{1} → {2}', priorityText(preview.issue.priority), priorityText(preview.after.priority))}</dd></> : null}
          {preview.after.assignee?.id !== preview.issue.assignee?.id ? <><dt>{t('Assignee')}</dt><dd>{t('{1} → {2}', preview.issue.assignee?.name ?? t('Unassigned'), preview.after.assignee?.name ?? t('Unassigned'))}</dd></> : null}
        </dl>
      </div> : detail ? <>
        <div className="project-linear__preview">
          <strong>{detail.issue.title}</strong>
          {detail.issue.description ? <p className="project-linear__description">{detail.issue.description}</p> : null}
          <a href={detail.issue.url} target="_blank" rel="noreferrer">{t('Open in Linear')} <ExternalLink size={12} aria-hidden /></a>
        </div>
        <label className="settings-field"><span>{t('Status')}</span>
          <Select label={t('Status')} value={draft.stateId ?? detail.issue.state.id} isDisabled={pending}
            options={[...new Map([detail.issue.state, ...detail.states].map(each => [each.id, {value: each.id, label: each.name}])).values()]}
            onChange={stateId => setDraft({...draft, stateId})} />
        </label>
        <label className="settings-field"><span>{t('Priority')}</span>
          <Select label={t('Priority')} value={String(draft.priority ?? detail.issue.priority)} isDisabled={pending}
            options={[0, 1, 2, 3, 4].map(priority => ({value: String(priority), label: priorityText(priority)}))}
            onChange={priority => setDraft({...draft, priority: Number(priority)})} />
        </label>
        <label className="settings-field"><span>{t('Assignee')}</span>
          <Select label={t('Assignee')} value={draft.assignment ?? ''} isDisabled={pending}
            options={[{value: '', label: detail.issue.assignee?.name ?? t('Unassigned')}, {value: 'me', label: t('Assign to me')}, {value: 'unassigned', label: t('Unassign')}]}
            onChange={assignment => setDraft(previous => {
              const {assignment: _previous, ...other} = previous;
              return assignment === 'me' || assignment === 'unassigned' ? {...other, assignment} : other;
            })} />
        </label>
      </> : <>
        {applied ? <p role="status">{t('Updated {1}.', applied.identifier)}</p> : null}
        <input className="kit-input" type="search" value={typed} placeholder={t('Search Linear issues')} aria-label={t('Search Linear issues')} maxLength={160}
          disabled={pending} onChange={event => setTyped(event.currentTarget.value)} />
        <label className="settings-buttons">
          <input className="kit-checkbox" type="checkbox" checked={showClosed} disabled={pending} onChange={event => setShowClosed(event.currentTarget.checked)} />{t('Include completed and canceled issues')}
        </label>
        {page ? page.issues.length ? <div className="code-commit-files">
          {page.issues.map(row => <button type="button" className="code-row" key={row.id} disabled={pending} onClick={() => void pick(row)}>
            <span className="project-linear__issue"><strong>{row.identifier}</strong><span>{row.title}</span><small>{row.state.name}</small></span>
          </button>)}
        </div> : <p>{t('No matching issues.')}</p> : problem ? <button className="kit-button kit-button--outline" onClick={refresh}>{t('Retry')}</button> : <Spinner />}
        {page?.next ? <button className="kit-button kit-button--outline" disabled={pending} onClick={() => void more()}>{t('Show more')}</button> : null}
      </>}
    </div>
  </Dialog>;
}
