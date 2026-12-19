import assert from 'node:assert/strict';
import {test} from 'node:test';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import {eventBus} from '../../agent-extension/src/platform/event-bus.ts';
import {EXTENSION_ORIGIN} from '../src/config.ts';
import {eventSocket} from '../src/server/event-socket.ts';
import {startTestDaemon} from './helpers.mjs';

function subscriber(search) {
  const listeners = [], got = [], closing = [];
  const socket = {readyState: 1, bufferedAmount: 0, send: text => {
    const frame = JSON.parse(text);
    assert.equal(listeners.length, 1, 'the subscription is installed before the first frame');
    got.push(frame.name ?? frame.op);
  }, on: (_event, listener) => closing.push(listener)};
  eventSocket({bus: {onAny: listener => (listeners.push(listener), () => {})}})(socket, {url: new URL(`ws://daemon/ws/event-bus${search}`), accountId: 0});
  return {got, emit: (name, data = {}) => listeners.forEach(listener => listener({name, data: {accountId: 0, ...data}})), close: () => closing.forEach(listener => listener())};
}

test('a socket hears the events its patterns name, each pattern counted, and nothing without one', () => {
  const names = ['session:created', 'browser:navigation', 'routine:changed'];
  const heard = search => {
    const socket = subscriber(search);
    for (const name of names) socket.emit(name);
    socket.close();
    return socket.got;
  };
  assert.deepEqual(heard('?pattern=session:*'), ['session:created']);
  assert.deepEqual(heard('?pattern=session:*&pattern=browser:*'), ['session:created', 'browser:navigation']);
  assert.deepEqual(heard(''), [], 'no pattern is no subscription');
});

test('the engine\'s per-event feed reaches only a socket that names it, never a wildcard', () => {
  const heard = search => {
    const socket = subscriber(search);
    for (const name of ['session:event', 'session:created', 'session:event']) socket.emit(name, {sessionId: 's'});
    socket.close();
    return socket.got;
  };
  assert.deepEqual(heard('?pattern=session:*'), ['session:created'], 'an older phone\'s session:* stops refetching its list on every token');
  assert.deepEqual(heard('?pattern=*'), ['session:created']);
  assert.deepEqual(heard('?pattern=session:event'), ['session:event', 'session:event']);
});

test('a paired feed can request a ready frame after it attaches its receiver', async () => {
  const socket = subscriber('?pattern=session:*&ready=1');
  try {
    assert.deepEqual(socket.got, []);
    await Promise.resolve();
    socket.emit('session:created');
    assert.deepEqual(socket.got, ['ready', 'session:created']);
  } finally { socket.close(); }
});

test('extension subscribers change their scopes on one authenticated socket and resume on reconnect', async () => {
  const server = await startTestDaemon(), old = globalThis.WebSocket, sockets = [];
  const changes = {opened: 0, connected: 0};
  const rejoined = Promise.withResolvers(), rebound = Promise.withResolvers(), socketMade = Promise.withResolvers(), subscriptionMade = Promise.withResolvers();
  const first = [], second = [], gotFirst = new Map(), gotSecond = new Map(), socketOpen = [];
  const follow = (events, pending) => event => {
    events.push(event.data.sequence);
    pending.get(event.data.sequence)?.resolve();
  };
  async function receive(pending, sequence, send) {
    const done = Promise.withResolvers();
    pending.set(sequence, done);
    await send();
    await done.promise;
  }
  const token = await server.token(), address = `ws://127.0.0.1:${server.port}/ws/event-bus?accountId=0`;
  const broadcast = (name, sequence, accountId = 0) => server.running.daemon.bus.emit(name, {accountId, sequence});
  globalThis.WebSocket = class extends WebSocket {
    constructor(url, protocol) {
      super(url, protocol, {origin: EXTENSION_ORIGIN});
      const opened = Promise.withResolvers();
      this.once('open', opened.resolve);
      this.on('message', message => {
        const frame = JSON.parse(String(message));
        if (frame.op === 'subscribed') subscriptionMade.resolve(frame.revision);
      });
      socketOpen.push(opened);
      socketMade.resolve();
      sockets.push(this);
    }
  };
  let bindingChanged;
  const client = {
    socketAddress: async () => {
      changes.opened += 1;
      return {url: address, protocol: `aux.daemon.auth.${token}`};
    },
    onBindingChanged: listener => {
      bindingChanged = listener;
      return () => { bindingChanged = undefined; };
    },
  };
  const leaveFirst = eventBus(client)(['session:*'], follow(first, gotFirst), () => {
    changes.connected += 1;
    [rejoined, rebound][changes.connected - 1]?.resolve();
  });
  let leaveSecond;
  try {
    // The first attachment is the caller's initial load, so it has no reconnect callback. The socket's
    // own open and the daemon's subscription acknowledgement are the synchronization points here.
    await socketMade.promise;
    await socketOpen[0].promise;
    await receive(gotFirst, 1, () => broadcast('session:created', 1));
    leaveSecond = eventBus(client)(['project:updated', 'session:created'], follow(second, gotSecond));
    await receive(gotFirst, 2, () => broadcast('session:created', 2));
    assert.equal(await subscriptionMade.promise, 1, 'the widened subscription is acknowledged');
    await receive(gotSecond, 3, () => broadcast('project:updated', 3));
    await broadcast('project:updated', 4, 9);
    await receive(gotFirst, 5, () => broadcast('session:created', 5));
    assert.deepEqual([changes.opened, sockets.length, first, second.at(-1), second.includes(4)], [1, 1, [1, 2, 5], 5, false]);
    leaveSecond();
    const closed = once(sockets[0], 'close');
    sockets[0].close();
    await closed;
    await rejoined.promise;
    await broadcast('project:updated', 6);
    await receive(gotFirst, 7, () => broadcast('session:created', 7));
    assert.deepEqual([changes.opened, sockets.length, first, second.includes(6)], [2, 2, [1, 2, 5, 7], false]);
    const previousBindingClosed = once(sockets[1], 'close');
    bindingChanged();
    await previousBindingClosed;
    await rebound.promise;
    assert.deepEqual([changes.opened, sockets.length], [3, 3]);
    const legacy = new WebSocket(address + '&pattern=session:*', `aux.daemon.auth.${token}`);
    try {
      await once(legacy, 'open');
      const frames = [];
      const delivered = Promise.withResolvers();
      legacy.on('message', message => {
        const frame = JSON.parse(String(message));
        frames.push(frame);
        if (frame.data?.sequence === 9) delivered.resolve();
      });
      legacy.send(JSON.stringify({op: 'subscribe', revision: 1, patterns: ['*']}));
      const pong = once(legacy, 'pong');
      legacy.ping();
      await pong;
      await broadcast('project:updated', 8);
      await broadcast('session:created', 9);
      await delivered.promise;
      assert.deepEqual(frames.map(frame => [frame.op, frame.data?.sequence]), [['event', 9]]);
    } finally {
      const legacyClosed = once(legacy, 'close');
      legacy.close();
      await legacyClosed;
    }
  } finally {
    leaveSecond?.();
    leaveFirst();
    globalThis.WebSocket = old;
    await server.close();
  }
});

test('an upgrade in flight when sockets.close() begins is refused rather than left open', async () => {
  const {PassThrough} = await import('node:stream');
  const {createSockets} = await import('../src/server/sockets.ts');
  let releaseCheck;
  const checkStarted = new Promise(resolve => {
    releaseCheck = resolve;
  });
  const daemon = {
    port: 21520,
    ready: true,
    shuttingDown: false,
    authority: {check: async () => (await checkStarted, {ok: true, clientKind: 'browser'})},
    boundary: {assertOwner() {}},
    data: {accounts: {getCurrentAccountId: () => 0, getAccount: () => ({id: 0})}},
    logger: {debug() {}, error() {}},
  };
  const sockets = createSockets(daemon);
  let handled = 0;
  sockets.route('/ws/event-bus', () => { handled++; });
  const raw = new PassThrough();
  let written = '';
  raw.on('data', chunk => { written += chunk.toString('utf8'); });
  sockets.upgrade({
    url: '/ws/event-bus?accountId=0',
    headers: {host: '127.0.0.1:21520', authorization: 'AuxDaemonSessionToken test'},
    socket: {remoteAddress: '127.0.0.1'},
  }, raw, Buffer.alloc(0));
  await sockets.close();
  releaseCheck();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(handled, 0);
  assert.match(written, /^HTTP\/1\.1 503 Service Unavailable/);
});

test('a deletion cancels only that chat’s queued update before it can reappear on the phone', async () => {
  const socket = subscriber('?pattern=session:*');
  try {
    socket.emit('session:updated', {sessionId: 'gone'});
    socket.emit('session:updated', {sessionId: 'kept'});
    socket.emit('session:deleted', {sessionId: 'kept', accountId: 1});
    socket.emit('session:deleted', {sessionId: 'gone'});
    await new Promise(resolve => setTimeout(resolve, 32));
    assert.deepEqual(socket.got, ['session:deleted', 'session:updated']);
  } finally { socket.close(); }
});
