// Progressive-disclosure Simulator Tools popover: Device controls, Mock GPS, Push notifications, and Live logs.
import {
  ArrowLeft,
  Bell,
  Camera,
  Circle,
  ExternalLink,
  MapPin,
  Moon,
  Paperclip,
  Pause,
  Play,
  RotateCw,
  ScrollText,
  SlidersHorizontal,
  Smartphone,
  Square,
  Sun,
  Trash2,
  Vibrate,
} from 'lucide-react';
import {useEffect, useId, useRef, useState} from 'react';
import {moveBetweenTabs} from '../../kit/tabs.ts';
import {t} from '../../strings/t.ts';
import type {CodeApi} from './data.ts';
import {codeError} from './code.ts';
import {
  DYNAMIC_TYPE_SIZES,
  GPS_PRESETS,
  PUSH_PRESETS,
  formatRecordingDuration,
  validatePushPayload,
  type DynamicTypeSize,
  type SimulatorPlatform,
} from './simulator-display.ts';

export type SimulatorApp = {bundleId: string; name: string};
export type SimulatorState = {
  platform: SimulatorPlatform;
  appearance: 'light' | 'dark' | null;
  textSize: DynamicTypeSize;
  voiceOver: boolean | null;
  apps: SimulatorApp[];
  recording: {active: boolean; startedAt: number} | null;
};

type ToolsTab = 'device' | 'location' | 'push' | 'logs';

export type SimulatorToolsProps = {
  api: CodeApi;
  deviceId: string;
  deviceName: string;
  platform: SimulatorPlatform;
  inputAvailable: boolean;
  busy: boolean;
  recordingStartedAt: number | null;
  recordingElapsedMs: number;
  state: SimulatorState | undefined;
  defaultOpen?: boolean;
  onStateChange(patch: Partial<SimulatorState>): void;
  onAction(action: string, args?: Record<string, unknown>): Promise<void>;
  onScreenshot(): Promise<void>;
  onToggleRecord(): Promise<void>;
  onAttachLogs(text: string): Promise<void>;
  onError(message: string): void;
  onStatus(message: string): void;
};

export function SimulatorTools({
  api,
  deviceId,
  deviceName,
  platform,
  inputAvailable,
  busy,
  recordingStartedAt,
  recordingElapsedMs,
  state,
  defaultOpen = false,
  onStateChange,
  onAction,
  onScreenshot,
  onToggleRecord,
  onAttachLogs,
  onError,
  onStatus,
}: SimulatorToolsProps) {
  const id = useId();
  const anchor = `--sim-tools-${id.replaceAll(':', '')}`;
  const popoverRef = useRef<HTMLDivElement>(null);
  const [isOpen, setOpen] = useState(defaultOpen);
  const [tab, setTab] = useState<ToolsTab>('device');
  const [working, setWorking] = useState<string | null>(null);

  // Device form state
  const [deepLink, setDeepLink] = useState('');
  const [bundleId, setBundleId] = useState('');

  // Location form state
  const [latitude, setLatitude] = useState('37.7749');
  const [longitude, setLongitude] = useState('-122.4194');
  const [activePreset, setActivePreset] = useState<string | null>(null);

  // Push notification form state
  const [pushBundle, setPushBundle] = useState('');
  const [pushPayload, setPushPayload] = useState(() => PUSH_PRESETS[0]!.payload);

  // Live logs state
  const [logLines, setLogLines] = useState<string[]>([]);
  const [logFilter, setLogFilter] = useState('');
  const [logsPaused, setLogsPaused] = useState(false);
  const [logsLoading, setLogsLoading] = useState(false);
  const logWellRef = useRef<HTMLPreElement>(null);
  const followLogsRef = useRef(true);

  const isAndroid = platform === 'android';
  const tabs: {id: ToolsTab; label: string; icon: typeof Smartphone}[] = [
    {id: 'device', label: t('Device'), icon: Smartphone},
    {id: 'location', label: t('Location'), icon: MapPin},
    ...(!isAndroid ? [{id: 'push' as const, label: t('Push'), icon: Bell}] : []),
    {id: 'logs', label: t('Logs'), icon: ScrollText},
  ];
  const activeTab: ToolsTab = isAndroid && tab === 'push' ? 'device' : tab;

  // Reset per-device transient state when switching devices.
  useEffect(() => {
    setLogLines([]);
    setActivePreset(null);
    setBundleId('');
    setPushBundle('');
  }, [deviceId]);

  // Pre-fill first installed user app when available and user hasn't typed one yet.
  useEffect(() => {
    const first = state?.apps[0]?.bundleId;
    if (!first) return;
    setBundleId(current => current || first);
    setPushBundle(current => current || first);
  }, [state?.apps]);

  // Open native popover when defaultOpen is requested (e.g., deterministic screenshot checks).
  useEffect(() => {
    if (!defaultOpen) return;
    const node = popoverRef.current;
    if (node && typeof node.showPopover === 'function' && !node.matches(':popover-open')) {
      try { node.showPopover(); } catch {}
    }
  }, [defaultOpen]);

  // Fetch device state (appearance, textSize, voiceOver, installed apps) when drawer opens.
  useEffect(() => {
    if (!isOpen) return;
    let alive = true;
    void api.mutate<SimulatorState>('simulatorAct', {action: 'getState', deviceId}).then(
      next => { if (alive && next) onStateChange(next); },
      () => {},
    );
    return () => { alive = false; };
  }, [api, deviceId, isOpen]);

  // Poll live simulator logs while the Logs tab is open and unpaused.
  useEffect(() => {
    if (!isOpen || activeTab !== 'logs' || logsPaused) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function poll(first: boolean) {
      if (first) setLogsLoading(true);
      try {
        const reply = await api.mutate<{lines: string[]}>('simulatorAct', {
          action: 'logs',
          deviceId,
          ...(logFilter.trim() ? {query: logFilter.trim()} : {}),
          limit: 200,
        });
        if (!alive) return;
        setLogLines(Array.isArray(reply?.lines) ? reply.lines : []);
      } catch (failure) {
        if (alive && first) onError(codeError(failure));
      } finally {
        if (alive && first) setLogsLoading(false);
        if (alive) timer = setTimeout(() => void poll(false), 1500);
      }
    }
    void poll(true);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [api, deviceId, isOpen, activeTab, logsPaused, logFilter]);

  useEffect(() => {
    const well = logWellRef.current;
    if (well && followLogsRef.current) well.scrollTop = well.scrollHeight;
  }, [logLines]);

  const appsListId = `${id}-apps`;
  const disabled = busy || working !== null;
  const currentSizeIndex = Math.max(0, DYNAMIC_TYPE_SIZES.findIndex(item => item.id === (state?.textSize ?? 'large')));
  const currentSizeMeta = DYNAMIC_TYPE_SIZES[currentSizeIndex] ?? DYNAMIC_TYPE_SIZES[3]!;
  const pushValidation = validatePushPayload(pushPayload);
  const resolvedPushBundle = pushBundle.trim() || (pushValidation.ok ? pushValidation.targetBundle ?? '' : '');

  async function runTool(name: string, work: () => Promise<void>) {
    setWorking(name);
    try {
      await work();
    } catch (failure) {
      onError(codeError(failure));
    } finally {
      setWorking(null);
    }
  }

  async function applyLocation(lat: number, lng: number, presetId: string | null) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      onError(t('Enter a valid latitude (−90 to 90) and longitude (−180 to 180).'));
      return;
    }
    await runTool('location', async () => {
      await api.mutate('simulatorAct', {action: 'setLocation', deviceId, latitude: lat, longitude: lng});
      setLatitude(String(lat));
      setLongitude(String(lng));
      setActivePreset(presetId);
      onStatus(t('Simulated location updated'));
    });
  }

  async function clearLocation() {
    await runTool('location-clear', async () => {
      await api.mutate('simulatorAct', {action: 'setLocation', deviceId, clear: true});
      setActivePreset(null);
      onStatus(t('Simulated location cleared'));
    });
  }

  async function sendPush() {
    if (!pushValidation.ok) return onError(pushValidation.error);
    if (!resolvedPushBundle) return onError(t('Enter the target app bundle identifier.'));
    await runTool('push', async () => {
      await api.mutate('simulatorAct', {action: 'push', deviceId, bundleId: resolvedPushBundle, payload: pushPayload});
      onStatus(t('Push notification sent to {1}', resolvedPushBundle));
    });
  }

  async function openDeepLink() {
    const trimmed = deepLink.trim();
    if (!trimmed) return;
    await runTool('openUrl', async () => {
      await api.mutate('simulatorAct', {action: 'openUrl', deviceId, url: trimmed, capture: false});
      onStatus(t('Opened link on {1}', deviceName));
    });
  }

  async function relaunchApp() {
    const target = bundleId.trim();
    if (!target) return;
    await runTool('relaunch', async () => {
      await onAction('relaunch', {bundleId: target});
      onStatus(t('Relaunched {1}', target));
    });
  }

  async function setAppearance(mode: 'light' | 'dark') {
    await runTool('appearance', async () => {
      await api.mutate('simulatorAct', {action: 'setAppearance', deviceId, appearance: mode});
      onStateChange({appearance: mode});
    });
  }

  async function setTextSize(next: DynamicTypeSize) {
    onStateChange({textSize: next});
    await runTool('textSize', async () => {
      await api.mutate('simulatorAct', {action: 'setTextSize', deviceId, textSize: next});
    });
  }

  async function setVoiceOver(next: boolean) {
    await runTool('voiceOver', async () => {
      await api.mutate('simulatorAct', {action: 'setVoiceOver', deviceId, enabled: next});
      onStateChange({voiceOver: next});
    });
  }

  return (
    <>
      <button
        type="button"
        className="kit-button kit-button--ghost kit-button--sm code-simulator__tools-trigger"
        aria-label={t('Simulator tools')}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-controls={id}
        data-active={isOpen || undefined}
        popoverTarget={id}
        style={{anchorName: anchor}}
      >
        <SlidersHorizontal size={14} strokeWidth={1.75} aria-hidden />
        <span>{t('Tools')}</span>
      </button>

      <div
        ref={popoverRef}
        id={id}
        popover="auto"
        role="dialog"
        aria-label={t('Simulator tools')}
        className="kit-menu sim-tools"
        data-open={isOpen || undefined}
        style={{positionAnchor: anchor}}
        onBeforeToggle={event => {
          if (event.target === event.currentTarget) setOpen(event.newState === 'open');
        }}
      >
        {isOpen ? (
          <>
            <div
              className="sim-tools__tabs"
              role="tablist"
              aria-label={t('Simulator tool sections')}
              onKeyDown={event => moveBetweenTabs(event, tabs.map(item => item.id), activeTab, next => setTab(next as ToolsTab))}
            >
              {tabs.map(item => {
                const Icon = item.icon;
                const selected = item.id === activeTab;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    id={`${id}-tab-${item.id}`}
                    aria-selected={selected}
                    aria-controls={`${id}-panel-${item.id}`}
                    tabIndex={selected ? 0 : -1}
                    className="sim-tools__tab"
                    onClick={() => setTab(item.id)}
                  >
                    <Icon size={13} strokeWidth={1.75} aria-hidden />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>

            {state?.apps.length ? (
              <datalist id={appsListId}>
                {state.apps.map(app => (
                  <option key={app.bundleId} value={app.bundleId}>{app.name}</option>
                ))}
              </datalist>
            ) : null}

            <div className="sim-tools__body" role="tabpanel" id={`${id}-panel-${activeTab}`} aria-labelledby={`${id}-tab-${activeTab}`}>
              {activeTab === 'device' ? (
                <div className="sim-tools__section">
                  <div className="sim-tools__row">
                    <span className="sim-tools__label">{t('Appearance')}</span>
                    <div className="sim-tools__segment" role="group" aria-label={t('Device appearance')}>
                      <button
                        type="button"
                        className="sim-tools__segment-btn"
                        aria-pressed={state?.appearance === 'light'}
                        disabled={disabled}
                        onClick={() => void setAppearance('light')}
                      >
                        <Sun size={13} strokeWidth={1.75} aria-hidden />
                        <span>{t('Light')}</span>
                      </button>
                      <button
                        type="button"
                        className="sim-tools__segment-btn"
                        aria-pressed={state?.appearance === 'dark'}
                        disabled={disabled}
                        onClick={() => void setAppearance('dark')}
                      >
                        <Moon size={13} strokeWidth={1.75} aria-hidden />
                        <span>{t('Dark')}</span>
                      </button>
                    </div>
                  </div>

                  <div className="sim-tools__field">
                    <div className="sim-tools__row">
                      <label htmlFor={`${id}-text-size`} className="sim-tools__label">{t('Dynamic Type')}</label>
                      <span className="sim-tools__value">{currentSizeMeta.label()}</span>
                    </div>
                    <input
                      id={`${id}-text-size`}
                      type="range"
                      className="sim-tools__slider"
                      min={0}
                      max={DYNAMIC_TYPE_SIZES.length - 1}
                      step={1}
                      value={currentSizeIndex}
                      disabled={disabled}
                      aria-valuetext={currentSizeMeta.label()}
                      onChange={event => {
                        const target = DYNAMIC_TYPE_SIZES[Number(event.target.value)];
                        if (target) void setTextSize(target.id);
                      }}
                    />
                  </div>

                  {!isAndroid ? (
                    <label className="sim-tools__row sim-tools__switch-row" title={!inputAvailable ? t('Install AXe to toggle VoiceOver on this simulator.') : undefined}>
                      <span className="sim-tools__label">{t('VoiceOver')}</span>
                      <input
                        type="checkbox"
                        role="switch"
                        className="kit-switch"
                        checked={state?.voiceOver === true}
                        disabled={disabled || !inputAvailable}
                        onChange={event => void setVoiceOver(event.target.checked)}
                      />
                    </label>
                  ) : null}

                  <div className="sim-tools__actions-grid" role="group" aria-label={t('Device controls')}>
                    {!isAndroid ? (
                      <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={disabled} onClick={() => void runTool('shake', () => onAction('shake', {capture: false}))}>
                        <Vibrate size={13} strokeWidth={1.75} aria-hidden />
                        <span>{t('Shake')}</span>
                      </button>
                    ) : (
                      <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={disabled} onClick={() => void runTool('back', () => onAction('back', {capture: false}))}>
                        <ArrowLeft size={13} strokeWidth={1.75} aria-hidden />
                        <span>{t('Back')}</span>
                      </button>
                    )}
                    <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={disabled} onClick={() => void runTool('reboot', () => onAction('reboot'))}>
                      <RotateCw size={13} strokeWidth={1.75} aria-hidden />
                      <span>{t('Reboot')}</span>
                    </button>
                    <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={disabled} onClick={() => void runTool('shot', onScreenshot)}>
                      <Camera size={13} strokeWidth={1.75} aria-hidden />
                      <span>{t('Screenshot')}</span>
                    </button>
                    <button
                      type="button"
                      className={`kit-button kit-button--sm ${recordingStartedAt ? 'kit-button--destructive' : 'kit-button--outline'}`}
                      disabled={busy || (working !== null && working !== 'record')}
                      onClick={() => void runTool('record', onToggleRecord)}
                    >
                      {recordingStartedAt ? <Square size={12} fill="currentColor" aria-hidden /> : <Circle size={12} strokeWidth={2} aria-hidden />}
                      <span className="code-tabular">
                        {recordingStartedAt ? t('Stop {1}', formatRecordingDuration(recordingElapsedMs)) : t('Record video')}
                      </span>
                    </button>
                  </div>

                  <form className="sim-tools__inline-form" onSubmit={event => { event.preventDefault(); void openDeepLink(); }}>
                    <input
                      type="text"
                      dir="ltr"
                      className="kit-input sim-tools__input"
                      aria-label={t('Open URL or deep link')}
                      placeholder={t('https://… or myapp://…')}
                      value={deepLink}
                      disabled={disabled}
                      onChange={event => setDeepLink(event.target.value)}
                    />
                    <button type="submit" className="kit-button kit-button--secondary kit-button--sm" disabled={disabled || !deepLink.trim()}>
                      <ExternalLink size={13} strokeWidth={1.75} aria-hidden />
                      <span>{t('Open')}</span>
                    </button>
                  </form>

                  <form className="sim-tools__inline-form" onSubmit={event => { event.preventDefault(); void relaunchApp(); }}>
                    <input
                      type="text"
                      dir="ltr"
                      list={state?.apps.length ? appsListId : undefined}
                      className="kit-input sim-tools__input"
                      aria-label={t('App bundle identifier')}
                      placeholder={isAndroid ? t('com.example.app') : t('App bundle ID to relaunch')}
                      value={bundleId}
                      disabled={disabled}
                      onChange={event => setBundleId(event.target.value)}
                    />
                    <button type="submit" className="kit-button kit-button--secondary kit-button--sm" disabled={disabled || !bundleId.trim()}>
                      <Play size={13} strokeWidth={1.75} aria-hidden />
                      <span>{t('Relaunch')}</span>
                    </button>
                  </form>
                </div>
              ) : null}

              {activeTab === 'location' ? (
                <div className="sim-tools__section">
                  <div className="sim-tools__chips" role="group" aria-label={t('Location presets')}>
                    {GPS_PRESETS.map(preset => (
                      <button
                        key={preset.id}
                        type="button"
                        className={`kit-button kit-button--sm ${activePreset === preset.id ? 'kit-button--default' : 'kit-button--outline'}`}
                        disabled={disabled}
                        onClick={() => void applyLocation(preset.latitude, preset.longitude, preset.id)}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>

                  <form
                    className="sim-tools__coords"
                    onSubmit={event => {
                      event.preventDefault();
                      void applyLocation(Number(latitude), Number(longitude), null);
                    }}
                  >
                    <label className="sim-tools__coord-field">
                      <span className="sim-tools__label">{t('Latitude')}</span>
                      <input
                        type="text"
                        dir="ltr"
                        inputMode="decimal"
                        className="kit-input sim-tools__input code-tabular"
                        value={latitude}
                        disabled={disabled}
                        onChange={event => { setLatitude(event.target.value); setActivePreset(null); }}
                      />
                    </label>
                    <label className="sim-tools__coord-field">
                      <span className="sim-tools__label">{t('Longitude')}</span>
                      <input
                        type="text"
                        dir="ltr"
                        inputMode="decimal"
                        className="kit-input sim-tools__input code-tabular"
                        value={longitude}
                        disabled={disabled}
                        onChange={event => { setLongitude(event.target.value); setActivePreset(null); }}
                      />
                    </label>
                    <div className="sim-tools__row-end">
                      <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={disabled} onClick={() => void clearLocation()}>
                        {t('Clear')}
                      </button>
                      <button type="submit" className="kit-button kit-button--default kit-button--sm" disabled={disabled}>
                        {t('Set location')}
                      </button>
                    </div>
                  </form>
                </div>
              ) : null}

              {activeTab === 'push' && !isAndroid ? (
                <div className="sim-tools__section">
                  <input
                    type="text"
                    dir="ltr"
                    list={state?.apps.length ? appsListId : undefined}
                    className="kit-input sim-tools__input"
                    aria-label={t('Target bundle identifier')}
                    placeholder={t('Target bundle ID (e.g. com.company.app)')}
                    value={pushBundle}
                    disabled={disabled}
                    onChange={event => setPushBundle(event.target.value)}
                  />
                  <div className="sim-tools__chips" role="group" aria-label={t('Push presets')}>
                    {PUSH_PRESETS.map(preset => (
                      <button
                        key={preset.id}
                        type="button"
                        className="kit-button kit-button--outline kit-button--sm"
                        disabled={disabled}
                        onClick={() => setPushPayload(preset.payload)}
                      >
                        {preset.label()}
                      </button>
                    ))}
                  </div>
                  <textarea
                    dir="ltr"
                    className="kit-input sim-tools__json"
                    aria-label={t('Push notification JSON payload')}
                    rows={10}
                    spellCheck={false}
                    value={pushPayload}
                    disabled={disabled}
                    onChange={event => setPushPayload(event.target.value)}
                  />
                  {!pushValidation.ok ? <p className="sim-tools__error" role="alert">{pushValidation.error}</p> : null}
                  <div className="sim-tools__row-end">
                    <button
                      type="button"
                      className="kit-button kit-button--default kit-button--sm"
                      disabled={disabled || !pushValidation.ok || !resolvedPushBundle}
                      onClick={() => void sendPush()}
                    >
                      <Bell size={13} strokeWidth={1.75} aria-hidden />
                      <span>{t('Send push')}</span>
                    </button>
                  </div>
                </div>
              ) : null}

              {activeTab === 'logs' ? (
                <div className="sim-tools__section">
                  <div className="sim-tools__logs-bar">
                    <input
                      type="text"
                      className="kit-input sim-tools__input"
                      aria-label={t('Filter device logs')}
                      placeholder={t('Filter logs…')}
                      value={logFilter}
                      onChange={event => setLogFilter(event.target.value)}
                    />
                    <button
                      type="button"
                      className="kit-button kit-button--ghost kit-button--icon-sm"
                      aria-label={logsPaused ? t('Resume logs') : t('Pause logs')}
                      title={logsPaused ? t('Resume logs') : t('Pause logs')}
                      onClick={() => setLogsPaused(prev => !prev)}
                    >
                      {logsPaused ? <Play size={14} strokeWidth={1.75} aria-hidden /> : <Pause size={14} strokeWidth={1.75} aria-hidden />}
                    </button>
                    <button
                      type="button"
                      className="kit-button kit-button--ghost kit-button--icon-sm"
                      aria-label={t('Clear logs')}
                      title={t('Clear logs')}
                      disabled={!logLines.length}
                      onClick={() => setLogLines([])}
                    >
                      <Trash2 size={14} strokeWidth={1.75} aria-hidden />
                    </button>
                    <button
                      type="button"
                      className="kit-button kit-button--ghost kit-button--icon-sm"
                      aria-label={t('Attach logs to message')}
                      title={t('Attach logs to message')}
                      disabled={!logLines.length}
                      onClick={() => void onAttachLogs(logLines.join('\n') + '\n')}
                    >
                      <Paperclip size={14} strokeWidth={1.75} aria-hidden />
                    </button>
                  </div>
                  <pre
                    ref={logWellRef}
                    className="code-well sim-tools__logs-well"
                    onScroll={event => {
                      const el = event.currentTarget;
                      followLogsRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
                    }}
                  >
                    {logsLoading && !logLines.length
                      ? t('Streaming logs…')
                      : logLines.length
                        ? logLines.join('\n')
                        : t('No matching log lines yet.')}
                  </pre>
                </div>
              ) : null}
            </div>
          </>
        ) : null}
      </div>
    </>
  );
}
