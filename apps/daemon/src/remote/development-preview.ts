import {createConnection, type Socket} from 'node:net';
import type {LocalSocket} from './handler.ts';

export const PREVIEW_CHUNK = 48 * 1024, PREVIEW_WINDOW = 8;
const BASE64_CHUNK = 4 * Math.ceil(PREVIEW_CHUNK / 3);
export const PREVIEW_STREAM_PATH = /^\/sessions\/([^/?#]{1,256})\/previews\/([a-f0-9]{32})$/;

/** A byte stream to one previously discovered chat server. A peer starts with one outstanding chunk until it accepts the advertised credit. */
export function createDevelopmentPreviewChannel(resolvePort: () => Promise<number | undefined>): LocalSocket {
  let socket: Socket | undefined;
  let connected = false, closed = false, localEnded = false, remoteEnded = false, tcpClosed = false;
  let window = 1, awaitingReadAck = 0, pendingWrites = 0, sentEnd = false;
  let onFrame: ((text: string) => void) | undefined, onClose: ((code: number, reason: string) => void) | undefined;
  const notify = (frame: object) => onFrame?.(JSON.stringify(frame));
  const close = (code = 1000, reason = '') => {
    if (closed) return;
    closed = true;
    socket?.destroy();
    onClose?.(code, reason);
  };
  const fail = (message: string, code = 1011) => {
    if (closed) return;
    notify({op: 'error', message});
    close(code, message);
  };
  const read = () => {
    if (closed || !socket || !connected) return;
    while (awaitingReadAck < window) {
      const bytes = socket.read(Math.min(PREVIEW_CHUNK, socket.readableLength)) as Buffer | null;
      if (!bytes?.length) break;
      awaitingReadAck++;
      notify({op: 'data', data: bytes.toString('base64')});
    }
    if (awaitingReadAck) return;
    if (localEnded && !sentEnd) {
      sentEnd = true;
      notify({op: 'end'});
    }
    if (tcpClosed) {
      if (localEnded) close();
      else fail('The development server disconnected.');
    }
  };
  void Promise.resolve().then(resolvePort).then(port => {
    if (closed) return;
    if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65535) return fail('This chat’s development server is unavailable.', 1008);
    const upstream = socket = createConnection({host: '127.0.0.1', port, allowHalfOpen: true});
    upstream.setTimeout(180_000);
    upstream.on('timeout', () => fail('The development server stopped responding.'));
    upstream.on('connect', () => {
      connected = true;
      notify({op: 'ready', window: PREVIEW_WINDOW});
      read();
    });
    upstream.on('readable', read);
    upstream.on('end', () => {
      localEnded = true;
      read();
    });
    upstream.on('error', () => fail('The development server could not be reached.'));
    upstream.on('close', () => {
      tcpClosed = true;
      read();
    });
  }, () => fail('This chat’s development server is unavailable.', 1008));

  return {
    send(text) {
      if (closed) return;
      if (!connected || !socket || text.length > BASE64_CHUNK + 100) return fail('Invalid development preview frame.', 1008);
      let frame: {op?: unknown; data?: unknown; chunks?: unknown};
      try { frame = JSON.parse(text); } catch { return fail('Invalid development preview frame.', 1008); }
      if (frame?.op === 'window' && window === 1 && typeof frame.chunks === 'number' && Number.isInteger(frame.chunks) && frame.chunks >= 2 && frame.chunks <= PREVIEW_WINDOW) {
        window = frame.chunks;
        return read();
      }
      if (frame?.op === 'ack' && awaitingReadAck) {
        awaitingReadAck--;
        return read();
      }
      if (frame?.op === 'end' && !pendingWrites && !remoteEnded) {
        remoteEnded = true;
        socket.end();
        return;
      }
      if (frame?.op !== 'data' || pendingWrites === window || remoteEnded || typeof frame.data !== 'string' || frame.data.length > BASE64_CHUNK)
        return fail('Invalid development preview frame.', 1008);
      const bytes = Buffer.from(frame.data, 'base64');
      if (!bytes.length || bytes.length > PREVIEW_CHUNK || bytes.toString('base64') !== frame.data)
        return fail('Invalid development preview data.', 1008);
      pendingWrites++;
      socket.write(bytes, error => {
        if (closed) return;
        if (error) return fail('The development server disconnected.');
        pendingWrites--;
        notify({op: 'ack'});
      });
    },
    close,
    onMessage(listener) { onFrame = listener; },
    onClose(listener) { onClose = listener; },
  };
}
