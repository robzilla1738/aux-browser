import assert from 'node:assert/strict';
import {createECDH, createPrivateKey, createPublicKey, decapsulate, ECDH, encapsulate, generateKeyPairSync, randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {confirmation, deriveHandshakeKeys, hostHandshake, HybridRequired, kemPublicKey, ML_KEM_768, newIdentity, REQUIRE_HYBRID, SealedSession, verifyConfirmation} from '../src/remote/sealed-session.ts';

/** The vector the CLI (apps/remote-cli/aux.test.mjs) and the phone (aux-ios AuxRemoteTests/HybridHandshakeTests.swift) check too. */
const vector = JSON.parse(readFileSync(new URL('./remote-hybrid-handshake.json', import.meta.url), 'utf8'));
const hexOf = keys => Object.fromEntries(['salt', 'clientToHost', 'hostToClient', 'confirm'].map(name => [name, keys[name].toString('hex')]));

const pair = () => {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return ecdh;
};

test('a paired phone proves the pinned Mac and encrypts a bound Remote Control payload', () => {
  const host = newIdentity('host-1'), phone = newIdentity('phone-1'), phoneEphemeral = pair();
  const clientHello = Buffer.from(JSON.stringify({type: 'hello', v: 2, deviceId: phone.id,
    ephPub: phoneEphemeral.getPublicKey().toString('base64url'), nonce: randomBytes(16).toString('base64url')}));
  // The P-256-only schedule on its own (a Mac with REQUIRE_HYBRID off); the hybrid one is covered below.
  const accepted = hostHandshake(host, phone, clientHello, phoneEphemeral.getPublicKey(), {requireHybrid: false});
  const hostHello = JSON.parse(accepted.hostHello.toString());
  assert.equal(hostHello.hostId, host.id);
  const phoneKeys = deriveHandshakeKeys(phoneEphemeral.computeSecret(Buffer.from(hostHello.ephPub, 'base64url')),
    pairFromScalar(phone.privateKey).computeSecret(host.publicKey), clientHello, accepted.hostHello);
  assert.deepEqual(phoneKeys, accepted.keys);
  assert.equal(verifyConfirmation(phoneKeys, 'host', confirmation(accepted.keys, 'host')), true);
  assert.equal(verifyConfirmation(phoneKeys, 'host', confirmation(accepted.keys, 'client')), false);

  const route = {hostId: host.id, deviceId: phone.id, accountId: 3};
  const phoneSession = new SealedSession(route, phoneKeys.clientToHost, phoneKeys.hostToClient, 'client');
  const macSession = new SealedSession(route, accepted.keys.hostToClient, accepted.keys.clientToHost, 'host');
  const header = {ch: 'rpc', id: 'r1', dir: 'req', path: 'sessions.createAndPrompt'};
  const frame = phoneSession.seal(header, {prompt: 'One task', requestId: 'once'});
  assert.doesNotMatch(frame, /One task|requestId/);
  assert.deepEqual(macSession.open(header, frame), {prompt: 'One task', requestId: 'once'});
  assert.throws(() => macSession.open(header, frame), /authenticate|auth/i, 'a replay fails');
  const reply = macSession.seal({...header, dir: 'res'}, {id: 'task-1'});
  assert.deepEqual(phoneSession.open({...header, dir: 'res'}, reply), {id: 'task-1'});
});

test('altering path, device, account or ciphertext fails closed', () => {
  const route = {hostId: 'host', deviceId: 'phone', accountId: 7}, clientKey = randomBytes(32), hostKey = randomBytes(32);
  const header = {ch: 'ws', id: 'channel', dir: 'frame', path: '/sessions/task/files'};
  const message = new SealedSession(route, clientKey, hostKey, 'client').seal(header, {bytes: 'private'});
  const opens = (nextRoute = route) => new SealedSession(nextRoute, hostKey, clientKey, 'host');
  assert.throws(() => opens().open({...header, path: '/sessions/other/files'}, message), /authenticate|auth/i);
  assert.throws(() => opens({...route, deviceId: 'other'}).open(header, message), /authenticate|auth/i);
  assert.throws(() => opens({...route, accountId: 8}).open(header, message), /authenticate|auth/i);
  const altered = Buffer.from(message, 'base64url');
  altered[altered.length - 1] ^= 1;
  assert.throws(() => opens().open(header, altered.toString('base64url')), /authenticate|auth/i);
  assert.deepEqual(opens().open(header, message), {bytes: 'private'});
});

test('the shared hybrid vector: the Mac derives the keys and proofs the CLI and the phone derive', () => {
  const kemPrivate = createPrivateKey({key: Buffer.from(vector.mlKem768.seed, 'hex'), format: 'raw-seed', asymmetricKeyType: 'ml-kem-768'});
  assert.equal(createPublicKey(kemPrivate).export({format: 'raw-public'}).toString('base64url'), vector.mlKem768.publicKey);
  const kemShared = decapsulate(kemPrivate, Buffer.from(vector.mlKem768.ciphertext, 'base64url'));
  assert.equal(kemShared.toString('hex'), vector.mlKem768.sharedSecret);
  const p256 = name => pairFromScalar(Buffer.from(vector.p256[name], 'hex'));
  // The Mac's side of each agreement.
  const ephemeralShared = p256('macEphemeral').computeSecret(p256('phoneEphemeral').getPublicKey());
  const staticShared = p256('macStatic').computeSecret(p256('phoneStatic').getPublicKey());
  assert.deepEqual([ephemeralShared.toString('hex'), staticShared.toString('hex')], [vector.p256.ephemeralShared, vector.p256.staticShared]);
  for (const each of vector.cases) {
    const client = JSON.parse(each.clientHello), host = JSON.parse(each.hostHello);
    assert.deepEqual([client.kemPub === vector.mlKem768.publicKey, host.kemCt === vector.mlKem768.ciphertext], [each.hybrid, each.hybrid], each.name);
    const keys = deriveHandshakeKeys(ephemeralShared, staticShared, Buffer.from(each.clientHello), Buffer.from(each.hostHello),
      each.secret ? Buffer.from(each.secret, 'hex') : undefined, each.hybrid ? kemShared : undefined);
    const {clientProof, hostProof, ...expected} = each.expected;
    assert.deepEqual(hexOf(keys), expected, each.name);
    assert.deepEqual([confirmation(keys, 'client').toString('hex'), confirmation(keys, 'host').toString('hex')], [clientProof, hostProof], each.name);
  }
});

/** A client's half, as the phone and the CLI run it: its hello (with a one-time ML-KEM key unless `kem` is false) and, from
 * the Mac's hello as it arrives, its keys: hybrid when that hello carries `kemCt`, P-256 only when it doesn't. */
function client(host, phone, {kem = true} = {}) {
  const ephemeral = pair(), kemPair = kem ? generateKeyPairSync('ml-kem-768') : undefined;
  const hello = Buffer.from(JSON.stringify({type: 'hello', v: 2, mode: 'resume', accountId: 3, deviceId: phone.id, phoneName: 'Phone',
    phonePub: phone.publicKey.toString('base64url'), ephPub: ephemeral.getPublicKey().toString('base64url'), nonce: randomBytes(16).toString('base64url'),
    ...kemPair ? {kemPub: kemPair.publicKey.export({format: 'raw-public'}).toString('base64url')} : {}}));
  return {hello, kemPub: kemPair?.publicKey, keys(hostHello) {
    const answer = JSON.parse(hostHello.toString());
    const kemShared = answer.kemCt === undefined ? undefined : decapsulate(kemPair.privateKey, Buffer.from(answer.kemCt, 'base64url'));
    return deriveHandshakeKeys(ephemeral.computeSecret(Buffer.from(answer.ephPub, 'base64url')), pairFromScalar(phone.privateKey).computeSecret(host.publicKey),
      hello, hostHello, undefined, kemShared);
  }};
}
/** The Mac's half for the hello bytes it received, read as direct-peer.ts reads them. */
const answer = (host, phone, received, options = {}) => {
  const hello = JSON.parse(received.toString());
  return hostHandshake(host, phone, received, Buffer.from(hello.ephPub, 'base64url'),
    {...options, kem: hello.kemPub === undefined ? undefined : kemPublicKey(hello.kemPub)});
};
const agree = (phoneKeys, macKeys) => verifyConfirmation(macKeys, 'client', confirmation(phoneKeys, 'client'))
  && verifyConfirmation(phoneKeys, 'host', confirmation(macKeys, 'host'));
const edit = (bytes, change) => Buffer.from(JSON.stringify(change(JSON.parse(bytes.toString()))));

test('a hello with an ML-KEM-768 key gets the ciphertext back, and both sides derive the hybrid keys', () => {
  const host = newIdentity('host-1'), phone = newIdentity('phone-1'), device = client(host, phone);
  assert.equal(Buffer.from(JSON.parse(device.hello).kemPub, 'base64url').length, ML_KEM_768.publicKey);
  const mac = answer(host, phone, device.hello);
  const kemCt = Buffer.from(JSON.parse(mac.hostHello).kemCt, 'base64url');
  assert.equal(kemCt.length, ML_KEM_768.ciphertext);
  const keys = device.keys(mac.hostHello);
  assert.deepEqual(keys, mac.keys);
  assert.equal(agree(keys, mac.keys), true);
  // The same transcript under the P-256-only schedule gives other keys: the ML-KEM secret and the label are in them.
  const classic = deriveHandshakeKeys(pair().computeSecret(pair().getPublicKey()), randomBytes(32), device.hello, mac.hostHello);
  assert.notDeepEqual(classic.clientToHost, keys.clientToHost);
});

test('a hello without one (phone before 1.0.12, a CLI on Node before 24.7) is refused now that REQUIRE_HYBRID is on, and answers P-256 only when it is off', () => {
  assert.equal(REQUIRE_HYBRID, true);
  const host = newIdentity('host-1'), phone = newIdentity('phone-1'), device = client(host, phone, {kem: false});
  assert.throws(() => answer(host, phone, device.hello), HybridRequired);
  const mac = answer(host, phone, device.hello, {requireHybrid: false});
  assert.deepEqual(Object.keys(JSON.parse(mac.hostHello)).sort(), ['deviceId', 'ephPub', 'hostId', 'nonce', 'type', 'v']);
  assert.equal(agree(device.keys(mac.hostHello), mac.keys), true);
  assert.throws(() => answer(host, phone, device.hello, {requireHybrid: true}), HybridRequired);
  // A hybrid hello is unaffected by the switch.
  const hybrid = client(host, phone), required = answer(host, phone, hybrid.hello, {requireHybrid: true});
  assert.equal(agree(hybrid.keys(required.hostHello), required.keys), true);
});

test('stripping, replacing or altering either ML-KEM field on its way fails the confirmation on both sides', () => {
  const host = newIdentity('host-1'), phone = newIdentity('phone-1');
  const flip = text => { const bytes = Buffer.from(text, 'base64url'); bytes[100] ^= 1; return bytes.toString('base64url'); };
  const cases = {
    'the device\'s key replaced with the relay\'s': {toMac: hello => edit(hello, fields => ({...fields,
      kemPub: generateKeyPairSync('ml-kem-768').publicKey.export({format: 'raw-public'}).toString('base64url')}))},
    'the Mac\'s ciphertext stripped': {toDevice: hello => edit(hello, ({kemCt: _kemCt, ...rest}) => rest)},
    'the Mac\'s ciphertext altered': {toDevice: hello => edit(hello, fields => ({...fields, kemCt: flip(fields.kemCt)}))},
  };
  // The downgrade a relay would try: strip the device's key so the Mac answers P-256 only. With REQUIRE_HYBRID the Mac refuses
  // such a hello outright; with it off, the device still hashed the hello it sent and the Mac the one it got.
  const stripped = client(host, phone), strippedHello = edit(stripped.hello, ({kemPub: _kemPub, ...rest}) => rest);
  assert.throws(() => answer(host, phone, strippedHello), HybridRequired);
  const lenient = answer(host, phone, strippedHello, {requireHybrid: false});
  assert.equal(agree(stripped.keys(lenient.hostHello), lenient.keys), false, 'the device\'s key stripped');
  for (const [what, relay] of Object.entries(cases)) {
    const device = client(host, phone), mac = answer(host, phone, relay.toMac?.(device.hello) ?? device.hello);
    assert.equal(agree(device.keys(relay.toDevice?.(mac.hostHello) ?? mac.hostHello), mac.keys), false, what);
  }
  // The relay knows the device's ML-KEM key, so it can encapsulate a secret of its own to it: the device then shares that
  // secret with the relay, but its hello and the Mac's are in the salt, and the static P-256 agreement is the Mac's alone.
  const device = client(host, phone), mac = answer(host, phone, device.hello);
  const {ciphertext} = encapsulate(device.kemPub);
  assert.equal(agree(device.keys(edit(mac.hostHello, fields => ({...fields, kemCt: ciphertext.toString('base64url')}))), mac.keys), false);
});

test('the joined key input and the Mac\'s agreed secrets are wiped once the keys are derived', () => {
  const concat = Buffer.concat, joined = [];
  Buffer.concat = (...args) => { const out = concat.apply(Buffer, args); joined.push(out); return out; };
  let keys;
  try { keys = deriveHandshakeKeys(randomBytes(32), randomBytes(32), Buffer.from('client'), Buffer.from('host'), randomBytes(32), randomBytes(32)); }
  finally { Buffer.concat = concat; }
  assert.deepEqual(joined.map(each => [each.length, each.every(byte => byte === 0)]), [[128, true]]);
  assert.ok(keys.clientToHost.some(byte => byte !== 0));
  const host = newIdentity('host-1'), phone = newIdentity('phone-1'), device = client(host, phone);
  const compute = ECDH.prototype.computeSecret, agreed = [];
  ECDH.prototype.computeSecret = function (...args) { const out = compute.apply(this, args); agreed.push(out); return out; };
  let mac;
  try { mac = answer(host, phone, device.hello); } finally { ECDH.prototype.computeSecret = compute; }
  assert.deepEqual(agreed.map(each => each.every(byte => byte === 0)), [true, true]);
  assert.equal(agree(device.keys(mac.hostHello), mac.keys), true);
});

test('an ML-KEM key that is not 1184 canonical base64url bytes of a valid key fails the hello', () => {
  const good = generateKeyPairSync('ml-kem-768').publicKey.export({format: 'raw-public'}), text = good.toString('base64url');
  assert.equal(kemPublicKey(text).asymmetricKeyType, 'ml-kem-768');
  const lastChar = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  // 1184 bytes end in a two-byte group, whose last character carries two unused bits: another spelling of the same bytes.
  const respelled = text.slice(0, -1) + lastChar[lastChar.indexOf(text.at(-1)) + 1];
  assert.deepEqual(Buffer.from(respelled, 'base64url'), good);
  for (const bad of [null, 7, '', `${text}=`, respelled, `+${text.slice(1)}`, good.subarray(1).toString('base64url'),
    Buffer.concat([good, Buffer.alloc(1)]).toString('base64url'), Buffer.alloc(1184, 0xff).toString('base64url')])
    assert.throws(() => kemPublicKey(bad), /Invalid ML-KEM-768 key/, String(bad).slice(0, 12));
});

function pairFromScalar(scalar) {
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(scalar);
  return ecdh;
}
