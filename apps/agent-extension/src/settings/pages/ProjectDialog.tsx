import {FileCode2, Folder, FolderPlus, X} from 'lucide-react';
import {useId, useRef, useState, type ChangeEvent} from 'react';
import type {ProjectChoice} from '../../chat/composer/view/Menus.tsx';
import type {Bridge} from '../../platform/bridge.ts';
import {t} from '../../strings/t.ts';
import type {Env} from '../env.ts';
import {Dialog, Select, Spinner} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {canSave, COLORS, DEFAULTS, folderRefusal, idOf, NAME_LIMIT, nameError, whyNotSaved, type Color} from './project-form.ts';
import {SshProjectLocation, type SshLocation} from './SshProjectLocation.tsx';

export type InspectedWorkspace = {
  name: string;
  folders: {path: string; name: string; exists: boolean}[];
  missing: string[];
  hasAuxJson: boolean;
};

/** Merges valid folders from an inspected `.code-workspace` file into existing folder selections. */
export function mergeWorkspaceFolders(existing: readonly string[], inspected: InspectedWorkspace): {
  folders: string[];
  added: number;
  missingCount: number;
} {
  const next = [...existing];
  let added = 0;
  for (const folder of inspected.folders) {
    if (!folder.exists) continue;
    if (!next.includes(folder.path)) {
      next.push(folder.path);
      added += 1;
    }
  }
  return {folders: next, added, missingCount: inspected.missing.length};
}

export function SourceFolders({folders, bridge, daemon, onChange, onWorkspaceName, onError, disabled}: {
  folders: string[];
  bridge: Bridge | undefined;
  daemon?: Env['daemon'];
  onChange(paths: string[]): void;
  onWorkspaceName?(name: string): void;
  onError(error: string): void;
  disabled: boolean;
}) {
  const folderGroup = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [picking, setPicking] = useState(false);
  const add = async () => {
    if (!bridge) return onError(t('Folder selection is unavailable in this browser.'));
    setPicking(true);
    onError('');
    try {
      const reply = await bridge('Aux.pickDirectory', {prompt: t('Choose a source folder')}) as {status?: string; path?: string};
      const refusal = folderRefusal(reply);
      if (refusal) return onError(refusal);
      const path = reply.path?.replace(/\/+$/, '') || (reply.path === '/' ? '/' : undefined);
      if (path && !folders.includes(path)) onChange([...folders, path]);
    } catch (error) {
      onError(messageOf(error) || t('There was an error opening the folder picker.'));
    } finally {
      setPicking(false);
    }
  };
  const importWorkspaceFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !daemon) return;
    setPicking(true);
    onError('');
    try {
      const content = await file.text();
      const {accountId} = await daemon.binding();
      let inspected = await daemon.query('projects.inspectCodeWorkspace', {
        accountId,
        content,
        fileName: file.name,
      }) as InspectedWorkspace;
      // If the .code-workspace uses relative paths, ask for its containing folder so we can resolve every root.
      const hasRelativeMissing = inspected.folders.some(folder => !folder.exists && !folder.path.startsWith('/'));
      if (hasRelativeMissing && bridge) {
        const picked = await bridge('Aux.pickDirectory', {prompt: t('Choose the folder containing {1}', file.name)}) as {status?: string; path?: string};
        if (picked?.path) {
          inspected = await daemon.query('projects.inspectCodeWorkspace', {
            accountId,
            content,
            baseDir: picked.path,
            fileName: file.name,
          }) as InspectedWorkspace;
        }
      }
      const merged = mergeWorkspaceFolders(folders, inspected);
      if (merged.added === 0 && merged.folders.length === folders.length) {
        onError(t('No existing folders were found in that workspace file.'));
        return;
      }
      onChange(merged.folders);
      if (inspected.name) onWorkspaceName?.(inspected.name);
      if (merged.missingCount > 0) {
        onError(t('Imported {1} folders ({2} missing on disk).', merged.added, merged.missingCount));
      }
    } catch (error) {
      onError(messageOf(error) || t('Could not import .code-workspace file.'));
    } finally {
      setPicking(false);
    }
  };
  return (
    <fieldset className="project-sources" disabled={disabled || picking}>
      <legend>{t('Source folders')}</legend>
      <div className="project-sources__box">
        {folders.length ? <ul>{folders.map((path, index) => <li key={path}>
          <Folder size={16} aria-hidden />
          <span title={path}><strong>{path.split('/').at(-1) || '/'}</strong><small dir="ltr">{path}</small></span>
          <label className="project-sources__default" title={t('Use {1} as the default folder', path)}>
            <input type="radio" name={folderGroup} checked={index === 0} aria-label={t('Use {1} as the default folder', path)}
              onChange={() => onChange([path, ...folders.filter(folder => folder !== path)])} />
            <span aria-hidden>{t('Default')}</span>
          </label>
          <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Remove {1}', path)} onClick={() => onChange(folders.filter(folder => folder !== path))}>
            <X size={14} aria-hidden />
          </button>
        </li>)}</ul> : <span className="project-sources__hint">{t('Add a folder on this computer')}</span>}
        <div className="project-sources__actions">
          <button type="button" className="kit-button kit-button--secondary kit-button--sm" onClick={() => void add()}>
            {picking ? <Spinner /> : <FolderPlus size={15} aria-hidden />}{t('Add folder')}
          </button>
          {daemon ? (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept=".code-workspace,application/json"
                hidden
                className="project-sources__file-input"
                aria-label={t('Import .code-workspace')}
                onChange={event => void importWorkspaceFile(event)}
              />
              <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => fileInputRef.current?.click()}>
                <FileCode2 size={15} aria-hidden />{t('Import .code-workspace')}
              </button>
            </>
          ) : null}
        </div>
      </div>
    </fieldset>
  );
}

export function ProjectDialog({env, initialName = '', onClose, onCreated}: {
  env: Pick<Env, 'daemon' | 'bridge'>; initialName?: string; onClose(): void; onCreated(project: ProjectChoice): void;
}) {
  const [name, setName] = useState(initialName);
  /** The person named the Project: a folder chosen on a host no longer names it. */
  const named = useRef(initialName.trim() !== '');
  const [color, setColor] = useState<Color>(DEFAULTS.color);
  const [showsColors, setShowsColors] = useState(false);
  const [targetKind, setTargetKind] = useState<'local' | 'ssh'>('local');
  const [folders, setFolders] = useState<string[]>([]);
  const [remote, setRemote] = useState<SshLocation>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');

  const readyToSave = targetKind === 'local'
    ? canSave(name, folders[0], busy)
    : !busy && nameError(name) === undefined && remote !== undefined;
  const why = busy
    ? undefined
    : targetKind === 'local'
      ? whyNotSaved(name, folders[0])
      : !name.trim()
        ? t('Add a name to continue.')
        : !remote
          ? t('Choose a host and a folder on it to continue.')
          : undefined;

  const create = async () => {
    if (!readyToSave) return;
    setFailure('');
    setBusy(true);
    try {
      const {accountId} = await env.daemon.binding();
      if (targetKind === 'ssh') {
        const reply = (await env.daemon.mutate('code.sshCreateProject', {
          accountId,
          id: idOf(name),
          name: name.trim(),
          icon: DEFAULTS.icon,
          color,
          hostId: remote!.hostId,
          remotePath: remote!.path,
        })) as {project: ProjectChoice};
        onCreated(reply.project);
      } else {
        const made = await env.daemon.mutate('projects.create', {accountId, id: idOf(name), name: name.trim(), icon: DEFAULTS.icon, color, workspacePath: folders[0], sourceFolders: folders}) as ProjectChoice;
        onCreated(made);
      }
      onClose();
    } catch (error) {
      setFailure(messageOf(error) || t('Could not create the Project.'));
      setBusy(false);
    }
  };
  return (
    <>
      <Dialog title={t('Create Project')} isOpen width={520} canDismiss={!busy} onClose={onClose} error={failure || (name.trim() ? nameError(name) : undefined)} why={why}
        footer={<>
          <button type="button" className="kit-button kit-button--secondary" disabled={busy} onClick={onClose}>{t('Cancel')}</button>
          <button type="button" className="kit-button kit-button--default" disabled={!readyToSave} onClick={() => void create()}>
            {busy && <Spinner />}{t('Create Project')}
          </button>
        </>}>
        <div className="settings-form">
          <div className="project-name-field">
            <input className="kit-input" aria-label={t('Project name')} placeholder={t('Project name')} autoFocus disabled={busy} maxLength={NAME_LIMIT} value={name}
              onChange={event => { named.current = event.target.value.trim() !== ''; setName(event.target.value); }} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) void create(); }} />
            <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" data-project-color={color} aria-label={t('Colour')} aria-expanded={showsColors} onClick={() => setShowsColors(!showsColors)}>
              <Folder size={16} strokeWidth={1.75} aria-hidden />
            </button>
          </div>
          {showsColors && <div className="settings-colors" role="group" aria-label={t('Colour')}>
            {COLORS.map(each => <button key={each} type="button" aria-label={t('Change color to {1}', each)} aria-pressed={each === color} data-project-color={each}
              onClick={() => { setColor(each); setShowsColors(false); }}><i aria-hidden /></button>)}
          </div>}
          <label className="settings-field">
            <span>{t('Location')}</span>
            <Select
              label={t('Location')}
              value={targetKind}
              isDisabled={busy}
              options={[
                {value: 'local', label: t('On this Mac')},
                {value: 'ssh', label: t('On an SSH host')},
              ]}
              onChange={value => {
                if (value === 'local' || value === 'ssh') {
                  setTargetKind(value);
                  setFailure('');
                }
              }}
            />
          </label>
          {targetKind === 'local' ? (
            <SourceFolders
              bridge={env.bridge}
              daemon={env.daemon}
              folders={folders}
              disabled={busy}
              onError={setFailure}
              onWorkspaceName={wsName => { if (!name.trim()) setName(wsName.slice(0, NAME_LIMIT)); }}
              onChange={paths => {
                setFolders(paths);
                if (!name && paths.length === 1) setName((paths[0]!.split('/').at(-1) || '').slice(0, NAME_LIMIT));
              }}
            />
          ) : (
            <SshProjectLocation env={env} busy={busy} onChange={setRemote}
              onFolderName={folder => { if (!named.current) setName(folder.slice(0, NAME_LIMIT)); }} />
          )}
        </div>
      </Dialog>
    </>
  );
}
