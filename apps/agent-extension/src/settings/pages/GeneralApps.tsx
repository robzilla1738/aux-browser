import {AppWindow, Trash2} from 'lucide-react';
import {useEffect, useState} from 'react';
import {call, has, type Env} from '../env.ts';
import {Group, Row, RowMenu} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {AppLoadingRow} from './General.tsx';
import {appSite, sortedApps, type WebApp} from './general.ts';
import {t} from '../../strings/t.ts';

/** The browser's word that its list of apps changed (`auxBrowserPreferences.onWebAppsChanged`). */
type Heard = {addListener(listener: () => void): void; removeListener(listener: () => void): void};

/** The app's own icon, as its Dock icon starts from; the site's icon when it has none of the size, a plain window after that. */
function AppIcon({env, app}: {env: Env; app: WebApp}) {
  const [isMissing, setMissing] = useState(false);
  return isMissing ? <AppWindow className="settings-site__icon" size={20} strokeWidth={1.75} aria-hidden /> : <img className="settings-site__icon" src={app.icon || env.favicon(app.url, 32)} alt="" width={32} height={32} onError={() => setMissing(true)} />;
}

/** The pages installed as apps, by name, each opened in its own window or uninstalled through the browser's own
 * confirmation (which offers to clear the site's data). Read again whenever the browser says the list changed; absent
 * where the browser lacks the calls. The Apps section around it is General's (General.tsx). */
export function AppsList({env}: {env: Env}) {
  const prefs = has(env.prefs, 'listWebApps', 'openWebApp', 'uninstallWebApp') ? env.prefs : undefined;
  const [apps, setApps] = useState<WebApp[] | {failure: string}>();
  const [uninstalling, setUninstalling] = useState<string>();
  useEffect(() => {
    if (!prefs) return;
    let isCurrent = true;
    // A later read that fails keeps the list shown.
    const read = () => void call<{apps: WebApp[]}>(prefs, 'listWebApps').then(reply => (isCurrent ? setApps(sortedApps(reply.apps)) : undefined), error => (isCurrent ? setApps(shown => shown ?? {failure: messageOf(error)}) : undefined));
    const changed = (prefs as unknown as {onWebAppsChanged?: Heard}).onWebAppsChanged;
    read();
    changed?.addListener(read);
    return () => {
      isCurrent = false;
      changed?.removeListener(read);
    };
  }, [prefs]);
  if (!prefs) return null;
  const failed = (error: unknown, fallback: string) => env.toaster.show({kind: 'error', title: messageOf(error) || fallback});
  const uninstall = async (app: WebApp) => {
    setUninstalling(app.id);
    await call(prefs, 'uninstallWebApp', {id: app.id}).catch(error => failed(error, t('Could not uninstall {1}.', app.name)));
    setUninstalling(undefined);
  };
  return (
    <Group>
      {!apps ? (
        <AppLoadingRow />
      ) : 'failure' in apps ? (
        <Row title={t('Apps are unavailable')} description={apps.failure || undefined} />
      ) : !apps.length ? (
        <Row title={t('No apps yet')} />
      ) : (
        apps.map(app => (
          <div key={app.id} className="settings-row settings-site">
            <AppIcon env={env} app={app} />
            <div className="settings-row__label">
              <span className="settings-row__title">{app.name}</span>
              <span className="settings-row__description">{appSite(app.url)}</span>
            </div>
            <div className="settings-row__control">
              <button type="button" className="kit-button kit-button--secondary" disabled={uninstalling === app.id} onClick={() => void call(prefs, 'openWebApp', {id: app.id}).catch(error => failed(error, t('Could not open {1}.', app.name)))}>
                {t('Open')}
              </button>
              <RowMenu label={t('{1} actions', app.name)} actions={[{label: t('Uninstall…'), icon: <Trash2 size={16} strokeWidth={1.75} aria-hidden />, isDestructive: true, isDisabled: !app.canUninstall || uninstalling !== undefined, onPress: () => void uninstall(app)}]} />
            </div>
          </div>
        ))
      )}
    </Group>
  );
}
