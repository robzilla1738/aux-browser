// The Projects page and a Project's page (projects.md), kept in their own route chunk apart from ChatsPage.
import {ProjectLinear} from './ProjectLinear.tsx';
import {ProjectModels, ProjectWorkspace} from './ProjectModels.tsx';
import {ProjectMcp} from './ProjectMcp.tsx';
import type {ProjectModelPolicy} from '../chat/composer/models.ts';
import {ChevronDown, ChevronRight, Eye, EyeOff, Folder, FolderOpen, Layers, Pencil, Plus, Server, Settings, Upload} from 'lucide-react';
import {lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {ATTACHMENT_LIMIT_BYTES, fileAsBase64, tooLarge} from '../chat/composer/attachments.ts';
import {ChatRows, CockpitPanes, ProjectRows, ProjectSkeleton} from './AppSkeleton.tsx';
import {Confirm, Dialog, EmptyState, Failed, RowMenu, Select, Skeleton, Spinner} from '../settings/kit/Kit.tsx';
import {COLORS, middled, type Color} from '../settings/pages/project-form.ts';
import {ProjectCloneDialog} from './ProjectCloneDialog.tsx';
import {ProjectHostAgents} from './ProjectHostAgents.tsx'; // SSH Projects
import {ProjectDialog, SourceFolders} from '../settings/pages/ProjectDialog.tsx';
import {hostFolderOf, SshFolderDialog} from '../settings/pages/SshFolderDialog.tsx';
import {confirmation, dateLabel, split, type Project} from '../settings/pages/projects.ts';
import {describeRoutine} from '../settings/pages/describe-routine.ts';
import {STATE as ROUTINE_STATE} from '../settings/pages/routines.ts';
import {messageOf, plainMessage} from '../settings/toasts.ts';
import {joinTitle} from '../settings/tab-title.ts';
import {listRequest, PAGE, readChats, REREAD_AFTER_MS, type ChatItem} from './chat-row.ts';
import {ChatRow, useSettling} from './ChatRow.tsx';
import type {AppEnv} from './env.ts';
import {GitHubInboxLink, NewChat} from './page-parts.tsx';
import {moveBetweenTabs} from '../kit/tabs.ts';
import {OtherTools} from '../continue/OtherTools.tsx';
import {t} from '../strings/t.ts';
import {auxAddress} from '../platform/pages.ts';

const Markdown = lazy(() => import('../settings/pages/SkillMarkdown.tsx'));
// A file of a Project on an SSH host opens in Aux's Files editor, loaded the first time one does.
const ProjectHostFile = lazy(() => import('./ProjectHostFile.tsx'));
// The Cockpit tab's panes are their own chunk, loaded the first time the tab opens.
const WorktreeCockpit = lazy(() => import('./WorktreeCockpit.tsx').then(module => ({default: module.WorktreeCockpit})));
const account = (env: AppEnv) => ({accountId: Number(env.accountId)});
const failed = (env: AppEnv, fallback: string) => (error: unknown) => void env.toaster.show({kind: 'error', title: messageOf(error) || fallback});


export function ProjectsPage({env, isCreating, cloneSource}: {env: AppEnv; isCreating: boolean; cloneSource?: string}) {
  const [projects, setProjects] = useState<Project[] | 'failed'>();
  const [asking, setAsking] = useState<Project>();
  const [asked, setAsked] = useState(0);
  useEffect(() => void (document.title = t('Projects')), []);
  useEffect(() => void env.daemon.query('projects.list', account(env)).then(list => setProjects(list as Project[]), () => setProjects('failed')), [asked]);
  const retry = () => (setProjects(undefined), setAsked(count => count + 1));
  const closeDialog = () => env.navigate(`/u/${env.accountId}/projects`, 'replace');
  const create = () => env.navigate(`/u/${env.accountId}/projects?mode=create`);
  const clone = () => env.navigate(`/u/${env.accountId}/projects?mode=clone`);
  const {active, archived} = split(Array.isArray(projects) ? projects : []);
  const act = async (project: Project) => {
    const {procedure, failure} = confirmation(project);
    await env.daemon.mutate(procedure, {...account(env), projectId: project.id}).then(() => setAsked(count => count + 1), failed(env, failure));
  };
  const restoreProject = async (project: Project) => {
    await env.daemon.mutate('projects.unarchive', {...account(env), projectId: project.id}).then(() => setAsked(count => count + 1), failed(env, t('Failed to restore Project.')));
  };
  const rows = (list: Project[]) =>
    list.map(project => (
      <div key={project.id} className="app-project">
        <a href={`#/u/${env.accountId}/projects/${encodeURIComponent(project.id)}`}>
          <ProjectMark project={project} size={20} strokeWidth={1.75} data-project-color={project.color ?? 'mono'} />
          <span>{project.name}</span>
          <time>{dateLabel(project)}</time>
        </a>
        <RowMenu
          label={t('{1} actions', project.name)}
          width={176}
          actions={[
            ...(project.archivedAt ? [{label: t('Restore'), shortcutKey: 'r', onPress: () => void restoreProject(project)}] : []),
            {label: confirmation(project).action, shortcutKey: project.archivedAt ? 'd' : 'a', isDestructive: true, onPress: () => setAsking(project)},
          ]}
        />
      </div>
    ));
  return (
    <div className="app-column app-projects">
      <div className="app-projects__heading">
        <h1 className="app-title">{t('Projects')}</h1>
        <div className="app-projects__actions">
          {Array.isArray(projects) && projects.length > 0 && (
            <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={create}>
              <Plus size={14} aria-hidden />{t('New project')}
            </button>
          )}
          <GitHubInboxLink env={env} />
          <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={clone}>{t('Clone from GitHub')}</button>
        </div>
      </div>
      {projects === undefined ? (
        <ProjectRows />
      ) : projects === 'failed' ? (
        <Failed title={t('Projects could not be loaded.')} onRetry={retry} />
      ) : !projects.length ? (
        <div className="app-empty">
          <span className="app-empty__tile">
            <Layers size={28} strokeWidth={1.5} aria-hidden />
          </span>
          <h2>{t('Make room for focused work')}</h2>
          <p>{t('Keep the tasks, instructions, and context for one effort in a Project.')}</p>
          <button type="button" className="kit-button kit-button--outline" onClick={create}>
            {t('Create a Project')}
          </button>
        </div>
      ) : (
        <>
          <section className="app-group" aria-label={t('Projects')}>
            {rows(active)}
          </section>
          {archived.length ? (
            <>
              <h2 className="settings-section__heading">{t('Archived')}</h2>
              <section className="app-group" aria-label={t('Archived')}>
                {rows(archived)}
              </section>
            </>
          ) : null}
        </>
      )}
      {cloneSource !== undefined ? <ProjectCloneDialog env={env} source={cloneSource} onClose={closeDialog} /> : null}
      {isCreating ? <ProjectDialog env={env} onClose={closeDialog} onCreated={() => setAsked(count => count + 1)} /> : null}
      <Confirm
        question={asking && confirmation(asking)}
        onAnswer={isConfirmed => {
          if (isConfirmed && asking) void act(asking);
          setAsking(undefined);
        }}
      />
    </div>
  );
}


type Loaded<Value> = Value | 'failed' | undefined;
/** What `ask` found, 'failed', or nothing yet; and `retry`, which asks again. */
const useLoaded = <Value,>(ask: () => Promise<Value>, deps: unknown[], version = 0): [Loaded<Value>, () => void] => {
  const [value, setValue] = useState<Loaded<Value>>();
  const identity = JSON.stringify(deps);
  const [loadedIdentity, setIdentity] = useState(identity);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let isCurrent = true;
    // Retain the last successful result for a refresh of the same resource.
    // File path and visibility changes still clear their previous contents.
    const publish = (result: Loaded<Value>) => {
      if (!isCurrent) return;
      setIdentity(identity);
      setValue(result);
    };
    void ask().then(
      found => publish(found),
      () => publish('failed'),
    );
    return () => void (isCurrent = false);
  }, [...deps, version, attempt]);
  return [loadedIdentity === identity ? value : undefined, () => { setValue(undefined); setAttempt(count => count + 1); }];
};
const Lines = ({widths}: {widths: string[]}) => (
  <div className="app-lines">
    {widths.map((width, line) => (
      <Skeleton key={line} width={width} height={14} />
    ))}
  </div>
);

function Instruction({env, projectId, version, onSaved}: {env: AppEnv; projectId: string; version: number; onSaved(): void}) {
  const [file, retry] = useLoaded(async () => ((await env.daemon.query('projects.readFile', {...account(env), projectId, fileName: 'AGENTS.md'})) as {content?: string} | null)?.content ?? '', [projectId], version);
  const [edit, setEdit] = useState<string>();
  const [isSaving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string>();
  const close = () => (setEdit(undefined), setFailure(undefined));
  const save = async () => {
    setSaving(true);
    setFailure(undefined);
    await env.daemon.mutate('projects.writeFile', {...account(env), projectId, fileName: 'AGENTS.md', content: edit}).then(() => (close(), onSaved()), error => setFailure(messageOf(error) || t('There was an error saving AGENTS.md.')));
    setSaving(false);
  };
  return (
    <section className="app-card" aria-label={t('Instruction')}>
      <header>
        <strong>{t('Instruction')}</strong>
        <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Edit AGENTS.md')} disabled={file === undefined || file === 'failed'} onClick={() => setEdit(file)}>
          <Pencil size={16} strokeWidth={1.75} aria-hidden />
        </button>
      </header>
      <div className="app-card__body app-card__body--scroll">
        {file === undefined ? (
          <Lines widths={['40%', '100%', '80%']} />
        ) : file === 'failed' ? (
          <Failed title={t('Couldn’t load Project instruction.')} onRetry={retry} />
        ) : file ? (
          <Suspense fallback={<pre className="settings-skill-page__plain">{file}</pre>}>
            <Markdown text={file} />
          </Suspense>
        ) : (
          <p className="app-muted">{t('Tell Aux how to work in this Project. What you write here is read before every chat in it.')}</p>
        )}
      </div>
      <Dialog
        title="AGENTS.md"
        isOpen={edit !== undefined}
        width={768}
        canDismiss={!isSaving}
        onClose={close}
        error={failure}
        footer={
          <>
            <button type="button" className="kit-button kit-button--secondary" disabled={isSaving} onClick={close}>
              {t('Cancel')}
            </button>
            <button type="button" className="kit-button kit-button--default" disabled={isSaving} onClick={() => void save()}>
              {isSaving ? <Spinner /> : null}
              {t('Save')}
            </button>
          </>
        }
      >
        <textarea className="kit-input app-editor" aria-label="AGENTS.md" autoFocus placeholder={t('e.g. This project is for research on…')} value={edit ?? ''} onChange={event => setEdit(event.target.value)} onKeyDown={event => (event.key === 'Enter' && event.metaKey && !event.nativeEvent.isComposing && !isSaving ? (event.preventDefault(), void save()) : undefined)} />
      </Dialog>
    </section>
  );
}

type ProjectRecord = Project & {workspacePath?: string; additionalFolders?: string[]; dictationVocabulary?: string[]; modelPolicy?: ProjectModelPolicy; newChat?: {git: boolean; workspace: 'local' | 'worktree'}};
/** A Project's mark, as Settings › Projects draws it: a server for a Project on an SSH host, a folder otherwise. */
function ProjectMark({project, ...props}: {project: {workspacePath?: string | undefined}; size: number; strokeWidth: number; 'data-project-color'?: string}) {
  const Icon = hostFolderOf(project.workspacePath) ? Server : Folder;
  return <Icon {...props} aria-hidden />;
}

function DictationVocabulary({env, project}: {env: AppEnv; project: ProjectRecord}) {
  const current = project.dictationVocabulary?.join('\n') ?? '';
  const [draft, setDraft] = useState<string>();
  const [isSaving, setSaving] = useState(false);
  const [failure, setFailure] = useState('');
  const [saved, setSaved] = useState(current);
  const text = draft ?? saved;
  const words = text.split(/\r?\n/).map(word => word.trim()).filter(Boolean);
  const valid = words.length <= 100 && words.every(word => word.length <= 80 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(word));
  const save = async () => {
    if (!valid || isSaving) return;
    setFailure('');
    setSaving(true);
    try {
      const reply = await env.daemon.mutate('projects.setDictationVocabulary', {...account(env), id: project.id, words}) as {words: string[]};
      setSaved(reply.words.join('\n'));
      setDraft(undefined);
    } catch (error) {
      setFailure(messageOf(error) || t('Could not save the dictation vocabulary.'));
    } finally { setSaving(false); }
  };
  return (
    <section className="app-card" aria-label={t('Dictation vocabulary')}>
      <header>
        <strong>{t('Dictation vocabulary')}</strong>
        {!project.archivedAt ? <button type="button" className="kit-button kit-button--secondary kit-button--xs app-card__buttons"
          disabled={!valid || text === saved || isSaving} onClick={() => void save()}>{isSaving ? <Spinner /> : null}{t('Save vocabulary')}</button> : null}
      </header>
      <div className="app-card__body">
        <label className="settings-field">
          <span>{t('One name or phrase per line. Up to 100 terms, 80 characters each.')}</span>
          <textarea className="kit-input" aria-label={t('Dictation vocabulary')} rows={4} maxLength={8400} value={text}
            disabled={!!project.archivedAt || isSaving} onChange={event => { setDraft(event.target.value); setFailure(''); }} />
        </label>
        {failure ? <p role="alert">{failure}</p> : null}
      </div>
    </section>
  );
}

function Files({env, project, version, onChanged}: {env: AppEnv; project: ProjectRecord; version: number; onChanged(): void}) {
  const sources = [project.workspacePath ?? '', ...project.additionalFolders ?? []];
  // A Project on an SSH host: its files are the host's, and its folder changes to another there.
  const onHost = hostFolderOf(project.workspacePath);
  const [movingOnHost, setMovingOnHost] = useState(false);
  // The host file open in the editor, in the card in place of the files; Back brings them back with it focused.
  const [opened, setOpened] = useState<string>();
  const filesRef = useRef<HTMLDivElement>(null);
  const closeOpened = () => {
    const name = opened;
    setOpened(undefined);
    requestAnimationFrame(() => [...filesRef.current?.querySelectorAll<HTMLElement>('[data-file]') ?? []].find(tile => tile.dataset.file === name)?.focus());
  };
  const [selected, setSelected] = useState<string>();
  const path = selected && sources.includes(selected) ? selected : sources[0]!;
  // Dotfiles (`.env.example`, `.gitignore`) are left out until the person shows hidden files.
  const [showsHidden, setShowsHidden] = useState(false);
  const [files, retry] = useLoaded(async () => ((await env.daemon.query('projects.listFiles', {...account(env), projectId: project.id, sourcePath: path, includeHidden: showsHidden})) as string[]).filter(name => name !== 'AGENTS.md'), [project.id, path, showsHidden], version);
  const chooser = useRef<HTMLInputElement>(null);
  const [folders, setFolders] = useState<string[]>();
  const [isSaving, setSaving] = useState(false);
  const [isUploading, setUploading] = useState(false);
  const canChange = !project.archivedAt;
  const add = async (chosen: FileList) => {
    setUploading(true);
    try {
      // A file over the daemon's limit is refused here, by name, before any of it is read; the rest are added.
      const [taken, refused] = [[...chosen].filter(file => file.size <= ATTACHMENT_LIMIT_BYTES), [...chosen].filter(file => file.size > ATTACHMENT_LIMIT_BYTES)];
      for (const file of refused) env.toaster.show({kind: 'error', title: tooLarge(file.name)});
      if (!taken.length) return;
      // One file a call, read as it goes: each fits the daemon's socket message however many are chosen.
      const read: {name: string}[] = [];
      for (const file of taken) {
        await env.daemon.mutate('projects.importFiles', {...account(env), projectId: project.id, sourcePath: path, files: [{name: file.name, data: await fileAsBase64(file)}]});
        read.push({name: file.name});
      }
      env.toaster.show({kind: 'success', title: read.length === 1 ? t('Added {1}.', read[0]!.name) : t('Added {1} files.', read.length)});
      onChanged();
    } catch (error) {
      failed(env, t('There was an error adding files.'))(error);
    } finally {
      setUploading(false);
    }
  };
  // The folder dialog's own failures are said in it.
  const [failure, setFailure] = useState<string>();
  const closeFolder = () => (setFolders(undefined), setFailure(undefined));
  const saveFolder = async () => {
    setSaving(true);
    setFailure(undefined);
    await env.daemon.mutate('projects.update', {...account(env), projectId: project.id, sourceFolders: folders}).then(() => {
      if (folders?.[0] !== sources[0]) setSelected(undefined);
      closeFolder();
      onChanged();
    }, error => setFailure(messageOf(error) || t('Failed to update the working directory.')));
    setSaving(false);
  };
  return (
    <section className="app-card" aria-label={t('Files')}>
      <header>
        <strong>{t('Files')}</strong>
        {canChange ? (
          <button type="button" className="kit-button kit-button--ghost kit-button--xs app-card__path" aria-label={t('Change working directory')} title={onHost?.path ?? path}
            onClick={() => onHost ? setMovingOnHost(true) : setFolders(sources.filter(Boolean))}>
            {t('Source folders')}{sources.length > 1 ? ` (${sources.length})` : <code><bdi>{onHost?.path ?? path}</bdi></code>}
          </button>
        ) : (
          <span className="app-muted app-card__path" title={onHost?.path ?? path}>
            {t('Working directory {1}', middled(onHost?.path ?? path, 36))}
          </span>
        )}
        <span className="app-card__buttons">
          {/* Finder shows folders on this Mac; a host's folder is opened in a chat's terminal there. */}
          {!onHost && <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Open Project Folder')} title={t('Open Project Folder')} onClick={() => void env.daemon.mutate('meta.open', {...account(env), path, mode: 'open'}).catch(error => env.toaster.show({kind: 'error', title: plainMessage(error, t('There was an error opening the workspace in {1}.', env.isMac ? 'Finder' : t('the file manager')))}))}>
            <FolderOpen size={16} strokeWidth={1.75} aria-hidden />
          </button>}
          <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={showsHidden ? t('Hide hidden files') : t('Show hidden files')} title={showsHidden ? t('Hide hidden files') : t('Show hidden files')} aria-pressed={showsHidden} onClick={() => setShowsHidden(shown => !shown)}>
            {showsHidden ? <EyeOff size={16} strokeWidth={1.75} aria-hidden /> : <Eye size={16} strokeWidth={1.75} aria-hidden />}
          </button>
          {canChange ? (
            <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Add a file to project')} title={t('Add a file to project')} disabled={isUploading} aria-busy={isUploading} onClick={() => chooser.current?.click()}>
              {isUploading ? <Spinner /> : <Upload size={16} strokeWidth={1.75} aria-hidden />}
            </button>
          ) : null}
          <input
            ref={chooser}
            type="file"
            multiple
            hidden
            aria-label={t('Files to add')}
            onChange={event => {
              const chosen = event.target.files;
              if (chosen?.length) void add(chosen).then(() => void (event.target.value = ''));
            }}
          />
        </span>
      </header>
      <div className="app-card__body">
        {sources.length > 1 && <Select label={t('Source folders')} value={path} options={sources.map(value => ({value, label: middled(value)}))} onChange={setSelected} isSmall />}
        {files === undefined ? (
          <div className="app-files">
            {Array.from({length: 3}, (_, tile) => (
              <span key={tile} className="app-file">
                <Skeleton width={72} height={72} radius="var(--aux-radius-lg)" />
                <Skeleton width={56} height={12} />
              </span>
            ))}
          </div>
        ) : files === 'failed' ? (
          <Failed title={t('Couldn’t load Project files.')} onRetry={retry} />
        ) : !files.length ? (
          <EmptyState title={t('No files yet')} description={t('Files in this Project’s workspace will appear here.')} />
        ) : onHost && opened ? (
          <Suspense fallback={<Skeleton width="100%" height={360} radius="var(--aux-radius-lg)" />}>
            <ProjectHostFile env={env} projectId={project.id} name={opened} onClose={closeOpened} />
          </Suspense>
        ) : (
          <div ref={filesRef} className="app-files">
            {files.map(name => onHost ? (
              // A file on the host opens in Aux's own editor, which reads and saves it there: an app on this Mac would
              // only have a copy.
              <button key={name} type="button" className="app-file" data-file={name} aria-label={t('Open {1}', name)} title={`${onHost.path.replace(/\/+$/, '')}/${name}`} onClick={() => setOpened(name)}>
                <span className="app-file__tile">{name.includes('.') ? name.split('.').at(-1)!.slice(0, 4).toUpperCase() : 'FILE'}</span>
                <span className="app-file__name">{name}</span>
              </button>
            ) : (
              <button key={name} type="button" className="app-file" aria-label={t('Open {1}', name)} title={name} onClick={() => {
                const file = `${path.replace(/\/+$/, '')}/${name}`;
                const open = (confirmed: boolean) => env.daemon.mutate('meta.open', {...account(env), path: file, mode: 'open', ...(confirmed && {confirmed: true})});
                // A file that runs code opens with its default app on the person's own yes (Open Anyway).
                void open(false).catch(error => (error as {appCode?: string}).appCode === 'RUNS_CODE'
                  ? env.toaster.show({kind: 'warning', title: t('This file runs code when opened.'), action: {label: t('Open Anyway'), run: () => void open(true).catch(failed(env, t('Could not open {1}.', name)))}})
                  : failed(env, t('Could not open {1}.', name))(error));
              }}>
                <span className="app-file__tile">{name.includes('.') ? name.split('.').at(-1)!.slice(0, 4).toUpperCase() : 'FILE'}</span>
                <span className="app-file__name">{name}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      <Dialog
        title={t('Project folders')}
        description={t('Choose the default folder used for new work in this Project.')}
        isOpen={folders !== undefined}
        width={512}
        canDismiss={!isSaving}
        onClose={closeFolder}
        error={failure}
        footer={
          <>
            <button type="button" className="kit-button kit-button--secondary" disabled={isSaving} onClick={closeFolder}>
              {t('Cancel')}
            </button>
            <button type="button" className="kit-button kit-button--default" disabled={isSaving || !folders?.length} onClick={() => void saveFolder()}>
              {isSaving ? <Spinner /> : null}
              {t('Save')}
            </button>
          </>
        }
      >
        <SourceFolders bridge={env.bridge} folders={folders ?? []} onChange={setFolders} onError={setFailure} disabled={isSaving} />
      </Dialog>
      {movingOnHost && <SshFolderDialog env={env} project={project} onClose={() => setMovingOnHost(false)} onMoved={() => (setSelected(undefined), setOpened(undefined), onChanged())} />}
    </section>
  );
}

type RoutineItem = {id: string; name: string; status: string; rrule?: string};
const TABS = ['Chats', 'Cockpit', 'Routines', 'Personalize'] as const;
const TAB_WORDS: Record<(typeof TABS)[number], string> = {Chats: t('Chats'), Cockpit: t('Cockpit'), Routines: t('Routines'), Personalize: t('Personalize')};

export function ProjectPage({env, projectId}: {env: AppEnv; projectId: string}) {
  const [version, setVersion] = useState(0);
  const [project, retryProject] = useLoaded(() => env.daemon.query('projects.get', {...account(env), projectId}) as Promise<ProjectRecord | null>, [projectId], version);
  const [name, setName] = useState('');
  const [showsColors, setShowsColors] = useState(false);
  const colorButton = useRef<HTMLButtonElement>(null);
  useEffect(() => void setShowsColors(false), [projectId]);
  const [tab, setTab] = useState<(typeof TABS)[number]>('Chats');
  const [switchable, setSwitchable] = useState<Project[]>([]);
  const reread = () => setVersion(count => count + 1);
  useEffect(() => void env.daemon.query('projects.list', account(env)).then(list => setSwitchable(split(list as Project[]).active), () => {}), []);
  useEffect(() => void (project && project !== 'failed' ? setName(project.name) : undefined), [project]);
  useEffect(() => void (project && project !== 'failed' ? (document.title = joinTitle(t('Projects'), project.name)) : undefined), [project]);
  // A Project that does not exist sends the app back to the Projects page.
  useEffect(() => void (project === null ? env.navigate(`/u/${env.accountId}/projects`, 'replace') : undefined), [project]);
  if (project === 'failed') return <div className="app-column"><Failed title={t('Couldn’t load this page')} onRetry={retryProject} /></div>;
  if (!project) return <ProjectSkeleton />;
  const isArchived = Boolean(project.archivedAt);
  const others = switchable.filter(each => each.id !== project.id);
  const rename = async () => {
    const next = name.trim();
    if (next === project.name) return;
    if (!next || next.length > 80) return env.toaster.show({kind: 'error', title: t('Invalid Project name.')}), setName(project.name);
    await env.daemon.mutate('projects.update', {...account(env), projectId, name: next}).then(reread, error => (failed(env, t('Failed to update Project.'))(error), setName(project.name)));
  };
  const changeColor = (color: Color) => {
    setShowsColors(false);
    colorButton.current?.focus();
    if (color === (project.color ?? 'mono')) return;
    void env.daemon.mutate('projects.update', {...account(env), projectId, color}).then(reread, failed(env, t('Failed to update Project.')));
  };
  return (
    <>
      <header className="app-bar">
        <nav aria-label={t('Breadcrumb')} className="app-crumbs">
          <a href={`#/u/${env.accountId}/projects`}>{t('Projects')}</a>
          <ChevronRight size={14} strokeWidth={1.75} aria-hidden />
          <strong>{project.name}</strong>
          {others.length ? (
            <RowMenu
              label={t('{1}: switch Project', project.name)}
              width={256}
              trigger={{className: 'kit-button kit-button--ghost kit-button--icon-xs', icon: <ChevronDown size={16} strokeWidth={1.75} aria-hidden />}}
              actions={others.map(each => ({label: each.name, icon: <ProjectMark project={each} size={16} strokeWidth={1.75} data-project-color={each.color ?? 'mono'} />, onPress: () => env.navigate(`/u/${env.accountId}/projects/${encodeURIComponent(each.id)}`)}))}
            />
          ) : null}
        </nav>
        <button type="button" className="kit-button kit-button--ghost kit-button--icon" aria-label={t('Project settings')} title={t('Project settings')} onClick={() => env.open(auxAddress(`/u/${env.accountId}/settings/projects`))}>
          <Settings size={16} strokeWidth={1.75} aria-hidden />
        </button>
      </header>
      <div className="app-column" data-wide-tab={tab === 'Cockpit' || undefined}>
        <div className="app-project-heading">
          <div className="app-name">
            <button type="button" className="app-name__color" ref={colorButton} aria-label={t('Change Project color')} aria-expanded={showsColors} disabled={isArchived} data-project-color={project.color ?? 'mono'} onClick={() => setShowsColors(shown => !shown)}>
              <ProjectMark project={project} size={32} strokeWidth={1.5} />
            </button>
            <input aria-label={t('Project name')} maxLength={80} value={name} disabled={isArchived} onChange={event => setName(event.target.value)} onBlur={() => void rename()} onKeyDown={event => (event.key === 'Enter' && !event.nativeEvent.isComposing ? event.currentTarget.blur() : event.key === 'Escape' ? (setName(project.name), event.currentTarget.blur()) : undefined)} />
          </div>
          {showsColors && !isArchived ? <div className="settings-colors app-project-colors" role="group" aria-label={t('Project color')}>
            {COLORS.map(each => <button key={each} type="button" aria-label={t('Change color to {1}', each)} aria-pressed={each === (project.color ?? 'mono')} data-project-color={each} onClick={() => changeColor(each)}><i aria-hidden /></button>)}
          </div> : null}
        </div>
        {isArchived ? (
          <div className="app-notice">
            <p>
              <strong>{t('This Project is archived.')}</strong> {t('You can still view its tasks and routines. Restore the Project to start new work.')}
            </p>
            <button type="button" className="kit-button kit-button--secondary kit-button--sm" onClick={() => void env.daemon.mutate('projects.unarchive', {...account(env), projectId}).then(reread, failed(env, t('Failed to restore Project.')))}>
              {t('Restore')}
            </button>
          </div>
        ) : (
          <>
            {hostFolderOf(project.workspacePath) ? <ProjectHostAgents env={env} projectId={projectId} /> : null}
            <NewChat env={env} projectId={projectId} />
          </>
        )}
        <div className="app-tabs" role="tablist" onKeyDown={event => moveBetweenTabs(event, TABS, tab, setTab)}>
          {TABS.map(each => (
            <button key={each} type="button" role="tab" aria-selected={tab === each} tabIndex={tab === each ? 0 : -1} onClick={() => setTab(each)}>
              {TAB_WORDS[each]}
            </button>
          ))}
        </div>
        {/* Only the current tab's content is mounted. */}
        {tab === 'Chats' ? <ProjectChats env={env} projectId={projectId} workspacePath={project.workspacePath} archived={isArchived} /> : tab === 'Routines' ? <ProjectRoutines env={env} projectId={projectId} archived={isArchived} /> : null}
        {tab === 'Personalize' ? (
          <div className="app-stack">
            <Files env={env} project={project} version={version} onChanged={reread} />
            <Instruction env={env} projectId={projectId} version={version} onSaved={reread} />
            <ProjectModels key={project.id + ':models'} env={env} id={project.id} saved={project.modelPolicy} readOnly={!!project.archivedAt} />
            {project.newChat?.git ? <ProjectWorkspace key={project.id + ':start'} env={env} id={project.id} saved={project.newChat.workspace} readOnly={isArchived} /> : null}
            <DictationVocabulary key={project.id} env={env} project={project} />
            <ProjectMcp key={project.id + ':mcp'} env={env} projectId={project.id} readOnly={!!project.archivedAt} />
            {!isArchived && !env.isIncognito ? <ProjectLinear key={project.id + ':linear'} env={env} projectId={project.id} /> : null}
          </div>
        ) : null}
      </div>
      {/* The Cockpit's panes take the window's width, outside the column the rest of the page keeps to. */}
      {tab === 'Cockpit' ? (
        <div className="app-cockpit-wide">
          <Suspense fallback={<CockpitPanes />}>
            <WorktreeCockpit env={env} projectId={projectId} isArchived={isArchived} />
          </Suspense>
        </div>
      ) : null}
    </>
  );
}

/** Aux's chats in the Project, then what other tools have in its folder (Continue in Aux). */
function ProjectChats({env, projectId, workspacePath, archived}: {env: AppEnv; projectId: string; workspacePath: string | undefined; archived: boolean}) {
  return (
    <>
      <ProjectAuxChats env={env} projectId={projectId} workspacePath={workspacePath} archived={archived} />
      <OtherTools daemon={env.daemon} accountId={Number(env.accountId)} projectId={projectId} toaster={env.toaster} subscribe={env.subscribe} openChat={env.openChat} />
    </>
  );
}

const NO_CHATS: ChatItem[] = [];

/** The Project's chats as the Chats page's rows: status, timers, menus, worktree branches and settling, kept current by
 * the daemon's events. */
function ProjectAuxChats({env, projectId, workspacePath, archived}: {env: AppEnv; projectId: string; workspacePath: string | undefined; archived: boolean}) {
  // Thirty at a time, and one more asked for to know whether Show more has anything to show.
  const [shown, setShown] = useState(PAGE);
  const [read, setRead] = useState<{chats: ChatItem[]; hasMore: boolean} | 'failed'>();
  const [asked, setAsked] = useState(0);
  const reread = useCallback(() => setAsked(count => count + 1), []);
  useEffect(() => {
    let isCurrent = true;
    void readChats(rows => env.daemon.query('sessions.listPreviewItems', {...listRequest(Number(env.accountId), '', {projectId}), ...rows}) as Promise<ChatItem[]>, shown).then(
      found => (isCurrent ? setRead(found) : undefined),
      () => (isCurrent ? setRead(current => (current && current !== 'failed' ? current : 'failed')) : undefined),
    );
    return () => void (isCurrent = false);
  }, [projectId, shown, asked]);
  // A burst of the daemon's events is one more read, after a pause.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const again = () => (clearTimeout(timer), (timer = setTimeout(reread, REREAD_AFTER_MS)));
    const stop = env.subscribe?.(['session:created', 'session:deleted', 'session:status-changed', 'session:updated'], ({data}) => {
      if (data.accountId === undefined || Number(data.accountId) === Number(env.accountId)) again();
    }, again);
    return () => (stop?.(), clearTimeout(timer));
  }, [env.subscribe, env.accountId, reread]);
  const chats = read && read !== 'failed' ? read.chats : NO_CHATS;
  const ids = useMemo(() => chats.map(chat => chat.id), [chats]);
  const showSettled = useCallback((changing: readonly string[], isSettled: boolean) => {
    const settledAt = isSettled ? new Date().toISOString() : null;
    setRead(current => (current && current !== 'failed' ? {...current, chats: current.chats.map(chat => (changing.includes(chat.id) ? {...chat, settledAt} : chat))} : current));
  }, []);
  const settle = useSettling(env, ids, {onShow: showSettled, reread});
  if (read === undefined) return <ChatRows />;
  if (read === 'failed') return <Failed title={t('Couldn’t load Project chats.')} onRetry={() => (setRead(undefined), reread())} />;
  if (!chats.length) return <EmptyState title={t('No chats yet')} description={archived ? undefined : t('Use the box above to start a chat in this Project.')} />;
  return (
    <div className="app-list" data-settle-drag={settle.isDragging || undefined}>
      {chats.map(chat => <ChatRow key={chat.id} env={env} chat={chat} onChanged={reread} workspacePath={workspacePath} {...settle.rowProps(chat.id)} />)}
      {read.hasMore ? (
        <button type="button" className="kit-button kit-button--ghost kit-button--sm app-more" onClick={() => setShown(shown + PAGE)}>
          {t('Show more')}
        </button>
      ) : null}
    </div>
  );
}

function ProjectRoutines({env, projectId, archived}: {env: AppEnv; projectId: string; archived: boolean}) {
  const [routines, retry] = useLoaded(() => env.daemon.query('routines.list', {...account(env), projectId, type: 'standalone'}) as Promise<RoutineItem[]>, [projectId]);
  if (routines === undefined) return <Lines widths={['40%', '80%']} />;
  if (routines === 'failed') return <Failed title={t('Couldn’t load Project routines.')} onRetry={retry} />;
  const create = !archived ? <a className="kit-button kit-button--ghost kit-button--sm"
    href={auxAddress(`/u/${env.accountId}/settings/routines?${new URLSearchParams({mode: 'create', projectId})}`)}>
    <Plus size={16} aria-hidden />{t('Create routine')}
  </a> : null;
  if (!routines.length) return <EmptyState title={t('No routines yet')} description={t('Create a routine to automate recurring work in this Project.')}>{create}</EmptyState>;
  return (
    <div className="app-list">
      {create}
      {routines.map(routine => (
        <a key={routine.id} className="app-plain-row" href={auxAddress(`/u/${env.accountId}/settings/routines?mode=edit&id=${encodeURIComponent(routine.id)}`)}>
          <span>
            <strong>{routine.name}</strong>
            <time>{ROUTINE_STATE[routine.status as keyof typeof ROUTINE_STATE] ?? routine.status}</time>
          </span>
          <small>{describeRoutine(routine)}</small>
        </a>
      ))}
    </div>
  );
}
