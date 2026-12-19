// Local & custom speech-to-text pipeline: PCM VAD silence trimming, downloaded on-device
// Parakeet TDT 0.6B v3 & Whisper Large v3 Turbo / Base / Tiny via sherpa-onnx, Custom OpenAI-compatible
// API endpoints (with Keychain-stored API keys), optional CLI Whisper/MLX-Whisper, filler-word stripping,
// spoken self-correction handling ("scratch that"), and microphone priority ranking.
import {randomBytes} from 'node:crypto';
import {mkdir, mkdtemp, readFile, rm, unlink, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {directLauncher, processEnv} from '../direct-launcher.ts';
import {DaemonError} from '../errors.ts';
import {type Captured} from '../launch.ts';
import {STT_MODELS} from './catalog.ts';
import {
  buildCustomAudioAuthHeaders,
  buildVercelGatewayAudioHeaders,
  fetchWithTransientRetry,
  formatEndpointHttpError,
  isAzureOpenAiUrl,
  isDeepgramUrl,
  isElevenLabsUrl,
  isMetaAsrUrl,
  isVercelAiGatewayUrl,
  normalizeIsoLanguageCode,
  readSpeechConfig,
  resolveOpenAiAudioUrl,
  resolveSpeechApiKey,
} from './config.ts';
import {installedModelPaths, isRuntimeInstalled, runtimeBinaryPaths, speechRoot} from './models.ts';
import {encodeWavPcm, parseWavPcm} from './preprocess.ts';
import {findBinary} from './tts.ts';
import {
  findInstalledGgmlWhisperModel,
  isWhisperServerRecentlyHealthy,
  transcribePcmWithWarmSherpa,
  tryTranscribeWithLoopbackWhisper,
} from './warm-stt.ts';

export type SttEngine =
  | 'sherpa-parakeet'
  | 'sherpa-whisper'
  | 'custom'
  | 'whisper-server'
  | 'mlx-whisper'
  | 'whisper-cli'
  | 'whisper'
  | 'macos-native';

export interface VadOptions {
  frameMs?: number;
  energyThreshold?: number;
  minSpeechMs?: number;
  padMs?: number;
}

export interface VadResult {
  pcm: Int16Array;
  trimmedStartMs: number;
  trimmedEndMs: number;
  speechRatio: number;
  voicedMs: number;
  hadSpeech: boolean;
}

/** Removes steady microphone DC bias from varying PCM signals without zeroing synthetic constant buffers. */
export function removeDcOffset(pcm: Int16Array): Int16Array {
  if (pcm.length < 2) return pcm;
  let sum = 0;
  let min = 32767;
  let max = -32768;
  for (let i = 0; i < pcm.length; i++) {
    const s = pcm[i]!;
    sum += s;
    if (s < min) min = s;
    if (s > max) max = s;
  }
  if (min === max) return pcm;
  const mean = sum / pcm.length;
  // Skip copy when DC offset is already negligible (< ~0.001 full scale).
  if (Math.abs(mean) < 32) return pcm;
  const out = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    const centered = Math.round(pcm[i]! - mean);
    out[i] = centered > 32767 ? 32767 : centered < -32768 ? -32768 : centered;
  }
  return out;
}

/** Gently normalizes quiet speech toward Whisper/Parakeet's ideal level (-20 dBFS RMS) while capping gain
 * at +18 dB and preventing clipping. Leaves healthy-level clips and synthetic constant buffers untouched. */
export function normalizeSpeechPcm(pcm: Int16Array): Int16Array {
  if (pcm.length === 0) return pcm;
  let sumSq = 0;
  let peak = 0;
  let min = 32767;
  let max = -32768;
  for (let i = 0; i < pcm.length; i++) {
    const s = pcm[i]!;
    if (s < min) min = s;
    if (s > max) max = s;
    const abs = Math.abs(s);
    if (abs > peak) peak = abs;
    const norm = s / 32768;
    sumSq += norm * norm;
  }
  if (peak === 0 || min === max) return pcm;
  const rms = Math.sqrt(sumSq / pcm.length);
  if (rms < 1e-4) return pcm;
  const targetRms = 0.1;
  const maxPeak = 0.85 * 32767;
  const gain = Math.min(8.0, targetRms / rms, maxPeak / peak);
  if (gain <= 1.25) return pcm;
  const out = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    const scaled = Math.round(pcm[i]! * gain);
    out[i] = scaled > 32767 ? 32767 : scaled < -32768 ? -32768 : scaled;
  }
  return out;
}

/** Frame-based adaptive-noise-floor energy + zero-crossing Voice Activity Detection trimming leading and trailing
 * silence. Removes DC offset, adapts to quiet MacBook/AirPods mics (down to 0.003 RMS) while rejecting steady room
 * noise, and keeps a natural speech pad on both ends. */
export function trimSilencePcm(pcm: Int16Array, sampleRate: number, options: VadOptions = {}): VadResult {
  const frameMs = options.frameMs ?? 20;
  const minSpeechMs = options.minSpeechMs ?? 80;
  const padMs = options.padMs ?? 200;

  const centered = removeDcOffset(pcm);
  const frameSamples = Math.max(1, Math.floor((sampleRate * frameMs) / 1000));
  const frameCount = Math.floor(centered.length / frameSamples);
  if (frameCount === 0) {
    return {pcm: new Int16Array(0), trimmedStartMs: 0, trimmedEndMs: 0, speechRatio: 0, voicedMs: 0, hadSpeech: false};
  }

  const frameRms = new Float64Array(frameCount);
  const frameZcr = new Float64Array(frameCount);
  for (let f = 0; f < frameCount; f++) {
    const start = f * frameSamples;
    let sumSq = 0;
    let crossings = 0;
    let prev = centered[start]!;
    for (let s = 0; s < frameSamples; s++) {
      const sample = centered[start + s]!;
      const norm = sample / 32768;
      sumSq += norm * norm;
      if ((sample >= 0) !== (prev >= 0)) crossings++;
      prev = sample;
    }
    frameRms[f] = Math.sqrt(sumSq / frameSamples);
    frameZcr[f] = crossings / frameSamples;
  }

  let threshold: number;
  if (options.energyThreshold !== undefined) {
    threshold = options.energyThreshold;
  } else {
    const sorted = Float64Array.from(frameRms).sort();
    const p10 = sorted[Math.floor((frameCount - 1) * 0.1)]!;
    // Quiet rooms lower threshold to 0.003 (preserving soft MacBook/AirPods speech);
    // noisy environments scale above the 10th-percentile floor, capped at 0.012.
    threshold = Math.max(0.003, Math.min(0.012, p10 * 2.4));
  }

  const voiced: boolean[] = new Array(frameCount);
  let voicedCount = 0;
  for (let f = 0; f < frameCount; f++) {
    const active = frameRms[f]! >= threshold && frameZcr[f]! < 0.45;
    voiced[f] = active;
    if (active) voicedCount++;
  }

  const minFrames = Math.max(1, Math.ceil(minSpeechMs / frameMs));
  let first = -1;
  let last = -1;
  let run = 0;
  let runStart = 0;
  for (let f = 0; f < frameCount; f++) {
    if (voiced[f]) {
      if (run === 0) runStart = f;
      run++;
      if (run >= minFrames) {
        if (first < 0) first = runStart;
        last = f;
      }
    } else if (f + 1 < frameCount && voiced[f + 1] && run > 0) {
      run++;
    } else {
      run = 0;
    }
  }

  const voicedMs = voicedCount * frameMs;
  if (first < 0 || last < 0) {
    return {
      pcm: new Int16Array(0),
      trimmedStartMs: Math.round((centered.length / sampleRate) * 1000),
      trimmedEndMs: 0,
      speechRatio: voicedCount / frameCount,
      voicedMs,
      hadSpeech: false,
    };
  }

  const padFrames = Math.ceil(padMs / frameMs);
  const startFrame = Math.max(0, first - padFrames);
  const endFrame = Math.min(frameCount, last + 1 + padFrames);
  const startSample = startFrame * frameSamples;
  const endSample = Math.min(centered.length, endFrame * frameSamples);

  return {
    pcm: centered.subarray(startSample, endSample),
    trimmedStartMs: Math.round((startSample / sampleRate) * 1000),
    trimmedEndMs: Math.round(((centered.length - endSample) / sampleRate) * 1000),
    speechRatio: voicedCount / frameCount,
    voicedMs,
    hadSpeech: true,
  };
}

/** Strips verbal hesitation fillers ("um", "uh", "erm", hesitation "like,", stutters) while preserving
 * technical prose and capitalization. */
export function stripFillerWords(input: string): string {
  let text = input;
  text = text.replace(/(^|[\s,;.!?])(?:u+m+|u+h+m*|e+r+m*|a+h+|h+m+m*)(?=$|[\s,;.!?])/gi, '$1');
  text = text.replace(/(^|[.!?]\s+)(?:you know|i mean|sort of|kind of|like),\s+/gi, '$1');
  text = text.replace(/,\s+(?:you know|i mean|like),\s+/gi, ', ');
  text = text.replace(/\b([A-Za-z]{1,12})\s+\1\b/gi, '$1');
  text = text
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/([,.;:!?])\1+/g, '$1')
    .replace(/^\s*[,;:]\s*/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (text && /^[a-z]/.test(text) && /^[A-Z]/.test(input.trim())) {
    text = text[0]!.toUpperCase() + text.slice(1);
  }
  return text;
}

const CLAUSE_CORRECTION = /\b(?:scratch that|never\s*mind|strike that|delete that|forget that)\b[,.;:!\s]*/i;
// Require punctuation/pause before "i mean" so ordinary English ("What do I mean by that?") is never truncated.
const REPLACE_CORRECTION = /(?:\b(?:actually[,]?\s+make that|wait[,]?\s+no|no[,]?\s+wait|sorry[,]?\s+i meant)\b|(?:[,;—]|--)\s*i mean\b|\bi mean,\s+)[,.;:!\s]*/i;

/** Applies spoken self-correction cues deterministically. */
export function applySpokenCorrections(input: string): {text: string; corrections: number} {
  let text = input.trim();
  let corrections = 0;

  for (let guard = 0; guard < 12; guard++) {
    const clause = CLAUSE_CORRECTION.exec(text);
    const replace = REPLACE_CORRECTION.exec(text);
    const match = !clause ? replace : !replace ? clause : clause.index <= replace.index ? clause : replace;
    if (!match) break;

    const before = text.slice(0, match.index).trimEnd();
    const after = text.slice(match.index + match[0].length).trimStart();
    corrections += 1;

    if (!before) {
      text = after;
      continue;
    }

    const trimmedBefore = before.replace(/[,;:\s]+$/, '');
    const boundary = Math.max(trimmedBefore.lastIndexOf('.'), trimmedBefore.lastIndexOf('!'), trimmedBefore.lastIndexOf('?'), trimmedBefore.lastIndexOf(','), trimmedBefore.lastIndexOf(';'));
    if (boundary >= 0) {
      const kept = trimmedBefore.slice(0, boundary + 1).replace(/,\s*$/, '').trimEnd();
      text = kept && after ? `${kept} ${after}` : (kept || after);
    } else if (after && /^\S+(?:\s+\S+)?$/.test(after) && /\s\S+$/.test(trimmedBefore)) {
      const prefix = trimmedBefore.replace(/\s+\S+$/, '');
      text = `${prefix} ${after}`.trim();
    } else {
      text = after;
    }
  }

  return {text: text.replace(/\s{2,}/g, ' ').trim(), corrections};
}

export interface AudioInputDevice {
  deviceId: string;
  label: string;
  groupId?: string;
}

export interface RankedAudioInput extends AudioInputDevice {
  kind: 'usb-studio' | 'built-in' | 'virtual' | 'bluetooth' | 'unknown';
  score: number;
  isBluetooth: boolean;
}

const BLUETOOTH_PATTERN = /\b(airpods|beats|bluetooth|hands[- ]?free|hfp|earbuds|buds|wh-?1000|wf-?1000|bose\s*qc|quietcomfort|jabra|sony\s*linkbuds|galaxy\s*buds|pixel\s*buds|headset)\b/i;
const USB_STUDIO_PATTERN = /\b(shure|blue\s*yeti|rode|elgato|scarlett|focusrite|mv7|sm7|at2020|usb|thunderbolt|studio\s*display|pro\s*display|external|condenser|podcast|lavalier)\b/i;
const BUILTIN_PATTERN = /\b(macbook|built[- ]?in|internal|mac\s*studio|mac\s*mini|imac)\b/i;
const VIRTUAL_PATTERN = /\b(blackhole|loopback|vb-cable|soundflower|virtual|ndi|obs|teams|zoom|krisp|iphone|continuity)\b/i;

/** Ranks microphones so built-in/USB/studio mics outrank Bluetooth earbuds (preventing HFP hijacking),
 * while respecting any explicit user-saved `preferredOrder` device IDs first. */
export function rankMicrophones(
  devices: readonly AudioInputDevice[],
  preferredOrder: readonly string[] = [],
): RankedAudioInput[] {
  const ranked = devices
    .filter(device => device.deviceId !== 'communications')
    .map((device): RankedAudioInput => {
      const label = device.label || '';
      const isBluetooth = BLUETOOTH_PATTERN.test(label);
      const kind: RankedAudioInput['kind'] =
        isBluetooth ? 'bluetooth'
        : USB_STUDIO_PATTERN.test(label) ? 'usb-studio'
        : BUILTIN_PATTERN.test(label) ? 'built-in'
        : VIRTUAL_PATTERN.test(label) ? 'virtual'
        : 'unknown';

      const preferredIdx = preferredOrder.indexOf(device.deviceId);
      let score =
        kind === 'usb-studio' ? 90
        : kind === 'built-in' ? 80
        : kind === 'unknown' ? 50
        : kind === 'virtual' ? 30
        : 10;
      if (device.deviceId === 'default' && !isBluetooth) score -= 5;
      if (preferredIdx >= 0) score = 1000 - preferredIdx;
      return {...device, kind, score, isBluetooth};
    });

  return ranked.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
}

/** Finds an installed downloaded local STT model (honoring `preferredModelId` first). */
export function findInstalledLocalSttModel(daemon: Daemon, preferredModelId?: string) {
  if (!isRuntimeInstalled(daemon)) return undefined;
  if (preferredModelId) {
    const preferred = installedModelPaths(daemon, preferredModelId);
    if (preferred && preferred.spec.kind === 'stt') return preferred;
  }
  for (const spec of STT_MODELS) {
    const found = installedModelPaths(daemon, spec.id);
    if (found) return found;
  }
  return undefined;
}

export function detectLocalCliSttEngine(): 'whisper-server' | 'mlx-whisper' | 'whisper-cli' | 'whisper' | undefined {
  if (findBinary(['whisper-server']) || isWhisperServerRecentlyHealthy()) return 'whisper-server';
  if (findBinary(['mlx_whisper'])) return 'mlx-whisper';
  if (findBinary(['whisper-cli'])) return 'whisper-cli';
  if (findBinary(['whisper'])) return 'whisper';
  return undefined;
}

export function detectLocalSttEngines(daemon?: Daemon): SttEngine[] {
  const engines: SttEngine[] = [];
  if (daemon && isRuntimeInstalled(daemon)) {
    for (const spec of STT_MODELS) {
      if (!installedModelPaths(daemon, spec.id)) continue;
      const engine: SttEngine = spec.architecture === 'nemo-transducer' ? 'sherpa-parakeet' : 'sherpa-whisper';
      if (!engines.includes(engine)) engines.push(engine);
    }
  }
  if (findBinary(['whisper-server']) || isWhisperServerRecentlyHealthy()) engines.push('whisper-server');
  if (findBinary(['mlx_whisper'])) engines.push('mlx-whisper');
  if (findBinary(['whisper-cli'])) engines.push('whisper-cli');
  if (findBinary(['whisper'])) engines.push('whisper');
  engines.push('macos-native');
  return engines;
}

const NOISE_TAG_TERMS =
  'blank[_\\s-]?audio|inaudible|silence|music(?:\\s+playing)?|soft\\s+music|upbeat\\s+music|applause|laughter|sighs?|coughs?|noise|no[_\\s-]?speech|background[_\\s-]?noise|unintelligible|static|crosstalk|beeps?|chimes?|clicks?|thuds?|wind|breathing|footsteps|keyboard|typing|cheering|groaning|snoring|yawning|gasp|snicker|chuckle|foreign|speaking\\s+[^\\])]{1,40}';
const BRACKET_NOISE_MARKER = new RegExp(`\\[(?:${NOISE_TAG_TERMS})\\]`, 'gi');
const PAREN_NOISE_MARKER = new RegExp(`\\((?:${NOISE_TAG_TERMS})\\)`, 'gi');
const MUSIC_NOTE_MARKER = /[♪♫♬🎵🎶][^♪♫♬🎵🎶\n]{0,80}[♪♫♬🎵🎶]|[♪♫♬🎵🎶]+/gu;

const SILENCE_HALLUCINATIONS = new Set([
  'you',
  'thank you',
  'thanks',
  'thank you very much',
  'thank you so much',
  'thank you for your time',
  'thanks for watching',
  'thank you for watching',
  'thanks for listening',
  'thank you for listening',
  'please subscribe',
  'like and subscribe',
  'bye',
  'bye-bye',
  'bye bye',
  'goodbye',
  'see you next time',
  'see you in the next video',
  'subtitles by the amara.org community',
  'amara.org',
  'mbc',
]);

// Unmistakable training-corpus subtitle watermarks emitted by Whisper even on brief background audio.
const SUBTITLE_WATERMARK_RE = /(?:^|\s)(?:subtitles\s+by\s+the\s+amara\.org\s+community|amara\.org|transcribed\s+by\s+https?:\/\/\S+|captioned\s+by\s+[^.!?\n]{2,60})[.!\s]*$/gi;
// Collapse pathological Whisper decoder loops (4+ consecutive identical 1-5 word phrases).
const REPETITION_LOOP_RE = /\b((?:[A-Za-z0-9']+(?:\s+[A-Za-z0-9']+){0,4}))(?:[\s,.;:!?]+\1){3,}\b/gi;

const SILENCE_SPEECH_RATIO_THRESHOLD = 0.08;
const SILENCE_VOICED_MS_THRESHOLD = 240;

/** Deterministically strips Whisper/STT non-speech markers (`[BLANK_AUDIO]`, `[inaudible]`, `(music)`, `♪...`),
 * removes unmistakable subtitle watermarks, collapses pathological 4x+ decoder repetition loops, and suppresses
 * known phantom hallucinations (`"you"`, `"thank you"`, `"thanks for watching"`) ONLY when VAD indicates the clip
 * was nearly silent (`!hadSpeech`, `speechRatio < 0.08`, or `< 240 ms` voiced), keeping clearly voiced speech intact. */
export function filterSttHallucinations(
  raw: string,
  vad?: {speechRatio: number; hadSpeech: boolean; voicedMs?: number},
): string {
  const stripped = raw
    .replace(BRACKET_NOISE_MARKER, ' ')
    .replace(PAREN_NOISE_MARKER, ' ')
    .replace(MUSIC_NOTE_MARKER, ' ')
    .replace(SUBTITLE_WATERMARK_RE, ' ')
    .replace(REPETITION_LOOP_RE, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (!stripped) return '';
  const clearlyVoiced = !vad || (
    vad.hadSpeech
    && vad.speechRatio >= SILENCE_SPEECH_RATIO_THRESHOLD
    && (vad.voicedMs === undefined || vad.voicedMs >= SILENCE_VOICED_MS_THRESHOLD)
  );
  if (clearlyVoiced) {
    return stripped;
  }

  const normalized = stripped
    .toLowerCase()
    .replace(/^[\s"'`.,!?;:…-]+|[\s"'`.,!?;:…-]+$/g, '')
    .replace(/\s+/g, ' ');
  if (!normalized || SILENCE_HALLUCINATIONS.has(normalized)) return '';
  return stripped;
}

export interface CleanTranscriptOptions {
  stripFillers?: boolean;
  applyCorrections?: boolean;
  vad?: {speechRatio: number; hadSpeech: boolean; voicedMs?: number};
  llmCleanup?: (raw: string) => Promise<string | undefined>;
}

/** Synchronous deterministic transcript cleanup (noise marker filter, filler stripping, spoken corrections). */
export function cleanTranscriptTextSync(
  raw: string,
  options: Omit<CleanTranscriptOptions, 'llmCleanup'> = {},
): {text: string; rawText: string; corrections: number} {
  let text = filterSttHallucinations(raw, options.vad);
  let corrections = 0;
  if (text && options.stripFillers !== false) {
    text = stripFillerWords(text);
  }
  if (text && options.applyCorrections !== false) {
    const corrected = applySpokenCorrections(text);
    text = corrected.text;
    corrections = corrected.corrections;
    if (text && options.stripFillers !== false && corrections > 0) {
      text = stripFillerWords(text);
    }
  }
  return {text, rawText: raw, corrections};
}

export async function cleanTranscriptText(
  raw: string,
  options: CleanTranscriptOptions = {},
): Promise<{text: string; rawText: string; corrections: number; llmCleaned: boolean}> {
  const base = cleanTranscriptTextSync(raw, options);
  let text = base.text;
  let llmCleaned = false;
  if (text && options.llmCleanup) {
    const refined = await options.llmCleanup(text).catch(() => undefined);
    if (refined?.trim()) {
      text = refined.trim();
      llmCleaned = true;
    }
  }
  return {text, rawText: base.rawText, corrections: base.corrections, llmCleaned};
}

export interface TranscribeRequest {
  accountId?: number;
  audioBase64?: string;
  pcm16?: Int16Array;
  sampleRate?: number;
  rawText?: string;
  engine?: 'auto' | 'local' | 'local-cli' | 'custom' | 'macos-native';
  modelId?: string;
  language?: string;
  vocabulary?: readonly string[];
  stripFillers?: boolean;
  applyCorrections?: boolean;
  trimSilence?: boolean;
}

export interface TranscribeResult {
  engine: SttEngine | 'unavailable';
  modelId?: string;
  text: string;
  rawText: string;
  corrections: number;
  language?: string;
  timestamps?: number[];
  tokens?: string[];
  vad?: {trimmedStartMs: number; trimmedEndMs: number; speechRatio: number; voicedMs?: number; hadSpeech: boolean};
  fallbackToNative?: boolean;
}

export interface CustomSttTestInput {
  baseUrl: string;
  apiKey?: string | undefined;
  model: string;
  language?: string | undefined;
  authHeader?: string | undefined;
  fetchImpl?: typeof fetch;
}

export interface CustomSttTestResult {
  ok: boolean;
  latencyMs: number;
  detail?: string;
  error?: string;
}

const STT_TIMEOUT_MS = 60_000;
const CUSTOM_STT_TIMEOUT_MS = 60_000;

/** Runs a child process via the daemon's launcher and terminates it promptly on timeout or AbortSignal. */
async function captureWithSignal(
  daemon: Daemon,
  file: string,
  args: string[],
  options: {timeoutMs?: number; signal?: AbortSignal} = {},
): Promise<Captured> {
  if (options.signal?.aborted) {
    throw options.signal.reason ?? new DOMException('Aborted', 'AbortError');
  }
  const launcher = daemon.launcher ?? directLauncher;
  return new Promise<Captured>((resolve, reject) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const launched = launcher(file, args, {
      cwd: '/',
      env: processEnv(),
      onStdout: chunk => out.push(chunk),
      onStderr: chunk => err.push(chunk),
    });
    const timer = options.timeoutMs ? setTimeout(() => launched.kill('SIGTERM'), options.timeoutMs) : undefined;
    timer?.unref();
    const onAbort = () => {
      launched.kill('SIGTERM');
      setTimeout(() => launched.kill('SIGKILL'), 250).unref();
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(options.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      }
    };
    options.signal?.addEventListener('abort', onAbort, {once: true});
    const text = (chunks: Buffer[]) => Buffer.concat(chunks).toString('utf8');
    const finish = (result: Captured) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      launched.kill('SIGKILL');
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };
    launched.done.then(
      ({exitCode}) => finish({exitCode, stdout: text(out), stderr: text(err)}),
      (error: Error) => finish({exitCode: null, stdout: text(out), stderr: text(err), error}),
    );
  });
}

function sherpaThreadCount(): number {
  return Math.max(2, Math.min(8, Math.floor(os.cpus().length / 2) || 4));
}

function speechClipsDir(daemon: Daemon): string {
  return path.join(speechRoot(daemon), '.tmp', 'clips');
}

const ensuredClipDirs = new Set<string>();
let clipSequence = 0;

/** Writes a single temporary WAV clip inside a reused `.tmp/clips` directory (avoiding per-clip `mkdtemp` + `rm -rf`). */
async function writeTempClip(daemon: Daemon, wavBuffer: Buffer): Promise<string> {
  const dir = speechClipsDir(daemon);
  const file = path.join(dir, `clip-${process.pid}-${++clipSequence}-${randomBytes(4).toString('hex')}.wav`);
  if (!ensuredClipDirs.has(dir)) {
    await mkdir(dir, {recursive: true});
    ensuredClipDirs.add(dir);
  }
  try {
    await writeFile(file, wavBuffer);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    await mkdir(dir, {recursive: true});
    await writeFile(file, wavBuffer);
  }
  return file;
}

/** Parses the JSON result line emitted by `sherpa-onnx-offline` (shared across Parakeet & Whisper). */
export function parseSherpaOfflineJson(output: string): {text: string; lang?: string; timestamps?: number[]; tokens?: string[]} {
  const lines = output.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      const parsed = JSON.parse(line) as {text?: unknown; lang?: unknown; timestamps?: unknown; tokens?: unknown};
      if (typeof parsed.text !== 'string') continue;
      return {
        text: parsed.text.trim(),
        ...(typeof parsed.lang === 'string' && parsed.lang ? {lang: parsed.lang} : {}),
        ...(Array.isArray(parsed.timestamps) && parsed.timestamps.length ? {timestamps: parsed.timestamps.filter((v): v is number => typeof v === 'number')} : {}),
        ...(Array.isArray(parsed.tokens) && parsed.tokens.length ? {tokens: parsed.tokens.filter((v): v is string => typeof v === 'string')} : {}),
      };
    } catch {
      // Continue scanning lines.
    }
  }
  return {text: ''};
}

/** Runs `sherpa-onnx-offline` directly on a WAV file using an installed Parakeet or Whisper model. */
export async function transcribeFileWithSherpa(
  daemon: Daemon,
  wavPath: string,
  installed: NonNullable<ReturnType<typeof findInstalledLocalSttModel>>,
  language?: string,
  signal?: AbortSignal,
): Promise<{engine: 'sherpa-parakeet' | 'sherpa-whisper'; modelId: string; rawText: string; language?: string; timestamps?: number[]; tokens?: string[]}> {
  const {sttBin} = runtimeBinaryPaths(daemon);
  const threads = sherpaThreadCount();
  let args: string[];
  let engine: 'sherpa-parakeet' | 'sherpa-whisper';

  if (installed.spec.files.kind === 'nemo-transducer') {
    engine = 'sherpa-parakeet';
    args = [
      `--tokens=${path.join(installed.dir, installed.spec.files.tokens)}`,
      `--encoder=${path.join(installed.dir, installed.spec.files.encoder)}`,
      `--decoder=${path.join(installed.dir, installed.spec.files.decoder)}`,
      `--joiner=${path.join(installed.dir, installed.spec.files.joiner)}`,
      '--model-type=nemo_transducer',
      `--num-threads=${threads}`,
      wavPath,
    ];
  } else if (installed.spec.files.kind === 'whisper') {
    engine = 'sherpa-whisper';
    args = [
      `--whisper-encoder=${path.join(installed.dir, installed.spec.files.encoder)}`,
      `--whisper-decoder=${path.join(installed.dir, installed.spec.files.decoder)}`,
      `--tokens=${path.join(installed.dir, installed.spec.files.tokens)}`,
      '--model-type=whisper',
      ...(language?.trim() ? [`--whisper-language=${language.trim()}`] : []),
      `--num-threads=${threads}`,
      wavPath,
    ];
  } else {
    throw new DaemonError('INTERNAL_SERVER_ERROR', `Model ${installed.spec.id} is not an STT model.`);
  }

  const res = await captureWithSignal(daemon, sttBin, args, {timeoutMs: STT_TIMEOUT_MS, ...(signal ? {signal} : {})});
  if (res.exitCode !== 0) {
    throw new DaemonError('INTERNAL_SERVER_ERROR', res.stderr.trim() || `Local ${installed.spec.name} transcription failed.`);
  }
  const parsed = parseSherpaOfflineJson(`${res.stdout}\n${res.stderr}`);
  return {
    engine,
    modelId: installed.spec.id,
    rawText: parsed.text,
    ...(parsed.lang ? {language: parsed.lang} : {}),
    ...(parsed.timestamps ? {timestamps: parsed.timestamps} : {}),
    ...(parsed.tokens ? {tokens: parsed.tokens} : {}),
  };
}

/** Extracts transcript text and optional language from OpenAI, Vercel AI Gateway, Meta Muse,
 * Groq, Azure, Deepgram, ElevenLabs, whisper.cpp, or generic JSON/plain-text STT responses
 * without ever leaking raw JSON payloads as speech. */
function extractCustomTranscript(rawBody: string, contentType: string): {text: string; language?: string} {
  const trimmed = rawBody.trim();
  if (!trimmed) return {text: ''};

  const looksJson = contentType.includes('application/json') || trimmed.startsWith('{');
  if (looksJson) {
    try {
      const payload = JSON.parse(trimmed) as {
        text?: unknown;
        transcript?: unknown;
        transcription?: unknown;
        language?: unknown;
        language_code?: unknown;
        segments?: unknown;
        turns?: unknown;
        results?: {
          channels?: Array<{
            detected_language?: unknown;
            alternatives?: Array<{transcript?: unknown}>;
          }>;
        };
      };
      if (payload && typeof payload === 'object') {
        const lang =
          (typeof payload.language === 'string' && payload.language)
          || (typeof payload.language_code === 'string' && payload.language_code)
          || undefined;
        if (typeof payload.text === 'string') {
          return {text: payload.text.trim(), ...(lang ? {language: lang} : {})};
        }
        if (typeof payload.transcript === 'string' && payload.transcript.trim()) {
          return {text: payload.transcript.trim(), ...(lang ? {language: lang} : {})};
        }
        if (typeof payload.transcription === 'string') {
          return {text: payload.transcription.trim(), ...(lang ? {language: lang} : {})};
        }
        const dgChannel = payload.results?.channels?.[0];
        const dgTranscript = dgChannel?.alternatives?.[0]?.transcript;
        if (typeof dgTranscript === 'string') {
          const dgLang = typeof dgChannel?.detected_language === 'string' && dgChannel.detected_language
            ? dgChannel.detected_language
            : lang;
          return {text: dgTranscript.trim(), ...(dgLang ? {language: dgLang} : {})};
        }
        if (Array.isArray(payload.turns) && payload.turns.length > 0) {
          const joined = payload.turns
            .map(turn => {
              if (!turn || typeof turn !== 'object') return '';
              const rec = turn as {transcript?: unknown; text?: unknown};
              if (typeof rec.transcript === 'string') return rec.transcript.trim();
              if (typeof rec.text === 'string') return rec.text.trim();
              return '';
            })
            .filter(Boolean)
            .join(' ');
          return {text: joined, ...(lang ? {language: lang} : {})};
        }
        if (Array.isArray(payload.segments)) {
          const joined = payload.segments
            .map(seg => (seg && typeof seg === 'object' && typeof (seg as {text?: unknown}).text === 'string' ? (seg as {text: string}).text.trim() : ''))
            .filter(Boolean)
            .join(' ');
          return {text: joined, ...(lang ? {language: lang} : {})};
        }
        // Valid JSON object without transcript text (e.g. empty utterance) -> empty string, never raw JSON.
        return {text: ''};
      }
    } catch {
      if (contentType.includes('application/json')) return {text: ''};
    }
  }
  return {text: trimmed};
}

function buildVercelTranscriptionProviderOptions(
  modelId: string,
  language: string | undefined,
  prompt: string | undefined,
): Record<string, Record<string, string>> | undefined {
  const isoLang = normalizeIsoLanguageCode(language);
  const lower = modelId.toLowerCase();
  if (lower.startsWith('openai/') && (isoLang || prompt)) {
    return {
      openai: {
        ...(isoLang ? {language: isoLang} : {}),
        ...(prompt ? {prompt} : {}),
      },
    };
  }
  if (lower.startsWith('elevenlabs/') && isoLang) {
    return {elevenlabs: {languageCode: isoLang}};
  }
  return undefined;
}

function shouldDefaultOpenAiModel(endpointUrl: string): boolean {
  try {
    const parsed = new URL(endpointUrl);
    const host = parsed.hostname.toLowerCase();
    const pathLower = parsed.pathname.toLowerCase();
    if (isAzureOpenAiUrl(endpointUrl) || isDeepgramUrl(endpointUrl)) return false;
    if (pathLower.endsWith('/inference') || pathLower.endsWith('/asr') || pathLower.endsWith('/transcribe')) return false;
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]') return false;
    return true;
  } catch {
    return false;
  }
}

/** Sends an audio buffer to a custom STT endpoint (OpenAI-compatible, Vercel AI Gateway, Meta Muse,
 * Groq, Deepgram, ElevenLabs, Azure OpenAI, whisper.cpp `/inference`, mlx-whisper, or local Whisper servers)
 * with provider auth headers and 1 safe retry. */
export async function transcribeWithCustomOpenAi(
  audioBuffer: Buffer,
  config: {
    baseUrl: string;
    apiKey?: string | undefined;
    model: string;
    language?: string | undefined;
    prompt?: string | undefined;
    authHeader?: string | undefined;
    mimeType?: string | undefined;
    filename?: string | undefined;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  },
): Promise<{text: string; language?: string}> {
  const endpoint = resolveOpenAiAudioUrl(config.baseUrl, '/audio/transcriptions');
  const mimeType = config.mimeType?.trim() || 'audio/wav';
  const filename = config.filename?.trim() || 'clip.wav';
  const bytes = new Uint8Array(audioBuffer.buffer, audioBuffer.byteOffset, audioBuffer.byteLength);
  const authHeaders = buildCustomAudioAuthHeaders(endpoint, config.apiKey, config.authHeader);
  const trimmedModel = config.model.trim();
  const trimmedLang = config.language?.trim();
  const isoLang = normalizeIsoLanguageCode(trimmedLang);
  const trimmedPrompt = config.prompt?.trim();

  let requestUrl = endpoint;
  let initFactory: () => Omit<RequestInit, 'signal'>;

  if (isVercelAiGatewayUrl(endpoint)) {
    const effectiveModel = trimmedModel || 'openai/whisper-1';
    const headers = buildVercelGatewayAudioHeaders(endpoint, 'transcription', effectiveModel, config.apiKey, config.authHeader);
    const providerOptions = buildVercelTranscriptionProviderOptions(effectiveModel, trimmedLang, trimmedPrompt);
    const body = JSON.stringify({
      audio: audioBuffer.toString('base64'),
      mediaType: mimeType,
      ...(providerOptions ? {providerOptions} : {}),
    });
    initFactory = () => ({
      method: 'POST',
      headers,
      body,
    });
  } else if (isMetaAsrUrl(endpoint)) {
    const effectiveModel = trimmedModel || 'muse-voice-transcribe-1.0';
    const audioEncoding = mimeType === 'audio/ogg' || /\.(?:ogg|oga|opus)$/i.test(filename) ? 'OGG_OPUS' : 'WAV';
    const requestPayload = JSON.stringify({
      model: effectiveModel,
      audioEncoding,
      mode: 'PUSH_TO_TALK',
    });
    initFactory = () => {
      const form = new FormData();
      form.append('request', new Blob([requestPayload], {type: 'application/json'}));
      form.append('audio', new Blob([bytes as BlobPart], {type: mimeType}), filename);
      return {
        method: 'POST',
        headers: {Accept: 'application/json', ...authHeaders},
        body: form,
      };
    };
  } else if (isDeepgramUrl(endpoint)) {
    const url = new URL(endpoint);
    if (trimmedModel && !url.searchParams.has('model')) url.searchParams.set('model', trimmedModel);
    if (trimmedLang && !url.searchParams.has('language')) url.searchParams.set('language', trimmedLang);
    if (!url.searchParams.has('smart_format')) url.searchParams.set('smart_format', 'true');
    if (!url.searchParams.has('punctuate')) url.searchParams.set('punctuate', 'true');
    requestUrl = url.toString();
    const rawAudio = new Uint8Array(bytes);
    initFactory = () => ({
      method: 'POST',
      headers: {'Content-Type': mimeType, ...authHeaders},
      body: rawAudio,
    });
  } else if (isElevenLabsUrl(endpoint)) {
    const effectiveModel = trimmedModel || 'scribe_v2';
    initFactory = () => {
      const form = new FormData();
      form.append('file', new Blob([bytes as BlobPart], {type: mimeType}), filename);
      form.append('model_id', effectiveModel);
      if (isoLang) form.append('language_code', isoLang);
      return {
        method: 'POST',
        headers: authHeaders,
        body: form,
      };
    };
  } else {
    const isWhisperCppInference = new URL(endpoint).pathname.toLowerCase().endsWith('/inference');
    const effectiveModel = trimmedModel || (shouldDefaultOpenAiModel(endpoint) ? 'whisper-1' : '');
    initFactory = () => {
      const form = new FormData();
      form.append('file', new Blob([bytes as BlobPart], {type: mimeType}), filename);
      if (effectiveModel) form.append('model', effectiveModel);
      if (isWhisperCppInference) {
        form.append('response_format', 'json');
        form.append('temperature', '0');
      }
      if (isoLang) form.append('language', isoLang);
      if (trimmedPrompt) form.append('prompt', trimmedPrompt);
      return {
        method: 'POST',
        headers: authHeaders,
        body: form,
      };
    };
  }

  const response = await fetchWithTransientRetry(requestUrl, initFactory, {
    timeoutMs: CUSTOM_STT_TIMEOUT_MS,
    ...(config.fetchImpl ? {fetchImpl: config.fetchImpl} : {}),
    ...(config.signal ? {signal: config.signal} : {}),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new DaemonError('BAD_GATEWAY', formatEndpointHttpError(response.status, requestUrl, detail));
  }

  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  const rawBody = await response.text();
  return extractCustomTranscript(rawBody, contentType);
}

/** Tests a custom STT endpoint with a short valid 16kHz WAV clip. */
export async function testCustomSttEndpoint(input: CustomSttTestInput): Promise<CustomSttTestResult> {
  const started = performance.now();
  try {
    const sampleRate = 16_000;
    const pcm = new Int16Array(Math.floor(sampleRate * 0.6));
    for (let i = 0; i < pcm.length; i++) {
      pcm[i] = Math.round(Math.sin((i / sampleRate) * 2 * Math.PI * 220) * 1800);
    }
    const wav = encodeWavPcm(pcm, sampleRate);
    const res = await transcribeWithCustomOpenAi(wav, {
      baseUrl: input.baseUrl,
      apiKey: input.apiKey,
      model: input.model,
      language: input.language,
      ...(input.authHeader ? {authHeader: input.authHeader} : {}),
      ...(input.fetchImpl ? {fetchImpl: input.fetchImpl} : {}),
    });
    return {
      ok: true,
      latencyMs: Math.round(performance.now() - started),
      detail: res.text || 'Endpoint accepted audio and responded cleanly.',
    };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Math.round(performance.now() - started),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface TranscribeOptions {
  signal?: AbortSignal;
  bindings?: Bindings;
  fetchImpl?: typeof fetch;
}

/** Runs configured speech-to-text transcription (downloaded Parakeet/Whisper, Custom OpenAI-compatible API,
 * loopback whisper-server, installed CLI Whisper/MLX-Whisper, or macOS native transcript cleanup) with PCM VAD silence trimming. */
export async function transcribeAudio(
  daemon: Daemon,
  request: TranscribeRequest,
  options: TranscribeOptions = {},
): Promise<TranscribeResult> {
  const saved = readSpeechConfig(daemon, request.accountId);
  const stripFillers = request.stripFillers ?? saved.stt.stripFillers;
  const applyCorrections = request.applyCorrections ?? saved.stt.applyCorrections;

  if (!request.audioBase64 && !request.pcm16 && request.rawText !== undefined) {
    const cleaned = cleanTranscriptTextSync(request.rawText, {stripFillers, applyCorrections});
    return {engine: 'macos-native', text: cleaned.text, rawText: cleaned.rawText, corrections: cleaned.corrections};
  }

  if (!request.audioBase64 && !request.pcm16) {
    return {engine: 'unavailable', text: '', rawText: '', corrections: 0, fallbackToNative: true};
  }

  let pcm: Int16Array | undefined = request.pcm16;
  let sampleRate = request.sampleRate ?? 16_000;
  let wavBuffer: Buffer | undefined = pcm ? undefined : Buffer.from(request.audioBase64!, 'base64');
  let vadMeta: TranscribeResult['vad'];

  if (request.trimSilence !== false) {
    if (!pcm && wavBuffer) {
      const parsed = parseWavPcm(wavBuffer);
      if (parsed) {
        pcm = parsed.pcm;
        sampleRate = parsed.sampleRate;
      }
    }
    if (pcm) {
      const trimmed = trimSilencePcm(pcm, sampleRate);
      vadMeta = {
        trimmedStartMs: trimmed.trimmedStartMs,
        trimmedEndMs: trimmed.trimmedEndMs,
        speechRatio: trimmed.speechRatio,
        voicedMs: trimmed.voicedMs,
        hadSpeech: trimmed.hadSpeech,
      };
      if (!trimmed.hadSpeech) {
        const isCustom = request.engine === 'custom' || (request.engine !== 'local' && saved.stt.mode === 'custom');
        const installed = isCustom ? undefined : findInstalledLocalSttModel(daemon, request.modelId ?? saved.stt.modelId);
        const silentEngine: SttEngine =
          isCustom
            ? 'custom'
            : installed?.spec.architecture === 'nemo-transducer' ? 'sherpa-parakeet'
            : installed ? 'sherpa-whisper'
            : 'mlx-whisper';
        return {engine: silentEngine, text: '', rawText: '', corrections: 0, vad: vadMeta};
      }
      pcm = normalizeSpeechPcm(trimmed.pcm);
      wavBuffer = undefined;
    }
  } else if (!pcm && wavBuffer) {
    const parsed = parseWavPcm(wavBuffer);
    if (parsed) {
      pcm = parsed.pcm;
      sampleRate = parsed.sampleRate;
    }
  }

  const ensureWav = (): Buffer => {
    if (!wavBuffer) wavBuffer = encodeWavPcm(pcm!, sampleRate);
    return wavBuffer;
  };

  const cleanResult = (raw: string) =>
    cleanTranscriptTextSync(raw, {stripFillers, applyCorrections, ...(vadMeta ? {vad: vadMeta} : {})});

  const promptHint = request.vocabulary?.length ? request.vocabulary.slice(0, 40).join(', ') : undefined;
  const requested = request.engine ?? 'auto';
  const language = request.language ?? (saved.stt.language || undefined);

  // 1. Custom STT API endpoint.
  if (requested === 'custom' || (requested === 'auto' && saved.stt.mode === 'custom' && saved.stt.custom.baseUrl)) {
    const baseUrl = saved.stt.custom.baseUrl;
    if (!baseUrl) throw new DaemonError('PRECONDITION_FAILED', 'Configure a Custom transcription URL in Settings › Voice.');
    const apiKey = await resolveSpeechApiKey(daemon, options.bindings, 'stt', request.accountId, {endpointUrl: baseUrl});
    const res = await transcribeWithCustomOpenAi(ensureWav(), {
      baseUrl,
      apiKey,
      model: saved.stt.custom.model,
      language: request.language ?? (saved.stt.custom.language || undefined),
      prompt: promptHint,
      ...(saved.stt.custom.authHeader ? {authHeader: saved.stt.custom.authHeader} : {}),
      ...(options.signal ? {signal: options.signal} : {}),
      ...(options.fetchImpl ? {fetchImpl: options.fetchImpl} : {}),
    });
    const cleaned = cleanResult(res.text);
    return {
      engine: 'custom',
      modelId: saved.stt.custom.model,
      text: cleaned.text,
      rawText: cleaned.rawText,
      corrections: cleaned.corrections,
      ...(res.language ? {language: res.language} : {}),
      ...(vadMeta ? {vad: vadMeta} : {}),
    };
  }

  // 2. Explicit macOS dictation mode (unless caller explicitly requested a local/CLI engine).
  const prefersSystemOnly = requested === 'macos-native' || (requested === 'auto' && saved.stt.mode === 'system');
  if (prefersSystemOnly) {
    return {engine: 'unavailable', text: '', rawText: '', corrections: 0, ...(vadMeta ? {vad: vadMeta} : {}), fallbackToNative: true};
  }

  // 3. Downloaded on-device sherpa-onnx model (Parakeet TDT 0.6B v3 / Whisper Large v3 Turbo / Base).
  const wantsCliOnly = requested === 'local-cli' || (requested === 'auto' && saved.stt.mode === 'local-cli');
  const installedSherpa = !wantsCliOnly ? findInstalledLocalSttModel(daemon, request.modelId ?? saved.stt.modelId) : undefined;
  if (installedSherpa) {
    if (pcm) {
      const warmRes = await transcribePcmWithWarmSherpa(daemon, pcm, sampleRate, installedSherpa, {
        language,
        threads: sherpaThreadCount(),
        ...(options.signal ? {signal: options.signal} : {}),
      });
      if (warmRes) {
        const cleaned = cleanResult(warmRes.rawText);
        return {
          engine: warmRes.engine,
          modelId: warmRes.modelId,
          text: cleaned.text,
          rawText: cleaned.rawText,
          corrections: cleaned.corrections,
          ...(warmRes.language ? {language: warmRes.language} : {}),
          ...(warmRes.timestamps ? {timestamps: warmRes.timestamps} : {}),
          ...(warmRes.tokens ? {tokens: warmRes.tokens} : {}),
          ...(vadMeta ? {vad: vadMeta} : {}),
        };
      }
    }

    const wavPath = await writeTempClip(daemon, ensureWav());
    try {
      const res = await transcribeFileWithSherpa(daemon, wavPath, installedSherpa, language, options.signal);
      const cleaned = cleanResult(res.rawText);
      return {
        engine: res.engine,
        modelId: res.modelId,
        text: cleaned.text,
        rawText: cleaned.rawText,
        corrections: cleaned.corrections,
        ...(res.language ? {language: res.language} : {}),
        ...(res.timestamps ? {timestamps: res.timestamps} : {}),
        ...(res.tokens ? {tokens: res.tokens} : {}),
        ...(vadMeta ? {vad: vadMeta} : {}),
      };
    } finally {
      await unlink(wavPath).catch(() => {});
    }
  }

  // 4. Warm loopback whisper-server (running on 127.0.0.1 or managed loopback instance) before cold CLI tools.
  const whisperServerRes = await tryTranscribeWithLoopbackWhisper(daemon, ensureWav(), {
    language,
    prompt: promptHint,
    ...(options.fetchImpl ? {fetchImpl: options.fetchImpl} : {}),
    ...(options.signal ? {signal: options.signal} : {}),
  });
  if (whisperServerRes) {
    const cleaned = cleanResult(whisperServerRes.text);
    return {
      engine: 'whisper-server',
      text: cleaned.text,
      rawText: cleaned.rawText,
      corrections: cleaned.corrections,
      ...(whisperServerRes.language ? {language: whisperServerRes.language} : {}),
      ...(vadMeta ? {vad: vadMeta} : {}),
    };
  }

  // 5. Optional user-installed cold local Whisper CLIs.
  const mlx = findBinary(['mlx_whisper']);
  const whisperCli = findBinary(['whisper-cli']);
  const whisper = findBinary(['whisper']);
  if (!mlx && !whisperCli && !whisper) {
    return {engine: 'unavailable', text: '', rawText: '', corrections: 0, ...(vadMeta ? {vad: vadMeta} : {}), fallbackToNative: true};
  }

  const audioBuffer = ensureWav();
  await mkdir(daemon.config.cacheHome, {recursive: true});
  const dir = await mkdtemp(path.join(daemon.config.cacheHome, 'aux-stt-'));
  const wavPath = path.join(dir, 'clip.wav');
  try {
    await writeFile(wavPath, audioBuffer);
    let rawText = '';
    let engine: SttEngine = 'macos-native';
    const captureOpts = {timeoutMs: STT_TIMEOUT_MS, ...(options.signal ? {signal: options.signal} : {})};

    if (mlx) {
      engine = 'mlx-whisper';
      const args = [wavPath, '--output-format', 'txt', '--output-dir', dir];
      if (language) args.push('--language', language);
      if (promptHint) args.push('--initial-prompt', promptHint);
      const res = await captureWithSignal(daemon, mlx, args, captureOpts);
      if (res.exitCode === 0) {
        rawText = (await readFile(path.join(dir, 'clip.txt'), 'utf8').catch(() => '')).trim();
      }
    } else if (whisperCli) {
      engine = 'whisper-cli';
      const args = ['-f', wavPath, '-nt'];
      const ggmlModel = findInstalledGgmlWhisperModel();
      if (ggmlModel) args.unshift('-m', ggmlModel);
      if (language) args.push('-l', language);
      if (promptHint) args.push('--prompt', promptHint);
      const res = await captureWithSignal(daemon, whisperCli, args, captureOpts);
      if (res.exitCode === 0) rawText = res.stdout.trim();
    } else if (whisper) {
      engine = 'whisper';
      const args = [wavPath, '--output_format', 'txt', '--output_dir', dir];
      if (language) args.push('--language', language);
      if (promptHint) args.push('--initial_prompt', promptHint);
      const res = await captureWithSignal(daemon, whisper, args, captureOpts);
      if (res.exitCode === 0) {
        rawText = (await readFile(path.join(dir, 'clip.txt'), 'utf8').catch(() => '')).trim();
      }
    }

    const cleaned = cleanResult(rawText);
    return {
      engine,
      text: cleaned.text,
      rawText: cleaned.rawText,
      corrections: cleaned.corrections,
      ...(vadMeta ? {vad: vadMeta} : {}),
    };
  } finally {
    await rm(dir, {recursive: true, force: true}).catch(() => {});
  }
}
