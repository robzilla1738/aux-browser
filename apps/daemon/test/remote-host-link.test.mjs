// Remote Control's host link against a stub relay on a real WebSocket server: the bearer token, pongs, the refusal of every
// unsealed call and stream, an admitted phone's sealed session and what a relay cannot do to it, the in-band renewal,
// reconnecting with the token in hand, and a revocation that stops it. On a mock clock: the heartbeat, a sleep, and an
// hour of flapping against the relay's refresh limit.
import assert from 'node:assert/strict';
import {createECDH, decapsulate, generateKeyPairSync, randomBytes, randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import {WebSocket, WebSocketServer} from 'ws';

const {createHostLink, REVOKED, RENEW_SKEW_MS, REFUSED_MS, UNSEALED, CONNECT_MS, PING_MS, SILENT_MS, TICK_MS} = await import(new URL('../src/remote/host-link.ts', import.meta.url).href);
const {encodeEnvelope, Reassembler} = await import(new URL('../src/remote/protocol.ts', import.meta.url).href);
const {remoteCustody} = await import(new URL('../src/remote/custody.ts', import.meta.url).href);
const {createDirectRuntime} = await import(new URL('../src/remote/direct-runtime.ts', import.meta.url).href);
const {confirmation, deriveHandshakeKeys, newIdentity, SealedSession, verifyConfirmation} = await import(new URL('../src/remote/sealed-session.ts', import.meta.url).href);

/** A relay that keeps each host socket and what it was sent. When the test ends, passed or failed, it stops the links made
 * on it, drops whatever is still connected and closes, and waits for the links' sockets to close too. A server left
 * listening, with a link connected to it, would hold the test process open forever after a failed wait; a socket still
 * closing would finish on the next test's mock clock, which never runs ws's own timers. */
async function relay(t, {refuse = () => false, features} = {}) {
  const server = new WebSocketServer({port: 0, verifyClient: ({req}, done) => refuse(req.headers.authorization) ? done(false, 401) : done(true)});
  if (features) server.on('headers', headers => headers.push(`aux-relay-features: ${features}`));
  const hosts = [], links = [], sockets = [];
  server.on('connection', (socket, request) => {
    const host = {socket, url: request.url, authorization: request.headers.authorization, got: [], raw: [], reassembler: new Reassembler()};
    socket.on('message', data => {
      host.raw.push(String(data));
      const envelope = host.reassembler.push(String(data));
      if (envelope) host.got.push(envelope);
    });
    hosts.push(host);
  });
  await new Promise(resolve => server.on('listening', resolve));
  t.after(async () => {
    for (const made of links) made.stop();
    for (const client of server.clients) client.terminate();
    const closed = socket => socket.readyState === WebSocket.CLOSED || new Promise(resolve => socket.once('close', resolve));
    await Promise.all([new Promise(resolve => server.close(resolve)), ...sockets.map(closed)]);
  });
  const send = (host, envelope) => encodeEnvelope(envelope).forEach(frame => host.socket.send(frame));
  return {origin: `ws://127.0.0.1:${server.address().port}`, hosts, links, sockets, send};
}
/** Polls `check` until it holds, for at most WAIT_MS of wall-clock time, a generous bound for a loaded Mac: a wait that
 * never holds fails, naming what it waited for. */
const WAIT_MS = 10_000;
const until = async (check, what) => {
  const deadline = Date.now() + WAIT_MS;
  let found;
  while (!(found = check())) {
    if (Date.now() > deadline) throw Error(`timed out after ${WAIT_MS / 1000} s waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return found;
};

/** A link to the stub relay, stopped with it. It reconnects at once (no jitter), so a wait covers the relay's I/O alone,
 * never a random backoff of up to seconds. */
function link(stub, {expiresAt = Date.now() + 3_600_000, openSealedPeer, renew} = {}) {
  const seen = {tokens: 0, refreshes: 0, connects: 0, revoked: 0};
  const made = createHostLink({
    relayOrigin: stub.origin,
    token: async () => (seen.tokens++, {hostId: 'host-1', hostToken: `token-${seen.tokens}`, expiresAt}),
    refresh: async () => (seen.refreshes++, {hostId: 'host-1', hostToken: 'renewed', expiresAt: Date.now() + 3_600_000}),
    connect: (url, token) => {
      seen.connects++;
      const socket = new WebSocket(url, {headers: {authorization: `Bearer ${token}`}});
      stub.sockets.push(socket);
      // A socket sealed in the post-quantum channel renews over HTTP (relay-socket.ts).
      if (renew) socket.renew = renew;
      return socket;
    },
    ...(openSealedPeer ? {openSealedPeer} : {}),
    revoked: () => seen.revoked++,
    random: () => 0,
  });
  stub.links.push(made);
  return {made, seen};
}

/** A Mac's own custody (in memory) and the runtime that opens sealed peers from it, for account 3. */
function macWithCustody() {
  const items = new Map(), calls = [];
  const custody = remoteCustody({read: key => items.get(key), save: (key, value) => items.set(key, value), clear: key => items.delete(key)});
  const runtime = createDirectRuntime({custody, name: 'Mac', pairingScope: () => 'scope', allowedAccount: () => true,
    call: async (accountId, path, input) => (calls.push([accountId, path, input]), {ok: true}), openLocal: () => { throw new Error('not used'); }, log: () => {}});
  return {custody, runtime, calls, identity: custody.identity()};
}

const ecdh = scalar => {
  const pair = createECDH('prime256v1');
  if (scalar) pair.setPrivateKey(scalar);
  else pair.generateKeys();
  return pair;
};

/** A phone's side of one sealed session, as the relay carries it: `{ch: 'v2'}` frames around the phone's own bytes. */
async function phoneSession(host, mac, phone, accountId = 3) {
  const id = randomUUID(), ephemeral = ecdh(), kem = generateKeyPairSync('ml-kem-768');
  const frames = () => host.raw.map(raw => JSON.parse(raw)).filter(frame => frame.ch === 'v2' && frame.id === id);
  const next = index => until(() => frames()[index], `sealed frame ${index}`);
  const toMac = (payload, refused) => host.socket.send(JSON.stringify({ch: 'v2', id, dir: 'frame', payload, ...refused ? {refused} : {}}));
  host.socket.send(JSON.stringify({ch: 'v2', id, dir: 'open'}));
  const hello = JSON.stringify({type: 'hello', v: 2, mode: 'resume', accountId, deviceId: phone.id, phoneName: 'Phone', phonePub: phone.publicKey.toString('base64url'),
    ephPub: ephemeral.getPublicKey().toString('base64url'), nonce: randomBytes(16).toString('base64url'),
    kemPub: kem.publicKey.export({format: 'raw-public'}).toString('base64url')});
  toMac(hello);
  const answer = await next(0);
  if (answer.dir === 'close') return {refused: true};
  const keys = deriveHandshakeKeys(ephemeral.computeSecret(Buffer.from(JSON.parse(answer.payload).ephPub, 'base64url')),
    ecdh(phone.privateKey).computeSecret(mac.publicKey), Buffer.from(hello), Buffer.from(answer.payload), undefined,
    decapsulate(kem.privateKey, Buffer.from(JSON.parse(answer.payload).kemCt, 'base64url')));
  toMac(JSON.stringify({type: 'auth', proof: confirmation(keys, 'client').toString('base64url')}));
  assert.equal(verifyConfirmation(keys, 'host', Buffer.from(JSON.parse((await next(1)).payload).proof, 'base64url')), true);
  const sealed = new SealedSession({hostId: mac.id, deviceId: phone.id, accountId}, keys.clientToHost, keys.hostToClient, 'client');
  const send = (header, envelope, refused) => toMac(JSON.stringify({...header, frame: sealed.seal(header, envelope)}), refused);
  let read = 2;
  const receive = async () => {
    const wire = JSON.parse((await next(read++)).payload);
    return sealed.open(wire, wire.frame);
  };
  return {sealed, frames, toMac, send, receive,
    async call(callId, path, payload) {
      const header = {ch: 'rpc', id: callId, dir: 'req', path};
      send(header, {...header, payload});
      return receive();
    }};
}

test('sealed relay frames reach a paired peer verbatim and are closed with the link', async t => {
  const stub = await relay(t), received = [], closed = [];
  const {made} = link(stub, {openSealedPeer: (send, close) => {
    send('{"type":"hello","v":2}');
    return {receive: text => received.push(text), close: () => { closed.push(true); close(); }};
  }});
  made.start();
  const host = await until(() => stub.hosts[0], 'the host');
  await until(() => made.status().status === 'connected', 'connected');
  assert.ok(host.url.includes('feature=sealed-v2') && host.url.includes('feature=sealed-refuse-v1'));
  const id = '7d7c4e3a-1b2c-4d5e-8f90-123456789abc';
  host.socket.send(JSON.stringify({ch: 'v2', id, dir: 'open'}));
  const answer = await until(() => host.raw.map(raw => JSON.parse(raw)).find(frame => frame.ch === 'v2' && frame.dir === 'frame'), 'the peer hello');
  assert.equal(answer.payload, '{"type":"hello","v":2}');
  host.socket.send(JSON.stringify({ch: 'v2', id, dir: 'frame', payload: '{"type":"auth","proof":"raw"}'}));
  await until(() => received.length, 'the peer frame');
  assert.deepEqual(received, ['{"type":"auth","proof":"raw"}']);
  made.stop();
  assert.equal(closed.length, 1);
});

test('connects with its token and answers pings; with no phone admitted, an account session runs nothing', async t => {
  const stub = await relay(t), mac = macWithCustody(), {made} = link(stub, {openSealedPeer: (send, close) => mac.runtime.openRelayPeer(3, send, close)});
  made.start();
  const host = await until(() => stub.hosts[0], 'the host');
  await until(() => made.status().status === 'connected', 'connected');
  assert.deepEqual([host.url, host.authorization], ['/remote/hosts/host-1/connect?feature=sealed-v2&feature=sealed-refuse-v1', 'Bearer token-1']);

  stub.send(host, {ch: 'ping'});
  const refused = [['sessions.update', {sessionId: 's', permissionMode: 'auto'}], ['sessions.resolveSuspension', {sessionId: 's', suspensionId: 'x'}],
    ['cli.replRun', {code: '1'}], ['sessions.createAndPrompt', {prompt: 'hi'}], ['remoteControl.status', {}]];
  refused.forEach(([path, payload], index) => stub.send(host, {ch: 'rpc', id: `r${index}`, dir: 'req', path, payload}));
  stub.send(host, {ch: 'ws', id: 'c1', dir: 'open', path: '/agents/chat/chat-1'});
  await until(() => host.got.length >= refused.length + 2, 'every answer');
  assert.deepEqual(host.got.find(envelope => envelope.ch === 'pong'), {ch: 'pong'});
  for (const index of refused.keys()) assert.deepEqual(host.got.find(envelope => envelope.id === `r${index}`), {ch: 'rpc', id: `r${index}`, dir: 'res', error: {code: 'FORBIDDEN', message: UNSEALED}});
  assert.deepEqual(host.got.find(envelope => envelope.id === 'c1'), {ch: 'ws', id: 'c1', dir: 'close', code: 1008, reason: 'pairing required'});

  // A key this Mac never approved cannot open a sealed session either, whatever account session carried it here.
  const stranger = await phoneSession(host, mac.identity, newIdentity(randomUUID()));
  assert.equal(stranger.refused, true);
  assert.deepEqual(mac.calls, []);
});

test('an admitted phone\'s sealed calls run on the link\'s account; a plain frame beside them is still refused', async t => {
  const stub = await relay(t), mac = macWithCustody(), phone = newIdentity(randomUUID());
  mac.custody.approve(3, 'scope', phone.id, 'Phone', phone.publicKey);
  const {made} = link(stub, {openSealedPeer: (send, close) => mac.runtime.openRelayPeer(3, send, close)});
  made.start();
  const host = await until(() => stub.hosts[0], 'the host');
  const session = await phoneSession(host, mac.identity, phone);
  assert.deepEqual(await session.call('r1', 'sessions.update', {accountId: 0, sessionId: 's', permissionMode: 'auto'}), {ch: 'rpc', id: 'r1', dir: 'res', path: 'sessions.update', payload: {ok: true}});
  assert.deepEqual(mac.calls, [[3, 'sessions.update', {accountId: 3, sessionId: 's', permissionMode: 'auto'}]]);

  stub.send(host, {ch: 'rpc', id: 'plain', dir: 'req', path: 'sessions.update', payload: {sessionId: 's', permissionMode: 'auto'}});
  await until(() => host.got.some(envelope => envelope.id === 'plain'), 'the refusal');
  assert.deepEqual(host.got.find(envelope => envelope.id === 'plain').error, {code: 'FORBIDDEN', message: UNSEALED});

  // Inside the sealed session the event bus still takes session patterns only, every one of them checked.
  const events = {ch: 'ws', id: 'e1', dir: 'open', path: '/ws/event-bus?pattern=session:*&pattern=*'};
  session.send(events, events);
  assert.deepEqual(await session.receive(), {ch: 'ws', id: 'e1', dir: 'close', path: events.path, code: 1008, reason: 'path not allowlisted'});
  assert.equal(mac.calls.length, 1);
});

test('a call or stream the relay refused is answered alone, and the session goes on in step', async t => {
  const stub = await relay(t), mac = macWithCustody(), phone = newIdentity(randomUUID());
  mac.custody.approve(3, 'scope', phone.id, 'Phone', phone.publicKey);
  const {made} = link(stub, {openSealedPeer: (send, close) => mac.runtime.openRelayPeer(3, send, close)});
  made.start();
  const host = await until(() => stub.hosts[0], 'the host');
  const session = await phoneSession(host, mac.identity, phone);
  const call = {ch: 'rpc', id: 'r1', dir: 'req', path: 'sessions.list'};
  session.send(call, {...call, payload: {}}, true);
  assert.deepEqual(await session.receive(), {ch: 'rpc', id: 'r1', dir: 'res', path: 'sessions.list',
    error: {code: 'RATE_LIMITED', message: 'Too many requests through the relay. Try again in a minute.'}});
  const stream = {ch: 'ws', id: 'w1', dir: 'open', path: '/ws/sessions/s1'};
  session.send(stream, stream, true);
  assert.deepEqual(await session.receive(), {ch: 'ws', id: 'w1', dir: 'close', path: stream.path, code: 1013, reason: 'RATE_LIMITED'});
  // A frame the phone sent on it before hearing so spends its nonce and is dropped; nothing ran, and the next call runs.
  const late = {ch: 'ws', id: 'w1', dir: 'frame', path: stream.path};
  session.send(late, {...late, payload: {}});
  assert.deepEqual(mac.calls, []);
  assert.equal((await session.call('r2', 'sessions.update', {accountId: 0, sessionId: 's', permissionMode: 'auto'})).payload.ok, true);
});

test('a relay that rewrites, corrupts or replays a sealed frame is detected: nothing runs and the session ends', async t => {
  const stub = await relay(t), mac = macWithCustody(), phone = newIdentity(randomUUID());
  mac.custody.approve(3, 'scope', phone.id, 'Phone', phone.publicKey);
  const {made} = link(stub, {openSealedPeer: (send, close) => mac.runtime.openRelayPeer(3, send, close)});
  made.start();
  const host = await until(() => stub.hosts[0], 'the host');
  const read = {ch: 'rpc', id: 'r1', dir: 'req', path: 'sessions.get'};
  const ended = session => until(() => session.frames().some(frame => frame.dir === 'close'), 'the session to end');

  // The phone asked to read a chat; the relay makes it a mode change.
  const rewritten = await phoneSession(host, mac.identity, phone);
  rewritten.toMac(JSON.stringify({...read, path: 'sessions.update', frame: rewritten.sealed.seal(read, {...read, payload: {sessionId: 's', permissionMode: 'auto'}})}));
  await ended(rewritten);

  const corrupted = await phoneSession(host, mac.identity, phone);
  const frame = Buffer.from(corrupted.sealed.seal(read, {...read, payload: {sessionId: 's'}}), 'base64url');
  frame[0] ^= 1;
  corrupted.toMac(JSON.stringify({...read, frame: frame.toString('base64url')}));
  await ended(corrupted);
  assert.deepEqual(mac.calls, []);

  const replayed = await phoneSession(host, mac.identity, phone);
  const once = JSON.stringify({...read, frame: replayed.sealed.seal(read, {...read, payload: {sessionId: 's'}})});
  replayed.toMac(once);
  await until(() => mac.calls.length === 1, 'the phone\'s own call');
  replayed.toMac(once);
  await ended(replayed);
  assert.equal(mac.calls.length, 1);
});

test('the token is renewed in band before it expires, and a link that drops reconnects with the token in hand', async t => {
  const stub = await relay(t), {made, seen} = link(stub, {expiresAt: Date.now() + RENEW_SKEW_MS + 1100});
  made.start();
  const host = await until(() => stub.hosts[0], 'the host');
  await until(() => host.got.some(envelope => envelope.ch === 'auth'), 'the renewal');
  assert.deepEqual([seen.refreshes, host.got.find(envelope => envelope.ch === 'auth')], [1, {ch: 'auth', token: 'renewed'}]);

  host.socket.close(1012, 'host disconnected');
  const again = await until(() => stub.hosts[1], 'a second connection');
  assert.deepEqual([again.authorization, seen.tokens], ['Bearer renewed', 1]);
});

test('a socket sealed in the post-quantum channel renews over its sealed call, never in band, and schedules the next from its answer', async t => {
  const renewals = [], stub = await relay(t);
  const {made, seen} = link(stub, {expiresAt: Date.now() + RENEW_SKEW_MS + 1100,
    renew: async token => (renewals.push(token), {ok: true, expiresAt: Date.now() + RENEW_SKEW_MS + 1100})});
  made.start();
  const host = await until(() => stub.hosts[0], 'the host');
  await until(() => renewals.length >= 2, 'a renewal, then the next one its answer scheduled');
  assert.deepEqual([renewals.slice(0, 2), seen.refreshes >= 2, host.got.some(envelope => envelope.ch === 'auth')], [['renewed', 'renewed'], true, false]);
  made.stop();
});

test('the link keeps what the relay says it carries at each connect', async t => {
  const stub = await relay(t, {features: 'dev-server-stop-v1'}), {made} = link(stub);
  assert.deepEqual(made.relayFeatures(), []);
  made.start();
  await until(() => made.status().status === 'connected', 'connected');
  assert.deepEqual(made.relayFeatures(), ['dev-server-stop-v1']);
  made.stop();
  assert.deepEqual(made.relayFeatures(), []);
});

test('a token the relay refuses, at the upgrade (401) or on the link (4401), is not offered again', async t => {
  const stub = await relay(t, {refuse: authorization => authorization === 'Bearer token-1'}), {made, seen} = link(stub);
  made.start();
  const first = await until(() => stub.hosts[0], 'a connection');
  assert.deepEqual([first.authorization, seen.tokens], ['Bearer token-2', 2]);
  await until(() => made.status().status === 'connected', 'connected');
  first.socket.close(4401, 'host token expired');
  const second = await until(() => stub.hosts[1], 'a second connection');
  assert.deepEqual([second.authorization, seen.tokens], ['Bearer token-3', 3]);
});

test('a revocation (4403) turns Remote Control off and stops reconnecting', async t => {
  const stub = await relay(t), {made, seen} = link(stub);
  made.start();
  const host = await until(() => stub.hosts[0], 'the host');
  await until(() => made.status().status === 'connected', 'connected');
  host.socket.close(4403, 'host revoked');
  await until(() => seen.revoked, 'the revocation');
  assert.deepEqual(made.status(), {status: 'disabled', error: REVOKED});
  // With no jitter, a reconnect scheduled at the close runs before this later timer, and fetches a token and connects.
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual([seen.tokens, seen.connects], [1, 1], 'no reconnect');
});

/** A relay socket on the mock clock: on the next tick it opens (`opens` true), fails (false) or does neither ('never'),
 * and it records what it was sent. */
class FakeRelay extends EventEmitter {
  constructor(token, {opens = true} = {}) {
    super();
    Object.assign(this, {token, sent: [], terminated: false, closed: false});
    setTimeout(() => opens === true ? this.emit('open') : opens === false && this.end(1006), 0);
  }
  send(text, done) { this.sent.push(JSON.parse(text)); done?.(); }
  receive(envelope) { this.emit('message', JSON.stringify(envelope)); }
  end(code) { if (!this.closed) { this.closed = true; this.emit('close', code); } }
  close(code = 1000) { this.end(code); }
  terminate() { this.terminated = true; this.end(1006); }
}

/** A link on the mock clock whose tokens last `life` (an hour) from when they are fetched. `fail(kind, count)` may throw
 * instead of answering the count-th `token` or `refresh`; a thrown error with `refused` set is the service's refusal. */
function mockLink(t, {life = 3_600_000, fail = () => {}, ...options} = {}) {
  t.mock.timers.enable({apis: ['setTimeout', 'setInterval', 'Date'], now: Date.UTC(2026, 10, 25)});
  const sockets = [], seen = {tokens: 0, refreshes: 0};
  let seed = 7;
  const made = createHostLink({
    token: async () => (seen.tokens++, fail('token', seen.tokens), {hostId: 'host-1', hostToken: `token-${seen.tokens}`, expiresAt: Date.now() + life}),
    refresh: async () => (seen.refreshes++, fail('refresh', seen.refreshes), {hostId: 'host-1', hostToken: `renewed-${seen.refreshes}`, expiresAt: Date.now() + 3_600_000}),
    refused: error => error.refused === true,
    connect: (_url, token) => {
      const socket = new FakeRelay(token, options);
      sockets.push(socket);
      return socket;
    },
    revoked: () => assert.fail('not revoked'),
    random: () => (seed = (seed * 48271) % 2147483647) / 2147483647,
  });
  /** Advances the clock in steps, letting the link's awaited token calls settle between them. */
  const settle = async () => { for (let turn = 0; turn < 3; turn++) await new Promise(resolve => setImmediate(resolve)); };
  const advance = async (ms, step = 1000) => {
    for (let at = 0; at < ms; at += step) {
      await settle();
      t.mock.timers.tick(Math.min(step, ms - at));
      await settle();
    }
  };
  return {made, sockets, seen, advance};
}
const pings = socket => socket.sent.filter(frame => frame.ch === 'ping').length;

test('a healthy link never pings; a quiet one pings, and one that hears nothing for 100 s is dropped and reconnects', async t => {
  const {made, sockets, seen, advance} = mockLink(t);
  made.start();
  await advance(1000);
  const first = sockets[0];
  assert.equal(made.status().status, 'connected');
  for (let minute = 0; minute < 3; minute++) {
    await advance(60_000);
    first.receive({ch: 'ping'});
  }
  assert.deepEqual([pings(first), first.sent.filter(frame => frame.ch === 'pong').length], [0, 3], 'the relay\'s own ping each minute is enough');
  await advance(PING_MS + TICK_MS);
  assert.equal(pings(first), 1, 'a ping on the first tick after 70 s of nothing heard');
  await advance(SILENT_MS);
  assert.equal(first.terminated, true, 'silent past 100 s');
  await advance(1000);
  assert.deepEqual([sockets.length, made.status().status, sockets[1].token, seen.tokens], [2, 'connected', 'token-1', 1]);
  made.stop();
});

test('after a sleep the first tick re-checks the link: a short nap pings, a long one reconnects', async t => {
  const {made, sockets, advance} = mockLink(t);
  made.start();
  await advance(1000);
  // Timers stand still while the Mac sleeps; only the wall clock moves.
  t.mock.timers.setTime(Date.now() + 30_000);
  await advance(TICK_MS);
  assert.deepEqual([pings(sockets[0]), sockets[0].terminated], [1, false], 'woken within the relay\'s window: a ping on the first tick');
  t.mock.timers.setTime(Date.now() + 2 * 60_000);
  await advance(TICK_MS);
  assert.equal(sockets[0].terminated, true, 'asleep two minutes: the relay has already closed it');
  await advance(1000);
  assert.deepEqual([sockets.length, made.status().status], [2, 'connected']);
  made.stop();
});

test('an upgrade that never opens is given up after 30 s and tried again', async t => {
  const {made, sockets, advance} = mockLink(t, {opens: 'never'});
  made.start();
  await advance(CONNECT_MS - 1000);
  assert.deepEqual([sockets.length, sockets[0].terminated, made.status().status], [1, false, 'connecting']);
  await advance(2000);
  assert.equal(sockets[0].terminated, true);
  await advance(1000);
  assert.equal(sockets.length, 2);
  made.stop();
});

test('a nap shorter than the relay\'s window still renews on time, by the wall clock', async t => {
  // The renewal falls due a minute after the link opens.
  const {made, sockets, seen, advance} = mockLink(t, {life: RENEW_SKEW_MS + 60_000});
  made.start();
  await advance(1000);
  sockets[0].receive({ch: 'ping'});
  t.mock.timers.setTime(Date.now() + 90_000);
  await advance(TICK_MS);
  assert.equal(sockets[0].terminated, false);
  await advance(2000);
  assert.equal(seen.refreshes, 1, 'renewed after the wake, not a minute of awake time later');
  assert.deepEqual(sockets[0].sent.find(frame => frame.ch === 'auth'), {ch: 'auth', token: 'renewed-1'});
  made.stop();
});

test('an hour of flapping spends at most a couple of the relay\'s 60 refreshes', async t => {
  for (const opens of [true, false]) {
    const {made, sockets, seen, advance} = mockLink(t, {opens});
    made.start();
    if (opens) {
      // Each connection holds for 20 s, then the network drops it.
      for (let at = 0; at < 3_600_000; at += 20_000) {
        await advance(20_000, 5000);
        sockets.at(-1).end(1006);
      }
    } else await advance(3_600_000, 5000);
    made.stop();
    assert.ok(sockets.length > 100, `it kept reconnecting (${sockets.length})`);
    assert.ok(seen.tokens + seen.refreshes <= 2, `${seen.tokens} tokens and ${seen.refreshes} refreshes in an hour (opens: ${opens})`);
    t.mock.timers.reset();
  }
});

test('a token the service refuses is reported as it said, asked for only every two minutes, and at once on retry', async t => {
  const limit = Object.assign(new Error('Turn Remote Control off on another device first (at most 10).'), {refused: true});
  let isFull = true;
  const {made, sockets, seen, advance} = mockLink(t, {fail: kind => { if (kind === 'token' && isFull) throw limit; }});
  made.start();
  await advance(3_600_000, 5000);
  assert.deepEqual(made.status(), {status: 'errored', error: limit.message});
  assert.ok(seen.tokens <= 3_600_000 / REFUSED_MS + 1, `${seen.tokens} token requests in an hour`);
  assert.equal(sockets.length, 0);
  // The person frees a slot and signs in again elsewhere: the account changes, and the link asks now.
  isFull = false;
  made.retry();
  await advance(1000);
  assert.deepEqual([made.status().status, sockets.length], ['connected', 1]);
  made.stop();
});

test('a renewal that fails is tried again before the old token expires, and the streams stay open', async t => {
  const {made, sockets, seen, advance} = mockLink(t, {life: RENEW_SKEW_MS + 60_000, fail: (kind, count) => { if (kind === 'refresh' && count <= 2) throw new Error('offline'); }});
  made.start();
  await advance(1000);
  // The relay pings each minute, so the link stays heard while the renewal is tried again.
  for (let minute = 0; minute < 3; minute++) {
    await advance(45_000);
    sockets[0].receive({ch: 'ping'});
  }
  assert.deepEqual([seen.refreshes, sockets[0].terminated, sockets.length], [3, false, 1]);
  assert.deepEqual(sockets[0].sent.find(frame => frame.ch === 'auth'), {ch: 'auth', token: 'renewed-3'});
  made.stop();
});

test('one token request at a time: a retry while one is in flight changes nothing, and nothing from before a stop acts after it', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'setInterval', 'Date'], now: Date.UTC(2026, 10, 25)});
  const refusal = Object.assign(new Error('Turn Remote Control off on another device first (at most 10).'), {refused: true});
  const answers = [];
  let calls = 0;
  const made = createHostLink({
    token: () => (calls++, new Promise((_resolve, reject) => answers.push(() => reject(refusal)))),
    refresh: async () => assert.fail('no renewal'), connect: () => assert.fail('no connection'),
    refused: error => error.refused === true, revoked: () => assert.fail('not revoked'), random: () => 0.5,
  });
  const settle = async () => { for (let turn = 0; turn < 3; turn++) await new Promise(resolve => setImmediate(resolve)); };
  const refuse = async () => { answers.shift()(); await settle(); };
  made.start();
  made.retry();
  made.retry();
  await settle();
  assert.equal(calls, 1, 'retries while the first request is in flight');
  await refuse();
  assert.equal(made.status().status, 'errored');
  // An account change asks at once; one during that request changes nothing, and one two-minute timer follows it.
  made.retry();
  await settle();
  made.retry();
  await settle();
  assert.equal(calls, 2);
  await refuse();
  t.mock.timers.tick(REFUSED_MS);
  await settle();
  assert.equal(calls, 3, 'one timer, not one per retry');
  // Switched off and on while that request is in flight: its refusal belongs to the old run and starts nothing.
  made.stop();
  made.start();
  await settle();
  assert.equal(calls, 4);
  await refuse();
  assert.equal(made.status().status, 'connecting', 'the old run\'s refusal is not this run\'s');
  t.mock.timers.tick(10 * REFUSED_MS);
  await settle();
  assert.equal(calls, 4);
  await refuse();
  assert.equal(made.status().status, 'errored');
  made.stop();
  t.mock.timers.tick(10 * REFUSED_MS);
  await settle();
  assert.equal(calls, 4, 'nothing runs after stop');
});
