import assert from 'node:assert/strict';
import {createECDH, createHash, createHmac, decapsulate, generateKeyPairSync, randomBytes, randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {SealedSession as CliSealedSession, sessionKeys} from '../../remote-cli/aux.mjs';
import {remotePqCliAdmission} from '../../remote-cli/pq-admission.mjs';
import {mlKemRaw, remotePqCustody} from '../../remote-cli/pq-remote.mjs';
import {remotePqHostAdmission, REMOTE_PQ_CONTROL_PATH} from '../src/remote/pq-admission.ts';
import {remotePqMacCustody} from '../src/remote/pq-custody.ts';
import {confirmation, hostHandshake, newIdentity, SealedSession as MacSealedSession} from '../src/remote/sealed-session.ts';

const b64 = bytes => Buffer.from(bytes).toString('base64url');
const req = {ch: 'rpc', id: 'pq-upgrade', dir: 'req', path: REMOTE_PQ_CONTROL_PATH};
const res = {...req, dir: 'res'};

function oldKey(privateKey) {
  const key = createECDH('prime256v1');
  key.setPrivateKey(privateKey);
  return key;
}

function fixture(t, local) {
  const home = mkdtempSync(join(tmpdir(), 'aux-pq-remote-cross-role-'));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  const host = newIdentity(randomUUID()), client = newIdentity(randomUUID());
  const relayHostId = local ? undefined : randomUUID(), accountId = 42, generation = 7;
  const scope = local
    ? JSON.stringify(['local', 'incarnation-1', createHash('sha256').update(host.publicKey).digest('base64url')])
    : JSON.stringify(['incarnation-1', 'user-1', relayHostId]);
  const values = new Map();
  const custody = remotePqMacCustody({
    read: key => values.get(key),
    add: (key, value) => {
      if (!values.has(key)) {values.set(key, value);return 'added';}
      return values.get(key) === value ? 'same' : 'changed';
    },
  });
  const cliCustody = remotePqCustody(home), clientPrivateP256 = b64(client.privateKey);
  const pairing = cliCustody.pairing(local ? host.id : relayHostId, {deviceId: client.id, hostId: host.id,
    ...(local ? {} : {relayHostId}), accountId, local, hostP256: b64(host.publicKey), pairedAt: '2026-12-01T00:00:00.000Z'});
  /** Each side's gate: any binding for this approval (the Mac's, direct-peer.ts) or this pairing (the CLI's, aux.mjs). */
  const macLegacy = () => custody.binding(accountId, scope, client.id, generation) === undefined;
  const cliLegacy = () => cliCustody.binding(pairing) === undefined;

  function connect() {
    const ephemeral = createECDH('prime256v1');
    ephemeral.generateKeys();
    const kem = generateKeyPairSync('ml-kem-768');
    const clientHello = Buffer.from(JSON.stringify({type: 'hello', v: 2, mode: 'resume', accountId,
      ...(local ? {scope: 'local'} : {}),
      deviceId: client.id, phoneName: 'CLI', phonePub: b64(client.publicKey), ephPub: b64(ephemeral.getPublicKey()),
      nonce: b64(randomBytes(16)), kemPub: b64(mlKemRaw(kem.publicKey))}));
    const started = hostHandshake(host, client, clientHello, ephemeral.getPublicKey(), {kem: kem.publicKey});
    const answer = JSON.parse(started.hostHello.toString('utf8'));
    const ephemeralShared = ephemeral.computeSecret(Buffer.from(answer.ephPub, 'base64url'));
    const staticShared = oldKey(client.privateKey).computeSecret(host.publicKey);
    const kemShared = decapsulate(kem.privateKey, Buffer.from(answer.kemCt, 'base64url'));
    const clientKeys = sessionKeys({ephemeralShared, staticShared, kemShared, hello: clientHello,
      hostHello: started.hostHello});
    const staticSharedHash = createHash('sha256').update(staticShared).digest();
    for (const key of [ephemeralShared, staticShared, kemShared]) key.fill(0);
    assert.deepEqual(clientKeys.clientToHost, started.keys.clientToHost);
    assert.deepEqual(clientKeys.hostToClient, started.keys.hostToClient);
    const confirmed = {clientHello, hostHello: started.hostHello, staticSharedHash,
      confirmationKey: clientKeys.confirm, hybrid: true,
      hostProof: createHmac('sha256', started.keys.confirm).update('host').update(started.keys.salt).digest()};
    const mac = remotePqHostAdmission({oldHost: host, clientHello, hostHello: started.hostHello,
      keys: started.keys, clientProof: confirmation(clientKeys, 'client'), relayHostId, custody, mark: () => {},
      approved: async (requestedAccount, deviceId, kind) =>
        requestedAccount === accountId && deviceId === client.id && kind === (local ? 'local' : 'account')
          ? {accountId, scope, generation, publicKey: client.publicKey} : undefined});
    const cli = remotePqCliAdmission({custody: cliCustody, pairing, clientPrivateP256, confirmed});
    started.keys.confirm.fill(0);
    clientKeys.confirm.fill(0);
    const route = {hostId: host.id, deviceId: client.id, accountId};
    const macWire = new MacSealedSession(route, started.keys.hostToClient, started.keys.clientToHost, 'host');
    const cliWire = new CliSealedSession(route, clientKeys.clientToHost, clientKeys.hostToClient);
    return {mac, cli, salt: b64(started.keys.salt),
      sendToMac: value => macWire.open(req, cliWire.seal(req, value)),
      sendToCli: value => cliWire.open(res, macWire.seal(res, value)),
      dropToCli: value => macWire.seal(res, value)};
  }
  return {connect, custody, cliCustody, pairing, macLegacy, cliLegacy, host, client, scope, accountId, generation};
}

for (const local of [false, true]) test(`${local ? 'local' : 'account'} Mac and CLI pairing resumes signed PQ control after a lost final reply`, async t => {
  const paired = fixture(t, local), first = paired.connect();
  assert.equal(paired.macLegacy(), true);
  assert.equal(paired.cliLegacy(), true);
  const firstOffer = first.cli.offer();
  const firstAccept = await first.mac.offer(first.sendToMac(firstOffer));
  assert.equal(paired.macLegacy(), false);
  const firstAck = first.cli.accept(first.sendToCli(firstAccept));
  assert.equal(paired.cliLegacy(), false);
  const lostCommit = await first.mac.ack(first.sendToMac(firstAck));
  assert.equal(lostCommit.stage, 'commit');
  assert.ok(first.dropToCli(lostCommit).length > 100);
  assert.equal(paired.custody.binding(paired.accountId, paired.scope, paired.client.id, paired.generation).phase, 'committed');
  assert.equal(paired.cliCustody.binding(paired.pairing).phase, 'pending');

  const retry = paired.connect();
  assert.notEqual(retry.salt, first.salt);
  assert.equal(paired.macLegacy(), false);
  assert.equal(paired.cliLegacy(), false);
  const offer = retry.cli.offer();
  assert.equal(offer.clientMlDsa, firstOffer.clientMlDsa);
  const accepted = await retry.mac.offer(retry.sendToMac(offer));
  assert.equal(accepted.hostMlDsa, firstAccept.hostMlDsa);
  const ack = retry.cli.accept(retry.sendToCli(accepted));
  const commit = await retry.mac.ack(retry.sendToMac(ack));
  const binding = retry.cli.commit(retry.sendToCli(commit));
  assert.equal(binding.phase, 'committed');
  assert.equal(binding.clientMlDsa, firstOffer.clientMlDsa);
  assert.equal(binding.hostMlDsa, firstAccept.hostMlDsa);
  assert.equal(paired.macLegacy(), false);
  assert.equal(paired.cliLegacy(), false);
});
