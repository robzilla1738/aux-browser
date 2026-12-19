import assert from 'node:assert/strict';
import {createECDH, createHash, createHmac, encapsulate, generateKeyPairSync, randomBytes, randomUUID, sign} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {sessionKeys} from './aux.mjs';
import {remotePqCliAdmission} from './pq-admission.mjs';
import {remotePqCustody, remotePqUpgradeAccept, remotePqUpgradeAck, remotePqUpgradeCommit,
  remotePqUpgradeDigest, remotePqUpgradeOffer} from './pq-remote.mjs';

const b64 = bytes => bytes.toString('base64url');
const p256 = privateKey => {
  const key = createECDH('prime256v1');
  if (privateKey) key.setPrivateKey(privateKey);
  else key.generateKeys();
  return key;
};

function fixture(t, local = false, clientPrivateKey, mode = 'resume') {
  const home = mkdtempSync(path.join(tmpdir(), 'aux-cli-pq-admission-'));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  const client = p256(clientPrivateKey), host = p256(), deviceId = randomUUID(), hostId = randomUUID();
  const relayHostId = local ? undefined : randomUUID(), accountId = 42;
  const custody = remotePqCustody(home), clientPrivateP256 = b64(client.getPrivateKey()), route = local ? hostId : relayHostId;
  const facts = {deviceId, hostId, ...(local ? {} : {relayHostId}), accountId, local, hostP256: b64(host.getPublicKey()), pairedAt: '2026-12-01T00:00:00.000Z'};
  let pairing = custody.pairing(route, facts);
  /** A confirmed hybrid version 2 session of the pairing, resumed or pairing. */
  const session = sessionMode => {
    const kem = generateKeyPairSync('ml-kem-768');
    const encapsulated = encapsulate(kem.publicKey);
    const clientHello = Buffer.from(JSON.stringify({type: 'hello', v: 2, mode: sessionMode, ...(local ? {scope: 'local'} : {}),
      deviceId, accountId, phonePub: b64(client.getPublicKey()), ephPub: b64(p256().getPublicKey()),
      nonce: b64(randomBytes(16)), kemPub: b64(kem.publicKey.export({format: 'raw-public'}))}));
    const hostHello = Buffer.from(JSON.stringify({type: 'hello', v: 2, hostId, deviceId,
      ephPub: b64(p256().getPublicKey()), nonce: b64(randomBytes(16)), kemCt: b64(encapsulated.ciphertext)}));
    const shared = client.computeSecret(host.getPublicKey());
    const derived = sessionKeys({ephemeralShared: randomBytes(32), staticShared: shared,
      kemShared: encapsulated.sharedKey, hello: clientHello, hostHello});
    return {keys: derived, confirmed: {clientHello, hostHello, staticSharedHash: createHash('sha256').update(shared).digest(),
      confirmationKey: derived.confirm, hostProof: createHmac('sha256', derived.confirm).update('host').update(derived.salt).digest(), hybrid: true}};
  };
  let {keys, confirmed} = session(mode);
  let hostPq = generateKeyPairSync('ml-dsa-65');
  const scope = local ? JSON.stringify(['local', 'incarnation-1', createHash('sha256').update(host.getPublicKey()).digest('base64url')])
    : JSON.stringify(['incarnation-1', 'user-1', relayHostId]);
  const controller = () => remotePqCliAdmission({custody, pairing, clientPrivateP256, confirmed});
  const accept = (offer, overrides = {}, signer = hostPq) => {
    const fields = {deviceId, hostId, ...(local ? {} : {relayHostId}), accountId, scope, generation: 7,
      clientP256: b64(client.getPublicKey()), hostP256: b64(host.getPublicKey()),
      clientMlDsa: offer.clientMlDsa, hostMlDsa: b64(signer.publicKey.export({format: 'raw-public'})),
      v2Salt: keys.salt, clientNonce: Buffer.from(offer.clientNonce, 'base64url'), hostNonce: randomBytes(32), ...overrides};
    const offerMessage = remotePqUpgradeOffer(fields), offerSignature = Buffer.from(offer.signature, 'base64url');
    const offerDigest = remotePqUpgradeDigest(offerMessage, offerSignature);
    const acceptMessage = remotePqUpgradeAccept(fields, offerDigest);
    const acceptSignature = sign(null, acceptMessage, signer.privateKey);
    return {fields, frame: {stage: 'accept', hostMlDsa: fields.hostMlDsa, hostNonce: b64(fields.hostNonce),
      scope: fields.scope, generation: fields.generation, offerDigest: b64(offerDigest), signature: b64(acceptSignature)},
    offerDigest, acceptDigest: remotePqUpgradeDigest(acceptMessage, acceptSignature)};
  };
  const commit = (accepted, ack, signer = hostPq) => {
    const ackMessage = remotePqUpgradeAck(accepted.fields, accepted.offerDigest, accepted.acceptDigest);
    const ackDigest = remotePqUpgradeDigest(ackMessage, Buffer.from(ack.signature, 'base64url'));
    return {stage: 'commit', signature: b64(sign(null,
      remotePqUpgradeCommit(accepted.fields, accepted.offerDigest, accepted.acceptDigest, ackDigest), signer.privateKey))};
  };
  /** The pairing made again (a new custody instance on the same route), in a new session of `sessionMode`, with a Mac key. */
  const again = (sessionMode, macKey = hostPq) => {
    pairing = custody.pairing(route, {...facts, pairedAt: new Date().toISOString()});
    ({keys, confirmed} = session(sessionMode));
    hostPq = macKey;
  };
  return {custody, pairing, clientPrivateP256, confirmed, controller, accept, commit, again, current: () => pairing, binding: () => custody.binding(pairing)};
}

for (const [local, mode] of [[false, 'resume'], [true, 'resume'], [false, 'pair'], [true, 'pair']]) {
  test(`${local ? 'local' : 'account'} CLI migration in a ${mode} session commits only after the Mac's signed final frame`, t => {
    const f = fixture(t, local, undefined, mode), admission = f.controller();
    const offer = admission.offer();
    assert.equal(f.binding(), undefined);
    const accepted = f.accept(offer);
    const ack = admission.accept(accepted.frame);
    assert.equal(f.binding().phase, 'pending');
    assert.throws(() => admission.accept(accepted.frame), /stage replayed/);
    assert.throws(() => admission.commit({...f.commit(accepted, ack), signature: b64(Buffer.alloc(3309))}), /Mac commit failed/);
    assert.equal(f.binding().phase, 'pending');
    assert.equal(admission.commit(f.commit(accepted, ack)).phase, 'committed');
    assert.equal(f.binding().phase, 'committed');
    assert.throws(() => admission.commit(f.commit(accepted, ack)), /stage replayed/);
  });
}

test('a restart after pending retries with the same device identity and rejects Mac key substitution', t => {
  const f = fixture(t), first = f.controller(), firstOffer = first.offer();
  first.accept(f.accept(firstOffer).frame);
  const pending = f.binding();
  assert.equal(pending.phase, 'pending');
  const second = f.controller(), secondOffer = second.offer();
  assert.equal(secondOffer.clientMlDsa, firstOffer.clientMlDsa);
  const otherMac = generateKeyPairSync('ml-dsa-65');
  const substituted = f.accept(secondOffer, {hostMlDsa: b64(otherMac.publicKey.export({format: 'raw-public'}))}, otherMac);
  assert.throws(() => second.accept(substituted.frame), /pairing key or approval changed/);
  const accepted = f.accept(secondOffer);
  assert.throws(() => second.accept({...accepted.frame, offerDigest: b64(Buffer.alloc(32))}), /offer changed/);
  const ack = second.accept(accepted.frame);
  assert.equal(second.commit(f.commit(accepted, ack)).phase, 'committed');
  assert.equal(f.binding().clientMlDsa, pending.clientMlDsa);
});

test('old approved Mac identity and confirmed hybrid proof are required before any PQ offer', t => {
  const f = fixture(t);
  assert.throws(() => remotePqCliAdmission({...f, pairing: {...f.pairing, hostP256: b64(p256().getPublicKey())}}), /Pinned Mac pairing key changed/);
  assert.throws(() => remotePqCliAdmission({...f, clientPrivateP256: b64(p256().getPrivateKey())}), /Pinned Mac pairing key changed/);
  assert.throws(() => remotePqCliAdmission({...f, confirmed: {...f.confirmed, hybrid: false}}), /Hybrid version 2/);
  assert.throws(() => remotePqCliAdmission({...f, confirmed: {...f.confirmed, hostProof: Buffer.alloc(32)}}), /Mac proof failed/);
  const hello = JSON.parse(f.confirmed.clientHello);
  hello.kemPub = undefined;
  assert.throws(() => remotePqCliAdmission({...f, confirmed: {...f.confirmed, clientHello: Buffer.from(JSON.stringify(hello))}}), /hybrid client key/);
  const other = {...f.confirmed, hostHello: Buffer.from(JSON.stringify({...JSON.parse(f.confirmed.hostHello), hostId: randomUUID()}))};
  assert.throws(() => remotePqCliAdmission({...f, confirmed: other}), /pairing identity changed/);
  assert.equal(f.binding(), undefined);
});

test('an intact legacy CLI key with omitted leading zero bytes migrates without re-pairing', t => {
  for (const scalar of [Buffer.from([1]), Buffer.alloc(31, 1)]) {
    const f = fixture(t, false, scalar), admission = f.controller();
    assert.equal(Buffer.from(f.clientPrivateP256, 'base64url').length, scalar.length);
    const offer = admission.offer(), accepted = f.accept(offer), ack = admission.accept(accepted.frame);
    assert.equal(admission.commit(f.commit(accepted, ack)).phase, 'committed');
    assert.throws(() => remotePqCliAdmission({...f, clientPrivateP256: b64(Buffer.alloc(33, 1))}),
      /Invalid paired device key/);
  }
});

test('wrong scope, changed approval generation and replayed accept cannot replace a pending binding', t => {
  const f = fixture(t), first = f.controller(), offer = first.offer();
  const valid = f.accept(offer);
  assert.throws(() => first.accept({...valid.frame, scope: JSON.stringify(['wrong', 'user', f.pairing.relayHostId])}), /Mac accept failed/);
  assert.throws(() => first.accept({...valid.frame, generation: 8}), /Mac accept failed/);
  first.accept(valid.frame);
  const otherSession = f.controller(), nextOffer = otherSession.offer();
  assert.throws(() => otherSession.accept(valid.frame), /offer changed/);
  const changed = f.accept(nextOffer, {generation: 8});
  assert.throws(() => otherSession.accept(changed.frame), /approval changed/);
  assert.equal(f.binding().phase, 'pending');
});

test('over a resume, a new instance of a route binds only the Mac key the route already bound; a pairing session may bind another', t => {
  const f = fixture(t), first = f.controller(), offered = first.offer(), accepted = f.accept(offered);
  first.commit(f.commit(accepted, first.accept(accepted.frame)));
  assert.equal(f.custody.hostKey(f.pairing.route), accepted.fields.hostMlDsa);
  const otherMac = generateKeyPairSync('ml-dsa-65');
  f.again('resume', otherMac);
  const resumed = f.controller();
  assert.throws(() => resumed.accept(f.accept(resumed.offer()).frame), /Mac key changed/);
  assert.equal(f.binding(), undefined);
  f.again('pair', otherMac);
  const paired = f.controller(), next = f.accept(paired.offer());
  assert.equal(paired.commit(f.commit(next, paired.accept(next.frame))).phase, 'committed');
  assert.equal(f.custody.hostKey(f.pairing.route), next.fields.hostMlDsa);
});

test('a pairing the Mac approved again without migrating (an older Aux on it) migrates later over a resume, to whatever Mac key', t => {
  const f = fixture(t), first = f.controller(), offered = first.offer(), accepted = f.accept(offered);
  first.commit(f.commit(accepted, first.accept(accepted.frame)));
  const reinstalled = generateKeyPairSync('ml-dsa-65');
  f.again('resume', reinstalled);
  f.custody.paired(f.current());
  const resumed = f.controller(), next = f.accept(resumed.offer());
  assert.equal(resumed.commit(f.commit(next, resumed.accept(next.frame))).phase, 'committed');
  assert.equal(f.custody.hostKey(f.pairing.route, f.current()), next.fields.hostMlDsa);
});
