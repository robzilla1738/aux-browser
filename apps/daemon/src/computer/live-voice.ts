import {z} from 'zod';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {DaemonError} from '../errors.ts';
import {endpointHostOf, readSpeechConfig, type SpeechConfig} from '../speech/config.ts';
import {encodeWavPcm} from '../speech/preprocess.ts';
import {cleanTranscriptTextSync, transcribeAudio} from '../speech/stt.ts';
import {parseLiveIntent} from './live-intent.ts';
import {prewarmStt} from '../speech/warm-stt.ts';

const voice = z.object({type: z.literal('live'), event: z.literal('voice'), id: z.uuid()}).strict();
const cancel = z.object({type: z.literal('live'), event: z.enum(['cancelTranscription', 'mute'])}).strict();
const clip = z.object({
  type: z.literal('live'),
  event: z.literal('transcribe'),
  microphone: z.uuid(),
  id: z.uuid(),
  pcm: z.string().optional(),
  rawText: z.string().min(1).optional(),
  more: z.boolean().optional(),
  chunkIndex: z.number().int().min(0).optional(),
  final: z.boolean().optional(),
}).strict();
export const voiceEvents = [voice, cancel, clip] as const;
type VoiceEvent = z.infer<typeof voice> | z.infer<typeof cancel> | z.infer<typeof clip>;
type Dictation = SpeechConfig['stt'];

// Generous safety cap (~10 minutes of 16 kHz mono 16-bit PCM) so runaway chunking cannot OOM the daemon.
const MAX_UTTERANCE_PCM_BYTES = 16_000 * 2 * 600;
const MAX_ERROR_TEXT_LEN = 360;

export type VoiceTranscribeInput =
  | {rawText: string}
  | {pcm16: Int16Array; sampleRate?: number; audioBase64?: string}
  | {audioBase64: string};

/** Formats a safe, host-only, credential-free error string for `liveTranscript` (`failed: true`). */
export function formatLiveVoiceError(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const sanitized = raw
    .replace(/https?:\/\/[^\s"'<>]+/gi, match => endpointHostOf(match))
    .replace(/\b(?:Bearer|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '[redacted]')
    .replace(/\b(?:sk|gsk|dg|pk|api|key)[_-][A-Za-z0-9_-]{8,}/gi, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_ERROR_TEXT_LEN);
  return sanitized || 'Dictation failed. Check Settings › Voice.';
}

/** Dictation edits prose in place. In Slipstream the same words can cancel
 * pending work or replace a field value from the previous turn. */
export function preserveSpokenIntent(raw: string, cleaned: string): string {
  const intent = parseLiveIntent(raw);
  if (intent.kind === 'interrupt' || intent.kind === 'stop' || intent.kind === 'stopWatch') return raw.trim();
  const value = cleaned.trim();
  if (!value || !intent.isCorrection) return value;
  const next = parseLiveIntent(value);
  if (intent.kind === 'correct' && next.kind !== 'correct') return 'make that ' + value;
  return next.isCorrection ? value : 'Actually, ' + value;
}

/** Synchronous 1-hop cleanup for System speech commands using the account's cached Dictation settings. */
export function cleanSpokenCommand(daemon: Daemon, accountId: number, rawText: string): string {
  const {stripFillers, applyCorrections} = readSpeechConfig(daemon, accountId).stt;
  return preserveSpokenIntent(rawText, cleanTranscriptTextSync(rawText, {stripFillers, applyCorrections}).text);
}

export function liveVoice(daemon: Daemon, bindings: Bindings, accountId: number, assertCurrent: () => void) {
  return {
    async selection() {
      assertCurrent();
      const stt = readSpeechConfig(daemon, accountId).stt;
      if (stt.mode === 'custom' && !stt.custom.baseUrl.trim()) {
        throw new DaemonError('PRECONDITION_FAILED', 'Configure a Custom transcription URL in Settings › Voice.');
      }
      return stt;
    },
    async transcribe(selection: Dictation, input: VoiceTranscribeInput, signal: AbortSignal) {
      assertCurrent();
      const current = readSpeechConfig(daemon, accountId).stt;
      signal.throwIfAborted();
      // Never reroute an active microphone to a different engine mode or endpoint URL;
      // allow benign tweaks (fillers, corrections, language, model) to hot-refresh cleanly.
      const routingChanged =
        selection.mode !== current.mode
        || (selection.mode === 'custom' && selection.custom.baseUrl !== current.custom.baseUrl);
      if (routingChanged) {
        throw new Error('Voice settings changed. Restart the mic to use the new voice engine.');
      }
      const engine = current.mode === 'system' ? 'macos-native' : current.mode;
      const audioRequest = 'rawText' in input
        ? {rawText: input.rawText}
        : 'pcm16' in input && input.pcm16
          ? {pcm16: input.pcm16, sampleRate: input.sampleRate ?? 16_000}
          : input.audioBase64
            ? {audioBase64: input.audioBase64}
            : {};
      const result = await transcribeAudio(daemon, {accountId, engine, ...audioRequest}, {bindings, signal});
      if (result.fallbackToNative || result.engine === 'unavailable') {
        throw new Error('Dictation engine unavailable. Check Settings › Voice.');
      }
      return preserveSpokenIntent(result.rawText ?? result.text, result.text);
    },
    cleanSpoken(rawText: string) {
      assertCurrent();
      return cleanSpokenCommand(daemon, accountId, rawText);
    },
    cleanSpokenCommand(rawText: string) {
      assertCurrent();
      return cleanSpokenCommand(daemon, accountId, rawText);
    },
    async prewarm() {
      try {
        assertCurrent();
      } catch {
        return;
      }
      await prewarmStt(daemon, bindings, accountId);
    },
  };
}

export type LiveVoiceController =
  Pick<ReturnType<typeof liveVoice>, 'selection' | 'transcribe'>
  & Partial<Pick<ReturnType<typeof liveVoice>, 'prewarm' | 'cleanSpoken' | 'cleanSpokenCommand'>>;

interface PartialUtterance {
  chunks: Array<{order: number; seq: number; bytes: Buffer}>;
  totalBytes: number;
}

/** Single-use replies go only to the microphone which requested them. Multiple utterances may transcribe
 * concurrently without cancelling each other; explicit cancelTranscription, mute, or a new voice session
 * aborts all in-flight transcriptions and clears buffered chunks. No audio, credentials or uncleaned dictation is retained. */
export function voiceChannel(voice: LiveVoiceController, send: (reply: object) => void) {
  let microphone: {id: string; selection: Dictation} | undefined;
  let voiceSetup: AbortController | undefined;
  const inFlight = new Map<string, AbortController>();
  const partialChunks = new Map<string, PartialUtterance>();

  function cancel(mute = true) {
    voiceSetup?.abort();
    voiceSetup = undefined;
    for (const controller of inFlight.values()) controller.abort();
    inFlight.clear();
    partialChunks.clear();
    if (mute) microphone = undefined;
  }

  async function receive(event: VoiceEvent) {
    if (event.event === 'mute' || event.event === 'cancelTranscription') {
      cancel(event.event === 'mute');
      return;
    }
    if (event.event === 'voice') {
      cancel(true);
      const request = new AbortController();
      voiceSetup = request;
      try {
        const selection = await voice.selection();
        if (request.signal.aborted) return;
        microphone = {id: event.id, selection};
        void Promise.resolve().then(() => voice.prewarm?.()).catch(() => {});
        send({command: 'liveVoice', id: event.id, mode: selection.mode, language: selection.language});
      } catch (error) {
        if (!request.signal.aborted) {
          send({command: 'liveTranscript', id: event.id, text: formatLiveVoiceError(error), failed: true});
        }
      } finally {
        if (voiceSetup === request) voiceSetup = undefined;
      }
      return;
    }
    if (event.event !== 'transcribe' || !microphone || microphone.id !== event.microphone) return;
    const {selection} = microphone;
    const system = selection.mode === 'system';
    const isContinuation = event.more === true || event.final === false;

    if (system) {
      if (!event.rawText || event.pcm !== undefined || isContinuation) {
        send({command: 'liveTranscript', id: event.id, text: 'Wrong input for voice selection.', failed: true});
        return;
      }
    } else {
      if (event.rawText !== undefined) {
        partialChunks.delete(event.id);
        send({command: 'liveTranscript', id: event.id, text: 'Wrong input for voice selection.', failed: true});
        return;
      }
      if (isContinuation) {
        try {
          if (!event.pcm) throw new Error('Invalid audio');
          const chunkBytes = decodePcmBytes(event.pcm);
          let entry = partialChunks.get(event.id);
          if (!entry) {
            entry = {chunks: [], totalBytes: 0};
            partialChunks.set(event.id, entry);
          }
          if (entry.totalBytes + chunkBytes.length > MAX_UTTERANCE_PCM_BYTES) {
            throw new Error('Recording exceeded maximum length.');
          }
          entry.chunks.push({
            order: event.chunkIndex ?? entry.chunks.length,
            seq: entry.chunks.length,
            bytes: chunkBytes,
          });
          entry.totalBytes += chunkBytes.length;
        } catch (error) {
          partialChunks.delete(event.id);
          send({command: 'liveTranscript', id: event.id, text: formatLiveVoiceError(error), failed: true});
        }
        return;
      }
    }

    inFlight.get(event.id)?.abort();
    const request = new AbortController();
    inFlight.set(event.id, request);
    const pending = partialChunks.get(event.id);
    partialChunks.delete(event.id);

    try {
      let input: VoiceTranscribeInput;
      if (system) {
        input = {rawText: event.rawText!};
      } else if (pending) {
        if (event.pcm) {
          const tail = decodePcmBytes(event.pcm);
          if (pending.totalBytes + tail.length > MAX_UTTERANCE_PCM_BYTES) {
            throw new Error('Recording exceeded maximum length.');
          }
          pending.chunks.push({
            order: event.chunkIndex ?? pending.chunks.length,
            seq: pending.chunks.length,
            bytes: tail,
          });
        }
        pending.chunks.sort((a, b) => a.order - b.order || a.seq - b.seq);
        const combined = Buffer.concat(pending.chunks.map(c => c.bytes));
        input = pcmInputFromBytes(combined);
      } else {
        if (!event.pcm) throw new Error('Invalid audio');
        input = pcmInputFromBytes(decodePcmBytes(event.pcm));
      }
      request.signal.throwIfAborted();
      const text = await voice.transcribe(selection, input, request.signal);
      if (!request.signal.aborted) send({command: 'liveTranscript', id: event.id, text, failed: false});
    } catch (error) {
      if (!request.signal.aborted) {
        send({command: 'liveTranscript', id: event.id, text: formatLiveVoiceError(error), failed: true});
      }
    } finally {
      if (inFlight.get(event.id) === request) inFlight.delete(event.id);
    }
  }
  return {receive, cancel};
}

function decodePcmBytes(base64: string): Buffer {
  const bytes = Buffer.from(base64, 'base64');
  if (!bytes.length || bytes.length % 2 || bytes.toString('base64') !== base64) throw new Error('Invalid audio');
  return bytes;
}

function pcmInputFromBytes(bytes: Buffer): VoiceTranscribeInput {
  if (!bytes.length || bytes.length % 2) throw new Error('Invalid audio');
  const pcm16 = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2);
  let wavBase64: string | undefined;
  return {
    pcm16,
    sampleRate: 16_000,
    get audioBase64() {
      wavBase64 ??= encodeWavPcm(pcm16, 16_000).toString('base64');
      return wavBase64;
    },
  };
}
