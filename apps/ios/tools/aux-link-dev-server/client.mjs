// A Node implementation of the phone's side of Aux Link v1, used by the tests.
import crypto from 'node:crypto';
import net from 'node:net';
import {
  FrameDecoder, SecureChannel, VERSION, b64u, deriveKeys, encodeFrame, keyPair, proof,
} from './protocol.mjs';

export class LinkRejected extends Error {}

export class RemoteError extends Error {
  constructor({ code, message }) {
    super(message);
    this.code = code;
  }
}

class FrameReader {
  #frames = [];
  #waiters = [];
  #closed = null;

  constructor(socket) {
    const decoder = new FrameDecoder();
    socket.on('data', (chunk) => {
      try {
        for (const frame of decoder.push(chunk)) this.#deliver(frame);
      } catch (error) {
        socket.destroy(error);
      }
    });
    socket.on('close', () => this.#fail(new Error('connection closed')));
    socket.on('error', (error) => this.#fail(error));
  }

  #deliver(frame) {
    const waiter = this.#waiters.shift();
    if (waiter) waiter.resolve(frame);
    else this.#frames.push(frame);
  }

  #fail(error) {
    this.#closed ??= error;
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
  }

  next(timeoutMs = 5000) {
    if (this.#frames.length) return Promise.resolve(this.#frames.shift());
    if (this.#closed) return Promise.reject(this.#closed);
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: (frame) => { clearTimeout(timer); resolve(frame); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      };
      const timer = setTimeout(() => {
        this.#waiters.splice(this.#waiters.indexOf(waiter), 1);
        reject(new Error('timed out waiting for a frame'));
      }, timeoutMs);
      this.#waiters.push(waiter);
    });
  }
}

export function newIdentity(phoneName = 'Node Phone') {
  return { phoneID: crypto.randomUUID(), phoneName, privateKey: keyPair().privateKey };
}

/**
 * Opens a session as the phone. `mode` is 'pair' (needs `secret`) or 'resume'.
 * Returns { welcome, request(method, params), nextEvent(filter), close() }.
 */
export async function connectLink({ host = '127.0.0.1', port, mode, identity, macPublicKey, secret, expectedMacID }) {
  const socket = net.connect({ host, port });
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  const reader = new FrameReader(socket);
  try {
    const me = keyPair(identity.privateKey);
    const ephemeral = keyPair();
    const clientHello = Buffer.from(JSON.stringify({
      type: 'hello', v: VERSION, mode, phoneID: identity.phoneID, phoneName: identity.phoneName,
      phonePub: b64u.encode(me.publicKey), ephPub: b64u.encode(ephemeral.publicKey), nonce: b64u.encode(crypto.randomBytes(16)),
    }));
    socket.write(encodeFrame(clientHello));

    const serverHello = await reader.next();
    const hello = JSON.parse(serverHello.toString('utf8'));
    if (hello.type === 'reject') throw new LinkRejected(hello.reason);
    if (expectedMacID && hello.macID !== expectedMacID) throw new Error('reached a different Mac');

    const keys = deriveKeys({
      ephemeralShared: ephemeral.agree(b64u.decode(hello.ephPub, 65)),
      staticShared: me.agree(macPublicKey),
      secret: mode === 'pair' ? secret : null,
      clientHello,
      serverHello,
    });
    const channel = new SecureChannel(keys.c2s, keys.s2c);
    socket.write(encodeFrame(channel.sealJSON({ type: 'auth', mac: b64u.encode(proof(keys.confirm, 'phone', keys.salt)) })));

    const frame = await reader.next();
    let welcome;
    try {
      welcome = channel.openJSON(frame);
    } catch {
      const plain = safeJSON(frame);
      if (plain?.type === 'reject') throw new LinkRejected(plain.reason);
      throw new Error('could not open the welcome');
    }
    if (welcome.type === 'reject') throw new LinkRejected(welcome.reason);
    if (!crypto.timingSafeEqual(b64u.decode(welcome.mac, 32), proof(keys.confirm, 'mac', keys.salt))) {
      throw new Error("the Mac's proof didn't match");
    }
    return session(socket, reader, channel, welcome);
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

function session(socket, reader, channel, welcome) {
  let nextID = 1;
  const pending = new Map();
  const events = [];
  const eventWaiters = [];

  (async () => {
    try {
      for (;;) {
        const message = channel.openJSON(await reader.next(24 * 3600_000));
        if (typeof message.id === 'number') {
          const request = pending.get(message.id);
          pending.delete(message.id);
          if (message.error) request?.reject(new RemoteError(message.error));
          else request?.resolve(message.result);
        } else if (typeof message.event === 'string') {
          events.push(message);
          for (const waiter of eventWaiters.splice(0)) waiter();
        }
      }
    } catch (error) {
      for (const request of pending.values()) request.reject(error);
      pending.clear();
      for (const waiter of eventWaiters.splice(0)) waiter();
    }
  })();

  return {
    welcome,
    request(method, params) {
      const id = nextID++;
      socket.write(encodeFrame(channel.sealJSON(params === undefined ? { id, method } : { id, method, params })));
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    },
    /** Resolves with the first event (already received or future) matching `filter`, consuming it. */
    async nextEvent(filter = () => true, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const index = events.findIndex(filter);
        if (index >= 0) return events.splice(index, 1)[0];
        if (socket.destroyed) throw new Error('connection closed');
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('timed out waiting for an event');
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, remaining);
          eventWaiters.push(() => { clearTimeout(timer); resolve(); });
        });
      }
    },
    sendRaw(bytes) {
      socket.write(encodeFrame(bytes));
    },
    closed: new Promise((resolve) => socket.once('close', resolve)),
    close() {
      socket.destroy();
    },
  };
}

function safeJSON(bytes) {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
}
