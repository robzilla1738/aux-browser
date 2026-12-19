// Pairing a device that is not on the Mac's network: the listener's handshake carried by the relay instead
// (direct-runtime.ts openRelayPeer). The Mac here is the daemon's own custody and runtime with a real invitation; the
// device is the handshake from its side; the relay is whatever stands between them, honest or not.
import assert from 'node:assert/strict';
import {createCipheriv, createECDH, decapsulate, generateKeyPairSync, hkdfSync, randomBytes, randomUUID} from 'node:crypto';
import net from 'node:net';
import {test} from 'node:test';

const remote = file => import(new URL(`../src/remote/${file}`, import.meta.url).href);
const {remoteCustody} = await remote('custody.ts'), {createDirectRuntime, RELAY_PAIRING_HELLOS} = await remote('direct-runtime.ts');
const {confirmation, deriveHandshakeKeys, newIdentity, SealedSession, verifyConfirmation} = await remote('sealed-session.ts');

const ACCOUNT = 3, RELAY_HOST = randomUUID();
const ecdh = scalar => {
  const pair = createECDH('prime256v1');
  if (scalar) pair.setPrivateKey(scalar);
  else pair.generateKeys();
  return pair;
};
const until = async (check, what) => {
  for (let tries = 0; tries < 300; tries++) {
    const found = check();
    if (found) return found;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw Error(`timed out waiting for ${what}`);
};

/** A Mac with an open invitation: its listener on loopback, no private address to offer and nothing advertised. `signIns`:
 * the service's side of the account's sign-in requests; `email`: the account's; `scope`: the pairing scope as it is now. */
async function mac(t, {signIns, email, scope = () => 'scope'} = {}) {
  const items = new Map(), calls = [], previews = [];
  const custody = remoteCustody({read: key => items.get(key), save: (key, value) => items.set(key, value), clear: key => items.delete(key)});
  const runtime = createDirectRuntime({custody, name: 'Studio', pairingScope: scope, allowedAccount: () => true,
    call: async (accountId, path, input) => (calls.push([accountId, path, input]), {ok: true}), openLocal: () => { throw new Error('not used'); }, log: () => {},
    openPreview: (accountId, chatId, previewId) => {
      const listeners = [];
      previews.push([accountId, chatId, previewId]);
      queueMicrotask(() => listeners.forEach(listener => listener(JSON.stringify({op: 'ready'}))));
      return {send: () => {}, close: () => {}, onMessage: listener => listeners.push(listener), onClose: () => {}};
    },
    listen: {address: '127.0.0.1', port: 0, addresses: () => [], advertise: false}, ...signIns ? {signIns} : {}});
  t.after(() => runtime.stop());
  const {url} = await runtime.invite(ACCOUNT, RELAY_HOST, email), link = new URL(url).searchParams;
  return {custody, runtime, calls, previews, link, identity: custody.identity(), secret: Buffer.from(link.get('s'), 'base64url')};
}

/** One relay channel onto the Mac. `relay` may change what it carries: `toMac(text, index)` and `toDevice(text, index)`
 * return what is delivered. */
function channel(runtime, relay = {}, accountId = ACCOUNT) {
  const got = [];
  let closed = false, sent = 0, received = 0;
  const peer = runtime.openRelayPeer(accountId, text => got.push(relay.toDevice?.(text, received++) ?? text), () => { closed = true; });
  return {got, get closed() { return closed; }, send: text => peer.receive(relay.toMac?.(text, sent++) ?? text), raw: text => peer.receive(text), close: () => peer.close(),
    next: index => until(() => got[index] ?? (closed ? 'closed' : undefined), `frame ${index}`), ended: () => until(() => closed, 'the Mac to end the channel')};
}

/** The device's side of a pairing over one channel, as far as its proof. */
async function prove(mac, wire, {device = newIdentity(randomUUID()), secret = mac.secret, macKey = mac.identity.publicKey, name = 'Hosted assistant', kem = true} = {}) {
  const ephemeral = ecdh(), kemPair = kem ? generateKeyPairSync('ml-kem-768') : undefined;
  const hello = JSON.stringify({type: 'hello', v: 2, mode: 'pair', accountId: ACCOUNT, deviceId: device.id, phoneName: name, phonePub: device.publicKey.toString('base64url'),
    ephPub: ephemeral.getPublicKey().toString('base64url'), nonce: randomBytes(16).toString('base64url'),
    ...kemPair ? {kemPub: kemPair.publicKey.export({format: 'raw-public'}).toString('base64url')} : {}});
  wire.send(hello);
  const hostHello = await wire.next(0);
  if (hostHello === 'closed') return {device, refused: true};
  // As the phone and the CLI do: hybrid when the Mac's hello carries a ciphertext, P-256 only (an older Mac's answer) when not.
  const {ephPub, kemCt} = JSON.parse(hostHello);
  const kemShared = kemCt === undefined ? undefined : decapsulate(kemPair.privateKey, Buffer.from(kemCt, 'base64url'));
  const keys = deriveHandshakeKeys(ephemeral.computeSecret(Buffer.from(ephPub, 'base64url')), ecdh(device.privateKey).computeSecret(macKey),
    Buffer.from(hello), Buffer.from(hostHello), secret, kemShared);
  const auth = JSON.stringify({type: 'auth', proof: confirmation(keys, 'client').toString('base64url')});
  wire.send(auth);
  return {device, keys, hello, auth};
}

test('a device with the invitation pairs through the relay once the person allows it on the Mac, then runs a sealed call', async t => {
  const studio = await mac(t), wire = channel(studio.runtime);
  // The link a Mac with no private address shows: nothing to dial, and the relay host to ask for.
  assert.deepEqual([studio.link.get('h'), studio.link.get('rh'), studio.link.get('v'), studio.secret.length], [null, RELAY_HOST, '2', 32]);
  const {device, keys} = await prove(studio, wire);
  // The proof is good, so the person is asked; nothing is kept and no welcome goes out until they answer.
  const asked = await until(() => studio.runtime.pairing(ACCOUNT), 'the approval prompt');
  // The prompt is told the device came through the relay: it may be on another network.
  assert.deepEqual([asked, studio.custody.list(ACCOUNT, 'scope'), wire.got.length], [{deviceId: device.id, name: 'Hosted assistant', route: 'relay'}, [], 1]);
  assert.equal(studio.runtime.respond(ACCOUNT, device.id, true), true);
  const welcome = JSON.parse(await wire.next(1));
  assert.equal(verifyConfirmation(keys, 'host', Buffer.from(welcome.proof, 'base64url')), true);
  assert.deepEqual(studio.custody.list(ACCOUNT, 'scope').map(kept => [kept.id, kept.name]), [[device.id, 'Hosted assistant']]);

  const sealed = new SealedSession({hostId: studio.identity.id, deviceId: device.id, accountId: ACCOUNT}, keys.clientToHost, keys.hostToClient, 'client');
  const header = {ch: 'rpc', id: 'r1', dir: 'req', path: 'sessions.list'};
  wire.send(JSON.stringify({...header, frame: sealed.seal(header, {...header, payload: {accountId: 0}})}));
  const reply = JSON.parse(await wire.next(2));
  assert.deepEqual(sealed.open(reply, reply.frame), {ch: 'rpc', id: 'r1', dir: 'res', path: 'sessions.list', payload: {ok: true}});
  assert.deepEqual(studio.calls, [[ACCOUNT, 'sessions.list', {accountId: ACCOUNT}]]);

  // A paired relay channel carries development previews with the same capability as the private listener.
  const previewId = 'a'.repeat(32), streamHeader = {ch: 'ws', id: 'p1', dir: 'open', path: `/sessions/chat/previews/${previewId}`};
  wire.send(JSON.stringify({...streamHeader, frame: sealed.seal(streamHeader, streamHeader)}));
  const opened = JSON.parse(await wire.next(3));
  assert.equal(sealed.open(opened, opened.frame).payload.op, 'ready');
  assert.deepEqual(studio.previews, [[ACCOUNT, 'chat', previewId]]);

  // The invitation worked once: the same device, or another, gets nothing more from it.
  const again = channel(studio.runtime);
  assert.equal((await prove(studio, again)).refused, true);
  assert.equal(studio.runtime.pairing(ACCOUNT), undefined);
});

test('a wrong secret, a declined request and an expired invitation admit nobody, and only a good proof asks the person', async t => {
  const studio = await mac(t);
  const wrong = channel(studio.runtime);
  await prove(studio, wrong, {secret: randomBytes(32)});
  await wrong.ended();
  assert.deepEqual([studio.runtime.pairing(ACCOUNT), wrong.got.length], [undefined, 1]);
  // A device that pins another Mac's key (a link changed on its way) proves nothing to this one.
  const other = channel(studio.runtime);
  await prove(studio, other, {macKey: newIdentity('other-mac').publicKey});
  await other.ended();
  assert.equal(studio.runtime.pairing(ACCOUNT), undefined);

  const declined = channel(studio.runtime), {device} = await prove(studio, declined);
  await until(() => studio.runtime.pairing(ACCOUNT), 'the approval prompt');
  assert.equal(studio.runtime.respond(ACCOUNT, device.id, false), true);
  await declined.ended();
  assert.deepEqual([studio.custody.list(ACCOUNT, 'scope'), declined.got.length], [[], 1]);

  // A device whose channel closes while the person is asked is no longer asked about, and the next invitation's device may ask.
  const invitation = async () => Buffer.from(new URL((await studio.runtime.invite(ACCOUNT, RELAY_HOST)).url).searchParams.get('s'), 'base64url');
  const gaveUp = channel(studio.runtime);
  await prove(studio, gaveUp, {secret: await invitation()});
  await until(() => studio.runtime.pairing(ACCOUNT), 'the approval prompt');
  gaveUp.close();
  await until(() => studio.runtime.pairing(ACCOUNT) === undefined, 'the prompt to go');
  const next = channel(studio.runtime), {device: nextDevice} = await prove(studio, next, {secret: await invitation()});
  assert.equal((await until(() => studio.runtime.pairing(ACCOUNT), 'the next prompt')).deviceId, nextDevice.id);

  // Ten minutes on, a fresh invitation has lapsed: its holder is refused at the hello and the person hears nothing.
  const lapsed = await mac(t);
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  t.mock.timers.tick(10 * 60_000 + 1);
  const late = channel(lapsed.runtime);
  assert.equal((await prove(lapsed, late)).refused, true);
  assert.equal(lapsed.runtime.pairing(ACCOUNT), undefined);
});

test('a hybrid pairing through the relay is bound to both ML-KEM fields: stripped, replaced or altered, the person is never asked', async t => {
  const studio = await mac(t), wire = channel(studio.runtime), {device, keys} = await prove(studio, wire, {kem: true});
  assert.equal(Buffer.from(JSON.parse(wire.got[0]).kemCt, 'base64url').length, 1088);
  await until(() => studio.runtime.pairing(ACCOUNT), 'the approval prompt');
  studio.runtime.respond(ACCOUNT, device.id, true);
  assert.equal(verifyConfirmation(keys, 'host', Buffer.from(JSON.parse(await wire.next(1)).proof, 'base64url')), true);

  const edit = (text, change) => JSON.stringify(change(JSON.parse(text)));
  const flip = text => { const bytes = Buffer.from(text, 'base64url'); bytes[0] ^= 1; return bytes.toString('base64url'); };
  const tampering = {
    // A relay forcing the P-256-only answer an older Mac gives: this Mac requires the hybrid exchange, so it answers nothing.
    'the device\'s ML-KEM key stripped': {toMac: (text, index) => index === 0 ? edit(text, ({kemPub: _kemPub, ...hello}) => hello) : text},
    'the device\'s ML-KEM key replaced': {toMac: (text, index) => index === 0 ? edit(text, hello => ({...hello,
      kemPub: generateKeyPairSync('ml-kem-768').publicKey.export({format: 'raw-public'}).toString('base64url')})) : text},
    'the Mac\'s ML-KEM ciphertext stripped': {toDevice: (text, index) => index === 0 ? edit(text, ({kemCt: _kemCt, ...hello}) => hello) : text},
    'the Mac\'s ML-KEM ciphertext altered': {toDevice: (text, index) => index === 0 ? edit(text, hello => ({...hello, kemCt: flip(hello.kemCt)})) : text},
  };
  for (const [what, relay] of Object.entries(tampering)) {
    const next = await mac(t), tampered = channel(next.runtime, relay);
    await prove(next, tampered, {kem: true});
    await tampered.ended();
    const answered = what === 'the device\'s ML-KEM key stripped' ? 0 : 1;
    assert.deepEqual([next.runtime.pairing(ACCOUNT), next.custody.list(ACCOUNT, 'scope'), tampered.got.length], [undefined, [], answered], what);
  }
  // A malformed key fails the hello itself: the Mac answers nothing.
  const malformed = await mac(t), short = channel(malformed.runtime, {toMac: (text, index) => index === 0 ? edit(text, hello => ({...hello, kemPub: hello.kemPub.slice(4)})) : text});
  assert.equal((await prove(malformed, short, {kem: true})).refused, true);
});

test('a relay that alters, replays or reorders a pairing frame is detected: the person is never asked', async t => {
  const edit = (text, change) => JSON.stringify(change(JSON.parse(text)));
  const attacker = newIdentity(randomUUID());
  const tampering = {
    'the device\'s name': {toMac: (text, index) => index === 0 ? edit(text, hello => ({...hello, phoneName: 'Relay'})) : text},
    'the device\'s key, for one of the relay\'s': {toMac: (text, index) => index === 0 ? edit(text, hello => ({...hello, deviceId: attacker.id, phonePub: attacker.publicKey.toString('base64url')})) : text},
    'the device\'s session key': {toMac: (text, index) => index === 0 ? edit(text, hello => ({...hello, ephPub: ecdh().getPublicKey().toString('base64url')})) : text},
    'the Mac\'s session key': {toDevice: (text, index) => index === 0 ? edit(text, hello => ({...hello, ephPub: ecdh().getPublicKey().toString('base64url')})) : text},
    'the Mac\'s nonce': {toDevice: (text, index) => index === 0 ? edit(text, hello => ({...hello, nonce: randomBytes(16).toString('base64url')})) : text},
    'the proof': {toMac: (text, index) => index === 1 ? edit(text, auth => ({...auth, proof: randomBytes(32).toString('base64url')})) : text},
  };
  for (const [what, relay] of Object.entries(tampering)) {
    const studio = await mac(t), wire = channel(studio.runtime, relay);
    await prove(studio, wire);
    await wire.ended();
    assert.deepEqual([studio.runtime.pairing(ACCOUNT), studio.custody.list(ACCOUNT, 'scope'), wire.got.length], [undefined, [], 1], what);
  }

  // Replayed: the relay holds back a device's good proof and plays its hello and that proof into a channel of its own.
  // The Mac's hello there is new, so the proof is for another transcript.
  const studio = await mac(t), held = [];
  const honest = channel(studio.runtime, {toMac: (text, index) => index === 1 ? (held.push(text), '{"type":"noop"}') : text});
  const {hello} = await prove(studio, honest);
  const replay = channel(studio.runtime);
  replay.raw(hello);
  assert.notEqual(await replay.next(0), honest.got[0]);
  replay.raw(held[0]);
  await replay.ended();
  assert.deepEqual([studio.runtime.pairing(ACCOUNT), studio.custody.list(ACCOUNT, 'scope')], [undefined, []]);

  // Reordered: the proof ahead of the hello.
  const next = await mac(t), swapped = channel(next.runtime);
  swapped.raw(held[0]);
  await swapped.ended();
  assert.deepEqual([swapped.got, next.runtime.pairing(ACCOUNT)], [[], undefined]);

  // And the device checks the Mac: a welcome the relay made up or changed does not verify.
  const last = await mac(t), wire = channel(last.runtime), {device, keys} = await prove(last, wire);
  await until(() => last.runtime.pairing(ACCOUNT), 'the approval prompt');
  last.runtime.respond(ACCOUNT, device.id, true);
  const welcome = JSON.parse(await wire.next(1));
  assert.equal(verifyConfirmation(keys, 'host', Buffer.from(welcome.proof, 'base64url')), true);
  assert.equal(verifyConfirmation(keys, 'host', randomBytes(32)), false);
  assert.equal(verifyConfirmation({...keys, confirm: randomBytes(32)}, 'host', Buffer.from(welcome.proof, 'base64url')), false);
});

test('an account session without the invitation gets no prompt, nothing to use, and a bounded number of tries', async t => {
  // No invitation open: a pairing hello ends the channel and the Mac says nothing.
  const items = new Map();
  const closedMac = createDirectRuntime({custody: remoteCustody({read: key => items.get(key), save: (key, value) => items.set(key, value), clear: key => items.delete(key)}),
    name: 'Studio', pairingScope: () => 'scope', allowedAccount: () => true, call: async () => ({ok: true}), openLocal: () => { throw new Error('not used'); }, log: () => {}});
  const cold = channel(closedMac), stranger = newIdentity(randomUUID());
  const hello = (accountId = ACCOUNT) => JSON.stringify({type: 'hello', v: 2, mode: 'pair', accountId, deviceId: stranger.id, phoneName: 'Stranger', phonePub: stranger.publicKey.toString('base64url'),
    ephPub: ecdh().getPublicKey().toString('base64url'), nonce: randomBytes(16).toString('base64url'),
    kemPub: generateKeyPairSync('ml-kem-768').publicKey.export({format: 'raw-public'}).toString('base64url')});
  cold.raw(hello());
  await cold.ended();
  assert.deepEqual([cold.got, closedMac.pairing(ACCOUNT)], [[], undefined]);

  // An invitation open for one account is not open to a link of another, or to a hello that names another.
  const shared = await mac(t);
  for (const [linkAccount, claimed] of [[4, ACCOUNT], [4, 4], [ACCOUNT, 4]]) {
    const wire = channel(shared.runtime, {}, linkAccount);
    wire.raw(hello(claimed));
    await wire.ended();
    assert.deepEqual([wire.got, shared.runtime.pairing(ACCOUNT), shared.runtime.pairing(4)], [[], undefined, undefined], `link ${linkAccount}, hello ${claimed}`);
  }
  const studio = await mac(t);

  // With one open, each try without its secret gets the Mac's hello (a fresh key and nonce, nothing kept) and ends at the
  // proof. The Mac takes only so many pairing hellos for one invitation through the relay; then it stops answering them.
  const answered = [];
  for (let attempt = 0; attempt < RELAY_PAIRING_HELLOS + 2; attempt++) {
    const wire = channel(studio.runtime);
    wire.raw(hello());
    const first = await wire.next(0);
    answered.push(first !== 'closed');
    if (first === 'closed') continue;
    assert.deepEqual(Object.keys(JSON.parse(first)).sort(), ['deviceId', 'ephPub', 'hostId', 'kemCt', 'nonce', 'type', 'v']);
    wire.raw(JSON.stringify({type: 'auth', proof: randomBytes(32).toString('base64url')}));
    await wire.ended();
    assert.equal(wire.got.length, 1);
  }
  assert.deepEqual(answered, [...Array(RELAY_PAIRING_HELLOS).fill(true), false, false]);
  assert.deepEqual([studio.runtime.pairing(ACCOUNT), studio.custody.list(ACCOUNT, 'scope'), studio.calls], [undefined, [], []]);
  // By then even the invitation's holder is refused through the relay: the person opens a new one.
  assert.equal((await prove(studio, channel(studio.runtime))).refused, true);
  const fresh = await studio.runtime.invite(ACCOUNT, RELAY_HOST), wire = channel(studio.runtime);
  const {device} = await prove({...studio, secret: Buffer.from(new URL(fresh.url).searchParams.get('s'), 'base64url')}, wire);
  assert.deepEqual(await until(() => studio.runtime.pairing(ACCOUNT), 'the approval prompt'), {deviceId: device.id, name: 'Hosted assistant', route: 'relay'});
});

test('the same pairing over the Mac\'s own listener is reported as coming from its network', async t => {
  const studio = await mac(t), socket = net.connect(Number(studio.link.get('p')), '127.0.0.1');
  t.after(() => socket.destroy());
  await new Promise(resolve => socket.once('connect', resolve));
  // The listener's frames: four bytes of length, then the text the relay would carry as it is.
  const got = [];
  let buffered = Buffer.alloc(0);
  socket.on('data', chunk => {
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32BE(0)) {
      const length = buffered.readUInt32BE(0);
      got.push(buffered.subarray(4, 4 + length).toString('utf8'));
      buffered = buffered.subarray(4 + length);
    }
  });
  const wire = {send(text) { const bytes = Buffer.from(text), head = Buffer.alloc(4); head.writeUInt32BE(bytes.length); socket.write(Buffer.concat([head, bytes])); }, next: index => until(() => got[index], `frame ${index}`)};
  const {device} = await prove(studio, wire, {name: 'Kitchen phone'});
  assert.deepEqual(await until(() => studio.runtime.pairing(ACCOUNT), 'the approval prompt'), {deviceId: device.id, name: 'Kitchen phone', route: 'network'});
  assert.equal(studio.runtime.respond(ACCOUNT, device.id, false), true);
});

/** The phone's sealed sign-in request for this Mac's invitation (pairing-sign-in.ts), as the phone makes it. */
function sealSignIn({secret, identity}, device, k = randomBytes(32)) {
  const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', Buffer.from(hkdfSync('sha256', secret, 'aux-pairing-sign-in', identity.id, 32)), nonce);
  cipher.setAAD(Buffer.from('aux-pairing-sign-in v1'));
  const body = JSON.stringify({v: 1, k: k.toString('base64url'), deviceId: device.id, phonePub: device.publicKey.toString('base64url'), name: 'Aux on iPhone'});
  return Buffer.concat([nonce, cipher.update(body), cipher.final(), cipher.getAuthTag()]).toString('base64url');
}
/** The service: the account's pending requests, and each decision taken on one, which it then stops listing. */
function service() {
  const state = {requests: [], asked: 0, decided: []};
  state.signIns = {
    pending: async () => (state.asked++, state.requests),
    decide: async (accountId, requestId, proof, allow) => {
      state.decided.push([accountId, requestId, proof, allow]);
      state.requests = state.requests.filter(request => request.requestId !== requestId);
    },
  };
  return state;
}
const turn = () => new Promise(resolve => setImmediate(resolve));

test('a phone that scanned the invitation signs in with one Allow, then only it pairs, without a second prompt', async t => {
  const cloud = service(), studio = await mac(t, {signIns: cloud.signIns, email: 'person@example.com'});
  assert.equal(studio.link.get('e'), 'person@example.com');
  const device = newIdentity(randomUUID()), k = randomBytes(32), requestId = randomUUID();
  // A plain request (an older phone, or the CLI) and one sealed for another invitation are not this dialog's.
  const other = sealSignIn({...studio, secret: randomBytes(32)}, device);
  cloud.requests = [{requestId: randomUUID(), deviceName: 'CLI'}, {requestId: randomUUID(), sealed: other}, {requestId, deviceName: 'iPhone', sealed: sealSignIn(studio, device, k)}];
  // Asked without waiting on the service: the first answer is what was last read, and the read follows in the background.
  assert.equal(studio.runtime.pairing(ACCOUNT), undefined);
  assert.deepEqual(await until(() => studio.runtime.pairing(ACCOUNT), 'the sign-in request'), {requestId, deviceId: device.id, name: 'Aux on iPhone', route: 'account', signIn: true});
  assert.deepEqual([studio.runtime.offering(ACCOUNT, cloud.requests[2].sealed), studio.runtime.offering(ACCOUNT, other)], [true, false]);
  // The dialog asks every second; the service is asked at most every two.
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  studio.runtime.pairing(ACCOUNT);
  await turn();
  assert.equal(cloud.asked, 1);
  t.mock.timers.tick(2_000);
  studio.runtime.pairing(ACCOUNT);
  await turn();
  assert.equal(cloud.asked, 2);

  // Allow answers the request the dialog showed, by its id, with the proof inside it; nothing else is answered.
  assert.equal(await studio.runtime.respondSignIn(ACCOUNT, randomUUID(), device.id, true), false);
  assert.equal(await studio.runtime.respondSignIn(ACCOUNT, requestId, device.id, true), true);
  assert.deepEqual([cloud.decided, studio.runtime.pairing(ACCOUNT)], [[[ACCOUNT, requestId, k.toString('base64url'), true]], undefined]);
  // From then on the invitation takes that phone's hello only: a look-alike under its id, or another device, is refused at
  // the hello and the person is not asked.
  for (const lookalike of [newIdentity(device.id), newIdentity(randomUUID())]) {
    assert.equal((await prove(studio, channel(studio.runtime), {device: lookalike})).refused, true);
    assert.equal(studio.runtime.pairing(ACCOUNT), undefined);
  }
  // Signed in, the phone pairs with the same invitation, and the Mac admits it as allowed.
  const wire = channel(studio.runtime), {keys} = await prove(studio, wire, {device, name: 'Aux on iPhone'});
  const welcome = JSON.parse(await wire.next(1));
  assert.equal(verifyConfirmation(keys, 'host', Buffer.from(welcome.proof, 'base64url')), true);
  assert.deepEqual([studio.runtime.pairing(ACCOUNT), studio.custody.list(ACCOUNT, 'scope').map(kept => [kept.id, kept.name])], [undefined, [[device.id, 'Aux on iPhone']]]);
});

test('a pairing code that more than one device signs in with is refused: both requests are denied and nobody pairs', async t => {
  const cloud = service(), studio = await mac(t, {signIns: cloud.signIns});
  // Someone else who saw the code seals a request under the phone's own id and key, with a proof of their own.
  const device = newIdentity(randomUUID()), first = randomUUID(), second = randomUUID();
  cloud.requests = [{requestId: first, sealed: sealSignIn(studio, device)}, {requestId: second, sealed: sealSignIn(studio, device)}];
  assert.deepEqual(await until(() => studio.runtime.pairing(ACCOUNT), 'the refusal'), {route: 'account', conflict: true});
  await until(() => cloud.decided.length === 2, 'both denials');
  assert.deepEqual(cloud.decided.map(([, id, , allow]) => [id, allow]).sort(), [[first, false], [second, false]].sort());
  assert.equal(await studio.runtime.respondSignIn(ACCOUNT, first, device.id, true), false);
  assert.equal((await prove(studio, channel(studio.runtime), {device})).refused, true);
  assert.deepEqual(studio.custody.list(ACCOUNT, 'scope'), []);
});

test('the same phone sending its request again (a second scan with the same proof) is one request: the invitation stays open', async t => {
  const cloud = service(), studio = await mac(t, {signIns: cloud.signIns});
  const device = newIdentity(randomUUID()), k = randomBytes(32), first = randomUUID(), again = randomUUID();
  cloud.requests = [{requestId: first, sealed: sealSignIn(studio, device, k)}, {requestId: again, sealed: sealSignIn(studio, device, k)}];
  const asked = await until(() => studio.runtime.pairing(ACCOUNT), 'the sign-in request');
  assert.deepEqual([asked.requestId, asked.signIn, asked.conflict], [again, true, undefined], 'the newest of the two, no refusal');
  assert.equal(await studio.runtime.respondSignIn(ACCOUNT, again, device.id, true), true);
  assert.deepEqual(cloud.decided.map(([, id, , allow]) => [id, allow]), [[again, true]]);
});

test('declined, or with the pairing scope changed since Allow, the phone is asked about as any device is; that prompt never waits on the service', async t => {
  const declining = service(), studio = await mac(t, {signIns: declining.signIns});
  const device = newIdentity(randomUUID()), k = randomBytes(32), requestId = randomUUID();
  declining.requests = [{requestId, sealed: sealSignIn(studio, device, k)}];
  await until(() => studio.runtime.pairing(ACCOUNT), 'the sign-in request');
  assert.equal(await studio.runtime.respondSignIn(ACCOUNT, requestId, device.id, false), true);
  assert.deepEqual(declining.decided, [[ACCOUNT, requestId, k.toString('base64url'), false]]);
  await prove(studio, channel(studio.runtime), {device});
  assert.deepEqual(await until(() => studio.runtime.pairing(ACCOUNT), 'the approval prompt'), {deviceId: device.id, name: 'Hosted assistant', route: 'relay'});
  studio.runtime.respond(ACCOUNT, device.id, false);

  let scope = 'scope';
  const allowing = service(), moved = await mac(t, {signIns: allowing.signIns, scope: () => scope});
  const allowed = randomUUID();
  allowing.requests = [{requestId: allowed, sealed: sealSignIn(moved, device)}];
  await until(() => moved.runtime.pairing(ACCOUNT), 'the sign-in request');
  assert.equal(await moved.runtime.respondSignIn(ACCOUNT, allowed, device.id, true), true);
  // The account was signed in again, say: the answer was for the scope it had then.
  scope = 'scope-2';
  allowing.signIns.pending = () => new Promise(() => {});
  await prove(moved, channel(moved.runtime), {device});
  assert.deepEqual(await until(() => moved.runtime.pairing(ACCOUNT), 'the approval prompt'), {deviceId: device.id, name: 'Hosted assistant', route: 'relay'});
  assert.deepEqual(moved.custody.list(ACCOUNT, 'scope-2'), []);
});

test('an invitation made for the device the person allowed by its code admits that device alone, without a prompt', async t => {
  const studio = await mac(t), device = newIdentity(randomUUID());
  const {url} = await studio.runtime.inviteDevice(ACCOUNT, RELAY_HOST, {deviceId: device.id, publicKey: device.publicKey});
  const made = {...studio, secret: Buffer.from(new URL(url).searchParams.get('s'), 'base64url')};
  // A look-alike under the device's id, holding the invitation's secret but not the device's key, fails its proof: the person
  // is not asked and nothing is kept.
  const lookalike = channel(studio.runtime);
  await prove(made, lookalike, {device: newIdentity(device.id)});
  await lookalike.ended();
  assert.deepEqual([studio.runtime.pairing(ACCOUNT), studio.custody.list(ACCOUNT, 'scope')], [undefined, []]);
  const wire = channel(studio.runtime), {keys} = await prove(made, wire, {device, name: 'Grok Bot'});
  const welcome = JSON.parse(await wire.next(1));
  assert.equal(verifyConfirmation(keys, 'host', Buffer.from(welcome.proof, 'base64url')), true);
  assert.deepEqual([studio.runtime.pairing(ACCOUNT), studio.custody.list(ACCOUNT, 'scope').map(kept => [kept.id, kept.name])], [undefined, [[device.id, 'Grok Bot']]]);
  // Without the account's pairing scope there is no invitation to make for it.
  const signedOut = await mac(t, {scope: () => undefined});
  await assert.rejects(signedOut.runtime.inviteDevice(ACCOUNT, RELAY_HOST, {deviceId: device.id, publicKey: device.publicKey}), /Sign in to Aux on this Mac/);
});

test('a device\'s invitation and the pairing dialog\'s stand apart: neither opening nor closing one ends the other', async t => {
  const studio = await mac(t), cli = newIdentity(randomUUID()), phone = newIdentity(randomUUID());
  const own = await studio.runtime.inviteDevice(ACCOUNT, RELAY_HOST, {deviceId: cli.id, publicKey: cli.publicKey});
  const forCli = {...studio, secret: Buffer.from(new URL(own.url).searchParams.get('s'), 'base64url')};
  // The dialog's invitation, shown before the CLI's was made, still pairs a phone, with the person asked as usual.
  const phoneWire = channel(studio.runtime);
  await prove(studio, phoneWire, {device: phone, name: 'Kitchen phone'});
  assert.deepEqual(await until(() => studio.runtime.pairing(ACCOUNT), 'the prompt'), {deviceId: phone.id, name: 'Kitchen phone', route: 'relay'});
  assert.equal(studio.runtime.respond(ACCOUNT, phone.id, true), true);
  await phoneWire.next(1);
  // Pair phone pressed again, and the dialog closed: the CLI's invitation is still there, and admits it without a prompt.
  await studio.runtime.invite(ACCOUNT, RELAY_HOST);
  studio.runtime.closeInvitation(ACCOUNT);
  const wire = channel(studio.runtime), {keys} = await prove(forCli, wire, {device: cli, name: 'Grok Bot'});
  assert.equal(verifyConfirmation(keys, 'host', Buffer.from(JSON.parse(await wire.next(1)).proof, 'base64url')), true);
  assert.deepEqual(studio.custody.list(ACCOUNT, 'scope').map(kept => kept.name).sort(), ['Grok Bot', 'Kitchen phone']);
  // Its own close ends it, and nothing else.
  const later = newIdentity(randomUUID()), again = await studio.runtime.inviteDevice(ACCOUNT, RELAY_HOST, {deviceId: later.id, publicKey: later.publicKey});
  again.close();
  assert.equal((await prove({...studio, secret: Buffer.from(new URL(again.url).searchParams.get('s'), 'base64url')}, channel(studio.runtime), {device: later})).refused, true);
});
