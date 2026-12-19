// Downloadable on-device speech runtime and neural TTS/STT model manager:
// pre-flight disk-space check, HTTP Range resume support, streaming progress & speed,
// AbortController cancellation, explicit SHA-256 verification phase, safe tar.bz2 extraction,
// atomic activation, pinned-version update detection, and clean deletion.
import {createHash} from 'node:crypto';
import {createReadStream, createWriteStream, existsSync, readFileSync, readdirSync, statSync} from 'node:fs';
import {mkdir, mkdtemp, rename, rm, statfs, writeFile} from 'node:fs/promises';
import path from 'node:path';
import type {Daemon} from '../daemon.ts';
import {DaemonError} from '../errors.ts';
import {capture} from '../launch.ts';
import {
  ALL_SPEECH_MODELS,
  findSpeechModel,
  SHERPA_RUNTIME_SPEC,
  STT_MODELS,
  TTS_MODELS,
  type SpeechModelSpec,
} from './catalog.ts';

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

export interface InstalledModelPaths {
  spec: SpeechModelSpec;
  dir: string;
  installedSha256?: string;
  updateAvailable: boolean;
}

const INSTALLED_MARKER = '.aux-installed.json';
const RUNTIME_BIN_TTS = 'sherpa-onnx-offline-tts';
const RUNTIME_BIN_STT = 'sherpa-onnx-offline';

class DownloadFailure extends Error {
  readonly code: DownloadErrorCode;
  readonly neededBytes?: number;
  readonly freeBytes?: number;
  constructor(code: DownloadErrorCode, message: string, extra?: {neededBytes?: number; freeBytes?: number}) {
    super(message);
    this.code = code;
    if (extra?.neededBytes !== undefined) this.neededBytes = extra.neededBytes;
    if (extra?.freeBytes !== undefined) this.freeBytes = extra.freeBytes;
  }
}

/** Resolves Aux's dedicated on-device speech storage root: `~/Library/Application Support/dev.aux.speech` in product
 * (outside denied Control/Tasks roots so supervised sherpa-onnx runs cleanly, and outside Caches/Aux), or a test home
 * sibling (`<AUX_HOME>/speech-models`) / `AUX_SPEECH_HOME` override in tests. */
export function speechRoot(daemon: Daemon): string {
  const override = process.env.AUX_SPEECH_HOME?.trim();
  if (override && path.isAbsolute(override)) return path.normalize(override);
  const cliHome = daemon.config.agentCliHome;
  if (cliHome) {
    return path.basename(cliHome) === 'dev.aux.agent-cli'
      ? path.join(path.dirname(cliHome), 'dev.aux.speech')
      : path.join(path.dirname(cliHome), 'speech-models');
  }
  return path.join(daemon.config.cacheHome, 'speech-models');
}

export function runtimeDirOf(daemon: Daemon): string {
  return path.join(speechRoot(daemon), 'runtime', SHERPA_RUNTIME_SPEC.dirName);
}

export function runtimeBinaryPaths(daemon: Daemon): {ttsBin: string; sttBin: string; libDir: string} {
  const dir = runtimeDirOf(daemon);
  return {
    ttsBin: path.join(dir, 'bin', RUNTIME_BIN_TTS),
    sttBin: path.join(dir, 'bin', RUNTIME_BIN_STT),
    libDir: path.join(dir, 'lib'),
  };
}

function readMarker(dir: string): {id?: string; sha256?: string; version?: string} | undefined {
  const file = path.join(dir, INSTALLED_MARKER);
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {id?: unknown; sha256?: unknown; version?: unknown};
    return {
      ...(typeof parsed.id === 'string' ? {id: parsed.id} : {}),
      ...(typeof parsed.sha256 === 'string' ? {sha256: parsed.sha256} : {}),
      ...(typeof parsed.version === 'string' ? {version: parsed.version} : {}),
    };
  } catch {
    return undefined;
  }
}

export function isRuntimeInstalled(daemon: Daemon): boolean {
  const {ttsBin, sttBin, libDir} = runtimeBinaryPaths(daemon);
  return Boolean(readMarker(runtimeDirOf(daemon)))
    && existsSync(ttsBin)
    && existsSync(sttBin)
    && existsSync(path.join(libDir, 'libonnxruntime.dylib'));
}

export function modelDirOf(daemon: Daemon, spec: SpeechModelSpec): string {
  return path.join(speechRoot(daemon), 'models', spec.id);
}

export function isModelInstalled(daemon: Daemon, spec: SpeechModelSpec): boolean {
  const dir = modelDirOf(daemon, spec);
  if (!readMarker(dir)) return false;
  return spec.requiredFiles.every(rel => existsSync(path.join(dir, rel)));
}

export function installedModelPaths(daemon: Daemon, modelId: string): InstalledModelPaths | undefined {
  const spec = findSpeechModel(modelId);
  if (!spec || !isModelInstalled(daemon, spec)) return undefined;
  const dir = modelDirOf(daemon, spec);
  const marker = readMarker(dir);
  const installedSha256 = marker?.sha256;
  const updateAvailable = Boolean(installedSha256 && installedSha256.toLowerCase() !== spec.sha256.toLowerCase());
  return {spec, dir, ...(installedSha256 ? {installedSha256} : {}), updateAvailable};
}

export function listInstalledSpeechModels(daemon: Daemon): InstalledModelPaths[] {
  const installed: InstalledModelPaths[] = [];
  for (const spec of ALL_SPEECH_MODELS) {
    const found = installedModelPaths(daemon, spec.id);
    if (found) installed.push(found);
  }
  return installed;
}

function directorySizeBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, {withFileTypes: true});
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      try {
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile()) total += statSync(full).size;
      } catch {
        // Ignore transient entries.
      }
    }
  }
  return total;
}

export function getSpeechDiskUsage(daemon: Daemon, modelId: string): number {
  const spec = findSpeechModel(modelId);
  if (!spec || !isModelInstalled(daemon, spec)) return 0;
  return directorySizeBytes(modelDirOf(daemon, spec));
}

async function checkFreeDiskSpace(
  rootDir: string,
  neededBytes: number,
  freeBytesProvider?: () => Promise<number>,
): Promise<void> {
  let freeBytes: number | undefined;
  if (freeBytesProvider) {
    freeBytes = await freeBytesProvider();
  } else {
    try {
      await mkdir(rootDir, {recursive: true});
      const stats = await statfs(rootDir);
      freeBytes = Number(stats.bavail) * Number(stats.bsize);
    } catch {
      return;
    }
  }
  if (Number.isFinite(freeBytes) && freeBytes < neededBytes) {
    throw new DownloadFailure('no-space', `Not enough space: needs ${Math.ceil(neededBytes / 1_000_000)} MB, ${Math.floor(freeBytes / 1_000_000)} MB free.`, {
      neededBytes,
      freeBytes,
    });
  }
}

async function sha256File(filePath: string, signal: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  const stream = createReadStream(filePath);
  for await (const chunk of stream) {
    if (signal.aborted) {
      stream.destroy();
      throw new Error('Download cancelled.');
    }
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

/** Downloads `url` to `partFile` with HTTP Range resume support, then verifies SHA-256 over the full archive. */
async function downloadWithResumeAndVerify(
  url: string,
  partFile: string,
  expectedSha256: string,
  expectedSizeBytes: number,
  signal: AbortSignal,
  onProgress: (downloadedBytes: number, totalBytes: number, speedBytesPerSec: number) => void,
  onVerifying: () => void,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<void> {
  await mkdir(path.dirname(partFile), {recursive: true});
  let existingBytes = 0;
  if (existsSync(partFile)) {
    try {
      existingBytes = statSync(partFile).size;
      if (expectedSizeBytes > 0 && existingBytes > expectedSizeBytes) {
        await rm(partFile, {force: true});
        existingBytes = 0;
      }
    } catch {
      existingBytes = 0;
    }
  }

  // If the full archive is already in `.partial`, skip straight to verification.
  if (!(expectedSizeBytes > 0 && existingBytes === expectedSizeBytes)) {
    const attemptFetch = async (resumeOffset: number): Promise<{response: Response; offset: number}> => {
      const headers: Record<string, string> = {};
      if (resumeOffset > 0) headers.Range = `bytes=${resumeOffset}-`;
      let response: Response;
      try {
        response = await fetchImpl(url, {redirect: 'follow', headers, signal});
      } catch (error) {
        if (signal.aborted) throw new Error('Download cancelled.');
        throw new DownloadFailure('network', error instanceof Error ? error.message : 'Download stopped. Check your connection.');
      }
      if (response.status === 416 && resumeOffset > 0) {
        await rm(partFile, {force: true}).catch(() => {});
        return attemptFetch(0);
      }
      if (response.status === 200 && resumeOffset > 0) {
        // Server ignored Range and sent full payload from byte 0.
        return {response, offset: 0};
      }
      if (!response.ok || !response.body) {
        throw new DownloadFailure('network', `Download failed (${response.status} ${response.statusText || 'HTTP error'}).`);
      }
      return {response, offset: response.status === 206 ? resumeOffset : 0};
    };

    const {response, offset} = await attemptFetch(existingBytes);
    const contentLengthHeader = response.headers.get('content-length');
    const remaining = contentLengthHeader ? Number(contentLengthHeader) || 0 : 0;
    const totalBytes = remaining > 0 ? offset + remaining : expectedSizeBytes;
    const out = createWriteStream(partFile, {flags: offset > 0 ? 'a' : 'w', mode: 0o600});
    const reader = response.body!.getReader();
    let downloaded = offset;
    let sessionBytes = 0;
    const startedAt = performance.now();
    let lastReportAt = 0;

    try {
      while (true) {
        if (signal.aborted) throw new Error('Download cancelled.');
        const {done, value} = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        downloaded += value.byteLength;
        sessionBytes += value.byteLength;
        if (!out.write(value)) {
          await new Promise<void>((resolve, reject) => {
            const onDrain = () => {
              out.off('error', onError);
              resolve();
            };
            const onError = (err: Error) => {
              out.off('drain', onDrain);
              reject(err);
            };
            out.once('drain', onDrain);
            out.once('error', onError);
          });
        }
        const now = performance.now();
        if (now - lastReportAt >= 150) {
          const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
          onProgress(downloaded, totalBytes, Math.round(sessionBytes / elapsedSec));
          lastReportAt = now;
        }
      }
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => reject(err);
        out.once('error', onError);
        out.end(() => {
          out.off('error', onError);
          resolve();
        });
      });
    } catch (error) {
      if (signal.aborted) {
        out.destroy();
        throw new Error('Download cancelled.');
      }
      // Flush already-received bytes to the `.part` file so a retry resumes with HTTP Range.
      await new Promise<void>(resolve => {
        out.once('error', () => resolve());
        out.end(() => resolve());
      });
      throw error instanceof DownloadFailure
        ? error
        : new DownloadFailure('network', error instanceof Error ? error.message : 'Download stopped. Check your connection.');
    }

    const elapsedSec = Math.max(0.05, (performance.now() - startedAt) / 1000);
    onProgress(downloaded, totalBytes || downloaded, Math.round(sessionBytes / elapsedSec));
  }

  onVerifying();
  if (expectedSha256) {
    const actualSha256 = await sha256File(partFile, signal);
    if (actualSha256 !== expectedSha256.toLowerCase()) {
      await rm(partFile, {force: true}).catch(() => {});
      throw new DownloadFailure('checksum', 'The download didn’t match. Try again.');
    }
  }
}

/** Validates archive entries to prevent path traversal and extracts `.tar.bz2` cleanly into `destDir`. */
async function extractTarBz2Safely(
  daemon: Daemon,
  archivePath: string,
  destDir: string,
): Promise<void> {
  const tarBin = existsSync('/usr/bin/tar') ? '/usr/bin/tar' : 'tar';
  const listRes = await capture(daemon, tarBin, ['-tjf', archivePath], {timeoutMs: 60_000});
  if (listRes.exitCode !== 0) {
    throw new DownloadFailure('checksum', listRes.stderr.trim() || 'Could not inspect downloaded archive.');
  }
  for (const rawLine of listRes.stdout.split('\n')) {
    const entry = rawLine.trim();
    if (!entry) continue;
    if (entry.startsWith('/') || entry.split('/').includes('..')) {
      throw new DownloadFailure('checksum', `Refusing archive with unsafe path entry: ${entry}`);
    }
  }
  const extractRes = await capture(daemon, tarBin, ['-xjf', archivePath, '-C', destDir], {timeoutMs: 180_000});
  if (extractRes.exitCode !== 0) {
    throw new DownloadFailure('unknown', extractRes.stderr.trim() || 'Could not extract downloaded archive.');
  }
}

interface ActiveDownload {
  state: SpeechDownloadState;
  controller: AbortController;
  promise: Promise<void>;
}

const downloadsByDaemon = new WeakMap<Daemon, Map<string, ActiveDownload>>();
const runtimeInstallByDaemon = new WeakMap<Daemon, Promise<void>>();

function downloadMap(daemon: Daemon): Map<string, ActiveDownload> {
  let map = downloadsByDaemon.get(daemon);
  if (!map) {
    map = new Map();
    downloadsByDaemon.set(daemon, map);
  }
  return map;
}

export function getSpeechDownloadStates(daemon: Daemon): Record<string, SpeechDownloadState> {
  const out: Record<string, SpeechDownloadState> = {};
  for (const [id, entry] of downloadMap(daemon)) {
    out[id] = {...entry.state};
  }
  return out;
}

function emitProgress(daemon: Daemon, state: SpeechDownloadState): void {
  try {
    void daemon.bus?.emit('speech:download-progress', {...state});
  } catch {
    // Bus is optional in standalone unit tests.
  }
}

/** Ensures the shared Apple Silicon `sherpa-onnx` runtime is installed atomically under `<speechHome>/runtime/`. */
async function ensureRuntimeInstalled(
  daemon: Daemon,
  signal: AbortSignal,
  onProgress: (downloadedBytes: number, totalBytes: number, speedBytesPerSec: number) => void,
  onVerifying: () => void,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<void> {
  if (isRuntimeInstalled(daemon)) return;
  const inflight = runtimeInstallByDaemon.get(daemon);
  if (inflight) {
    await inflight;
    return;
  }

  const task = (async () => {
    const root = speechRoot(daemon);
    const runtimeParent = path.join(root, 'runtime');
    const partialDir = path.join(root, '.partial');
    const stagingParent = path.join(root, '.staging');
    await mkdir(runtimeParent, {recursive: true});
    await mkdir(partialDir, {recursive: true});
    await mkdir(stagingParent, {recursive: true});
    const partFile = path.join(partialDir, `${SHERPA_RUNTIME_SPEC.id}.tar.bz2.part`);
    const staging = await mkdtemp(path.join(stagingParent, 'runtime-'));
    const extractDir = path.join(staging, 'extracted');
    await mkdir(extractDir, {recursive: true});
    try {
      await downloadWithResumeAndVerify(
        SHERPA_RUNTIME_SPEC.url,
        partFile,
        SHERPA_RUNTIME_SPEC.sha256,
        SHERPA_RUNTIME_SPEC.sizeBytes,
        signal,
        onProgress,
        onVerifying,
        fetchImpl,
      );
      if (signal.aborted) throw new Error('Download cancelled.');
      await extractTarBz2Safely(daemon, partFile, extractDir);
      const extractedRoot = path.join(extractDir, SHERPA_RUNTIME_SPEC.dirName);
      if (!existsSync(path.join(extractedRoot, 'bin', RUNTIME_BIN_TTS)) || !existsSync(path.join(extractedRoot, 'bin', RUNTIME_BIN_STT))) {
        throw new DownloadFailure('checksum', 'Downloaded speech runtime archive is missing required executables.');
      }
      await writeFile(
        path.join(extractedRoot, INSTALLED_MARKER),
        `${JSON.stringify({id: SHERPA_RUNTIME_SPEC.id, version: SHERPA_RUNTIME_SPEC.version, sha256: SHERPA_RUNTIME_SPEC.sha256, installedAt: new Date().toISOString()}, null, 2)}\n`,
        'utf8',
      );
      const target = runtimeDirOf(daemon);
      await rm(target, {recursive: true, force: true}).catch(() => {});
      await rename(extractedRoot, target);
      await rm(partFile, {force: true}).catch(() => {});
    } finally {
      await rm(staging, {recursive: true, force: true}).catch(() => {});
    }
  })();

  runtimeInstallByDaemon.set(daemon, task);
  try {
    await task;
  } finally {
    if (runtimeInstallByDaemon.get(daemon) === task) runtimeInstallByDaemon.delete(daemon);
  }
}

export interface DownloadModelOptions {
  fetchImpl?: typeof fetch;
  /** Override URL/sha256 in tests so unit tests can verify streaming download + checksum without internet access. */
  specOverride?: SpeechModelSpec;
  skipRuntime?: boolean;
  /** Optional free-bytes hook for testing low-disk-space handling deterministically. */
  freeBytesProvider?: () => Promise<number>;
  onComplete?: () => void;
}

/** Starts (or joins) downloading, SHA-256 verifying, and atomically installing a catalog speech model. */
export function startSpeechModelDownload(
  daemon: Daemon,
  modelId: string,
  options: DownloadModelOptions = {},
): {state: SpeechDownloadState; done: Promise<void>} {
  const spec = options.specOverride ?? findSpeechModel(modelId);
  if (!spec) {
    throw new DaemonError('BAD_REQUEST', `Unknown speech model: ${modelId}`);
  }
  const map = downloadMap(daemon);
  const existing = map.get(spec.id);
  if (existing && (existing.state.phase === 'downloading-runtime' || existing.state.phase === 'downloading-model' || existing.state.phase === 'verifying' || existing.state.phase === 'extracting')) {
    return {state: {...existing.state}, done: existing.promise};
  }

  const installed = installedModelPaths(daemon, spec.id);
  if (installed && !installed.updateAvailable && (options.skipRuntime || isRuntimeInstalled(daemon))) {
    const ready: SpeechDownloadState = {
      modelId: spec.id,
      phase: 'ready',
      downloadedBytes: spec.sizeBytes,
      totalBytes: spec.sizeBytes,
      percent: 100,
      speedBytesPerSec: 0,
    };
    return {state: ready, done: Promise.resolve()};
  }

  const controller = new AbortController();
  const needsRuntime = !options.skipRuntime && !isRuntimeInstalled(daemon);
  const combinedTotal = spec.sizeBytes + (needsRuntime ? SHERPA_RUNTIME_SPEC.sizeBytes : 0);
  const requiredSpaceBytes = spec.sizeBytes + spec.extractedBytes
    + (needsRuntime ? SHERPA_RUNTIME_SPEC.sizeBytes + SHERPA_RUNTIME_SPEC.extractedBytes : 0);

  const state: SpeechDownloadState = {
    modelId: spec.id,
    phase: needsRuntime ? 'downloading-runtime' : 'downloading-model',
    downloadedBytes: 0,
    totalBytes: combinedTotal,
    percent: 0,
    speedBytesPerSec: 0,
  };

  const update = (patch: Partial<SpeechDownloadState>) => {
    Object.assign(state, patch);
    emitProgress(daemon, state);
  };

  const promise = (async () => {
    const root = speechRoot(daemon);
    const modelsParent = path.join(root, 'models');
    const partialDir = path.join(root, '.partial');
    const stagingParent = path.join(root, '.staging');
    const partFile = path.join(partialDir, `${spec.id}.tar.bz2.part`);
    let staging: string | undefined;

    try {
      await checkFreeDiskSpace(root, requiredSpaceBytes, options.freeBytesProvider);
      await mkdir(modelsParent, {recursive: true});
      await mkdir(partialDir, {recursive: true});
      await mkdir(stagingParent, {recursive: true});
      staging = await mkdtemp(path.join(stagingParent, `${spec.id}-`));
      const extractDir = path.join(staging, 'extracted');
      await mkdir(extractDir, {recursive: true});

      let runtimeOffset = 0;
      if (needsRuntime) {
        update({phase: 'downloading-runtime'});
        await ensureRuntimeInstalled(
          daemon,
          controller.signal,
          (dl, total, speed) => {
            const totalAll = (total || SHERPA_RUNTIME_SPEC.sizeBytes) + spec.sizeBytes;
            update({
              phase: 'downloading-runtime',
              downloadedBytes: dl,
              totalBytes: totalAll,
              percent: Math.min(95, Math.round((dl / Math.max(1, totalAll)) * 100)),
              speedBytesPerSec: speed,
            });
          },
          () => update({phase: 'verifying', speedBytesPerSec: 0}),
          options.fetchImpl,
        );
        runtimeOffset = SHERPA_RUNTIME_SPEC.sizeBytes;
      }

      if (controller.signal.aborted) throw new Error('Download cancelled.');
      update({phase: 'downloading-model'});
      await downloadWithResumeAndVerify(
        spec.url,
        partFile,
        spec.sha256,
        spec.sizeBytes,
        controller.signal,
        (dl, total, speed) => {
          const modelTotal = total || spec.sizeBytes;
          const totalAll = runtimeOffset + modelTotal;
          const combinedDl = runtimeOffset + dl;
          update({
            phase: 'downloading-model',
            downloadedBytes: combinedDl,
            totalBytes: totalAll,
            percent: Math.min(95, Math.round((combinedDl / Math.max(1, totalAll)) * 100)),
            speedBytesPerSec: speed,
          });
        },
        () => update({phase: 'verifying', percent: 96, speedBytesPerSec: 0}),
        options.fetchImpl,
      );

      if (controller.signal.aborted) throw new Error('Download cancelled.');
      update({phase: 'extracting', percent: 98, speedBytesPerSec: 0});
      await extractTarBz2Safely(daemon, partFile, extractDir);

      const extractedRoot = path.join(extractDir, spec.dirName);
      if (!existsSync(extractedRoot)) {
        throw new DownloadFailure('checksum', `Extracted archive did not contain expected folder ${spec.dirName}.`);
      }
      for (const req of spec.requiredFiles) {
        if (!existsSync(path.join(extractedRoot, req))) {
          throw new DownloadFailure('checksum', `Downloaded model archive is missing ${req}.`);
        }
      }
      await writeFile(
        path.join(extractedRoot, INSTALLED_MARKER),
        `${JSON.stringify({id: spec.id, sha256: spec.sha256, installedAt: new Date().toISOString()}, null, 2)}\n`,
        'utf8',
      );
      const target = modelDirOf(daemon, spec);
      await rm(target, {recursive: true, force: true}).catch(() => {});
      await rename(extractedRoot, target);
      await rm(partFile, {force: true}).catch(() => {});

      update({
        phase: 'ready',
        downloadedBytes: combinedTotal,
        totalBytes: combinedTotal,
        percent: 100,
        speedBytesPerSec: 0,
      });
      options.onComplete?.();
    } catch (error) {
      if (controller.signal.aborted) {
        update({phase: 'cancelled', speedBytesPerSec: 0});
      } else if (error instanceof DownloadFailure) {
        update({
          phase: 'error',
          speedBytesPerSec: 0,
          error: error.message,
          errorCode: error.code,
          ...(error.neededBytes !== undefined ? {neededBytes: error.neededBytes} : {}),
          ...(error.freeBytes !== undefined ? {freeBytes: error.freeBytes} : {}),
        });
      } else {
        const message = error instanceof Error ? error.message : String(error);
        update({phase: 'error', speedBytesPerSec: 0, error: message, errorCode: 'unknown'});
      }
    } finally {
      if (staging) await rm(staging, {recursive: true, force: true}).catch(() => {});
    }
  })();

  map.set(spec.id, {state, controller, promise});
  emitProgress(daemon, state);
  return {state: {...state}, done: promise};
}

export function cancelSpeechModelDownload(daemon: Daemon, modelId: string): boolean {
  const entry = downloadMap(daemon).get(modelId);
  if (!entry) return false;
  entry.controller.abort();
  entry.state.phase = 'cancelled';
  entry.state.speedBytesPerSec = 0;
  emitProgress(daemon, entry.state);
  return true;
}

export async function deleteSpeechModel(daemon: Daemon, modelId: string): Promise<boolean> {
  const spec = findSpeechModel(modelId);
  if (!spec) throw new DaemonError('BAD_REQUEST', `Unknown speech model: ${modelId}`);
  cancelSpeechModelDownload(daemon, modelId);
  downloadMap(daemon).delete(modelId);
  const partFile = path.join(speechRoot(daemon), '.partial', `${spec.id}.tar.bz2.part`);
  await rm(partFile, {force: true}).catch(() => {});
  const dir = modelDirOf(daemon, spec);
  if (!existsSync(dir)) return false;
  await rm(dir, {recursive: true, force: true});
  return true;
}

export interface SpeechCatalogEntryView {
  id: string;
  kind: 'tts' | 'stt';
  architecture: SpeechModelSpec['architecture'];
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

export function buildSpeechCatalogView(daemon: Daemon): {
  runtime: {installed: boolean; version: string; sizeBytes: number; license: string};
  tts: SpeechCatalogEntryView[];
  stt: SpeechCatalogEntryView[];
} {
  const downloads = getSpeechDownloadStates(daemon);
  const mapSpec = (spec: SpeechModelSpec): SpeechCatalogEntryView => {
    const installed = installedModelPaths(daemon, spec.id);
    const dl = downloads[spec.id];
    const activeDl = dl && dl.phase !== 'ready' && dl.phase !== 'idle' && dl.phase !== 'cancelled' ? dl : undefined;
    return {
      id: spec.id,
      kind: spec.kind,
      architecture: spec.architecture,
      name: spec.name,
      shortName: spec.shortName,
      license: spec.license,
      sizeBytes: spec.sizeBytes,
      installedBytes: installed ? getSpeechDiskUsage(daemon, spec.id) : 0,
      installed: Boolean(installed),
      updateAvailable: Boolean(installed?.updateAvailable),
      languageCount: spec.languageCount,
      ...(activeDl ? {download: activeDl} : {}),
    };
  };
  return {
    runtime: {
      installed: isRuntimeInstalled(daemon),
      version: SHERPA_RUNTIME_SPEC.version,
      sizeBytes: SHERPA_RUNTIME_SPEC.sizeBytes,
      license: SHERPA_RUNTIME_SPEC.license,
    },
    tts: TTS_MODELS.map(mapSpec),
    stt: STT_MODELS.map(mapSpec),
  };
}
