import {AppWindow, ChevronDown, ChevronRight, Copy, Ellipsis, ExternalLink, FolderOpen, Link, Pencil, Trash2} from 'lucide-react';
import {useEffect, useState} from 'react';
import {useMenuFlyout} from '../../kit/use-flyout-hover.ts';
import {Menu, useMenuClose} from '../composer/view/Menus.tsx';
import {Confirm, Dialog, Spinner} from '../../settings/kit/Kit.tsx';
import {plainMessage} from '../../settings/toasts.ts';
import {t} from '../../strings/t.ts';
import {nameOf, orderedApps, type FileActions, type OpenApp} from './changed-files.ts';

type Apps = OpenApp[] | 'loading' | 'failed';

function useApps(actions: FileActions, path: string): Apps {
  const [apps, setApps] = useState<Apps>('loading');
  useEffect(() => void actions.apps(path).then(found => setApps(orderedApps(found)), () => setApps('failed')), [path]);
  return apps;
}

const AppIcon = ({app}: {app: OpenApp}) => (app.iconDataUrl ? <img className="chat-file-app__icon" src={app.iconDataUrl} alt="" width={16} height={16} /> : <AppWindow size={16} strokeWidth={1.75} aria-hidden />);

function AppItem({actions, path, app, showsDefault}: {actions: FileActions; path: string; app: OpenApp; showsDefault: boolean}) {
  const close = useMenuClose();
  return (
    <button type="button" role="menuitem" className="kit-menu__item" onClick={() => (close(), void actions.openWith(path, app.appPath).catch(error => actions.toast('error', plainMessage(error, t('There was an error opening the file.')))))}>
      <AppIcon app={app} />
      <span className="chat-file-app__name">{app.appName}</span>
      {showsDefault && app.default ? <span className="chat-file-app__default">{t('Default')}</span> : null}
    </button>
  );
}

/** "Open with...": a menu beside the item, opened by hovering or pressing it. */
function OpenWithItems({actions, path, showsDefault}: {actions: FileActions; path: string; showsDefault: boolean}) {
  const apps = useApps(actions, path);
  const {triggerProps, popupProps, mounted} = useMenuFlyout(224, 420);
  return (
    <>
      <button type="button" role="menuitem" className="kit-menu__item" {...triggerProps}>
        <ExternalLink size={16} strokeWidth={1.75} aria-hidden />
        <span className="chat-file-app__name">{t('Open with...')}</span>
        <ChevronRight size={14} strokeWidth={1.75} aria-hidden />
      </button>
      <div role="menu" className="kit-menu kit-menu--side" aria-label={t('Open with...')} {...popupProps}>
        {!mounted ? null : apps === 'loading' ? (
          <button type="button" role="menuitem" className="kit-menu__item" disabled>
            <Spinner />
            {t('Loading apps…')}
          </button>
        ) : apps === 'failed' ? (
          <button type="button" role="menuitem" className="kit-menu__item" disabled>
            {t('Failed to load apps')}
          </button>
        ) : apps.length ? (
          apps.map(app => <AppItem key={app.appPath} actions={actions} path={path} app={app} showsDefault={showsDefault} />)
        ) : (
          <button type="button" role="menuitem" className="kit-menu__item" disabled>
            {t('No apps available')}
          </button>
        )}
      </div>
    </>
  );
}

function FileMenuItems({actions, path, showsDefault, onRename, onDelete}: {actions: FileActions; path: string; showsDefault: boolean; onRename(): void; onDelete(): void}) {
  const close = useMenuClose();
  const act = (run: () => Promise<void>, done: string | undefined, failure: string) => () => (close(), void run().then(() => (done ? actions.toast('success', done) : undefined), () => actions.toast('error', failure)));
  return (
    <>
      <button type="button" role="menuitem" className="kit-menu__item" onClick={act(() => actions.copyFile(path), t('Copied'), t('There was an error copying the file.'))}>
        <Copy size={16} strokeWidth={1.75} aria-hidden />
        {t('Copy file')}
      </button>
      <button type="button" role="menuitem" className="kit-menu__item" onClick={act(() => actions.copyPath(path), t('Path copied'), t('There was an error copying the path.'))}>
        <Link size={16} strokeWidth={1.75} aria-hidden />
        {t('Copy path')}
      </button>
      <div className="kit-menu__separator" role="separator" />
      <RevealItem actions={actions} path={path} />
      <OpenWithItems actions={actions} path={path} showsDefault={showsDefault} />
      <div className="kit-menu__separator" role="separator" />
      <button type="button" role="menuitem" className="kit-menu__item" onClick={() => (close(), onRename())}>
        <Pencil size={16} strokeWidth={1.75} aria-hidden />
        {t('Rename')}
      </button>
      <button type="button" role="menuitem" className="kit-menu__item kit-menu__item--destructive" onClick={() => (close(), onDelete())}>
        <Trash2 size={16} strokeWidth={1.75} aria-hidden />
        {t('Delete')}
      </button>
    </>
  );
}

/** The ⋯ menu of a file a run touched, with its rename dialog and delete confirmation. `isCard`: on the created-file card, the apps carry no Default tag. */
export function FileMenu({
  actions,
  path,
  isCard = false,
  triggerClassName = 'kit-button kit-button--ghost kit-button--icon-xs chat-file__menu',
}: {
  actions: FileActions;
  path: string;
  isCard?: boolean;
  triggerClassName?: string;
}) {
  const [asking, setAsking] = useState<{kind: 'rename'; name: string} | {kind: 'delete'}>();
  const name = asking?.kind === 'rename' ? asking.name.trim() : '';
  const rename = () => {
    setAsking(undefined);
    if (name && name !== nameOf(path)) void actions.rename(path, name).catch(() => actions.toast('error', t('There was an error renaming the file.')));
  };
  return (
    <>
      <Menu label={t('File options')} isIconOnly width={208} triggerClassName={triggerClassName} menuClassName="kit-menu--end" icon={Ellipsis} iconSize={14}>
        <FileMenuItems actions={actions} path={path} showsDefault={!isCard} onRename={() => setAsking({kind: 'rename', name: nameOf(path)})} onDelete={() => setAsking({kind: 'delete'})} />
      </Menu>
      <Dialog
        title={t('Rename file')}
        isOpen={asking?.kind === 'rename'}
        onClose={() => setAsking(undefined)}
        footer={
          <>
            <button type="button" className="kit-button kit-button--secondary" onClick={() => setAsking(undefined)}>
              {t('Cancel')}
            </button>
            <button type="button" className="kit-button kit-button--default" disabled={!name} onClick={rename}>
              {t('Rename')}
            </button>
          </>
        }
      >
        <input className="kit-input" aria-label={t('File name')} autoFocus value={asking?.kind === 'rename' ? asking.name : ''} onChange={event => setAsking({kind: 'rename', name: event.target.value})} onKeyDown={event => (event.key === 'Enter' && !event.nativeEvent.isComposing && name ? rename() : undefined)} />
      </Dialog>
      <Confirm
        question={asking?.kind === 'delete' ? {title: t('Delete “{1}”?', nameOf(path)), description: t('This will permanently delete the file from this task.'), action: t('Delete')} : undefined}
        onAnswer={isConfirmed => (setAsking(undefined), isConfirmed ? void actions.remove(path).catch(() => actions.toast('error', t('There was an error deleting the file.'))) : undefined)}
      />
    </>
  );
}

function RevealItem({actions, path}: {actions: FileActions; path: string}) {
  const close = useMenuClose();
  return (
    <button type="button" role="menuitem" className="kit-menu__item" onClick={() => (close(), void actions.reveal(path).catch(error => actions.toast('error', plainMessage(error, t('There was an error revealing the file in Finder.')))))}>
      <FolderOpen size={16} strokeWidth={1.75} aria-hidden />
      {t('Reveal in Finder')}
    </button>
  );
}

/** The preview's Open: the default app's icon and name, else an icon-only Open file; beside it "Open with another app" with the other apps and Reveal in Finder. */
export function OpenWith({actions, path}: {actions: FileActions; path: string}) {
  const apps = useApps(actions, path);
  const listed = Array.isArray(apps) ? apps : [];
  const preferred = listed.find(app => app.default);
  const others = listed.filter(app => app !== preferred);
  const failedToOpen = (error: unknown) => actions.toast('error', plainMessage(error, t('There was an error opening the file.')));
  return (
    <span className="chat-file-open">
      {preferred ? (
        <button type="button" className="kit-button kit-button--outline kit-button--xs" onClick={() => void actions.openWith(path, preferred.appPath).catch(failedToOpen)}>
          <AppIcon app={preferred} />
          {preferred.appName}
        </button>
      ) : (
        <button type="button" className="kit-button kit-button--outline kit-button--icon-xs" aria-label={t('Open file')} title={t('Open file')} onClick={() => void actions.openOnMac(path).catch(failedToOpen)}>
          <ExternalLink size={14} strokeWidth={1.75} aria-hidden />
        </button>
      )}
      <Menu label={t('Open with another app')} isIconOnly width={208} triggerClassName="kit-button kit-button--outline kit-button--icon-xs" menuClassName="kit-menu--end" icon={ChevronDown} iconSize={14}>
        {others.map(app => (
          <AppItem key={app.appPath} actions={actions} path={path} app={app} showsDefault={false} />
        ))}
        {others.length ? <div className="kit-menu__separator" role="separator" /> : null}
        <RevealItem actions={actions} path={path} />
      </Menu>
    </span>
  );
}
