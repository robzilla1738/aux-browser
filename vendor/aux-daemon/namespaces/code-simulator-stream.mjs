// Live simulator frame streaming for iOS (AXe raw JPEG) and Android (adaptive ADB screencap).
// AXe's raw stream is a four-byte big-endian length followed by one JPEG. Read
// directly into one bounded allocation even when a frame spans many pipe reads.
import {androidSerialOf, isAndroidDeviceId} from './code-simulator-android.mjs';

const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const ANDROID_ACTIVE_MS = 150;
const ANDROID_IDLE_MS = 750;

export function readSimulatorFrames(publish) {
  const header = Buffer.alloc(4);
  let frame, used = 0;
  return chunk => {
    let offset = 0;
    while (offset < chunk.length) {
      const dest = frame ?? header;
      const size = Math.min(chunk.length - offset, dest.length - used);
      chunk.copy(dest, used, offset, offset + size);
      used += size;
      offset += size;
      if (used !== dest.length) continue;
      used = 0;
      if (!frame) {
        const length = header.readUInt32BE();
        if (length < 4 || length > MAX_FRAME_BYTES) throw Error('Invalid simulator frame size.');
        frame = Buffer.allocUnsafe(length);
      } else {
        if (frame.readUInt16BE(0) !== 0xffd8 || frame.readUInt16BE(frame.length - 2) !== 0xffd9) {
          throw Error('Invalid simulator JPEG.');
        }
        publish(frame);
        frame = undefined;
      }
    }
  };
}

// One encoder per booted simulator. Each visible pane has a lease scoped to its
// account and chat. Identical consecutive frames are deduplicated so idle screens
// consume zero IPC/base64 work, while active screens stream with Retina sharpness.
export function createSimulatorStreams({
  list,
  findInput,
  captureAndroidPng,
  processes,
  toolEnv,
  refuse,
  idleMs = 8000,
  pollMs = 1500,
}) {
  const streams = new Map();
  const stopping = new Set();
  const starting = new Set();
  let closed = false;

  function finish(stream, error) {
    if (streams.get(stream.id) !== stream) return;
    streams.delete(stream.id);
    stream.stopped = true;
    clearTimeout(stream.firstFrameTimer);
    clearTimeout(stream.androidTimer);
    for (const viewer of stream.viewers.values()) {
      clearTimeout(viewer.expiry);
      viewer.reply?.(null, error);
    }
    stream.viewers.clear();
    if (stream.child) {
      const ended = stream.processes.terminate(stream.child);
      stopping.add(ended);
      void ended.finally(() => stopping.delete(ended)).catch(() => {});
    }
  }

  function publishFrame(stream, bytes, mimeType) {
    if (streams.get(stream.id) !== stream || stream.stopped) return false;
    clearTimeout(stream.firstFrameTimer);
    if (stream.lastBytes && stream.lastBytes.length === bytes.length && stream.lastBytes.equals(bytes)) {
      return false;
    }
    stream.lastBytes = Buffer.from(bytes);
    stream.latest = {sequence: ++stream.sequence, image: bytes.toString('base64'), mimeType};
    for (const viewer of stream.viewers.values()) viewer.reply?.(stream.latest);
    return true;
  }

  async function runAndroidLoop(stream, serial) {
    let unchanged = 0;
    while (streams.get(stream.id) === stream && !stream.stopped) {
      try {
        const png = await captureAndroidPng(serial);
        if (streams.get(stream.id) !== stream || stream.stopped) return;
        const changed = publishFrame(stream, png, 'image/png');
        unchanged = changed ? 0 : Math.min(unchanged + 1, 8);
      } catch (error) {
        finish(stream, error);
        return;
      }
      const waitMs = unchanged >= 3 ? ANDROID_IDLE_MS : unchanged >= 1 ? 350 : ANDROID_ACTIVE_MS;
      await new Promise(resolve => {
        stream.wakeAndroid = () => {
          clearTimeout(stream.androidTimer);
          stream.wakeAndroid = undefined;
          unchanged = 0;
          resolve();
        };
        stream.androidTimer = setTimeout(() => {
          stream.wakeAndroid = undefined;
          resolve();
        }, waitMs);
        stream.androidTimer.unref?.();
      });
    }
  }

  async function start(stream) {
    try {
      const [{devices}, env] = await Promise.all([list(), toolEnv()]);
      if (streams.get(stream.id) !== stream) return;
      const device = devices.find(candidate => candidate.id === stream.id);
      if (!device?.booted) throw refuse('PRECONDITION_FAILED', 'Start an available simulator to view its screen.');

      if (device.platform === 'android') {
        if (!captureAndroidPng) throw refuse('PRECONDITION_FAILED', 'Android live screen capture is unavailable.');
        const serial = androidSerialOf(device.id);
        void runAndroidLoop(stream, serial);
        return;
      }

      const axe = await findInput();
      if (streams.get(stream.id) !== stream) return;
      if (!axe) throw refuse('PRECONDITION_FAILED', 'Install AXe to view the live simulator screen.');
      stream.processes = processes();
      const fps = String(stream.highRes ? 24 : 20);
      const scale = String(stream.highRes ? 1 : 0.75);
      const quality = String(stream.highRes ? 85 : 80);
      const child = stream.processes.launch(
        axe,
        ['stream-video', '--format', 'raw', '--fps', fps, '--scale', scale, '--quality', quality, '--udid', device.id],
        {cwd: '/', env},
      );
      stream.child = child;
      const read = readSimulatorFrames(jpeg => {
        publishFrame(stream, jpeg, 'image/jpeg');
      });
      child.stderr.resume();
      child.stdout.on('data', chunk => {
        if (streams.get(stream.id) !== stream) return;
        try { read(chunk); } catch { finish(stream, refuse('INTERNAL_SERVER_ERROR', 'The simulator returned an unreadable live frame.')); }
      });
      const ended = () => {
        // A failed spawn has no live process to terminate.
        if (!child.pid) stream.child = undefined;
        finish(stream, refuse('PRECONDITION_FAILED', 'The simulator screen stream ended.'));
      };
      child.once('exit', ended);
      child.once('error', ended);
    } catch (error) { finish(stream, error); }
    finally { starting.delete(stream); }
  }

  function release(stream, key) {
    const viewer = stream.viewers.get(key);
    if (!viewer) return;
    clearTimeout(viewer.expiry);
    viewer.reply?.(null);
    stream.viewers.delete(key);
    if (!stream.viewers.size) finish(stream);
  }

  function read(owner, {deviceId, viewerId, after = 0, close = false, highRes = false}) {
    const id = isAndroidDeviceId(deviceId) ? deviceId : deviceId.toUpperCase();
    const key = owner + '\0' + viewerId;
    let stream = streams.get(id);
    if (close) {
      if (stream) release(stream, key);
      return null;
    }
    if (closed) throw refuse('PRECONDITION_FAILED', 'The simulator screen service is stopping.');
    // If a viewer switches Retina high-res on/off and it is the sole viewer, cleanly restart encoder at the target scale.
    if (stream && !isAndroidDeviceId(id) && Boolean(highRes) !== stream.highRes && stream.viewers.size <= 1 && stream.viewers.has(key)) {
      finish(stream);
      stream = undefined;
    }
    if (!stream) {
      if (streams.size >= 8 || starting.size + stopping.size >= 8) throw refuse('TOO_MANY_REQUESTS', 'Too many simulator screens are open.');
      stream = {id, sequence: 0, highRes: Boolean(highRes), viewers: new Map(), stopped: false};
      streams.set(id, stream);
      starting.add(stream);
      stream.firstFrameTimer = setTimeout(() => finish(stream, refuse('PRECONDITION_FAILED', 'The simulator did not send a live frame.')), 25_000);
      stream.firstFrameTimer.unref?.();
      void start(stream);
    }
    let viewer = stream.viewers.get(key);
    if (!viewer) {
      if (stream.viewers.size >= 32) throw refuse('TOO_MANY_REQUESTS', 'Too many simulator views are open.');
      viewer = {};
      stream.viewers.set(key, viewer);
    }
    clearTimeout(viewer.expiry);
    viewer.expiry = setTimeout(() => release(stream, key), idleMs);
    viewer.expiry.unref?.();
    if (stream.latest && stream.latest.sequence !== after) return stream.latest;
    if (viewer.waiting) return viewer.waiting;
    viewer.waiting = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => viewer.reply(null), pollMs);
      viewer.reply = (frame, error) => {
        clearTimeout(timeout);
        viewer.reply = viewer.waiting = undefined;
        if (error) reject(error);
        else resolve(frame);
      };
    });
    return viewer.waiting;
  }

  /** Wake an Android idle capture loop immediately after user input. */
  function poke(deviceId) {
    const id = isAndroidDeviceId(deviceId) ? deviceId : deviceId.toUpperCase();
    streams.get(id)?.wakeAndroid?.();
  }

  return {
    read,
    poke,
    async stop() {
      closed = true;
      for (const stream of streams.values()) finish(stream);
      await Promise.allSettled(stopping);
    },
  };
}
