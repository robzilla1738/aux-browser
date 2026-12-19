// Settings → Experiments → Context Awareness.
import dayjs from 'dayjs';
import {AppWindow, Globe, Pause, Play, Plus, ShieldOff, Trash2} from 'lucide-react';
import {useEffect, useState} from 'react';
import {useLoaded, usePolled, useSlice, type Env} from '../env.ts';
import {BackLink, Confirm, Dialog, Group, Page, PressableRow, Row, RowMenu, Section, Select, Skeleton, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {blockedRules, isDomain, retentionLabel, retentionOptions, withContextDefaults, withRule, withoutRule, type ContextAwarenessSettings, type ContextRule} from './context-awareness.ts';
import {t} from '../../strings/t.ts';

type Status = {
  state?: string;
  healthy?: boolean;
  message?: string;
  accessibilityTrusted?: boolean;
  inputMonitoringTrusted?: boolean;
  screenRecordingTrusted?: boolean;
  backlog?: number;
  storageBytes?: number;
  summaryCount?: number;
  lastEventAt?: number | null;
};
type Permissions = {supported?: boolean; built?: boolean; accessibility?: boolean; inputMonitoring?: boolean; screenRecording?: boolean};
type Application = {name: string; bundleId: string; icon?: string | null};
type Clearing = 'tenMinutes' | 'hour' | 'today' | 'all';

const account = async (env: Env) => ({accountId: (await env.daemon.binding()).accountId});
const megabytes = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
const permissionText = (granted: boolean | undefined) => granted === undefined ? '' : granted ? t('Allowed') : t('Not allowed');

function DomainDialog({isOpen, onAdd, onClose}: {isOpen: boolean; onAdd(domain: string): void; onClose(): void}) {
  const [domain, setDomain] = useState('');
  useEffect(() => void (isOpen && setDomain('')), [isOpen]);
  const trimmed = domain.trim().toLowerCase().replace(/^https?:\/\//, '').split(/[/?#]/, 1)[0] ?? '';
  const valid = isDomain(trimmed);
  return (
    <Dialog title={t('Block a website')} isOpen={isOpen} onClose={onClose} width={420} error={domain && !valid ? t('Enter a website domain, such as example.com.') : undefined}
      footer={<>
        <button type="button" className="kit-button kit-button--secondary" onClick={onClose}>{t('Cancel')}</button>
        <button type="button" className="kit-button kit-button--default" disabled={!valid} onClick={() => (onAdd(trimmed), onClose())}>{t('Block website')}</button>
      </>}>
      <input className="kit-input" aria-label={t('Website domain')} placeholder={t('example.com')} autoFocus value={domain} onChange={event => setDomain(event.target.value)}
        onKeyDown={event => (event.key === 'Enter' && !event.nativeEvent.isComposing && valid ? (onAdd(trimmed), onClose()) : undefined)} />
    </Dialog>
  );
}

function AppDialog({env, isOpen, taken, onAdd, onClose}: {env: Env; isOpen: boolean; taken: Set<string>; onAdd(app: Application): void; onClose(): void}) {
  const [apps, setApps] = useState<Application[]>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!isOpen) return;
    setApps(undefined);
    setFailed(false);
    let current = true;
    void account(env).then(({accountId}) => env.daemon.query('contextAwareness.listApplications', {accountId})).then(list => {
      if (current) setApps((list as Application[]).filter(app => !taken.has(app.bundleId)));
    }, () => current && setFailed(true));
    return () => { current = false; };
  }, [isOpen]);
  return (
    <Dialog title={t('Block an app')} isOpen={isOpen} onClose={onClose} width={460}
      footer={<button type="button" className="kit-button kit-button--secondary" onClick={onClose}>{t('Cancel')}</button>}>
      {failed ? <p className="settings-row__description" role="alert">{t('Applications could not be loaded.')}</p> : !apps ? <Skeleton width="100%" height={160} radius="var(--aux-radius-lg)" /> : (
        <div className="settings-group settings-group--borderless">
          {apps.length ? apps.map(app => (
            <PressableRow key={app.bundleId} title={app.name} description={app.bundleId} leading={app.icon ? <img src={app.icon} alt="" width={20} height={20} /> : <AppWindow size={18} strokeWidth={1.75} aria-hidden />} onPress={() => (onAdd(app), onClose())} />
          )) : <p className="settings-row__description">{t('Every application is already blocked.')}</p>}
        </div>
      )}
    </Dialog>
  );
}

export function ContextAwareness({env}: {env: Env}) {
  const saved = useSlice(env.settings.settings)?.contextAwareness as Partial<ContextAwarenessSettings> | undefined;
  const settings = withContextDefaults(saved);
  const isSaving = useSlice(env.settings.pending).has('contextAwareness');
  const [addingApp, setAddingApp] = useState(false);
  const [addingDomain, setAddingDomain] = useState(false);
  const [clearing, setClearing] = useState<Clearing>();
  const [disabling, setDisabling] = useState(false);
  // Only the fields a control changed: a pause the daemon wrote meanwhile stays.
  const set = (change: Partial<ContextAwarenessSettings>) => void env.settings.patch('contextAwareness', change);
  // Only Settings writes the rules; each edit waits for the one before it, so the list it builds from is the saved one.
  const setRule = (rule: ContextRule) => set({rules: withRule(settings, rule).rules});
  const removeRule = (rule: ContextRule) => set({rules: withoutRule(settings, rule).rules});
  const [status, askStatus] = usePolled(async () => (await env.daemon.query('contextAwareness.historyStatus', await account(env))) as Status, answer => answer?.state === 'running' ? 10_000 : 5_000);
  const [permissions, askPermissions] = usePolled(async () => (await env.daemon.query('contextAwareness.permissions', await account(env))) as Permissions, () => 10_000);
  const pause = async (durationMs?: number) => {
    try {
      await env.daemon.mutate('contextAwareness.pause', {...await account(env), ...durationMs ? {durationMs} : {}});
      await env.settings.load();
      askStatus();
    } catch (error) {
      env.toaster.show({kind: 'error', title: t('Could not pause Context Awareness.'), description: messageOf(error)});
    }
  };
  const resume = async () => {
    try {
      await env.daemon.mutate('contextAwareness.resume', await account(env));
      await env.settings.load();
      askStatus();
    } catch (error) {
      env.toaster.show({kind: 'error', title: t('Could not resume Context Awareness.'), description: messageOf(error)});
    }
  };
  const requestPermissions = async () => {
    try {
      await env.daemon.mutate('contextAwareness.requestPermissions', await account(env));
      askPermissions();
    } catch (error) {
      env.toaster.show({kind: 'error', title: t('Could not open permission settings.'), description: messageOf(error)});
    }
  };
  const clear = async (kind: Clearing) => {
    try {
      const now = Date.now();
      const target = kind === 'tenMinutes' ? {kind: 'timeRange', from: now - 10 * 60_000, to: now} : kind === 'hour' ? {kind: 'timeRange', from: now - 60 * 60_000, to: now} : {kind};
      await env.daemon.mutate('contextAwareness.clear', {...await account(env), target});
      env.toaster.show({kind: 'success', title: kind === 'today' ? t('Today’s activity cleared.') : t('Captured activity cleared.')});
      askStatus();
    } catch (error) {
      env.toaster.show({kind: 'error', title: t('Could not clear captured activity.'), description: messageOf(error)});
    }
  };
  const paused = settings.pausedUntil !== null && settings.pausedUntil > Date.now();
  const blocked = blockedRules(settings), appsBlocked = blocked.filter(rule => rule.scope === 'app' && rule.bundleId), domainsBlocked = blocked.filter(rule => rule.scope === 'url' && rule.urlDomain);
  const blockedKey = appsBlocked.map(rule => rule.bundleId!).join('\0');
  const appList = useLoaded(async () => blockedKey ? (await env.daemon.query('contextAwareness.listApplications', await account(env))) as Application[] : [], [blockedKey]);
  const appName = (bundleId: string) => appList.value?.find(app => app.bundleId === bundleId)?.name ?? bundleId;
  const changeEnabled = (enabled: boolean) => {
    if (!enabled) return setDisabling(true);
    set({enabled, pausedUntil: null});
    if (permissions && [permissions.accessibility, permissions.screenRecording].some(granted => granted === false)) void requestPermissions();
  };
  const needsPermissions = permissions && permissions.supported !== false && [permissions.accessibility, permissions.screenRecording].some(granted => granted === false);
  return (
    <Page title={t('Context Awareness')} lead={env.query.get('from') === 'experiments' && <BackLink label={t('Back to Experiments')} onPress={() => env.navigate('experiments')} />}>
      <Section title={t('Capture')}>
        <Group>
          <Row title={t('Capture activity')} description={t('Let Aux understand what you are doing so it can answer questions about your work. Activity is stored encrypted on this Mac.')}>
            <Switch label={t('Capture activity')} isOn={settings.enabled} isDisabled={isSaving} onChange={changeEnabled} />
          </Row>
          <Row title={t('Pause capture')} description={paused && settings.pausedUntil !== null && settings.pausedUntil < Number.MAX_SAFE_INTEGER ? t('Paused until {1}', dayjs(settings.pausedUntil).format('MMM D, h:mm A')) : paused ? t('Paused indefinitely') : status?.state === 'running' ? t('Capture is running') : t('Capture is not running')}>
            {paused ? (
              <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={!settings.enabled || isSaving} onClick={() => void resume()}><Play size={14} aria-hidden />{t('Resume')}</button>
            ) : !settings.enabled || isSaving ? (
              <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled><Pause size={14} aria-hidden />{t('Pause')}</button>
            ) : (
              <RowMenu label={t('Pause capture')} trigger={{className: 'kit-button kit-button--outline kit-button--sm', icon: <><Pause size={14} aria-hidden />{t('Pause')}</>}} actions={[
                {label: t('For 15 minutes'), onPress: () => void pause(15 * 60_000)},
                {label: t('For 30 minutes'), onPress: () => void pause(30 * 60_000)},
                {label: t('For 1 hour'), onPress: () => void pause(60 * 60_000)},
                {label: t('Indefinitely'), onPress: () => void pause()},
              ]} />
            )}
          </Row>
          <Row title={t('Capture typed text')} description={t('Save the sentences you type. Aux never stores keystrokes or password fields.')}>
            <Switch label={t('Capture typed text')} isOn={settings.captureTypedText} isDisabled={isSaving} onChange={captureTypedText => set({captureTypedText})} />
          </Row>
          <Row title={t('Screen OCR')} description={t('When a window has no readable text, read it from the screen. Only the text is kept.')}>
            <Switch label={t('Screen OCR')} isOn={settings.screenOcr} isDisabled={isSaving} onChange={screenOcr => set({screenOcr})} />
          </Row>
          <Row title={t('Keep activity')} description={t('Aux deletes raw captures after this many days. Summaries stay.')}>
            <Select label={t('Keep activity')} value={settings.retentionDays} isDisabled={isSaving} options={retentionOptions(settings.retentionDays).map(days => ({value: days, label: retentionLabel(days)}))} onChange={retentionDays => set({retentionDays})} />
          </Row>
        </Group>
      </Section>
      <Section title={t('Permissions')}>
        <Group>
          <Row title={t('Accessibility')} description={permissionText(permissions?.accessibility)} />
          <Row title={t('Screen Recording')} description={permissionText(permissions?.screenRecording)} />
          {needsPermissions ? (
            <Row title={t('macOS permissions')} description={t('Aux needs these permissions to observe apps outside the browser.')}>
              <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => void requestPermissions()}>{t('Request')}</button>
            </Row>
          ) : null}
        </Group>
      </Section>
      <Section title={t('Privacy')}>
        <Group>
          {appsBlocked.map(rule => (
            <Row key={rule.bundleId} title={appName(rule.bundleId!)} description={rule.bundleId!}>
              <RowMenu label={t('Remove {1}', appName(rule.bundleId!))} actions={[{label: t('Remove'), icon: <Trash2 size={16} strokeWidth={1.75} aria-hidden />, isDestructive: true, isDisabled: isSaving, onPress: () => removeRule(rule)}]} />
            </Row>
          ))}
          <PressableRow title={t('Block an app')} description={t('Choose an app Aux never observes.')} leading={<Plus size={16} strokeWidth={1.75} aria-hidden />} isDisabled={isSaving} onPress={() => setAddingApp(true)} />
        </Group>
        <Group>
          {domainsBlocked.map(rule => (
            <Row key={rule.urlDomain} title={rule.urlDomain!} description={t('Blocked website')}>
              <RowMenu label={t('Remove {1}', rule.urlDomain!)} actions={[{label: t('Remove'), icon: <Trash2 size={16} strokeWidth={1.75} aria-hidden />, isDestructive: true, isDisabled: isSaving, onPress: () => removeRule(rule)}]} />
            </Row>
          ))}
          <PressableRow title={t('Block a website')} description={t('Choose a website Aux never observes.')} leading={<Globe size={16} strokeWidth={1.75} aria-hidden />} isDisabled={isSaving} onPress={() => setAddingDomain(true)} />
        </Group>
      </Section>
      <Section title={t('Data')}>
        <Group>
          <Row title={t('Captured activity')} description={status ? t('{1} stored · {2} summaries', megabytes(status.storageBytes ?? 0), (status.summaryCount ?? 0).toLocaleString()) : undefined} />
          <PressableRow title={t('Clear last 10 minutes')} description={t('Delete the last 10 minutes of captured activity from this Mac.')} leading={<Trash2 size={16} strokeWidth={1.75} aria-hidden />} onPress={() => setClearing('tenMinutes')} />
          <PressableRow title={t('Clear last hour')} description={t('Delete the last hour of captured activity from this Mac.')} leading={<Trash2 size={16} strokeWidth={1.75} aria-hidden />} onPress={() => setClearing('hour')} />
          <PressableRow title={t('Clear today')} description={t('Delete today’s captured activity from this Mac.')} leading={<Trash2 size={16} strokeWidth={1.75} aria-hidden />} onPress={() => setClearing('today')} />
          <PressableRow title={t('Clear all activity')} description={t('Delete every captured activity record from this Mac.')} leading={<ShieldOff size={16} strokeWidth={1.75} aria-hidden />} onPress={() => setClearing('all')} />
        </Group>
      </Section>
      <AppDialog env={env} isOpen={addingApp} taken={new Set(appsBlocked.map(rule => rule.bundleId!))} onAdd={app => setRule({scope: 'app', behavior: 'do_not_observe', bundleId: app.bundleId})} onClose={() => setAddingApp(false)} />
      <DomainDialog isOpen={addingDomain} onAdd={domain => setRule({scope: 'url', behavior: 'do_not_observe', urlDomain: domain})} onClose={() => setAddingDomain(false)} />
      <Confirm question={disabling ? {
        title: t('Disable Context Awareness?'),
        description: t('Aux will stop capturing your activity. Existing history stays on this Mac until it expires or you delete it.'),
        action: t('Disable'),
      } : undefined} onAnswer={confirmed => {
        setDisabling(false);
        if (confirmed) set({enabled: false, pausedUntil: null});
      }} />
      <Confirm question={clearing ? {
        title: clearing === 'all' ? t('Clear all captured activity?') : clearing === 'today' ? t('Clear today’s activity?') : clearing === 'hour' ? t('Clear the last hour?') : t('Clear the last 10 minutes?'),
        description: clearing === 'all' ? t('This deletes every captured activity record from this Mac. This cannot be undone.') : t('This deletes those captured activity records from this Mac. This cannot be undone.'),
        action: clearing === 'all' ? t('Clear all') : t('Clear'),
      } : undefined} onAnswer={confirmed => {
        const kind = clearing;
        setClearing(undefined);
        if (confirmed && kind) void clear(kind);
      }} />
    </Page>
  );
}
