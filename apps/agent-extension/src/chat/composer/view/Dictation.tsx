import {ArrowUp, Bluetooth, Check, ChevronRight, Mic, SlidersHorizontal, X} from 'lucide-react';
import {createContext, useContext, useEffect, useId, useRef, useState} from 'react';
import {useTooltip} from '../../../kit/Tooltip.tsx';
import {MenuToggle} from '../../../kit/MenuToggle.tsx';
import {useMenuBounds} from '../../../kit/use-menu-bounds.ts';
import {t} from '../../../strings/t.ts';
import {
  cleanDictatedText,
  enumerateRankedMicrophones,
  readDictationPreferences,
  writeDictationPreferences,
  type DictationApi,
  type DictationMode,
  type DictationPreferences,
  type RankedMicrophone,
} from '../dictation-api.ts';
import {useChatQoL} from '../qol-context.ts';

/** The browser's dictation, where the host has it. */
export const DictationContext = createContext<DictationApi | undefined>(undefined);

const BARS = 20;
const POLL_MS = 50;
const RISE = 0.55;
const FALL = 0.2;
const QUIET = 0.06;
const HOLD_THRESHOLD_MS = 300;

/** One reading eased toward the last: quick to rise, slow to fall. */
export const eased = (last: number, level: number): number => last + (level - last) * (level > last ? RISE : FALL);
export const clock = (ms: number): string => `${Math.floor(ms / 60_000)}:${String(Math.floor((ms % 60_000) / 1000)).padStart(2, '0')}`;
const textOf = (reply: {text?: string} | string | undefined) => (typeof reply === 'string' ? reply : (reply?.text ?? '')).trim();

function modeLabel(mode: DictationMode): string {
  if (mode === 'hold') return t('Hold');
  if (mode === 'toggle') return t('Toggle');
  return t('Auto');
}

export function DictateButton({
  isFilled,
  isDisabled,
  isBusy = false,
  mode = 'auto',
  onStart,
  onHoldRelease,
}: {
  isFilled: boolean;
  isDisabled: boolean;
  isBusy?: boolean;
  mode?: DictationMode;
  onStart(): void;
  onHoldRelease?(): void;
}) {
  const startedOnDown = useRef(false);
  const cleanupRef = useRef<(() => void) | undefined>(undefined);
  const onHoldReleaseRef = useRef(onHoldRelease);
  onHoldReleaseRef.current = onHoldRelease;

  useEffect(() => () => {
    cleanupRef.current?.();
    cleanupRef.current = undefined;
  }, []);

  return (
    <button
      type="button"
      className={`kit-button ${isFilled ? 'kit-button--default' : 'kit-button--ghost'} kit-button--icon-sm kit-button--pill composer-dictate`}
      aria-label={t('Dictate')}
      aria-busy={isBusy || undefined}
      title={mode === 'hold' ? t('Hold to dictate') : mode === 'auto' ? t('Click or hold to dictate') : t('Dictate')}
      disabled={isDisabled}
      onPointerDown={event => {
        event.preventDefault();
        if (isDisabled || isBusy) return;
        startedOnDown.current = false;
        if (mode === 'hold' || mode === 'auto') {
          const pressedAt = Date.now();
          const pointerId = event.pointerId;
          startedOnDown.current = true;
          cleanupRef.current?.();
          const release = (upEvent: PointerEvent) => {
            if (pointerId !== undefined && upEvent.pointerId !== undefined && upEvent.pointerId !== pointerId) return;
            cleanup();
            const heldMs = Date.now() - pressedAt;
            if (mode === 'hold' || (mode === 'auto' && heldMs >= HOLD_THRESHOLD_MS)) {
              onHoldReleaseRef.current?.();
            }
          };
          const cleanup = () => {
            window.removeEventListener('pointerup', release, true);
            window.removeEventListener('pointercancel', release, true);
            cleanupRef.current = undefined;
          };
          cleanupRef.current = cleanup;
          // Track release on window so pointerup is never dropped even if the button unmounts or swaps to DictationView.
          window.addEventListener('pointerup', release, true);
          window.addEventListener('pointercancel', release, true);
          onStart();
        }
      }}
      onClick={() => {
        if (startedOnDown.current) {
          startedOnDown.current = false;
          return;
        }
        if (isDisabled || isBusy) return;
        onStart();
      }}
    >
      <Mic size={16} strokeWidth={1.75} aria-hidden />
    </button>
  );
}

/** Popover for dictation mode (Auto/Hold/Toggle), active Transcription engine link, transcript cleanup toggles, and ranked microphone priority. */
export function DictationSettingsPopover({
  prefs,
  engineLabel,
  onOpenVoiceSettings,
  forcedOpen = false,
  initialMics,
  onChange,
}: {
  prefs: DictationPreferences;
  /** Active ready dictation engine label (e.g. "Parakeet v3", "Whisper Turbo", "macOS", or custom host). Never names an undownloaded model. */
  engineLabel?: string;
  /** Opens Settings › Voice scrolled to Dictation. */
  onOpenVoiceSettings?(): void;
  /** Preview/testing override to render the settings popover open deterministically. */
  forcedOpen?: boolean;
  initialMics?: RankedMicrophone[];
  onChange(next: DictationPreferences): void;
}) {
  const id = useId();
  const anchor = `--dict-${id.replaceAll(':', '')}`;
  const [isOpen, setOpen] = useState(forcedOpen);
  const [mics, setMics] = useState<RankedMicrophone[]>(() => initialMics ?? []);
  const {trigger, popup} = useMenuBounds(isOpen && !forcedOpen, 256, 360, 'around');

  useEffect(() => {
    if (!isOpen || initialMics) return;
    let active = true;
    void enumerateRankedMicrophones(prefs.preferredMicIds).then(found => {
      if (active) setMics(found);
    });
    return () => { active = false; };
  }, [isOpen, initialMics, prefs.preferredMicIds]);

  const promoteMic = (deviceId: string) => {
    const rest = prefs.preferredMicIds.filter(each => each !== deviceId);
    onChange({...prefs, preferredMicIds: [deviceId, ...rest]});
  };

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill"
        aria-label={t('Dictation settings')}
        title={t('Dictation mode & microphone priority')}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        popoverTarget={forcedOpen ? undefined : id}
        style={{anchorName: anchor}}
      >
        <SlidersHorizontal size={14} strokeWidth={1.75} aria-hidden />
      </button>
      <div
        ref={popup}
        id={id}
        popover={forcedOpen ? undefined : 'auto'}
        className="kit-menu kit-menu--model dictation-settings-popover"
        style={forcedOpen ? {position: 'static', display: 'block'} : {positionAnchor: anchor}}
        onBeforeToggle={event => {
          if (event.target === event.currentTarget) setOpen(event.newState === 'open');
        }}
      >
        {!forcedOpen && <MenuToggle label={t('Dictation settings')} icon={<SlidersHorizontal size={14} strokeWidth={1.75} />} />}
        <div className="kit-menu__body">
          <div className="dictation-settings__section">
            <div className="kit-menu__label">{t('Recording mode')}</div>
            <div className="dictation-settings__modes" role="radiogroup" aria-label={t('Recording mode')}>
              {(['auto', 'hold', 'toggle'] as const).map(mode => (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={prefs.mode === mode}
                  className="dictation-settings__mode"
                  onClick={() => onChange({...prefs, mode})}
                >
                  {modeLabel(mode)}
                </button>
              ))}
            </div>
          </div>
          <hr className="kit-menu__separator" />
          <button
            type="button"
            className="kit-menu__item kit-menu__item--small dictation-settings__engine-row"
            onClick={() => {
              const el = popup.current;
              if (el?.matches(':popover-open')) el.hidePopover();
              onOpenVoiceSettings?.();
            }}
          >
            <span>{t('Transcription')}</span>
            <span className="dictation-settings__engine-end">
              <span className="dictation-settings__engine-value">{engineLabel || 'macOS'}</span>
              <ChevronRight className="dictation-settings__chevron" size={14} strokeWidth={1.75} aria-hidden />
            </span>
          </button>
          <label className="kit-menu__item kit-menu__item--small">
            <span>{t('Strip filler words')}</span>
            <input
              type="checkbox"
              role="switch"
              className="kit-switch"
              checked={prefs.stripFillers}
              onChange={event => onChange({...prefs, stripFillers: event.target.checked})}
            />
          </label>
          <label className="kit-menu__item kit-menu__item--small">
            <span>{t('Spoken self-corrections')}</span>
            <input
              type="checkbox"
              role="switch"
              className="kit-switch"
              checked={prefs.applyCorrections}
              onChange={event => onChange({...prefs, applyCorrections: event.target.checked})}
            />
          </label>
          {mics.length > 0 ? (
            <>
              <hr className="kit-menu__separator" />
              <div className="kit-menu__label">{t('Microphone priority')}</div>
              <div className="dictation-settings__mics">
                {mics.map((mic, index) => (
                  <button
                    key={mic.deviceId}
                    type="button"
                    className="kit-menu__item kit-menu__item--small"
                    title={mic.isBluetooth ? t('Demoted automatically so Bluetooth earbuds do not hijack dictation') : mic.label}
                    onClick={() => promoteMic(mic.deviceId)}
                  >
                    <span className="dictation-settings__rank">{index + 1}</span>
                    <span className="dictation-settings__mic-name">{mic.label}</span>
                    {mic.isBluetooth ? <Bluetooth size={12} strokeWidth={1.75} aria-label={t('Bluetooth')} /> : null}
                    {index === 0 ? <Check className="kit-menu__check" size={14} strokeWidth={1.75} aria-hidden /> : null}
                  </button>
                ))}
              </div>
            </>
          ) : null}
        </div>
      </div>
    </>
  );
}

/** The view over the field while dictating: cancel, the words so far, the waveform, mode/mic popover, time, keep, and send-while-recording. */
export function DictationView({
  api,
  prefs: controlledPrefs,
  engineLabel,
  onOpenVoiceSettings,
  stopSignal = 0,
  stopImmediately = false,
  onPrefsChange,
  onText,
  onSendText,
  onDone,
  onFailure,
}: {
  api: DictationApi;
  prefs?: DictationPreferences;
  engineLabel?: string;
  onOpenVoiceSettings?(): void;
  /** Incrementing this triggers finishing cleanly (used by Hold/Auto release). */
  stopSignal?: number;
  /** Set when Hold/Auto release happened while `api.start()` was still resolving. */
  stopImmediately?: boolean;
  onPrefsChange?(next: DictationPreferences): void;
  onText(text: string): void;
  /** Optional send-while-recording callback: finishes dictation, cleans transcript, inserts, and submits immediately. */
  onSendText?(text: string): void;
  onDone(): void;
  onFailure(message: string): void;
}) {
  const qol = useChatQoL();
  const [uncontrolledPrefs, setUncontrolledPrefs] = useState<DictationPreferences>(() => readDictationPreferences());
  const prefs = controlledPrefs ?? uncontrolledPrefs;
  const [levels, setLevels] = useState<number[]>(() => Array<number>(BARS).fill(0));
  const [startedAt] = useState(Date.now);
  const [now, setNow] = useState(Date.now);
  const [isFinishing, setFinishing] = useState(false);
  const [retryState, setRetryState] = useState<{message: string; submitImmediately: boolean}>();
  const last = useRef(0);
  const isOver = useRef(false);

  const updatePrefs = (next: DictationPreferences) => {
    if (onPrefsChange) onPrefsChange(next);
    else {
      setUncontrolledPrefs(next);
      writeDictationPreferences(next);
    }
  };

  useEffect(() => {
    const timer = setInterval(() => {
      if (isOver.current) return;
      setNow(Date.now());
      void api.progress().then(
        reading => {
          last.current = eased(last.current, Math.max(0, Math.min(1, reading.level ?? 0)));
          setLevels(current => [...current.slice(1), last.current]);
        },
        () => {},
      );
    }, POLL_MS);
    // Leaving the page while recording stops it and drops any retained buffer.
    return () => {
      clearInterval(timer);
      if (api.discard) api.discard();
      else if (!isOver.current) void api.stop().catch(() => {});
    };
  }, [api]);

  const deliverTranscript = async (rawReply: {text?: string; alreadyCleaned?: boolean} | string | undefined, submitImmediately: boolean) => {
    const raw = textOf(rawReply);
    const alreadyCleaned = Boolean(rawReply && typeof rawReply === 'object' && rawReply.alreadyCleaned);
    const cleaned = !raw ? '' : alreadyCleaned ? raw : await cleanDictatedText(raw, prefs, qol.daemon);
    if (cleaned) {
      if (submitImmediately && onSendText) onSendText(cleaned);
      else onText(cleaned);
    } else {
      onFailure(t('Nothing was heard. Try again.'));
    }
    api.discard?.();
    onDone();
  };

  const finish = async (submitImmediately: boolean) => {
    if (isFinishing || isOver.current) return;
    setFinishing(true);
    setRetryState(undefined);
    isOver.current = true;
    try {
      const reply = await api.stop();
      await deliverTranscript(reply, submitImmediately);
    } catch (error) {
      const message = (error instanceof Error && error.message) || t('Dictation failed.');
      if (api.retry) {
        // Keep the recorded audio buffer and offer Try again instead of silently falling back or losing the recording.
        setFinishing(false);
        setRetryState({message, submitImmediately});
        return;
      }
      onFailure(message);
      onDone();
    }
  };

  const retryTranscription = async () => {
    if (isFinishing || !retryState || !api.retry) return;
    setFinishing(true);
    try {
      const reply = await api.retry();
      await deliverTranscript(reply, retryState.submitImmediately);
    } catch (error) {
      const message = (error instanceof Error && error.message) || t('Dictation failed.');
      setFinishing(false);
      setRetryState({message, submitImmediately: retryState.submitImmediately});
    }
  };

  const keep = () => finish(false);
  const sendNow = () => finish(true);

  const cancel = () => {
    if (isFinishing) return;
    if (retryState) {
      api.discard?.();
      onDone();
      return;
    }
    isOver.current = true;
    if (api.discard) api.discard();
    else void api.stop().catch(() => {});
    onDone();
  };

  // Honor hold-release signal whether it fired during startup or while recording.
  const prevSignal = useRef(stopSignal);
  useEffect(() => {
    if (stopImmediately) {
      void keep();
      return;
    }
    if (stopSignal !== prevSignal.current) {
      prevSignal.current = stopSignal;
      void keep();
    }
  }, [stopSignal, stopImmediately]);

  // Return keeps (or retries on error), ⌘Return sends immediately, and Escape cancels from anywhere on the page.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key !== 'Enter' && event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') {
        cancel();
      } else if (retryState) {
        void retryTranscription();
      } else if (event.metaKey && onSendText) {
        void sendNow();
      } else {
        void keep();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  const discardTip = useTooltip(t('Discard recording'));

  if (retryState) {
    return (
      <div className="composer-dictation composer-dictation--error" role="group" aria-label={t('Dictation')} data-status={isFinishing ? 'transcribing' : 'error'}>
        <button
          type="button"
          className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill"
          aria-label={t('Discard recording')}
          disabled={isFinishing}
          onClick={cancel}
          {...discardTip.trigger}
        >
          <X size={16} strokeWidth={1.75} aria-hidden />
        </button>
        {discardTip.tip}
        <span className="composer-dictation__error-text" role="alert">{retryState.message}</span>
        <button
          type="button"
          className="kit-button kit-button--outline kit-button--sm"
          disabled={isFinishing}
          onClick={() => void retryTranscription()}
        >
          {t('Try again')}
        </button>
      </div>
    );
  }

  return (
    <div className="composer-dictation" role="group" aria-label={t('Dictation')} data-status={isFinishing ? 'transcribing' : 'listening'}>
      <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill" aria-label={t('Cancel')} onClick={cancel}>
        <X size={16} strokeWidth={1.75} aria-hidden />
      </button>
      <span className="composer-dictation__words" aria-live="polite">
        {isFinishing ? t('Transcribing…') : t('Listening…')}
      </span>
      <span className="composer-dictation__wave" aria-hidden>
        {levels.map((level, index) => (
          <span key={index} style={{height: `${2 + level * 18}px`}} data-quiet={level < QUIET || undefined} />
        ))}
      </span>
      <span className="composer-dictation__time">{clock(now - startedAt)}</span>
      <DictationSettingsPopover
        prefs={prefs}
        {...(engineLabel ? {engineLabel} : {})}
        {...(onOpenVoiceSettings ? {onOpenVoiceSettings} : {})}
        onChange={updatePrefs}
      />
      <button
        type="button"
        className="kit-button kit-button--secondary kit-button--icon-sm kit-button--pill"
        aria-label={t('Done (Return)')}
        title={t('Done (Return)')}
        disabled={isFinishing}
        onClick={() => void keep()}
      >
        <Check size={15} strokeWidth={1.75} aria-hidden />
      </button>
      {onSendText ? (
        <button
          type="button"
          className="kit-button kit-button--default kit-button--icon-sm kit-button--pill"
          aria-label={t('Send now (⌘Return)')}
          title={t('Finish and send immediately (⌘Return)')}
          disabled={isFinishing}
          onClick={() => void sendNow()}
        >
          <ArrowUp size={15} strokeWidth={1.75} aria-hidden />
        </button>
      ) : null}
    </div>
  );
}

/** The browser's dictation as the composer uses it. */
export function useDictation() {
  return useContext(DictationContext);
}
