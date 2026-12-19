// Settings › Voice: pure rules, model catalog display helpers, language-aware ordering,
// voice label formatting, and Custom API dialog validation (no DOM).
import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';
import type {SpeechVoiceOption} from '../../chat/view/read-aloud-prefs.ts';

export type TtsSpeechMode = 'local' | 'system' | 'custom';
export type SttSpeechMode = 'local' | 'local-cli' | 'system' | 'custom';
export type DownloadPhase =
  | 'idle'
  | 'downloading-runtime'
  | 'downloading-model'
  | 'verifying'
  | 'extracting'
  | 'ready'
  | 'cancelled'
  | 'error';
export type DownloadErrorCode = 'no-space' | 'network' | 'checksum' | 'unknown';

export interface SpeechDownloadState {
  modelId: string;
  phase: DownloadPhase;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBytesPerSec: number;
  error?: string;
  errorCode?: DownloadErrorCode;
  neededBytes?: number;
  freeBytes?: number;
}

export interface SpeechCatalogEntry {
  id: string;
  kind: 'tts' | 'stt';
  architecture: 'kokoro' | 'nemo-transducer' | 'whisper';
  name: string;
  shortName: string;
  license: string;
  sizeBytes: number;
  installedBytes: number;
  installed: boolean;
  updateAvailable: boolean;
  languageCount: number;
  download?: SpeechDownloadState;
}

export interface SpeechConfig {
  version: 1;
  tts: {
    mode: TtsSpeechMode;
    modelId: string;
    voice: string;
    rate: number;
    skipCodeBlocks: boolean;
    selectionRevision: number;
    custom: {
      baseUrl: string;
      model: string;
      voice: string;
      responseFormat: 'mp3' | 'wav' | 'opus' | 'aac' | 'flac';
      authHeader?: string;
    };
  };
  stt: {
    mode: SttSpeechMode;
    modelId: string;
    language: string;
    stripFillers: boolean;
    applyCorrections: boolean;
    selectionRevision: number;
    custom: {
      baseUrl: string;
      model: string;
      language: string;
      authHeader?: string;
    };
  };
}

export interface SpeechCredentials {
  ttsHasKey: boolean;
  ttsKeyIsReference: boolean;
  sttHasKey: boolean;
  sttKeyIsReference: boolean;
}

export interface SpeechStatus {
  ttsEngines: string[];
  defaultVoice?: string;
  voices: SpeechVoiceOption[];
  sttEngines: string[];
  detectedCliStt?: string | null;
  hasLocalWhisper: boolean;
  hasLocalTts: boolean;
  hasLocalStt: boolean;
  runtime: {installed: boolean; version: string; sizeBytes: number; license: string};
  catalog: {tts: SpeechCatalogEntry[]; stt: SpeechCatalogEntry[]};
  downloads: Record<string, SpeechDownloadState>;
  config: SpeechConfig;
  credentials: SpeechCredentials;
  fallbackNotice?: {tts?: 'missing'; stt?: 'missing'};
}

export interface DictationStatus {
  config: {stt: Pick<SpeechConfig['stt'], 'mode' | 'modelId'> & {custom: {baseUrl: string}}};
  runtime: {installed: boolean};
  catalog: {stt: Pick<SpeechCatalogEntry, 'id' | 'shortName' | 'installed'>[]};
  detectedCliStt?: string | null;
}

export const VOICE_POLL_MS = 400;

/** The 25 European languages supported by NVIDIA Parakeet TDT 0.6B v3. */
export const PARAKEET_V3_LANGUAGES = new Set([
  'bg', 'hr', 'cs', 'da', 'nl', 'en', 'et', 'fi', 'fr', 'de',
  'el', 'hu', 'it', 'lv', 'lt', 'mt', 'pl', 'pt', 'ro', 'sk',
  'sl', 'es', 'sv', 'ru', 'uk',
]);

export const VOICE: PageDefinition = {
  page: 'voice',
  title: t('Voice'),
  sections: [
    {
      title: t('Read aloud'),
      terms: ['tts', 'text to speech', 'kokoro', 'voice', 'speech', 'custom api', 'playback'],
      fields: [
        {title: 'Kokoro 82M'},
        {title: t('macOS voice')},
        {title: t('Custom read aloud API'), terms: ['custom api', 'openai', 'vercel', 'elevenlabs', 'deepgram', 'tts']},
        {title: t('Voice')},
        {title: t('Playback speed')},
        {title: t('Skip code blocks')},
      ],
    },
    {
      title: t('Dictation'),
      terms: ['stt', 'transcription', 'whisper', 'whisper-server', 'parakeet', 'on-device', 'microphone', 'speech to text', 'custom api'],
      fields: [
        {title: 'Parakeet TDT 0.6B v3'},
        {title: 'Whisper Large v3 Turbo'},
        {title: 'Whisper Base'},
        {title: t('Local Whisper CLI')},
        {title: t('macOS dictation')},
        {title: t('Custom dictation API'), terms: ['custom api', 'openai', 'vercel', 'muse', 'meta', 'groq', 'deepgram', 'elevenlabs', 'stt']},
        {title: t('Recording mode')},
        {title: t('Strip filler words')},
        {title: t('Spoken self-corrections')},
      ],
    },
  ],
};

/** Formats a byte count cleanly in decimal megabytes (matching macOS Finder / storage reporting). */
export function formatMegabytes(bytes: number): string {
  const mb = Math.max(1, Math.round(bytes / 1_000_000));
  return t('{1} MB', mb);
}

/** Formats just the numeric megabyte figure for "Downloading… 41 of 132 MB". */
export function formatMegabytesNumber(bytes: number): number {
  return Math.max(0, Math.round(bytes / 1_000_000));
}

export function isDownloadActive(download: SpeechDownloadState | undefined): boolean {
  if (!download) return false;
  return download.phase === 'downloading-runtime'
    || download.phase === 'downloading-model'
    || download.phase === 'verifying'
    || download.phase === 'extracting';
}

export function hasActiveSpeechDownloads(status: SpeechStatus | undefined): boolean {
  if (!status) return false;
  return [...status.catalog.tts, ...status.catalog.stt].some(entry => isDownloadActive(entry.download));
}

/** Extracts the base ISO 639-1 language code from a BCP-47 tag (e.g. `en-US` -> `en`). */
export function baseLanguageOf(tag: string): string {
  return tag.trim().toLowerCase().split(/[-_]/)[0] ?? '';
}

/** Orders STT models by the user's preferred languages: puts Whisper Large v3 Turbo first when the user's
 * primary language is outside Parakeet v3's 25 European languages. */
export function orderSttModels(
  models: readonly SpeechCatalogEntry[],
  preferredLanguages: readonly string[],
): SpeechCatalogEntry[] {
  const primary = preferredLanguages.map(baseLanguageOf).filter(Boolean)[0];
  const preferWhisperFirst = Boolean(primary && !PARAKEET_V3_LANGUAGES.has(primary));
  const rank = (id: string): number => {
    if (preferWhisperFirst) {
      if (id === 'whisper-large-v3-turbo') return 0;
      if (id === 'parakeet-tdt-0.6b-v3') return 1;
      if (id === 'whisper-base') return 2;
      return 3;
    }
    if (id === 'parakeet-tdt-0.6b-v3') return 0;
    if (id === 'whisper-large-v3-turbo') return 1;
    if (id === 'whisper-base') return 2;
    return 3;
  };
  return [...models].sort((a, b) => rank(a.id) - rank(b.id));
}

/** One quiet purpose + real manifest size line per downloadable model (no badges, no voice count, no license). */
export function modelDescription(entry: SpeechCatalogEntry): string {
  const size = formatMegabytes(entry.sizeBytes);
  if (entry.id === 'kokoro-v1-int8') return t('Natural voices, 9 languages · {1}', size);
  if (entry.id === 'parakeet-tdt-0.6b-v3') return t('Fastest · 25 European languages · {1}', size);
  if (entry.id === 'whisper-large-v3-turbo') return t('Most accurate · 99 languages · {1}', size);
  if (entry.id === 'whisper-base') return t('Compact · 99 languages · {1}', size);
  return size;
}

export function downloadProgressText(download: SpeechDownloadState): string {
  if (download.phase === 'verifying' || download.phase === 'extracting') {
    return t('Checking…');
  }
  const doneMb = formatMegabytesNumber(download.downloadedBytes);
  const totalMb = Math.max(1, formatMegabytesNumber(download.totalBytes));
  return t('Downloading… {1} of {2}', doneMb, t('{1} MB', totalMb));
}

export function downloadErrorText(download: SpeechDownloadState): string {
  if (download.errorCode === 'no-space' && download.neededBytes !== undefined && download.freeBytes !== undefined) {
    return t('Not enough space: needs {1}, {2} free.', formatMegabytes(download.neededBytes), formatMegabytes(download.freeBytes));
  }
  if (download.errorCode === 'checksum') {
    return t('The download didn’t match. Try again.');
  }
  return t('Download stopped. Check your connection.');
}

/** Extracts `host` (with port when non-default) from an endpoint URL cleanly. */
export function endpointHost(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed).host;
  } catch {
    return trimmed;
  }
}

/** Summary line for a configured Custom API row (`host · model`), else the quiet setup description. */
export function customEndpointDescription(baseUrl: string, model: string): string {
  const host = endpointHost(baseUrl);
  if (!host) return t('Your OpenAI-compatible endpoint');
  const trimmedModel = model.trim();
  return trimmedModel ? `${host} · ${trimmedModel}` : host;
}

export interface CustomEndpointPreset {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  voice?: string;
  authHeader?: string;
}

export const CUSTOM_STT_PRESETS: readonly CustomEndpointPreset[] = [
  {id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'whisper-1'},
  {id: 'vercel', label: 'Vercel', baseUrl: 'https://ai-gateway.vercel.sh/v4/ai', model: 'openai/whisper-1'},
  {id: 'meta-muse', label: 'Meta Muse', baseUrl: 'https://api.meta.ai/v1/asr/transcribe', model: 'muse-voice-transcribe-1.0'},
  {id: 'groq', label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'whisper-large-v3-turbo'},
  {id: 'deepgram', label: 'Deepgram', baseUrl: 'https://api.deepgram.com/v1/listen', model: 'nova-3'},
  {id: 'elevenlabs', label: 'ElevenLabs', baseUrl: 'https://api.elevenlabs.io/v1/speech-to-text', model: 'scribe_v2'},
  {id: 'azure', label: 'Azure OpenAI', baseUrl: 'https://YOUR-RESOURCE.openai.azure.com/openai/deployments/whisper/audio/transcriptions?api-version=2024-06-01', model: ''},
  {id: 'local', label: 'Local Whisper', baseUrl: 'http://127.0.0.1:8000/v1', model: ''},
];

export const CUSTOM_TTS_PRESETS: readonly CustomEndpointPreset[] = [
  {id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini-tts', voice: 'alloy'},
  {id: 'vercel', label: 'Vercel', baseUrl: 'https://ai-gateway.vercel.sh/v4/ai', model: 'openai/tts-1', voice: 'alloy'},
  {id: 'elevenlabs', label: 'ElevenLabs', baseUrl: 'https://api.elevenlabs.io/v1/text-to-speech', model: 'eleven_flash_v2_5', voice: '21m00Tcm4TlvDq8ikWAM'},
  {id: 'deepgram', label: 'Deepgram', baseUrl: 'https://api.deepgram.com/v1/speak', model: 'aura-2-thalia-en', voice: ''},
  {id: 'azure', label: 'Azure OpenAI', baseUrl: 'https://YOUR-RESOURCE.openai.azure.com/openai/deployments/tts/audio/speech?api-version=2024-06-01', model: 'tts', voice: 'alloy'},
  {id: 'local', label: 'Local', baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro', voice: 'af_heart'},
];

/** True when the URL points to localhost, loopback, mDNS `.local`, or a private RFC1918 LAN host. */
export function isLocalEndpointUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host.endsWith('.local')) {
      return true;
    }
    if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    if (/^172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    return false;
  } catch {
    return false;
  }
}

/** True when a custom endpoint does not require an explicit model field (Azure deployments,
 * Meta Muse ASR, local Whisper servers, or `/inference`, `/asr`, `/transcribe` endpoints). */
export function isModelOptionalForUrl(rawUrl: string, isTts = false): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const pathLower = parsed.pathname.replace(/\/+$/, '').toLowerCase();
    if (host.endsWith('.openai.azure.com') || host.endsWith('.cognitiveservices.azure.com') || pathLower.includes('/openai/deployments/')) {
      return true;
    }
    if (isTts) return false;
    if (isLocalEndpointUrl(trimmed)) return true;
    if (host === 'api.meta.ai' || host.endsWith('.meta.ai')) return true;
    return pathLower.endsWith('/inference') || pathLower.endsWith('/asr') || pathLower.endsWith('/transcribe');
  } catch {
    return false;
  }
}

/** True when a custom TTS endpoint allows leaving the Voice field empty (Vercel AI Gateway, Deepgram,
 * ElevenLabs URLs that embed the voice ID in the path, or local servers with a built-in default voice). */
export function isVoiceOptionalForUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (isLocalEndpointUrl(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const pathLower = parsed.pathname.replace(/\/+$/, '').toLowerCase();
    if (host === 'ai-gateway.vercel.sh' || host.endsWith('.ai-gateway.vercel.sh') || pathLower.endsWith('/speech-model')) {
      return true;
    }
    if (host === 'api.deepgram.com' || host.endsWith('.deepgram.com') || pathLower.endsWith('/speak')) {
      return true;
    }
    if (/\/text-to-speech\/[^/]+/i.test(pathLower)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export type CustomEndpointFieldErrors = {
  baseUrl?: string;
  model?: string;
  voice?: string;
  first?: string;
};

/** Per-field validation for Custom API dialogs: accepts http:// or https:// on any host (localhost, LAN, remote),
 * allows an empty model ID for local/Azure/Meta/`/inference` endpoints, and allows an empty voice for providers with defaults. */
export function validateCustomEndpointFields(input: {
  baseUrl: string;
  model: string;
  voice?: string;
  requireVoice?: boolean;
}): CustomEndpointFieldErrors {
  const errors: CustomEndpointFieldErrors = {};
  const urlText = input.baseUrl.trim();
  if (!urlText) {
    errors.baseUrl = t('Enter a base URL.');
  } else {
    try {
      const parsed = new URL(urlText);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        errors.baseUrl = t('Enter a valid http:// or https:// URL.');
      }
    } catch {
      errors.baseUrl = t('Enter a valid http:// or https:// URL.');
    }
  }
  const modelOptional = isModelOptionalForUrl(urlText, Boolean(input.requireVoice));
  if (!modelOptional && !input.model.trim()) {
    errors.model = t('Enter a model ID.');
  }
  const voiceOptional = isVoiceOptionalForUrl(urlText);
  if (input.requireVoice && !voiceOptional && !input.voice?.trim()) {
    errors.voice = t('Enter a voice name.');
  }
  const first = errors.baseUrl ?? errors.model ?? errors.voice;
  if (first) errors.first = first;
  return errors;
}

/** Validates Custom API dialog inputs: accepts http:// or https:// on any host (localhost, LAN, remote). */
export function validateCustomEndpoint(input: {baseUrl: string; model: string; voice?: string; requireVoice?: boolean}): string | undefined {
  return validateCustomEndpointFields(input).first;
}

const REGION_SHORT: Readonly<Record<string, string>> = {
  US: 'US',
  GB: 'UK',
  UK: 'UK',
  AU: 'AU',
  CA: 'CA',
  IN: 'IN',
  IE: 'IE',
  BR: 'BR',
  PT: 'PT',
  ES: 'ES',
  MX: 'MX',
  CN: 'CN',
  TW: 'TW',
};

/** Formats a voice option as `Name (Language, Region)` (e.g. `Heart (English, US)`), matching Aux's voice rows. */
export function formatVoiceLabel(voice: SpeechVoiceOption, displayLocale = 'en'): string {
  if (!voice.locale) return voice.name;
  const parts = voice.locale.replace('_', '-').split('-');
  const langCode = parts[0]?.toLowerCase() ?? '';
  const regionCode = parts[1]?.toUpperCase();
  let langName = langCode;
  try {
    const names = new Intl.DisplayNames([displayLocale], {type: 'language'});
    langName = names.of(langCode) ?? langCode;
  } catch {
    langName = langCode;
  }
  if (!langName) return voice.name;
  const regionLabel = regionCode ? (REGION_SHORT[regionCode] ?? regionCode) : '';
  return regionLabel ? `${voice.name} (${langName}, ${regionLabel})` : `${voice.name} (${langName})`;
}

/** Orders voices for the active engine with the user's preferred languages first, preserving Kokoro's curated order within each bucket. */
export function voicesForEngine(
  voices: readonly SpeechVoiceOption[],
  mode: TtsSpeechMode,
  preferredLanguages: readonly string[],
): SpeechVoiceOption[] {
  const engine = mode === 'local' ? 'kokoro' : 'macos-say';
  const filtered = voices.filter(v => v.engine === engine);
  const preferredOrder = preferredLanguages.map(baseLanguageOf).filter(Boolean);
  const rankFor = (locale: string): number => {
    const base = baseLanguageOf(locale);
    const idx = preferredOrder.indexOf(base);
    return idx >= 0 ? idx : preferredOrder.length;
  };
  return filtered
    .map((voice, idx) => ({voice, idx, rank: rankFor(voice.locale)}))
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    .map(item => item.voice);
}

/** Localized sample sentence spoken when the user presses Preview. */
export function previewSampleText(): string {
  return t('Aux is ready to read replies aloud at this speed.');
}

/** Quiet description for a detected local Whisper CLI or warm loopback whisper-server. */
export function localCliSttDescription(detected: string): string {
  if (detected === 'whisper-server') return t('Warm local server ({1})', detected);
  return t('Detected on this Mac ({1})', detected);
}

/** Short label for the active ready dictation engine shown in the composer's Dictation popover.
 * Never names an undownloaded model. */
export function activeDictationEngineLabel(status: DictationStatus | undefined): string {
  if (!status) return 'macOS';
  const {stt} = status.config;
  if (stt.mode === 'local') {
    const entry = status.catalog.stt.find(item => item.id === stt.modelId);
    if (status.runtime.installed && entry?.installed) return entry.shortName;
  }
  if (stt.mode === 'local-cli' && status.detectedCliStt) {
    return t('Local Whisper');
  }
  if (stt.mode === 'custom' && stt.custom.baseUrl.trim()) {
    return endpointHost(stt.custom.baseUrl) || t('Custom API');
  }
  return 'macOS';
}

/** Human-readable label for the active ready dictation engine in Settings rows.
 * Never names an undownloaded model. */
export function settingsDictationEngineLabel(status: DictationStatus): string {
  const {stt} = status.config;
  if (stt.mode === 'local') {
    const entry = status.catalog.stt.find(item => item.id === stt.modelId);
    if (status.runtime.installed && entry?.installed) return entry.shortName;
  }
  if (stt.mode === 'local-cli' && status.detectedCliStt) {
    return t('Local Whisper');
  }
  if (stt.mode === 'custom' && stt.custom.baseUrl.trim()) {
    return t('Custom API');
  }
  return t('Apple On-Device');
}
