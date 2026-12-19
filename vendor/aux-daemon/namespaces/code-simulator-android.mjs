// Android emulator and USB device bridge over local ADB (auto-detected when adb is installed).
import {existsSync} from 'node:fs';
import {mkdtemp, readFile, rm, stat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const ANDROID_ID_PATTERN = /^android:([A-Za-z0-9._:-]{1,128})$/;
const PNG_HEADER = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_LIMIT = 12 * 1024 * 1024;
const VIDEO_LIMIT = 64 * 1024 * 1024;

const ANDROID_KEYCODES = {
  Enter: 66,
  Escape: 111,
  Backspace: 67,
  Tab: 61,
  Delete: 112,
  ArrowRight: 22,
  ArrowLeft: 21,
  ArrowDown: 20,
  ArrowUp: 19,
  Space: 62,
  Home: 122,
  End: 123,
  Back: 4,
};

const TEXT_SIZE_TO_SCALE = {
  'extra-small': 0.85,
  small: 0.9,
  medium: 0.95,
  large: 1.0,
  'extra-large': 1.15,
  'extra-extra-large': 1.3,
  'extra-extra-extra-large': 1.45,
  'accessibility-medium': 1.55,
  'accessibility-large': 1.65,
  'accessibility-extra-large': 1.8,
  'accessibility-extra-extra-large': 1.9,
  'accessibility-extra-extra-extra-large': 2.0,
};

const SCALE_STOPS = Object.entries(TEXT_SIZE_TO_SCALE);

export const isAndroidDeviceId = id => typeof id === 'string' && ANDROID_ID_PATTERN.test(id);
export const androidSerialOf = id => ANDROID_ID_PATTERN.exec(id)?.[1] ?? null;
export const androidDeviceId = serial => `android:${serial}`;

export function scaleToTextSize(scale) {
  const numeric = Number(scale);
  if (!Number.isFinite(numeric) || numeric <= 0) return 'large';
  let best = 'large';
  let distance = Infinity;
  for (const [name, value] of SCALE_STOPS) {
    const delta = Math.abs(value - numeric);
    if (delta < distance) {
      distance = delta;
      best = name;
    }
  }
  return best;
}

export function textSizeToScale(size) {
  return TEXT_SIZE_TO_SCALE[size] ?? 1.0;
}

const VALID_URL = /^[a-zA-Z][a-zA-Z0-9+.-]{0,31}:[^\s\x00-\x1f]{1,2048}$/;
const VALID_PACKAGE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

/** POSIX single-quote an argument for `adb shell`, which passes concatenated args to `/system/bin/sh -c`. */
export function posixShellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

/** Escape single-line text for `adb shell input text`, stripping control characters and escaping POSIX metacharacters. */
export function escapeAndroidText(text) {
  let out = '';
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (ch === ' ') out += '%s';
    else if (code < 0x20 || code === 0x7f) continue;
    else if ('\\"\'()<>|;&*~$`!?#[]{}'.includes(ch)) out += `\\${ch}`;
    else out += ch;
  }
  return out;
}

export function parseAdbDevices(stdout) {
  const devices = [];
  for (const raw of String(stdout ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('List of devices') || line.startsWith('*')) continue;
    const parts = line.split(/\s+/);
    const serial = parts[0];
    const state = parts[1];
    if (!serial || !state || !/^[A-Za-z0-9._:-]{1,128}$/.test(serial)) continue;
    if (state !== 'device' && state !== 'offline' && state !== 'unauthorized') continue;
    const props = {};
    for (const token of parts.slice(2)) {
      const idx = token.indexOf(':');
      if (idx > 0) props[token.slice(0, idx)] = token.slice(idx + 1);
    }
    const rawModel = (props.model || props.device || serial).replaceAll('_', ' ');
    devices.push({
      serial,
      state,
      model: rawModel,
      emulator: serial.startsWith('emulator-'),
    });
  }
  return devices;
}

export function parsePngDimensions(png) {
  if (!Buffer.isBuffer(png) || png.length < 24 || !png.subarray(0, 8).equals(PNG_HEADER)
    || png.readUInt32BE(8) !== 13 || png.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (width === 0 || height === 0 || width > 8192 || height > 8192) return null;
  return {width, height, orientation: width > height ? 'landscape' : width < height ? 'portrait' : 'square'};
}

export function createAdbLocator({which, toolEnv, home = os.homedir, checkExists = existsSync}) {
  return async () => {
    const env = await toolEnv();
    const fromPath = which('adb', env.PATH);
    if (fromPath) return fromPath;
    const candidates = [
      path.join(home(), 'Library', 'Android', 'sdk', 'platform-tools', 'adb'),
      '/opt/homebrew/bin/adb',
      '/usr/local/bin/adb',
    ];
    return candidates.find(candidate => checkExists(candidate)) ?? null;
  };
}

export function createAndroidSimulator({
  run,
  refuse,
  findAdb = async () => null,
  processes,
  toolEnv = async () => process.env,
  now = Date.now,
  temporary = os.tmpdir,
}) {
  const deviceMeta = new Map();
  const activeRecordings = new Map();
  const displaySizes = new Map();

  async function requireAdb() {
    const adb = await findAdb();
    if (!adb) throw refuse('PRECONDITION_FAILED', 'Android Debug Bridge (adb) is not installed on this Mac.');
    return adb;
  }

  async function adbRun(serial, args, timeout = 12_000) {
    const adb = await requireAdb();
    return run(adb, ['-s', serial, ...args], {timeout});
  }

  async function checked(serial, args, timeout = 12_000) {
    const result = await adbRun(serial, args, timeout);
    if (result.code !== 0) {
      throw refuse('PRECONDITION_FAILED', result.stderr?.trim().slice(0, 800) || 'Android device did not complete the action.');
    }
    return result.stdout;
  }

  async function captureRawPng(serial) {
    const adb = await requireAdb();
    if (processes) {
      const env = await toolEnv();
      const proc = processes();
      const child = proc.launch(adb, ['-s', serial, 'exec-out', 'screencap', '-p'], {cwd: '/', env});
      const chunks = [];
      let total = 0;
      let tooLarge = false;
      const done = await new Promise(resolve => {
        const timer = setTimeout(() => {
          void proc.terminate(child);
          resolve({code: -1, error: 'timeout'});
        }, 10_000);
        timer.unref?.();
        child.stdout.on('data', chunk => {
          total += chunk.length;
          if (total > PNG_LIMIT) {
            tooLarge = true;
            void proc.terminate(child);
            return;
          }
          chunks.push(chunk);
        });
        child.stderr.resume();
        child.once('exit', code => { clearTimeout(timer); resolve({code: code ?? -1}); });
        child.once('error', () => { clearTimeout(timer); resolve({code: -1}); });
      });
      if (tooLarge) throw refuse('PAYLOAD_TOO_LARGE', 'The Android screenshot is larger than 12 MB.');
      if (done.code !== 0) throw refuse('PRECONDITION_FAILED', 'Could not capture the Android screen.');
      return Buffer.concat(chunks);
    }
    // Fallback when only text `run` is injected (e.g. unit tests): capture to device temp file and pull.
    const dir = await mkdtemp(path.join(temporary(), 'aux-adb-shot-'));
    const remote = `/data/local/tmp/aux-screen-${now()}.png`;
    const local = path.join(dir, 'screen.png');
    try {
      await checked(serial, ['shell', 'screencap', '-p', remote], 8000);
      await checked(serial, ['pull', remote, local], 8000);
      const info = await stat(local);
      if (info.size > PNG_LIMIT) throw refuse('PAYLOAD_TOO_LARGE', 'The Android screenshot is larger than 12 MB.');
      return await readFile(local);
    } finally {
      await adbRun(serial, ['shell', 'rm', '-f', remote], 3000).catch(() => {});
      await rm(dir, {recursive: true, force: true});
    }
  }

  async function readAppearance(serial) {
    const result = await adbRun(serial, ['shell', 'cmd', 'uimode', 'night'], 3000);
    if (result.code !== 0) return null;
    const text = result.stdout.toLowerCase();
    if (text.includes('yes')) return 'dark';
    if (text.includes('no')) return 'light';
    return null;
  }

  async function readRotation(serial) {
    const result = await adbRun(serial, ['shell', 'dumpsys', 'input'], 3000);
    if (result.code !== 0) return null;
    const match = /SurfaceOrientation:\s*([0-3])/.exec(result.stdout);
    if (!match) return null;
    return [0, 90, 180, 270][Number(match[1])] ?? null;
  }

  async function readDisplaySize(serial) {
    const cached = displaySizes.get(serial);
    if (cached && now() - cached.at < 3000) return cached.size;
    const result = await adbRun(serial, ['shell', 'wm', 'size'], 4000);
    if (result.code === 0) {
      const override = /Override size:\s*(\d+)x(\d+)/.exec(result.stdout);
      const physical = /Physical size:\s*(\d+)x(\d+)/.exec(result.stdout);
      const match = override ?? physical;
      if (match) {
        const size = {width: Number(match[1]), height: Number(match[2])};
        displaySizes.set(serial, {size, at: now()});
        return size;
      }
    }
    const png = await captureRawPng(serial);
    const frame = parsePngDimensions(png);
    if (!frame) throw refuse('PRECONDITION_FAILED', 'Could not read the Android display dimensions.');
    const size = {width: frame.width, height: frame.height};
    displaySizes.set(serial, {size, at: now()});
    return size;
  }

  async function list() {
    const adb = await findAdb();
    if (!adb) return {available: false, devices: []};
    const result = await run(adb, ['devices', '-l'], {timeout: 5000});
    if (result.code !== 0) return {available: false, devices: []};
    const raw = parseAdbDevices(result.stdout);
    const devices = await Promise.all(raw.map(async entry => {
      const booted = entry.state === 'device';
      let meta = deviceMeta.get(entry.serial);
      if (booted && (!meta || now() - meta.at > 60_000)) {
        const [ver, model, density] = await Promise.all([
          run(adb, ['-s', entry.serial, 'shell', 'getprop', 'ro.build.version.release'], {timeout: 3000}),
          run(adb, ['-s', entry.serial, 'shell', 'getprop', 'ro.product.model'], {timeout: 3000}),
          run(adb, ['-s', entry.serial, 'shell', 'getprop', 'ro.build.characteristics'], {timeout: 3000}),
        ]);
        meta = {
          at: now(),
          version: ver.code === 0 ? ver.stdout.trim() : '',
          model: model.code === 0 && model.stdout.trim() ? model.stdout.trim() : entry.model,
          tablet: density.code === 0 && /\btablet\b/i.test(density.stdout),
        };
        deviceMeta.set(entry.serial, meta);
      }
      const name = meta?.model || entry.model;
      return {
        id: androidDeviceId(entry.serial),
        name,
        runtime: meta?.version ? `Android ${meta.version}` : 'Android',
        build: entry.emulator ? 'Emulator' : 'Device',
        model: name,
        modelName: name,
        family: meta?.tablet ? 'Tablet' : 'Phone',
        platform: 'android',
        booted,
      };
    }));
    return {
      available: true,
      devices: devices.sort((a, b) => Number(b.booted) - Number(a.booted) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    };
  }

  async function captureDevice(device) {
    if (!device.booted) throw refuse('PRECONDITION_FAILED', 'This Android device is not online.');
    const serial = androidSerialOf(device.id);
    const [before, rotation, png] = await Promise.all([readAppearance(serial), readRotation(serial), captureRawPng(serial)]);
    const capturedAt = new Date(now()).toISOString();
    const frame = parsePngDimensions(png);
    if (!frame) throw refuse('PRECONDITION_FAILED', 'The Android device returned an unreadable screenshot.');
    displaySizes.set(serial, {size: {width: frame.width, height: frame.height}, at: now()});
    return {
      image: png.toString('base64'),
      device,
      ...frame,
      rotation: rotation !== null && (rotation % 180 === 90) === (frame.width > frame.height) ? rotation : null,
      appearance: before,
      capturedAt,
    };
  }

  async function getState(device) {
    if (!device.booted) throw refuse('PRECONDITION_FAILED', 'This Android device is not online.');
    const serial = androidSerialOf(device.id);
    const [appearance, scaleRes, appsRes] = await Promise.all([
      readAppearance(serial),
      adbRun(serial, ['shell', 'settings', 'get', 'system', 'font_scale'], 3000),
      adbRun(serial, ['shell', 'pm', 'list', 'packages', '-3'], 5000),
    ]);
    const textSize = scaleRes.code === 0 ? scaleToTextSize(scaleRes.stdout.trim()) : 'large';
    const apps = appsRes.code === 0
      ? appsRes.stdout.split(/\r?\n/)
        .map(line => line.replace(/^package:/, '').trim())
        .filter(pkg => /^[A-Za-z0-9._-]+$/.test(pkg))
        .sort()
        .slice(0, 60)
        .map(bundleId => ({bundleId, name: bundleId.split('.').at(-1) || bundleId}))
      : [];
    const rec = activeRecordings.get(device.id);
    return {
      platform: 'android',
      appearance,
      textSize,
      voiceOver: null,
      apps,
      recording: rec ? {active: true, startedAt: rec.startedAt} : null,
    };
  }

  async function readLogs(device, {query = '', limit = 200} = {}) {
    if (!device.booted) throw refuse('PRECONDITION_FAILED', 'This Android device is not online.');
    const serial = androidSerialOf(device.id);
    const capped = Math.min(Math.max(Number(limit) || 200, 10), 500);
    const result = await adbRun(serial, ['logcat', '-d', '-t', String(capped), '-v', 'time'], 6000);
    if (result.code !== 0) throw refuse('PRECONDITION_FAILED', 'Could not read Android logcat output.');
    const needle = query.trim().toLowerCase();
    const lines = result.stdout.split(/\r?\n/).filter(Boolean).filter(line => !needle || line.toLowerCase().includes(needle));
    return {lines: lines.slice(-capped), capturedAt: new Date(now()).toISOString()};
  }

  async function recordStart(device) {
    if (!device.booted) throw refuse('PRECONDITION_FAILED', 'This Android device is not online.');
    if (activeRecordings.has(device.id)) throw refuse('CONFLICT', 'A recording is already in progress on this device.');
    if (!processes) throw refuse('PRECONDITION_FAILED', 'Video recording requires the local process launcher.');
    const adb = await requireAdb();
    const serial = androidSerialOf(device.id);
    const env = await toolEnv();
    const remote = `/data/local/tmp/aux-sim-rec-${now()}.mp4`;
    const proc = processes();
    const child = proc.launch(adb, ['-s', serial, 'shell', 'screenrecord', '--time-limit', '180', remote], {cwd: '/', env});
    child.stdout.resume();
    child.stderr.resume();
    const entry = {child, proc, serial, remote, startedAt: now()};
    activeRecordings.set(device.id, entry);
    child.once('exit', () => {
      if (activeRecordings.get(device.id) === entry) entry.exited = true;
    });
    return {recording: true, startedAt: entry.startedAt};
  }

  async function recordStop(device) {
    const entry = activeRecordings.get(device.id);
    if (!entry) throw refuse('PRECONDITION_FAILED', 'No recording is active on this Android device.');
    activeRecordings.delete(device.id);
    const {child, proc, serial, remote, startedAt} = entry;
    if (!entry.exited) {
      await adbRun(serial, ['shell', 'pkill', '-INT', 'screenrecord'], 3000).catch(() => {});
      await Promise.race([
        new Promise(resolve => child.once('exit', resolve)),
        new Promise(resolve => setTimeout(resolve, 4000)),
      ]);
      await proc.terminate(child).catch(() => {});
    }
    const dir = await mkdtemp(path.join(temporary(), 'aux-adb-video-'));
    const local = path.join(dir, 'recording.mp4');
    try {
      await checked(serial, ['pull', remote, local], 15_000);
      const info = await stat(local);
      if (info.size === 0) throw refuse('PRECONDITION_FAILED', 'The Android recording was empty.');
      if (info.size > VIDEO_LIMIT) throw refuse('PAYLOAD_TOO_LARGE', 'The recording is larger than 64 MB.');
      const bytes = await readFile(local);
      const durationMs = Math.max(100, now() - startedAt);
      return {
        video: bytes.toString('base64'),
        mimeType: 'video/mp4',
        filename: `android-${serial}-${new Date(now()).toISOString().replace(/[:.]/g, '-')}.mp4`,
        durationMs,
        bytes: bytes.length,
      };
    } finally {
      await adbRun(serial, ['shell', 'rm', '-f', remote], 3000).catch(() => {});
      await rm(dir, {recursive: true, force: true});
    }
  }

  async function act(device, input) {
    const {action, x, y, toX, toY, text, bundleId, key, direction, durationMs, latitude, longitude, url, appearance, textSize, query, limit} = input;
    if (!device.booted) throw refuse('PRECONDITION_FAILED', 'This Android device is not online.');
    const serial = androidSerialOf(device.id);

    if (action === 'getState') return getState(device);
    if (action === 'logs') return readLogs(device, {query, limit});
    if (action === 'recordStart') return recordStart(device);
    if (action === 'recordStop') return recordStop(device);
    if (action === 'observe') return captureDevice(device);

    if (action === 'home') {
      await checked(serial, ['shell', 'input', 'keyevent', String(ANDROID_KEYCODES.Home)]);
    } else if (action === 'back') {
      await checked(serial, ['shell', 'input', 'keyevent', String(ANDROID_KEYCODES.Back)]);
    } else if (action === 'key') {
      if (!key) throw refuse('BAD_REQUEST', 'Specify a key to press.');
      const keycode = ANDROID_KEYCODES[key];
      if (!keycode) throw refuse('BAD_REQUEST', `Key ${key} is not supported on Android.`);
      await checked(serial, ['shell', 'input', 'keyevent', String(keycode)]);
    } else if (action === 'type') {
      if (!text) throw refuse('BAD_REQUEST', 'Provide text to type into the focused field.');
      const lines = text.split(/\r?\n/);
      for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
        if (lineIdx > 0) await checked(serial, ['shell', 'input', 'keyevent', String(ANDROID_KEYCODES.Enter)]);
        const parts = lines[lineIdx].split('\t');
        for (let partIdx = 0; partIdx < parts.length; partIdx++) {
          if (partIdx > 0) await checked(serial, ['shell', 'input', 'keyevent', String(ANDROID_KEYCODES.Tab)]);
          const escaped = escapeAndroidText(parts[partIdx]);
          if (escaped) await checked(serial, ['shell', 'input', 'text', escaped], 15_000);
        }
      }
    } else if (action === 'tap' || action === 'swipe' || action === 'drag') {
      if (x === undefined || y === undefined || ((action === 'swipe' || action === 'drag') && (toX === undefined || toY === undefined))) {
        throw refuse('BAD_REQUEST', 'Specify screen coordinates between 0 and 1.');
      }
      const screen = await readDisplaySize(serial);
      const px = Math.round(x * (screen.width - 1));
      const py = Math.round(y * (screen.height - 1));
      if (action === 'tap' && (durationMs === undefined || durationMs < 250)) {
        await checked(serial, ['shell', 'input', 'tap', String(px), String(py)]);
      } else if (action === 'tap') {
        await checked(serial, ['shell', 'input', 'swipe', String(px), String(py), String(px), String(py), String(durationMs)]);
      } else {
        const tx = Math.round(toX * (screen.width - 1));
        const ty = Math.round(toY * (screen.height - 1));
        const ms = durationMs ?? (action === 'drag' ? 400 : 200);
        await checked(serial, ['shell', 'input', 'swipe', String(px), String(py), String(tx), String(ty), String(ms)]);
      }
    } else if (action === 'rotate') {
      if (!direction) throw refuse('BAD_REQUEST', 'Choose left or right to rotate the device.');
      const current = await readRotation(serial) ?? 0;
      const step = direction === 'right' ? 1 : 3;
      const next = ((Math.round(current / 90) + step) % 4);
      await checked(serial, ['shell', 'settings', 'put', 'system', 'accelerometer_rotation', '0']);
      await checked(serial, ['shell', 'settings', 'put', 'system', 'user_rotation', String(next)]);
      displaySizes.delete(serial);
    } else if (action === 'setAppearance') {
      if (appearance !== 'light' && appearance !== 'dark') throw refuse('BAD_REQUEST', 'Choose light or dark appearance.');
      await checked(serial, ['shell', 'cmd', 'uimode', 'night', appearance === 'dark' ? 'yes' : 'no']);
      return {applied: true, appearance};
    } else if (action === 'setTextSize') {
      if (!textSize) throw refuse('BAD_REQUEST', 'Specify a text size.');
      const scale = textSizeToScale(textSize);
      await checked(serial, ['shell', 'settings', 'put', 'system', 'font_scale', String(scale)]);
      return {applied: true, textSize};
    } else if (action === 'setLocation') {
      if (input.clear) return {applied: true};
      if (latitude === undefined || longitude === undefined) throw refuse('BAD_REQUEST', 'Provide latitude and longitude.');
      if (!serial.startsWith('emulator-')) throw refuse('PRECONDITION_FAILED', 'Mock GPS via ADB is supported on Android emulators.');
      await checked(serial, ['emu', 'geo', 'fix', String(longitude), String(latitude)]);
      return {applied: true, latitude, longitude};
    } else if (action === 'openUrl') {
      if (!url || !VALID_URL.test(url)) {
        throw refuse('BAD_REQUEST', 'Provide a valid URL or deep link (for example https://… or myapp://…).');
      }
      await checked(serial, ['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', posixShellQuote(url)]);
      return {applied: true, url};
    } else if (action === 'launch' || action === 'relaunch') {
      if (!bundleId || !VALID_PACKAGE.test(bundleId)) throw refuse('BAD_REQUEST', 'Specify a valid Android package name.');
      if (action === 'relaunch') await adbRun(serial, ['shell', 'am', 'force-stop', bundleId], 5000).catch(() => {});
      await checked(serial, ['shell', 'monkey', '-p', bundleId, '-c', 'android.intent.category.LAUNCHER', '1'], 15_000);
    } else if (action === 'reboot') {
      await checked(serial, ['reboot'], 15_000);
      deviceMeta.delete(serial);
      displaySizes.delete(serial);
      return {applied: true, rebooting: true};
    } else {
      throw refuse('BAD_REQUEST', `Action ${action} is not supported on Android.`);
    }

    if (input.capture === false && ['tap', 'swipe', 'drag', 'type', 'key', 'home', 'back'].includes(action)) {
      return {applied: true};
    }
    return captureDevice(device);
  }

  async function stop() {
    const tasks = [];
    for (const entry of activeRecordings.values()) {
      tasks.push(entry.proc.terminate(entry.child).catch(() => {}));
    }
    activeRecordings.clear();
    await Promise.allSettled(tasks);
  }

  return {list, capture: captureDevice, captureRawPng, act, getState, stop};
}
