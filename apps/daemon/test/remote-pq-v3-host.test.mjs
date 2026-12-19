import assert from 'node:assert/strict';
import {createECDH, createHash, createHmac, decapsulate, generateKeyPairSync, randomBytes, randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {mlKemRaw, remotePqCustody, remotePqSessionKeys} from '../../remote-cli/pq-remote.mjs';
import {SealedSession as CliSealedSession} from '../../remote-cli/aux.mjs';
import {startRemotePqV3Client} from '../../remote-cli/pq-v3-client.mjs';
import {remotePqCandidate} from '../src/remote/pq-binding.ts';
import {startRemotePqV3Host} from '../src/remote/pq-v3-host.ts';
import {newIdentity} from '../src/remote/sealed-session.ts';

const b64 = bytes => Buffer.from(bytes).toString('base64url');
const pairingFacts = (binding, local) => ({deviceId: binding.deviceId, hostId: binding.hostId,
  ...(local ? {} : {relayHostId: binding.relayHostId}), accountId: binding.accountId, local, hostP256: binding.hostP256,
  pairedAt: '2026-12-01T00:00:00.000Z'});
/** The CLI's custody with `binding` committed for its pairing, as a finished migration leaves it. */
function committedCli(custody, binding, local) {
  const pairing = custody.pairing(local ? binding.hostId : binding.relayHostId, pairingFacts(binding, local));
  custody.advance(pairing, binding, 'pending');
  custody.advance(pairing, binding, 'committed');
  return pairing;
}

for (const local of [false, true]) test(`${local ? 'local' : 'account'} committed pairing completes an independent Mac/CLI version 3 handshake`, t => {
  const home = mkdtempSync(join(tmpdir(), 'aux-pq-v3-host-'));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  const client = newIdentity(randomUUID()), host = newIdentity(randomUUID());
  const custody = remotePqCustody(home), clientPq = custody.identity(client.id), hostPq = generateKeyPairSync('ml-dsa-65');
  const relayHostId = local ? undefined : randomUUID();
  const scope = local ? JSON.stringify(['local', 'incarnation', createHash('sha256').update(host.publicKey).digest('base64url')])
    : JSON.stringify(['incarnation', 'user', relayHostId]);
  const binding = {phase: 'committed', ...remotePqCandidate({hostId: host.id, deviceId: client.id,
    ...(relayHostId ? {relayHostId} : {}), accountId: 42, scope, generation: 7,
    clientP256: b64(client.publicKey), hostP256: b64(host.publicKey), clientMlDsa: b64(clientPq.publicKey),
    hostMlDsa: b64(hostPq.publicKey.export({format: 'raw-public'}))})};
  const pairing = committedCli(custody, binding, local), clientPrivateP256 = b64(client.privateKey);
  const approval = {accountId: 42, scope, generation: 7, publicKey: client.publicKey};
  const otherMac = custody.pairing(pairing.route, {...pairingFacts(binding, local), hostP256: b64(client.publicKey)});
  assert.throws(() => startRemotePqV3Client({custody, pairing: otherMac, clientPrivateP256}), /committed pairing/);
  assert.throws(() => startRemotePqV3Client({custody, pairing, clientPrivateP256: b64(host.privateKey)}), /device key changed/);
  const cliStarted = startRemotePqV3Client({custody, pairing, clientPrivateP256});
  const {clientHello} = cliStarted;
  assert.throws(() => startRemotePqV3Host(binding, {...approval, generation: 8}, host, hostPq.privateKey, clientHello), /approval changed/);
  const started = startRemotePqV3Host(binding, approval, host, hostPq.privateKey, clientHello);
  const {auth, acceptWelcome} = cliStarted.acceptHostHello(started.hostHello);
  assert.ok(auth.length > 4096 && auth.length < 8192);
  const {welcome, session: mac} = started.acceptAuth(auth);
  assert.ok(welcome.length > 4096 && welcome.length < 8192);
  assert.throws(() => started.acceptAuth(auth), /already consumed/);
  const keys = acceptWelcome(welcome), cli = new CliSealedSession(keys.route, keys.clientToHost, keys.hostToClient, 3);
  assert.throws(() => acceptWelcome(welcome), /already consumed/);
  const header = {ch: 'rpc', id: 'list', dir: 'req', path: 'sessions.list'};
  assert.deepEqual(mac.open(header, cli.seal(header, {...header, payload: {}})), {...header, payload: {}});
  const challenged = startRemotePqV3Client({custody, pairing, clientPrivateP256});
  const challengedHost = startRemotePqV3Host(binding, approval, host, hostPq.privateKey, challenged.clientHello);
  const challengedClient = challenged.acceptHostHello(challengedHost.hostHello);
  const signedWelcome = challengedHost.acceptAuth(challengedClient.auth).welcome;
  const forgedWelcome = Buffer.from(JSON.stringify({...JSON.parse(signedWelcome), signature: b64(Buffer.alloc(3309))}));
  assert.throws(() => challengedClient.acceptWelcome(forgedWelcome), /Mac authentication failed/);
  assert.throws(() => challengedClient.acceptWelcome(signedWelcome), /already consumed/);
});

test('version 3 host rejects a changed client signature before opening a session', t => {
  const home = mkdtempSync(join(tmpdir(), 'aux-pq-v3-host-reject-'));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  const client = newIdentity(randomUUID()), host = newIdentity(randomUUID());
  const clientPq = remotePqCustody(home).identity(client.id), hostPq = generateKeyPairSync('ml-dsa-65');
  const scope = JSON.stringify(['local', 'incarnation', createHash('sha256').update(host.publicKey).digest('base64url')]);
  const binding = {phase: 'committed', ...remotePqCandidate({hostId: host.id, deviceId: client.id, accountId: 0,
    scope, generation: 1, clientP256: b64(client.publicKey), hostP256: b64(host.publicKey),
    clientMlDsa: b64(clientPq.publicKey), hostMlDsa: b64(hostPq.publicKey.export({format: 'raw-public'}))})};
  const ephemeral = createECDH('prime256v1'); ephemeral.generateKeys();
  const kem = generateKeyPairSync('ml-kem-768');
  const hello = Buffer.from(JSON.stringify({type: 'hello', v: 3, mode: 'resume', accountId: 0,
    deviceId: client.id, phonePub: binding.clientP256, mlDsaPub: binding.clientMlDsa,
    ephPub: b64(ephemeral.getPublicKey()), nonce: b64(randomBytes(16)),
    kemPub: b64(mlKemRaw(kem.publicKey)), scope: 'local'}));
  const started = startRemotePqV3Host(binding, {accountId: 0, scope, generation: 1, publicKey: client.publicKey},
    host, hostPq.privateKey, hello);
  const answer = JSON.parse(started.hostHello);
  const oldStatic = createECDH('prime256v1'); oldStatic.setPrivateKey(client.privateKey);
  const keys = remotePqSessionKeys({ephemeralShared: ephemeral.computeSecret(Buffer.from(answer.ephPub, 'base64url')),
    staticShared: oldStatic.computeSecret(host.publicKey),
    kemShared: decapsulate(kem.privateKey, Buffer.from(answer.kemCt, 'base64url')),
    clientHello: hello, hostHello: started.hostHello});
  const proof = createHmac('sha256', keys.confirm).update('client').update(keys.salt).digest();
  const bad = Buffer.from(JSON.stringify({type: 'auth', v: 3, proof: b64(proof), signature: b64(Buffer.alloc(3309))}));
  assert.throws(() => started.acceptAuth(bad), /authentication failed/);
  assert.throws(() => started.acceptAuth(bad), /already consumed/);
});
