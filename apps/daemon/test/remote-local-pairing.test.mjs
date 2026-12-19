// Pairing with this Mac alone, with no Aux account (direct-runtime.ts `localScope`): the same invitation, handshake and
// approval as an account pairing, under its own scope, on the private network only. The Mac here is signed out: it has no
// account scope at all.
import assert from 'node:assert/strict';
import {createECDH, decapsulate, generateKeyPairSync, randomBytes, randomUUID} from 'node:crypto';
import net from 'node:net';
import {test} from 'node:test';

const remote = file => import(new URL(`../src/remote/${file}`, import.meta.url).href);
const {remoteCustody} = await remote('custody.ts'), {createDirectRuntime} = await remote('direct-runtime.ts');
const {confirmation, deriveHandshakeKeys, newIdentity, SealedSession, verifyConfirmation} = await remote('sealed-session.ts');

const ACCOUNT = 2, LOCAL = '["local","incarnation","fingerprint"]';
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

/** A signed-out Mac switched on: no account scope, only the local one, its listener on loopback. */
async function signedOutMac(t) {
  const items = new Map(), calls = [];
  const custody = remoteCustody({read: key => items.get(key), save: (key, value) => items.set(key, value), clear: key => items.delete(key)});
  const runtime = createDirectRuntime({custody, name: 'Studio', pairingScope: () => undefined, localScope: () => LOCAL, authorizedScope: () => undefined,
    allowedAccount: () => true, call: async (accountId, path, input) => (calls.push([accountId, path, input]), {ok: true}),
    openLocal: () => { throw new Error('not used'); }, log: () => {},
    listen: {address: '127.0.0.1', port: 0, addresses: () => ['127.0.0.1'], advertise: false}});
  t.after(() => runtime.stop());
  const {url} = await runtime.invite(ACCOUNT), link = new URL(url).searchParams;
  return {custody, runtime, calls, link, identity: custody.identity(), secret: Buffer.from(link.get('s'), 'base64url'), port: Number(link.get('p'))};
}

function tcp(port) {
  const socket = net.connect(port, '127.0.0.1');
  let buffered = Buffer.alloc(0), closed = false;
  const got = [];
  socket.on('data', chunk => {
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32BE(0)) {
      got.push(buffered.subarray(4, 4 + buffered.readUInt32BE(0)).toString());
      buffered = buffered.subarray(4 + buffered.readUInt32BE(0));
    }
  });
  socket.on('close', () => { closed = true; });
  socket.on('error', () => {});
  return {send(text) { const bytes = Buffer.from(text), header = Buffer.alloc(4); header.writeUInt32BE(bytes.length); socket.write(Buffer.concat([header, bytes])); },
    next: index => until(() => got[index] ?? (closed ? 'closed' : undefined), `frame ${index}`), close: () => socket.destroy()};
}

/** A device's handshake: `secret` pairs, none resumes; `scope` is what its hello says (null: none, an account pairing). */
async function handshake(mac, wire, {device, secret, scope = 'local'}) {
  const ephemeral = ecdh(), kem = generateKeyPairSync('ml-kem-768');
  const hello = JSON.stringify({type: 'hello', v: 2, mode: secret ? 'pair' : 'resume', ...scope ? {scope} : {}, accountId: ACCOUNT, deviceId: device.id,
    phoneName: 'Pocket', phonePub: device.publicKey.toString('base64url'), ephPub: ephemeral.getPublicKey().toString('base64url'), nonce: randomBytes(16).toString('base64url'),
    kemPub: kem.publicKey.export({format: 'raw-public'}).toString('base64url')});
  wire.send(hello);
  const hostHello = await wire.next(0);
  if (hostHello === 'closed' || JSON.parse(hostHello).type === 'reject') return {refused: hostHello};
  const keys = deriveHandshakeKeys(ephemeral.computeSecret(Buffer.from(JSON.parse(hostHello).ephPub, 'base64url')), ecdh(device.privateKey).computeSecret(mac.identity.publicKey),
    Buffer.from(hello), Buffer.from(hostHello), secret, decapsulate(kem.privateKey, Buffer.from(JSON.parse(hostHello).kemCt, 'base64url')));
  wire.send(JSON.stringify({type: 'auth', proof: confirmation(keys, 'client').toString('base64url')}));
  return {keys};
}

test('a signed-out Mac pairs a device with itself alone over its network, once the person allows it, and serves its calls', async t => {
  const studio = await signedOutMac(t), device = newIdentity(randomUUID());
  // The link names no relay host and no email: there is no account to reach the Mac through.
  assert.deepEqual([studio.link.get('rh'), studio.link.get('e'), studio.link.get('h')], [null, null, '127.0.0.1']);
  const pairing = tcp(studio.port), {keys} = await handshake(studio, pairing, {device, secret: studio.secret});
  assert.deepEqual(await until(() => studio.runtime.pairing(ACCOUNT), 'the prompt'), {deviceId: device.id, name: 'Pocket', route: 'network', local: true});
  assert.equal(studio.runtime.respond(ACCOUNT, device.id, true), true);
  assert.equal(verifyConfirmation(keys, 'host', Buffer.from(JSON.parse(await pairing.next(1)).proof, 'base64url')), true);
  pairing.close();
  assert.deepEqual(studio.runtime.devices(ACCOUNT).map(each => [each.id, each.local]), [[device.id, true]]);
  assert.deepEqual(studio.custody.list(ACCOUNT, LOCAL).map(each => each.id), [device.id]);

  // It resumes as a local pairing and its calls run as the account slot, with no account user.
  const resumed = tcp(studio.port), session = await handshake(studio, resumed, {device});
  JSON.parse(await resumed.next(1));
  const sealed = new SealedSession({hostId: studio.identity.id, deviceId: device.id, accountId: ACCOUNT}, session.keys.clientToHost, session.keys.hostToClient, 'client');
  const header = {ch: 'rpc', id: 'r1', dir: 'req', path: 'sessions.list'};
  resumed.send(JSON.stringify({...header, frame: sealed.seal(header, {...header, payload: {}})}));
  const reply = JSON.parse(await resumed.next(2));
  assert.deepEqual(sealed.open(reply, reply.frame).payload, {ok: true});
  assert.deepEqual(studio.calls, [[ACCOUNT, 'sessions.list', {accountId: ACCOUNT}]]);
  resumed.close();

  // The same device resuming as an account pairing holds nothing here, and one never paired is refused either way.
  for (const [who, scope] of [[device, null], [newIdentity(randomUUID()), 'local']]) {
    const wire = tcp(studio.port);
    assert.deepEqual(JSON.parse((await handshake(studio, wire, {device: who, scope})).refused), {type: 'reject', v: 2, reason: 'not paired'});
    wire.close();
  }

  // Removing it on the Mac ends its pairing.
  assert.equal(studio.runtime.revoke(ACCOUNT, device.id), true);
  assert.deepEqual(studio.runtime.devices(ACCOUNT), []);
});

test('the relay route refuses a local hello as local only, and takes nothing from the invitation', async t => {
  const studio = await signedOutMac(t), reasons = [];
  const runtime = createDirectRuntime({custody: {identity: () => studio.identity, approved: () => undefined}, name: 'Mac', pairingScope: () => 'account',
    localScope: () => LOCAL, allowedAccount: () => true, call: async () => ({}), openLocal: () => { throw new Error('not used'); }, log: () => {}});
  const peer = runtime.openRelayPeer(ACCOUNT, () => assert.fail('nothing goes back'), reason => reasons.push(reason));
  peer.receive(JSON.stringify({type: 'hello', v: 2, mode: 'pair', scope: 'local', accountId: ACCOUNT, deviceId: randomUUID(), phoneName: 'Pocket',
    phonePub: newIdentity('x').publicKey.toString('base64url'), ephPub: ecdh().getPublicKey().toString('base64url'), nonce: randomBytes(16).toString('base64url'),
    kemPub: generateKeyPairSync('ml-kem-768').publicKey.export({format: 'raw-public'}).toString('base64url')}));
  await until(() => reasons.length, 'the close');
  assert.deepEqual(reasons, ['local only']);
  // A signed-out Mac has no relay route at all.
  assert.throws(() => studio.runtime.openRelayPeer(ACCOUNT, () => {}, () => {}), /off for this account/);
});
