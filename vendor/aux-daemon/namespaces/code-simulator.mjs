// Simulator commands target local iOS Simulators (Xcode/AXe) and Android emulators/devices (ADB).
import {mkdtemp, readFile, rm, stat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from '../own-layer/packages/zod.mjs';
import {ANDROID_ID_PATTERN, createAndroidSimulator, isAndroidDeviceId} from './code-simulator-android.mjs';
import {deviceBezels} from './code-simulator-bezel.mjs';

const IOS_RUNTIME = 'com.apple.CoreSimulator.SimRuntime.iOS-';
const DEVICE_TYPE = 'com.apple.CoreSimulator.SimDeviceType.';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PNG_LIMIT = 8 * 1024 * 1024;
const VIDEO_LIMIT = 64 * 1024 * 1024;
const PNG_HEADER = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const KEY_CODES = {
  Enter: 40, Escape: 41, Backspace: 42, Tab: 43, Space: 44,
  Home: 74, Delete: 76, End: 77,
  ArrowRight: 79, ArrowLeft: 80, ArrowDown: 81, ArrowUp: 82,
  Back: 41,
};
const KEY_COMBOS = {
  BackTab: ['225', 43],
  SelectAll: ['227', 4],
  Copy: ['227', 6],
  Paste: ['227', 25],
  Undo: ['227', 29],
  Redo: ['227,225', 29],
  DeleteToLineStart: ['227', 42],
  DeletePreviousWord: ['226', 42],
};
const ROTATIONS = {portrait: 0, landscapeRight: 90, portraitUpsideDown: 180, landscapeLeft: 270};

export const CONTENT_SIZES = [
  'extra-small',
  'small',
  'medium',
  'large',
  'extra-large',
  'extra-extra-large',
  'extra-extra-extra-large',
  'accessibility-medium',
  'accessibility-large',
  'accessibility-extra-large',
  'accessibility-extra-extra-large',
  'accessibility-extra-extra-extra-large',
];

export const simulatorDeviceIdSchema = z.union([z.uuid(), z.string().regex(ANDROID_ID_PATTERN)]);
const fraction = z.number().min(0).max(1);

export const simulatorInput = z.object({
  action: z.enum([
    'boot', 'observe', 'inspect', 'launch', 'relaunch',
    'tap', 'swipe', 'drag', 'type', 'home', 'back', 'key', 'rotate',
    'shake', 'reboot', 'openUrl', 'setLocation', 'push',
    'setAppearance', 'setTextSize', 'setVoiceOver',
    'getState', 'logs', 'recordStart', 'recordStop',
  ]),
  deviceId: simulatorDeviceIdSchema,
  durationMs: z.number().int().min(1).max(10_000).optional(),
  capture: z.boolean().optional(),
  key: z.enum([...Object.keys(KEY_CODES), ...Object.keys(KEY_COMBOS)]).optional(),
  direction: z.enum(['left', 'right']).optional(),
  x: fraction.optional(), y: fraction.optional(), toX: fraction.optional(), toY: fraction.optional(),
  label: z.string().min(1).max(256).optional(),
  identifier: z.string().min(1).max(256).optional(),
  text: z.string().min(1).max(256).optional(),
  bundleId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/).optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  clear: z.boolean().optional(),
  payload: z.string().min(2).max(4096).optional(),
  url: z.string().min(1).max(2048).optional(),
  appearance: z.enum(['light', 'dark']).optional(),
  textSize: z.enum(CONTENT_SIZES).optional(),
  enabled: z.boolean().optional(),
  query: z.string().max(256).optional(),
  limit: z.number().int().min(10).max(500).optional(),
});

const labelOf = (value, limit = 120) => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, limit) : '';

/** Parse OpenStep plist output from `simctl listapps` into user-installed apps. */
export function parseSimctlApps(output) {
  const apps = [];
  if (typeof output !== 'string' || !output.trim()) return apps;
  // Each top-level app block starts with 4 spaces + `"bundle.id" =     {` and ends with `    };`.
  const blockRe = /^\s{4}(?:"([^"]+)"|([A-Za-z0-9._-]+))\s*=\s*\{([\s\S]*?)^\s{4}\};/gm;
  let match;
  while ((match = blockRe.exec(output)) !== null) {
    const bundleId = match[1] ?? match[2];
    const body = match[3] ?? '';
    if (!bundleId || !/ApplicationType\s*=\s*User\s*;/.test(body)) continue;
    const readField = key => {
      const m = new RegExp(`${key}\\s*=\\s*(?:"([^"]*)"|([^;\\n]+))\\s*;`).exec(body);
      return labelOf(m?.[1] ?? m?.[2] ?? '', 120);
    };
    const name = readField('CFBundleDisplayName') || readField('CFBundleName') || bundleId.split('.').at(-1) || bundleId;
    apps.push({bundleId, name});
  }
  return apps.sort((a, b) => a.name.localeCompare(b.name) || a.bundleId.localeCompare(b.bundleId)).slice(0, 60);
}

export function simulatorDevices(output, bundles = new Map()) {
  let inventory;
  try { inventory = JSON.parse(output); } catch { return null; }
  if (!inventory?.devices || typeof inventory.devices !== 'object') return null;
  const runtimes = new Map((Array.isArray(inventory.runtimes) ? inventory.runtimes : []).map(runtime => [runtime?.identifier, runtime]));
  const types = new Map((Array.isArray(inventory.devicetypes) ? inventory.devicetypes : []).map(type => [type?.identifier, type]));
  const devices = [];
  for (const [identifier, group] of Object.entries(inventory.devices)) {
    if (!identifier.startsWith(IOS_RUNTIME) || !Array.isArray(group)) continue;
    const runtime = runtimes.get(identifier);
    if (runtime?.isAvailable === false) continue;
    for (const candidate of group) {
      if (!candidate?.isAvailable || !UUID.test(candidate.udid)) continue;
      const name = labelOf(candidate.name);
      if (!name) continue;
      const type = types.get(candidate.deviceTypeIdentifier);
      if (type?.bundlePath) bundles.set(candidate.udid.toUpperCase(), type.bundlePath);
      devices.push({
        id: candidate.udid.toUpperCase(), name, runtime: labelOf(runtime?.name) || `iOS ${identifier.slice(IOS_RUNTIME.length).replaceAll('-', '.')}`,
        build: labelOf(runtime?.buildversion ?? runtime?.buildVersion, 32),
        model: labelOf(candidate.deviceTypeIdentifier, 180).replace(DEVICE_TYPE, ''),
        modelName: labelOf(type?.name), family: ['iPhone', 'iPad'].includes(type?.productFamily) ? type.productFamily : null,
        booted: candidate.state === 'Booted',
      });
    }
  }
  return devices.sort((a, b) => Number(b.booted) - Number(a.booted) || a.name.localeCompare(b.name) || a.runtime.localeCompare(b.runtime) || a.id.localeCompare(b.id));
}

export function simulatorFrame(png) {
  if (png.length < 24 || !png.subarray(0, 8).equals(PNG_HEADER) || png.readUInt32BE(8) !== 13 || png.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  if (width === 0 || height === 0 || width > 8192 || height > 8192) return null;
  return {width, height, orientation: width > height ? 'landscape' : width < height ? 'portrait' : 'square'};
}

/** Persistent `axe serve --udid <id>` pool so interactive taps/swipes/keys avoid Swift cold-start latency. */
function createAxeServePool({processes, toolEnv, idleMs = 45_000}) {
  const workers = new Map();
  const starting = new Map();
  let disposed = false;

  function drop(udid, error) {
    const worker = workers.get(udid);
    if (!worker) return;
    workers.delete(udid);
    clearTimeout(worker.idleTimer);
    while (worker.waiters.length) {
      const waiter = worker.waiters.shift();
      clearTimeout(waiter.timer);
      waiter.reject(error ?? new Error('AXe session closed.'));
    }
    try { worker.child.stdin?.end(); } catch {}
    void worker.proc.terminate(worker.child).catch(() => {});
  }

  function touchIdle(udid, worker) {
    clearTimeout(worker.idleTimer);
    worker.idleTimer = setTimeout(() => {
      if (!worker.waiters.length) drop(udid);
    }, idleMs);
    worker.idleTimer.unref?.();
  }

  async function ensure(tool, udid) {
    const existing = workers.get(udid);
    if (existing && !existing.broken) {
      if (!existing.ready && existing.readyPromise) {
        try { await existing.readyPromise; } catch {}
      }
      if (!existing.broken && workers.get(udid) === existing) return existing;
    }
    const inflight = starting.get(udid);
    if (inflight) return inflight;
    if (workers.get(udid)) drop(udid);
    if (disposed) throw new Error('Simulator service is stopping.');
    const launchPromise = (async () => {
      const env = await toolEnv();
      if (disposed) throw new Error('Simulator service is stopping.');
      const proc = processes();
      const child = proc.launch(tool, ['serve', '--udid', udid], {cwd: '/', env, stdin: 'pipe'});
      const worker = {child, proc, buffer: '', ready: false, broken: false, waiters: [], idleTimer: undefined, readyPromise: null};
      workers.set(udid, worker);
      worker.readyPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          worker.broken = true;
          drop(udid, new Error('AXe serve startup timed out.'));
          reject(new Error('AXe serve startup timed out.'));
        }, 8000);
        timer.unref?.();
        worker.onReady = err => {
          clearTimeout(timer);
          if (err) reject(err);
          else resolve();
        };
      });
      child.stderr.resume();
      child.stdout.on('data', chunk => {
        worker.buffer += chunk.toString('utf8');
        let nl;
        while ((nl = worker.buffer.indexOf('\n')) >= 0) {
          const line = worker.buffer.slice(0, nl).trim();
          worker.buffer = worker.buffer.slice(nl + 1);
          if (!line) continue;
          let parsed;
          try { parsed = JSON.parse(line); } catch { continue; }
          if (!worker.ready) {
            if (parsed.command === 'serve' && parsed.data?.result?.ready) {
              worker.ready = true;
              worker.onReady?.(null);
              touchIdle(udid, worker);
            } else if (parsed.didError) {
              worker.broken = true;
              worker.onReady?.(new Error(parsed.error || 'AXe serve failed.'));
              drop(udid);
            }
            continue;
          }
          const waiter = worker.waiters.shift();
          if (!waiter) continue;
          clearTimeout(waiter.timer);
          if (parsed.didError) waiter.reject(new Error(parsed.error || 'AXe command failed.'));
          else waiter.resolve(parsed);
          touchIdle(udid, worker);
        }
      });
      const ended = () => {
        worker.broken = true;
        if (!worker.ready) worker.onReady?.(new Error('AXe serve exited before ready.'));
        drop(udid, new Error('AXe serve exited.'));
      };
      child.once('exit', ended);
      child.once('error', ended);
      await worker.readyPromise;
      return worker;
    })();
    starting.set(udid, launchPromise);
    try {
      return await launchPromise;
    } finally {
      if (starting.get(udid) === launchPromise) starting.delete(udid);
    }
  }

  return {
    async exec(tool, udid, tokens, timeoutMs = 15_000) {
      // Only send clean, single-token safe command lines over `axe serve` stdio.
      if (tokens.some(token => /[\s"'\\`\x00-\x1f]/.test(token))) return null;
      const worker = await ensure(tool, udid);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          worker.broken = true;
          drop(udid, new Error('AXe command timed out.'));
          reject(new Error('AXe command timed out.'));
        }, timeoutMs);
        timer.unref?.();
        worker.waiters.push({resolve, reject, timer});
        clearTimeout(worker.idleTimer);
        worker.child.stdin.write(`${tokens.join(' ')}\n`);
      });
    },
    invalidate(udid) { drop(udid); },
    async stop() {
      disposed = true;
      for (const udid of [...workers.keys()]) drop(udid);
    },
  };
}

/** Ring-buffered live iOS simulator log stream (`simctl spawn <id> log stream --style compact`). */
function createIosLogStreams({processes, toolEnv, idleMs = 25_000, maxLines = 500}) {
  const streams = new Map();

  function drop(udid) {
    const entry = streams.get(udid);
    if (!entry) return;
    streams.delete(udid);
    clearTimeout(entry.idleTimer);
    void entry.proc.terminate(entry.child).catch(() => {});
  }

  async function ensure(udid) {
    let entry = streams.get(udid);
    if (!entry) {
      const env = await toolEnv();
      const proc = processes();
      const child = proc.launch('/usr/bin/xcrun', ['simctl', 'spawn', udid, 'log', 'stream', '--style', 'compact', '--level', 'default'], {cwd: '/', env});
      entry = {child, proc, lines: [], buffer: '', idleTimer: undefined};
      streams.set(udid, entry);
      child.stderr.resume();
      child.stdout.on('data', chunk => {
        entry.buffer += chunk.toString('utf8');
        let nl;
        while ((nl = entry.buffer.indexOf('\n')) >= 0) {
          const line = entry.buffer.slice(0, nl).trimEnd();
          entry.buffer = entry.buffer.slice(nl + 1);
          if (!line || line.startsWith('Filtering the log data') || line.startsWith('Timestamp')) continue;
          entry.lines.push(line);
          if (entry.lines.length > maxLines) entry.lines.splice(0, entry.lines.length - maxLines);
        }
      });
      child.once('exit', () => { if (streams.get(udid) === entry) streams.delete(udid); });
      child.once('error', () => { if (streams.get(udid) === entry) streams.delete(udid); });
      // Brief settle window on first open so initial lines appear immediately.
      await delay(250);
    }
    clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => drop(udid), idleMs);
    entry.idleTimer.unref?.();
    return entry;
  }

  return {
    async read(udid, {bundleId, query = '', limit = 200} = {}) {
      const entry = await ensure(udid);
      const appNeedle = bundleId ? bundleId.split('.').at(-1)?.toLowerCase() ?? '' : '';
      const textNeedle = query.trim().toLowerCase();
      const filtered = entry.lines.filter(line => {
        const lower = line.toLowerCase();
        if (appNeedle && !lower.includes(appNeedle) && !lower.includes(bundleId.toLowerCase())) return false;
        if (textNeedle && !lower.includes(textNeedle)) return false;
        return true;
      });
      return filtered.slice(-Math.min(Math.max(Number(limit) || 200, 10), maxLines));
    },
    invalidate(udid) { drop(udid); },
    async stop() {
      for (const udid of [...streams.keys()]) drop(udid);
    },
  };
}

export function createSimulator({
  run,
  refuse,
  findInput = async () => null,
  findAdb = async () => null,
  processes,
  toolEnv = async () => process.env,
  now = Date.now,
  temporary = os.tmpdir,
}) {
  const simctl = (args, timeout, options = {}) => run('/usr/bin/xcrun', ['simctl', ...args], {timeout, ...options});
  const bundles = new Map();
  // Each simulator owns one pasteboard, even when several Aux chats target it.
  const pendingPastes = new Map();
  const activeScreens = new Map();
  const activeRecordings = new Map();
  let cachedDevices = null;
  let cachedDevicesAt = -Infinity;
  const bezelOf = deviceBezels(run);
  const axeServe = processes ? createAxeServePool({processes, toolEnv}) : null;
  const iosLogs = processes ? createIosLogStreams({processes, toolEnv}) : null;
  const android = createAndroidSimulator({run, refuse, findAdb, processes, toolEnv, now, temporary});

  let rotationProbe;
  let retryRotationAt = 0;
  function canRotate() {
    if (!rotationProbe || now() >= retryRotationAt) {
      retryRotationAt = Infinity;
      rotationProbe = run('/usr/bin/xcrun', ['devicectl', 'device', 'orientation', 'rotate', '--help'], {cwd: '/', timeout: 12_000})
        .then(result => {
          if (result.code !== 0) retryRotationAt = now() + 5000;
          return result.code === 0;
        });
    }
    return rotationProbe;
  }

  async function displayRotation(id) {
    if (!await canRotate()) return null;
    const result = await run('/usr/bin/xcrun', ['devicectl', 'device', 'info', 'displays', '--device', id, '--json-output', '-'], {cwd: '/', timeout: 4000});
    if (result.code !== 0) return null;
    try {
      const display = JSON.parse(result.stdout)?.result?.displays?.find(item => item.primary);
      const match = /^rot(0|90|180|270)$/.exec(display?.currentOrientation);
      return match ? Number(match[1]) : null;
    } catch { return null; }
  }

  async function list() {
    const [iosResult, androidInventory] = await Promise.all([
      simctl(['list', '--json'], 15_000),
      android.list().catch(() => ({available: false, devices: []})),
    ]);
    const iosDevices = iosResult.code === 0 ? simulatorDevices(iosResult.stdout, bundles) : null;
    const androidDevices = androidInventory.devices ?? [];
    const combined = [...(iosDevices ?? []), ...androidDevices];
    cachedDevices = combined;
    cachedDevicesAt = now();
    return {
      available: iosDevices !== null || androidDevices.length > 0,
      devices: combined,
      ...(androidDevices.length > 0 ? {androidAvailable: true} : {}),
    };
  }

  async function appearance(id) {
    const result = await simctl(['ui', id, 'appearance'], 6000);
    const mode = result.code === 0 ? result.stdout.trim().toLowerCase() : '';
    return mode === 'light' || mode === 'dark' ? mode : null;
  }

  async function contentSize(id) {
    const result = await simctl(['ui', id, 'content_size'], 6000);
    const value = result.code === 0 ? result.stdout.trim().toLowerCase() : '';
    return CONTENT_SIZES.includes(value) ? value : null;
  }

  async function deviceOf(id, {allowCached = false} = {}) {
    const target = isAndroidDeviceId(id) ? id : id.toUpperCase();
    if (allowCached && cachedDevices && now() - cachedDevicesAt < 5000) {
      const hit = cachedDevices.find(candidate => candidate.id === target);
      if (hit?.booted) return hit;
    }
    const {devices} = await list();
    const device = devices.find(candidate => candidate.id === target);
    if (!device) throw refuse('NOT_FOUND', isAndroidDeviceId(id) ? 'That Android device is unavailable.' : 'That iOS Simulator is unavailable.');
    return device;
  }

  async function captureDevice(device) {
    if (device.platform === 'android') return android.capture(device);
    if (!device.booted) throw refuse('PRECONDITION_FAILED', 'Start this simulator before capturing its screen.');
    const directory = await mkdtemp(path.join(temporary(), 'aux-simulator-'));
    try {
      const file = path.join(directory, 'screen.png');
      const [before, rotation] = await Promise.all([appearance(device.id), displayRotation(device.id)]);
      const result = await simctl(['io', device.id, 'screenshot', '--type=png', '--display=internal', file], 12_000);
      if (result.code !== 0) throw refuse('PRECONDITION_FAILED', 'The simulator could not capture its screen.');
      const capturedAt = new Date(now()).toISOString();
      const after = await appearance(device.id);
      const info = await stat(file);
      if (info.size > PNG_LIMIT) throw refuse('PAYLOAD_TOO_LARGE', 'The simulator screenshot is larger than 8 MB.');
      const png = await readFile(file);
      const frame = simulatorFrame(png);
      if (!frame) throw refuse('PRECONDITION_FAILED', 'The simulator returned an unreadable screenshot.');
      const sameOrientation = rotation !== null && (rotation % 180 === 90) === (frame.width > frame.height);
      return {image: png.toString('base64'), device, ...frame, rotation: sameOrientation ? rotation : null,
        appearance: before === after ? after : null, capturedAt};
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  }

  async function getIosState(device) {
    if (!device.booted) throw refuse('PRECONDITION_FAILED', 'Start this simulator first.');
    const tool = await findInput();
    const [mode, size, appsResult, settingsResult] = await Promise.all([
      appearance(device.id),
      contentSize(device.id),
      simctl(['listapps', device.id], 10_000),
      tool ? run(tool, ['--output', 'json', 'settings', 'show', '--udid', device.id], {timeout: 8000}) : Promise.resolve(null),
    ]);
    let voiceOver = null;
    let axeAppearance = null;
    let axeTextSize = null;
    if (settingsResult?.code === 0) {
      try {
        const parsed = JSON.parse(settingsResult.stdout)?.data?.result;
        if (typeof parsed?.voiceOver === 'boolean') voiceOver = parsed.voiceOver;
        if (parsed?.appearance === 'light' || parsed?.appearance === 'dark') axeAppearance = parsed.appearance;
        if (typeof parsed?.textSize === 'string' && CONTENT_SIZES.includes(parsed.textSize.toLowerCase())) axeTextSize = parsed.textSize.toLowerCase();
      } catch {}
    }
    const apps = appsResult.code === 0 ? parseSimctlApps(appsResult.stdout) : [];
    const rec = activeRecordings.get(device.id);
    return {
      platform: 'ios',
      appearance: mode ?? axeAppearance,
      textSize: size ?? axeTextSize ?? 'large',
      voiceOver,
      apps,
      recording: rec ? {active: true, startedAt: rec.startedAt} : null,
    };
  }

  async function startIosRecording(device) {
    if (!device.booted) throw refuse('PRECONDITION_FAILED', 'Start this simulator first.');
    if (activeRecordings.has(device.id)) throw refuse('CONFLICT', 'A recording is already in progress on this simulator.');
    if (!processes) throw refuse('PRECONDITION_FAILED', 'Video recording requires the local process launcher.');
    const dir = await mkdtemp(path.join(temporary(), 'aux-sim-video-'));
    const file = path.join(dir, 'recording.mp4');
    const env = await toolEnv();
    const tool = await findInput();
    const proc = processes();
    const usesAxe = Boolean(tool);
    const child = usesAxe
      ? proc.launch(tool, ['record-video', '--udid', device.id, '--fps', '20', '--quality', '80', '--output', file], {cwd: '/', env})
      : proc.launch('/usr/bin/xcrun', ['simctl', 'io', device.id, 'recordVideo', '--codec=h264', '--force', file], {cwd: '/', env});
    child.stdout.resume();
    child.stderr.resume();
    const entry = {child, proc, dir, file, usesAxe, startedAt: now(), exited: false};
    activeRecordings.set(device.id, entry);
    child.once('exit', () => { entry.exited = true; });
    return {recording: true, startedAt: entry.startedAt};
  }

  async function stopIosRecording(device) {
    const entry = activeRecordings.get(device.id);
    if (!entry) throw refuse('PRECONDITION_FAILED', 'No recording is active on this simulator.');
    activeRecordings.delete(device.id);
    const {child, proc, dir, file, usesAxe, startedAt} = entry;
    try {
      if (!entry.exited) {
        if (!usesAxe && Number.isSafeInteger(child.pid) && child.pid > 0) {
          try { process.kill(child.pid, 'SIGINT'); } catch {}
          await Promise.race([
            new Promise(resolve => child.once('exit', resolve)),
            delay(5000),
          ]);
        }
        await proc.terminate(child).catch(() => {});
      }
      const info = await stat(file).catch(() => null);
      if (!info || info.size === 0) throw refuse('PRECONDITION_FAILED', 'The simulator recording was empty.');
      if (info.size > VIDEO_LIMIT) throw refuse('PAYLOAD_TOO_LARGE', 'The simulator recording is larger than 64 MB.');
      const bytes = await readFile(file);
      const durationMs = Math.max(100, now() - startedAt);
      const safeName = device.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'simulator';
      return {
        video: bytes.toString('base64'),
        mimeType: 'video/mp4',
        filename: `${safeName}-${new Date(now()).toISOString().replace(/[:.]/g, '-')}.mp4`,
        durationMs,
        bytes: bytes.length,
      };
    } finally {
      await rm(dir, {recursive: true, force: true});
    }
  }

  async function readIosLogs(device, {bundleId, query = '', limit = 200} = {}) {
    if (!device.booted) throw refuse('PRECONDITION_FAILED', 'Start this simulator first.');
    if (iosLogs) {
      const lines = await iosLogs.read(device.id, {bundleId, query, limit});
      return {lines, capturedAt: new Date(now()).toISOString()};
    }
    const result = await simctl(['spawn', device.id, 'log', 'show', '--last', '5s', '--style', 'compact'], 10_000);
    if (result.code !== 0) throw refuse('PRECONDITION_FAILED', 'Could not read simulator logs.');
    const needle = query.trim().toLowerCase();
    const appNeedle = bundleId ? bundleId.split('.').at(-1)?.toLowerCase() ?? '' : '';
    const lines = result.stdout.split(/\r?\n/)
      .filter(line => line && !line.startsWith('Timestamp') && !line.startsWith('Filtering'))
      .filter(line => {
        const lower = line.toLowerCase();
        if (appNeedle && !lower.includes(appNeedle) && !lower.includes(bundleId.toLowerCase())) return false;
        return !needle || lower.includes(needle);
      })
      .slice(-Math.min(Math.max(Number(limit) || 200, 10), 500));
    return {lines, capturedAt: new Date(now()).toISOString()};
  }

  async function act(input) {
    const parsed = simulatorInput.parse(input);
    const {action, deviceId, x, y, toX, toY, text, bundleId, label, identifier, key, direction, durationMs,
      latitude, longitude, clear, payload, url, appearance: nextAppearance, textSize, enabled, query, limit} = parsed;
    if (durationMs !== undefined && action !== 'tap' && action !== 'swipe' && action !== 'drag') {
      throw refuse('BAD_REQUEST', 'Duration applies to taps, swipes, and drags.');
    }
    const fastInteractive = input.capture === false && ['tap', 'swipe', 'drag', 'type', 'key', 'home', 'back'].includes(action);
    const device = await deviceOf(deviceId, {allowCached: fastInteractive});
    if (device.platform === 'android') return android.act(device, parsed);

    const timing = durationMs === undefined ? [] : [action === 'tap' ? '--hold' : '--duration', String(durationMs / 1000)];
    const checked = async operation => {
      const result = await operation;
      if (result.code !== 0) throw refuse('PRECONDITION_FAILED', result.stderr.trim().slice(0, 800) || 'The simulator did not complete the action.');
      return result.stdout;
    };

    if (action === 'boot') {
      await checked(simctl(['bootstatus', device.id, '-b'], 180_000));
      device.booted = true;
      cachedDevices = null;
      activeScreens.delete(device.id);
    } else if (!device.booted) {
      throw refuse('PRECONDITION_FAILED', 'Start this simulator first.');
    } else if (action === 'getState') {
      return getIosState(device);
    } else if (action === 'logs') {
      return readIosLogs(device, {bundleId, query, limit});
    } else if (action === 'recordStart') {
      return startIosRecording(device);
    } else if (action === 'recordStop') {
      return stopIosRecording(device);
    } else if (action === 'launch' || action === 'relaunch') {
      if (!bundleId) throw refuse('BAD_REQUEST', 'Specify the installed app’s bundle identifier.');
      if (action === 'relaunch') await simctl(['terminate', device.id, bundleId], 6000).catch(() => {});
      await checked(simctl(['launch', device.id, bundleId], 20_000));
    } else if (action === 'shake') {
      await checked(simctl(['spawn', device.id, 'notifyutil', '-p', 'com.apple.UIKit.SimulatorShake'], 6000));
      if (input.capture === false) return {applied: true};
    } else if (action === 'reboot') {
      axeServe?.invalidate(device.id);
      iosLogs?.invalidate(device.id);
      cachedDevices = null;
      activeScreens.delete(device.id);
      await simctl(['shutdown', device.id], 20_000).catch(() => {});
      await checked(simctl(['bootstatus', device.id, '-b'], 180_000));
      device.booted = true;
    } else if (action === 'openUrl') {
      if (!url || !/^[a-zA-Z][a-zA-Z0-9+.-]{0,31}:[^\s\x00-\x1f]{1,2048}$/.test(url)) {
        throw refuse('BAD_REQUEST', 'Provide a valid URL or deep link (for example https://… or myapp://…).');
      }
      await checked(simctl(['openurl', device.id, url], 10_000));
      if (input.capture === false) return {applied: true, url};
    } else if (action === 'setLocation') {
      if (clear) {
        await checked(simctl(['location', device.id, 'clear'], 8000));
        return {applied: true, cleared: true};
      }
      if (latitude === undefined || longitude === undefined) {
        throw refuse('BAD_REQUEST', 'Provide latitude and longitude, or clear the simulated location.');
      }
      await checked(simctl(['location', device.id, 'set', `${latitude},${longitude}`], 8000));
      return {applied: true, latitude, longitude};
    } else if (action === 'push') {
      if (!payload) throw refuse('BAD_REQUEST', 'Provide a JSON push notification payload.');
      let parsedPayload;
      try { parsedPayload = JSON.parse(payload); } catch {
        throw refuse('BAD_REQUEST', 'Push notification payload must be valid JSON.');
      }
      if (!parsedPayload || typeof parsedPayload !== 'object' || Array.isArray(parsedPayload) || !parsedPayload.aps || typeof parsedPayload.aps !== 'object') {
        throw refuse('BAD_REQUEST', 'Push payload must be a JSON object containing an "aps" object.');
      }
      const targetBundle = bundleId || (typeof parsedPayload['Simulator Target Bundle'] === 'string' ? parsedPayload['Simulator Target Bundle'] : '');
      if (!targetBundle || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(targetBundle)) {
        throw refuse('BAD_REQUEST', 'Specify a valid target app bundle identifier.');
      }
      const serialized = JSON.stringify(parsedPayload);
      if (Buffer.byteLength(serialized, 'utf8') > 4096) throw refuse('BAD_REQUEST', 'Push payload must be 4096 bytes or less.');
      await checked(simctl(['push', device.id, targetBundle, '-'], 10_000, {input: serialized}));
      return {applied: true, bundleId: targetBundle};
    } else if (action === 'setAppearance') {
      if (nextAppearance !== 'light' && nextAppearance !== 'dark') throw refuse('BAD_REQUEST', 'Choose light or dark appearance.');
      await checked(simctl(['ui', device.id, 'appearance', nextAppearance], 6000));
      return {applied: true, appearance: nextAppearance};
    } else if (action === 'setTextSize') {
      if (!textSize) throw refuse('BAD_REQUEST', 'Choose a Dynamic Type text size.');
      await checked(simctl(['ui', device.id, 'content_size', textSize], 6000));
      return {applied: true, textSize};
    } else if (action === 'setVoiceOver') {
      if (typeof enabled !== 'boolean') throw refuse('BAD_REQUEST', 'Specify whether VoiceOver should be enabled.');
      const tool = await findInput();
      if (!tool) throw refuse('PRECONDITION_FAILED', 'Install AXe to toggle VoiceOver on this simulator.');
      await checked(run(tool, ['settings', 'set', '--udid', device.id, '--voiceover', enabled ? 'on' : 'off'], {timeout: 10_000}));
      return {applied: true, voiceOver: enabled};
    } else if (action === 'rotate') {
      if (!direction) throw refuse('BAD_REQUEST', 'Choose left or right to rotate the simulator.');
      activeScreens.delete(device.id);
      const reply = await checked(run('/usr/bin/xcrun', ['devicectl', 'device', 'orientation', 'rotate', '--device', device.id, direction, '--json-output', '-'], {cwd: '/', timeout: 12_000}));
      const orientation = JSON.parse(reply).result?.deviceOrientationNonFlat;
      const target = ROTATIONS[orientation];
      // CoreDevice acknowledges gravity before UIKit commits its new surface.
      // A portrait-only app may keep the previous display rotation.
      for (let attempt = 0; target !== undefined && attempt < 6; attempt++) {
        if (await displayRotation(device.id) === target) break;
        await delay(150);
      }
    } else if (action !== 'observe') {
      const tool = await findInput();
      if (!tool) throw refuse('PRECONDITION_FAILED', 'Install AXe to interact with the simulator screen.');
      const axeOneShot = args => checked(run(tool, [...args, '--udid', device.id], {timeout: 20_000}));
      const axeFast = async (args, oneShotArgs = args) => {
        if (axeServe) {
          try {
            const served = await axeServe.exec(tool, device.id, args);
            if (served) return JSON.stringify(served);
          } catch {
            activeScreens.delete(device.id);
            // Fall back cleanly to one-shot `axe` on transient serve failure.
          }
        }
        return axeOneShot(oneShotArgs);
      };
      if (action === 'inspect') {
        const tree = JSON.parse(await axeOneShot(['describe-ui']));
        const controls = [];
        function visit(node) {
          if (!node || typeof node !== 'object' || controls.length >= 128) return;
          if (Array.isArray(node)) {
            for (const child of node) visit(child);
            return;
          }
          const controlLabel = labelOf(node.AXLabel, 256);
          const controlId = labelOf(node.AXUniqueId, 256);
          if (controlLabel || controlId) controls.push({role: labelOf(node.type), ...(controlLabel && {label: controlLabel}), ...(controlId && {identifier: controlId})});
          visit(node.children);
        }
        visit(tree);
        return {...await captureDevice(device), controls};
      }
      if (action === 'tap' && (label || identifier)) {
        if ((label && identifier) || x !== undefined || y !== undefined) {
          throw refuse('BAD_REQUEST', 'Choose one accessibility label, one identifier, or a pair of coordinates.');
        }
        await axeOneShot(['tap', identifier ? '--id' : '--label', identifier ?? label, ...timing]);
      } else if (action === 'home') {
        await axeFast(['button', 'home']);
      } else if (action === 'back') {
        await axeFast(['key', String(KEY_CODES.Escape)]);
      } else if (action === 'key') {
        if (!key) throw refuse('BAD_REQUEST', 'Specify a key to press.');
        const combo = KEY_COMBOS[key];
        await axeFast(combo ? ['key-combo', '--modifiers', String(combo[0]), '--key', String(combo[1])] : ['key', String(KEY_CODES[key])]);
      } else if (action === 'type') {
        if (!text) throw refuse('BAD_REQUEST', 'Provide text to type into the focused field.');
        if (/^[\x20-\x7e\n\t]+$/.test(text)) {
          await checked(run(tool, ['type', '--udid', device.id, '--', text], {timeout: 20_000}));
        } else {
          const paste = (pendingPastes.get(device.id) ?? Promise.resolve()).then(async () => {
            // Apple's standalone simulator windows and its explicit sync command can mirror a
            // simulator write to the Mac, so only use its pasteboard when that route is idle.
            const sharing = await run('/usr/bin/pgrep', ['-u', String(process.getuid()), '-f',
              '(/(DeviceHub|Simulator)\\.app/Contents/MacOS/(DeviceHub|Simulator)( |$)|(^|/)devicectl .*pasteboard sync-with-host( |$))'], {timeout: 3000});
            if (sharing.code !== 1) throw refuse('PRECONDITION_FAILED', 'Unicode input needs the simulator clipboard. Close the standalone Simulator or Devices window and stop Mac clipboard sync, then try again.');
            await checked(run(tool, ['clipboard', 'copy', '--stdin', '--udid', device.id], {input: text, timeout: 10_000}));
            await axeFast(['key-combo', '--modifiers', '227', '--key', '25']);
          });
          const settled = paste.catch(() => {});
          pendingPastes.set(device.id, settled);
          try { await paste; } finally {
            if (pendingPastes.get(device.id) === settled) pendingPastes.delete(device.id);
          }
        }
      } else {
        if (x === undefined || y === undefined || ((action === 'swipe' || action === 'drag') && (toX === undefined || toY === undefined))) {
          throw refuse('BAD_REQUEST', 'Specify screen coordinates between 0 and 1.');
        }
        const readActiveScreen = async () => {
          const cached = axeServe ? activeScreens.get(device.id) : null;
          if (cached && now() - cached.at < 1500) return cached.screen;
          const raw = axeServe ? await axeFast(['displays'], ['--output', 'json', 'displays']) : await axeOneShot(['--output', 'json', 'displays']);
          const report = JSON.parse(raw);
          const screen = report?.data?.result?.activeScreen;
          if (!(screen?.width > 0 && screen.height > 0 && Number.isInteger(screen.id) && screen.uuid)) {
            throw refuse('PRECONDITION_FAILED', 'AXe could not identify the simulator’s active screen.');
          }
          if (axeServe) activeScreens.set(device.id, {screen, at: now()});
          return screen;
        };
        const screen = await readActiveScreen();
        const point = (n, size) => String(Math.round(n * (size - 1)));
        let gesture;
        if (action === 'tap') {
          const location = ['-x', point(x, screen.width), '-y', point(y, screen.height)];
          gesture = durationMs === undefined ? ['tap', ...location]
            : ['touch', ...location, '--down', '--up', '--delay', String(durationMs / 1000)];
        } else if (action === 'drag') {
          gesture = ['drag', '--start-x', point(x, screen.width), '--start-y', point(y, screen.height),
            '--end-x', point(toX, screen.width), '--end-y', point(toY, screen.height), ...timing];
        } else {
          gesture = ['swipe', '--start-x', point(x, screen.width), '--start-y', point(y, screen.height),
            '--end-x', point(toX, screen.width), '--end-y', point(toY, screen.height), ...timing];
        }
        try {
          await axeFast([...gesture, '--input-mode', 'selected', '--screen-id', String(screen.id), '--screen-uuid', screen.uuid]);
        } catch (error) {
          activeScreens.delete(device.id);
          throw error;
        }
      }
    }
    if (input.capture === false && ['tap', 'swipe', 'drag', 'type', 'key', 'home', 'back', 'shake'].includes(action)) {
      return {applied: true};
    }
    return captureDevice(device);
  }

  async function stop() {
    const tasks = [];
    if (axeServe) tasks.push(axeServe.stop());
    if (iosLogs) tasks.push(iosLogs.stop());
    tasks.push(android.stop());
    for (const entry of activeRecordings.values()) {
      tasks.push(entry.proc.terminate(entry.child).catch(() => {}));
      tasks.push(rm(entry.dir, {recursive: true, force: true}).catch(() => {}));
    }
    activeRecordings.clear();
    await Promise.allSettled(tasks);
  }

  return {
    list,
    canRotate,
    captureAndroidPng: serial => android.captureRawPng(serial),
    bezel: async id => {
      if (isAndroidDeviceId(id)) return null;
      const device = await deviceOf(id);
      return bezelOf(bundles.get(device.id));
    },
    capture: async id => captureDevice(await deviceOf(id)),
    act,
    stop,
  };
}
