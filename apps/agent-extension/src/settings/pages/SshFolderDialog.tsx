// An SSH Project's working folder changed: another folder on its host, or on another saved one,
// picked in the host's folders. The Project and the chats working in its folder move there; nothing is copied or deleted.
import {useState} from 'react';
import {t} from '../../strings/t.ts';
import type {Env} from '../env.ts';
import {Dialog, Spinner} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {SshProjectLocation, type SshLocation} from './SshProjectLocation.tsx';

/** A Project's folder on an SSH host, as the daemon keys it (apps/daemon/src/ssh/identity.ts): `ssh://<host id><path>`. */
export function hostFolderOf(workspacePath: string | undefined): {hostId: string; path: string} | undefined {
  const found = workspacePath?.match(/^ssh:\/\/([^/]+)(\/.*)$/);
  if (!found) return undefined;
  try {
    return {hostId: decodeURIComponent(found[1]!), path: found[2]!};
  } catch {
    return undefined;
  }
}

export function SshFolderDialog({env, project, onClose, onMoved}: {
  env: Pick<Env, 'daemon' | 'bridge'>; project: {id: string; name: string; workspacePath?: string}; onClose(): void; onMoved(): void;
}) {
  const current = hostFolderOf(project.workspacePath);
  const [location, setLocation] = useState<SshLocation>();
  const [isSaving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string>();
  const unchanged = !location || (location.hostId === current?.hostId && location.path === current.path);
  const save = async () => {
    if (!location) return;
    setSaving(true);
    setFailure(undefined);
    try {
      const {accountId} = await env.daemon.binding();
      await env.daemon.mutate('code.sshMoveProject', {accountId, projectId: project.id, hostId: location.hostId, remotePath: location.path});
      onMoved();
      onClose();
    } catch (error) {
      setFailure(messageOf(error) || t('Failed to update the working directory.'));
    }
    setSaving(false);
  };
  return (
    <Dialog title={t('Project folder')} description={t('Choose the folder {1} works in on an SSH host.', project.name)} isOpen width={512}
      canDismiss={!isSaving} onClose={onClose} error={failure}
      footer={
        <>
          <button type="button" className="kit-button kit-button--secondary" disabled={isSaving} onClick={onClose}>{t('Cancel')}</button>
          <button type="button" className="kit-button kit-button--default" disabled={isSaving || unchanged} onClick={() => void save()}>
            {isSaving ? <Spinner /> : null}
            {t('Save')}
          </button>
        </>
      }>
      <SshProjectLocation env={env} busy={isSaving} initial={current} onChange={setLocation} />
    </Dialog>
  );
}
