// Settings › Voice: Read aloud (Kokoro 82M · macOS voice · Custom API) and Dictation
// (Parakeet TDT 0.6B v3 · Whisper Large v3 Turbo · Whisper Base · optional Local Whisper CLI ·
// macOS dictation · Custom API), with resumable daemon downloads, Keychain-backed custom endpoints,
// and localized voice preview.
import './voice.css';
import {ChevronRight, Trash2, X} from 'lucide-react';
import {useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent} from 'react';
import {useTooltip} from '../../kit/Tooltip.tsx';
import {base64ToBytes} from '../../platform/base64.ts';
import {LEGACY_SLIPSTREAM_KEY, listenForSlipstreamChanges, type SlipstreamPreferences} from '../../platform/slipstream.ts';
import {t} from '../../strings/t.ts';
import {
  formatReadAloudSpeed,
  READ_ALOUD_SPEEDS,
  readReadAloudPreferences,
  subscribeReadAloudPreferences,
  writeReadAloudPreferences,
  type ReadAloudPreferences,
} from '../../chat/view/read-aloud-prefs.ts';
import {
  notifySpeechConfigChanged,
  readDictationPreferences,
  subscribeDictationPreferences,
  writeDictationPreferences,
  type DictationMode,
  type DictationPreferences,
} from '../../chat/composer/dictation-api.ts';
import {call, has, type Env} from '../env.ts';
import {Dialog, Failed, Group, moveBetweenRadios, Page, PressableRow, Row, RowMenu, Section, Select, Skeleton, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {isReference, keyPlaceholder} from './connect.ts';
import {
  CUSTOM_STT_PRESETS,
  CUSTOM_TTS_PRESETS,
  customEndpointDescription,
  downloadErrorText,
  downloadProgressText,
  endpointHost,
  formatMegabytes,
  formatVoiceLabel,
  hasActiveSpeechDownloads,
  isDownloadActive,
  isLocalEndpointUrl,
  isModelOptionalForUrl,
  isVoiceOptionalForUrl,
  localCliSttDescription,
  modelDescription,
  orderSttModels,
  previewSampleText,
  validateCustomEndpointFields,
  VOICE_POLL_MS,
  voicesForEngine,
  type CustomEndpointPreset,
  type SpeechCatalogEntry,
  type SpeechStatus,
  type SttSpeechMode,
  type TtsSpeechMode,
} from './voice.ts';

const accountOf = async (env: Env): Promise<{accountId?: number}> => {
  try {
    const binding = await env.daemon.binding();
    return {accountId: binding.accountId};
  } catch {
    return {};
  }
};

const displayLocaleOf = (): string => {
  const ui = (globalThis as {chrome?: {i18n?: {getUILanguage?: () => string}}}).chrome?.i18n?.getUILanguage?.();
  if (ui) return ui;
  return typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en';
};

/** Invisible locale-aware sizers stacked in grid cell 1/1 so every row's trailing slot shares one exact width. */
function SlotSizers() {
  return (
    <>
      <span className="settings-voice__sizer" aria-hidden>{t('Download')}</span>
      <span className="settings-voice__sizer" aria-hidden>{t('Try again')}</span>
      <span className="settings-voice__sizer" aria-hidden>{t('Update')}</span>
      <span className="settings-voice__sizer" aria-hidden>{t('Set up…')}</span>
      <span className="settings-voice__sizer" aria-hidden>{t('Edit…')}</span>
    </>
  );
}

function CancelDownloadButton({onCancel}: {onCancel(): void}) {
  const tip = useTooltip(t('Cancel download'));
  return (
    <>
      <button
        type="button"
        className="kit-button kit-button--ghost kit-button--icon-sm"
        aria-label={t('Cancel download')}
        onClick={onCancel}
        {...tip.trigger}
      >
        <X size={14} strokeWidth={1.75} aria-hidden />
      </button>
      {tip.tip}
    </>
  );
}

function EngineRadioRow({
  title,
  fieldId,
  description,
  isError = false,
  isStatus = false,
  isChecked,
  isSelectable,
  tabIndex,
  onSelect,
  onDisabledPress,
  slot,
}: {
  title: string;
  fieldId?: string;
  description: string;
  isError?: boolean;
  isStatus?: boolean;
  isChecked: boolean;
  isSelectable: boolean;
  tabIndex: number;
  onSelect(): void;
  onDisabledPress?(): void;
  slot?: React.ReactNode;
}) {
  return (
    <div className="settings-voice__row">
      <button
        type="button"
        role="radio"
        aria-checked={isChecked}
        aria-disabled={!isSelectable || undefined}
        tabIndex={tabIndex}
        className="settings-voice__radio"
        onClick={() => (isSelectable ? onSelect() : onDisabledPress?.())}
      >
        <span className="settings-voice__dot" aria-hidden />
        <span className="settings-voice__label">
          <span className="settings-row__title" data-settings-field={fieldId ?? title}>{title}</span>
          <span
            className={isError ? 'settings-row__description settings-voice__description--error' : 'settings-row__description'}
            role={isError ? 'alert' : isStatus ? 'status' : undefined}
          >
            {description}
          </span>
        </span>
      </button>
      <div className="settings-voice__slot">
        <SlotSizers />
        {slot}
      </div>
    </div>
  );
}

function ModelEngineRow({
  entry,
  isSelected,
  isStarting,
  fallbackNote,
  tabIndex,
  onSelect,
  onDisabledPress,
  onDownload,
  onCancel,
  onDelete,
}: {
  entry: SpeechCatalogEntry;
  isSelected: boolean;
  isStarting: boolean;
  fallbackNote?: string | undefined;
  tabIndex: number;
  onSelect(): void;
  onDisabledPress(): void;
  onDownload(isUpdate: boolean): void;
  onCancel(): void;
  onDelete(): void;
}) {
  const dl = entry.download;
  const active = isDownloadActive(dl);
  const failed = !active && dl?.phase === 'error';
  const verifying = dl?.phase === 'verifying' || dl?.phase === 'extracting';

  let description = modelDescription(entry);
  let isError = false;
  let isStatus = false;
  if (active && dl) {
    description = downloadProgressText(dl);
  } else if (failed && dl) {
    description = downloadErrorText(dl);
    isError = true;
  } else if (fallbackNote) {
    description = fallbackNote;
    isStatus = true;
  }

  let slot: React.ReactNode = null;
  if (active && dl) {
    slot = (
      <div className="settings-voice__progress">
        <progress
          className="settings-progress"
          aria-label={t('Downloading {1}', entry.name)}
          value={dl.percent}
          max={100}
        />
        {!verifying ? <CancelDownloadButton onCancel={onCancel} /> : <span className="settings-voice__cancel-spacer" aria-hidden />}
      </div>
    );
  } else if (isStarting) {
    slot = (
      <button type="button" className="kit-button kit-button--outline kit-button--sm settings-voice__slot-btn" disabled>
        <span className="settings-voice__btn-stack">
          <span data-hidden="true">{t('Download')}</span>
          <span className="kit-spinner settings-voice__btn-spinner" aria-hidden />
        </span>
      </button>
    );
  } else if (entry.installed) {
    const deleteLabel = t('Delete ({1})', formatMegabytes(entry.installedBytes || entry.sizeBytes));
    const menu = (
      <RowMenu
        label={t('More actions for {1}', entry.name)}
        actions={[
          {
            label: deleteLabel,
            icon: <Trash2 size={14} strokeWidth={1.75} aria-hidden />,
            isDestructive: true,
            onPress: onDelete,
          },
        ]}
      />
    );
    slot = entry.updateAvailable ? (
      <span className="settings-voice__slot-actions">
        <button
          type="button"
          className="kit-button kit-button--outline kit-button--sm settings-voice__slot-btn"
          onClick={() => onDownload(true)}
        >
          {t('Update')}
        </button>
        {menu}
      </span>
    ) : menu;
  } else if (failed) {
    slot = (
      <button
        type="button"
        className="kit-button kit-button--outline kit-button--sm settings-voice__slot-btn"
        onClick={() => onDownload(false)}
      >
        {t('Try again')}
      </button>
    );
  } else {
    slot = (
      <button
        type="button"
        className="kit-button kit-button--outline kit-button--sm settings-voice__slot-btn"
        onClick={() => onDownload(false)}
      >
        {t('Download')}
      </button>
    );
  }

  return (
    <EngineRadioRow
      title={entry.name}
      description={description}
      isError={isError}
      isStatus={isStatus}
      isChecked={isSelected}
      isSelectable={entry.installed}
      tabIndex={tabIndex}
      onSelect={onSelect}
      onDisabledPress={onDisabledPress}
      slot={slot}
    />
  );
}

function CustomSpeechDialog({
  env,
  target,
  status,
  isOpen,
  onClose,
  onSaved,
}: {
  env: Env;
  target: 'tts' | 'stt';
  status: SpeechStatus;
  isOpen: boolean;
  onClose(): void;
  onSaved(): Promise<void>;
}) {
  const isTts = target === 'tts';
  const current = isTts ? status.config.tts.custom : status.config.stt.custom;
  const hasSavedKey = isTts ? status.credentials.ttsHasKey : status.credentials.sttHasKey;
  const savedKeyIsRef = isTts ? status.credentials.ttsKeyIsReference : status.credentials.sttKeyIsReference;

  const [baseUrl, setBaseUrl] = useState(current.baseUrl);
  const [apiKey, setApiKey] = useState('');
  const [keyStored, setKeyStored] = useState(hasSavedKey);
  const [keyIsRef, setKeyIsRef] = useState(savedKeyIsRef);
  const [replacingKey, setReplacingKey] = useState(false);
  const [model, setModel] = useState(current.model);
  const [voice, setVoice] = useState(isTts ? status.config.tts.custom.voice : '');
  const [language, setLanguage] = useState(!isTts ? status.config.stt.custom.language : '');
  const [authHeader, setAuthHeader] = useState(current.authHeader ?? '');
  const [touched, setTouched] = useState({baseUrl: false, model: false, voice: false});
  const [hasSaved, setHasSaved] = useState(false);
  const [isBusy, setBusy] = useState(false);
  const [isTesting, setTesting] = useState(false);
  const [isRemovingKey, setRemovingKey] = useState(false);
  const [testOkMessage, setTestOkMessage] = useState<string>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!isOpen) return;
    setBaseUrl(current.baseUrl);
    setApiKey('');
    setKeyStored(hasSavedKey);
    setKeyIsRef(savedKeyIsRef);
    setReplacingKey(false);
    setModel(current.model);
    if (isTts) setVoice(status.config.tts.custom.voice);
    else setLanguage(status.config.stt.custom.language);
    setAuthHeader(current.authHeader ?? '');
    setTouched({baseUrl: false, model: false, voice: false});
    setHasSaved(false);
    setTestOkMessage(undefined);
    setError(undefined);
    setBusy(false);
    setTesting(false);
    setRemovingKey(false);
  }, [isOpen, target]);

  const presets = isTts ? CUSTOM_TTS_PRESETS : CUSTOM_STT_PRESETS;
  const fieldErrors = validateCustomEndpointFields({baseUrl, model, voice, requireVoice: isTts});
  const baseUrlError = touched.baseUrl ? fieldErrors.baseUrl : undefined;
  const modelError = touched.model ? fieldErrors.model : undefined;
  const voiceError = isTts && touched.voice ? fieldErrors.voice : undefined;
  const hasInlineFieldError = Boolean(baseUrlError || modelError || voiceError);
  const canSave = !fieldErrors.first;
  const isLocal = isLocalEndpointUrl(baseUrl);
  const modelOptional = isModelOptionalForUrl(baseUrl, isTts);
  const voiceOptional = isTts && isVoiceOptionalForUrl(baseUrl);
  const actionDisabled = isBusy || isTesting;

  const activePresetId = useMemo(() => {
    const host = endpointHost(baseUrl).toLowerCase();
    if (!host) return undefined;
    if (isLocalEndpointUrl(baseUrl)) return 'local';
    if (host === 'ai-gateway.vercel.sh' || host.endsWith('.ai-gateway.vercel.sh')) return 'vercel';
    if (host === 'api.meta.ai' || host.endsWith('.meta.ai')) return 'meta-muse';
    if (host.includes('groq.com')) return 'groq';
    if (host.includes('deepgram.com')) return 'deepgram';
    if (host.includes('elevenlabs.io')) return 'elevenlabs';
    if (host.includes('openai.azure.com') || host.includes('cognitiveservices.azure.com')) return 'azure';
    if (host === 'api.openai.com') return 'openai';
    return undefined;
  }, [baseUrl]);

  const applyPreset = (preset: CustomEndpointPreset) => {
    setBaseUrl(preset.baseUrl);
    setModel(preset.model);
    if (isTts) setVoice(preset.voice ?? '');
    setAuthHeader(preset.authHeader ?? '');
    if (
      keyStored
      && current.baseUrl.trim()
      && endpointHost(preset.baseUrl).toLowerCase() !== endpointHost(current.baseUrl).toLowerCase()
    ) {
      setReplacingKey(true);
    }
    setTouched({baseUrl: false, model: false, voice: false});
    setTestOkMessage(undefined);
    setError(undefined);
  };

  const removeStoredKey = async () => {
    setRemovingKey(true);
    setError(undefined);
    setTestOkMessage(undefined);
    try {
      const account = await accountOf(env);
      await env.daemon.mutate('speech.setApiKey', {...account, target, apiKey: null});
      setKeyStored(false);
      setKeyIsRef(false);
      setReplacingKey(false);
      setHasSaved(true);
      await onSaved();
    } catch (problem) {
      setError(messageOf(problem) || t('Could not remove the saved key.'));
    } finally {
      setRemovingKey(false);
    }
  };

  const handleTest = async () => {
    if (actionDisabled) return;
    setTouched({baseUrl: true, model: true, voice: true});
    if (fieldErrors.first) return;

    setTesting(true);
    setError(undefined);
    setTestOkMessage(undefined);
    try {
      const account = await accountOf(env);
      const trimmedKey = apiKey.trim();
      const trimmedAuthHeader = authHeader.trim();
      const test = (await env.daemon.mutate('speech.testCustomEndpoint', {
        ...account,
        target,
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        ...(trimmedKey ? {apiKey: trimmedKey} : {}),
        ...(isTts ? {voice: voice.trim()} : {language: language.trim()}),
        authHeader: trimmedAuthHeader,
      })) as {ok?: boolean; latencyMs?: number; error?: string};

      if (test?.ok) {
        const ms = typeof test.latencyMs === 'number' ? Math.max(1, Math.round(test.latencyMs)) : 1;
        setTestOkMessage(t('Connected ({1} ms)', ms));
      } else {
        setError(test?.error || t('Could not connect to this endpoint.'));
      }
    } catch (caught) {
      setError(messageOf(caught) || t('Could not connect to this endpoint.'));
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async (event?: FormEvent) => {
    event?.preventDefault();
    if (actionDisabled) return;
    setTouched({baseUrl: true, model: true, voice: true});
    if (fieldErrors.first) return;

    setBusy(true);
    setError(undefined);
    setTestOkMessage(undefined);
    try {
      const account = await accountOf(env);
      const trimmedUrl = baseUrl.trim();
      const trimmedModel = model.trim();
      const trimmedKey = apiKey.trim();
      const trimmedAuthHeader = authHeader.trim();

      const hostChanged = Boolean(
        current.baseUrl.trim()
        && trimmedUrl
        && endpointHost(trimmedUrl).toLowerCase() !== endpointHost(current.baseUrl).toLowerCase(),
      );

      // Always store config & key first so an offline endpoint is saved cleanly rather than refused.
      if (isTts) {
        await env.daemon.mutate('speech.updateConfig', {
          ...account,
          tts: {custom: {baseUrl: trimmedUrl, model: trimmedModel, voice: voice.trim(), authHeader: trimmedAuthHeader}},
        });
      } else {
        await env.daemon.mutate('speech.updateConfig', {
          ...account,
          stt: {custom: {baseUrl: trimmedUrl, model: trimmedModel, language: language.trim(), authHeader: trimmedAuthHeader}},
        });
      }

      if (trimmedKey) {
        const res = (await env.daemon.mutate('speech.setApiKey', {
          ...account,
          target,
          apiKey: trimmedKey,
        })) as {credentials?: {ttsHasKey?: boolean; ttsKeyIsReference?: boolean; sttHasKey?: boolean; sttKeyIsReference?: boolean}};
        setKeyStored(Boolean(isTts ? res?.credentials?.ttsHasKey : res?.credentials?.sttHasKey) || true);
        setKeyIsRef(Boolean(isTts ? res?.credentials?.ttsKeyIsReference : res?.credentials?.sttKeyIsReference));
        setApiKey('');
        setReplacingKey(false);
      } else if (keyStored && hostChanged) {
        // Never keep a previous host's key bound to a new host when saved with a blank key.
        await env.daemon.mutate('speech.setApiKey', {...account, target, apiKey: null});
        setKeyStored(false);
        setKeyIsRef(false);
        setReplacingKey(false);
      }
      setHasSaved(true);

      const test = (await env.daemon.mutate('speech.testCustomEndpoint', {
        ...account,
        target,
      })) as {ok?: boolean; error?: string};

      if (test?.ok) {
        await env.daemon.mutate('speech.updateConfig', {
          ...account,
          ...(isTts ? {tts: {mode: 'custom'}} : {stt: {mode: 'custom'}}),
        });
        notifySpeechConfigChanged();
        await onSaved();
        onClose();
      } else {
        notifySpeechConfigChanged();
        await onSaved();
        setError(t('Saved. {1}', test?.error || t('Could not connect to this endpoint.')));
      }
    } catch (caught) {
      setError(messageOf(caught) || t('Could not connect to this endpoint.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={isTts ? t('Custom read aloud API') : t('Custom dictation API')}
      description={isTts ? t('Replies are sent here to be read aloud.') : t('Recordings are sent here to be transcribed.')}
      isOpen={isOpen}
      canDismiss={!actionDisabled}
      closesOnEscape={!actionDisabled}
      onClose={onClose}
      width={460}
      error={error}
      why={!canSave && !hasInlineFieldError ? fieldErrors.first : undefined}
      footer={
        <>
          <button
            type="button"
            className="kit-button kit-button--outline settings-voice__dialog-test"
            disabled={actionDisabled || !canSave}
            onClick={() => void handleTest()}
          >
            <span className="settings-voice__btn-stack">
              <span data-hidden={isTesting || undefined}>{t('Test')}</span>
              {isTesting ? <span className="kit-spinner settings-voice__btn-spinner" aria-hidden /> : null}
            </span>
          </button>
          <button type="button" className="kit-button kit-button--secondary" disabled={actionDisabled} onClick={onClose}>
            {hasSaved ? t('Close') : t('Cancel')}
          </button>
          <button
            type="button"
            className="kit-button kit-button--default"
            disabled={actionDisabled || !canSave}
            onClick={() => void handleSave()}
          >
            <span className="settings-voice__btn-stack">
              <span data-hidden={isBusy || undefined}>{t('Save')}</span>
              {isBusy ? <span className="kit-spinner settings-voice__btn-spinner" aria-hidden /> : null}
            </span>
          </button>
        </>
      }
    >
      <form className="settings-form settings-form--tight" onSubmit={event => void handleSave(event)}>
        <div className="settings-voice__presets" role="group" aria-label={t('Provider')}>
          {presets.map(preset => (
            <button
              key={preset.id}
              type="button"
              className="settings-voice__preset"
              aria-pressed={activePresetId === preset.id}
              disabled={actionDisabled}
              onClick={() => applyPreset(preset)}
            >
              {preset.id === 'local' ? (isTts ? t('Local') : t('Local Whisper')) : preset.label}
            </button>
          ))}
        </div>

        <label className="settings-form__field">
          <span>{t('Base URL')}</span>
          <input
            dir="ltr"
            type="url"
            className="kit-input"
            autoComplete="off"
            spellCheck={false}
            placeholder="https://api.openai.com/v1"
            value={baseUrl}
            disabled={actionDisabled}
            aria-invalid={Boolean(baseUrlError) || undefined}
            onChange={event => {
              const nextUrl = event.target.value;
              setBaseUrl(nextUrl);
              setTestOkMessage(undefined);
              if (keyStored && !replacingKey && current.baseUrl.trim()) {
                try {
                  const nextHost = new URL(nextUrl.trim()).host.toLowerCase();
                  if (nextHost && nextHost !== endpointHost(current.baseUrl).toLowerCase()) {
                    setReplacingKey(true);
                  }
                } catch {
                  // Ignore partial URLs while typing.
                }
              }
            }}
            onBlur={() => setTouched(prev => ({...prev, baseUrl: true}))}
          />
          {baseUrlError ? <p className="settings-form__error" role="alert">{baseUrlError}</p> : null}
        </label>

        <div className="settings-form__field">
          <span>{t('API key')}</span>
          {keyStored && !replacingKey ? (
            <div className="settings-voice__key-saved">
              <span>{keyIsRef ? t('1Password reference saved in Keychain') : t('Saved in Keychain')}</span>
              <span className="settings-voice__key-actions">
                <button
                  type="button"
                  className="kit-button kit-button--outline kit-button--sm"
                  disabled={actionDisabled || isRemovingKey}
                  onClick={() => { setReplacingKey(true); setApiKey(''); }}
                >
                  {t('Change')}
                </button>
                <button
                  type="button"
                  className="kit-button kit-button--outline kit-button--sm"
                  disabled={actionDisabled || isRemovingKey}
                  onClick={() => void removeStoredKey()}
                >
                  {t('Remove')}
                </button>
              </span>
            </div>
          ) : (
            <div className="settings-voice__key-edit">
              <input
                dir="ltr"
                type={isReference(apiKey) ? 'text' : 'password'}
                className="kit-input"
                aria-label={t('API key')}
                autoComplete="off"
                spellCheck={false}
                placeholder={isLocal ? t('Optional for local servers') : keyPlaceholder()}
                value={apiKey}
                disabled={actionDisabled}
                onChange={event => { setApiKey(event.target.value); setTestOkMessage(undefined); }}
              />
              {keyStored && replacingKey ? (
                <span className="settings-voice__key-actions">
                  <button
                    type="button"
                    className="kit-button kit-button--outline kit-button--sm"
                    disabled={actionDisabled || isRemovingKey}
                    onClick={() => void removeStoredKey()}
                  >
                    {t('Remove')}
                  </button>
                  <button
                    type="button"
                    className="kit-button kit-button--outline kit-button--sm"
                    disabled={actionDisabled}
                    onClick={() => { setReplacingKey(false); setApiKey(''); }}
                  >
                    {t('Cancel')}
                  </button>
                </span>
              ) : null}
            </div>
          )}
        </div>

        <label className="settings-form__field">
          <span>{t('Model')}</span>
          <input
            dir="ltr"
            type="text"
            className="kit-input"
            autoComplete="off"
            spellCheck={false}
            placeholder={modelOptional ? t('Optional') : isTts ? 'gpt-4o-mini-tts' : 'whisper-1'}
            value={model}
            disabled={actionDisabled}
            aria-invalid={Boolean(modelError) || undefined}
            onChange={event => { setModel(event.target.value); setTestOkMessage(undefined); }}
            onBlur={() => setTouched(prev => ({...prev, model: true}))}
          />
          {modelError ? <p className="settings-form__error" role="alert">{modelError}</p> : null}
        </label>

        {isTts ? (
          <label className="settings-form__field">
            <span>{t('Voice')}</span>
            <input
              dir="ltr"
              type="text"
              className="kit-input"
              autoComplete="off"
              spellCheck={false}
              placeholder={voiceOptional ? t('Optional') : 'alloy'}
              value={voice}
              disabled={actionDisabled}
              aria-invalid={Boolean(voiceError) || undefined}
              onChange={event => { setVoice(event.target.value); setTestOkMessage(undefined); }}
              onBlur={() => setTouched(prev => ({...prev, voice: true}))}
            />
            {voiceError ? <p className="settings-form__error" role="alert">{voiceError}</p> : null}
          </label>
        ) : (
          <label className="settings-form__field">
            <span>{t('Language')}</span>
            <input
              dir="ltr"
              type="text"
              className="kit-input"
              autoComplete="off"
              spellCheck={false}
              placeholder={t('Optional, e.g. en')}
              value={language}
              disabled={actionDisabled}
              onChange={event => { setLanguage(event.target.value); setTestOkMessage(undefined); }}
            />
          </label>
        )}

        <label className="settings-form__field">
          <span>{t('Auth header')}</span>
          <input
            dir="ltr"
            type="text"
            className="kit-input"
            autoComplete="off"
            spellCheck={false}
            placeholder={t('Auto (Bearer, api-key, Token)')}
            value={authHeader}
            disabled={actionDisabled}
            onChange={event => { setAuthHeader(event.target.value); setTestOkMessage(undefined); }}
          />
        </label>

        {testOkMessage ? (
          <p className="settings-voice__test-ok" role="status">{testOkMessage}</p>
        ) : null}
      </form>
    </Dialog>
  );
}

export function Voice({env}: {env: Env}) {
  const {daemon, toaster} = env;
  const [status, setStatus] = useState<SpeechStatus>();
  const [failed, setFailed] = useState(false);
  const [preferredLanguages, setPreferredLanguages] = useState<string[]>(() =>
    typeof navigator !== 'undefined' && navigator.languages?.length ? [...navigator.languages] : ['en-US'],
  );
  const [readAloudPrefs, setReadAloudPrefs] = useState<ReadAloudPreferences>(() => readReadAloudPreferences());
  const [dictationPrefs, setDictationPrefs] = useState<DictationPreferences>(() => readDictationPreferences());
  const [startingIds, setStartingIds] = useState<Set<string>>(() => new Set());
  const [deletedNotes, setDeletedNotes] = useState<Record<string, string>>({});
  const [ttsHint, setTtsHint] = useState<{key: string; text: string}>();
  const [sttHint, setSttHint] = useState<{key: string; text: string}>();
  const [dialogTarget, setDialogTarget] = useState<'tts' | 'stt'>();
  const [previewState, setPreviewState] = useState<'idle' | 'loading' | 'playing'>('idle');
  const [slipstreamEnabled, setSlipstreamEnabled] = useState<boolean>();

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | undefined>(undefined);
  const previewSeqRef = useRef(0);
  const migratedCliRef = useRef(false);

  const slipstreamApi = has(env.popup, 'getSlipstreamEnabled')
    ? env.popup as unknown as SlipstreamPreferences
    : undefined;
  useEffect(() => {
    if (!env.popup) return;
    let active = true;
    const read = () => {
      if (!slipstreamApi) {
        setSlipstreamEnabled(env.localStorage.getItem(LEGACY_SLIPSTREAM_KEY) === '1');
        return;
      }
      void slipstreamApi.getSlipstreamEnabled().then(
        value => { if (active) setSlipstreamEnabled(value); },
        () => {},
      );
    };
    read();
    if (slipstreamApi) {
      const unsubscribe = listenForSlipstreamChanges(slipstreamApi, read);
      return () => { active = false; unsubscribe(); };
    }
    window.addEventListener('storage', read);
    return () => { active = false; window.removeEventListener('storage', read); };
  }, [env.localStorage, env.popup, slipstreamApi]);

  const stopPreview = useCallback(() => {
    previewSeqRef.current += 1;
    if (audioRef.current) {
      audioRef.current.onended = null;
      audioRef.current.onerror = null;
      audioRef.current.pause();
      audioRef.current.src = '';
      audioRef.current = null;
    }
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = undefined;
    }
    setPreviewState('idle');
  }, []);

  useEffect(() => {
    return () => {
      stopPreview();
    };
  }, [stopPreview]);
  useEffect(() => {
    return subscribeReadAloudPreferences(() => setReadAloudPrefs(readReadAloudPreferences()));
  }, []);
  useEffect(() => {
    return subscribeDictationPreferences(() => setDictationPrefs(readDictationPreferences()));
  }, []);

  // Read browser preferred languages when available so STT models & voice lists prioritize the user's languages.
  useEffect(() => {
    if (!has(env.prefs, 'getLanguageSettings')) return;
    let active = true;
    void call(env.prefs, 'getLanguageSettings').then(raw => {
      const langs = (raw as {preferredLanguages?: unknown} | undefined)?.preferredLanguages;
      if (active && Array.isArray(langs) && langs.length > 0) {
        setPreferredLanguages(langs.filter((x): x is string => typeof x === 'string'));
      }
    }, () => {});
    return () => { active = false; };
  }, [env.prefs]);

  const loadStatus = useCallback(async (): Promise<SpeechStatus | undefined> => {
    try {
      const account = await accountOf(env);
      const reply = (await daemon.query('speech.status', account)) as SpeechStatus;
      setStatus(reply);
      setFailed(false);
      // Clear any pending "starting" spinner once daemon reports active/installed/error.
      setStartingIds(current => {
        if (current.size === 0) return current;
        const next = new Set(current);
        for (const entry of [...reply.catalog.tts, ...reply.catalog.stt]) {
          if (entry.installed || isDownloadActive(entry.download) || entry.download?.phase === 'error') {
            next.delete(entry.id);
          }
        }
        return next.size === current.size ? current : next;
      });
      return reply;
    } catch {
      setFailed(true);
      return undefined;
    }
  }, [daemon, env]);

  useEffect(() => {
    void loadStatus().then(reply => {
      if (!reply || migratedCliRef.current) return;
      migratedCliRef.current = true;
      // Preserve existing Local Whisper CLI opt-in without losing the user's choice.
      if (
        reply.detectedCliStt
        && reply.config.stt.mode === 'system'
        && reply.config.stt.selectionRevision === 0
        && readDictationPreferences().preferLocalWhisper
      ) {
        void accountOf(env)
          .then(account => daemon.mutate('speech.updateConfig', {...account, stt: {mode: 'local-cli'}}))
          .then(() => loadStatus(), () => {});
      }
    });
  }, [daemon, env, loadStatus]);

  // Poll daemon while any model download is active so progress survives closing/reopening Settings.
  const shouldPoll = startingIds.size > 0 || hasActiveSpeechDownloads(status);
  useEffect(() => {
    if (!shouldPoll) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      await loadStatus();
      if (alive) timer = setTimeout(() => void tick(), VOICE_POLL_MS);
    };
    timer = setTimeout(() => void tick(), VOICE_POLL_MS);
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [loadStatus, shouldPoll]);

  const selectTtsEngine = async (mode: TtsSpeechMode, modelId?: string) => {
    stopPreview();
    setTtsHint(undefined);
    try {
      const account = await accountOf(env);
      const nextVoice = mode === 'local'
        ? (status?.config.tts.voice && /^[a-z]{2}_/i.test(status.config.tts.voice) ? status.config.tts.voice : 'af_heart')
        : mode === 'system'
          ? (status?.config.tts.voice && !/^[a-z]{2}_/i.test(status.config.tts.voice) ? status.config.tts.voice : '')
          : status?.config.tts.voice;
      await daemon.mutate('speech.updateConfig', {
        ...account,
        tts: {
          mode,
          ...(modelId ? {modelId} : {}),
          ...(nextVoice !== undefined ? {voice: nextVoice} : {}),
        },
      });
      if (nextVoice !== undefined) {
        const nextPrefs = {...readAloudPrefs, voice: nextVoice};
        setReadAloudPrefs(nextPrefs);
        writeReadAloudPreferences(nextPrefs);
      }
      notifySpeechConfigChanged();
      await loadStatus();
    } catch (problem) {
      toaster.show({kind: 'error', title: messageOf(problem) || t('Could not update this setting.')});
    }
  };

  const selectSttEngine = async (mode: SttSpeechMode, modelId?: string) => {
    setSttHint(undefined);
    try {
      const account = await accountOf(env);
      await daemon.mutate('speech.updateConfig', {
        ...account,
        stt: {
          mode,
          ...(modelId ? {modelId} : {}),
        },
      });
      notifySpeechConfigChanged();
      await loadStatus();
    } catch (problem) {
      toaster.show({kind: 'error', title: messageOf(problem) || t('Could not update this setting.')});
    }
  };

  const startDownload = async (entry: SpeechCatalogEntry, isUpdate: boolean) => {
    if (entry.kind === 'tts') setTtsHint(undefined);
    else setSttHint(undefined);
    setDeletedNotes(current => {
      if (!(entry.id in current)) return current;
      const next = {...current};
      delete next[entry.id];
      return next;
    });
    setStartingIds(current => new Set(current).add(entry.id));
    try {
      const account = await accountOf(env);
      await daemon.mutate('speech.downloadModel', {
        ...account,
        modelId: entry.id,
        activateOnComplete: !isUpdate,
      });
      await loadStatus();
    } catch (problem) {
      setStartingIds(current => {
        const next = new Set(current);
        next.delete(entry.id);
        return next;
      });
      toaster.show({kind: 'error', title: messageOf(problem) || t('Could not start download.')});
    }
  };

  const cancelDownload = async (modelId: string) => {
    setStartingIds(current => {
      const next = new Set(current);
      next.delete(modelId);
      return next;
    });
    try {
      await daemon.mutate('speech.cancelDownload', {modelId});
      await loadStatus();
    } catch {
      await loadStatus();
    }
  };

  const handleDeleteModel = async (entry: SpeechCatalogEntry) => {
    if (entry.kind === 'tts') stopPreview();
    try {
      const account = await accountOf(env);
      const reply = (await daemon.mutate('speech.deleteModel', {...account, modelId: entry.id})) as {
        wasActive?: boolean;
        status?: SpeechStatus;
      };
      if (reply?.wasActive) {
        setDeletedNotes(current => ({
          ...current,
          [entry.id]: entry.kind === 'tts'
            ? t('Deleted. Switched to macOS voice.')
            : t('Deleted. Switched to macOS dictation.'),
        }));
      }
      if (reply?.status) setStatus(reply.status);
      else await loadStatus();
      notifySpeechConfigChanged();
    } catch (problem) {
      toaster.show({kind: 'error', title: messageOf(problem) || t('Could not delete model.')});
    }
  };

  const updateReadAloud = (patch: Partial<ReadAloudPreferences>) => {
    if (patch.voice !== undefined) stopPreview();
    const next = {...readAloudPrefs, ...patch};
    setReadAloudPrefs(next);
    writeReadAloudPreferences(next);
    void accountOf(env)
      .then(account => daemon.mutate('speech.updateConfig', {
        ...account,
        tts: {
          ...(patch.voice !== undefined ? {voice: patch.voice} : {}),
          ...(patch.rate !== undefined ? {rate: patch.rate} : {}),
          ...(patch.skipCodeBlocks !== undefined ? {skipCodeBlocks: patch.skipCodeBlocks} : {}),
        },
      }))
      .then(() => loadStatus(), () => {});
  };

  const updateDictation = (patch: Partial<DictationPreferences>) => {
    const next = {...dictationPrefs, ...patch};
    setDictationPrefs(next);
    writeDictationPreferences(next);
    if (patch.stripFillers !== undefined || patch.applyCorrections !== undefined) {
      void accountOf(env)
        .then(account => daemon.mutate('speech.updateConfig', {
          ...account,
          stt: {
            ...(patch.stripFillers !== undefined ? {stripFillers: patch.stripFillers} : {}),
            ...(patch.applyCorrections !== undefined ? {applyCorrections: patch.applyCorrections} : {}),
          },
        }))
        .then(() => loadStatus(), () => {});
    }
  };

  const orderedSttModels = useMemo(
    () => orderSttModels(status?.catalog.stt ?? [], preferredLanguages),
    [status?.catalog.stt, preferredLanguages],
  );

  const activeTtsMode: TtsSpeechMode = status?.config.tts.mode ?? 'system';
  const activeTtsModelId = status?.config.tts.modelId ?? 'kokoro-v1-int8';
  const activeSttMode: SttSpeechMode = status?.config.stt.mode ?? 'system';
  const activeSttModelId = status?.config.stt.modelId ?? 'parakeet-tdt-0.6b-v3';
  const activeRate = status?.config.tts.rate ?? readAloudPrefs.rate;
  const activeSkipCode = status?.config.tts.skipCodeBlocks ?? readAloudPrefs.skipCodeBlocks;

  const displayLocale = displayLocaleOf();
  const engineVoices = useMemo(
    () => voicesForEngine(status?.voices ?? [], activeTtsMode, preferredLanguages),
    [status?.voices, activeTtsMode, preferredLanguages],
  );

  const activeVoiceValue = activeTtsMode === 'local'
    ? (engineVoices.some(v => v.id === (status?.config.tts.voice || readAloudPrefs.voice))
      ? (status?.config.tts.voice || readAloudPrefs.voice)
      : (engineVoices[0]?.id ?? 'af_heart'))
    : (status?.config.tts.voice && !/^[a-z]{2}_/i.test(status.config.tts.voice)
      ? status.config.tts.voice
      : (!/^[a-z]{2}_/i.test(readAloudPrefs.voice) ? readAloudPrefs.voice : ''));

  const voiceOptions = useMemo(() => {
    const list = engineVoices.map(voice => ({
      value: voice.id,
      label: formatVoiceLabel(voice, displayLocale),
    }));
    if (activeTtsMode === 'system') {
      return [{value: '', label: t('System default')}, ...list];
    }
    return list;
  }, [activeTtsMode, displayLocale, engineVoices]);

  const handlePreviewToggle = async () => {
    if (previewState === 'playing' || previewState === 'loading') {
      stopPreview();
      return;
    }
    const seq = ++previewSeqRef.current;
    setPreviewState('loading');
    try {
      const account = await accountOf(env);
      const previewVoice = activeTtsMode === 'custom'
        ? (status?.config.tts.custom.voice || undefined)
        : (activeVoiceValue || undefined);
      const reply = (await daemon.mutate('speech.synthesize', {
        ...account,
        text: previewSampleText(),
        engine: activeTtsMode === 'custom' ? 'custom' : activeTtsMode === 'local' ? 'kokoro' : 'macos-say',
        ...(previewVoice ? {voice: previewVoice} : {}),
        rate: activeRate,
        skipCodeBlocks: false,
      })) as {audioBase64?: string; mimeType?: string};
      if (seq !== previewSeqRef.current) return;
      if (!reply?.audioBase64) {
        setPreviewState('idle');
        toaster.show({kind: 'error', title: t('Could not preview this voice.')});
        return;
      }
      const bytes = base64ToBytes(reply.audioBase64);
      const url = URL.createObjectURL(new Blob([bytes], {type: reply.mimeType || 'audio/wav'}));
      audioUrlRef.current = url;
      const audio = new Audio(url);
      audioRef.current = audio;
      audio.onended = () => {
        if (seq === previewSeqRef.current) stopPreview();
      };
      audio.onerror = () => {
        if (seq === previewSeqRef.current) {
          stopPreview();
          toaster.show({kind: 'error', title: t('Audio playback failed.')});
        }
      };
      await audio.play();
      if (seq === previewSeqRef.current) setPreviewState('playing');
    } catch (problem) {
      if (seq === previewSeqRef.current) {
        stopPreview();
        toaster.show({kind: 'error', title: messageOf(problem) || t('Could not preview this voice.')});
      }
    }
  };

  const speedOptions = useMemo(
    () => READ_ALOUD_SPEEDS.map(rate => ({value: String(rate), label: formatReadAloudSpeed(rate)})),
    [],
  );
  const dictationModeOptions: {value: DictationMode; label: string}[] = [
    {value: 'auto', label: t('Auto')},
    {value: 'hold', label: t('Hold')},
    {value: 'toggle', label: t('Toggle')},
  ];

  // Build keyboard-navigable radio values (only selectable/ready engines participate in arrow-key selection).
  const ttsSelectedKey = activeTtsMode === 'local' ? `local:${activeTtsModelId}` : activeTtsMode;
  const ttsSelectableKeys: string[] = [
    ...(status?.catalog.tts.filter(m => m.installed).map(m => `local:${m.id}`) ?? []),
    'system',
    ...(status?.config.tts.custom.baseUrl.trim() ? ['custom'] : []),
  ];
  const handleTtsRadioKey = (event: KeyboardEvent<HTMLDivElement>) => {
    moveBetweenRadios(event, ttsSelectableKeys, ttsSelectedKey, next => {
      if (next.startsWith('local:')) void selectTtsEngine('local', next.slice('local:'.length));
      else void selectTtsEngine(next as TtsSpeechMode);
    });
  };

  const sttSelectedKey = activeSttMode === 'local' ? `local:${activeSttModelId}` : activeSttMode;
  const sttSelectableKeys: string[] = [
    ...orderedSttModels.filter(m => m.installed).map(m => `local:${m.id}`),
    ...(status?.detectedCliStt ? ['local-cli'] : []),
    'system',
    ...(status?.config.stt.custom.baseUrl.trim() ? ['custom'] : []),
  ];
  const handleSttRadioKey = (event: KeyboardEvent<HTMLDivElement>) => {
    moveBetweenRadios(event, sttSelectableKeys, sttSelectedKey, next => {
      if (next.startsWith('local:')) void selectSttEngine('local', next.slice('local:'.length));
      else void selectSttEngine(next as SttSpeechMode);
    });
  };

  if (failed && !status) {
    return (
      <Page title={t('Voice')}>
        <Group>
          <Failed title={t('Could not load voice settings.')} onRetry={() => void loadStatus()} />
        </Group>
      </Page>
    );
  }

  if (!status) {
    return (
      <Page title={t('Voice')}>
        <Section id="read-aloud" title={t('Read aloud')}>
          <Group>
            <div className="settings-row"><Skeleton width="42%" height={18} /></div>
            <div className="settings-row"><Skeleton width="30%" height={18} /></div>
            <div className="settings-row"><Skeleton width="36%" height={18} /></div>
          </Group>
          <Group>
            <div className="settings-row"><Skeleton width="28%" height={18} /></div>
            <div className="settings-row"><Skeleton width="34%" height={18} /></div>
            <div className="settings-row"><Skeleton width="32%" height={18} /></div>
          </Group>
        </Section>
        <Section id="dictation" title={t('Dictation')}>
          <Group>
            <div className="settings-row"><Skeleton width="46%" height={18} /></div>
            <div className="settings-row"><Skeleton width="42%" height={18} /></div>
            <div className="settings-row"><Skeleton width="36%" height={18} /></div>
            <div className="settings-row"><Skeleton width="30%" height={18} /></div>
            <div className="settings-row"><Skeleton width="34%" height={18} /></div>
          </Group>
          <Group>
            <div className="settings-row"><Skeleton width="34%" height={18} /></div>
            <div className="settings-row"><Skeleton width="36%" height={18} /></div>
            <div className="settings-row"><Skeleton width="44%" height={18} /></div>
          </Group>
        </Section>
      </Page>
    );
  }

  const ttsCustomConfigured = Boolean(status.config.tts.custom.baseUrl.trim());
  const sttCustomConfigured = Boolean(status.config.stt.custom.baseUrl.trim());

  return (
    <Page title={t('Voice')}>
      <Section id="read-aloud" title={t('Read aloud')}>
        <div className="settings-group" role="radiogroup" aria-label={t('Read aloud')} onKeyDown={handleTtsRadioKey}>
          {status.catalog.tts.map(entry => {
            const key = `local:${entry.id}`;
            return (
              <ModelEngineRow
                key={entry.id}
                entry={entry}
                isSelected={ttsSelectedKey === key}
                isStarting={startingIds.has(entry.id)}
                fallbackNote={ttsHint?.key === key ? ttsHint.text : deletedNotes[entry.id]}
                tabIndex={ttsSelectedKey === key ? 0 : -1}
                onSelect={() => void selectTtsEngine('local', entry.id)}
                onDisabledPress={() => setTtsHint({key, text: t('Download {1} to use it.', entry.name)})}
                onDownload={isUpdate => void startDownload(entry, isUpdate)}
                onCancel={() => void cancelDownload(entry.id)}
                onDelete={() => void handleDeleteModel(entry)}
              />
            );
          })}

          <EngineRadioRow
            title={t('macOS voice')}
            description={status.fallbackNotice?.tts === 'missing' ? t('Model files missing. Switched to macOS voice.') : t('Built in')}
            isChecked={ttsSelectedKey === 'system'}
            isSelectable
            tabIndex={ttsSelectedKey === 'system' ? 0 : -1}
            onSelect={() => void selectTtsEngine('system')}
          />

          <EngineRadioRow
            title={t('Custom API')}
            fieldId={t('Custom read aloud API')}
            description={ttsHint?.key === 'custom' ? ttsHint.text : customEndpointDescription(status.config.tts.custom.baseUrl, status.config.tts.custom.model)}
            isStatus={ttsHint?.key === 'custom'}
            isChecked={ttsSelectedKey === 'custom'}
            isSelectable={ttsCustomConfigured}
            tabIndex={ttsSelectedKey === 'custom' ? 0 : -1}
            onSelect={() => void selectTtsEngine('custom')}
            onDisabledPress={() => setTtsHint({key: 'custom', text: t('Set up a custom endpoint to use it.')})}
            slot={
              <button
                type="button"
                className="kit-button kit-button--outline kit-button--sm settings-voice__slot-btn"
                onClick={() => { setTtsHint(undefined); setDialogTarget('tts'); }}
              >
                {ttsCustomConfigured ? t('Edit…') : t('Set up…')}
              </button>
            }
          />
        </div>

        <Group>
          {activeTtsMode !== 'custom' || ttsCustomConfigured ? (
            <Row title={t('Voice')}>
              <div className="settings-voice__voice-control">
                {activeTtsMode === 'custom' ? (
                  <span className="settings-voice__custom-voice">{status.config.tts.custom.voice || t('Default')}</span>
                ) : (
                  <Select
                    label={t('Voice')}
                    value={activeVoiceValue}
                    options={voiceOptions}
                    onChange={voice => updateReadAloud({voice})}
                  />
                )}
                <button
                  type="button"
                  className="kit-button kit-button--outline settings-voice__preview"
                  aria-label={previewState === 'playing' || previewState === 'loading' ? t('Stop') : t('Preview')}
                  onClick={() => void handlePreviewToggle()}
                >
                  <span className="settings-voice__btn-stack">
                    <span data-hidden={previewState !== 'idle' || undefined}>{t('Preview')}</span>
                    <span data-hidden={previewState !== 'playing' || undefined}>{t('Stop')}</span>
                    {previewState === 'loading' ? <span className="kit-spinner settings-voice__btn-spinner" aria-hidden /> : null}
                  </span>
                </button>
              </div>
            </Row>
          ) : null}

          <Row title={t('Playback speed')}>
            <Select
              label={t('Playback speed')}
              value={String(activeRate)}
              options={speedOptions}
              onChange={value => updateReadAloud({rate: Number(value) || 1})}
            />
          </Row>

          <Row title={t('Skip code blocks')}>
            <Switch
              label={t('Skip code blocks')}
              isOn={activeSkipCode}
              onChange={skipCodeBlocks => updateReadAloud({skipCodeBlocks})}
            />
          </Row>
        </Group>
      </Section>

      <Section id="dictation" title={t('Dictation')}>
        <div className="settings-group" role="radiogroup" aria-label={t('Dictation')} onKeyDown={handleSttRadioKey}>
          {orderedSttModels.map(entry => {
            const key = `local:${entry.id}`;
            return (
              <ModelEngineRow
                key={entry.id}
                entry={entry}
                isSelected={sttSelectedKey === key}
                isStarting={startingIds.has(entry.id)}
                fallbackNote={sttHint?.key === key ? sttHint.text : deletedNotes[entry.id]}
                tabIndex={sttSelectedKey === key ? 0 : -1}
                onSelect={() => void selectSttEngine('local', entry.id)}
                onDisabledPress={() => setSttHint({key, text: t('Download {1} to use it.', entry.name)})}
                onDownload={isUpdate => void startDownload(entry, isUpdate)}
                onCancel={() => void cancelDownload(entry.id)}
                onDelete={() => void handleDeleteModel(entry)}
              />
            );
          })}

          {status.detectedCliStt ? (
            <EngineRadioRow
              title={status.detectedCliStt === 'whisper-server' ? t('Local Whisper') : t('Local Whisper CLI')}
              fieldId={t('Local Whisper CLI')}
              description={localCliSttDescription(status.detectedCliStt)}
              isChecked={sttSelectedKey === 'local-cli'}
              isSelectable
              tabIndex={sttSelectedKey === 'local-cli' ? 0 : -1}
              onSelect={() => void selectSttEngine('local-cli')}
            />
          ) : null}

          <EngineRadioRow
            title={t('macOS dictation')}
            description={status.fallbackNotice?.stt === 'missing' ? t('Model files missing. Switched to macOS dictation.') : t('Built in · on-device streaming')}
            isChecked={sttSelectedKey === 'system'}
            isSelectable
            tabIndex={sttSelectedKey === 'system' ? 0 : -1}
            onSelect={() => void selectSttEngine('system')}
          />

          <EngineRadioRow
            title={t('Custom API')}
            fieldId={t('Custom dictation API')}
            description={sttHint?.key === 'custom' ? sttHint.text : customEndpointDescription(status.config.stt.custom.baseUrl, status.config.stt.custom.model)}
            isStatus={sttHint?.key === 'custom'}
            isChecked={sttSelectedKey === 'custom'}
            isSelectable={sttCustomConfigured}
            tabIndex={sttSelectedKey === 'custom' ? 0 : -1}
            onSelect={() => void selectSttEngine('custom')}
            onDisabledPress={() => setSttHint({key: 'custom', text: t('Set up a custom endpoint to use it.')})}
            slot={
              <button
                type="button"
                className="kit-button kit-button--outline kit-button--sm settings-voice__slot-btn"
                onClick={() => { setSttHint(undefined); setDialogTarget('stt'); }}
              >
                {sttCustomConfigured ? t('Edit…') : t('Set up…')}
              </button>
            }
          />
        </div>

        <Group>
          <Row title={t('Recording mode')} description={t('How the microphone button records in the composer.')}>
            <Select
              label={t('Recording mode')}
              value={dictationPrefs.mode}
              options={dictationModeOptions}
              onChange={mode => updateDictation({mode})}
            />
          </Row>

          <Row title={t('Strip filler words')} description={t('Remove filler words and repeated words from dictated text.')}>
            <Switch
              label={t('Strip filler words')}
              isOn={status.config.stt.stripFillers ?? dictationPrefs.stripFillers}
              onChange={stripFillers => updateDictation({stripFillers})}
            />
          </Row>

          <Row title={t('Spoken self-corrections')} description={t('Apply spoken corrections such as “scratch that” while cleaning up dictation.')}>
            <Switch
              label={t('Spoken self-corrections')}
              isOn={status.config.stt.applyCorrections ?? dictationPrefs.applyCorrections}
              onChange={applyCorrections => updateDictation({applyCorrections})}
            />
          </Row>

          {env.popup ? (
            <PressableRow
              title="Slipstream by Aux"
              description={t('Uses the dictation engine above. Changes apply the next time you turn the mic on.')}
              onPress={() => env.navigate('experiments', {focusField: 'Slipstream by Aux'})}
              trailing={
                <>
                  {slipstreamEnabled !== undefined ? <span className="settings-row__state">{slipstreamEnabled ? t('On') : t('Off')}</span> : null}
                  <ChevronRight size={16} strokeWidth={1.75} aria-hidden />
                </>
              }
            />
          ) : null}
        </Group>
      </Section>

      {dialogTarget ? (
        <CustomSpeechDialog
          env={env}
          target={dialogTarget}
          status={status}
          isOpen
          onClose={() => setDialogTarget(undefined)}
          onSaved={async () => { await loadStatus(); }}
        />
      ) : null}
    </Page>
  );
}
