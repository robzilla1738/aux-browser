import assert from 'node:assert/strict';
import {createECDH, decapsulate, generateKeyPairSync, randomBytes} from 'node:crypto';
import net from 'node:net';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {startDirectServer} from '../src/remote/direct-server.ts';
import {MAX_DIRECT_FRAME, MAX_DIRECT_HANDSHAKE_FRAME, MAX_SEGMENTED_RPC_BYTES, RPC_SEGMENT_RAW_BYTES, UPDATE_REQUIRED} from '../src/remote/direct-peer.ts';
import {createDevelopmentPreviewChannel, PREVIEW_CHUNK, PREVIEW_WINDOW} from '../src/remote/development-preview.ts';
import {createRemoteHandler} from '../src/remote/handler.ts';
import {confirmation, deriveHandshakeKeys, newIdentity, SealedSession, verifyConfirmation} from '../src/remote/sealed-session.ts';

const ecdh = scalar => {
  const pair = createECDH('prime256v1');
  if (scalar) pair.setPrivateKey(scalar);
  else pair.generateKeys();
  return pair;
};

test('the relay handler refuses a preview stream before opening a local socket', () => {
  const replies = [], handler = createRemoteHandler({accountId: 9, call: async () => ({}),
    openLocal: () => assert.fail('a relay must not open a development preview'), deliver: reply => replies.push(reply)});
  handler.receive({ch: 'ws', id: 'preview', dir: 'open', path: `/sessions/project/previews/${'a'.repeat(32)}`});
  assert.deepEqual(replies, [{ch: 'ws', id: 'preview', dir: 'close', code: 1008, reason: 'path not allowlisted'}]);
});

function frames(socket) {
  let buffered = Buffer.alloc(0), waiting = [];
  const ready = [];
  socket.on('data', chunk => {
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32BE(0)) {
      const length = buffered.readUInt32BE(0);
      const frame = buffered.subarray(4, 4 + length);
      buffered = buffered.subarray(4 + length);
      const next = waiting.shift();
      if (next) next(frame);
      else ready.push(frame);
    }
  });
  return {
    send(value) {
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
      const header = Buffer.alloc(4);
      header.writeUInt32BE(bytes.length);
      socket.write(Buffer.concat([header, bytes]));
    },
    receive: () => ready.length ? Promise.resolve(ready.shift()) : new Promise(resolve => waiting.push(resolve)),
  };
}

test('a hybrid resume on the private listener: the hello\'s ML-KEM key fits a handshake frame and the sealed call runs', async () => {
  const mac = newIdentity('host-1'), phone = newIdentity('phone-1'), calls = [];
  const direct = await startDirectServer({host: mac, approved: async (account, id) => account === 9 && id === phone.id ? {accountId: 9, generation: 1, scope: 's', publicKey: phone.publicKey} : undefined,
    call: async (account, path, input) => (calls.push([account, path, input]), {ok: true}), openLocal: () => { throw new Error('not used'); }}, '127.0.0.1', 0);
  const socket = net.connect(direct.port, '127.0.0.1'), io = frames(socket);
  try {
    await new Promise(resolve => socket.once('connect', resolve));
    const ephemeral = ecdh(), kem = generateKeyPairSync('ml-kem-768');
    // The longest name the Mac keeps (64 UTF-16 units, each three UTF-8 bytes) leaves more than 1 KB under the 4096-byte bound.
    const helloBytes = Buffer.from(JSON.stringify({type: 'hello', v: 2, mode: 'resume', accountId: 9, deviceId: phone.id, phoneName: '’'.repeat(64),
      phonePub: phone.publicKey.toString('base64url'), ephPub: ephemeral.getPublicKey().toString('base64url'), nonce: randomBytes(16).toString('base64url'),
      kemPub: kem.publicKey.export({format: 'raw-public'}).toString('base64url')}));
    assert.ok(helloBytes.length + 1024 < MAX_DIRECT_HANDSHAKE_FRAME, `${helloBytes.length} bytes`);
    io.send(helloBytes);
    const hostHelloBytes = await io.receive(), hostHello = JSON.parse(hostHelloBytes.toString());
    const keys = deriveHandshakeKeys(ephemeral.computeSecret(Buffer.from(hostHello.ephPub, 'base64url')), ecdh(phone.privateKey).computeSecret(mac.publicKey),
      helloBytes, hostHelloBytes, undefined, decapsulate(kem.privateKey, Buffer.from(hostHello.kemCt, 'base64url')));
    io.send({type: 'auth', proof: confirmation(keys, 'client').toString('base64url')});
    assert.equal(verifyConfirmation(keys, 'host', Buffer.from(JSON.parse((await io.receive()).toString()).proof, 'base64url')), true);
    const sealed = new SealedSession({hostId: mac.id, deviceId: phone.id, accountId: 9}, keys.clientToHost, keys.hostToClient, 'client');
    const header = {ch: 'rpc', id: 'r1', dir: 'req', path: 'sessions.list'};
    io.send({...header, frame: sealed.seal(header, {...header, payload: {}})});
    const reply = JSON.parse((await io.receive()).toString());
    assert.deepEqual([sealed.open(reply, reply.frame).payload, calls], [{ok: true}, [[9, 'sessions.list', {accountId: 9}]]]);
  } finally {
    socket.destroy();
    await direct.close();
  }
});

test('with REQUIRE_HYBRID on, a hello without an ML-KEM key is told to update before the socket closes; a hybrid one connects', async () => {
  const mac = newIdentity('host-1'), phone = newIdentity('phone-1');
  const direct = await startDirectServer({host: mac, requireHybrid: true, approved: async () => ({accountId: 9, generation: 1, scope: 's', publicKey: phone.publicKey}),
    call: async () => ({ok: true}), openLocal: () => { throw new Error('not used'); }}, '127.0.0.1', 0);
  const hello = kem => Buffer.from(JSON.stringify({type: 'hello', v: 2, mode: 'resume', accountId: 9, deviceId: phone.id, phoneName: 'Phone',
    phonePub: phone.publicKey.toString('base64url'), ephPub: ecdh().getPublicKey().toString('base64url'), nonce: randomBytes(16).toString('base64url'),
    ...kem ? {kemPub: generateKeyPairSync('ml-kem-768').publicKey.export({format: 'raw-public'}).toString('base64url')} : {}}));
  const open = async () => {
    const socket = net.connect(direct.port, '127.0.0.1');
    await new Promise(resolve => socket.once('connect', resolve));
    return {socket, io: frames(socket), closed: new Promise(resolve => socket.once('close', resolve))};
  };
  try {
    const older = await open();
    older.io.send(hello(false));
    assert.deepEqual(JSON.parse((await older.io.receive()).toString()), {type: 'reject', v: 2, reason: UPDATE_REQUIRED});
    await older.closed;
    const current = await open();
    current.io.send(hello(true));
    assert.equal(Buffer.from(JSON.parse((await current.io.receive()).toString()).kemCt, 'base64url').length, 1088);
    current.socket.destroy();
  } finally { await direct.close(); }
});

test('a paired direct socket reaches account-scoped calls and registered development previews, and revocation ends it', {timeout: 10_000}, async () => {
  const mac = newIdentity('host-1'), phone = newIdentity('phone-1');
  const previewId = 'a'.repeat(32), body = 'Aux preview\n'.repeat(15_000), requested = [];
  const development = createServer((request, response) => {
    // Only the preview's path is the phone's: another program on this Mac may probe any open port with `GET /`.
    if (!request.url.startsWith('/checkout/')) return void response.writeHead(404).end();
    requested.push(request.url);
    response.end(body);
  });
  await new Promise(resolve => development.listen(0, '127.0.0.1', resolve));
  let approved = true;
  const calls = [], activities = [], alertCalls = [], locals = [];
  const direct = await startDirectServer({host: mac, approved: async (account, id) => approved && account === 9 && id === phone.id ? {accountId: 9, generation: 1, scope: 'paired-scope', publicKey: phone.publicKey} : undefined,
    call: async (account, path, input) => {
      calls.push([account, path, input]);
      if (path === 'sessions.listPreviewItems') return {previewText: 'x'.repeat(MAX_DIRECT_FRAME)};
      if (path === 'sessions.get' && input?.large) return {blob: 'y'.repeat(3_000_000)};
      return {ok: true};
    },
    claimLiveActivity: async (pair, input) => (activities.push([pair, input]), {claimed: true}),
    previewAlerts: async (pair, input) => (alertCalls.push([pair, input]), {following: true}),
    openLocal: path => {
      let message, closing;
      const local = {send: () => {}, close: (code, reason) => closing?.(code, reason), onMessage: listener => { message = listener; }, onClose: listener => { closing = listener; }};
      locals.push({path, local, emit: text => message?.(text)});
      return local;
    },
    openPreview: (account, chat, id) => createDevelopmentPreviewChannel(async () =>
      account === 9 && chat === 'project/chat' && id === previewId ? development.address().port : undefined)}, '127.0.0.1', 0);
  const socket = net.connect(direct.port, '127.0.0.1'), io = frames(socket);
  try {
    await new Promise(resolve => socket.once('connect', resolve));
    const ephemeral = ecdh(), kem = generateKeyPairSync('ml-kem-768');
    const hello = {type: 'hello', v: 2, mode: 'resume', accountId: 9, deviceId: phone.id, phoneName: 'Phone', phonePub: phone.publicKey.toString('base64url'),
      ephPub: ephemeral.getPublicKey().toString('base64url'), nonce: randomBytes(16).toString('base64url'),
      kemPub: kem.publicKey.export({format: 'raw-public'}).toString('base64url')};
    const helloBytes = Buffer.from(JSON.stringify(hello));
    io.send(helloBytes);
    const hostHelloBytes = await io.receive(), hostHello = JSON.parse(hostHelloBytes.toString());
    const keys = deriveHandshakeKeys(ephemeral.computeSecret(Buffer.from(hostHello.ephPub, 'base64url')),
      ecdh(phone.privateKey).computeSecret(mac.publicKey), helloBytes, hostHelloBytes, undefined,
      decapsulate(kem.privateKey, Buffer.from(hostHello.kemCt, 'base64url')));
    io.send({type: 'auth', proof: confirmation(keys, 'client').toString('base64url')});
    const welcome = JSON.parse((await io.receive()).toString());
    assert.equal(verifyConfirmation(keys, 'host', Buffer.from(welcome.proof, 'base64url')), true);
    const sealed = new SealedSession({hostId: mac.id, deviceId: phone.id, accountId: 9}, keys.clientToHost, keys.hostToClient, 'client');
    const header = {ch: 'rpc', id: 'r1', dir: 'req', path: 'sessions.list'};
    io.send({...header, frame: sealed.seal(header, {...header, payload: {accountId: 0, archived: 'only'}})});
    const reply = JSON.parse((await io.receive()).toString());
    assert.deepEqual(sealed.open(reply, reply.frame), {ch: 'rpc', id: 'r1', dir: 'res', path: 'sessions.list', payload: {ok: true}});
    assert.deepEqual(calls, [[9, 'sessions.list', {accountId: 9, archived: 'only'}]]);
    const large = {...header, id: 'large-preview-list', path: 'sessions.listPreviewItems'};
    const next = {...header, id: 'next-chat-list'};
    for (const request of [large, next]) io.send({...request, frame: sealed.seal(request, {...request, payload: {}})});
    const responses = new Map();
    for (let index = 0; index < 2; index++) {
      const frame = JSON.parse((await io.receive()).toString());
      responses.set(frame.id, sealed.open(frame, frame.frame));
    }
    assert.equal(responses.get(large.id).error.code, 'PAYLOAD_TOO_LARGE');
    assert.deepEqual(responses.get(next.id).payload, {ok: true});

    // A slow receiver fills the kernel and user-space write queues. The connection is throttled, never destroyed.
    socket.pause();
    const largeIds = ['large-1', 'large-2', 'large-3'];
    for (const id of largeIds) {
      const request = {...header, id, path: 'sessions.get'};
      io.send({...request, frame: sealed.seal(request, {...request, payload: {large: true}})});
    }
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(socket.destroyed, false, 'backpressure must not kill every RPC and stream on the peer');
    socket.resume();
    const largeResponses = new Map();
    for (let index = 0; index < largeIds.length; index++) {
      const frame = JSON.parse((await io.receive()).toString());
      largeResponses.set(frame.id, sealed.open(frame, frame.frame));
    }
    for (const id of largeIds) assert.equal(largeResponses.get(id).payload.blob.length, 3_000_000);

    const activityHeader = {ch: 'rpc', id: 'act1', dir: 'req', path: 'remoteControl.claimLiveActivity'};
    const claimBody = {accountId: 0, registrationId: 'b4ba93f9-1097-4c0e-b229-d0714c03aedf', sessionId: 'local-chat'};
    io.send({...activityHeader, frame: sealed.seal(activityHeader, {...activityHeader, payload: claimBody})});
    const claim = JSON.parse((await io.receive()).toString());
    assert.deepEqual(sealed.open(claim, claim.frame), {...activityHeader, dir: 'res', payload: {claimed: true}});
    assert.deepEqual(activities, [[{accountId: 9, deviceId: phone.id, generation: 1, scope: 'paired-scope'}, {...claimBody, accountId: 9}]]);
    const followHeader = {ch: 'rpc', id: 'ready1', dir: 'req', path: 'remoteControl.previewAlerts'};
    const followBody = {action: 'follow', ...claimBody};
    io.send({...followHeader, frame: sealed.seal(followHeader, {...followHeader, payload: followBody})});
    const followed = JSON.parse((await io.receive()).toString());
    assert.deepEqual(sealed.open(followed, followed.frame), {...followHeader, dir: 'res', payload: {following: true}});
    assert.deepEqual(alertCalls, [[{accountId: 9, deviceId: phone.id, generation: 1, scope: 'paired-scope'}, {...followBody, accountId: 9}]]);
    const previewPath = `/sessions/project%2Fchat/previews/${previewId}`;
    const stream = (id, path) => ({
      send(dir, payload) {
        const header = {ch: 'ws', id, dir, path};
        io.send({...header, frame: sealed.seal(header, {...header, ...payload ? {payload} : {}})});
      },
      async receive() {
        const frame = JSON.parse((await io.receive()).toString());
        return sealed.open(frame, frame.frame);
      },
    });
    const wrong = stream('wrong', `/sessions/other/previews/${previewId}`);
    wrong.send('open');
    assert.equal((await wrong.receive()).payload.op, 'error');
    assert.equal((await wrong.receive()).code, 1008);
    const preview = stream('preview', previewPath);
    preview.send('open');
    assert.equal((await preview.receive()).payload.op, 'ready');
    // A sibling stream can close in either direction on the same authenticated connection.
    const sibling = stream('sibling', previewPath);
    sibling.send('open');
    assert.equal((await sibling.receive()).id, 'sibling');
    sibling.send('close');
    sibling.send('frame', {op: 'end'});
    sibling.send('open');
    assert.deepEqual(await sibling.receive(), {ch: 'ws', id: 'sibling', dir: 'frame', path: previewPath, payload: {op: 'ready', window: PREVIEW_WINDOW}});
    sibling.send('close');
    const request = 'GET /checkout/a%2Fb?test=1 HTTP/1.1\r\nHost: fixture.preview.localhost\r\nConnection: close\r\n\r\n';
    preview.send('frame', {op: 'data', data: Buffer.from(request).toString('base64')});
    assert.equal((await preview.receive()).payload.op, 'ack');
    preview.send('frame', {op: 'end'});
    const response = [];
    for (;;) {
      const {payload} = await preview.receive();
      if (payload.op === 'end') break;
      assert.equal(payload.op, 'data');
      const bytes = Buffer.from(payload.data, 'base64');
      assert.ok(bytes.length > 0 && bytes.length <= PREVIEW_CHUNK);
      response.push(bytes);
      preview.send('frame', {op: 'ack'});
    }
    assert.deepEqual(requested, ['/checkout/a%2Fb?test=1']);
    assert.ok(Buffer.concat(response).toString().endsWith(body));
    assert.ok(response.length > 2);
    assert.equal((await preview.receive()).code, 1000);

    // An outbound ws frame larger than the sealed route is refused before spending its nonce: only that channel closes,
    // and the next RPC still verifies.
    const files = stream('files-channel', '/sessions/chat/files');
    files.send('open');
    for (let tries = 0; tries < 100 && !locals.length; tries++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(locals.length, 1);
    locals[0].emit(JSON.stringify({op: 'chunk', id: 'too-large', data: 'x'.repeat(MAX_DIRECT_FRAME)}));
    const refusedStream = await files.receive();
    assert.deepEqual([refusedStream.dir, refusedStream.code], ['close', 1011]);
    const afterRefusal = {...header, id: 'after-oversized-ws'};
    io.send({...afterRefusal, frame: sealed.seal(afterRefusal, {...afterRefusal, payload: {}})});
    const verified = JSON.parse((await io.receive()).toString());
    assert.deepEqual(sealed.open(verified, verified.frame).payload, {ok: true});

    approved = false;
    const closed = new Promise(resolve => socket.once('close', resolve));
    const second = {...header, id: 'r2'};
    io.send({...second, frame: sealed.seal(second, {...second, payload: {}})});
    await closed;
    assert.equal(calls.length, 7);
  } finally {
    socket.destroy();
    await direct.close();
    await new Promise(resolve => development.close(resolve));
  }
});

test('a single-use invitation requires the secret and explicit Mac approval', async () => {
  const mac = newIdentity('host-2'), phone = newIdentity('phone-2');
  const invitation = {accountId: 4, secret: randomBytes(32), expiresAt: Date.now() + 60_000, used: false, failures: 0};
  let approved;
  const direct = await startDirectServer({host: mac, approved: async () => approved, invitation: () => invitation,
    approvePairing: async (accountId, deviceId, name, publicKey) => {
      assert.deepEqual([accountId, deviceId, name], [4, phone.id, 'New phone']);
      return approved = {accountId, generation: 1, publicKey};
    },
    call: async () => ({ok: true}), openLocal: () => { throw new Error('not used'); }}, '127.0.0.1', 0);
  const socket = net.connect(direct.port, '127.0.0.1'), io = frames(socket);
  try {
    await new Promise(resolve => socket.once('connect', resolve));
    const ephemeral = ecdh(), kem = generateKeyPairSync('ml-kem-768');
    const hello = {type: 'hello', v: 2, mode: 'pair', accountId: 4, deviceId: phone.id, phoneName: 'New phone',
      phonePub: phone.publicKey.toString('base64url'), ephPub: ephemeral.getPublicKey().toString('base64url'), nonce: randomBytes(16).toString('base64url'),
      kemPub: kem.publicKey.export({format: 'raw-public'}).toString('base64url')};
    const clientHello = Buffer.from(JSON.stringify(hello));
    io.send(clientHello);
    const hostHelloBytes = await io.receive(), hostHello = JSON.parse(hostHelloBytes.toString());
    const keys = deriveHandshakeKeys(ephemeral.computeSecret(Buffer.from(hostHello.ephPub, 'base64url')),
      ecdh(phone.privateKey).computeSecret(mac.publicKey), clientHello, hostHelloBytes, invitation.secret,
      decapsulate(kem.privateKey, Buffer.from(hostHello.kemCt, 'base64url')));
    io.send({type: 'auth', proof: confirmation(keys, 'client').toString('base64url')});
    const welcome = JSON.parse((await io.receive()).toString());
    assert.equal(verifyConfirmation(keys, 'host', Buffer.from(welcome.proof, 'base64url')), true);
    assert.equal(invitation.used, true);
    assert.deepEqual(approved, {accountId: 4, generation: 1, publicKey: phone.publicKey});
    const second = net.connect(direct.port, '127.0.0.1'), other = frames(second);
    try {
      await new Promise(resolve => second.once('connect', resolve));
      const closed = new Promise(resolve => second.once('close', resolve));
      other.send(hello);
      await closed;
    } finally { second.destroy(); }
  } finally {
    socket.destroy();
    await direct.close();
  }
});

test('a phone this Mac holds no pairing for is told so, directly and through the relay, so it pairs again', async () => {
  const mac = newIdentity('host-1'), phone = newIdentity('phone-1');
  const helloFor = () => JSON.stringify({type: 'hello', v: 2, mode: 'resume', accountId: 9, deviceId: phone.id, phoneName: 'Phone',
    phonePub: phone.publicKey.toString('base64url'), ephPub: ecdh().getPublicKey().toString('base64url'), nonce: randomBytes(16).toString('base64url')});
  const direct = await startDirectServer({host: mac, approved: async () => undefined, call: async () => ({}), openLocal: () => { throw new Error('not used'); }}, '127.0.0.1', 0);
  const socket = net.connect(direct.port, '127.0.0.1'), io = frames(socket);
  try {
    await new Promise(resolve => socket.once('connect', resolve));
    const closed = new Promise(resolve => socket.once('close', resolve));
    io.send(Buffer.from(helloFor()));
    assert.deepEqual(JSON.parse((await io.receive()).toString()), {type: 'reject', v: 2, reason: 'not paired'});
    await closed;
  } finally {
    socket.destroy();
    await direct.close();
  }

  const {createDirectRuntime} = await import('../src/remote/direct-runtime.ts');
  let paused = false;
  const runtime = createDirectRuntime({custody: {identity: () => mac, approved: () => undefined}, name: 'Mac', pairingScope: () => 'scope',
    authorizedScope: () => paused ? undefined : 'scope', accountPaused: () => paused,
    allowedAccount: () => true, call: async () => ({}), openLocal: () => { throw new Error('not used'); }, log: () => {}});
  const reasons = [];
  const peer = runtime.openRelayPeer(9, () => {}, reason => reasons.push(reason));
  peer.receive(helloFor());
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(reasons, ['not paired'], 'one close, naming why');
  const stopped = Promise.withResolvers();
  const racing = runtime.openRelayPeer(9, () => {}, stopped.resolve);
  paused = true;
  racing.receive(helloFor());
  assert.equal(await stopped.promise, undefined, 'an account pause is not evidence of an unpaired device');
});

test('stalled unpaired sockets cannot fill the direct listener, and fragmented frames still reach the peer', async () => {
  const mac = newIdentity('host-stalled'), phone = newIdentity('phone-stalled');
  const direct = await startDirectServer({host: mac, approved: async () => undefined, call: async () => ({}),
    openLocal: () => { throw new Error('not used'); }}, '127.0.0.1', 0);
  const stalled = [];
  try {
    for (let index = 0; index < 4; index++) {
      const socket = net.connect(direct.port, '127.0.0.1');
      await new Promise(resolve => socket.once('connect', resolve));
      socket.write(Buffer.from([0, 0, 16, 0]));
      stalled.push(socket);
    }
    for (let index = 4; index < 64; index++) {
      const evicted = new Promise(resolve => stalled[0].once('close', resolve));
      const replacement = net.connect(direct.port, '127.0.0.1');
      await new Promise(resolve => replacement.once('connect', resolve));
      await evicted;
      stalled.shift();
      stalled.push(replacement);
      replacement.write(Buffer.from([0, 0, 16, 0]));
    }
    // The next, legitimate connection is the 65th attempt and must reach the peer.
    const socket = net.connect(direct.port, '127.0.0.1'), io = frames(socket);
    try {
      await new Promise(resolve => socket.once('connect', resolve));
      const hello = Buffer.from(JSON.stringify({type: 'hello', v: 2, mode: 'resume', accountId: 9, deviceId: phone.id, phoneName: 'Phone',
        phonePub: phone.publicKey.toString('base64url'), ephPub: ecdh().getPublicKey().toString('base64url'), nonce: randomBytes(16).toString('base64url')}));
      const header = Buffer.alloc(4);
      header.writeUInt32BE(hello.length);
      for (const byte of Buffer.concat([header, hello])) socket.write(Buffer.from([byte]));
      assert.deepEqual(JSON.parse((await io.receive()).toString()), {type: 'reject', v: 2, reason: 'not paired'});
    } finally { socket.destroy(); }
  } finally {
    for (const socket of stalled) socket.destroy();
    await direct.close();
  }
});

test('a peer that opts in (seg: true) receives >8 MiB RPC responses in <1 MiB chunks without breaking concurrent calls or >72 MiB rejection', {timeout: 20_000}, async () => {
  const mac = newIdentity('host-seg'), phone = newIdentity('phone-seg');
  // 10 MiB HTML document (exceeds 8 MiB single-frame cap; ~20 chunks of 512 KiB).
  const bigHtml = '<div>aux-mcp-app-payload</div>'.repeat(350_000);
  const direct = await startDirectServer({
    host: mac,
    approved: async (account, id) => account === 9 && id === phone.id ? {accountId: 9, generation: 1, scope: 's', publicKey: phone.publicKey} : undefined,
    call: async (_account, path, input) => {
      if (path === 'mcp.app.open' && input?.oversized) return {html: 'z'.repeat(MAX_SEGMENTED_RPC_BYTES + 1024)};
      if (path === 'mcp.app.open') return {server: 'demo', html: bigHtml, input: {a: 1}, result: {content: [{type: 'text', text: 'ok'}]}, tool: {name: 'chart'}};
      return {ping: 'pong', path};
    },
    openLocal: () => { throw new Error('not used'); },
  }, '127.0.0.1', 0);
  const socket = net.connect(direct.port, '127.0.0.1'), io = frames(socket);
  try {
    await new Promise(resolve => socket.once('connect', resolve));
    const ephemeral = ecdh(), kem = generateKeyPairSync('ml-kem-768');
    const helloBytes = Buffer.from(JSON.stringify({type: 'hello', v: 2, mode: 'resume', accountId: 9, deviceId: phone.id, phoneName: 'Phone',
      phonePub: phone.publicKey.toString('base64url'), ephPub: ephemeral.getPublicKey().toString('base64url'), nonce: randomBytes(16).toString('base64url'),
      kemPub: kem.publicKey.export({format: 'raw-public'}).toString('base64url')}));
    io.send(helloBytes);
    const hostHelloBytes = await io.receive(), hostHello = JSON.parse(hostHelloBytes.toString());
    const keys = deriveHandshakeKeys(ephemeral.computeSecret(Buffer.from(hostHello.ephPub, 'base64url')), ecdh(phone.privateKey).computeSecret(mac.publicKey),
      helloBytes, hostHelloBytes, undefined, decapsulate(kem.privateKey, Buffer.from(hostHello.kemCt, 'base64url')));
    io.send({type: 'auth', proof: confirmation(keys, 'client').toString('base64url')});
    assert.equal(verifyConfirmation(keys, 'host', Buffer.from(JSON.parse((await io.receive()).toString()).proof, 'base64url')), true);
    const sealed = new SealedSession({hostId: mac.id, deviceId: phone.id, accountId: 9}, keys.clientToHost, keys.hostToClient, 'client');

    // Legacy caller (no seg: true) still gets PAYLOAD_TOO_LARGE on >8 MiB response without spending bad nonces.
    const legacy = {ch: 'rpc', id: 'legacy-big', dir: 'req', path: 'mcp.app.open'};
    io.send({...legacy, frame: sealed.seal(legacy, {...legacy, payload: {}})});
    const legacyReply = JSON.parse((await io.receive()).toString());
    assert.equal(sealed.open(legacyReply, legacyReply.frame).error.code, 'PAYLOAD_TOO_LARGE');

    // Opt-in caller (seg: true) receives segmented chunks, each < 1 MiB on the wire, interleaved safely with another RPC.
    const segReq = {ch: 'rpc', id: 'seg-big', dir: 'req', path: 'mcp.app.open'};
    const smallReq = {ch: 'rpc', id: 'small-1', dir: 'req', path: 'sessions.list'};
    io.send({...segReq, frame: sealed.seal(segReq, {...segReq, seg: true, payload: {}})});
    io.send({...smallReq, frame: sealed.seal(smallReq, {...smallReq, seg: true, payload: {}})});
    const chunks = [];
    let expectedTotal = 0, smallAnswer = null, smallAtChunk = -1;
    while (expectedTotal === 0 || chunks.length < expectedTotal || smallAnswer === null) {
      const wireBytes = await io.receive();
      assert.ok(wireBytes.length < 1024 * 1024, `chunk outer wire frame must stay < 1 MiB, got ${wireBytes.length}`);
      const frame = JSON.parse(wireBytes.toString());
      const opened = sealed.open(frame, frame.frame);
      if (frame.id === smallReq.id) {
        smallAnswer = opened;
        smallAtChunk = chunks.length;
      } else {
        assert.equal(frame.id, segReq.id);
        assert.equal(frame.path, 'mcp.app.open');
        assert.equal(opened.seg.i, chunks.length);
        expectedTotal = opened.seg.n;
        assert.ok(expectedTotal >= 2);
        const decoded = Buffer.from(opened.seg.data, 'base64');
        assert.ok(decoded.length > 0 && decoded.length <= RPC_SEGMENT_RAW_BYTES);
        chunks.push(decoded);
      }
    }
    assert.ok(smallAtChunk >= 0 && smallAtChunk < expectedTotal, `small RPC should interleave before final segment (got ${smallAtChunk}/${expectedTotal})`);
    const reassembled = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.equal(reassembled.ch, 'rpc');
    assert.equal(reassembled.id, segReq.id);
    assert.equal(reassembled.dir, 'res');
    assert.equal(reassembled.path, 'mcp.app.open');
    assert.equal(reassembled.payload.html, bigHtml);
    assert.equal(reassembled.payload.server, 'demo');
    assert.deepEqual(smallAnswer.payload, {ping: 'pong', path: 'sessions.list'});

    // Responses exceeding MAX_SEGMENTED_RPC_BYTES still return PAYLOAD_TOO_LARGE without corrupting subsequent calls.
    const hugeReq = {ch: 'rpc', id: 'seg-too-huge', dir: 'req', path: 'mcp.app.open'};
    const afterReq = {ch: 'rpc', id: 'after-huge', dir: 'req', path: 'sessions.list'};
    io.send({...hugeReq, frame: sealed.seal(hugeReq, {...hugeReq, seg: true, payload: {oversized: true}})});
    io.send({...afterReq, frame: sealed.seal(afterReq, {...afterReq, seg: true, payload: {}})});
    const replies = new Map();
    for (let index = 0; index < 2; index++) {
      const frame = JSON.parse((await io.receive()).toString());
      replies.set(frame.id, sealed.open(frame, frame.frame));
    }
    assert.equal(replies.get(hugeReq.id).error.code, 'PAYLOAD_TOO_LARGE');
    assert.deepEqual(replies.get(afterReq.id).payload, {ping: 'pong', path: 'sessions.list'});
  } finally {
    socket.destroy();
    await direct.close();
  }
});
