import assert from 'node:assert/strict';
import {createHash, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign, verify} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {remotePqHostAdmission, REMOTE_PQ_CONTROL_PATH} from '../src/remote/pq-admission.ts';
import {remotePqMacCustody} from '../src/remote/pq-custody.ts';
import {remotePqMigrationAccept, remotePqMigrationAck, remotePqMigrationCommit, remotePqMigrationDigest,
  remotePqMigrationOffer} from '../src/remote/pq-migration.ts';
import {confirmation, hostHandshake, newIdentity, SealedSession} from '../src/remote/sealed-session.ts';

const vector = JSON.parse(readFileSync(new URL('../../remote-cli/pq-migration-vector.json', import.meta.url), 'utf8'));

function memory() {
  const values = new Map();
  return {
    values,
    read: key => values.get(key),
    add(key, value) {
      if (!values.has(key)) { values.set(key, value); return 'added'; }
      return values.get(key) === value ? 'same' : 'changed';
    },
  };
}

function session({store = memory(), oldHost = newIdentity(vector.hostId), oldPhone = newIdentity(vector.deviceId),
  record, local = false, relayHostId = local ? undefined : vector.relayHostId} = {}) {
  const custody = remotePqMacCustody(store), marks = [];
  const scope = local ? JSON.stringify(['local', 'incarnation-1', createHash('sha256').update(oldHost.publicKey).digest('base64url')]) : vector.scope;
  const approval = {value: record ?? {accountId: vector.accountId, scope, generation: vector.generation,
    publicKey: oldPhone.publicKey}};
  const ephemeral = newIdentity(randomUUID()), kem = generateKeyPairSync('ml-kem-768');
  const clientHello = Buffer.from(JSON.stringify({type: 'hello', v: 2, mode: 'resume', accountId: vector.accountId,
    deviceId: vector.deviceId, phoneName: 'Phone', phonePub: oldPhone.publicKey.toString('base64url'),
    ephPub: ephemeral.publicKey.toString('base64url'), nonce: randomBytes(16).toString('base64url'),
    kemPub: kem.publicKey.export({format: 'raw-public'}).toString('base64url'), ...(local ? {scope: 'local'} : {})}));
  const started = hostHandshake(oldHost, oldPhone, clientHello, ephemeral.publicKey, {kem: kem.publicKey});
  const admission = remotePqHostAdmission({oldHost, clientHello, hostHello: started.hostHello, keys: started.keys,
    clientProof: confirmation(started.keys, 'client'), relayHostId,
    approved: async (accountId, deviceId, kind) => accountId === vector.accountId && deviceId === vector.deviceId && kind === (local ? 'local' : 'account')
      ? approval.value : undefined, custody, mark: approval => marks.push(approval)});
  return {admission, approval, custody, marks, oldHost, oldPhone, store, clientHello, hostHello: started.hostHello, keys: started.keys,
    relayHostId};
}

/** What the version 2 gate (direct-peer.ts) reads: any binding for the session's approval closes it to ordinary calls. */
const legacyAllowed = context => context.custody.binding(context.approval.value.accountId, context.approval.value.scope,
  vector.deviceId, context.approval.value.generation) === undefined;

function offer(context, clientKey = generateKeyPairSync('ml-dsa-65'), clientNonce = randomBytes(32)) {
  const hostKey = context.custody.identity(context.oldHost.id);
  const fields = {hostId: context.oldHost.id, deviceId: context.oldPhone.id, relayHostId: context.relayHostId,
    accountId: vector.accountId, scope: context.approval.value.scope, generation: context.approval.value.generation,
    clientP256: context.oldPhone.publicKey.toString('base64url'), hostP256: context.oldHost.publicKey.toString('base64url'),
    clientMlDsa: clientKey.publicKey.export({format: 'raw-public'}).toString('base64url'),
    hostMlDsa: hostKey.publicKey.toString('base64url'), v2Salt: context.keys.salt, clientNonce,
    hostNonce: Buffer.alloc(32)};
  const message = remotePqMigrationOffer(fields), signature = sign(null, message, clientKey.privateKey);
  return {clientKey, fields, message, signature, frame: {stage: 'offer', clientMlDsa: fields.clientMlDsa,
    clientNonce: clientNonce.toString('base64url'), signature: signature.toString('base64url')}};
}

function ack(context, offered, accepted) {
  const fields = {...offered.fields, hostNonce: Buffer.from(accepted.hostNonce, 'base64url')};
  const offerDigest = remotePqMigrationDigest(offered.message, offered.signature);
  const acceptMessage = remotePqMigrationAccept(fields, offerDigest);
  const hostKey = createPublicKey({key: Buffer.from(accepted.hostMlDsa, 'base64url'), format: 'raw-public', asymmetricKeyType: 'ml-dsa-65'});
  const acceptSignature = Buffer.from(accepted.signature, 'base64url');
  assert.equal(verify(null, acceptMessage, hostKey, acceptSignature), true);
  const acceptDigest = remotePqMigrationDigest(acceptMessage, acceptSignature);
  const ackMessage = remotePqMigrationAck(fields, offerDigest, acceptDigest);
  const ackSignature = sign(null, ackMessage, offered.clientKey.privateKey);
  return {fields, offerDigest, acceptDigest, ackMessage, ackSignature,
    frame: {stage: 'ack', signature: ackSignature.toString('base64url')}};
}

test('confirmed hybrid v2 pairing upgrades with four signed stages and one-way admission', async () => {
  const context = session(), proposed = offer(context);
  context.keys.confirm.fill(0); // The live handler wipes this key immediately after its v2 welcome.
  assert.equal(legacyAllowed(context), true);
  const accepted = await context.admission.offer(proposed.frame);
  assert.equal(context.custody.binding(vector.accountId, vector.scope, vector.deviceId, vector.generation)?.phase, 'pending');
  assert.equal(legacyAllowed(context), false);
  await assert.rejects(context.admission.offer(proposed.frame), /stage replayed/);
  const acknowledged = ack(context, proposed, accepted);
  const committed = await context.admission.ack(acknowledged.frame);
  assert.equal(context.custody.binding(vector.accountId, vector.scope, vector.deviceId, vector.generation)?.phase, 'committed');
  assert.equal(legacyAllowed(context), false);
  const ackDigest = remotePqMigrationDigest(acknowledged.ackMessage, acknowledged.ackSignature);
  const commitMessage = remotePqMigrationCommit(acknowledged.fields, acknowledged.offerDigest,
    acknowledged.acceptDigest, ackDigest);
  const hostKey = createPublicKey({key: Buffer.from(accepted.hostMlDsa, 'base64url'), format: 'raw-public', asymmetricKeyType: 'ml-dsa-65'});
  assert.equal(verify(null, commitMessage, hostKey, Buffer.from(committed.signature, 'base64url')), true);
  await assert.rejects(context.admission.ack(acknowledged.frame), /stage replayed/);
});

test('local-only pairing upgrades without a relay host or a new pairing code', async () => {
  const context = session({local: true}), signed = offer(context);
  assert.equal(legacyAllowed(context), true);
  const accepted = await context.admission.offer(signed.frame);
  assert.equal(accepted.scope, context.approval.value.scope);
  assert.equal((await context.admission.ack(ack(context, signed, accepted).frame)).stage, 'commit');
  assert.equal(legacyAllowed(context), false);
});

test('a new owner-approved generation can migrate without inheriting the revoked binding', async () => {
  const old = session(), signed = offer(old);
  const accepted = await old.admission.offer(signed.frame);
  await old.admission.ack(ack(old, signed, accepted).frame);
  const generation = vector.generation + 1;
  const current = session({store: old.store, oldHost: old.oldHost, oldPhone: old.oldPhone,
    record: {...old.approval.value, generation}});
  assert.equal(legacyAllowed(current), true);
  assert.equal(current.custody.binding(vector.accountId, vector.scope, vector.deviceId, generation), undefined);
  const next = offer(current, signed.clientKey);
  const nextAccept = await current.admission.offer(next.frame);
  assert.equal(legacyAllowed(current), false);
  await current.admission.ack(ack(current, next, nextAccept).frame);
  assert.equal(current.custody.binding(vector.accountId, vector.scope, vector.deviceId, generation)?.phase, 'committed');
  assert.equal(current.custody.binding(vector.accountId, vector.scope, vector.deviceId, vector.generation)?.phase, 'committed');
});

test('replayed offer from an earlier v2 session fails even with unchanged pairing and PQ keys', async () => {
  const first = session(), signed = offer(first);
  const second = session({store: first.store, oldHost: first.oldHost, oldPhone: first.oldPhone});
  assert.notEqual(first.keys.salt.toString('hex'), second.keys.salt.toString('hex'));
  await assert.rejects(second.admission.offer(signed.frame), /offer signature failed/);
  assert.equal(second.custody.binding(vector.accountId, vector.scope, vector.deviceId, vector.generation), undefined);
  const retry = offer(second, signed.clientKey);
  assert.equal((await second.admission.offer(retry.frame)).stage, 'accept');
});

test('an old acknowledgement cannot finish a fresh retry, but the same paired keys can', async () => {
  const first = session(), signed = offer(first);
  const firstAccepted = await first.admission.offer(signed.frame);
  const oldAck = ack(first, signed, firstAccepted);
  const retry = session({store: first.store, oldHost: first.oldHost, oldPhone: first.oldPhone});
  const freshOffer = offer(retry, signed.clientKey);
  const freshAccepted = await retry.admission.offer(freshOffer.frame);
  await assert.rejects(retry.admission.ack(oldAck.frame), /acknowledgement failed/);
  assert.equal(retry.custody.binding(vector.accountId, vector.scope, vector.deviceId, vector.generation)?.phase, 'pending');
  assert.equal(legacyAllowed(retry), false);
  assert.equal((await retry.admission.ack(ack(retry, freshOffer, freshAccepted).frame)).stage, 'commit');
  assert.equal(legacyAllowed(retry), false);
  const reconnect = session({store: first.store, oldHost: first.oldHost, oldPhone: first.oldPhone});
  assert.equal(legacyAllowed(reconnect), false);
  const resumed = offer(reconnect, signed.clientKey);
  const accepted = await reconnect.admission.offer(resumed.frame);
  assert.equal((await reconnect.admission.ack(ack(reconnect, resumed, accepted).frame)).stage, 'commit');
});

test('an altered ack, changed approval or old paired key never commits', async () => {
  const context = session(), signed = offer(context);
  const accepted = await context.admission.offer(signed.frame), acknowledged = ack(context, signed, accepted);
  await assert.rejects(context.admission.ack({...acknowledged.frame, signature: signed.signature.toString('base64url')}), /acknowledgement failed/);
  assert.equal(context.custody.binding(vector.accountId, vector.scope, vector.deviceId, vector.generation)?.phase, 'pending');
  context.approval.value = {...context.approval.value, generation: vector.generation + 1};
  await assert.rejects(context.admission.ack(acknowledged.frame), /approval changed/);
  context.approval.value = {...context.approval.value, generation: vector.generation};
  assert.equal((await context.admission.ack(acknowledged.frame)).stage, 'commit');
  const wrongApproval = session({record: {accountId: vector.accountId, scope: vector.scope,
    generation: vector.generation, publicKey: newIdentity(randomUUID()).publicKey}});
  await assert.rejects(wrongApproval.admission.offer(offer(wrongApproval).frame), /approval changed/);
});

test('downgraded hello, changed transcript or old proof fails before PQ custody writes', () => {
  const context = session();
  const original = {oldHost: context.oldHost, clientHello: context.clientHello, hostHello: context.hostHello,
    keys: context.keys, clientProof: confirmation(context.keys, 'client'), relayHostId: context.relayHostId,
    approved: async () => context.approval.value, custody: context.custody, mark: () => assert.fail('Nothing is marked')};
  for (const changed of [
    {clientHello: Buffer.from(context.clientHello.toString().replace('"kemPub"', '"removed"'))},
    {hostHello: Buffer.from(context.hostHello.toString().replace('"kemCt"', '"removed"'))},
    {hostHello: Buffer.from(context.hostHello.toString().replace('"hostId"', '"otherId"'))},
    {clientProof: randomBytes(32)},
  ]) assert.throws(() => remotePqHostAdmission({...original, ...changed}));
  assert.equal(context.store.values.size, 0);
});

test('sealed control frames inherit v2 replay protection', () => {
  const context = session(), route = {hostId: vector.hostId, deviceId: vector.deviceId, accountId: vector.accountId};
  const client = new SealedSession(route, context.keys.clientToHost, context.keys.hostToClient, 'client');
  const host = new SealedSession(route, context.keys.hostToClient, context.keys.clientToHost, 'host');
  const header = {ch: 'rpc', id: 'upgrade', dir: 'req', path: REMOTE_PQ_CONTROL_PATH};
  const sealed = client.seal(header, offer(context).frame);
  const opened = host.open(header, sealed);
  assert.equal(opened.stage, 'offer');
  assert.throws(() => host.open(header, sealed), /authentication failed/);
  assert.equal(context.store.values.has('aux.remote.pq.v1.identity'), true);
});

test('Mac stage bytes still match the shared CLI and phone vector', () => {
  const fields = {hostId: vector.hostId, deviceId: vector.deviceId, relayHostId: vector.relayHostId,
    accountId: vector.accountId, scope: vector.scope, generation: vector.generation,
    clientP256: vector.clientP256, hostP256: vector.hostP256,
    clientMlDsa: vector.clientMlDsa, hostMlDsa: vector.hostMlDsa,
    v2Salt: Buffer.from(vector.v2SaltHex, 'hex'), clientNonce: Buffer.from(vector.clientNonceHex, 'hex'),
    hostNonce: Buffer.from(vector.hostNonceHex, 'hex')};
  const offerDigest = Buffer.from(vector.offerDigestHex, 'hex');
  const acceptDigest = Buffer.from(vector.acceptDigestHex, 'hex');
  const ackDigest = Buffer.from(vector.ackDigestHex, 'hex');
  const stages = [remotePqMigrationOffer(fields), remotePqMigrationAccept(fields, offerDigest),
    remotePqMigrationAck(fields, offerDigest, acceptDigest),
    remotePqMigrationCommit(fields, offerDigest, acceptDigest, ackDigest)];
  assert.deepEqual(stages.map(message => createHash('sha256').update(message).digest('hex')),
    [vector.offerMessageSha256, vector.acceptMessageSha256, vector.ackMessageSha256, vector.commitMessageSha256]);
});
