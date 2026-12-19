// Warm loopback and pure-stdio local STT acceleration:
// 1. Strict loopback-only `whisper-server` connector + managed loopback launcher (never 0.0.0.0).
// 2. Zero-socket pure-stdio warm `sherpa-onnx` C-API worker (keeps ONNX recognizer resident in RAM).
// 3. `prewarmStt` to pre-resolve config, Keychain API key, warm worker/server, and remote TLS pool.
import {accessSync, constants, existsSync, readdirSync, readFileSync, realpathSync, statSync} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {directLauncher, processEnv, type Launched} from '../direct-launcher.ts';
import {DaemonError} from '../errors.ts';
import {SHERPA_RUNTIME_SPEC, STT_MODELS} from './catalog.ts';
import {endpointHostOf, formatEndpointHttpError, readSpeechConfig, resolveOpenAiAudioUrl, resolveSpeechApiKey} from './config.ts';
import {installedModelPaths, isRuntimeInstalled, runtimeBinaryPaths, runtimeDirOf, speechRoot, type InstalledModelPaths} from './models.ts';
import {findBinary} from './tts.ts';

export const DEFAULT_WHISPER_SERVER_URL = 'http://127.0.0.1:8178';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const WHISPER_HEALTH_TTL_MS = 10_000;
const WHISPER_HEALTH_TIMEOUT_MS = 500;
const WHISPER_INFERENCE_TIMEOUT_MS = 60_000;
const MANAGED_WHISPER_READY_MS = 10_000;
const WORKER_READY_TIMEOUT_MS = 20_000;
const WORKER_DECODE_TIMEOUT_MS = 60_000;
const WORKER_IDLE_TIMEOUT_MS = 5 * 60_000;
const WORKER_FAILURE_COOLDOWN_MS = 30_000;
const PREWARM_HEAD_TIMEOUT_MS = 2_000;

const GGML_MODEL_DIRS = [
  path.join(os.homedir(), '.cache', 'whisper'),
  path.join(os.homedir(), 'Library', 'Application Support', 'whisper-cpp'),
  '/opt/homebrew/share/whisper-cpp',
  '/usr/local/share/whisper-cpp',
  path.join(os.homedir(), '.local', 'share', 'whisper'),
];

const SAFE_PYTHON_PATHS = [
  '/opt/homebrew/bin/python3',
  '/usr/local/bin/python3',
  '/Library/Developer/CommandLineTools/usr/bin/python3',
  '/Applications/Xcode.app/Contents/Developer/usr/bin/python3',
];

// Verified arm64 macOS layout of `SherpaOnnxOfflineRecognizerConfig` in pinned sherpa-onnx v2.0.4
// (sizeof = 640). Guarded on exact runtime version === '2.0.4' so upgrades fall back safely to CLI.
const WARM_SHERPA_WORKER_SCRIPT = `
import base64, ctypes, json, os, struct, sys

def fail(msg):
    sys.stdout.write(json.dumps({"ready": False, "error": str(msg)}) + "\\n")
    sys.stdout.flush()
    sys.exit(1)

line = sys.stdin.readline()
if not line:
    sys.exit(0)

try:
    cfg = json.loads(line)
    lib_dir = cfg["libDir"]
    ctypes.CDLL(os.path.join(lib_dir, "libonnxruntime.dylib"), mode=ctypes.RTLD_GLOBAL)
    lib = ctypes.CDLL(os.path.join(lib_dir, "libsherpa-onnx-c-api.dylib"))
    lib.SherpaOnnxCreateOfflineRecognizer.argtypes = [ctypes.c_void_p]
    lib.SherpaOnnxCreateOfflineRecognizer.restype = ctypes.c_void_p
    lib.SherpaOnnxDestroyOfflineRecognizer.argtypes = [ctypes.c_void_p]
    lib.SherpaOnnxCreateOfflineStream.argtypes = [ctypes.c_void_p]
    lib.SherpaOnnxCreateOfflineStream.restype = ctypes.c_void_p
    lib.SherpaOnnxDestroyOfflineStream.argtypes = [ctypes.c_void_p]
    lib.SherpaOnnxAcceptWaveformOffline.argtypes = [
        ctypes.c_void_p, ctypes.c_int32, ctypes.POINTER(ctypes.c_float), ctypes.c_int32
    ]
    lib.SherpaOnnxDecodeOfflineStream.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    lib.SherpaOnnxGetOfflineStreamResultAsJson.argtypes = [ctypes.c_void_p]
    lib.SherpaOnnxGetOfflineStreamResultAsJson.restype = ctypes.c_void_p
    lib.SherpaOnnxDestroyOfflineStreamResultJson.argtypes = [ctypes.c_void_p]

    buf = ctypes.create_string_buffer(640)
    keep = []
    def put_str(off, value):
        if not value:
            return
        raw = ctypes.create_string_buffer(value.encode("utf-8"))
        keep.append(raw)
        ptr = ctypes.c_void_p(ctypes.addressof(raw))
        ctypes.memmove(ctypes.addressof(buf) + off, ctypes.byref(ptr), 8)

    struct.pack_into("<ii", buf, 0, 16000, 80)
    kind = cfg["kind"]
    if kind == "nemo-transducer":
        put_str(8, cfg["encoder"])
        put_str(16, cfg["decoder"])
        put_str(24, cfg["joiner"])
        put_str(128, "nemo_transducer")
    elif kind == "whisper":
        put_str(48, cfg["encoder"])
        put_str(56, cfg["decoder"])
        if cfg.get("language"):
            put_str(64, cfg["language"])
        put_str(72, "transcribe")
        struct.pack_into("<iii", buf, 80, -1, 0, 0)
        put_str(128, "whisper")
    else:
        fail("Unsupported model kind: " + str(kind))

    put_str(104, cfg["tokens"])
    struct.pack_into("<ii", buf, 112, int(cfg.get("threads", 4)), 0)
    put_str(120, "cpu")
    put_str(544, "greedy_search")
    struct.pack_into("<i", buf, 552, 4)

    recognizer = lib.SherpaOnnxCreateOfflineRecognizer(ctypes.byref(buf))
    if not recognizer:
        fail("SherpaOnnxCreateOfflineRecognizer returned null")
except Exception as exc:
    fail(exc)

sys.stdout.write(json.dumps({"ready": True}) + "\\n")
sys.stdout.flush()

try:
    for req_line in sys.stdin:
        req_line = req_line.strip()
        if not req_line:
            continue
        req = json.loads(req_line)
        req_id = req["id"]
        try:
            raw = bytearray(base64.b64decode(req["f32Base64"]))
            count = len(raw) // 4
            sample_rate = int(req.get("sampleRate", 16000))
            samples = (ctypes.c_float * count).from_buffer(raw)
            stream = lib.SherpaOnnxCreateOfflineStream(recognizer)
            try:
                lib.SherpaOnnxAcceptWaveformOffline(stream, sample_rate, samples, count)
                lib.SherpaOnnxDecodeOfflineStream(recognizer, stream)
                json_ptr = lib.SherpaOnnxGetOfflineStreamResultAsJson(stream)
                try:
                    payload = ctypes.string_at(json_ptr).decode("utf-8") if json_ptr else "{}"
                finally:
                    if json_ptr:
                        lib.SherpaOnnxDestroyOfflineStreamResultJson(json_ptr)
            finally:
                lib.SherpaOnnxDestroyOfflineStream(stream)
            sys.stdout.write(json.dumps({"id": req_id, "json": payload}) + "\\n")
            sys.stdout.flush()
        except Exception as exc:
            sys.stdout.write(json.dumps({"id": req_id, "error": str(exc)}) + "\\n")
            sys.stdout.flush()
finally:
    lib.SherpaOnnxDestroyOfflineRecognizer(recognizer)
`.trim();

/** Validates that `rawUrl` targets loopback only (`127.0.0.1`, `localhost`, or `::1`).
 * Never permits `0.0.0.0`, LAN, or remote hosts. */
export function assertLoopbackUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new DaemonError('BAD_REQUEST', 'Local STT server URL is required.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DaemonError('BAD_REQUEST', 'Enter a valid loopback http:// URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DaemonError('BAD_REQUEST', 'Local STT server URL must use http:// or https://.');
  }
  if (parsed.username || parsed.password) {
    throw new DaemonError('BAD_REQUEST', 'Local STT server URL must not embed credentials.');
  }
  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new DaemonError('BAD_REQUEST', `Refusing non-loopback local STT host: ${parsed.hostname}`);
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    assertLoopbackUrl(rawUrl);
    return true;
  } catch {
    return false;
  }
}

/** Returns the configured loopback `whisper-server` URL (`AUX_WHISPER_SERVER_URL` or default `127.0.0.1:8178`),
 * `undefined` if explicitly disabled (`off`/`0`/`false`), or throws if explicitly configured to a non-loopback host. */
export function resolveWhisperServerUrl(): string | undefined {
  const env = process.env.AUX_WHISPER_SERVER_URL?.trim();
  if (!env) return DEFAULT_WHISPER_SERVER_URL;
  const lowered = env.toLowerCase();
  if (lowered === 'off' || lowered === '0' || lowered === 'false' || lowered === 'none') return undefined;
  return assertLoopbackUrl(env);
}

interface HealthEntry {
  ok: boolean;
  checkedAt: number;
}

const healthCache = new Map<string, HealthEntry>();
const healthInFlight = new Map<string, Promise<boolean>>();

export function clearWhisperHealthCache(baseUrl?: string): void {
  if (!baseUrl) {
    healthCache.clear();
    return;
  }
  try {
    healthCache.delete(assertLoopbackUrl(baseUrl));
  } catch {
    healthCache.delete(baseUrl);
  }
}

export function isWhisperServerRecentlyHealthy(baseUrl?: string): boolean {
  let target: string | undefined;
  try {
    target = baseUrl ? assertLoopbackUrl(baseUrl) : resolveWhisperServerUrl();
  } catch {
    return false;
  }
  if (!target) return false;
  const entry = healthCache.get(target);
  return Boolean(entry && entry.ok && Date.now() - entry.checkedAt < WHISPER_HEALTH_TTL_MS);
}

/** Probes a loopback `whisper-server` `/health` endpoint with a 10s cache and `redirect: 'error'`. */
export async function probeWhisperServer(
  baseUrl?: string,
  options: {fetchImpl?: typeof fetch | undefined; force?: boolean | undefined; signal?: AbortSignal | undefined} = {},
): Promise<boolean> {
  const rawTarget = baseUrl !== undefined ? baseUrl : resolveWhisperServerUrl();
  if (rawTarget === undefined) return false;
  const normalized = assertLoopbackUrl(rawTarget);

  if (!options.force) {
    const cached = healthCache.get(normalized);
    if (cached && Date.now() - cached.checkedAt < WHISPER_HEALTH_TTL_MS) return cached.ok;
    const inflight = healthInFlight.get(normalized);
    if (inflight) return inflight;
  }

  const probe = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WHISPER_HEALTH_TIMEOUT_MS);
    timer.unref();
    try {
      const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
      const response = await (options.fetchImpl ?? globalThis.fetch)(`${normalized}/health`, {
        method: 'GET',
        redirect: 'error',
        signal,
      });
      if (!response.ok) return false;
      const body = (await response.text()).trim();
      if (!body) return true;
      const lower = body.toLowerCase();
      if (lower === 'ok' || lower === 'ready') return true;
      try {
        const parsed = JSON.parse(body) as {status?: unknown};
        return parsed.status === 'ok' || parsed.status === 'ready';
      } catch {
        return false;
      }
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  })();

  if (!options.force) healthInFlight.set(normalized, probe);
  try {
    const ok = await probe;
    healthCache.set(normalized, {ok, checkedAt: Date.now()});
    return ok;
  } finally {
    if (healthInFlight.get(normalized) === probe) healthInFlight.delete(normalized);
  }
}

/** Transcribes a WAV clip against a loopback `whisper-server` `/inference` endpoint (`redirect: 'error'`). */
export async function transcribeWithWhisperServer(
  wavBuffer: Buffer,
  options: {
    baseUrl?: string | undefined;
    language?: string | undefined;
    prompt?: string | undefined;
    fetchImpl?: typeof fetch | undefined;
    signal?: AbortSignal | undefined;
  } = {},
): Promise<{text: string; language?: string}> {
  const rawTarget = options.baseUrl !== undefined ? options.baseUrl : resolveWhisperServerUrl();
  if (rawTarget === undefined) {
    throw new DaemonError('PRECONDITION_FAILED', 'Local whisper-server is disabled.');
  }
  const normalized = assertLoopbackUrl(rawTarget);
  const endpoint = `${normalized}/inference`;

  const form = new FormData();
  const bytes = new Uint8Array(wavBuffer.buffer, wavBuffer.byteOffset, wavBuffer.byteLength);
  form.append('file', new Blob([bytes as BlobPart], {type: 'audio/wav'}), 'clip.wav');
  form.append('response_format', 'json');
  form.append('temperature', '0');
  if (options.language?.trim()) form.append('language', options.language.trim());
  if (options.prompt?.trim()) form.append('prompt', options.prompt.trim());

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WHISPER_INFERENCE_TIMEOUT_MS);
  timer.unref();
  let response: Response;
  try {
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    response = await (options.fetchImpl ?? globalThis.fetch)(endpoint, {
      method: 'POST',
      body: form,
      redirect: 'error',
      signal,
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    healthCache.delete(normalized);
    const host = endpointHostOf(endpoint);
    const reason = error instanceof Error && error.name === 'AbortError' ? 'request timed out' : 'could not connect';
    throw new DaemonError('BAD_GATEWAY', `Could not reach ${host}: ${reason}.`);
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new DaemonError('BAD_GATEWAY', formatEndpointHttpError(response.status, endpoint, detail));
  }

  const rawBody = (await response.text()).trim();
  if (!rawBody) return {text: ''};
  try {
    const parsed = JSON.parse(rawBody) as {text?: unknown; language?: unknown};
    if (parsed && typeof parsed === 'object') {
      return {
        text: typeof parsed.text === 'string' ? parsed.text.trim() : '',
        ...(typeof parsed.language === 'string' && parsed.language ? {language: parsed.language} : {}),
      };
    }
  } catch {
    // Plain text fallback.
  }
  return {text: rawBody};
}

const GGML_PRIORITY = ['turbo', 'base', 'small', 'medium', 'tiny', 'large'];

/** Locates a local whisper.cpp `ggml-*.bin` model if installed on disk. */
export function findInstalledGgmlWhisperModel(): string | undefined {
  const override = process.env.AUX_WHISPER_MODEL?.trim();
  if (override && existsSync(override)) return override;
  const candidates: string[] = [];
  for (const dir of GGML_MODEL_DIRS) {
    if (!existsSync(dir)) continue;
    try {
      for (const name of readdirSync(dir)) {
        if (/^ggml-.+\.bin$/i.test(name)) candidates.push(path.join(dir, name));
      }
    } catch {
      // Unreadable model folder.
    }
  }
  if (!candidates.length) return undefined;
  const rank = (file: string) => {
    const lower = path.basename(file).toLowerCase();
    const idx = GGML_PRIORITY.findIndex(tag => lower.includes(tag));
    return idx >= 0 ? idx : GGML_PRIORITY.length;
  };
  candidates.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  return candidates[0];
}

function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr !== 'object') {
        server.close(() => reject(new Error('Could not allocate loopback port')));
        return;
      }
      const {port} = addr;
      server.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

function isRunnableFile(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

const MACOS_PYTHON_SHIM = '/usr/bin/python3';

function isMacOsPythonShim(file: string): boolean {
  if (path.resolve(file) === MACOS_PYTHON_SHIM) return true;
  try {
    return realpathSync(file) === MACOS_PYTHON_SHIM;
  } catch {
    return false;
  }
}

/** Finds a real `python3` binary without ever touching macOS's `/usr/bin/python3` CLT installer shim (or symlinks to it). */
export function findSafePython3(): string | undefined {
  const override = process.env.AUX_PYTHON3?.trim();
  if (override) {
    const lower = override.toLowerCase();
    if (lower === 'off' || lower === '0' || lower === 'false') return undefined;
    return isRunnableFile(override) && !isMacOsPythonShim(override) ? override : undefined;
  }
  for (const candidate of SAFE_PYTHON_PATHS) {
    if (isRunnableFile(candidate) && !isMacOsPythonShim(candidate)) return candidate;
  }
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir || path.resolve(dir) === '/usr/bin') continue;
    const candidate = path.join(dir, 'python3');
    if (isRunnableFile(candidate) && !isMacOsPythonShim(candidate)) return candidate;
  }
  return undefined;
}

const PINNED_SHERPA_ABI_VERSION = '2.0.4';

function isPinnedSherpa204Runtime(daemon: Daemon): boolean {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return false;
  if (SHERPA_RUNTIME_SPEC.version !== PINNED_SHERPA_ABI_VERSION) return false;
  if (!isRuntimeInstalled(daemon)) return false;
  const {libDir} = runtimeBinaryPaths(daemon);
  if (!existsSync(path.join(libDir, 'libsherpa-onnx-c-api.dylib'))) return false;
  try {
    const marker = JSON.parse(readFileSync(path.join(runtimeDirOf(daemon), '.aux-installed.json'), 'utf8')) as {
      version?: unknown;
      id?: unknown;
    };
    if (marker.version === PINNED_SHERPA_ABI_VERSION) return true;
    return marker.version === undefined && marker.id === SHERPA_RUNTIME_SPEC.id;
  } catch {
    return false;
  }
}

interface PendingDecode {
  resolve: (value: string) => void;
  reject: (error: Error) => void;
}

interface WarmSherpaHandle {
  key: string;
  launched: Launched;
  ready: Promise<boolean>;
  pending: Map<number, PendingDecode>;
  nextId: number;
  closed: boolean;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  queue: Promise<void>;
}

interface ManagedWhisperHandle {
  url: string;
  launched: Launched;
  ready: Promise<boolean>;
  closed: boolean;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

interface DaemonWarmState {
  stopRegistered: boolean;
  disposed: boolean;
  sherpa?: WarmSherpaHandle | undefined;
  failedSherpaKeys: Map<string, number>;
  managedWhisper?: ManagedWhisperHandle | undefined;
  managedWhisperStarting?: Promise<string | undefined> | undefined;
  managedWhisperFailedAt: number;
}

const warmStateByDaemon = new WeakMap<Daemon, DaemonWarmState>();

function getWarmState(daemon: Daemon): DaemonWarmState {
  let state = warmStateByDaemon.get(daemon);
  if (!state) {
    state = {stopRegistered: false, disposed: false, failedSherpaKeys: new Map(), managedWhisperFailedAt: 0};
    warmStateByDaemon.set(daemon, state);
  }
  if (!state.stopRegistered && typeof daemon.onStop === 'function') {
    state.stopRegistered = true;
    daemon.onStop('background', () => disposeWarmStt(daemon));
  }
  return state;
}

const REAP_TIMEOUT_MS = 2_000;

function terminateLaunched(launched: Launched): Promise<void> {
  launched.kill('SIGTERM');
  const forceKill = setTimeout(() => launched.kill('SIGKILL'), 1500);
  forceKill.unref();
  return new Promise<void>(resolve => {
    const cap = setTimeout(() => {
      clearTimeout(forceKill);
      resolve();
    }, REAP_TIMEOUT_MS);
    cap.unref();
    void launched.done.then(
      () => {
        clearTimeout(forceKill);
        clearTimeout(cap);
        resolve();
      },
      () => {
        clearTimeout(forceKill);
        clearTimeout(cap);
        resolve();
      },
    );
  });
}

function closeSherpaHandle(handle: WarmSherpaHandle | undefined, reason = 'Warm STT worker closed'): Promise<void> {
  if (!handle || handle.closed) return Promise.resolve();
  handle.closed = true;
  if (handle.idleTimer) clearTimeout(handle.idleTimer);
  handle.idleTimer = undefined;
  for (const waiter of handle.pending.values()) {
    waiter.reject(new Error(reason));
  }
  handle.pending.clear();
  try {
    handle.launched.stdin?.end();
  } catch {
    // Pipe already closed.
  }
  return terminateLaunched(handle.launched);
}

function closeManagedWhisper(handle: ManagedWhisperHandle | undefined): Promise<void> {
  if (!handle || handle.closed) return Promise.resolve();
  handle.closed = true;
  if (handle.idleTimer) clearTimeout(handle.idleTimer);
  handle.idleTimer = undefined;
  healthCache.delete(handle.url);
  return terminateLaunched(handle.launched);
}

/** Terminates and reaps any warm STT subprocesses owned by `daemon`, blocking further spawns after shutdown. */
export async function disposeWarmStt(daemon: Daemon): Promise<void> {
  const state = warmStateByDaemon.get(daemon);
  if (!state) return;
  state.disposed = true;
  const sherpa = state.sherpa;
  const managed = state.managedWhisper;
  const starting = state.managedWhisperStarting;
  state.sherpa = undefined;
  state.managedWhisper = undefined;
  await Promise.all([
    closeSherpaHandle(sherpa, 'Daemon stopping'),
    closeManagedWhisper(managed),
    starting?.catch(() => undefined),
  ]);
}

function touchIdleTimer<T extends {idleTimer: ReturnType<typeof setTimeout> | undefined}>(
  handle: T,
  onIdle: () => void,
): void {
  if (handle.idleTimer) clearTimeout(handle.idleTimer);
  handle.idleTimer = setTimeout(onIdle, WORKER_IDLE_TIMEOUT_MS);
  handle.idleTimer.unref();
}

function sherpaWorkerKey(daemon: Daemon, installed: InstalledModelPaths, language: string | undefined, threads: number): string {
  return `${runtimeDirOf(daemon)}|${installed.spec.id}|${language?.trim() ?? ''}|${threads}`;
}

function startWarmSherpaWorker(
  daemon: Daemon,
  installed: InstalledModelPaths,
  language: string | undefined,
  threads: number,
): WarmSherpaHandle | undefined {
  if (!isPinnedSherpa204Runtime(daemon)) return undefined;
  const python3 = findSafePython3();
  if (!python3) return undefined;
  if (installed.spec.files.kind !== 'nemo-transducer' && installed.spec.files.kind !== 'whisper') return undefined;

  const state = getWarmState(daemon);
  if (state.disposed || daemon.shuttingDown) return undefined;
  const key = sherpaWorkerKey(daemon, installed, language, threads);
  const failedAt = state.failedSherpaKeys.get(key);
  if (failedAt && Date.now() - failedAt < WORKER_FAILURE_COOLDOWN_MS) return undefined;

  if (state.sherpa && !state.sherpa.closed && state.sherpa.key === key) {
    touchIdleTimer(state.sherpa, () => {
      if (state.sherpa?.key === key) {
        closeSherpaHandle(state.sherpa, 'Warm STT worker idle timeout');
        state.sherpa = undefined;
      }
    });
    return state.sherpa;
  }

  closeSherpaHandle(state.sherpa, 'Switched STT model');
  state.sherpa = undefined;

  const {libDir} = runtimeBinaryPaths(daemon);
  const initPayload = installed.spec.files.kind === 'nemo-transducer'
    ? {
        libDir,
        kind: 'nemo-transducer',
        tokens: path.join(installed.dir, installed.spec.files.tokens),
        encoder: path.join(installed.dir, installed.spec.files.encoder),
        decoder: path.join(installed.dir, installed.spec.files.decoder),
        joiner: path.join(installed.dir, installed.spec.files.joiner),
        threads,
      }
    : {
        libDir,
        kind: 'whisper',
        tokens: path.join(installed.dir, installed.spec.files.tokens),
        encoder: path.join(installed.dir, installed.spec.files.encoder),
        decoder: path.join(installed.dir, installed.spec.files.decoder),
        language: language?.trim() ?? '',
        threads,
      };

  const launcher = daemon.launcher ?? directLauncher;
  const readyDeferred = Promise.withResolvers<boolean>();
  let readySettled = false;
  const settleReady = (ok: boolean) => {
    if (readySettled) return;
    readySettled = true;
    readyDeferred.resolve(ok);
  };

  let buffer = '';
  const pending = new Map<number, PendingDecode>();
  const cwd = existsSync(speechRoot(daemon)) ? speechRoot(daemon) : os.tmpdir();
  let launched: Launched;
  try {
    launched = launcher(python3, ['-u', '-c', WARM_SHERPA_WORKER_SCRIPT], {
      cwd,
      env: {...processEnv(), PYTHONDONTWRITEBYTECODE: '1'},
      stdin: 'pipe',
      onStdout(chunk) {
        buffer += chunk.toString('utf8');
        let nl = buffer.indexOf('\n');
        while (nl >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          nl = buffer.indexOf('\n');
          if (!line) continue;
          try {
            const msg = JSON.parse(line) as {ready?: unknown; id?: unknown; json?: unknown; error?: unknown};
            if (typeof msg.ready === 'boolean') {
              if (!msg.ready) state.failedSherpaKeys.set(key, Date.now());
              settleReady(msg.ready);
              continue;
            }
            if (typeof msg.id === 'number') {
              const waiter = pending.get(msg.id);
              if (waiter) {
                pending.delete(msg.id);
                if (typeof msg.error === 'string') waiter.reject(new Error(msg.error));
                else waiter.resolve(typeof msg.json === 'string' ? msg.json : '{}');
              }
            }
          } catch {
            // Ignore non-JSON log lines.
          }
        }
      },
      onStderr() {
        // ONNX Runtime logs progress to stderr; discard cleanly.
      },
    });
  } catch {
    state.failedSherpaKeys.set(key, Date.now());
    return undefined;
  }

  if (!launched.stdin) {
    launched.kill('SIGKILL');
    state.failedSherpaKeys.set(key, Date.now());
    return undefined;
  }

  const handle: WarmSherpaHandle = {
    key,
    launched,
    ready: readyDeferred.promise,
    pending,
    nextId: 1,
    closed: false,
    idleTimer: undefined,
    queue: Promise.resolve(),
  };

  const readyTimer = setTimeout(() => {
    state.failedSherpaKeys.set(key, Date.now());
    settleReady(false);
    closeSherpaHandle(handle, 'Warm STT worker startup timed out');
    if (state.sherpa === handle) state.sherpa = undefined;
  }, WORKER_READY_TIMEOUT_MS);
  readyTimer.unref();

  launched.stdin.on('error', () => {
    settleReady(false);
    closeSherpaHandle(handle, 'Warm STT worker stdin closed');
    if (state.sherpa === handle) state.sherpa = undefined;
  });

  launched.done.then(
    () => {
      clearTimeout(readyTimer);
      if (!readySettled) state.failedSherpaKeys.set(key, Date.now());
      settleReady(false);
      closeSherpaHandle(handle, 'Warm STT worker exited');
      if (state.sherpa === handle) state.sherpa = undefined;
    },
    () => {
      clearTimeout(readyTimer);
      state.failedSherpaKeys.set(key, Date.now());
      settleReady(false);
      closeSherpaHandle(handle, 'Warm STT worker errored');
      if (state.sherpa === handle) state.sherpa = undefined;
    },
  );

  void handle.ready.then(ok => {
    clearTimeout(readyTimer);
    if (!ok) {
      closeSherpaHandle(handle, 'Warm STT worker failed to initialize');
      if (state.sherpa === handle) state.sherpa = undefined;
    }
  });

  launched.stdin.write(`${JSON.stringify(initPayload)}\n`);
  touchIdleTimer(handle, () => {
    if (state.sherpa === handle) {
      closeSherpaHandle(handle, 'Warm STT worker idle timeout');
      state.sherpa = undefined;
    }
  });
  state.sherpa = handle;
  return handle;
}

function pcm16ToFloat32Base64(pcm: Int16Array): string {
  const f32 = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) f32[i] = pcm[i]! / 32768;
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength).toString('base64');
}

function parseSherpaResultJson(rawJson: string): {text: string; lang?: string; timestamps?: number[]; tokens?: string[]} {
  try {
    const parsed = JSON.parse(rawJson) as {text?: unknown; lang?: unknown; timestamps?: unknown; tokens?: unknown};
    return {
      text: typeof parsed.text === 'string' ? parsed.text.trim() : '',
      ...(typeof parsed.lang === 'string' && parsed.lang ? {lang: parsed.lang} : {}),
      ...(Array.isArray(parsed.timestamps) && parsed.timestamps.length
        ? {timestamps: parsed.timestamps.filter((v): v is number => typeof v === 'number')}
        : {}),
      ...(Array.isArray(parsed.tokens) && parsed.tokens.length
        ? {tokens: parsed.tokens.filter((v): v is string => typeof v === 'string')}
        : {}),
    };
  } catch {
    return {text: ''};
  }
}

/** Transcribes raw 16-bit PCM using the resident pure-stdio `sherpa-onnx` C-API worker (zero sockets, zero disk writes).
 * Returns `undefined` if unavailable so callers fall back seamlessly to `sherpa-onnx-offline`. */
export async function transcribePcmWithWarmSherpa(
  daemon: Daemon,
  pcm16: Int16Array,
  sampleRate: number,
  installed: InstalledModelPaths,
  options: {language?: string | undefined; threads: number; signal?: AbortSignal | undefined},
): Promise<{
  engine: 'sherpa-parakeet' | 'sherpa-whisper';
  modelId: string;
  rawText: string;
  language?: string;
  timestamps?: number[];
  tokens?: string[];
} | undefined> {
  options.signal?.throwIfAborted();
  const handle = startWarmSherpaWorker(daemon, installed, options.language, options.threads);
  if (!handle) return undefined;

  const isReady = await handle.ready;
  options.signal?.throwIfAborted();
  if (!isReady || handle.closed) return undefined;

  const state = getWarmState(daemon);
  const f32Base64 = pcm16ToFloat32Base64(pcm16);

  const runDecode = async (): Promise<string> => {
    options.signal?.throwIfAborted();
    if (handle.closed || !handle.launched.stdin) throw new Error('Warm STT worker closed');
    const id = handle.nextId++;
    touchIdleTimer(handle, () => {
      if (state.sherpa === handle) {
        closeSherpaHandle(handle, 'Warm STT worker idle timeout');
        state.sherpa = undefined;
      }
    });

    const deferred = Promise.withResolvers<string>();
    const timer = setTimeout(() => {
      handle.pending.delete(id);
      deferred.reject(new Error('Warm STT decode timed out'));
      closeSherpaHandle(handle, 'Warm STT decode timed out');
      if (state.sherpa === handle) state.sherpa = undefined;
    }, WORKER_DECODE_TIMEOUT_MS);
    timer.unref();

    const onAbort = () => {
      // Do not kill a healthy warm worker on utterance cancellation; just stop waiting for this id.
      clearTimeout(timer);
      handle.pending.delete(id);
      deferred.reject(options.signal?.reason instanceof Error ? options.signal.reason : new Error('Aborted'));
    };
    options.signal?.addEventListener('abort', onAbort, {once: true});

    handle.pending.set(id, {
      resolve(value) {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        deferred.resolve(value);
      },
      reject(error) {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        deferred.reject(error);
      },
    });

    handle.launched.stdin.write(`${JSON.stringify({id, sampleRate, f32Base64})}\n`);
    return deferred.promise;
  };

  const resultPromise = handle.queue.then(runDecode, runDecode);
  handle.queue = resultPromise.then(() => undefined, () => undefined);

  let rawJson: string;
  try {
    rawJson = await resultPromise;
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return undefined;
  }

  const parsed = parseSherpaResultJson(rawJson);
  const engine = installed.spec.files.kind === 'nemo-transducer' ? 'sherpa-parakeet' : 'sherpa-whisper';
  return {
    engine,
    modelId: installed.spec.id,
    rawText: parsed.text,
    ...(parsed.lang ? {language: parsed.lang} : {}),
    ...(parsed.timestamps ? {timestamps: parsed.timestamps} : {}),
    ...(parsed.tokens ? {tokens: parsed.tokens} : {}),
  };
}

/** Spawns a loopback-only `whisper-server --host 127.0.0.1 --port <ephemeral>` if binary and ggml model exist. */
async function ensureManagedWhisperServer(daemon: Daemon, fetchImpl?: typeof fetch): Promise<string | undefined> {
  const binary = findBinary(['whisper-server']);
  const modelPath = findInstalledGgmlWhisperModel();
  if (!binary || !modelPath) return undefined;

  const state = getWarmState(daemon);
  if (state.disposed || daemon.shuttingDown) return undefined;
  if (state.managedWhisper && !state.managedWhisper.closed) {
    touchIdleTimer(state.managedWhisper, () => {
      void closeManagedWhisper(state.managedWhisper);
      state.managedWhisper = undefined;
    });
    const ok = await state.managedWhisper.ready;
    return ok && !state.managedWhisper.closed && !state.disposed ? state.managedWhisper.url : undefined;
  }
  if (state.managedWhisperStarting) return state.managedWhisperStarting;
  if (state.managedWhisperFailedAt && Date.now() - state.managedWhisperFailedAt < WORKER_FAILURE_COOLDOWN_MS) {
    return undefined;
  }

  const starting = (async (): Promise<string | undefined> => {
    let port: number;
    try {
      port = await allocateLoopbackPort();
    } catch {
      state.managedWhisperFailedAt = Date.now();
      return undefined;
    }
    if (state.disposed || daemon.shuttingDown) return undefined;

    const url = assertLoopbackUrl(`http://127.0.0.1:${port}`);
    const launcher = daemon.launcher ?? directLauncher;
    let launched: Launched;
    try {
      launched = launcher(binary, ['--host', '127.0.0.1', '--port', String(port), '-m', modelPath], {
        cwd: os.tmpdir(),
        env: processEnv(),
        stdin: 'ignore',
        onStdout() {},
        onStderr() {},
      });
    } catch {
      state.managedWhisperFailedAt = Date.now();
      return undefined;
    }

    if (state.disposed || daemon.shuttingDown) {
      await terminateLaunched(launched);
      return undefined;
    }

    const handle: ManagedWhisperHandle = {
      url,
      launched,
      ready: Promise.resolve(false),
      closed: false,
      idleTimer: undefined,
    };

    launched.done.then(
      () => {
        void closeManagedWhisper(handle);
        if (state.managedWhisper === handle) state.managedWhisper = undefined;
      },
      () => {
        void closeManagedWhisper(handle);
        if (state.managedWhisper === handle) state.managedWhisper = undefined;
      },
    );

    handle.ready = (async () => {
      const deadline = Date.now() + MANAGED_WHISPER_READY_MS;
      while (!handle.closed && !state.disposed && !daemon.shuttingDown && Date.now() < deadline) {
        if (await probeWhisperServer(url, {fetchImpl, force: true})) return true;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      if (!state.disposed) state.managedWhisperFailedAt = Date.now();
      void closeManagedWhisper(handle);
      if (state.managedWhisper === handle) state.managedWhisper = undefined;
      return false;
    })();

    touchIdleTimer(handle, () => {
      if (state.managedWhisper === handle) {
        void closeManagedWhisper(handle);
        state.managedWhisper = undefined;
      }
    });
    state.managedWhisper = handle;
    return (await handle.ready) && !state.disposed ? url : undefined;
  })();

  state.managedWhisperStarting = starting;
  try {
    return await starting;
  } finally {
    if (state.managedWhisperStarting === starting) state.managedWhisperStarting = undefined;
  }
}

/** Tries a running loopback `whisper-server` (or launches a managed loopback instance when installed),
 * returning `undefined` if unavailable so callers fall back cleanly to CLI engines. */
export async function tryTranscribeWithLoopbackWhisper(
  daemon: Daemon,
  wavBuffer: Buffer,
  options: {
    baseUrl?: string | undefined;
    language?: string | undefined;
    prompt?: string | undefined;
    fetchImpl?: typeof fetch | undefined;
    signal?: AbortSignal | undefined;
  } = {},
): Promise<{text: string; language?: string} | undefined> {
  const configured = options.baseUrl ? assertLoopbackUrl(options.baseUrl) : resolveWhisperServerUrl();
  if (configured && await probeWhisperServer(configured, {fetchImpl: options.fetchImpl, signal: options.signal})) {
    return transcribeWithWhisperServer(wavBuffer, {
      baseUrl: configured,
      language: options.language,
      prompt: options.prompt,
      ...(options.fetchImpl ? {fetchImpl: options.fetchImpl} : {}),
      ...(options.signal ? {signal: options.signal} : {}),
    });
  }
  if (!options.baseUrl && configured !== undefined) {
    const managedUrl = await ensureManagedWhisperServer(daemon, options.fetchImpl);
    if (managedUrl) {
      return transcribeWithWhisperServer(wavBuffer, {
        baseUrl: managedUrl,
        language: options.language,
        prompt: options.prompt,
        ...(options.fetchImpl ? {fetchImpl: options.fetchImpl} : {}),
        ...(options.signal ? {signal: options.signal} : {}),
      });
    }
  }
  return undefined;
}

function findInstalledSttForPrewarm(daemon: Daemon, preferredModelId?: string): InstalledModelPaths | undefined {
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

/** Pre-warms STT on Slipstream start or mic open: caches speech config, resolves Keychain API key,
 * warms remote HTTP/TLS connection pool (`HEAD`), starts resident local sherpa worker, or probes loopback `whisper-server`. */
export async function prewarmStt(
  daemon: Daemon,
  bindings?: Bindings,
  accountId?: number,
  options: {fetchImpl?: typeof fetch | undefined; signal?: AbortSignal | undefined} = {},
): Promise<void> {
  try {
    const saved = readSpeechConfig(daemon, accountId);
    if (saved.stt.mode === 'system') return;

    if (saved.stt.mode === 'custom') {
      const rawUrl = saved.stt.custom.baseUrl.trim();
      const tasks: Promise<unknown>[] = [
        resolveSpeechApiKey(daemon, bindings, 'stt', accountId, {endpointUrl: rawUrl}).catch(() => undefined),
      ];
      if (rawUrl && !isLoopbackUrl(rawUrl)) {
        // Warm DNS + TCP/TLS keep-alive pool for remote endpoints without sending credentials or audio.
        tasks.push((async () => {
          const endpoint = resolveOpenAiAudioUrl(rawUrl, '/audio/transcriptions');
          const origin = new URL(endpoint).origin;
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), PREWARM_HEAD_TIMEOUT_MS);
          timer.unref();
          try {
            const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
            await (options.fetchImpl ?? globalThis.fetch)(origin, {method: 'HEAD', redirect: 'error', signal});
          } finally {
            clearTimeout(timer);
          }
        })().catch(() => undefined));
      }
      await Promise.all(tasks);
      return;
    }

    if (saved.stt.mode === 'local') {
      const installed = findInstalledSttForPrewarm(daemon, saved.stt.modelId);
      if (installed) {
        const threads = Math.max(2, Math.min(8, Math.floor(os.cpus().length / 2) || 4));
        const handle = startWarmSherpaWorker(daemon, installed, saved.stt.language || undefined, threads);
        if (handle) await handle.ready.catch(() => false);
        return;
      }
    }

    if (saved.stt.mode === 'local-cli' || saved.stt.mode === 'local') {
      const configured = resolveWhisperServerUrl();
      if (configured) {
        const healthy = await probeWhisperServer(configured, {fetchImpl: options.fetchImpl, signal: options.signal});
        if (!healthy && saved.stt.mode === 'local-cli') {
          await ensureManagedWhisperServer(daemon, options.fetchImpl);
        }
      }
    }
  } catch {
    // Pre-warm is strictly best-effort and never blocks mic activation.
  }
}
