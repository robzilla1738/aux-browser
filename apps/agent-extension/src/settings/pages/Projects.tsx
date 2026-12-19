import {Folder, Plus, Server} from 'lucide-react';
import {useState} from 'react';
import {useLoaded, type Env} from '../env.ts';
import {Confirm, Group, Page, RowMenu, Section} from '../kit/Kit.tsx';
import {PageFailed} from '../shell/Shell.tsx';
import {messageOf} from '../toasts.ts';
import {ProjectDialog} from './ProjectDialog.tsx';
import {SshHostsSection, type SshHostsInventory} from './SshHostsSection.tsx';
import {hostFolderOf, SshFolderDialog} from './SshFolderDialog.tsx';
import {VerifyOnStopDialog} from '../../app/VerifyOnStopDialog.tsx';
import {actionsOf, confirmation, dateLabel, split, type Project, type ProjectAction} from './projects.ts';
import {t} from '../../strings/t.ts';
import {auxAddress} from '../../platform/pages.ts';

function ProjectRow({project, host, href, isBusy, onAct, onRestore, onVerify, onMoveOnHost}: {project: Project; host?: {name: string; path: string} | undefined; href: string; isBusy: boolean; onAct(action: ProjectAction): void; onRestore(): void; onVerify(): void; onMoveOnHost(): void}) {
  const Icon = host ? Server : Folder;
  return (
    <div className="settings-row settings-project">
      <a className="settings-project__link" href={href}>
        <Icon size={20} strokeWidth={1.75} aria-hidden data-project-color={project.color ?? 'mono'} />
        <span className="settings-row__title">{project.name}</span>
        {host && <span className="settings-project__host" title={host.path} dir="ltr">{t('On {1}', host.name)}</span>}
        <time className="settings-project__date">{dateLabel(project)}</time>
      </a>
      <RowMenu label={t('{1} actions', project.name)} width={176} actions={[
        ...(!project.archivedAt ? [{label: t('Verify on stop'), shortcutKey: 'v', isDisabled: isBusy, onPress: onVerify}] : []),
        ...(host && !project.archivedAt ? [{label: t('Change folder'), shortcutKey: 'c', isDisabled: isBusy, onPress: onMoveOnHost}] : []),
        ...(project.archivedAt ? [{label: t('Restore'), shortcutKey: 'r', isDisabled: isBusy, onPress: onRestore}] : []),
        ...actionsOf(project).map(action => ({label: confirmation(project, action).action, shortcutKey: action === 'archive' ? 'a' : 'd', isDestructive: true, isDisabled: isBusy, onPress: () => onAct(action)}))]} />
    </div>
  );
}

export function Projects({env}: {env: Env}) {
  const {daemon, toaster} = env;
  const read = useLoaded(async () => (await daemon.query('projects.list', {accountId: (await daemon.binding()).accountId})) as Project[], [daemon], error => toaster.show({kind: 'error', title: messageOf(error) || t('Could not load Projects.')}));
  const projects = read.value;
  // An SSH Project says which host it's on: its folder is the host's, by its key.
  const hosts = useLoaded(async () => (await daemon.query('code.sshHosts', {accountId: (await daemon.binding()).accountId})) as SshHostsInventory, [daemon, projects]).value;
  const hostOf = (project: Project) => {
    const folder = hostFolderOf(project.workspacePath);
    return folder && {name: hosts?.hosts.find(each => each.id === folder.hostId)?.name ?? folder.hostId, path: folder.path};
  };
  const [movingOnHost, setMovingOnHost] = useState<Project>();
  const [busy, setBusy] = useState<string>();
  const [asking, setAsking] = useState<{project: Project; action: ProjectAction}>();
  const [verifying, setVerifying] = useState<Project>();
  const [isCreating, setCreating] = useState(false);
  if (!projects) return read.failure === undefined ? null : <PageFailed failure={read.failure} onRetry={read.retry} />;

  const restore = async (project: Project) => {
    setBusy(project.id);
    try {
      await daemon.mutate('projects.unarchive', {accountId: (await daemon.binding()).accountId, projectId: project.id});
      read.reread();
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || t('Failed to restore Project.')});
    }
    setBusy(undefined);
  };
  const act = async (project: Project, action: ProjectAction) => {
    const {procedure, failure} = confirmation(project, action);
    setBusy(project.id);
    try {
      await daemon.mutate(procedure, {accountId: (await daemon.binding()).accountId, projectId: project.id});
      read.reread();
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || failure});
    }
    setBusy(undefined);
  };
  const {active, archived} = split(projects);
  const rows = (list: Project[]) => list.map(project => <ProjectRow key={project.id} project={project} host={hostOf(project)} href={auxAddress(`/u/${env.accountId}/projects/${project.id}`)} isBusy={busy === project.id} onAct={action => setAsking({project, action})} onRestore={() => void restore(project)} onVerify={() => setVerifying(project)} onMoveOnHost={() => setMovingOnHost(project)} />);
  return (
    <Page title={t('Projects')}>
      <Section title={t('Projects')} hidesHeading>
        <Group>
          {rows(active)}
          <button type="button" className="settings-row settings-row--pressable settings-row--action" onClick={() => setCreating(true)}>
            <Plus size={16} strokeWidth={1.75} aria-hidden />
            <span className="settings-row__title" data-settings-field={t('Create')}>
              {t('Create')}
            </span>
          </button>
        </Group>
      </Section>
      {archived.length ? (
        <Section title={t('Archived')}>
          <Group>{rows(archived)}</Group>
        </Section>
      ) : null}
      <SshHostsSection env={env} />
      {isCreating ? <ProjectDialog env={env} onClose={() => setCreating(false)} onCreated={read.reread} /> : null}
      {movingOnHost ? <SshFolderDialog env={env} project={movingOnHost} onClose={() => setMovingOnHost(undefined)} onMoved={read.reread} /> : null}
      {verifying ? <VerifyOnStopDialog env={env} projectId={verifying.id} scopeLabel={verifying.name} onClose={() => setVerifying(undefined)} /> : null}
      <Confirm
        question={asking && confirmation(asking.project, asking.action)}
        onAnswer={isConfirmed => {
          if (isConfirmed && asking) void act(asking.project, asking.action);
          setAsking(undefined);
        }}
      />
    </Page>
  );
}
