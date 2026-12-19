import {ArrowLeft, Circle, House, Paperclip, Play, RefreshCw, RotateCcw, RotateCw, Square} from 'lucide-react';
import {useEffect, useId, useRef, useState, type CSSProperties, type PointerEvent} from 'react';
import {Keycaps} from '../../kit/Keycaps.tsx';
import {chordKeys} from '../../kit/shortcut.ts';
import {base64ToBytes} from '../../platform/base64.ts';
import {t} from '../../strings/t.ts';
import {codeError} from './code.ts';
import {invalidateCode, useCode} from './data.ts';
import {attachToChat, CodeEmpty, useCodeHost} from './parts.tsx';
import {
  classifyPointerGesture,
  displayPoint,
  formatRecordingDuration,
  simulatorInputs,
  simulatorKey,
  simulatorLayout,
  simulatorVideoRotation,
  type SimulatorBezel,
  type SimulatorPlatform,
  type SimulatorRotation,
} from './simulator-display.ts';
import {listenForSimulatorWheel, pointerDuration} from './simulator-gestures.ts';
import {SimulatorTools, type SimulatorState} from './SimulatorTools.tsx';
import {useSimulatorStream} from './use-simulator-stream.ts';

type SimulatorDevice = {
  id: string;
  name: string;
  runtime: string;
  build: string;
  model: string;
  family?: string | null;
  platform?: SimulatorPlatform;
  booted: boolean;
};

type SimulatorFrame = {
  image: string;
  device: SimulatorDevice;
  width: number;
  height: number;
  orientation: 'portrait' | 'landscape' | 'square';
  rotation?: SimulatorRotation | null;
  appearance: 'light' | 'dark' | null;
  capturedAt: string;
};

type SimulatorList = {
  available: boolean;
  devices: SimulatorDevice[];
  selectedId?: string;
  capturedAt?: string;
  inputAvailable: boolean;
  rotationAvailable?: boolean;
  androidAvailable?: boolean;
};

type TouchMark = {id: number; x: number; y: number; active: boolean};

const orientationText = (value: SimulatorFrame['orientation']) =>
  value === 'portrait' ? t('Portrait') : value === 'landscape' ? t('Landscape') : t('Square');
const appearanceText = (value: SimulatorFrame['appearance']) =>
  value === 'light' ? t('Light') : value === 'dark' ? t('Dark') : t('Appearance unknown');

function attachments(frame: SimulatorFrame) {
  const {device, image, width, height, orientation, appearance, capturedAt} = frame;
  const screen = base64ToBytes(image);
  const lines = [
    `${device.platform === 'android' ? 'Android Device' : 'Simulator'}: ${device.name}`,
    ...(device.model ? [`Model: ${device.model}`] : []),
    `Runtime: ${device.runtime}${device.build ? ` (${device.build})` : ''}`,
    `Display: ${width} × ${height} pixels`,
    `Orientation: ${orientation}`,
    `Appearance: ${appearance ?? 'unknown'}`,
    `Captured: ${capturedAt}`,
  ];
  return [
    new File([screen], 'simulator-screen.png', {type: 'image/png'}),
    new File([lines.join('\n') + '\n'], 'simulator-context.txt', {type: 'text/plain'}),
  ];
}

function SimIconButton({label, isDisabled, onClick, children}: {label: string; isDisabled?: boolean; onClick(): void; children: React.ReactNode}) {
  return (
    <button
      type="button"
      className="kit-button kit-button--ghost kit-button--icon-sm code-simulator__icon-btn"
      aria-label={label}
      title={label}
      disabled={isDisabled}
      onClick={event => { event.stopPropagation(); onClick(); }}
    >
      {children}
    </button>
  );
}

export function SimulatorPanel({deviceId, initialToolsOpen = false}: {deviceId?: string | undefined; initialToolsOpen?: boolean} = {}) {
  const maskId = useId();
  const {api, sessionId, chat, toast} = useCodeHost();
  const {data, error} = useCode<SimulatorList>(api, sessionId, 'simulatorDevices', {}, {
    refetchOnFocus: true,
    poll: ({status}) => status === 'error' ? 3000 : false,
  });
  const [selected, setId] = useState(deviceId);
  useEffect(() => {
    if (deviceId) setId(deviceId);
  }, [deviceId]);

  const [zoom, setZoom] = useState(1);
  const [pixels, setPixels] = useState<{id: string; width: number; height: number}>();
  const [frame, setFrame] = useState<SimulatorFrame>();
  const [deviceState, setDeviceState] = useState<SimulatorState>();
  const [actionBusy, setActionBusy] = useState(false);
  const [attaching, setAttaching] = useState(false);
  const [captured, setCaptured] = useState(false);
  const [recordingStartedAt, setRecordingStartedAt] = useState<number | null>(null);
  const [recordingElapsedMs, setRecordingElapsedMs] = useState(0);
  const [statusNote, setStatusNote] = useState('');
  const [touchMark, setTouchMark] = useState<TouchMark>();

  const busy = actionBusy || attaching;
  const display = useRef<HTMLImageElement>(null);
  const screenRef = useRef<HTMLDivElement>(null);
  const pointer = useRef<{id: number; startTime: number; x: number; y: number; clientX: number; clientY: number} | undefined>(undefined);
  const keyboard = useRef<HTMLTextAreaElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const inputs = useRef<ReturnType<typeof simulatorInputs>>(undefined);
  const live = useRef(0);
  const touchSeq = useRef(0);
  const statusTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const devices = data?.devices ?? [];
  const iosDevices = devices.filter(device => device.platform !== 'android');
  const androidDevices = devices.filter(device => device.platform === 'android');
  const hasMultiplePlatforms = iosDevices.length > 0 && androidDevices.length > 0;
  const id = selected ?? data?.selectedId ?? devices[0]?.id;
  const chosen = devices.find(device => device.id === id);
  const platform: SimulatorPlatform = chosen?.platform === 'android' ? 'android' : 'ios';
  const isAndroid = platform === 'android';
  const inputAvailable = isAndroid || !!data?.inputAvailable;
  const rotationAvailable = isAndroid || !!data?.rotationAvailable;
  const shown = frame?.device.id === id ? frame : undefined;

  const {data: hardware} = useCode<SimulatorBezel | null>(
    api,
    sessionId,
    'simulatorBezel',
    {deviceId: id},
    {enabled: !isAndroid && !!chosen && !!(chosen.booted || shown), staleTime: Infinity},
  );
  const stream = useSimulatorStream(api, id, !!(chosen?.booted || shown), zoom > 1);
  const streaming = useRef(false);
  const isLive = !!stream.frame && !stream.error;
  streaming.current = isLive;
  const video = isLive || !shown ? stream.frame : undefined;
  const source = video ?? (shown ? `data:image/png;base64,${shown.image}` : undefined);
  const tablet = chosen?.family === 'iPad' || chosen?.family === 'Tablet' || /^iPad/i.test(chosen?.model ?? chosen?.name ?? '');
  const raster = video && pixels?.id === id ? pixels : undefined;
  const videoRotation = isAndroid ? 0 : simulatorVideoRotation(raster, shown);
  const sideways = videoRotation === 90 || videoRotation === 270;
  const dimensions = shown ?? raster;
  const width = dimensions?.width ?? (tablet ? 3 : 9);
  const height = dimensions?.height ?? (tablet ? 4 : 19);
  // A resizable or folded display can depart from its model's fixed portrait aperture.
  const aspect = Math.min(width, height) / Math.max(width, height);
  const bezel = !isAndroid && hardware && Math.abs(hardware.screen.width / hardware.screen.height - aspect) < 0.01 ? hardware : null;
  const layout = simulatorLayout(width, height, tablet, bezel, shown?.rotation);
  const orientation = width === height ? 'square' : width > height ? 'landscape' : 'portrait';
  const shownAppearance = deviceState?.appearance ?? shown?.appearance ?? null;
  const screen = {
    ...(bezel?.screenMask ? {maskImage: `url(#${maskId})`} : {}),
    left: `${100 * layout.screen.x / layout.width}%`,
    top: `${100 * layout.screen.y / layout.height}%`,
    width: `${100 * layout.screen.width / layout.width}%`,
    height: `${100 * layout.screen.height / layout.height}%`,
  };

  function announce(message: string) {
    setStatusNote(message);
    clearTimeout(statusTimer.current);
    statusTimer.current = setTimeout(() => setStatusNote(''), 3000);
  }
  useEffect(() => () => clearTimeout(statusTimer.current), []);

  // Live timer while recording simulator video.
  useEffect(() => {
    if (recordingStartedAt === null) {
      setRecordingElapsedMs(0);
      return;
    }
    const tick = () => setRecordingElapsedMs(Math.max(0, Date.now() - recordingStartedAt));
    tick();
    const interval = setInterval(tick, 500);
    return () => clearInterval(interval);
  }, [recordingStartedAt]);

  useEffect(() => {
    if (!id) return;
    const generation = ++live.current;
    setActionBusy(false);
    setAttaching(false);
    setCaptured(false);
    setDeviceState(undefined);
    setRecordingStartedAt(null);
    setTouchMark(undefined);
    const queue = simulatorInputs(async ({action, args}) => {
      if (streaming.current && ['tap', 'swipe', 'drag', 'type', 'key', 'home', 'back', 'shake'].includes(action)) {
        await api.mutate('simulatorAct', {action, deviceId: id, ...args, capture: false});
        return;
      }
      const capture = action === 'observe'
        ? await api.mutate<SimulatorFrame>('simulatorCapture', {deviceId: id})
        : await api.mutate<SimulatorFrame>('simulatorAct', {action, deviceId: id, ...args});
      if (action === 'boot' || action === 'reboot') invalidateCode(sessionId, ['simulatorDevices']);
      if (generation === live.current && capture && typeof capture.image === 'string') setFrame(capture);
    }, failure => {
      if (generation !== live.current) return;
      toast('error', codeError(failure));
    }, () => { if (generation === live.current) setActionBusy(false); });
    inputs.current = queue;
    return () => { live.current++; queue.close(); inputs.current = undefined; };
  }, [api, id, sessionId, toast]);

  function show(action = 'observe', args: Record<string, unknown> = {}) {
    if (!inputs.current) return;
    if (!['tap', 'swipe', 'drag', 'type', 'key'].includes(action)) setActionBusy(true);
    inputs.current.push(action, args);
  }

  async function runDirectAction(action: string, args: Record<string, unknown> = {}) {
    if (!id) return;
    const generation = live.current;
    setActionBusy(true);
    try {
      const reply = await api.mutate<SimulatorFrame | {applied?: boolean}>('simulatorAct', {action, deviceId: id, ...args});
      if (action === 'boot' || action === 'reboot') invalidateCode(sessionId, ['simulatorDevices']);
      if (generation === live.current && reply && 'image' in reply && typeof reply.image === 'string') {
        setFrame(reply);
      }
    } finally {
      if (generation === live.current) setActionBusy(false);
    }
  }

  function sendKeyboardText(field: HTMLTextAreaElement) {
    if (!field.value) return;
    setCaptured(true);
    show('type', {text: field.value});
    field.value = '';
  }

  useEffect(() => {
    if (chosen?.booted && (!shown || (data && data.selectedId === id && data.capturedAt && data.capturedAt > shown.capturedAt))) {
      void show();
    }
  }, [id, chosen?.booted, data?.capturedAt]);

  const wheelEnabled = !!source && inputAvailable && zoom === 1;
  useEffect(() => {
    const image = display.current;
    if (!wheelEnabled || !image) return;
    return listenForSimulatorWheel(image, () => !!inputs.current && !inputs.current.busy, gesture => show('swipe', gesture));
  }, [wheelEnabled, id, layout.rotation]);

  function point(event: PointerEvent<HTMLElement>) {
    const rect = (screenRef.current ?? event.currentTarget).getBoundingClientRect();
    const contentAspect = width > 0 && height > 0 ? width / height : undefined;
    return displayPoint(event.clientX, event.clientY, rect, contentAspect);
  }

  async function attach() {
    if (!id) return;
    const request = live.current;
    setAttaching(true);
    try {
      const latest = video || !shown ? await api.mutate<SimulatorFrame>('simulatorCapture', {deviceId: id}) : shown;
      if (request === live.current) {
        await attachToChat(chat, attachments(latest));
        announce(t('Screenshot added to message'));
      }
    } catch (failure) {
      if (request === live.current) toast('error', codeError(failure));
    } finally {
      if (request === live.current) setAttaching(false);
    }
  }

  async function toggleRecord() {
    if (!id) return;
    const request = live.current;
    if (recordingStartedAt === null) {
      const reply = await api.mutate<{recording?: boolean; startedAt?: number}>('simulatorAct', {action: 'recordStart', deviceId: id});
      if (request === live.current) {
        setRecordingStartedAt(reply?.startedAt ?? Date.now());
        announce(t('Recording simulator screen'));
      }
      return;
    }
    setAttaching(true);
    try {
      const reply = await api.mutate<{video: string; mimeType: string; filename: string; durationMs: number}>('simulatorAct', {action: 'recordStop', deviceId: id});
      if (request !== live.current) return;
      setRecordingStartedAt(null);
      if (reply?.video) {
        const bytes = base64ToBytes(reply.video);
        const file = new File([bytes], reply.filename || 'simulator-recording.mp4', {type: reply.mimeType || 'video/mp4'});
        await attachToChat(chat, [file]);
        announce(t('Recording added to message ({1})', formatRecordingDuration(reply.durationMs)));
      }
    } catch (failure) {
      if (request === live.current) {
        setRecordingStartedAt(null);
        toast('error', codeError(failure));
      }
    } finally {
      if (request === live.current) setAttaching(false);
    }
  }

  async function attachLogs(text: string) {
    const safeName = (chosen?.name ?? 'simulator').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'simulator';
    await attachToChat(chat, [new File([text], `${safeName}-logs.txt`, {type: 'text/plain'})]);
    announce(t('Logs added to message'));
  }

  const formatOptionLabel = (device: SimulatorDevice) => {
    const duplicate = devices.some(other => other.id !== device.id && other.name === device.name && other.runtime === device.runtime);
    const suffix = duplicate ? ` · ${device.id.slice(-4)}` : '';
    return `${device.name} · ${device.runtime}${suffix}`;
  };

  return (
    <section className="code-simulator" aria-label={isAndroid ? t('Android Device') : t('iOS Simulator')} aria-busy={busy || (!data && !error)}>
      <div className="code-simulator__bar">
        <select
          className="kit-select kit-select--sm"
          aria-label={isAndroid ? t('Android Device') : t('iOS simulator device')}
          value={chosen ? id : ''}
          disabled={busy || !devices.length}
          onChange={event => {
            pointer.current = undefined;
            setFrame(undefined);
            setPixels(undefined);
            setZoom(1);
            setId(event.target.value);
          }}
        >
          {!chosen ? <option value="">{t('Choose a simulator')}</option> : null}
          {hasMultiplePlatforms ? (
            <>
              <optgroup label={t('iOS Simulators')}>
                {iosDevices.map(device => <option key={device.id} value={device.id}>{formatOptionLabel(device)}</option>)}
              </optgroup>
              <optgroup label={t('Android Devices')}>
                {androidDevices.map(device => <option key={device.id} value={device.id}>{formatOptionLabel(device)}</option>)}
              </optgroup>
            </>
          ) : (
            devices.map(device => <option key={device.id} value={device.id}>{formatOptionLabel(device)}</option>)
          )}
        </select>
        <SimIconButton label={t('Refresh simulator list')} isDisabled={busy} onClick={() => invalidateCode(sessionId, ['simulatorDevices'])}>
          <RefreshCw size={14} strokeWidth={1.75} aria-hidden />
        </SimIconButton>
      </div>

      {!data && error ? <CodeEmpty>{codeError(error)}</CodeEmpty> : null}
      {data?.available === false ? <CodeEmpty>{t('Xcode Simulator is unavailable on this Mac.')}</CodeEmpty> : null}
      {data?.available && !devices.length ? <CodeEmpty>{t('Create an iOS simulator in Xcode to preview it here.')}</CodeEmpty> : null}

      {chosen ? (
        <div className="code-simulator__actions">
          {!chosen.booted && !shown ? (
            <button type="button" className="kit-button kit-button--secondary kit-button--sm" onClick={() => void show('boot')} disabled={busy || isAndroid}>
              <Play size={14} strokeWidth={1.75} aria-hidden />
              {busy ? t('Starting…') : isAndroid ? t('Device offline') : t('Start simulator')}
            </button>
          ) : (
            <>
              <select
                className="kit-select kit-select--sm code-simulator__zoom"
                aria-label={t('Simulator zoom relative to fit')}
                value={zoom}
                onChange={event => setZoom(Number(event.target.value))}
              >
                <option value={1}>{t('Fit')}</option>
                {[1.25, 1.5, 2].map(scale => <option key={scale} value={scale}>{scale * 100}%</option>)}
              </select>
              <div className="code-simulator__controls">
                <SimIconButton label={t('Refresh screenshot')} isDisabled={busy} onClick={() => void show()}>
                  <RefreshCw size={14} strokeWidth={1.75} aria-hidden />
                </SimIconButton>
                {rotationAvailable ? (
                  <>
                    <SimIconButton label={t('Rotate left')} isDisabled={busy} onClick={() => void show('rotate', {direction: 'left'})}>
                      <RotateCcw size={14} strokeWidth={1.75} aria-hidden />
                    </SimIconButton>
                    <SimIconButton label={t('Rotate right')} isDisabled={busy} onClick={() => void show('rotate', {direction: 'right'})}>
                      <RotateCw size={14} strokeWidth={1.75} aria-hidden />
                    </SimIconButton>
                  </>
                ) : null}
                {inputAvailable ? (
                  <>
                    {isAndroid ? (
                      <SimIconButton label={t('Back')} isDisabled={busy} onClick={() => void show('back')}>
                        <ArrowLeft size={14} strokeWidth={1.75} aria-hidden />
                      </SimIconButton>
                    ) : null}
                    <SimIconButton label={t('Home screen')} isDisabled={busy} onClick={() => void show('home')}>
                      <House size={14} strokeWidth={1.75} aria-hidden />
                    </SimIconButton>
                  </>
                ) : null}
                {recordingStartedAt !== null ? (
                  <button
                    type="button"
                    className="kit-button kit-button--destructive kit-button--sm code-simulator__rec-pill"
                    aria-label={t('Stop recording')}
                    disabled={attaching}
                    onClick={() => void toggleRecord()}
                  >
                    <Square size={10} fill="currentColor" aria-hidden />
                    <span className="code-tabular">{formatRecordingDuration(recordingElapsedMs)}</span>
                  </button>
                ) : (
                  <SimIconButton label={t('Record video')} isDisabled={busy || !source} onClick={() => void toggleRecord().catch(failure => toast('error', codeError(failure)))}>
                    <Circle size={13} strokeWidth={1.9} aria-hidden />
                  </SimIconButton>
                )}
                <SimIconButton label={t('Add to message')} isDisabled={busy || !source} onClick={() => void attach()}>
                  <Paperclip size={14} strokeWidth={1.75} aria-hidden />
                </SimIconButton>
                <SimulatorTools
                  api={api}
                  deviceId={chosen.id}
                  deviceName={chosen.name}
                  platform={platform}
                  inputAvailable={inputAvailable}
                  busy={busy}
                  recordingStartedAt={recordingStartedAt}
                  recordingElapsedMs={recordingElapsedMs}
                  state={deviceState}
                  defaultOpen={initialToolsOpen}
                  onStateChange={patch => setDeviceState(prev => ({
                    platform,
                    appearance: prev?.appearance ?? shown?.appearance ?? null,
                    textSize: prev?.textSize ?? 'large',
                    voiceOver: prev?.voiceOver ?? null,
                    apps: prev?.apps ?? [],
                    recording: prev?.recording ?? null,
                    ...patch,
                  }))}
                  onAction={runDirectAction}
                  onScreenshot={attach}
                  onToggleRecord={toggleRecord}
                  onAttachLogs={attachLogs}
                  onError={message => toast('error', message)}
                  onStatus={announce}
                />
              </div>
            </>
          )}
        </div>
      ) : null}

      {source && chosen ? (
        <>
          <figure className="code-simulator__frame">
            <div ref={stage} className="code-simulator__stage" role="region" aria-label={t('Simulator display')} tabIndex={zoom > 1 ? 0 : -1}>
              <div
                className="code-simulator__device"
                data-tablet={tablet || undefined}
                data-landscape={width > height || undefined}
                data-native={!!bezel || undefined}
                data-platform={platform}
                style={{'--aux-simulator-ratio': layout.width / layout.height, '--aux-simulator-zoom': zoom} as CSSProperties}
              >
                {bezel?.screenMask ? (
                  <svg width="0" height="0" aria-hidden focusable="false" className="code-simulator__mask">
                    <defs>
                      <mask id={maskId} maskUnits="objectBoundingBox" maskContentUnits="objectBoundingBox" x="0" y="0" width="1" height="1" style={{maskType: 'alpha'}}>
                        <image href={`data:image/png;base64,${bezel.screenMask}`} width="1" height="1" preserveAspectRatio="none" transform={`rotate(${layout.rotation} 0.5 0.5)`} />
                      </mask>
                    </defs>
                  </svg>
                ) : null}
                <div ref={screenRef} className="code-simulator__screen" style={screen} data-input={inputAvailable || undefined}>
                  <img
                    ref={display}
                    className="code-simulator__pixels"
                    src={source}
                    alt={t('{1} simulator screenshot', chosen.name)}
                    draggable={false}
                    style={{
                      width: sideways ? `${100 * layout.screen.height / layout.screen.width}%` : '100%',
                      height: sideways ? `${100 * layout.screen.width / layout.screen.height}%` : '100%',
                      transform: `translate(-50%, -50%) rotate(${videoRotation}deg)`,
                    }}
                    onLoad={event => {
                      const image = event.currentTarget;
                      if (video && (pixels?.id !== chosen.id || pixels.width !== image.naturalWidth || pixels.height !== image.naturalHeight)) {
                        setPixels({id: chosen.id, width: image.naturalWidth, height: image.naturalHeight});
                      }
                    }}
                    onPointerDown={event => {
                      if (!inputAvailable || !event.isPrimary || event.button !== 0) return;
                      event.preventDefault();
                      if (keyboard.current) {
                        keyboard.current.dataset.pointerFocus = 'true';
                        keyboard.current.focus({preventScroll: true});
                        setCaptured(true);
                      }
                      event.currentTarget.setPointerCapture(event.pointerId);
                      const coords = point(event);
                      const seq = ++touchSeq.current;
                      setTouchMark({id: seq, x: coords.x, y: coords.y, active: true});
                      pointer.current = {id: event.pointerId, startTime: event.timeStamp, ...coords, clientX: event.clientX, clientY: event.clientY};
                    }}
                    onPointerMove={event => {
                      const start = pointer.current;
                      if (!start || start.id !== event.pointerId) return;
                      const coords = point(event);
                      setTouchMark(current => current ? {...current, x: coords.x, y: coords.y} : undefined);
                    }}
                    onPointerUp={event => {
                      const start = pointer.current;
                      if (!start || start.id !== event.pointerId) return;
                      pointer.current = undefined;
                      if (!event.isPrimary) return;
                      const end = point(event);
                      const durationMs = pointerDuration(start.startTime, event.timeStamp);
                      const distance = Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY);
                      const seq = touchSeq.current;
                      setTouchMark({id: seq, x: end.x, y: end.y, active: false});
                      setTimeout(() => setTouchMark(current => current?.id === seq ? undefined : current), 360);
                      const kind = classifyPointerGesture(distance, durationMs);
                      if (kind === 'tap') {
                        void show('tap', durationMs >= 280 ? {...end, durationMs} : end);
                      } else if (kind === 'drag') {
                        void show('drag', {x: start.x, y: start.y, toX: end.x, toY: end.y, durationMs});
                      } else {
                        void show('swipe', {x: start.x, y: start.y, toX: end.x, toY: end.y, durationMs});
                      }
                    }}
                    onLostPointerCapture={event => {
                      if (pointer.current?.id === event.pointerId) {
                        pointer.current = undefined;
                        setTouchMark(undefined);
                      }
                    }}
                  />
                  {touchMark ? (
                    <span
                      key={touchMark.id}
                      className="code-simulator__touch"
                      data-active={touchMark.active || undefined}
                      aria-hidden
                      style={{left: `${touchMark.x * 100}%`, top: `${touchMark.y * 100}%`}}
                    />
                  ) : null}
                </div>
                {inputAvailable ? (
                  <textarea
                    ref={keyboard}
                    className="code-simulator__keyboard"
                    aria-label={t('Simulator keyboard')}
                    aria-description={captured ? t('Press Shift and Escape to leave the simulator keyboard.') : t('Press Enter to send Tab to the simulator keyboard.')}
                    onBlur={event => { delete event.currentTarget.dataset.pointerFocus; setCaptured(false); }}
                    autoCapitalize="off"
                    autoComplete="off"
                    spellCheck={false}
                    onPaste={event => {
                      const pasted = event.clipboardData?.getData('text/plain');
                      if (!pasted) return;
                      event.preventDefault();
                      setCaptured(true);
                      show('type', {text: pasted});
                    }}
                    onInput={event => { if (!(event.nativeEvent as InputEvent).isComposing) sendKeyboardText(event.currentTarget); }}
                    onCompositionEnd={event => { const field = event.currentTarget; queueMicrotask(() => sendKeyboardText(field)); }}
                    onKeyDown={event => {
                      const command = simulatorKey(event.nativeEvent, captured);
                      if (!command) return;
                      event.preventDefault();
                      event.stopPropagation();
                      if (command.kind === 'release') stage.current?.focus({preventScroll: true});
                      else if (command.kind === 'capture') setCaptured(true);
                      else show('key', {key: command.key});
                    }}
                  />
                ) : null}
                {bezel ? (
                  <img
                    className="code-simulator__chrome"
                    alt=""
                    draggable={false}
                    src={`data:image/png;base64,${bezel.image}`}
                    style={{
                      width: `${100 * bezel.width / layout.width}%`,
                      height: `${100 * bezel.height / layout.height}%`,
                      transform: `translate(-50%, -50%) rotate(${layout.rotation}deg)`,
                    }}
                  />
                ) : null}
              </div>
            </div>
            <figcaption>
              <span className="code-simulator__status" data-live={isLive || undefined} title={stream.error}>
                {isLive ? t('Live') : t('Screenshot')}
              </span>
              {captured ? (
                <span className="code-simulator__kbd-hint" title={t('Shift+Esc to leave keyboard')}>
                  <span>{t('Keyboard')}</span>
                  <Keycaps keys={chordKeys('Shift+Escape')} hasTip={false} />
                </span>
              ) : null}
              {statusNote ? <span role="status" className="code-simulator__note">{statusNote}</span> : null}
              {dimensions ? (
                <span className="code-tabular">
                  <bdi dir="ltr">{t('{1} × {2} px', width, height)}</bdi>
                  {' · '}
                  <bdi>{orientationText(orientation)}</bdi>
                  {shownAppearance ? (
                    <>
                      {' · '}
                      <bdi>{appearanceText(shownAppearance)}</bdi>
                    </>
                  ) : null}
                </span>
              ) : null}
            </figcaption>
          </figure>
          {!isAndroid && data && !data.inputAvailable ? <CodeEmpty>{t('Install AXe to tap, swipe and type on this simulator.')}</CodeEmpty> : null}
        </>
      ) : null}
    </section>
  );
}
