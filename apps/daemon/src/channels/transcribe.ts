import {existsSync} from 'node:fs';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {capture} from '../launch.ts';
import {readSpeechConfig, resolveSpeechApiKey} from '../speech/config.ts';
import {parseWavPcm} from '../speech/preprocess.ts';
import {
  filterSttHallucinations,
  findInstalledLocalSttModel,
  normalizeSpeechPcm,
  transcribeFileWithSherpa,
  transcribeWithCustomOpenAi,
  trimSilencePcm,
} from '../speech/stt.ts';
import {
  findInstalledGgmlWhisperModel,
  transcribePcmWithWarmSherpa,
  tryTranscribeWithLoopbackWhisper,
} from '../speech/warm-stt.ts';

const TRANSCRIBE_TIMEOUT_MS = 60_000;
const SEARCH_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local', 'bin')];

const EXT_MIME: Readonly<Record<string, string>> = {
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.mpeg': 'audio/mpeg',
  '.webm': 'audio/webm',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.caf': 'audio/x-caf',
};

const findBin = (names: readonly string[]): string | undefined => {
  const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of [...new Set([...pathDirs, ...SEARCH_DIRS])]) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
};

export interface TranscribeVoiceNoteOptions {
  accountId?: number;
  bindings?: Bindings;
  fetchImpl?: typeof fetch;
}

/** Best-effort transcription for inbound channel voice notes: honors configured Custom STT
 * (forwarding native `.ogg`/`.m4a`/`.mp3`/`.wav` formats), then warm/installed on-device sherpa-onnx,
 * loopback `whisper-server`, and installed local CLIs (`mlx_whisper` / `whisper-cli` / `whisper`).
 * Returns undefined if no transcriber succeeds; never blocks message delivery. */
export async function transcribeVoiceNote(
  daemon: Daemon,
  file: string,
  options: TranscribeVoiceNoteOptions = {},
): Promise<string | undefined> {
  if (!existsSync(file)) return undefined;
  const ext = path.extname(file).toLowerCase();
  const saved = readSpeechConfig(daemon, options.accountId);

  // 1. Configured Custom STT endpoint (supports .ogg, .m4a, .mp3, .wav, .webm, .flac directly).
  if (saved.stt.mode === 'custom' && saved.stt.custom.baseUrl.trim()) {
    try {
      const audio = await readFile(file);
      const apiKey = await resolveSpeechApiKey(daemon, options.bindings, 'stt', options.accountId);
      const res = await transcribeWithCustomOpenAi(audio, {
        baseUrl: saved.stt.custom.baseUrl,
        apiKey,
        model: saved.stt.custom.model,
        language: saved.stt.custom.language || saved.stt.language || undefined,
        ...(saved.stt.custom.authHeader ? {authHeader: saved.stt.custom.authHeader} : {}),
        mimeType: EXT_MIME[ext] ?? 'application/octet-stream',
        filename: path.basename(file) || 'voice-note.audio',
        ...(options.fetchImpl ? {fetchImpl: options.fetchImpl} : {}),
      });
      const cleaned = filterSttHallucinations(res.text);
      if (cleaned) return cleaned;
    } catch {
      // Best-effort: fall through to local transcribers so inbound channel delivery never blocks.
    }
  }

  // 2. Warm/installed on-device sherpa-onnx & loopback whisper-server for WAV inputs.
  if (ext === '.wav') {
    const wavBytes = await readFile(file).catch(() => undefined);
    const parsed = wavBytes ? parseWavPcm(wavBytes) : undefined;
    const installed = findInstalledLocalSttModel(daemon, saved.stt.modelId);
    if (installed) {
      if (parsed) {
        try {
          const vad = trimSilencePcm(parsed.pcm, parsed.sampleRate);
          if (!vad.hadSpeech) return undefined;
          const warm = await transcribePcmWithWarmSherpa(daemon, normalizeSpeechPcm(vad.pcm), parsed.sampleRate, installed, {
            language: saved.stt.language || undefined,
            threads: Math.max(2, Math.min(8, Math.floor(os.cpus().length / 2) || 4)),
          });
          const cleaned = warm ? filterSttHallucinations(warm.rawText, vad) : '';
          if (cleaned) return cleaned;
        } catch {
          // Fall through to cold sherpa CLI.
        }
      }
      try {
        const res = await transcribeFileWithSherpa(daemon, file, installed, saved.stt.language || undefined);
        const cleaned = filterSttHallucinations(res.rawText);
        if (cleaned) return cleaned;
      } catch {
        // Fall through to loopback / CLI options.
      }
    }
    if (wavBytes) {
      try {
        const res = await tryTranscribeWithLoopbackWhisper(daemon, wavBytes, {
          language: saved.stt.language || undefined,
          ...(options.fetchImpl ? {fetchImpl: options.fetchImpl} : {}),
        });
        const cleaned = res ? filterSttHallucinations(res.text) : '';
        if (cleaned) return cleaned;
      } catch {
        // Fall through to cold CLIs.
      }
    }
  }

  // 3. Cold local CLIs (mlx_whisper / whisper-cli / whisper).
  const mlx = findBin(['mlx_whisper']);
  if (mlx) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'aux-voice-'));
    try {
      const args = [file, '--output-format', 'txt', '--output-dir', dir];
      if (saved.stt.language) args.push('--language', saved.stt.language);
      const res = await capture(daemon, mlx, args, {timeoutMs: TRANSCRIBE_TIMEOUT_MS});
      if (res.exitCode === 0) {
        const stem = path.basename(file, path.extname(file));
        const txt = await readFile(path.join(dir, `${stem}.txt`), 'utf8').catch(() => '');
        const cleaned = filterSttHallucinations(txt);
        if (cleaned) return cleaned;
      }
    } catch {
      // fall through
    } finally {
      await rm(dir, {recursive: true, force: true}).catch(() => {});
    }
  }
  const whisperCli = ext === '.wav' ? findBin(['whisper-cli']) : undefined;
  if (whisperCli) {
    try {
      const args = ['-f', file, '-nt'];
      const ggmlModel = findInstalledGgmlWhisperModel();
      if (ggmlModel) args.unshift('-m', ggmlModel);
      if (saved.stt.language) args.push('-l', saved.stt.language);
      const res = await capture(daemon, whisperCli, args, {timeoutMs: TRANSCRIBE_TIMEOUT_MS});
      if (res.exitCode === 0) {
        const cleaned = filterSttHallucinations(res.stdout);
        if (cleaned) return cleaned;
      }
    } catch {
      // fall through
    }
  }
  const whisper = findBin(['whisper']);
  if (whisper) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'aux-voice-'));
    try {
      const args = [file, '--output_format', 'txt', '--output_dir', dir];
      if (saved.stt.language) args.push('--language', saved.stt.language);
      const res = await capture(daemon, whisper, args, {timeoutMs: TRANSCRIBE_TIMEOUT_MS});
      if (res.exitCode === 0) {
        const stem = path.basename(file, path.extname(file));
        const txt = await readFile(path.join(dir, `${stem}.txt`), 'utf8').catch(() => '');
        const cleaned = filterSttHallucinations(txt);
        if (cleaned) return cleaned;
      }
    } catch {
      // fall through
    } finally {
      await rm(dir, {recursive: true, force: true}).catch(() => {});
    }
  }
  return undefined;
}
