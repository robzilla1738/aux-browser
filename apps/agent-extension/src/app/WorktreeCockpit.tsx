// The worktree cockpit: several agents side by side, each pane its chat's status, live activity, latest turns, what it
// asks of the person and a quick bar to steer it, with new parallel worktree tasks started from the same page.
import './cockpit.css';
import {ArrowUpRight, ChevronRight, GitBranch, LoaderCircle, Plus, Wrench, X} from 'lucide-react';
import {chatStorageKey} from '../platform/document-space.ts';
import {useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent} from 'react';
import {newChatAccessFields, NOT_CHOSEN, pageStorage} from '../chat/composer/access.ts';
import {activityLine, useLiveToolCalls} from '../chat/view/live-activity.ts';
import {moveBetweenItems, useMenuFocus} from '../kit/menu-keys.ts';
import {CockpitPanes, TurnLines} from './AppSkeleton.tsx';
import {EmptyState, Failed, Select} from '../settings/kit/Kit.tsx';
import {split, type Project} from '../settings/pages/projects.ts';
import {joinTitle} from '../settings/tab-title.ts';
import {messageOf} from '../settings/toasts.ts';
import {t, tSense} from '../strings/t.ts';
import {NeedsYouActions, StatusMark} from './ChatRow.tsx';
import {listRequest, needsYouKindOf, previewOf, REREAD_AFTER_MS, rowStatus, titleOf, worktreeBadgeOf, type ChatItem} from './chat-row.ts';
import {byPriority, cockpitColumns, cockpitCounts, COCKPIT_LIST_LIMIT, defaultPanes, extractRecentTurns, isSteerStatus, readPanes, savePanes} from './cockpit.ts';
import type {AppEnv} from './env.ts';

type ProjectRecord = Project & {newChat?: {git?: boolean}};

const NO_CHATS: ChatItem[] = [];
const SESSION_EVENTS = ['session:created', 'session:updated', 'session:status-changed', 'session:deleted'];

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

const isComposingEnter = (event: KeyboardEvent) => event.key === 'Enter' && event.nativeEvent.isComposing;

/** The cockpit as a page of its own: every Project's agents, or one Project's. */
export function WorktreeCockpitPage({env, projectId}: {env: AppEnv; projectId: string | null}) {
  const [project, setProject] = useState<ProjectRecord | null>();
  useEffect(() => {
    if (!projectId) return;
    let isCurrent = true;
    void env.daemon.query('projects.get', {accountId: Number(env.accountId), projectId}).then(found => (isCurrent ? setProject(found as ProjectRecord | null) : undefined), () => {});
    return () => void (isCurrent = false);
  }, [env, projectId]);
  useEffect(() => void (document.title = project ? joinTitle(t('Worktree cockpit'), project.name) : t('Worktree cockpit')), [project]);
  const projectsPath = `/u/${env.accountId}/projects`;
  return (
    <div className="app-cockpit-page">
      <nav className="app-crumbs" aria-label={t('Breadcrumb')}>
        <a href={env.href(projectsPath)}>{t('Projects')}</a>
        <ChevronRight size={14} strokeWidth={1.75} aria-hidden />
        {projectId ? (
          <>
            <a href={env.href(`${projectsPath}/${encodeURIComponent(projectId)}`)}>{project?.name ?? t('Project')}</a>
            <ChevronRight size={14} strokeWidth={1.75} aria-hidden />
          </>
        ) : null}
        <strong>{t('Worktree cockpit')}</strong>
      </nav>
      <WorktreeCockpit env={env} projectId={projectId} isArchived={Boolean(project?.archivedAt)} isStandalone />
    </div>
  );
}

/** The cockpit: on its own page (`isStandalone`, with its title) or as a Project's Cockpit tab. An archived Project
 * starts no new work, so it offers no new task. */
export function WorktreeCockpit({env, projectId, isArchived = false, isStandalone = false}: {env: AppEnv; projectId: string | null; isArchived?: boolean; isStandalone?: boolean}) {
  const accountId = Number(env.accountId);
  const [read, setRead] = useState<ChatItem[] | 'failed'>();
  const [asked, setAsked] = useState(0);
  const reread = useCallback(() => setAsked(count => count + 1), []);
  useEffect(() => {
    let isCurrent = true;
    void (env.daemon.query('sessions.listPreviewItems', {...listRequest(accountId, '', projectId ? {projectId} : {}), limit: COCKPIT_LIST_LIMIT}) as Promise<ChatItem[]>).then(
      chats => (isCurrent ? setRead(chats) : undefined),
      () => (isCurrent ? setRead(current => (Array.isArray(current) ? current : 'failed')) : undefined),
    );
    return () => void (isCurrent = false);
  }, [env, projectId, asked]);
  // A burst of the daemon's events is one more read, after a pause; the panes read their transcripts again with it.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const again = () => (clearTimeout(timer), (timer = setTimeout(reread, REREAD_AFTER_MS)));
    const stop = env.subscribe?.(SESSION_EVENTS, ({data}) => (data.accountId === undefined || Number(data.accountId) === accountId ? again() : undefined), again);
    return () => (stop?.(), clearTimeout(timer));
  }, [env.subscribe, accountId, reread]);

  const [projects, setProjects] = useState<Project[]>([]);
  useEffect(() => void env.daemon.query('projects.list', {accountId}).then(list => setProjects(list as Project[]), () => {}), [env]);
  const projectsById = useMemo(() => new Map(projects.map(project => [project.id, project])), [projects]);

  // The panes the person chose, kept for the next visit; until they choose, the cockpit picks.
  const [chosen, setChosen] = useState(() => readPanes(storage(), chatStorageKey(env.accountId), projectId));
  const chosenNow = useRef(chosen);
  chosenNow.current = chosen;
  const choose = useCallback((ids: string[]) => {
    setChosen(ids);
    savePanes(storage(), chatStorageKey(env.accountId), projectId, ids);
  }, [env.accountId, projectId]);
  const chats = Array.isArray(read) ? read : NO_CHATS;
  const byId = useMemo(() => new Map(chats.map(chat => [chat.id, chat])), [chats]);
  const paneIds = useMemo(() => chosen ?? defaultPanes(chats), [chosen, chats]);

  // A pane whose chat is not among the newest listed (an older chat, one just started) is read on its own; one the
  // daemon no longer has leaves the cockpit.
  const [extra, setExtra] = useState<Record<string, ChatItem>>({});
  const [started, setStarted] = useState<Record<string, ChatItem>>({});
  const missing = Array.isArray(read) ? paneIds.filter(id => !byId.has(id)) : [];
  const missingKey = missing.join('\n');
  useEffect(() => {
    if (!missing.length) return;
    let isCurrent = true;
    void Promise.all(missing.map(sessionId => env.daemon.query('sessions.get', {accountId, sessionId}).then(found => [sessionId, found as ChatItem | null] as const, () => [sessionId, undefined] as const))).then(found => {
      if (!isCurrent) return;
      setExtra(current => ({...current, ...Object.fromEntries(found.flatMap(([id, chat]) => (chat ? [[id, {...chat, id}]] : [])))}));
      const gone = new Set(found.filter(([, chat]) => chat === null).map(([id]) => id));
      if (gone.size && chosenNow.current) choose(chosenNow.current.filter(id => !gone.has(id)));
    });
    return () => void (isCurrent = false);
  }, [missingKey, asked]);
  const paneChats = paneIds.flatMap(id => {
    const chat = byId.get(id) ?? extra[id] ?? started[id];
    return chat ? [chat] : [];
  });
  const available = useMemo(() => byPriority(chats.filter(chat => !paneIds.includes(chat.id) && !chat.compared)), [chats, paneIds]);
  const add = (id: string) => choose([...paneIds.filter(each => each !== id), id]);
  const remove = (id: string) => choose(paneIds.filter(each => each !== id));

  const [isDispatching, setDispatching] = useState(false);
  const dispatchToggle = useRef<HTMLButtonElement>(null);
  const closeDispatch = () => (setDispatching(false), dispatchToggle.current?.focus());
  const onStarted = (chat: ChatItem) => {
    setStarted(current => ({...current, [chat.id]: chat}));
    add(chat.id);
    reread();
  };
  const canStart = !isArchived;

  const grid = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const hasPanes = paneChats.length > 0;
  useLayoutEffect(() => {
    const node = grid.current;
    if (!node) return;
    setWidth(node.clientWidth);
    const observer = new ResizeObserver(([entry]) => setWidth(entry?.contentRect.width ?? node.clientWidth));
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasPanes]);

  const menuId = useId();
  const anchor = `--${menuId.replace(/[^a-z0-9]/gi, '')}`;
  const menu = useRef<HTMLDivElement>(null);
  const menuFocus = useMenuFocus();
  const {panes, running, waiting} = cockpitCounts(paneChats);
  const summary = [
    panes === 1 ? t('1 pane') : tSense('count', '{1} panes', panes),
    running ? t('{1} running', running) : '',
    waiting ? t('{1} waiting', waiting) : '',
  ].filter(Boolean).join(' · ');
  const nameOf = (chat: ChatItem) => (!projectId && chat.projectId ? projectsById.get(chat.projectId)?.name : undefined);
  const workspaceOf = (chat: ChatItem) => (chat.projectId ? projectsById.get(chat.projectId)?.workspacePath : projectId ? projectsById.get(projectId)?.workspacePath : undefined);

  return (
    <section className="app-cockpit" aria-label={t('Worktree cockpit')}>
      <div className="app-cockpit__toolbar">
        <div className="app-cockpit__summary">
          {isStandalone ? <h1 className="app-title">{t('Worktree cockpit')}</h1> : null}
          {Array.isArray(read) ? <p className="app-cockpit__counts" aria-live="polite">{summary}</p> : null}
        </div>
        <div className="app-cockpit__actions">
          <button type="button" className="kit-button kit-button--ghost kit-button--sm" popoverTarget={menuId} aria-haspopup="menu" disabled={!available.length} style={{anchorName: anchor}} onClick={menuFocus.onClick}>
            <Plus size={16} strokeWidth={1.75} aria-hidden />{t('Add pane')}
          </button>
          {canStart ? (
            <button ref={dispatchToggle} type="button" className="kit-button kit-button--secondary kit-button--sm" aria-expanded={isDispatching} onClick={() => (isDispatching ? closeDispatch() : setDispatching(true))}>
              <GitBranch size={16} strokeWidth={1.75} aria-hidden />{t('New worktree task')}
            </button>
          ) : null}
        </div>
        <div ref={menu} id={menuId} popover="auto" role="menu" aria-label={t('Add pane')} className="kit-menu kit-menu--end app-cockpit-menu" style={{positionAnchor: anchor}}
          onKeyDown={moveBetweenItems} onToggle={menuFocus.onToggle} onBeforeToggle={menuFocus.onBeforeToggle}>
          {available.map(chat => {
            const branch = worktreeBadgeOf(chat, workspaceOf(chat)), project = nameOf(chat);
            return (
              <button key={chat.id} type="button" role="menuitem" className="kit-menu__item app-cockpit-menu__item" onClick={() => (menu.current?.hidePopover?.(), add(chat.id))}>
                <span className="app-cockpit-menu__label">
                  <span className="app-cockpit-menu__title">{titleOf(chat)}</span>
                  <span className="app-cockpit-menu__meta">
                    <StatusMark chat={chat} />
                    {branch ? <span className="app-cockpit-branch"><GitBranch size={12} strokeWidth={1.75} aria-hidden /><span>{branch}</span></span> : null}
                    {project ? <span className="app-cockpit-chip">{project}</span> : null}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </div>
      {isDispatching && canStart ? <DispatchStrip env={env} projectId={projectId} projects={projects} onStarted={onStarted} onClose={closeDispatch} /> : null}
      {read === undefined ? (
        <CockpitPanes columns={cockpitColumns(2, width)} />
      ) : read === 'failed' ? (
        <Failed title={t('Couldn’t load the cockpit.')} onRetry={() => (setRead(undefined), reread())} />
      ) : hasPanes ? (
        <div ref={grid} className="app-cockpit__grid" data-cols={cockpitColumns(paneChats.length, width)}>
          {paneChats.map(chat => (
            <CockpitPane key={chat.id} env={env} chat={chat} version={asked} projectName={nameOf(chat)} workspacePath={workspaceOf(chat)} onRemove={() => remove(chat.id)} onChanged={reread} />
          ))}
        </div>
      ) : (
        <EmptyState title={t('No active panes yet')} description={t('Add a chat or start a task in its own worktree to watch agents side by side.')}>
          <div className="app-cockpit__empty-actions">
            {canStart && !isDispatching ? (
              <button type="button" className="kit-button kit-button--secondary kit-button--sm" onClick={() => setDispatching(true)}>
                <GitBranch size={16} strokeWidth={1.75} aria-hidden />{t('New worktree task')}
              </button>
            ) : null}
            {available.length ? (
              <button type="button" className="kit-button kit-button--ghost kit-button--sm" popoverTarget={menuId} onClick={menuFocus.onClick}>
                <Plus size={16} strokeWidth={1.75} aria-hidden />{t('Add pane')}
              </button>
            ) : null}
          </div>
        </EmptyState>
      )}
    </section>
  );
}

/** A new parallel task: its Project (when the cockpit spans every Project), what to do, and whether it works in a
 * worktree of its own, on by default where the Project's folder is a Git repository. */
function DispatchStrip({env, projectId, projects, onStarted, onClose}: {env: AppEnv; projectId: string | null; projects: readonly Project[]; onStarted(chat: ChatItem): void; onClose(): void}) {
  const accountId = Number(env.accountId);
  const active = useMemo(() => split(projects).active, [projects]);
  const [picked, setPicked] = useState<string>();
  const target = projectId ?? picked ?? active[0]?.id ?? '';
  const [isGit, setGit] = useState<boolean>();
  const [worktree, setWorktree] = useState<boolean>();
  useEffect(() => {
    setGit(undefined);
    setWorktree(undefined);
    if (!target) return setGit(false);
    let isCurrent = true;
    void env.daemon.query('projects.get', {accountId, projectId: target}).then(
      found => (isCurrent ? setGit((found as ProjectRecord | null)?.newChat?.git === true) : undefined),
      () => (isCurrent ? setGit(false) : undefined),
    );
    return () => void (isCurrent = false);
  }, [env, target]);
  const usesWorktree = isGit === true && (worktree ?? !env.isIncognito);
  const [prompt, setPrompt] = useState('');
  const [pending, setPending] = useState(false);
  const sending = useRef(false);
  // The daemon checks the whole message, its timestamp too, when it recovers an earlier request: a retry sends the same.
  const request = useRef<{requestId: string; timestamp: number} | null>(null);
  const start = async (event: FormEvent) => {
    event.preventDefault();
    const text = prompt.trim();
    if (!text || sending.current) return;
    sending.current = true;
    setPending(true);
    const {requestId, timestamp} = (request.current ??= {requestId: crypto.randomUUID(), timestamp: Date.now()});
    try {
      const created = (await env.daemon.mutate('sessions.createAndPrompt', {
        accountId, ...(target ? {projectId: target} : {}), ...(usesWorktree ? {worktree: true} : {}), requestId, trigger: {type: 'user', source: 'tasks-page'},
        ...newChatAccessFields(NOT_CHOSEN, undefined, pageStorage()),
        message: [{role: 'user', content: [{type: 'text', text}], timestamp}],
      })) as {id: string};
      request.current = null;
      setPrompt('');
      onStarted({id: created.id, title: text, status: 'running', updatedAt: new Date().toISOString(), projectId: target || null, ...(usesWorktree ? {worktree: true} : {})});
    } catch (error) {
      env.toaster.show({kind: 'error', title: t('Could not start the task.'), description: messageOf(error)});
    } finally {
      sending.current = false;
      setPending(false);
    }
  };
  const options = [...active.map(project => ({value: project.id, label: project.name})), {value: '', label: t('No Project')}];
  return (
    <form className="app-cockpit-dispatch" aria-label={t('New worktree task')} onSubmit={event => void start(event)}
      onKeyDown={event => (event.key === 'Escape' && !event.nativeEvent.isComposing && !pending ? (event.preventDefault(), onClose()) : undefined)}>
      {projectId ? null : <Select isSmall label={t('Project')} value={target} options={options} isDisabled={pending} onChange={setPicked} />}
      <input className="kit-input app-cockpit-dispatch__prompt" type="text" aria-label={t('Task')} placeholder={t('Start a parallel task…')} autoFocus value={prompt} disabled={pending}
        onChange={event => ((request.current = null), setPrompt(event.target.value))} onKeyDown={event => (isComposingEnter(event) ? event.preventDefault() : undefined)} />
      <label className="app-cockpit-dispatch__worktree" title={isGit === false ? t('This Project’s folder is not a Git repository.') : undefined}>
        <input type="checkbox" checked={usesWorktree} disabled={pending || isGit !== true} onChange={event => setWorktree(event.target.checked)} />
        {t('Worktree')}
      </label>
      <button type="submit" className="kit-button kit-button--default kit-button--sm" aria-busy={pending || undefined} disabled={pending || !prompt.trim()}>
        {t('Start')}
      </button>
    </form>
  );
}

/** One agent: its status, branch and Project, what it asks of the person, what it does now, its latest turns, and a
 * quick bar that steers it while it runs or waits and sends a follow-up otherwise. */
function CockpitPane({env, chat, version, projectName, workspacePath, onRemove, onChanged}: {env: AppEnv; chat: ChatItem; version: number; projectName: string | undefined; workspacePath: string | undefined; onRemove(): void; onChanged(): void}) {
  const accountId = Number(env.accountId);
  const [rows, setRows] = useState<unknown[]>();
  useEffect(() => {
    let isCurrent = true;
    // An older daemon without the page reads as none: the chat's preview stands in.
    void (env.daemon.query('sessions.transcriptPage', {accountId, sessionId: chat.id, withoutToolOutput: true}) as Promise<{rows?: unknown[]} | null>).then(
      page => (isCurrent ? setRows(Array.isArray(page?.rows) ? page.rows : []) : undefined),
      () => (isCurrent ? setRows([]) : undefined),
    );
    return () => void (isCurrent = false);
  }, [env, chat.id, chat.updatedAt, chat.status, version]);
  const isRunning = chat.status === 'running';
  const calls = useLiveToolCalls(() => env.daemon.query('sessions.liveToolCalls', {accountId, sessionId: chat.id}), isRunning);
  const turns = useMemo(() => extractRecentTurns(rows, 4, previewOf(chat)), [rows, chat]);
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => void (body.current ? (body.current.scrollTop = body.current.scrollHeight) : undefined), [turns]);
  const needsYouKind = needsYouKindOf(chat);
  const branch = worktreeBadgeOf(chat, workspacePath);
  const title = titleOf(chat);
  const open = () => env.openChat(chat.id);

  const steers = isSteerStatus(chat.status);
  const [typed, setTyped] = useState('');
  const [sending, setSending] = useState(false);
  const isSending = useRef(false);
  const send = async (event: FormEvent) => {
    event.preventDefault();
    const prompt = typed.trim();
    if (!prompt || isSending.current) return;
    isSending.current = true;
    setSending(true);
    try {
      await env.daemon.mutate(steers ? 'sessions.steer' : 'sessions.queue', {accountId, sessionId: chat.id, prompt});
      setTyped('');
      onChanged();
    } catch (error) {
      env.toaster.show({kind: 'error', title: steers ? t('Could not steer this agent.') : t('Could not send the follow-up.'), description: messageOf(error)});
    } finally {
      isSending.current = false;
      setSending(false);
    }
  };

  return (
    <article className="app-cockpit-pane" data-row={chat.id} data-status={rowStatus(chat)} aria-label={title}>
      <header className="app-cockpit-pane__header">
        <a className="app-cockpit-pane__title" href={env.href(`/u/${env.accountId}/tasks/${encodeURIComponent(chat.id)}`)} title={title} onClick={event => (event.preventDefault(), open())}>
          {title}
        </a>
        <span className="app-cockpit-pane__controls">
          <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Open {1}', title)} title={t('Open chat')} onClick={open}>
            <ArrowUpRight size={16} strokeWidth={1.75} aria-hidden />
          </button>
          <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Remove {1} from the cockpit', title)} title={t('Remove pane')} onClick={onRemove}>
            <X size={16} strokeWidth={1.75} aria-hidden />
          </button>
        </span>
        <span className="app-cockpit-pane__meta">
          <StatusMark chat={chat} />
          {branch ? (
            <span className="app-cockpit-branch" title={chat.cwd ?? branch}>
              <GitBranch size={12} strokeWidth={1.75} aria-hidden />
              <span>{branch}</span>
            </span>
          ) : null}
          {projectName ? <span className="app-cockpit-chip">{projectName}</span> : null}
        </span>
      </header>
      {needsYouKind ? (
        <div className="app-cockpit-pane__triage">
          <NeedsYouActions env={env} chat={chat} kind={needsYouKind} onResolved={onChanged} onChanged={onChanged} onReplying={() => {}}>{null}</NeedsYouActions>
        </div>
      ) : null}
      <div ref={body} className="app-cockpit-pane__body" tabIndex={0} aria-label={t('Latest turns')}>
        {turns.length ? (
          <ol className="app-cockpit-turns">
            {turns.map(turn => (
              <li key={turn.id} className="app-cockpit-turn" data-role={turn.role}>
                <span className="app-cockpit-turn__role">{turn.role === 'user' ? t('You') : t('Agent')}</span>
                {turn.text ? <p className="app-cockpit-turn__text">{turn.text}</p> : null}
                {turn.tools.length ? (
                  <span className="app-cockpit-turn__tools">
                    <Wrench size={12} strokeWidth={1.75} aria-hidden />
                    <span>{turn.tools.join(', ')}</span>
                  </span>
                ) : null}
              </li>
            ))}
          </ol>
        ) : (
          rows === undefined ? <TurnLines /> : <p className="app-cockpit-pane__quiet">{t('Nothing here yet.')}</p>
        )}
      </div>
      {isRunning ? (
        <p className="app-cockpit-pane__activity" role="status">
          <LoaderCircle size={12} strokeWidth={2} aria-hidden />
          <span>{activityLine({isRunning, calls, hasFailed: false})}</span>
        </p>
      ) : null}
      <form className="app-cockpit-pane__composer" aria-label={steers ? t('Steer {1}', title) : t('Follow up on {1}', title)} onSubmit={event => void send(event)}>
        <input className="kit-input" type="text" aria-label={steers ? t('Steer agent') : t('Follow-up')} placeholder={steers ? t('Steer agent…') : t('Send follow-up…')} value={typed} disabled={sending}
          onChange={event => setTyped(event.target.value)} onKeyDown={event => (isComposingEnter(event) ? event.preventDefault() : undefined)} />
        <button type="submit" className="kit-button kit-button--outline kit-button--sm" aria-busy={sending || undefined} disabled={sending || !typed.trim()}>
          {steers ? t('Steer') : t('Send')}
        </button>
      </form>
    </article>
  );
}
