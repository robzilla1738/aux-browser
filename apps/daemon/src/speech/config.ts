// Per-account persistent Voice & Transcription configuration (non-secret fields only).
// API keys for custom TTS and STT endpoints are stored strictly in Aux's Keychain-backed
// credential store under `service:speech-tts` and `service:speech-stt` — never in speech.json or logs.
import {mkdirSync, readFileSync, renameSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {DaemonError} from '../errors.ts';
import {holdsReference} from '../secret-references.ts';

export type TtsSpeechMode = 'local' | 'system' | 'custom';
export type SttSpeechMode = 'local' | 'local-cli' | 'system' | 'custom';
export type CustomTtsFormat = 'mp3' | 'wav' | 'opus' | 'aac' | 'flac';

export interface CustomTtsConfig {
  baseUrl: string;
  model: string;
  voice: string;
  responseFormat: CustomTtsFormat;
  authHeader?: string;
}

export interface CustomSttConfig {
  baseUrl: string;
  model: string;
  language: string;
  authHeader?: string;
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
    custom: CustomTtsConfig;
  };
  stt: {
    mode: SttSpeechMode;
    modelId: string;
    language: string;
    stripFillers: boolean;
    applyCorrections: boolean;
    selectionRevision: number;
    custom: CustomSttConfig;
  };
}

export interface SpeechConfigPatch {
  tts?: {
    mode?: TtsSpeechMode;
    modelId?: string;
    voice?: string;
    rate?: number;
    skipCodeBlocks?: boolean;
    custom?: Partial<CustomTtsConfig>;
  };
  stt?: {
    mode?: SttSpeechMode;
    modelId?: string;
    language?: string;
    stripFillers?: boolean;
    applyCorrections?: boolean;
    custom?: Partial<CustomSttConfig>;
  };
}

export interface SpeechCredentialStatus {
  ttsHasKey: boolean;
  ttsKeyIsReference: boolean;
  sttHasKey: boolean;
  sttKeyIsReference: boolean;
}

/** Keychain-backed credential IDs (`models/rules.ts` hides `service:` keys from the LLM Models inventory). */
export const SPEECH_TTS_CREDENTIAL_ID = 'service:speech-tts';
export const SPEECH_STT_CREDENTIAL_ID = 'service:speech-stt';

export const DEFAULT_SPEECH_CONFIG: SpeechConfig = {
  version: 1,
  tts: {
    mode: 'system',
    modelId: 'kokoro-v1-int8',
    voice: '',
    rate: 1,
    skipCodeBlocks: true,
    selectionRevision: 0,
    custom: {
      baseUrl: '',
      model: 'gpt-4o-mini-tts',
      voice: 'alloy',
      responseFormat: 'mp3',
    },
  },
  stt: {
    mode: 'system',
    modelId: 'parakeet-tdt-0.6b-v3',
    language: '',
    stripFillers: true,
    applyCorrections: true,
    selectionRevision: 0,
    custom: {
      baseUrl: '',
      model: 'whisper-1',
      language: '',
    },
  },
};

const TTS_MODES = new Set<TtsSpeechMode>(['local', 'system', 'custom']);
const STT_MODES = new Set<SttSpeechMode>(['local', 'local-cli', 'system', 'custom']);
const TTS_FORMATS = new Set<CustomTtsFormat>(['mp3', 'wav', 'opus', 'aac', 'flac']);

function cleanTtsMode(value: unknown, fallback: TtsSpeechMode): TtsSpeechMode {
  return typeof value === 'string' && TTS_MODES.has(value as TtsSpeechMode) ? (value as TtsSpeechMode) : fallback;
}

function cleanSttMode(value: unknown, fallback: SttSpeechMode): SttSpeechMode {
  return typeof value === 'string' && STT_MODES.has(value as SttSpeechMode) ? (value as SttSpeechMode) : fallback;
}

function cleanFormat(value: unknown, fallback: CustomTtsFormat): CustomTtsFormat {
  return typeof value === 'string' && TTS_FORMATS.has(value as CustomTtsFormat) ? (value as CustomTtsFormat) : fallback;
}

function cleanString(value: unknown, fallback: string, maxLen = 512): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLen) : fallback;
}

function cleanRev(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

export function normalizeSpeechConfig(raw: unknown): SpeechConfig {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawTts = input.tts && typeof input.tts === 'object' ? (input.tts as Record<string, unknown>) : {};
  const rawTtsCustom = rawTts.custom && typeof rawTts.custom === 'object' ? (rawTts.custom as Record<string, unknown>) : {};
  const rawStt = input.stt && typeof input.stt === 'object' ? (input.stt as Record<string, unknown>) : {};
  const rawSttCustom = rawStt.custom && typeof rawStt.custom === 'object' ? (rawStt.custom as Record<string, unknown>) : {};

  const rateNum = typeof rawTts.rate === 'number' && Number.isFinite(rawTts.rate)
    ? Math.min(2.5, Math.max(0.5, rawTts.rate))
    : DEFAULT_SPEECH_CONFIG.tts.rate;

  const ttsAuthHeader = cleanString(rawTtsCustom.authHeader, '', 128);
  const sttAuthHeader = cleanString(rawSttCustom.authHeader, '', 128);
  const ttsCustomModel = rawTtsCustom.model === undefined
    ? DEFAULT_SPEECH_CONFIG.tts.custom.model
    : cleanString(rawTtsCustom.model, '', 128);
  const ttsCustomVoice = rawTtsCustom.voice === undefined
    ? DEFAULT_SPEECH_CONFIG.tts.custom.voice
    : cleanString(rawTtsCustom.voice, '', 128);
  const sttCustomModel = rawSttCustom.model === undefined
    ? DEFAULT_SPEECH_CONFIG.stt.custom.model
    : cleanString(rawSttCustom.model, '', 128);

  return {
    version: 1,
    tts: {
      mode: cleanTtsMode(rawTts.mode, DEFAULT_SPEECH_CONFIG.tts.mode),
      modelId: cleanString(rawTts.modelId, DEFAULT_SPEECH_CONFIG.tts.modelId, 128) || DEFAULT_SPEECH_CONFIG.tts.modelId,
      voice: cleanString(rawTts.voice, DEFAULT_SPEECH_CONFIG.tts.voice, 128),
      rate: rateNum,
      skipCodeBlocks: typeof rawTts.skipCodeBlocks === 'boolean' ? rawTts.skipCodeBlocks : DEFAULT_SPEECH_CONFIG.tts.skipCodeBlocks,
      selectionRevision: cleanRev(rawTts.selectionRevision),
      custom: {
        baseUrl: cleanString(rawTtsCustom.baseUrl, DEFAULT_SPEECH_CONFIG.tts.custom.baseUrl, 1024),
        model: ttsCustomModel,
        voice: ttsCustomVoice,
        responseFormat: cleanFormat(rawTtsCustom.responseFormat, DEFAULT_SPEECH_CONFIG.tts.custom.responseFormat),
        ...(ttsAuthHeader ? {authHeader: ttsAuthHeader} : {}),
      },
    },
    stt: {
      mode: cleanSttMode(rawStt.mode, DEFAULT_SPEECH_CONFIG.stt.mode),
      modelId: cleanString(rawStt.modelId, DEFAULT_SPEECH_CONFIG.stt.modelId, 128) || DEFAULT_SPEECH_CONFIG.stt.modelId,
      language: cleanString(rawStt.language, DEFAULT_SPEECH_CONFIG.stt.language, 16),
      stripFillers: typeof rawStt.stripFillers === 'boolean' ? rawStt.stripFillers : DEFAULT_SPEECH_CONFIG.stt.stripFillers,
      applyCorrections: typeof rawStt.applyCorrections === 'boolean' ? rawStt.applyCorrections : DEFAULT_SPEECH_CONFIG.stt.applyCorrections,
      selectionRevision: cleanRev(rawStt.selectionRevision),
      custom: {
        baseUrl: cleanString(rawSttCustom.baseUrl, DEFAULT_SPEECH_CONFIG.stt.custom.baseUrl, 1024),
        model: sttCustomModel,
        language: cleanString(rawSttCustom.language, DEFAULT_SPEECH_CONFIG.stt.custom.language, 16),
        ...(sttAuthHeader ? {authHeader: sttAuthHeader} : {}),
      },
    },
  };
}

export function resolveAccountId(daemon: Daemon, accountId?: number): number {
  if (typeof accountId === 'number' && Number.isInteger(accountId) && accountId >= 0) return accountId;
  const current = daemon.data?.accounts?.getCurrentAccountId?.();
  if (typeof current === 'number' && Number.isInteger(current) && current >= 0) return current;
  const ids = daemon.data?.accounts?.allAccountIds?.();
  return ids && ids.length > 0 ? ids[0]! : 0;
}

function configPathFor(daemon: Daemon, accountId: number): string {
  if (daemon.data?.paths?.accountRoot) {
    return path.join(daemon.data.paths.accountRoot(accountId), 'speech.json');
  }
  const base = daemon.config.controlHome || daemon.config.cacheHome;
  return path.join(base, `speech-${accountId}.json`);
}

interface CachedSpeechConfig {
  file: string;
  mtimeNs: bigint | null;
  size: bigint;
  ino: bigint;
  config: SpeechConfig;
}

const speechConfigCache = new WeakMap<Daemon, Map<number, CachedSpeechConfig>>();

function cloneSpeechConfig(cfg: SpeechConfig): SpeechConfig {
  return {
    version: 1,
    tts: {...cfg.tts, custom: {...cfg.tts.custom}},
    stt: {...cfg.stt, custom: {...cfg.stt.custom}},
  };
}

function statConfigFile(file: string): {mtimeNs: bigint | null; size: bigint; ino: bigint} {
  try {
    const stat = statSync(file, {bigint: true});
    return {mtimeNs: stat.mtimeNs, size: stat.size, ino: stat.ino};
  } catch {
    return {mtimeNs: null, size: 0n, ino: 0n};
  }
}

function accountConfigCache(daemon: Daemon): Map<number, CachedSpeechConfig> {
  let map = speechConfigCache.get(daemon);
  if (!map) {
    map = new Map();
    speechConfigCache.set(daemon, map);
  }
  return map;
}

export function readSpeechConfig(daemon: Daemon, accountId?: number): SpeechConfig {
  const id = resolveAccountId(daemon, accountId);
  const file = configPathFor(daemon, id);
  const map = accountConfigCache(daemon);
  const stat = statConfigFile(file);
  const cached = map.get(id);
  if (
    cached
    && cached.file === file
    && cached.mtimeNs === stat.mtimeNs
    && cached.size === stat.size
    && cached.ino === stat.ino
  ) {
    return cloneSpeechConfig(cached.config);
  }
  let config: SpeechConfig;
  if (stat.mtimeNs === null) {
    config = DEFAULT_SPEECH_CONFIG;
  } else {
    try {
      config = normalizeSpeechConfig(JSON.parse(readFileSync(file, 'utf8')));
    } catch {
      config = DEFAULT_SPEECH_CONFIG;
    }
  }
  map.set(id, {file, ...stat, config});
  return cloneSpeechConfig(config);
}

export function writeSpeechConfig(daemon: Daemon, next: SpeechConfig, accountId?: number): SpeechConfig {
  const id = resolveAccountId(daemon, accountId);
  const file = configPathFor(daemon, id);
  const clean = normalizeSpeechConfig(next);
  const map = accountConfigCache(daemon);
  map.delete(id);
  const persist = () => {
    mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
    const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, `${JSON.stringify(clean, null, 2)}\n`, {mode: 0o600});
    renameSync(tmp, file);
  };
  if (daemon.boundary) daemon.boundary.sync(persist);
  else persist();
  map.set(id, {file, ...statConfigFile(file), config: clean});
  return cloneSpeechConfig(clean);
}

export function patchSpeechConfig(
  daemon: Daemon,
  patch: SpeechConfigPatch,
  accountId?: number,
  options: {bumpSelectionRevision?: boolean} = {},
): SpeechConfig {
  const current = readSpeechConfig(daemon, accountId);
  const bump = options.bumpSelectionRevision !== false;
  const ttsEngineChanged = bump && patch.tts !== undefined && (
    (patch.tts.mode !== undefined && patch.tts.mode !== current.tts.mode)
    || (patch.tts.modelId !== undefined && patch.tts.modelId !== current.tts.modelId)
  );
  const sttEngineChanged = bump && patch.stt !== undefined && (
    (patch.stt.mode !== undefined && patch.stt.mode !== current.stt.mode)
    || (patch.stt.modelId !== undefined && patch.stt.modelId !== current.stt.modelId)
  );
  const merged: SpeechConfig = {
    version: 1,
    tts: {
      ...current.tts,
      ...(patch.tts ?? {}),
      selectionRevision: current.tts.selectionRevision + (ttsEngineChanged ? 1 : 0),
      custom: {
        ...current.tts.custom,
        ...(patch.tts?.custom ?? {}),
      },
    },
    stt: {
      ...current.stt,
      ...(patch.stt ?? {}),
      selectionRevision: current.stt.selectionRevision + (sttEngineChanged ? 1 : 0),
      custom: {
        ...current.stt.custom,
        ...(patch.stt?.custom ?? {}),
      },
    },
  };
  return writeSpeechConfig(daemon, merged, accountId);
}

const EXPLICIT_STT_ENDINGS = [
  '/audio/transcriptions',
  '/transcription-model',
  '/asr/transcribe',
  '/inference',
  '/transcribe',
  '/transcriptions',
  '/asr',
  '/listen',
  '/speech-to-text',
  '/stt',
];
const EXPLICIT_TTS_ENDINGS = [
  '/audio/speech',
  '/speech-model',
  '/with-timestamps',
  '/speak',
  '/tts',
  '/text-to-speech',
  '/synthesize',
  '/speech',
];
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const VERCEL_AI_GATEWAY_PROTOCOL_VERSION = '0.0.1';

export function isVercelAiGatewayUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const cleanPath = parsed.pathname.replace(/\/+$/, '').toLowerCase();
    return host === 'ai-gateway.vercel.sh'
      || host.endsWith('.ai-gateway.vercel.sh')
      || cleanPath.endsWith('/speech-model')
      || cleanPath.endsWith('/transcription-model');
  } catch {
    return false;
  }
}

export function vercelGatewaySpecVersion(endpointUrl: string): '3' | '4' {
  try {
    return /\/v3\/ai(?:\/|$)/i.test(new URL(endpointUrl).pathname) ? '3' : '4';
  } catch {
    return '4';
  }
}

export function isMetaAsrUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const cleanPath = parsed.pathname.replace(/\/+$/, '').toLowerCase();
    return host === 'api.meta.ai' || host.endsWith('.meta.ai') || cleanPath.endsWith('/asr/transcribe');
  } catch {
    return false;
  }
}

export function isElevenLabsUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === 'api.elevenlabs.io' || host.endsWith('.elevenlabs.io');
  } catch {
    return false;
  }
}

export function isDeepgramUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const cleanPath = parsed.pathname.replace(/\/+$/, '').toLowerCase();
    return host === 'api.deepgram.com' || host.endsWith('.deepgram.com') || cleanPath.endsWith('/listen') || cleanPath.endsWith('/speak');
  } catch {
    return false;
  }
}

export function isAzureOpenAiUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host.endsWith('.openai.azure.com') || host.endsWith('.cognitiveservices.azure.com');
  } catch {
    return false;
  }
}

/** Maps exact official HTTPS provider origins to their built-in Settings › Models credential IDs
 * so users who already connected Vercel AI Gateway, Meta, OpenAI, or Groq don't have to re-enter the same key. */
export function connectedProviderForAudioUrl(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return undefined;
    const host = parsed.hostname.toLowerCase();
    if (host === 'ai-gateway.vercel.sh') return 'vercel-ai-gateway';
    if (host === 'api.meta.ai') return 'meta';
    if (host === 'api.openai.com') return 'openai';
    if (host === 'api.groq.com') return 'groq';
    return undefined;
  } catch {
    return undefined;
  }
}

/** Normalizes BCP-47 region tags (`en-US`, `pt_BR`) to ISO-639 base codes (`en`, `pt`) for providers that reject regions. */
export function normalizeIsoLanguageCode(language: string | undefined): string | undefined {
  const trimmed = language?.trim();
  if (!trimmed) return undefined;
  const match = /^([a-z]{2,3})[-_][a-z0-9]+$/i.exec(trimmed);
  return match ? match[1]!.toLowerCase() : trimmed;
}

/** Resolves a custom speech endpoint URL from a user-provided base URL (accepting `http:` or `https:`,
 * any host including localhost/LAN/remote, routing Vercel AI Gateway to `/v4/ai/{transcription,speech}-model`,
 * Meta Model API to `/v1/asr/transcribe`, ElevenLabs to `/v1/{speech-to-text,text-to-speech}`, Deepgram to
 * `/v1/{listen,speak}`, auto-inserting `/v1` on bare origins/Groq `/openai`, and preserving explicit full endpoint paths). */
export function resolveOpenAiAudioUrl(rawBaseUrl: string, suffix: '/audio/speech' | '/audio/transcriptions'): string {
  const trimmed = rawBaseUrl.trim();
  if (!trimmed) throw new DaemonError('BAD_REQUEST', 'Custom endpoint URL is required.');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DaemonError('BAD_REQUEST', 'Enter a valid http:// or https:// URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DaemonError('BAD_REQUEST', 'Custom endpoint URL must use http:// or https://.');
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const lowerPath = cleanPath.toLowerCase();
  const host = parsed.hostname.toLowerCase();
  const isStt = suffix === '/audio/transcriptions';

  // Vercel AI Gateway uses /v4/ai/transcription-model and /v4/ai/speech-model (not /v1/audio/*).
  if (host === 'ai-gateway.vercel.sh' || host.endsWith('.ai-gateway.vercel.sh')) {
    const modelSegment = isStt ? '/transcription-model' : '/speech-model';
    if (lowerPath.endsWith(modelSegment)) {
      parsed.pathname = cleanPath;
      return parsed.toString();
    }
    if (/^\/v\d+\/ai$/i.test(cleanPath)) {
      parsed.pathname = `${cleanPath}${modelSegment}`;
      return parsed.toString();
    }
    parsed.pathname = `/v4/ai${modelSegment}`;
    return parsed.toString();
  }

  // Meta Model API (Muse Voice Transcribe) uses /v1/asr/transcribe.
  if (isStt && (host === 'api.meta.ai' || host.endsWith('.meta.ai'))) {
    if (lowerPath.endsWith('/asr/transcribe')) {
      parsed.pathname = cleanPath;
      return parsed.toString();
    }
    if (lowerPath === '' || lowerPath === '/v1' || lowerPath === '/v1/asr' || lowerPath === '/v1/audio' || lowerPath === '/v1/audio/transcriptions') {
      parsed.pathname = '/v1/asr/transcribe';
      return parsed.toString();
    }
  }

  // ElevenLabs uses /v1/speech-to-text and /v1/text-to-speech/{voice_id}.
  if (host === 'api.elevenlabs.io' || host.endsWith('.elevenlabs.io')) {
    if (isStt) {
      if (lowerPath === '' || lowerPath === '/v1' || lowerPath === '/v1/audio' || lowerPath === '/v1/audio/transcriptions') {
        parsed.pathname = '/v1/speech-to-text';
        return parsed.toString();
      }
    } else if (lowerPath.includes('/text-to-speech/')) {
      parsed.pathname = cleanPath;
      return parsed.toString();
    } else if (lowerPath === '' || lowerPath === '/v1' || lowerPath === '/v1/audio' || lowerPath === '/v1/audio/speech' || lowerPath === '/v1/text-to-speech') {
      parsed.pathname = '/v1/text-to-speech';
      return parsed.toString();
    }
  }

  // Preserve explicit full endpoint paths (including query strings like Azure api-version or Deepgram params).
  const explicitEndings = isStt ? EXPLICIT_STT_ENDINGS : EXPLICIT_TTS_ENDINGS;
  if (explicitEndings.some(ending => lowerPath.endsWith(ending)) || (!isStt && lowerPath.includes('/text-to-speech/'))) {
    parsed.pathname = cleanPath;
    return parsed.toString();
  }

  // Deepgram base URLs resolve directly to /v1/listen (STT) or /v1/speak (TTS).
  if (host === 'api.deepgram.com' || host.endsWith('.deepgram.com')) {
    if (lowerPath === '' || lowerPath === '/v1') {
      parsed.pathname = isStt ? '/v1/listen' : '/v1/speak';
      return parsed.toString();
    }
  }

  // Azure OpenAI deployment URLs append /audio/transcriptions or /audio/speech directly (no /v1 segment).
  if (/\/openai\/deployments\/[^/]+$/i.test(cleanPath) || (isAzureOpenAiUrl(trimmed) && lowerPath.includes('/deployments/'))) {
    parsed.pathname = `${cleanPath}${suffix}`;
    return parsed.toString();
  }

  // Partial `/audio` prefix (e.g. `.../v1/audio`) -> avoid doubling `/audio/audio/...`.
  if (lowerPath.endsWith('/audio')) {
    parsed.pathname = `${cleanPath}${isStt ? '/transcriptions' : '/speech'}`;
    return parsed.toString();
  }

  // Already versioned (e.g. /v1, /api/v1, /openai/v1) -> append suffix directly.
  if (/\/v\d+$/i.test(cleanPath)) {
    parsed.pathname = `${cleanPath}${suffix}`;
    return parsed.toString();
  }

  // Bare origin (https://api.openai.com, http://127.0.0.1:8000) or Groq /openai prefix -> insert /v1.
  if (cleanPath === '' || lowerPath === '/openai') {
    parsed.pathname = `${cleanPath}/v1${suffix}`;
    return parsed.toString();
  }

  parsed.pathname = `${cleanPath}${suffix}`;
  return parsed.toString();
}

/** Builds protocol + authentication headers required by Vercel AI Gateway's v3/v4 audio endpoints. */
export function buildVercelGatewayAudioHeaders(
  endpointUrl: string,
  kind: 'speech' | 'transcription',
  modelId: string,
  apiKey?: string | undefined,
  explicitAuthHeader?: string | undefined,
): Record<string, string> {
  const authHeaders = buildCustomAudioAuthHeaders(endpointUrl, apiKey, explicitAuthHeader);
  const specHeader = kind === 'speech'
    ? 'ai-speech-model-specification-version'
    : 'ai-transcription-model-specification-version';
  return {
    'Content-Type': 'application/json',
    'ai-gateway-protocol-version': VERCEL_AI_GATEWAY_PROTOCOL_VERSION,
    [specHeader]: vercelGatewaySpecVersion(endpointUrl),
    'ai-model-id': modelId,
    ...(apiKey?.trim() && !explicitAuthHeader?.trim() ? {'ai-gateway-auth-method': 'api-key'} : {}),
    ...authHeaders,
  };
}

/** Builds provider-appropriate authentication headers for a custom speech endpoint.
 * Honors explicit `authHeader` overrides (e.g. `"api-key"`, `"x-api-key"`, `"Authorization: Token"`),
 * else infers Azure (`api-key`), Deepgram (`Authorization: Token`), ElevenLabs (`xi-api-key`), or Bearer. */
export function buildCustomAudioAuthHeaders(
  endpointUrl: string,
  apiKey?: string | undefined,
  explicitAuthHeader?: string | undefined,
): Record<string, string> {
  const key = apiKey?.trim();
  if (!key) return {};

  const override = explicitAuthHeader?.trim();
  if (override) {
    const colon = override.indexOf(':');
    if (colon > 0) {
      const headerName = override.slice(0, colon).trim();
      const prefix = override.slice(colon + 1).trim();
      if (HTTP_HEADER_NAME_RE.test(headerName)) {
        const value = prefix && !key.toLowerCase().startsWith(`${prefix.toLowerCase()} `)
          ? `${prefix} ${key}`
          : key;
        return {[headerName]: value};
      }
    } else if (/^(?:bearer|token)$/i.test(override)) {
      const scheme = override[0]!.toUpperCase() + override.slice(1).toLowerCase();
      return {Authorization: key.toLowerCase().startsWith(`${scheme.toLowerCase()} `) ? key : `${scheme} ${key}`};
    } else if (HTTP_HEADER_NAME_RE.test(override)) {
      return {[override]: key};
    }
  }

  if (isAzureOpenAiUrl(endpointUrl)) {
    return {'api-key': key};
  }
  if (isDeepgramUrl(endpointUrl)) {
    return {Authorization: /^(?:token|bearer)\s+/i.test(key) ? key : `Token ${key}`};
  }
  if (isElevenLabsUrl(endpointUrl)) {
    return {'xi-api-key': key};
  }
  return {Authorization: /^bearer\s+/i.test(key) ? key : `Bearer ${key}`};
}

export function endpointHostOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).host;
  } catch {
    return rawUrl.trim();
  }
}

/** Extracts a clean human-readable message from JSON or plain-text upstream HTTP error bodies. */
export function extractHttpErrorMessage(rawBody?: string): string {
  const trimmed = (rawBody ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        error?: {message?: unknown; detail?: unknown} | string;
        detail?: {message?: unknown} | string;
        message?: unknown;
        err_msg?: unknown;
      };
      const candidate =
        (parsed.error && typeof parsed.error === 'object' && typeof parsed.error.message === 'string' && parsed.error.message)
        || (parsed.error && typeof parsed.error === 'object' && typeof parsed.error.detail === 'string' && parsed.error.detail)
        || (typeof parsed.error === 'string' && parsed.error)
        || (parsed.detail && typeof parsed.detail === 'object' && typeof parsed.detail.message === 'string' && parsed.detail.message)
        || (typeof parsed.detail === 'string' && parsed.detail)
        || (typeof parsed.message === 'string' && parsed.message)
        || (typeof parsed.err_msg === 'string' && parsed.err_msg)
        || '';
      if (candidate.trim()) return candidate.replace(/\s+/g, ' ').trim().slice(0, 200);
    } catch {
      // Fall through to cleaned raw text.
    }
  }
  return trimmed.replace(/\s+/g, ' ').trim().slice(0, 200);
}

export function formatEndpointHttpError(status: number, url: string, rawBody?: string): string {
  const host = endpointHostOf(url);
  if (status === 401 || status === 403) {
    return `${status} from ${host}: the key was refused.`;
  }
  if (status === 404) {
    return `404 from ${host}: endpoint or model was not found.`;
  }
  if (status === 429) {
    return `429 from ${host}: rate limit reached.`;
  }
  const detail = extractHttpErrorMessage(rawBody);
  return detail ? `${status} from ${host}: ${detail}` : `${status} from ${host}.`;
}

const TRANSIENT_HTTP_STATUSES = new Set([502, 503, 504]);
const RETRY_DELAY_MS = 350;

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise(resolve => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, {once: true});
  });
}

/** Executes an HTTP request with a per-attempt timeout and at most one safe retry on transient
 * socket/network failures or HTTP 502/503/504 responses, strictly honoring caller `AbortSignal`. */
export async function fetchWithTransientRetry(
  url: string,
  initFactory: () => Omit<RequestInit, 'signal'>,
  options: {fetchImpl?: typeof fetch; timeoutMs: number; signal?: AbortSignal},
): Promise<Response> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, options.timeoutMs);
    timer.unref();
    try {
      const response = await fetchFn(url, {
        ...initFactory(),
        signal: options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal,
      });
      if (attempt === 0 && TRANSIENT_HTTP_STATUSES.has(response.status) && !options.signal?.aborted) {
        await response.body?.cancel().catch(() => {});
        await sleepWithAbort(RETRY_DELAY_MS, options.signal);
        continue;
      }
      return response;
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (attempt === 0 && !timedOut) {
        await sleepWithAbort(RETRY_DELAY_MS, options.signal);
        continue;
      }
      const host = endpointHostOf(url);
      const reason = timedOut || (error instanceof Error && error.name === 'AbortError')
        ? 'request timed out'
        : 'could not connect';
      throw new DaemonError('BAD_GATEWAY', `Could not reach ${host}: ${reason}.`);
    } finally {
      clearTimeout(timer);
    }
  }
  throw new DaemonError('BAD_GATEWAY', `Could not reach ${endpointHostOf(url)}: could not connect.`);
}

export function speechCredentialId(target: 'tts' | 'stt'): string {
  return target === 'tts' ? SPEECH_TTS_CREDENTIAL_ID : SPEECH_STT_CREDENTIAL_ID;
}

export interface SpeechCredentialManager {
  credentials: {
    get(id: string): {type?: string; key?: string} | undefined;
    setAsync(id: string, credential: {type: 'api_key'; key: string}): Promise<unknown>;
    removeAsync(id: string): Promise<unknown>;
  };
  getApiKeyForProvider(providerId: string): Promise<string | undefined>;
}

const speechBindingsByDaemon = new WeakMap<Daemon, Bindings>();
const speechManagerByDaemon = new WeakMap<Daemon, (accountId: number) => SpeechCredentialManager>();

/** Associates a daemon with its Bindings so background callers (such as inbound channel voice notes)
 * can resolve Keychain-backed speech credentials without threading Bindings through every boundary. */
export function registerSpeechBindings(daemon: Daemon, bindings: Bindings): void {
  speechBindingsByDaemon.set(daemon, bindings);
}

/** Registers a direct credential manager lookup for a daemon (used by isolated tests without bundling `models.ts`). */
export function registerSpeechCredentialManager(
  daemon: Daemon,
  lookup: (accountId: number) => SpeechCredentialManager,
): void {
  speechManagerByDaemon.set(daemon, lookup);
}

async function loadSpeechCredentialManager(
  daemon: Daemon,
  bindings: Bindings | undefined,
  accountId: number,
): Promise<SpeechCredentialManager | undefined> {
  const override = speechManagerByDaemon.get(daemon);
  if (override) return override(accountId);
  const resolvedBindings = bindings ?? speechBindingsByDaemon.get(daemon);
  if (!resolvedBindings) return undefined;
  const {modelManagers} = await import('../namespaces/models.ts');
  return (await modelManagers(daemon, resolvedBindings))(accountId);
}

/** Reads Keychain-backed credential presence (never returns raw key material). */
export async function getSpeechCredentialStatus(
  daemon: Daemon,
  bindings: Bindings | undefined,
  accountId?: number,
): Promise<SpeechCredentialStatus> {
  const id = resolveAccountId(daemon, accountId);
  const manager = await loadSpeechCredentialManager(daemon, bindings, id);
  if (!manager) {
    return {ttsHasKey: false, ttsKeyIsReference: false, sttHasKey: false, sttKeyIsReference: false};
  }
  const ttsCred = manager.credentials.get(SPEECH_TTS_CREDENTIAL_ID);
  const sttCred = manager.credentials.get(SPEECH_STT_CREDENTIAL_ID);
  const ttsRaw = ttsCred?.type === 'api_key' ? ttsCred.key : '';
  const sttRaw = sttCred?.type === 'api_key' ? sttCred.key : '';
  return {
    ttsHasKey: Boolean(ttsRaw),
    ttsKeyIsReference: Boolean(ttsRaw) && holdsReference(ttsRaw),
    sttHasKey: Boolean(sttRaw),
    sttKeyIsReference: Boolean(sttRaw) && holdsReference(sttRaw),
  };
}

/** Resolves a connected Models provider API key for an exact official HTTPS audio host (Vercel, Meta, OpenAI, Groq). */
export async function resolveConnectedSpeechProviderApiKey(
  daemon: Daemon,
  bindings: Bindings | undefined,
  endpointUrl: string | undefined,
  accountId?: number,
): Promise<string | undefined> {
  const providerId = endpointUrl ? connectedProviderForAudioUrl(endpointUrl) : undefined;
  if (!providerId) return undefined;
  const id = resolveAccountId(daemon, accountId);
  const manager = await loadSpeechCredentialManager(daemon, bindings, id);
  if (!manager) return undefined;
  const key = await manager.getApiKeyForProvider(providerId);
  return key?.trim() || undefined;
}

/** Resolves the secret API key for custom TTS or STT from Aux's Keychain credential store (including `op://` refs),
 * falling back to the matching connected Settings › Models key for exact official HTTPS hosts when no speech key is saved. */
export async function resolveSpeechApiKey(
  daemon: Daemon,
  bindings: Bindings | undefined,
  target: 'tts' | 'stt',
  accountId?: number,
  options: {endpointUrl?: string} = {},
): Promise<string | undefined> {
  const id = resolveAccountId(daemon, accountId);
  const manager = await loadSpeechCredentialManager(daemon, bindings, id);
  if (!manager) return undefined;
  const dedicated = await manager.getApiKeyForProvider(speechCredentialId(target));
  if (dedicated?.trim()) return dedicated;
  const url = options.endpointUrl ?? readSpeechConfig(daemon, id)[target].custom.baseUrl;
  const providerId = url ? connectedProviderForAudioUrl(url) : undefined;
  if (!providerId) return undefined;
  const connected = await manager.getApiKeyForProvider(providerId);
  return connected?.trim() || undefined;
}

/** Saves or clears a custom speech endpoint API key in Aux's Keychain credential store. */
export async function saveSpeechApiKey(
  daemon: Daemon,
  bindings: Bindings,
  target: 'tts' | 'stt',
  apiKey: string | null,
  accountId?: number,
): Promise<SpeechCredentialStatus> {
  const id = resolveAccountId(daemon, accountId);
  const manager = await loadSpeechCredentialManager(daemon, bindings, id);
  if (!manager) {
    return {ttsHasKey: false, ttsKeyIsReference: false, sttHasKey: false, sttKeyIsReference: false};
  }
  const credId = speechCredentialId(target);
  const trimmed = apiKey?.trim() ?? '';
  if (trimmed) {
    await manager.credentials.setAsync(credId, {type: 'api_key', key: trimmed});
  } else {
    await manager.credentials.removeAsync(credId);
  }
  return getSpeechCredentialStatus(daemon, bindings, id);
}
