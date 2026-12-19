// Settings › Experiments: Browser switches, opt-in Agent experiments (Context Awareness, Playbooks, Widgets),
// and Internal flags for eligible accounts.
import {ChevronRight, Play, RotateCcw, X} from 'lucide-react';
import {useCallback, useEffect, useState} from 'react';
import {DaemonError} from '../../platform/daemon.ts';
import {DEFAULT_SLIPSTREAM_SHORTCUT, LEGACY_SLIPSTREAM_KEY, listenForSlipstreamChanges, type SlipstreamPreferences} from '../../platform/slipstream.ts';
import {SlipstreamMark} from '../../minipopup/SlipstreamMark.tsx';
import {Keycaps} from '../../kit/Keycaps.tsx';
import {settingsChatContext} from '../chat-context.ts';
import {EXPERIMENT_CALLS, hasSwitch} from '../../platform/experiments.ts';
import {t} from '../../strings/t.ts';
import {call, has, useLoaded, useSetting, useSlice, type Env} from '../env.ts';
import {Group, Page, PressableRow, Row, Section, Spinner, Switch} from '../kit/Kit.tsx';
import type {Capabilities} from '../routes.ts';
import {messageOf} from '../toasts.ts';
import {withContextDefaults, type ContextAwarenessSettings} from './context-awareness.ts';
import {DETECT, FLAGS, LIVE_TAB_ROW, ONBOARDING, ONBOARDING_MESSAGE, ONBOARDING_SKILL, START} from './experimental.ts';
import {miniPopupKeys, useMiniPopupEnabled} from './MiniPopup.tsx';
import {failureDescription, shownKeys} from './shortcuts.ts';
import {KeysField} from './KeysField.tsx';
import {AGENT_ROWS, COMMUNICATIONS_ROW, FAILURE, LEAD, ROWS, SLIPSTREAM} from './experiments.ts';
import {WebKitRow} from './WebKit.tsx';
import {settingsDictationEngineLabel, type DictationStatus} from './voice.ts';

function SlipstreamLauncher({env}: {env: Env}) {
  const [mini, setMini] = useMiniPopupEnabled(env);
  const keys = useLoaded(async () => miniPopupKeys(env.prefs, env.popup, env.toaster)?.read());
  if (!mini.isLoaded) return <Row title={t('Mini popup')}><Spinner /></Row>;
  if (!mini.value) return (
    <Row title={t('Enable Mini popup')} description={t('Open Mini popup from anywhere with your shortcut')}>
      <Switch label={t('Enable Mini popup')} isOn={false} isDisabled={mini.isSaving || !has(env.popup, 'setEnabled')} onChange={setMini} />
    </Row>
  );
  return (
    <>
      <PressableRow title={t('Mini popup')} onPress={() => env.navigate('mini-popup')} trailing={<>
        {keys.value && <Keycaps keys={shownKeys(keys.value.written, env.isMac)} placeholder={t('Not set')} />}
        <ChevronRight size={16} strokeWidth={1.75} aria-hidden />
      </>} />
      <Row title={t('Start Slipstream by Aux')} description={t('Type Slipstream in Mini and press Return. Click Stop to finish.')}>
        <Keycaps keys={shownKeys('Command+Shift+L', env.isMac)} />
      </Row>
    </>
  );
}

function SlipstreamShortcut({env, api}: {env: Env; api: SlipstreamPreferences}) {
  const listen = useCallback((refresh: () => void) => listenForSlipstreamChanges(api, refresh), [api]);
  const [shortcut, setShortcut] = useSetting({
    read: () => api.getSlipstreamShortcut(),
    write: async chord => {
      try {
        await api.setSlipstreamShortcut(chord);
      } catch (error) {
        throw new Error(failureDescription(messageOf(error)));
      }
    },
    after: 'read-again',
    toaster: env.toaster,
    failure: t('Couldn’t update shortcut'),
  }, listen);
  const disabled = !shortcut.isLoaded || shortcut.isSaving;
  const chord = shortcut.value ?? '';
  return (
    <Row title={t('Keyboard shortcut')} description={t('Start Slipstream from any app, even when Mini is off.')}>
      <span className="settings-shortcut">
        <KeysField env={env} label={t('{1} shortcut', 'Slipstream')}
          keys={shownKeys(chord, env.isMac)} defaultKeys={shownKeys(DEFAULT_SLIPSTREAM_SHORTCUT, env.isMac)}
          isDisabled={disabled || !has(env.prefs, 'setShortcutHandlingSuspended')} onChord={setShortcut} />
        {chord && <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs" title={t('Clear')}
          aria-label={t('Clear')} disabled={disabled} onClick={() => setShortcut('')}>
          <X size={14} aria-hidden />
        </button>}
        {chord !== DEFAULT_SLIPSTREAM_SHORTCUT && <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs"
          aria-label={t('Reset {1} shortcut', 'Slipstream')} title={t('Reset to default')} disabled={disabled} onClick={() => setShortcut(DEFAULT_SLIPSTREAM_SHORTCUT)}>
          <RotateCcw size={14} aria-hidden />
        </button>}
      </span>
    </Row>
  );
}

function Slipstream({env}: {env: Env}) {
  const api = has(env.popup, 'getSlipstreamEnabled', 'setSlipstreamEnabled', 'getSlipstreamShortcut', 'setSlipstreamShortcut')
    ? env.popup as unknown as SlipstreamPreferences : undefined;
  const [conflict, setConflict] = useState(false);
  const listen = useCallback((refresh: () => void) => {
    if (api) return listenForSlipstreamChanges(api, refresh);
    window.addEventListener('storage', refresh);
    return () => window.removeEventListener('storage', refresh);
  }, [api]);
  const [setting, save] = useSetting<boolean>({
    read: async () => api ? api.getSlipstreamEnabled() : env.localStorage.getItem(LEGACY_SLIPSTREAM_KEY) === '1',
    write: async enabled => {
      if (!api) return env.localStorage.setItem(LEGACY_SLIPSTREAM_KEY, enabled ? '1' : '0');
      try {
        await api.setSlipstreamEnabled(enabled);
        setConflict(false);
      } catch (error) {
        // If the default is taken, let the user choose or clear a chord before trying again.
        setConflict(enabled);
        throw new Error(failureDescription(messageOf(error)));
      }
    },
    after: 'read-again',
    toaster: env.toaster,
    failure: FAILURE,
  }, listen);
  const enabled = setting.value === true;
  const loaded = useSlice(env.settings.settings);
  const saving = useSlice(env.settings.pending).has('experimental');
  const appsOn = (loaded?.experimental as {computerUseApps?: boolean} | undefined)?.computerUseApps !== false;
  const [speechStatus, setSpeechStatus] = useState<DictationStatus>();
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const read = async () => {
      try {
        const binding = await env.daemon.binding().catch(() => undefined);
        const account = binding ? {accountId: binding.accountId} : {};
        let raw: unknown;
        try {
          raw = await env.daemon.query('speech.status', {...account, dictationOnly: true});
        } catch (error) {
          if (!(error instanceof DaemonError) || error.code !== 'BAD_REQUEST') throw error;
          raw = await env.daemon.query('speech.status', account);
        }
        if (active && raw && typeof raw === 'object') setSpeechStatus(raw as DictationStatus);
      } catch {
        // Keep the navigation row usable even when the daemon is offline.
      }
    };
    const refresh = () => { if (!document.hidden) void read(); };
    void read();
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      active = false;
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [enabled, env.daemon]);
  const dictationEngine = speechStatus ? settingsDictationEngineLabel(speechStatus) : undefined;
  return (
    <Section id="slipstream" title={SLIPSTREAM.title} hidesHeading>
      <Group>
        <div className="settings-row settings-row--iconed">
          <span className="settings-tile-mark"><SlipstreamMark size={22} /></span>
          <div className="settings-row__label">
            <span className="settings-row__title" data-settings-field={SLIPSTREAM.title}>{SLIPSTREAM.title}</span>
            <span className="settings-row__description">{SLIPSTREAM.description}</span>
          </div>
          <Switch label={SLIPSTREAM.title} isOn={enabled} isDisabled={!setting.isLoaded || setting.isSaving} onChange={save} />
        </div>
        {api && (enabled || conflict) && <SlipstreamShortcut env={env} api={api} />}
        {enabled && <>
          {env.isMac && <Row title={t('Work in Mac apps')}
            description={t('Let agents open and use other Mac apps in the background. They ask before using each app unless the chat has Full access and acts without asking.')}>
            <Switch label={t('Work in Mac apps')} isOn={appsOn} isDisabled={!loaded || saving}
              onChange={computerUseApps => void env.settings.patch('experimental', {computerUseApps})} />
          </Row>}
          {env.isMac && appsOn && <PressableRow title={t('Computer Use')}
            onPress={() => env.navigate('computer-use', {focusField: t('Work in Mac apps')})}
            trailing={<ChevronRight size={16} strokeWidth={1.75} aria-hidden />} />}
          <PressableRow title={t('Voice & Dictation')}
            description={t('Click the mic once to keep listening while Aux acts, and again to mute. If you choose a custom API, it receives your audio.')}
            onPress={() => env.navigate('voice', {focusField: t('Dictation')})}
            trailing={<>
              {dictationEngine ? <span className="settings-row__state">{dictationEngine}</span> : null}
              <ChevronRight size={16} strokeWidth={1.75} aria-hidden />
            </>} />
          <SlipstreamLauncher env={env} />
        </>}
      </Group>
    </Section>
  );
}

function ExperimentRow({env, row}: {env: Env; row: (typeof ROWS)[number]}) {
  const {get, set} = EXPERIMENT_CALLS[row.experiment];
  const prefs = hasSwitch(env.prefs, row.experiment) ? env.prefs : undefined;
  // A saved change is told to the rest of Aux, which takes the feature away or brings it back at once.
  const [state, change] = useSetting<boolean>(prefs && {read: () => call(prefs, get), write: next => call(prefs, set, next).then(() => env.experimentChanged()), toaster: env.toaster, failure: FAILURE});
  if (!prefs) return null;
  const isOn = state.value !== false;
  return (
    <Row title={row.title} description={row.description}>
      {row.experiment === 'liveFolders' && isOn ? (
        <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => env.navigate('live-folders', {from: 'experiments'})}>
          {t('Manage')}
        </button>
      ) : null}
      <Switch label={row.title} isOn={isOn} isDisabled={!state.isLoaded || state.isSaving} onChange={change} />
    </Row>
  );
}

function InternalSection({env}: {env: Env}) {
  const flags = useSlice(env.settings.settings)?.experimental as Record<string, unknown> | undefined;
  const isSaving = useSlice(env.settings.pending).has('experimental');
  const [isStarting, setStarting] = useState(false);
  const flagRow = (row: {flag: string; title: string; description?: string | undefined}) => (
    <Row key={row.flag} title={row.title} description={row.description}>
      <Switch label={row.title} isOn={flags?.[row.flag] === true} isDisabled={isSaving} onChange={isOn => void env.settings.patch('experimental', {[row.flag]: isOn})} />
    </Row>
  );
  /** A new chat that runs the onboarding skill, on the account's default model, and then that chat. */
  const start = async () => {
    setStarting(true);
    try {
      const context = await settingsChatContext(env);
      const {accountId} = context;
      const skills = (await env.daemon.query('projects.listSkills', {accountId, projectId: null})) as {name: string}[];
      if (!skills.some(skill => skill.name === ONBOARDING_SKILL)) throw new Error(t('The onboarding skill is not installed.'));
      env.open(await context.create(t('Welcome to Aux'), ONBOARDING_MESSAGE));
    } catch (error) {
      env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not start onboarding.')});
    }
    setStarting(false);
  };
  const hasLiveTab = Boolean(env.browser.tabs && env.browser.webview);
  const chevron = <ChevronRight size={16} strokeWidth={1.75} aria-hidden />;
  return (
    <Section title={t('Internal')}>
      <Group>
        {FLAGS.map(flagRow)}
        {flagRow(ONBOARDING)}
        <Row {...START}>
          <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={flags?.onboarding !== true || isStarting} onClick={() => void start()}>
            <Play size={14} strokeWidth={1.75} aria-hidden />
            {t('Start')}
          </button>
        </Row>
        <PressableRow {...COMMUNICATIONS_ROW} onPress={() => env.navigate('communication')} trailing={chevron} />
        <PressableRow {...DETECT} onPress={() => env.navigate('experiments/detect-tools')} trailing={chevron} />
        {hasLiveTab ? <PressableRow {...LIVE_TAB_ROW} onPress={() => env.navigate('experiments/live-tab')} trailing={chevron} /> : null}
      </Group>
    </Section>
  );
}

export function Experiments({env, capabilities}: {env: Env; capabilities?: Capabilities}) {
  // Load daemon settings quietly so Browser switches still render even when the daemon is unavailable.
  useEffect(() => {
    if (!env.settings.settings.get()) void env.settings.load().catch(() => {});
  }, [env.settings]);
  const settings = useSlice(env.settings.settings);
  const contextSaved = settings?.contextAwareness as Partial<ContextAwarenessSettings> | undefined;
  const contextState = settings === undefined
    ? undefined
    : (() => {
        const current = withContextDefaults(contextSaved);
        if (!current.enabled) return t('Off');
        if (current.pausedUntil !== null && current.pausedUntil > Date.now()) return t('Paused');
        return t('On');
      })();
  const hasWebKit = has(env.prefs, 'commitCommand');
  const browserRows = ROWS.filter(row => hasSwitch(env.prefs, row.experiment));
  const chevron = <ChevronRight size={16} strokeWidth={1.75} aria-hidden />;
  return (
    <Page title={t('Experiments')} lead={LEAD}>
      {env.popup && <Slipstream env={env} />}
      {browserRows.length || hasWebKit ? (
        <Section title={t('Browser')}>
          <Group>
            {browserRows.map(row => (
              <ExperimentRow key={row.experiment} env={env} row={row} />
            ))}
            {hasWebKit ? <WebKitRow env={env} /> : null}
          </Group>
        </Section>
      ) : null}
      <Section title={t('Agent')}>
        <Group>
          <PressableRow
            title={AGENT_ROWS.contextAwareness.title}
            description={AGENT_ROWS.contextAwareness.description}
            onPress={() => env.navigate('experiments/context-awareness', {from: 'experiments'})}
            trailing={
              <>
                {contextState ? <span className="settings-row__state">{contextState}</span> : null}
                {chevron}
              </>
            }
          />
          <PressableRow
            title={AGENT_ROWS.playbooks.title}
            description={AGENT_ROWS.playbooks.description}
            onPress={() => env.navigate('experiments/playbooks', {from: 'experiments'})}
            trailing={chevron}
          />
          <PressableRow
            title={AGENT_ROWS.widgets.title}
            description={AGENT_ROWS.widgets.description}
            onPress={() => env.navigate('experiments/widgets', {from: 'experiments'})}
            trailing={chevron}
          />
        </Group>
      </Section>
      {capabilities?.isEligible ? <InternalSection env={env} /> : null}
    </Page>
  );
}
