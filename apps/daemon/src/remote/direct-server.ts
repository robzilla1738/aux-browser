import net from 'node:net';
import {createDirectPeer, MAX_DIRECT_FRAME, MAX_DIRECT_HANDSHAKE_FRAME, MAX_DIRECT_PQ_HANDSHAKE_FRAME, NOT_PAIRED, PhoneNotPaired, UPDATE_REQUIRED, type DirectPeerDeps} from './direct-peer.ts';
import {HybridRequired, SEALED_VERSION} from './sealed-session.ts';

export type {PairingWindow} from './direct-peer.ts';
export type DirectServerDeps = DirectPeerDeps & {acceptPeer?(address: string): boolean};

const MAX_OUTBOUND_QUEUE_BYTES = 16 * 1024 * 1024;
const MAX_PENDING = 64;
const MAX_PENDING_PER_ADDRESS = 4;

function writeFrame(value: Uint8Array) {
  if (!value.length || value.length > MAX_DIRECT_FRAME) throw new Error('Direct-route frame exceeds limit');
  const header = Buffer.alloc(4);
  header.writeUInt32BE(value.length);
  return Buffer.concat([header, value]);
}

/** Private-network TCP framing around the same authenticated peer used by the cloud relay. */
export async function startDirectServer(deps: DirectServerDeps, address: string, port: number) {
  const sockets = new Set<net.Socket>(), devices = new Map<net.Socket, string>(), accounts = new Map<net.Socket, number>();
  const pendingSockets = new Set<net.Socket>(), pendingByAddress = new Map<string, Set<net.Socket>>();
  const pendingRelease = new Map<net.Socket, () => void>();
  const evict = (socket: net.Socket) => { pendingRelease.get(socket)?.(); socket.destroy(); };
  const server = net.createServer(socket => {
    const remoteAddress = socket.remoteAddress ?? '';
    if (deps.acceptPeer && !deps.acceptPeer(remoteAddress)) { socket.destroy(); return; }
    const fromAddress = pendingByAddress.get(remoteAddress) ?? new Set<net.Socket>();
    if (fromAddress.size >= MAX_PENDING_PER_ADDRESS) evict(fromAddress.values().next().value!);
    if (pendingSockets.size >= MAX_PENDING) evict(pendingSockets.values().next().value!);
    fromAddress.add(socket);
    pendingByAddress.set(remoteAddress, fromAddress);
    pendingSockets.add(socket);
    let pending = true;
    const releasePending = () => {
      if (!pending) return;
      pending = false;
      pendingRelease.delete(socket);
      pendingSockets.delete(socket);
      fromAddress.delete(socket);
      if (!fromAddress.size) pendingByAddress.delete(remoteAddress);
    };
    pendingRelease.set(socket, releasePending);
    sockets.add(socket);
    socket.setNoDelay(true);
    socket.setTimeout(15_000, () => socket.destroy());
    let handshakeDeadline = setTimeout(() => socket.destroy(), 15_000);
    const header = Buffer.allocUnsafe(4);
    let headerBytes = 0, frame: Buffer | undefined, frameBytes = 0;
    let tail = Promise.resolve();
    let queuedBytes = 0;
    const unfinished = new Set<(error?: Error) => void>();
    const write = (frame: Uint8Array): Promise<void> => {
      const bytes = writeFrame(frame);
      if (socket.destroyed || socket.writableEnded) return Promise.reject(new Error('Direct-route socket is closed'));
      if (queuedBytes + bytes.length > MAX_OUTBOUND_QUEUE_BYTES) {
        socket.destroy(new Error('Direct-route outbound queue exceeded limit'));
        return Promise.reject(new Error('Direct-route outbound queue exceeded limit'));
      }
      queuedBytes += bytes.length;
      const written = tail.then(() => new Promise<void>((resolve, reject) => {
        if (socket.destroyed || socket.writableEnded) {
          queuedBytes = Math.max(0, queuedBytes - bytes.length);
          return reject(new Error('Direct-route socket is closed'));
        }
        let settled = false;
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          queuedBytes = Math.max(0, queuedBytes - bytes.length);
          unfinished.delete(finish);
          error ? reject(error) : resolve();
        };
        unfinished.add(finish);
        socket.write(bytes, error => finish(error ?? undefined));
      }));
      tail = written.catch(() => undefined);
      return written;
    };
    socket.once('close', () => {
      for (const finish of [...unfinished]) finish(new Error('Direct-route socket is closed'));
    });
    // A peer that ends (a reattach took its session to another transport) ends its socket.
    const peer = createDirectPeer(deps, {send: frame => write(frame), close: () => socket.destroy(), identified: (deviceId, accountId, mode) => {
      devices.set(socket, deviceId);
      accounts.set(socket, accountId);
      if (mode === 'pair') {
        socket.setTimeout(130_000);
        clearTimeout(handshakeDeadline);
        handshakeDeadline = setTimeout(() => socket.destroy(), 130_000);
      }
    }});
    socket.on('data', async receivedChunk => {
      // Stop receiving while the peer checks custody or awaits a pairing decision.
      socket.pause();
      const chunk = Buffer.isBuffer(receivedChunk) ? receivedChunk : Buffer.from(receivedChunk);
      try {
        for (let offset = 0; !socket.destroyed && offset < chunk.length;) {
          if (!frame) {
            const copied = chunk.copy(header, headerBytes, offset, offset + 4 - headerBytes);
            headerBytes += copied;
            offset += copied;
            if (headerBytes < 4) break;
            const length = header.readUInt32BE(0), maximum = peer.ready ? MAX_DIRECT_FRAME
              : deps.postQuantum ? MAX_DIRECT_PQ_HANDSHAKE_FRAME : MAX_DIRECT_HANDSHAKE_FRAME;
            if (!length || length > maximum) { socket.destroy(); return; }
            frame = Buffer.allocUnsafe(length);
            headerBytes = 0;
          }
          const copied = chunk.copy(frame, frameBytes, offset, offset + frame.length - frameBytes);
          frameBytes += copied;
          offset += copied;
          if (frameBytes < frame.length) break;
          const received = frame;
          frame = undefined;
          frameBytes = 0;
          const wasReady = peer.ready;
          await peer.receive(received);
          if (!wasReady && peer.ready) {
            clearTimeout(handshakeDeadline);
            releasePending();
            socket.setTimeout(30 * 60_000);
          }
        }
      } catch (error) {
        deps.log?.('[RemoteControl] direct connection refused', {error: error instanceof Error ? error.message : String(error)});
        if (error instanceof PhoneNotPaired || error instanceof HybridRequired) {
          const reason = error instanceof PhoneNotPaired ? NOT_PAIRED : UPDATE_REQUIRED;
          void write(Buffer.from(JSON.stringify({type: 'reject', v: SEALED_VERSION, reason}))).catch(() => undefined).finally(() => socket.end());
        } else socket.destroy();
      } finally {
        if (!socket.destroyed) socket.resume();
      }
    });
    socket.on('error', error => deps.log?.('[RemoteControl] direct socket error', {error: error.message}));
    socket.on('close', () => { clearTimeout(handshakeDeadline); releasePending(); sockets.delete(socket); devices.delete(socket); accounts.delete(socket); peer.close(); });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, address, resolve);
  });
  const bound = server.address();
  return {port: typeof bound === 'object' && bound ? bound.port : port,
    revoke(deviceId: string) { for (const [socket, current] of devices) if (current === deviceId) socket.destroy(); },
    revokeAccount(accountId: number) { for (const [socket, current] of accounts) if (current === accountId) socket.destroy(); },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }};
}
