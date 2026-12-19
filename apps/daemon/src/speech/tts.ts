// Local macOS/Apple Silicon neural TTS service (downloaded Kokoro-82M via sherpa-onnx,
// installed kokoro-tts/piper CLIs, and macOS `say` voices) plus Custom OpenAI-compatible
// API endpoints (with Keychain-stored API keys) and direct BYOK OpenAI/ElevenLabs synthesis.
import {existsSync, readdirSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {Bindings} from '../bindings.ts';
import {supervisedProcesses} from '../code/processes.ts';
import type {Daemon} from '../daemon.ts';
import {directLauncher, processEnv} from '../direct-launcher.ts';
import {DaemonError} from '../errors.ts';
import {capture} from '../launch.ts';
import {findKokoroVoice, KOKORO_VOICES, TTS_MODELS} from './catalog.ts';
import {
  buildCustomAudioAuthHeaders,
  buildVercelGatewayAudioHeaders,
  endpointHostOf,
  extractHttpErrorMessage,
  fetchWithTransientRetry,
  formatEndpointHttpError,
  isAzureOpenAiUrl,
  isDeepgramUrl,
  isElevenLabsUrl,
  isVercelAiGatewayUrl,
  readSpeechConfig,
  resolveOpenAiAudioUrl,
  resolveSpeechApiKey,
  type CustomTtsFormat,
} from './config.ts';
import {buildKokoroOovLexiconFile, expandTextForKokoro} from './lexicon.ts';
import {installedModelPaths, isRuntimeInstalled, runtimeBinaryPaths, speechRoot} from './models.ts';
import {estimateWordSpans, parseWavPcm, prepareForSpeech, type SpeechWord, type WordTimingSpan} from './preprocess.ts';

export type TtsEngine = 'auto' | 'kokoro' | 'piper' | 'macos-say' | 'custom' | 'openai' | 'elevenlabs';
export type TtsAudioMimeType = 'audio/wav' | 'audio/mpeg' | 'audio/ogg' | 'audio/aac' | 'audio/flac';

export interface VoiceInfo {
  id: string;
  name: string;
  locale: string;
  engine: Exclude<TtsEngine, 'auto'>;
  quality?: 'neural' | 'enhanced' | 'standard';
  featured?: boolean;
  gender?: 'female' | 'male';
}

export interface SynthesizeRequest {
  text: string;
  accountId?: number;
  fromWordIndex?: number;
  voice?: string;
  engine?: TtsEngine;
  modelId?: string;
  rate?: number;
  skipCodeBlocks?: boolean;
  readMath?: boolean;
  byok?: {
    provider: 'openai' | 'elevenlabs';
    apiKey: string;
    model?: string;
    voiceId?: string;
  };
}

export interface SynthesizeResult {
  engine: Exclude<TtsEngine, 'auto'>;
  modelId?: string;
  voice: string;
  mimeType: TtsAudioMimeType;
  audioBase64: string;
  durationMs: number;
  words: WordTimingSpan[];
  skippedCodeBlocks: number;
  spokenText: string;
}

export interface CustomTtsTestInput {
  baseUrl: string;
  apiKey?: string | undefined;
  model: string;
  voice: string;
  responseFormat: CustomTtsFormat;
  authHeader?: string | undefined;
  fetchImpl?: typeof fetch;
}

export interface CustomTtsTestResult {
  ok: boolean;
  latencyMs: number;
  mimeType?: TtsAudioMimeType;
  bytes?: number;
  audioBase64?: string;
  error?: string;
}

const SEARCH_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local', 'bin')];
const PIPER_MODEL_DIRS = [
  path.join(os.homedir(), 'Library', 'Application Support', 'Aux', 'piper'),
  path.join(os.homedir(), '.local', 'share', 'piper'),
];
const TTS_TIMEOUT_MS = 90_000;
const CUSTOM_TTS_TIMEOUT_MS = 30_000;
const PREFERRED_MACOS_VOICES = ['Zoe (Premium)', 'Ava (Premium)', 'Samantha (Enhanced)', 'Nicky', 'Samantha', 'Daniel', 'Alex'];
const KOKORO_VOICE_RE = /^[a-z]{2}_[a-z0-9_-]+$/i;

const FORMAT_MIME: Readonly<Record<CustomTtsFormat, TtsAudioMimeType>> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  opus: 'audio/ogg',
  aac: 'audio/aac',
  flac: 'audio/flac',
};

function sherpaThreadCount(): number {
  return Math.max(2, Math.min(8, Math.floor(os.cpus().length / 2) || 4));
}

function speechTempBase(daemon: Daemon): string {
  return path.join(speechRoot(daemon), '.tmp');
}

/** Discovers installed local Piper `.onnx` voice models (never advertises a nonexistent default). */
export function discoverPiperModels(extraDirs?: readonly string[]): {id: string; name: string; modelPath: string}[] {
  const found: {id: string; name: string; modelPath: string}[] = [];
  const seen = new Set<string>();
  const addModel = (modelPath: string) => {
    const resolved = path.resolve(modelPath);
    if (seen.has(resolved) || !existsSync(resolved) || !resolved.endsWith('.onnx')) return;
    seen.add(resolved);
    const stem = path.basename(resolved, '.onnx');
    found.push({id: `piper:${stem}`, name: `Piper ${stem}`, modelPath: resolved});
  };
  if (process.env.AUX_PIPER_MODEL) addModel(process.env.AUX_PIPER_MODEL);
  for (const dir of [...(extraDirs ?? []), ...PIPER_MODEL_DIRS]) {
    if (!existsSync(dir)) continue;
    try {
      for (const entry of readdirSync(dir)) {
        if (entry.endsWith('.onnx')) addModel(path.join(dir, entry));
      }
    } catch {
      // Unreadable model dir.
    }
  }
  return found;
}

/** Strips Kokoro/Piper voice IDs before invoking macOS `/usr/bin/say -v` during auto fallback. */
export function macOsVoiceOrDefault(voice: string | undefined): string | undefined {
  if (!voice) return undefined;
  const trimmed = voice.trim();
  if (!trimmed || KOKORO_VOICE_RE.test(trimmed) || trimmed.startsWith('piper:') || trimmed.endsWith('.onnx')) return undefined;
  return trimmed;
}

export function findBinary(names: readonly string[]): string | undefined {
  const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of [...new Set([...pathDirs, ...SEARCH_DIRS])]) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

/** Finds an installed downloaded Kokoro model (honoring `preferredModelId` first). */
export function findInstalledLocalTtsModel(daemon: Daemon, preferredModelId?: string) {
  if (!isRuntimeInstalled(daemon)) return undefined;
  if (preferredModelId) {
    const preferred = installedModelPaths(daemon, preferredModelId);
    if (preferred && preferred.spec.kind === 'tts') return preferred;
  }
  for (const spec of TTS_MODELS) {
    const found = installedModelPaths(daemon, spec.id);
    if (found) return found;
  }
  return undefined;
}

/** Parses `say -v '?'` output lines into structured macOS voices. */
export function parseMacOsVoices(stdout: string): VoiceInfo[] {
  const voices: VoiceInfo[] = [];
  for (const line of stdout.split('\n')) {
    const match = /^(.+?)\s+([a-z]{2,3}[_-][A-Z]{2})\s+#/.exec(line.trimEnd());
    if (!match) continue;
    const name = match[1]!.trim();
    const locale = match[2]!.replace('_', '-');
    const quality = /\(Premium\)|Siri/i.test(name) ? 'neural' : /\(Enhanced\)/i.test(name) ? 'enhanced' : 'standard';
    voices.push({id: name, name, locale, engine: 'macos-say', quality});
  }
  return voices;
}

// Voice enumeration can take several seconds when macOS first starts its speech
// services. Share that work and never make a failed probe the cached catalog.
const macVoices = new WeakMap<Daemon, {at: number; voices: VoiceInfo[]; reading?: Promise<VoiceInfo[]>}>();

async function readMacVoices(daemon: Daemon): Promise<VoiceInfo[]> {
  let catalog = macVoices.get(daemon);
  if (!catalog) {
    catalog = {at: 0, voices: []};
    macVoices.set(daemon, catalog);
  }
  if (catalog.voices.length && Date.now() - catalog.at < 60_000) return catalog.voices;
  if (catalog.reading) return catalog.reading;
  const timeoutMs = catalog.voices.length ? 5_000 : 15_000;
  catalog.reading = capture(daemon, '/usr/bin/say', ['-v', '?'], {timeoutMs}).then(result => {
    const voices = result.exitCode === 0 ? parseMacOsVoices(result.stdout) : [];
    if (voices.length) {
      catalog.voices = voices;
      catalog.at = Date.now();
    }
    return catalog.voices;
  }, () => catalog.voices).finally(() => { delete catalog.reading; });
  return catalog.reading;
}

export async function listLocalTtsEngines(daemon: Daemon): Promise<{
  engines: Exclude<TtsEngine, 'auto' | 'custom' | 'openai' | 'elevenlabs'>[];
  voices: VoiceInfo[];
  defaultVoice: string;
}> {
  const engines: Exclude<TtsEngine, 'auto' | 'custom' | 'openai' | 'elevenlabs'>[] = [];
  const voices: VoiceInfo[] = [];

  const installedKokoro = findInstalledLocalTtsModel(daemon);
  if (installedKokoro) {
    engines.push('kokoro');
    for (const voice of KOKORO_VOICES) {
      voices.push({
        id: voice.id,
        name: voice.name,
        locale: voice.locale,
        engine: 'kokoro',
        quality: 'neural',
        gender: voice.gender,
        ...(voice.featured ? {featured: true} : {}),
      });
    }
  }
  if (existsSync('/usr/bin/say')) {
    engines.push('macos-say');
    voices.push(...await readMacVoices(daemon));
  }

  const macPreferred = PREFERRED_MACOS_VOICES.find(name => voices.some(v => v.engine === 'macos-say' && v.id === name));
  const defaultVoice =
    engines[0] === 'kokoro' ? 'af_heart'
    : macPreferred ?? voices.find(v => v.locale.startsWith('en'))?.id ?? voices[0]?.id ?? 'Samantha';

  return {engines, voices, defaultVoice};
}

/** Converts ElevenLabs character alignment arrays into word-level timing spans. */
export function alignmentCharsToWords(
  words: readonly SpeechWord[],
  alignment: {characters: string[]; character_start_times_seconds: number[]; character_end_times_seconds: number[]},
): WordTimingSpan[] {
  const joined = alignment.characters.join('');
  const spans: WordTimingSpan[] = [];
  let searchFrom = 0;
  for (const word of words) {
    const idx = joined.indexOf(word.text, searchFrom);
    if (idx < 0) continue;
    const endIdx = Math.min(alignment.character_end_times_seconds.length - 1, idx + word.text.length - 1);
    const startSec = alignment.character_start_times_seconds[idx] ?? 0;
    const endSec = alignment.character_end_times_seconds[endIdx] ?? startSec + 0.1;
    spans.push({
      index: word.index,
      word: word.text,
      startOffset: word.startOffset,
      endOffset: word.endOffset,
      startMs: Math.round(startSec * 1000),
      endMs: Math.max(Math.round(startSec * 1000) + 20, Math.round(endSec * 1000)),
    });
    searchFrom = idx + word.text.length;
  }
  return spans;
}

async function synthesizeWithSherpaKokoro(
  daemon: Daemon,
  installed: NonNullable<ReturnType<typeof findInstalledLocalTtsModel>>,
  spokenText: string,
  words: readonly SpeechWord[],
  voice: string | undefined,
  rate: number,
): Promise<{audio: Buffer; voice: string; modelId: string; durationMs: number; spans: WordTimingSpan[]}> {
  if (installed.spec.files.kind !== 'kokoro') {
    throw new DaemonError('INTERNAL_SERVER_ERROR', `Model ${installed.spec.id} is not a Kokoro TTS model.`);
  }
  const {ttsBin} = runtimeBinaryPaths(daemon);
  const tempBase = speechTempBase(daemon);
  await mkdir(tempBase, {recursive: true});
  const dir = await mkdtemp(path.join(tempBase, 'aux-kokoro-'));
  const wavPath = path.join(dir, 'speech.wav');
  const voiceSpec = findKokoroVoice(voice) ?? findKokoroVoice('af_heart')!;
  const clampedRate = Math.min(2.0, Math.max(0.5, rate));
  // sherpa-onnx `--kokoro-length-scale`: Larger -> slower, Smaller -> faster.
  const lengthScale = (1 / clampedRate).toFixed(3);
  const expandedText = expandTextForKokoro(spokenText);

  try {
    // Pick the English lexicon matching the voice's region so US voices aren't overwritten by GB pronunciations.
    const preferredEnglishLexicon = voiceSpec.locale === 'en-GB' ? 'lexicon-gb-en.txt' : 'lexicon-us-en.txt';
    const candidateLexicons = [preferredEnglishLexicon, ...(voiceSpec.locale.startsWith('zh') ? ['lexicon-zh.txt'] : [])];
    const baseLexicons = candidateLexicons
      .map(file => path.join(installed.dir, file))
      .filter(file => existsSync(file));
    const fallbackLexicons = baseLexicons.length > 0
      ? baseLexicons
      : installed.spec.files.lexicons.map(file => path.join(installed.dir, file)).filter(file => existsSync(file));
    const oovLexicon = await buildKokoroOovLexiconFile(expandedText, fallbackLexicons, dir);
    const lexiconArg = [...fallbackLexicons, ...(oovLexicon ? [oovLexicon] : [])].join(',');
    const kokoroLangMap: Record<string, string> = {
      'es-ES': 'es',
      'fr-FR': 'fr',
      'hi-IN': 'hi',
      'it-IT': 'it',
      'pt-BR': 'pt-br',
    };
    const kokoroLang = kokoroLangMap[voiceSpec.locale];

    const args = [
      `--kokoro-model=${path.join(installed.dir, installed.spec.files.model)}`,
      `--kokoro-voices=${path.join(installed.dir, installed.spec.files.voices)}`,
      `--kokoro-tokens=${path.join(installed.dir, installed.spec.files.tokens)}`,
      ...(kokoroLang ? [`--kokoro-lang=${kokoroLang}`] : []),
      ...(lexiconArg ? [`--kokoro-lexicon=${lexiconArg}`] : []),
      `--kokoro-length-scale=${lengthScale}`,
      `--sid=${voiceSpec.sid}`,
      `--num-threads=${sherpaThreadCount()}`,
      `--output-filename=${wavPath}`,
      expandedText,
    ];
    const res = await capture(daemon, ttsBin, args, {timeoutMs: TTS_TIMEOUT_MS});
    if (res.exitCode !== 0 || !existsSync(wavPath)) {
      throw new DaemonError('INTERNAL_SERVER_ERROR', res.stderr.trim() || 'Kokoro synthesis failed.');
    }
    const audio = await readFile(wavPath);
    const parsed = parseWavPcm(audio);
    const durationMs = parsed?.durationMs ?? Math.round((words.length * 360) / clampedRate);
    const spans = estimateWordSpans(words, durationMs, parsed?.pcm, parsed?.sampleRate);
    return {audio, voice: voiceSpec.id, modelId: installed.spec.id, durationMs, spans};
  } finally {
    await rm(dir, {recursive: true, force: true}).catch(() => {});
  }
}

async function synthesizeWithMacSay(
  daemon: Daemon,
  spokenText: string,
  words: readonly SpeechWord[],
  voice: string | undefined,
  rate: number,
): Promise<{audio: Buffer; voice: string; durationMs: number; spans: WordTimingSpan[]}> {
  if (!existsSync('/usr/bin/say')) throw new DaemonError('PRECONDITION_FAILED', 'macOS speech synthesis is unavailable on this machine.');
  await mkdir(daemon.config.cacheHome, {recursive: true});
  const dir = await mkdtemp(path.join(daemon.config.cacheHome, 'aux-tts-'));
  const inputPath = path.join(dir, 'input.txt');
  const wavPath = path.join(dir, 'speech.wav');
  try {
    await writeFile(inputPath, spokenText, 'utf8');
    // Standard macOS `say` rate is ~175-185 WPM at 1.0x; scale cleanly with caller rate (0.5..2.5).
    const wpm = Math.round(185 * Math.min(2.5, Math.max(0.5, rate)));
    const args = ['-f', inputPath, '-o', wavPath, '--data-format=LEI16@22050', '-r', String(wpm)];
    if (voice) args.push('-v', voice);
    const res = await capture(daemon, '/usr/bin/say', args, {timeoutMs: TTS_TIMEOUT_MS});
    if (res.exitCode !== 0 || !existsSync(wavPath)) {
      throw new DaemonError('INTERNAL_SERVER_ERROR', res.stderr.trim() || 'macOS speech synthesis failed.');
    }
    const audio = await readFile(wavPath);
    const parsed = parseWavPcm(audio);
    const durationMs = parsed?.durationMs ?? Math.round((words.length / (wpm / 60)) * 1000);
    const spans = estimateWordSpans(words, durationMs, parsed?.pcm, parsed?.sampleRate);
    return {audio, voice: voice || 'Samantha', durationMs, spans};
  } finally {
    await rm(dir, {recursive: true, force: true}).catch(() => {});
  }
}

async function synthesizeWithKokoroCli(
  daemon: Daemon,
  bin: string,
  spokenText: string,
  words: readonly SpeechWord[],
  voice: string | undefined,
  rate: number,
): Promise<{audio: Buffer; voice: string; durationMs: number; spans: WordTimingSpan[]}> {
  await mkdir(daemon.config.cacheHome, {recursive: true});
  const dir = await mkdtemp(path.join(daemon.config.cacheHome, 'aux-tts-'));
  const inputPath = path.join(dir, 'input.txt');
  const wavPath = path.join(dir, 'speech.wav');
  const chosenVoice = voice || 'af_heart';
  try {
    await writeFile(inputPath, spokenText, 'utf8');
    const args = [inputPath, wavPath, '--voice', chosenVoice, '--speed', String(Math.min(2.0, Math.max(0.5, rate)))];
    const res = await capture(daemon, bin, args, {timeoutMs: TTS_TIMEOUT_MS});
    if (res.exitCode !== 0 || !existsSync(wavPath)) {
      throw new DaemonError('INTERNAL_SERVER_ERROR', res.stderr.trim() || 'Kokoro synthesis failed.');
    }
    const audio = await readFile(wavPath);
    const parsed = parseWavPcm(audio);
    const durationMs = parsed?.durationMs ?? Math.round((words.length * 360) / Math.max(0.5, rate));
    const spans = estimateWordSpans(words, durationMs, parsed?.pcm, parsed?.sampleRate);
    return {audio, voice: chosenVoice, durationMs, spans};
  } finally {
    await rm(dir, {recursive: true, force: true}).catch(() => {});
  }
}

async function synthesizeWithPiper(
  daemon: Daemon,
  bin: string,
  model: {id: string; modelPath: string},
  spokenText: string,
  words: readonly SpeechWord[],
  rate: number,
): Promise<{audio: Buffer; voice: string; durationMs: number; spans: WordTimingSpan[]}> {
  await mkdir(daemon.config.cacheHome, {recursive: true});
  const dir = await mkdtemp(path.join(daemon.config.cacheHome, 'aux-tts-'));
  const wavPath = path.join(dir, 'speech.wav');
  const clampedRate = Math.min(2.0, Math.max(0.5, rate));
  try {
    const args = ['--model', model.modelPath, '--output_file', wavPath, '--length_scale', (1 / clampedRate).toFixed(3)];
    const processes = supervisedProcesses(daemon.launcher ?? directLauncher);
    const res = await processes.capture(bin, args, {cwd: dir, env: processEnv(), timeoutMs: TTS_TIMEOUT_MS, input: `${spokenText}\n`});
    if (res.exitCode !== 0 || !existsSync(wavPath)) {
      throw new DaemonError('INTERNAL_SERVER_ERROR', res.stderr.trim() || 'Piper synthesis failed.');
    }
    const audio = await readFile(wavPath);
    const parsed = parseWavPcm(audio);
    const durationMs = parsed?.durationMs ?? Math.round((words.length * 360) / clampedRate);
    const spans = estimateWordSpans(words, durationMs, parsed?.pcm, parsed?.sampleRate);
    return {audio, voice: model.id, durationMs, spans};
  } finally {
    await rm(dir, {recursive: true, force: true}).catch(() => {});
  }
}

function mimeFromContentType(contentType: string | undefined): TtsAudioMimeType | undefined {
  if (!contentType) return undefined;
  if (contentType === 'audio/wav' || contentType === 'audio/wave' || contentType === 'audio/x-wav') return 'audio/wav';
  if (contentType === 'audio/mpeg' || contentType === 'audio/mp3') return 'audio/mpeg';
  if (contentType === 'audio/ogg' || contentType === 'audio/opus') return 'audio/ogg';
  if (contentType === 'audio/aac' || contentType === 'audio/x-aac' || contentType === 'audio/mp4') return 'audio/aac';
  if (contentType === 'audio/flac' || contentType === 'audio/x-flac') return 'audio/flac';
  return undefined;
}

function sniffAudioMimeType(audio: Buffer): TtsAudioMimeType | undefined {
  if (audio.length >= 12 && audio.subarray(0, 4).toString('ascii') === 'RIFF' && audio.subarray(8, 12).toString('ascii') === 'WAVE') {
    return 'audio/wav';
  }
  if (audio.length >= 4 && audio.subarray(0, 4).toString('ascii') === 'OggS') return 'audio/ogg';
  if (audio.length >= 4 && audio.subarray(0, 4).toString('ascii') === 'fLaC') return 'audio/flac';
  if (audio.length >= 3 && audio.subarray(0, 3).toString('ascii') === 'ID3') return 'audio/mpeg';
  if (audio.length >= 2 && audio[0] === 0xff) {
    const second = audio[1]!;
    if ((second & 0xf6) === 0xf0) return 'audio/aac';
    if ((second & 0xe0) === 0xe0) return 'audio/mpeg';
  }
  return undefined;
}

async function decodeCustomTtsAudio(
  response: Response,
  fallbackFormat: CustomTtsFormat,
  requestUrl: string,
): Promise<{audio: Buffer; mimeType: TtsAudioMimeType}> {
  const rawContentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  const headerMime = mimeFromContentType(rawContentType);

  if (rawContentType === 'application/json') {
    const rawText = await response.text();
    let payload: {audio?: unknown; audio_base64?: unknown} | undefined;
    try {
      payload = JSON.parse(rawText) as {audio?: unknown; audio_base64?: unknown};
    } catch {
      throw new DaemonError('BAD_GATEWAY', `Custom TTS endpoint (${endpointHostOf(requestUrl)}) returned invalid JSON.`);
    }
    const rawAudio = typeof payload?.audio === 'string'
      ? payload.audio.trim()
      : typeof payload?.audio_base64 === 'string'
        ? payload.audio_base64.trim()
        : '';
    if (!rawAudio) {
      const upstream = extractHttpErrorMessage(rawText);
      throw new DaemonError(
        'BAD_GATEWAY',
        upstream ? `${endpointHostOf(requestUrl)}: ${upstream}` : 'Custom TTS endpoint returned empty audio.',
      );
    }
    let dataUriMime: TtsAudioMimeType | undefined;
    let base64 = rawAudio;
    const dataUri = /^data:([^;,]+);base64,(.+)$/i.exec(rawAudio);
    if (dataUri) {
      dataUriMime = mimeFromContentType(dataUri[1]?.trim().toLowerCase());
      base64 = dataUri[2]!;
    }
    const audio = Buffer.from(base64, 'base64');
    if (audio.length === 0) {
      throw new DaemonError('BAD_GATEWAY', 'Custom TTS endpoint returned empty audio.');
    }
    return {
      audio,
      mimeType: dataUriMime ?? sniffAudioMimeType(audio) ?? FORMAT_MIME[fallbackFormat],
    };
  }

  if (rawContentType?.startsWith('text/') || rawContentType === 'application/xml' || rawContentType === 'text/xml') {
    const rawText = await response.text().catch(() => '');
    const upstream = extractHttpErrorMessage(rawText);
    throw new DaemonError(
      'BAD_GATEWAY',
      upstream
        ? `${endpointHostOf(requestUrl)} returned non-audio response: ${upstream}`
        : `${endpointHostOf(requestUrl)} returned non-audio response (${rawContentType}).`,
    );
  }

  const audio = Buffer.from(await response.arrayBuffer());
  if (audio.length === 0) {
    throw new DaemonError('BAD_GATEWAY', 'Custom TTS endpoint returned empty audio.');
  }
  return {
    audio,
    mimeType: headerMime ?? sniffAudioMimeType(audio) ?? FORMAT_MIME[fallbackFormat],
  };
}

async function synthesizeWithCustomOpenAi(
  spokenText: string,
  words: readonly SpeechWord[],
  config: {
    baseUrl: string;
    apiKey?: string | undefined;
    model: string;
    voice: string;
    responseFormat: CustomTtsFormat;
    authHeader?: string | undefined;
    fetchImpl?: typeof fetch;
  },
  rate: number,
): Promise<{audio: Buffer; voice: string; mimeType: TtsAudioMimeType; durationMs: number; spans: WordTimingSpan[]}> {
  const endpoint = resolveOpenAiAudioUrl(config.baseUrl, '/audio/speech');
  const trimmedVoice = config.voice.trim();
  const trimmedModel = config.model.trim();
  const format = config.responseFormat || 'mp3';
  const authHeaders = buildCustomAudioAuthHeaders(endpoint, config.apiKey, config.authHeader);

  let requestUrl = endpoint;
  let headers: Record<string, string> = {'Content-Type': 'application/json', ...authHeaders};
  let body: string;
  let reportedVoice = trimmedVoice;

  if (isVercelAiGatewayUrl(endpoint)) {
    const model = trimmedModel || 'openai/tts-1';
    headers = buildVercelGatewayAudioHeaders(endpoint, 'speech', model, config.apiKey, config.authHeader);
    const speed = Math.abs(rate - 1) >= 0.01 ? Math.min(4, Math.max(0.25, rate)) : undefined;
    body = JSON.stringify({
      text: spokenText,
      outputFormat: format,
      ...(trimmedVoice ? {voice: trimmedVoice} : {}),
      ...(speed !== undefined ? {speed} : {}),
    });
    reportedVoice = trimmedVoice || model;
  } else if (isDeepgramUrl(endpoint)) {
    const url = new URL(endpoint);
    if (trimmedModel && !url.searchParams.has('model')) url.searchParams.set('model', trimmedModel);
    requestUrl = url.toString();
    body = JSON.stringify({text: spokenText});
    reportedVoice = trimmedVoice || trimmedModel || 'deepgram';
  } else if (isElevenLabsUrl(endpoint)) {
    const url = new URL(endpoint);
    const embeddedVoice = /\/text-to-speech\/([^/]+)/i.exec(url.pathname)?.[1];
    const voiceId = trimmedVoice || (embeddedVoice ? decodeURIComponent(embeddedVoice) : '21m00Tcm4TlvDq8ikWAM');
    if (url.pathname.replace(/\/+$/, '').toLowerCase().endsWith('/text-to-speech')) {
      url.pathname = `${url.pathname.replace(/\/+$/, '')}/${encodeURIComponent(voiceId)}`;
    }
    requestUrl = url.toString();
    body = JSON.stringify({
      text: spokenText,
      model_id: trimmedModel || 'eleven_flash_v2_5',
    });
    reportedVoice = voiceId;
  } else {
    const isAzure = isAzureOpenAiUrl(endpoint);
    const model = trimmedModel || (isAzure ? '' : 'gpt-4o-mini-tts');
    const voice = trimmedVoice || 'alloy';
    body = JSON.stringify({
      ...(model ? {model} : {}),
      voice,
      input: spokenText,
      response_format: format,
      speed: Math.min(4, Math.max(0.25, rate)),
    });
    reportedVoice = voice;
  }

  const response = await fetchWithTransientRetry(
    requestUrl,
    () => ({
      method: 'POST',
      headers,
      body,
    }),
    {
      timeoutMs: CUSTOM_TTS_TIMEOUT_MS,
      ...(config.fetchImpl ? {fetchImpl: config.fetchImpl} : {}),
    },
  );

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new DaemonError('BAD_GATEWAY', formatEndpointHttpError(response.status, requestUrl, detail));
  }

  const {audio, mimeType} = await decodeCustomTtsAudio(response, format, requestUrl);
  const parsed = mimeType === 'audio/wav' ? parseWavPcm(audio) : undefined;
  const durationMs = parsed?.durationMs ?? Math.round((words.length * 360) / Math.max(0.5, rate));
  const spans = estimateWordSpans(words, durationMs, parsed?.pcm, parsed?.sampleRate);
  return {audio, voice: reportedVoice, mimeType, durationMs, spans};
}

/** Tests a custom OpenAI-compatible TTS endpoint with a short phrase and returns latency + playable sample audio. */
export async function testCustomTtsEndpoint(input: CustomTtsTestInput): Promise<CustomTtsTestResult> {
  const started = performance.now();
  try {
    const prepared = prepareForSpeech('Aux voice connection verified.');
    const res = await synthesizeWithCustomOpenAi(prepared.spokenText, prepared.words, {
      baseUrl: input.baseUrl,
      apiKey: input.apiKey,
      model: input.model,
      voice: input.voice,
      responseFormat: input.responseFormat,
      ...(input.authHeader ? {authHeader: input.authHeader} : {}),
      ...(input.fetchImpl ? {fetchImpl: input.fetchImpl} : {}),
    }, 1);
    return {
      ok: true,
      latencyMs: Math.round(performance.now() - started),
      mimeType: res.mimeType,
      bytes: res.audio.length,
      audioBase64: res.audio.toString('base64'),
    };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Math.round(performance.now() - started),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function synthesizeWithByokOpenAi(
  spokenText: string,
  words: readonly SpeechWord[],
  byok: NonNullable<SynthesizeRequest['byok']>,
  rate: number,
): Promise<{audio: Buffer; voice: string; mimeType: 'audio/wav'; durationMs: number; spans: WordTimingSpan[]}> {
  const res = await synthesizeWithCustomOpenAi(spokenText, words, {
    baseUrl: 'https://api.openai.com/v1',
    apiKey: byok.apiKey,
    model: byok.model || 'gpt-4o-mini-tts',
    voice: byok.voiceId || 'alloy',
    responseFormat: 'wav',
  }, rate);
  return {...res, mimeType: 'audio/wav'};
}

async function synthesizeWithByokElevenLabs(
  spokenText: string,
  words: readonly SpeechWord[],
  byok: NonNullable<SynthesizeRequest['byok']>,
): Promise<{audio: Buffer; voice: string; mimeType: 'audio/mpeg'; durationMs: number; spans: WordTimingSpan[]}> {
  const voiceId = byok.voiceId || '21m00Tcm4TlvDq8ikWAM';
  const response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/with-timestamps`, {
    method: 'POST',
    headers: {
      'xi-api-key': byok.apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      text: spokenText,
      model_id: byok.model || 'eleven_turbo_v2_5',
    }),
  });
  if (!response.ok) {
    throw new DaemonError('BAD_GATEWAY', `ElevenLabs TTS failed (${response.status}).`);
  }
  const payload = await response.json() as {
    audio_base64: string;
    alignment?: {characters: string[]; character_start_times_seconds: number[]; character_end_times_seconds: number[]};
  };
  const audio = Buffer.from(payload.audio_base64, 'base64');
  const spans = payload.alignment ? alignmentCharsToWords(words, payload.alignment) : [];
  const durationMs = spans.at(-1)?.endMs ?? Math.round(words.length * 360);
  const finalSpans = spans.length ? spans : estimateWordSpans(words, durationMs);
  return {audio, voice: voiceId, mimeType: 'audio/mpeg', durationMs, spans: finalSpans};
}

export interface SynthesizeOptions {
  bindings?: Bindings;
  fetchImpl?: typeof fetch;
}

/** Synthesizes markdown/plain text to audio with word-level alignment spans. */
export async function synthesizeSpeech(
  daemon: Daemon,
  request: SynthesizeRequest,
  options: SynthesizeOptions = {},
): Promise<SynthesizeResult> {
  const saved = readSpeechConfig(daemon, request.accountId);
  const prepared = prepareForSpeech(request.text, {
    skipCodeBlocks: request.skipCodeBlocks ?? saved.tts.skipCodeBlocks,
    readMath: request.readMath ?? true,
  });
  const startWord = Math.max(0, Math.min(request.fromWordIndex ?? 0, prepared.words.length));
  const sliceWords = prepared.words.slice(startWord);
  if (!sliceWords.length) {
    throw new DaemonError('BAD_REQUEST', 'Nothing speakable in the selected passage.');
  }
  const spokenText = sliceWords.map(w => w.text).join(' ');
  const rate = request.rate ?? saved.tts.rate ?? 1;
  const requested = request.engine ?? 'auto';
  const requestedVoice = request.voice ?? (saved.tts.voice || undefined);

  if (requested === 'openai' || (request.byok?.provider === 'openai' && requested === 'auto')) {
    if (!request.byok?.apiKey) throw new DaemonError('BAD_REQUEST', 'OpenAI API key is required for OpenAI TTS.');
    const res = await synthesizeWithByokOpenAi(spokenText, sliceWords, request.byok, rate);
    return {engine: 'openai', voice: res.voice, mimeType: res.mimeType, audioBase64: res.audio.toString('base64'), durationMs: res.durationMs, words: res.spans, skippedCodeBlocks: prepared.skippedCodeBlocks, spokenText};
  }
  if (requested === 'elevenlabs' || (request.byok?.provider === 'elevenlabs' && requested === 'auto')) {
    if (!request.byok?.apiKey) throw new DaemonError('BAD_REQUEST', 'ElevenLabs API key is required for ElevenLabs TTS.');
    const res = await synthesizeWithByokElevenLabs(spokenText, sliceWords, request.byok);
    return {engine: 'elevenlabs', voice: res.voice, mimeType: res.mimeType, audioBase64: res.audio.toString('base64'), durationMs: res.durationMs, words: res.spans, skippedCodeBlocks: prepared.skippedCodeBlocks, spokenText};
  }

  // Custom OpenAI-compatible API endpoint (when explicitly requested or active in config).
  if (requested === 'custom' || (requested === 'auto' && saved.tts.mode === 'custom' && saved.tts.custom.baseUrl)) {
    const baseUrl = saved.tts.custom.baseUrl;
    if (!baseUrl) throw new DaemonError('PRECONDITION_FAILED', 'Configure a Custom TTS base URL in Settings › Voice.');
    const apiKey = await resolveSpeechApiKey(daemon, options.bindings, 'tts', request.accountId, {endpointUrl: baseUrl});
    const res = await synthesizeWithCustomOpenAi(spokenText, sliceWords, {
      baseUrl,
      apiKey,
      model: saved.tts.custom.model,
      voice: request.voice ?? saved.tts.custom.voice,
      responseFormat: saved.tts.custom.responseFormat,
      ...(saved.tts.custom.authHeader ? {authHeader: saved.tts.custom.authHeader} : {}),
      ...(options.fetchImpl ? {fetchImpl: options.fetchImpl} : {}),
    }, rate);
    return {engine: 'custom', modelId: saved.tts.custom.model, voice: res.voice, mimeType: res.mimeType, audioBase64: res.audio.toString('base64'), durationMs: res.durationMs, words: res.spans, skippedCodeBlocks: prepared.skippedCodeBlocks, spokenText};
  }

  // Explicit macOS system voice mode (unless caller explicitly requested kokoro or piper).
  const prefersMacOnly = requested === 'macos-say' || (requested === 'auto' && saved.tts.mode === 'system' && (!requestedVoice || (!KOKORO_VOICE_RE.test(requestedVoice) && !requestedVoice.startsWith('piper:'))));
  if (!prefersMacOnly && (requested === 'auto' || requested === 'kokoro')) {
    const installedKokoro = findInstalledLocalTtsModel(daemon, request.modelId ?? saved.tts.modelId);
    if (installedKokoro && (requested === 'kokoro' || !requestedVoice || KOKORO_VOICE_RE.test(requestedVoice))) {
      try {
        const res = await synthesizeWithSherpaKokoro(daemon, installedKokoro, spokenText, sliceWords, requestedVoice, rate);
        return {engine: 'kokoro', modelId: res.modelId, voice: res.voice, mimeType: 'audio/wav', audioBase64: res.audio.toString('base64'), durationMs: res.durationMs, words: res.spans, skippedCodeBlocks: prepared.skippedCodeBlocks, spokenText};
      } catch (error) {
        if (requested === 'kokoro') throw error;
      }
    }
    const kokoroBin = findBinary(['kokoro-tts', 'kokoro']);
    if (kokoroBin && (requested === 'kokoro' || !requestedVoice || KOKORO_VOICE_RE.test(requestedVoice))) {
      try {
        const res = await synthesizeWithKokoroCli(daemon, kokoroBin, spokenText, sliceWords, requestedVoice, rate);
        return {engine: 'kokoro', voice: res.voice, mimeType: 'audio/wav', audioBase64: res.audio.toString('base64'), durationMs: res.durationMs, words: res.spans, skippedCodeBlocks: prepared.skippedCodeBlocks, spokenText};
      } catch (error) {
        if (requested === 'kokoro') throw error;
      }
    }
    if (requested === 'kokoro') {
      throw new DaemonError('PRECONDITION_FAILED', 'Download Kokoro 82M in Settings › Voice to use neural speech.');
    }
  }

  if (!prefersMacOnly && (requested === 'auto' || requested === 'piper')) {
    const piperBin = findBinary(['piper']);
    const piperModels = piperBin ? discoverPiperModels() : [];
    const chosenPiperModel = requestedVoice
      ? piperModels.find(m => m.id === requestedVoice || m.modelPath === requestedVoice)
      : piperModels[0];
    if (requested === 'piper' && (!piperBin || !chosenPiperModel)) {
      throw new DaemonError('PRECONDITION_FAILED', 'Piper TTS requires both the piper binary and a local .onnx voice model.');
    }
    if (piperBin && chosenPiperModel && (requested === 'piper' || !requestedVoice || requestedVoice.startsWith('piper:') || requestedVoice.endsWith('.onnx'))) {
      try {
        const res = await synthesizeWithPiper(daemon, piperBin, chosenPiperModel, spokenText, sliceWords, rate);
        return {engine: 'piper', voice: res.voice, mimeType: 'audio/wav', audioBase64: res.audio.toString('base64'), durationMs: res.durationMs, words: res.spans, skippedCodeBlocks: prepared.skippedCodeBlocks, spokenText};
      } catch (error) {
        if (requested === 'piper') throw error;
      }
    }
  }

  const macVoice = macOsVoiceOrDefault(requestedVoice);
  const res = await synthesizeWithMacSay(daemon, spokenText, sliceWords, macVoice, rate);
  return {engine: 'macos-say', voice: res.voice, mimeType: 'audio/wav', audioBase64: res.audio.toString('base64'), durationMs: res.durationMs, words: res.spans, skippedCodeBlocks: prepared.skippedCodeBlocks, spokenText};
}
