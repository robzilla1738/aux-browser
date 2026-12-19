import {ChevronRight, ExternalLink, Folder, GitPullRequest, Inbox, MessageCircle, MessageSquarePlus, RefreshCw, Settings2} from 'lucide-react';
import {useEffect, useRef, useState, type FormEvent} from 'react';
import {newChatAccessFields, NOT_CHOSEN, pageStorage} from '../chat/composer/access.ts';
import {moveBetweenTabs} from '../kit/tabs.ts';
import {useLoaded} from '../settings/env.ts';
import {InboxRows, InboxSkeleton} from './AppSkeleton.tsx';
import {Dialog, Failed, Group} from '../settings/kit/Kit.tsx';
import {messageOf} from '../settings/toasts.ts';
import {t} from '../strings/t.ts';
import type {AppEnv} from './env.ts';
import {RelatedChatsDialog, type RelatedChat} from './PullRequestLinks.tsx';
import './github-inbox.css';

const VIEWS = ['reviews', 'failing', 'issues'] as const;
type View = (typeof VIEWS)[number];
type Project = {id: string; name: string; color?: string; login: string | null};
type Config = {projects: Project[]; chosen: string[]; view: View; projectLimit: number};
type Row = {id: string; number: number; title: string; url: string; author: string | null; draft: boolean; chats: RelatedChat[]};
type Result = {projectId: string; login?: string | null; repository?: string} & (
  | {rows: Row[]; cursor: string | null; scope: string}
  | {error: 'account' | 'access' | 'repository' | 'unavailable' | 'changed' | 'search' | 'host' /* SSH Projects */}
);

const projectsPath = (env: AppEnv) => `/u/${env.accountId}/projects`;
const VIEW_TITLES = {
  reviews: t('Review requested from me'),
  failing: t('My PRs with failing checks'),
  issues: t('Assigned to me'),
};

function WorkOnItem({env, projectId, row, view}: {env: AppEnv; projectId: string; row: Row; view: View}) {
  const [pending, setPending] = useState(false);
  const sending = useRef(false);
  // The daemon checks the entire message, including its timestamp, when recovering an earlier request.
  const request = useRef<{requestId: string; timestamp: number} | null>(null);
  const work = async () => {
    if (sending.current) return;
    sending.current = true;
    setPending(true);
    const {requestId, timestamp} = request.current ??= {requestId: crypto.randomUUID(), timestamp: Date.now()};
    const prompts = {
      reviews: t('Review pull request #{1}. Check the changes and summarize any findings.', row.number),
      failing: t('Investigate the failing CI checks on pull request #{1} and fix the cause.', row.number),
      issues: t('Work on issue #{1}. Read its requirements and implement the requested change.', row.number),
    };
    try {
      const created = await env.daemon.mutate('sessions.createAndPrompt', {
        accountId: Number(env.accountId), projectId, githubTask: row.url, requestId, trigger: {type: 'user', source: 'tasks-page'},
        ...newChatAccessFields(NOT_CHOSEN, undefined, pageStorage()),
        message: [{role: 'user', content: [{type: 'text', text: `${prompts[view]}\n${row.url}`}], timestamp}],
      }) as {id: string};
      env.openChat(created.id);
    } catch (error) {
      env.toaster.show({kind: 'error', title: t('Could not start a chat for #{1}.', row.number), description: messageOf(error)});
    } finally {
      sending.current = false;
      setPending(false);
    }
  };
  return <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={pending} aria-busy={pending}
    onClick={() => void work()}><MessageSquarePlus size={15} strokeWidth={1.75} aria-hidden />
    {view === 'issues' ? t('Work on issue') : t('Work on PR')}
  </button>;
}

function ProjectPicker({config, pending, failure, save, close}: {
  config: Config; pending: boolean; failure: string | undefined; save(projectIds: string[]): void; close(): void;
}) {
  const [chosen, setChosen] = useState(config.chosen);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!pending) save(chosen);
  };
  return (
    <Dialog title={t('Choose Projects')} description={t('The inbox uses each Project’s GitHub repository and account.')} isOpen onClose={close} canDismiss={!pending} error={failure} width={460}
      footer={<>
        <button type="button" className="kit-button kit-button--ghost" onClick={close} disabled={pending}>{t('Cancel')}</button>
        <button type="submit" form="github-inbox-projects" className="kit-button kit-button--default" disabled={pending}>{t('Save Projects')}</button>
      </>}>
      <form className="app-inbox-picker" id="github-inbox-projects" onSubmit={submit}>
        {config.projects.map(project => {
          const checked = chosen.includes(project.id);
          return (
            <label className="app-inbox-picker__row" key={project.id}>
              <Folder size={17} strokeWidth={1.75} aria-hidden data-project-color={project.color ?? 'mono'} />
              <span className="app-inbox-label">{project.name}<small>{project.login ? `@${project.login}` : t('Active GitHub account')}</small></span>
              <input type="checkbox" checked={checked} disabled={pending || !checked && chosen.length >= config.projectLimit}
                onChange={() => setChosen(ids => ids.includes(project.id) ? ids.filter(id => id !== project.id) : [...ids, project.id])} />
            </label>
          );
        })}
        {chosen.length === config.projectLimit ? <small>{t('Up to {1} Projects can appear in the inbox.', config.projectLimit)}</small> : null}
      </form>
    </Dialog>
  );
}

function readItems(env: AppEnv, view: View, more?: {projectId: string; scope: string; cursor: string}) {
  return env.daemon.query('code.githubInboxItems', {accountId: Number(env.accountId), view, ...(more ? {more} : {})}) as Promise<Result[]>;
}
const readConfig = (env: AppEnv) => env.daemon.query('code.githubInbox', {accountId: Number(env.accountId)}) as Promise<Config>;

function problemOf(error: Extract<Result, {error: string}>['error']) {
  return {
    account: t('Sign in with the Project’s GitHub account in GitHub CLI.'),
    access: t('Check that the Project’s GitHub account can read this repository.'),
    repository: t('Aux could not identify one GitHub repository for this Project. Check the Project’s workspace and Git remotes.'),
    unavailable: t('This Project is no longer available.'),
    changed: t('The GitHub account or repository changed. Refresh this inbox.'),
    search: t('GitHub could not load these results. Try refreshing.'),
    // SSH Projects: the Project's remotes are read on its host.
    host: t('Aux couldn’t reach this Project’s SSH host. Check the host in Settings › Projects, then refresh.'),
  }[error];
}

function ProjectResults({env, config, result, view}: {env: AppEnv; config: Config; result: Result; view: View}) {
  const [additional, setAdditional] = useState<{rows: Row[]; cursor: string | null}>();
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [related, setRelated] = useState<Row>();
  const project = config.projects.find(project => project.id === result.projectId);
  if (!project) return null;
  const section = `inbox-${project.id}`;
  const loadMore = async () => {
    if (!('rows' in result) || loading) return;
    const cursor = additional ? additional.cursor : result.cursor;
    if (!cursor) return;
    setLoading(true);
    setProblem(undefined);
    try {
      const [next] = await readItems(env, view, {projectId: result.projectId, scope: result.scope, cursor});
      if (!next || !('rows' in next)) setProblem(problemOf(next && 'error' in next ? next.error : 'search'));
      else setAdditional(previous => {
        const known = new Map((previous?.rows ?? result.rows).map(row => [row.id, row]));
        for (const row of next.rows) known.set(row.id, row);
        return {rows: [...known.values()], cursor: next.cursor};
      });
    } catch {
      setProblem(problemOf('search'));
    } finally {
      setLoading(false);
    }
  };
  const rows = additional?.rows ?? ('rows' in result ? result.rows : []);
  const ProjectIcon = view === 'issues' ? Inbox : GitPullRequest;
  return (
    <section className="app-inbox-project" aria-labelledby={section}>
      <div className="app-inbox-project__heading">
        <h2 id={section}><a href={env.href(`${projectsPath(env)}/${encodeURIComponent(project.id)}`)}>{project.name}</a></h2>
        {result.repository ? <span>{result.repository}{result.login ? ` · @${result.login}` : ''}</span> : null}
      </div>
      <Group>
        {'error' in result ? <p className="app-inbox-hint">{problemOf(result.error)}</p> : null}
        {'rows' in result && !rows.length ? <p className="app-inbox-hint">{t('No matching items')}</p> : null}
        {rows.map(row => (
          <div className="app-inbox-row" key={row.id}>
            <ProjectIcon size={18} strokeWidth={1.75} aria-hidden />
            <a className="app-inbox-target app-inbox-label" href={row.url} target="_blank" rel="noreferrer">
              <span>{row.title}<ExternalLink size={13} strokeWidth={1.75} aria-hidden /></span>
              <small>{[`#${row.number}`, row.author ? `@${row.author}` : null, row.draft ? t('Draft') : null].filter(Boolean).join(' · ')}</small>
            </a>
            {row.chats.length ? <button type="button" className="kit-button kit-button--ghost kit-button--sm" title={t('Open linked chat for #{1}', row.number)}
              onClick={() => row.chats.length === 1 && row.chats[0] ? env.openChat(row.chats[0].id) : setRelated(row)}>
              <MessageCircle size={15} strokeWidth={1.75} aria-hidden />
              {row.chats.length === 1 ? t('Open chat') : t('Related chats')}
            </button> : <WorkOnItem env={env} projectId={project.id} row={row} view={view} />}
          </div>
        ))}
        {problem ? <p className="app-inbox-hint" role="alert">{problem}</p> : null}
        {'rows' in result && (additional ? additional.cursor : result.cursor) ? (
          <button type="button" className="kit-button kit-button--ghost app-inbox-more" disabled={loading} onClick={() => void loadMore()}>
            {loading ? t('Loading…') : t('Show more')}
          </button>
        ) : null}
      </Group>
      {related ? <RelatedChatsDialog env={env} label={`${result.repository} #${related.number}`}
        chats={related.chats} projects={config.projects} onClose={() => setRelated(undefined)} /> : null}
    </section>
  );
}

function InboxResults({env, config, refresh, onFailure}: {env: AppEnv; config: Config; refresh: number; onFailure(message: string): void}) {
  const {value, failure, retry} = useLoaded(async () => ({refresh, results: await readItems(env, config.view)}), [env.accountId, refresh], error => onFailure(messageOf(error) || t('Could not load GitHub inbox')));
  if (!value) return failure ? <Group><Failed title={t('Could not load GitHub inbox')} onRetry={retry} /></Group> : <InboxRows />;
  return value.results.map(result => <ProjectResults key={value.refresh + result.projectId} env={env} config={config} view={config.view} result={result} />);
}

function InboxHome({env, initial}: {env: AppEnv; initial: Config}) {
  const [config, setConfig] = useState(initial);
  const [isPicking, setPicking] = useState(false);
  const [isSaving, setSaving] = useState(false);
  const [isRefreshing, setRefreshing] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [refresh, setRefresh] = useState(0);
  const save = async (change: {view?: View; projectIds?: string[]}) => {
    setSaving(true);
    setFailure(undefined);
    try {
      setConfig(await env.daemon.mutate('code.setGithubInbox', {accountId: Number(env.accountId), ...change}) as Config);
      setPicking(false);
    } catch (error) {
      setFailure(messageOf(error) || t('Could not save GitHub inbox settings.'));
    } finally {
      setSaving(false);
    }
  };
  const setView = (view: View) => {
    if (!isSaving && !isRefreshing && config.view !== view) void save({view});
  };
  const refreshInbox = async () => {
    setRefreshing(true);
    setFailure(undefined);
    try {
      setConfig(await readConfig(env));
      setRefresh(value => value + 1);
    } catch (error) {
      setFailure(messageOf(error) || t('Could not load GitHub inbox'));
    } finally {
      setRefreshing(false);
    }
  };
  return (
    <>
      <div className="app-inbox-heading">
        <h1 className="app-title">{t('GitHub inbox')}</h1>
        <div className="app-inbox-actions">
          {config.chosen.length ? <button type="button" className="kit-button kit-button--ghost kit-button--icon" title={t('Refresh')} aria-label={t('Refresh')}
            disabled={isRefreshing || isSaving} onClick={() => void refreshInbox()}><RefreshCw size={17} strokeWidth={1.75} aria-hidden /></button> : null}
          {config.projects.length ? <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={isSaving || isRefreshing}
            onClick={() => { setFailure(undefined); setPicking(true); }}><Settings2 size={16} strokeWidth={1.75} aria-hidden />{t('Choose Projects')}</button> : null}
        </div>
      </div>
      {config.chosen.length ? (
        <>
          <div className="app-tabs app-inbox-tabs" role="tablist" aria-label={t('GitHub inbox views')} onKeyDown={event => moveBetweenTabs(event, VIEWS, config.view, setView)}>
            {VIEWS.map(view => (
              <button key={view} type="button" id={`inbox-tab-${view}`} role="tab" aria-selected={config.view === view} aria-controls="inbox-results"
                tabIndex={config.view === view ? 0 : -1} onClick={() => setView(view)}>{VIEW_TITLES[view]}</button>
            ))}
          </div>
          {!isPicking && failure ? <p className="app-error" role="alert">{failure}</p> : null}
          <div className="app-inbox-results" id="inbox-results" role="tabpanel" aria-labelledby={`inbox-tab-${config.view}`}>
            <InboxResults key={JSON.stringify([config.view, config.chosen])} env={env} config={config} refresh={refresh} onFailure={setFailure} />
          </div>
        </>
      ) : (
        <Group><p className="app-inbox-hint">{config.projects.length ? t('Choose the Projects you want to follow here.') : t('Create a Project with a GitHub workspace to see its reviews and issues here.')}</p></Group>
      )}
      {isPicking ? <ProjectPicker config={config} pending={isSaving} failure={failure}
        close={() => { if (!isSaving) setPicking(false); }} save={projectIds => void save({projectIds})} /> : null}
    </>
  );
}

export function GitHubInbox({env}: {env: AppEnv}) {
  const {value, failure, retry} = useLoaded(() => readConfig(env), [env.accountId]);
  useEffect(() => { document.title = t('GitHub inbox'); }, []);
  return (
    <div className="app-column app-inbox">
      <nav className="app-crumbs" aria-label={t('Breadcrumb')}>
        <a href={env.href(projectsPath(env))}>{t('Projects')}</a><ChevronRight size={14} strokeWidth={1.75} aria-hidden />
        <strong>{t('GitHub inbox')}</strong>
      </nav>
      {value ? <InboxHome env={env} initial={value} /> : failure ? (
        <Group><Failed title={t('Could not load GitHub inbox')} onRetry={retry} /></Group>
      ) : <InboxSkeleton />}
    </div>
  );
}
