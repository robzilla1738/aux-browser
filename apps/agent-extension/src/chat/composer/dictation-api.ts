import {t} from '../../strings/t.ts';
import {bytesToBase64} from '../../platform/base64.ts';
import {DaemonError, type Daemon} from '../../platform/daemon.ts';
import type {DictationStatus} from '../../settings/pages/voice.ts';

export type DictationStopResult = {text?: string; alreadyCleaned?: boolean} | string | undefined;

export type DictationApi = {
  start(vocabulary?: readonly string[]): Promise<unknown>;
  progress(): Promise<{listening?: boolean; level?: number; text?: string; acceptsVocabulary?: boolean}>;
  stop(): Promise<DictationStopResult>;
  /** Retries transcription of the last retained recording buffer (used when a custom/local endpoint fails). */
  retry?(): Promise<DictationStopResult>;
  /** Discards any retained recording buffer on cancel/done. */
  discard?(): void;
};

export type DictationMode = 'auto' | 'hold' | 'toggle';

export type DictationPreferences = {
  mode: DictationMode;
  stripFillers: boolean;
  applyCorrections: boolean;
  preferredMicIds: string[];
  preferLocalWhisper: boolean;
};

export const DICTATION_PREFS_KEY = 'aux.composer.dictation-prefs.v1';

export const DEFAULT_DICTATION_PREFS: DictationPreferences = {
  mode: 'auto',
  stripFillers: true,
  applyCorrections: true,
  preferredMicIds: [],
  preferLocalWhisper: true,
};

export function readDictationPreferences(storage?: Pick<Storage, 'getItem'>): DictationPreferences {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
    const raw = store?.getItem(DICTATION_PREFS_KEY);
    if (!raw) return {...DEFAULT_DICTATION_PREFS};
    const parsed = JSON.parse(raw) as Partial<DictationPreferences>;
    return {
      mode: parsed.mode === 'hold' || parsed.mode === 'toggle' || parsed.mode === 'auto' ? parsed.mode : 'auto',
      stripFillers: typeof parsed.stripFillers === 'boolean' ? parsed.stripFillers : true,
      applyCorrections: typeof parsed.applyCorrections === 'boolean' ? parsed.applyCorrections : true,
      preferredMicIds: Array.isArray(parsed.preferredMicIds) ? parsed.preferredMicIds.filter((x): x is string => typeof x === 'string') : [],
      preferLocalWhisper: typeof parsed.preferLocalWhisper === 'boolean' ? parsed.preferLocalWhisper : true,
    };
  } catch {
    return {...DEFAULT_DICTATION_PREFS};
  }
}

const DICTATION_PREFS_EVENT = 'aux:dictation-prefs';
const SPEECH_CONFIG_STORAGE_KEY = 'aux.speech.config-rev.v1';
const SPEECH_CONFIG_EVENT = 'aux:speech-config-changed';

/** Broadcasts that Settings › Voice changed so open Composer, NewTab, and Mini surfaces refresh `speech.status`. */
export function notifySpeechConfigChanged(): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(SPEECH_CONFIG_STORAGE_KEY, String(Date.now()));
  } catch {
    // Ignore private mode / storage quota errors.
  }
  try {
    const EventCtor = window.CustomEvent ?? globalThis.CustomEvent;
    if (EventCtor) window.dispatchEvent(new EventCtor(SPEECH_CONFIG_EVENT));
  } catch {
    // Ignore environments without CustomEvent (e.g. minimal DOM test harnesses).
  }
}

export function subscribeSpeechConfigChanged(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === SPEECH_CONFIG_STORAGE_KEY) listener();
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener(SPEECH_CONFIG_EVENT, listener);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(SPEECH_CONFIG_EVENT, listener);
  };
}

/** Queries the active account's dictation readiness from the daemon, tolerating older daemons without `dictationOnly`. */
export async function fetchDictationStatus(daemon: Daemon, explicitAccountId?: number): Promise<DictationStatus | undefined> {
  const accountId = explicitAccountId !== undefined
    ? explicitAccountId
    : await daemon.binding().then(b => b.accountId, () => undefined);
  const account = accountId !== undefined ? {accountId} : undefined;
  let raw: unknown;
  try {
    raw = await daemon.query('speech.status', {...account, dictationOnly: true});
  } catch (error) {
    if (!(error instanceof DaemonError) || error.code !== 'BAD_REQUEST') return undefined;
    raw = await daemon.query('speech.status', account).catch(() => undefined);
  }
  return raw && typeof raw === 'object' ? (raw as DictationStatus) : undefined;
}

/** True when Settings › Voice has a daemon-handled STT engine (downloaded local, local CLI, or configured custom URL) ready. */
export function isDaemonSttReady(status?: DictationStatus): boolean {
  if (!status?.config?.stt) return false;
  const {mode, modelId, custom} = status.config.stt;
  if (mode === 'local') {
    return Boolean(status.runtime?.installed && status.catalog?.stt?.some(m => m.id === modelId && m.installed));
  }
  if (mode === 'local-cli') return Boolean(status.detectedCliStt);
  if (mode === 'custom') return Boolean(custom?.baseUrl?.trim());
  return false;
}

export function writeDictationPreferences(prefs: DictationPreferences, storage?: Pick<Storage, 'setItem'>): void {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
    store?.setItem(DICTATION_PREFS_KEY, JSON.stringify(prefs));
    if (!storage && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(DICTATION_PREFS_EVENT));
    }
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

export function subscribeDictationPreferences(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === DICTATION_PREFS_KEY) listener();
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener(DICTATION_PREFS_EVENT, listener);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(DICTATION_PREFS_EVENT, listener);
  };
}

export type AudioInputDevice = {deviceId: string; label: string; groupId?: string};
export type RankedMicrophone = AudioInputDevice & {
  kind: 'usb-studio' | 'built-in' | 'virtual' | 'bluetooth' | 'unknown';
  score: number;
  isBluetooth: boolean;
};

const BLUETOOTH_PATTERN = /\b(airpods|beats|bluetooth|hands[- ]?free|hfp|earbuds|buds|wh-?1000|wf-?1000|bose\s*qc|quietcomfort|jabra|sony\s*linkbuds|galaxy\s*buds|pixel\s*buds|headset)\b/i;
const USB_STUDIO_PATTERN = /\b(shure|blue\s*yeti|rode|elgato|scarlett|focusrite|mv7|sm7|at2020|usb|thunderbolt|studio\s*display|pro\s*display|external|condenser|podcast|lavalier)\b/i;
const BUILTIN_PATTERN = /\b(macbook|built[- ]?in|internal|mac\s*studio|mac\s*mini|imac)\b/i;
const VIRTUAL_PATTERN = /\b(blackhole|loopback|vb-cable|soundflower|virtual|ndi|obs|teams|zoom|krisp|iphone|continuity)\b/i;

/** Ranks microphones so USB/built-in mics outrank Bluetooth earbuds (preventing HFP hijacking),
 * while respecting any user-reordered `preferredMicIds` first. */
export function rankMicrophones(
  devices: readonly AudioInputDevice[],
  preferredMicIds: readonly string[] = [],
): RankedMicrophone[] {
  return devices
    .filter(device => device.deviceId !== 'communications')
    .map((device): RankedMicrophone => {
      const label = device.label || '';
      const isBluetooth = BLUETOOTH_PATTERN.test(label);
      const kind: RankedMicrophone['kind'] =
        isBluetooth ? 'bluetooth'
        : USB_STUDIO_PATTERN.test(label) ? 'usb-studio'
        : BUILTIN_PATTERN.test(label) ? 'built-in'
        : VIRTUAL_PATTERN.test(label) ? 'virtual'
        : 'unknown';
      const prefIdx = preferredMicIds.indexOf(device.deviceId);
      let score =
        kind === 'usb-studio' ? 90
        : kind === 'built-in' ? 80
        : kind === 'unknown' ? 50
        : kind === 'virtual' ? 30
        : 10;
      if (device.deviceId === 'default' && !isBluetooth) score -= 5;
      if (prefIdx >= 0) score = 1000 - prefIdx;
      return {...device, kind, score, isBluetooth};
    })
    .sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
}

export async function enumerateRankedMicrophones(preferredMicIds: readonly string[] = []): Promise<RankedMicrophone[]> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) return [];
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    const inputs: AudioInputDevice[] = all
      .filter(device => device.kind === 'audioinput')
      .map((device, index) => ({
        deviceId: device.deviceId,
        label: device.label || `Microphone ${index + 1}`,
        ...(device.groupId ? {groupId: device.groupId} : {}),
      }));
    return rankMicrophones(inputs, preferredMicIds);
  } catch {
    return [];
  }
}

/** Client-side transcript cleanup fallback matching the daemon's filler stripping and "scratch that" cues. */
export function cleanDictatedTextLocal(
  raw: string,
  options: {stripFillers?: boolean; applyCorrections?: boolean} = {},
): string {
  let text = raw.trim();
  if (!text) return '';
  if (options.stripFillers !== false) {
    text = text
      .replace(/(^|[\s,;.!?])(?:u+m+|u+h+m*|e+r+m*|a+h+|h+m+m*)(?=$|[\s,;.!?])/gi, '$1')
      .replace(/(^|[.!?]\s+)(?:you know|i mean|sort of|kind of|like),\s+/gi, '$1')
      .replace(/,\s+(?:you know|i mean|like),\s+/gi, ', ')
      .replace(/\b([A-Za-z]{1,12})\s+\1\b/gi, '$1')
      .replace(/\s+([,.;:!?])/g, '$1')
      .replace(/^\s*[,;:]\s*/, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }
  if (options.applyCorrections !== false) {
    const pattern = /\b(?:scratch that|never\s*mind|strike that|delete that|forget that|actually[,]?\s+make that|wait[,]?\s+no|no[,]?\s+wait|sorry[,]?\s+i meant)\b[,.;:!\s]*/i;
    for (let guard = 0; guard < 8; guard++) {
      const match = pattern.exec(text);
      if (!match) break;
      const before = text.slice(0, match.index).replace(/[,;:\s]+$/, '');
      const after = text.slice(match.index + match[0].length).trimStart();
      if (!before) {
        text = after;
        continue;
      }
      const boundary = Math.max(before.lastIndexOf('.'), before.lastIndexOf('!'), before.lastIndexOf('?'), before.lastIndexOf(','), before.lastIndexOf(';'));
      if (boundary >= 0) {
        const kept = before.slice(0, boundary + 1).replace(/,\s*$/, '').trimEnd();
        text = kept && after ? `${kept} ${after}` : (kept || after);
      } else if (after && /^\S+(?:\s+\S+)?$/.test(after) && /\s\S+$/.test(before)) {
        text = `${before.replace(/\s+\S+$/, '')} ${after}`.trim();
      } else {
        text = after;
      }
    }
  }
  if (text && /^[a-z]/.test(text) && /^[A-Z]/.test(raw.trim())) {
    text = text[0]!.toUpperCase() + text.slice(1);
  }
  return text.replace(/\s{2,}/g, ' ').trim();
}

/** Cleans a dictated transcript via the daemon `speech.cleanTranscript` route when connected, else locally. */
export async function cleanDictatedText(
  raw: string,
  prefs: Pick<DictationPreferences, 'stripFillers' | 'applyCorrections'>,
  daemon?: Daemon,
): Promise<string> {
  if (!raw.trim()) return '';
  if (!prefs.stripFillers && !prefs.applyCorrections) return raw.trim();
  if (daemon) {
    try {
      const reply = (await daemon.mutate('speech.cleanTranscript', {
        text: raw,
        stripFillers: prefs.stripFillers,
        applyCorrections: prefs.applyCorrections,
      })) as {text?: string} | undefined;
      if (typeof reply?.text === 'string') return reply.text;
    } catch {
      // Fall through to local cleaner.
    }
  }
  return cleanDictatedTextLocal(raw, prefs);
}

/** Resamples mono Float32 PCM using a Blackman-windowed sinc anti-aliasing low-pass filter when downsampling
 * (eliminating high-frequency aliasing from 48/44.1 kHz microphones) and linear interpolation when upsampling. */
export function resampleToTargetRate(input: Float32Array, sourceRate: number, targetRate = 16_000): Float32Array {
  if (!input.length || !Number.isFinite(sourceRate) || sourceRate <= 0 || sourceRate === targetRate) {
    return input;
  }
  const ratio = sourceRate / targetRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLen);

  if (sourceRate < targetRate) {
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = input[idx] ?? 0;
      const b = input[Math.min(input.length - 1, idx + 1)] ?? a;
      out[i] = a + (b - a) * frac;
    }
    return out;
  }

  // Cutoff at 0.90 * Nyquist of targetRate (7.2 kHz for 16 kHz output) with 4-lobe Blackman window.
  const cutoff = 0.9 * (targetRate / (2 * sourceRate));
  const halfWidth = Math.min(32, Math.max(4, Math.ceil(4 * ratio)));
  const twoPiCutoff = 2 * Math.PI * cutoff;
  const invHalfWidth = 1 / halfWidth;

  for (let i = 0; i < outLen; i++) {
    const center = i * ratio;
    const minIdx = Math.max(0, Math.ceil(center - halfWidth));
    const maxIdx = Math.min(input.length - 1, Math.floor(center + halfWidth));
    let sum = 0;
    let weightSum = 0;
    for (let j = minIdx; j <= maxIdx; j++) {
      const d = j - center;
      const sinc = Math.abs(d) < 1e-7 ? 1 : Math.sin(twoPiCutoff * d) / (twoPiCutoff * d);
      const u = 0.5 * (1 + d * invHalfWidth);
      const blackman = 0.42 - 0.5 * Math.cos(2 * Math.PI * u) + 0.08 * Math.cos(4 * Math.PI * u);
      const w = sinc * blackman;
      sum += input[j]! * w;
      weightSum += w;
    }
    out[i] = weightSum > 0 ? sum / weightSum : 0;
  }
  return out;
}

/** Encodes mono Float32 PCM chunks into a 16-bit 16kHz RIFF WAV base64 string with anti-aliased resampling. */
export function encodeFloat32WavBase64(chunks: readonly Float32Array[], sourceRate: number, targetRate = 16_000): string {
  const totalLen = chunks.reduce((sum, c) => sum + c.length, 0);
  const merged = new Float32Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  const resampled = resampleToTargetRate(merged, sourceRate, targetRate);
  const outLen = Math.max(1, resampled.length);
  const dataBytes = outLen * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeStr = (pos: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(pos + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < outLen; i++) {
    const sample = Math.max(-1, Math.min(1, resampled[i] ?? 0));
    view.setInt16(44 + i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return bytesToBase64(new Uint8Array(buf));
}

const MAX_WAV_BYTES = 24 * 1024 * 1024;
type Recording = {parts: Float32Array[][]; rate: number; vocabulary?: readonly string[]; transcript: string[]; pending?: Promise<DictationStopResult>};

/** Split without copying samples. Balance the parts to avoid a tiny final clip,
 * and look for a pause near each cut so a word isn't split between requests. */
export function dictationParts(chunks: Float32Array[], rate: number): Float32Array[][] {
  const capacity = Math.floor((MAX_WAV_BYTES - 44) / 2 * (rate / 16_000));
  let remaining = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  if (remaining <= capacity) return [chunks];
  const parts: Float32Array[][] = [];
  let index = 0, offset = 0;
  while (remaining) {
    const partCount = Math.ceil(remaining / capacity);
    const target = Math.ceil(remaining / partCount);
    let length = target;
    if (target < remaining) {
      // Measure 150 ms windows over the last five seconds before the cut.
      // Keep enough room for the rest without forcing an extra request.
      const start = Math.max(remaining - (partCount - 1) * capacity, target - Math.floor(rate * 5));
      const window = Math.floor(rate * 0.15);
      let energy = 0, lowest = Infinity, count = 0;
      for (let i = index, at = -offset; at < target; i++) {
        const chunk = chunks[i]!;
        for (let j = Math.max(0, start - at); j < chunk.length && at + j < target; j++) {
          energy += chunk[j]! ** 2;
          if (++count < window) continue;
          if (energy <= lowest) {
            lowest = energy;
            length = at + j + 1 - Math.floor(window / 2);
          }
          count = energy = 0;
        }
        at += chunk.length;
      }
    }
    const part: Float32Array[] = [];
    for (let left = length; left > 0;) {
      const chunk = chunks[index]!;
      const take = Math.min(left, chunk.length - offset);
      part.push(chunk.subarray(offset, offset + take));
      left -= take;
      offset += take;
      if (offset === chunk.length) {
        index++;
        offset = 0;
      }
    }
    parts.push(part);
    remaining -= length;
  }
  return parts;
}

/** Local / Custom STT dictation adapter over `getUserMedia` + daemon `speech.transcribe`,
 * using anti-aliased 16 kHz WAV encoding, AudioWorklet (with silent-sink fallback), post-grant
 * microphone ranking so Bluetooth earbuds don't hijack first-use dictation, and 24 MB payload guard. */
export function createLocalWhisperDictation(
  daemon: Daemon,
  getPrefs: () => DictationPreferences,
  getAccountId?: () => number | undefined,
): DictationApi {
  let stream: MediaStream | undefined;
  let audioCtx: AudioContext | undefined;
  let sourceNode: MediaStreamAudioSourceNode | undefined;
  let captureNode: AudioNode | undefined;
  let silentSink: GainNode | undefined;
  let chunks: Float32Array[] = [];
  let level = 0;
  let listening = false;
  let activeVocabulary: readonly string[] | undefined;
  let retainedRecording: Recording | undefined;

  const cleanup = () => {
    listening = false;
    try { sourceNode?.disconnect(); } catch {}
    sourceNode = undefined;
    try { captureNode?.disconnect(); } catch {}
    captureNode = undefined;
    try { silentSink?.disconnect(); } catch {}
    silentSink = undefined;
    try { void audioCtx?.close(); } catch {}
    audioCtx = undefined;
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
      stream = undefined;
    }
  };

  const pushSamples = (input: Float32Array) => {
    if (!input.length) return;
    chunks.push(input);
    let sum = 0;
    for (let i = 0; i < input.length; i++) sum += input[i]! * input[i]!;
    level = Math.min(1, Math.sqrt(sum / input.length) * 4.5);
  };

  const transcribeBuffer = async (audioBase64: string, vocabulary?: readonly string[]): Promise<{text: string; alreadyCleaned: true}> => {
    const prefs = getPrefs();
    const explicit = getAccountId?.();
    const accountId = explicit !== undefined ? explicit : await daemon.binding().then(b => b.accountId, () => undefined);
    const reply = (await daemon.mutate('speech.transcribe', {
      ...(accountId !== undefined ? {accountId} : {}),
      audioBase64,
      ...(vocabulary?.length ? {vocabulary: [...vocabulary]} : {}),
      stripFillers: prefs.stripFillers,
      applyCorrections: prefs.applyCorrections,
      trimSilence: true,
    })) as {text?: string};
    return {text: reply?.text ?? '', alreadyCleaned: true};
  };

  function transcribe(recording: Recording) {
    return recording.pending ??= transcribeParts(recording).finally(() => {recording.pending = undefined;});
  }

  async function transcribeParts(recording: Recording) {
    while (recording.parts.length && retainedRecording === recording) {
      const data = encodeFloat32WavBase64(recording.parts[0]!, recording.rate);
      const reply = await transcribeBuffer(data, recording.vocabulary);
      recording.transcript.push(reply.text);
      recording.parts.shift();
    }
    if (retainedRecording !== recording) return {text: '', alreadyCleaned: true};
    retainedRecording = undefined;
    return {text: recording.transcript.filter(Boolean).join(' '), alreadyCleaned: true};
  }

  async function startCapture() {
    const prefs = getPrefs();
    const preRanked = await enumerateRankedMicrophones(prefs.preferredMicIds);
    const chosen = preRanked[0];
    const audioConstraint: MediaTrackConstraints = chosen?.deviceId && chosen.deviceId !== 'default'
      ? {deviceId: {ideal: chosen.deviceId}, echoCancellation: true, noiseSuppression: true}
      : {echoCancellation: true, noiseSuppression: true};
    stream = await navigator.mediaDevices.getUserMedia({audio: audioConstraint});

    // Re-enumerate after permission grant when real device labels become visible so Bluetooth
    // headsets don't hijack first-use dictation unless explicitly ranked first by the user.
    try {
      const postRanked = await enumerateRankedMicrophones(prefs.preferredMicIds);
      const best = postRanked[0];
      const track = stream.getAudioTracks()[0];
      const activeId = track?.getSettings?.().deviceId;
      const activeLabel = track?.label ?? '';
      const activeIsBluetooth = BLUETOOTH_PATTERN.test(activeLabel);
      const userPreferredActive = activeId ? prefs.preferredMicIds[0] === activeId : false;
      if (best && best.deviceId && best.deviceId !== 'default' && best.deviceId !== activeId && !best.isBluetooth && (activeIsBluetooth || !userPreferredActive && !preRanked.some(d => !d.label.startsWith('Microphone ')))) {
        const betterStream = await navigator.mediaDevices.getUserMedia({
          audio: {deviceId: {exact: best.deviceId}, echoCancellation: true, noiseSuppression: true},
        }).catch(() => undefined);
        if (betterStream) {
          for (const oldTrack of stream.getTracks()) oldTrack.stop();
          stream = betterStream;
        }
      }
    } catch {
      // Keep the granted stream if post-grant re-enumeration fails.
    }

    audioCtx = new AudioContext();
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }
    sourceNode = audioCtx.createMediaStreamSource(stream);

    if (audioCtx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      try {
        // A file from the extension satisfies its script-src 'self' policy. A blob cannot.
        await audioCtx.audioWorklet.addModule(new URL('./dictation-worklet.js', import.meta.url));
        const worklet = new AudioWorkletNode(audioCtx, 'aux-dictation-capture', {numberOfInputs: 1, numberOfOutputs: 0});
        worklet.port.onmessage = event => {
          if (captureNode === worklet && event.data instanceof Float32Array) pushSamples(event.data);
        };
        sourceNode.connect(worklet);
        captureNode = worklet;
      } catch {
        // Older hosts may expose the API without supporting a worklet in this surface.
      }
    }

    if (!captureNode) {
      const processor = audioCtx.createScriptProcessor(4096, 1, 1);
      processor.onaudioprocess = event => {
        if (captureNode === processor) pushSamples(new Float32Array(event.inputBuffer.getChannelData(0)));
      };
      // Route through a zero-gain sink so ScriptProcessor pulls audio frames without outputting to speakers.
      silentSink = audioCtx.createGain();
      silentSink.gain.value = 0;
      sourceNode.connect(processor);
      processor.connect(silentSink);
      silentSink.connect(audioCtx.destination);
      captureNode = processor;
    }
  }

  return {
    async start(vocabulary) {
      cleanup();
      chunks = [];
      level = 0;
      activeVocabulary = vocabulary;
      retainedRecording = undefined;
      try {
        await startCapture();
        listening = true;
      } catch (error) {
        cleanup();
        if (error instanceof DOMException && error.name === 'NotAllowedError') {
          throw new Error(t('Check microphone access for Aux in System Settings › Privacy & Security › Microphone.'), {cause: error});
        }
        throw error;
      }
    },
    async progress() {
      return {listening, level, acceptsVocabulary: true};
    },
    async stop() {
      const rate = audioCtx?.sampleRate ?? 48_000;
      const recorded = chunks;
      chunks = [];
      cleanup();
      if (!recorded.length) return {text: '', alreadyCleaned: true};
      retainedRecording = {parts: dictationParts(recorded, rate), rate, vocabulary: activeVocabulary, transcript: []};
      return transcribe(retainedRecording);
    },
    async retry() {
      if (!retainedRecording) return {text: '', alreadyCleaned: true};
      return transcribe(retainedRecording);
    },
    discard() {
      retainedRecording = undefined;
      chunks = [];
      cleanup();
    },
  };
}

/** Unified dictation adapter that honors Settings › Voice (Custom API, downloaded Local models, Local CLI,
 * or macOS native `browserDictation` fallback) across Composer, New Tab, and Mini Popup. */
export function createConfiguredDictation(options: {
  loadDaemon: () => Promise<Daemon>;
  fallback?: DictationApi | undefined;
  getPrefs?: () => DictationPreferences;
  getAccountId?: () => number | undefined;
}): DictationApi {
  const getPrefs = options.getPrefs ?? (() => readDictationPreferences());
  let daemonAdapter: {daemon: Daemon; api: DictationApi} | undefined;
  let active: DictationApi | undefined;

  const ensureDaemonAdapter = (daemon: Daemon): DictationApi => {
    if (!daemonAdapter || daemonAdapter.daemon !== daemon) {
      daemonAdapter = {daemon, api: createLocalWhisperDictation(daemon, getPrefs, options.getAccountId)};
    }
    return daemonAdapter.api;
  };

  return {
    async start(vocabulary) {
      active = undefined;
      let status: DictationStatus | undefined;
      let daemon: Daemon | undefined;
      try {
        daemon = await options.loadDaemon();
        status = await fetchDictationStatus(daemon, options.getAccountId?.());
      } catch {
        // Daemon unavailable; fall back to browser native dictation when offered.
      }
      const mode = status?.config?.stt?.mode ?? 'system';
      const daemonReady = isDaemonSttReady(status);
      if (mode === 'custom' && !daemonReady) {
        throw new Error('Configure a Custom transcription URL in Settings › Voice.');
      }
      const canCaptureWebAudio = typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);
      if (daemon && daemonReady && canCaptureWebAudio) {
        const localApi = ensureDaemonAdapter(daemon);
        try {
          await localApi.start(vocabulary);
          active = localApi;
          return;
        } catch (error) {
          // Never silently fall back to macOS when a Custom API endpoint was explicitly chosen.
          if (mode === 'custom' || !options.fallback) throw error;
        }
      }
      if (mode !== 'custom' && options.fallback) {
        await options.fallback.start(vocabulary);
        active = options.fallback;
        return;
      }
      throw new Error('Dictation could not start.');
    },
    async progress() {
      return active ? active.progress() : {listening: false, level: 0};
    },
    async stop() {
      const current = active;
      if (!current) return {text: ''};
      if (!current.retry) active = undefined;
      return current.stop();
    },
    async retry() {
      if (!active?.retry) return {text: ''};
      return active.retry();
    },
    discard() {
      if (active?.discard) active.discard();
      else if (active) void active.stop().catch(() => {});
      active = undefined;
    },
  };
}

/** The API over chrome.auxBrowserPreferences, when the browser has dictation. A browser that takes a vocabulary is always
 * given one, empty when the Project has none: its bindings send an omitted one as null, which browsers through 702 refuse as
 * "Invalid dictation vocabulary". So is one whose progress could not be read: only a browser that answers without
 * `acceptsVocabulary` predates the argument (674) and is called without it. */
export function browserDictation(prefs: Record<string, unknown> | undefined): DictationApi | undefined {
  const start = prefs?.startDictation as DictationApi['start'] | undefined;
  if (!start) return undefined;
  const progress: DictationApi['progress'] = (prefs?.getDictationProgress as DictationApi['progress'] | undefined) ?? (() => Promise.resolve({}));
  return {
    async start(vocabulary) {
      const reply = await progress().catch(() => undefined);
      if (reply && !reply.acceptsVocabulary) return start();
      const words = vocabulary ?? [];
      try {
        return await start(words);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (words.length > 50 && /Invalid dictation vocabulary/i.test(message)) return start(words.slice(0, 50));
        throw error;
      }
    },
    progress,
    stop: prefs?.stopDictation as DictationApi['stop'],
  };
}
