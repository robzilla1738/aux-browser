import assert from 'node:assert/strict';
import {createECDH, createHash, createHmac, decapsulate, encapsulate, generateKeyPairSync, randomBytes, randomUUID, verify} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {SealedSession as CliSealedSession} from '../../remote-cli/aux.mjs';
import {remotePqCustody, remotePqMessage, remotePqSessionKeys} from '../../remote-cli/pq-remote.mjs';
import {signRemotePqV3Client, verifyRemotePqV3Host} from '../../remote-cli/pq-v3-identity.mjs';
import {remotePqCandidate} from '../src/remote/pq-binding.ts';
import {deriveRemotePqSessionKeys} from '../src/remote/pq-transcript.ts';
import {remotePqV3IdentityMessage, signRemotePqV3Identity, verifyRemotePqV3Identity} from '../src/remote/pq-v3-identity.ts';
import {newIdentity, SealedSession as MacSealedSession} from '../src/remote/sealed-session.ts';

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

function fixture(local, cliHome) {
  const client = newIdentity(randomUUID()), host = newIdentity(randomUUID());
  const custody = cliHome && remotePqCustody(cliHome), clientPq = custody ? custody.identity(client.id) : generateKeyPairSync('ml-dsa-65');
  const hostPq = generateKeyPairSync('ml-dsa-65');
  const clientMlDsa = cliHome ? clientPq.publicKey : clientPq.publicKey.export({format: 'raw-public'});
  const kem = generateKeyPairSync('ml-kem-768');
  const clientEphemeral = newIdentity(randomUUID()), hostEphemeral = newIdentity(randomUUID());
  const relayHostId = local ? undefined : randomUUID();
  const scope = local ? JSON.stringify(['local', 'incarnation-1', createHash('sha256').update(host.publicKey).digest('base64url')])
    : JSON.stringify(['incarnation-1', 'user-1', relayHostId]);
  const binding = {phase: 'committed', ...remotePqCandidate({hostId: host.id, deviceId: client.id,
    ...(relayHostId ? {relayHostId} : {}), accountId: 42, scope, generation: 7,
    clientP256: b64(client.publicKey), hostP256: b64(host.publicKey),
    clientMlDsa: b64(clientMlDsa),
    hostMlDsa: b64(hostPq.publicKey.export({format: 'raw-public'}))})};
  const clientHello = Buffer.from(JSON.stringify({type: 'hello', v: 3, mode: 'resume', accountId: 42, deviceId: client.id,
    phonePub: binding.clientP256, mlDsaPub: binding.clientMlDsa, ephPub: b64(clientEphemeral.publicKey),
    nonce: b64(randomBytes(16)), kemPub: b64(kem.publicKey.export({format: 'raw-public'})),
    ...(local ? {scope: 'local'} : {})}));
  const {ciphertext, sharedKey} = encapsulate(kem.publicKey);
  const hostHello = Buffer.from(JSON.stringify({type: 'hello', v: 3, hostId: host.id, deviceId: client.id,
    ephPub: b64(hostEphemeral.publicKey), nonce: b64(randomBytes(16)), kemCt: b64(ciphertext),
    mlDsaPub: binding.hostMlDsa}));
  const pairing = custody && committedCli(custody, binding, local);
  return {custody, committed: pairing && custody.binding(pairing), binding, client, host, clientPq, hostPq, clientEphemeral, hostEphemeral, kem, ciphertext, sharedKey,
    hellos: {clientHello, hostHello}};
}

for (const local of [false, true]) test(`${local ? 'local' : 'account'} version 3 hellos bind both post-quantum signatures to the approved pairing`, () => {
  const {binding, clientPq, hostPq, hellos} = fixture(local);
  for (const [role, signer] of [['client', clientPq], ['host', hostPq]]) {
    const message = remotePqV3IdentityMessage(binding, role, hellos);
    const independent = remotePqMessage({role, ...hellos, clientP256: binding.clientP256, hostP256: binding.hostP256,
      accountId: binding.accountId, scope: binding.scope, generation: binding.generation});
    assert.deepEqual(message, independent);
    const signature = signRemotePqV3Identity(binding, role, hellos, signer.privateKey);
    assert.equal(verifyRemotePqV3Identity(binding, role, hellos, signature), true);
    assert.equal(verify(null, independent, signer.publicKey, signature), true);
    assert.equal(verifyRemotePqV3Identity({...binding, generation: 8}, role, hellos, signature), false);
    assert.equal(verifyRemotePqV3Identity(binding, role, hellos, Buffer.alloc(3309)), false);
  }
  assert.throws(() => signRemotePqV3Identity(binding, 'host', hellos, clientPq.privateKey), /signer/);
  assert.throws(() => remotePqV3IdentityMessage({...binding, phase: 'pending'}, 'client', hellos), /committed/);
  const auth = Buffer.from(JSON.stringify({type: 'auth', v: 3, proof: b64(randomBytes(32)),
    signature: b64(signRemotePqV3Identity(binding, 'client', hellos, clientPq.privateKey))}));
  assert.ok(auth.length > 4096 && auth.length <= 8192, `signed auth is ${auth.length} bytes`);
  assert.ok(hellos.clientHello.length <= 8192 && hellos.hostHello.length <= 8192);
});

test('version 3 rejects changed or noncanonical hello fields before a signature can be checked', () => {
  const {binding, hellos} = fixture(false);
  const changed = fields => ({...hellos, clientHello: Buffer.from(JSON.stringify({...JSON.parse(hellos.clientHello), ...fields}))});
  for (const fields of [{accountId: 43}, {mlDsaPub: b64(generateKeyPairSync('ml-dsa-65').publicKey.export({format: 'raw-public'}))},
    {kemPub: b64(randomBytes(1184))}, {scope: 'local'}, {extra: true}]) {
    assert.throws(() => remotePqV3IdentityMessage(binding, 'client', changed(fields)));
  }
  const duplicate = Buffer.from(hellos.clientHello.toString().replace('"v":3,', '"v":3,"v":3,'));
  assert.throws(() => remotePqV3IdentityMessage(binding, 'client', {...hellos, clientHello: duplicate}), /Noncanonical/);
  const invalidUtf8 = Buffer.concat([hellos.clientHello.subarray(0, -1), Buffer.from([0xff, 0x7d])]);
  assert.throws(() => remotePqV3IdentityMessage(binding, 'client', {...hellos, clientHello: invalidUtf8}), /UTF-8/);
  const hostChanged = Buffer.from(JSON.stringify({...JSON.parse(hellos.hostHello), hostId: randomUUID()}));
  assert.throws(() => remotePqV3IdentityMessage(binding, 'host', {...hellos, hostHello: hostChanged}), /identity changed/);
});

for (const local of [false, true]) test(`${local ? 'local' : 'account'} CLI and Mac independently verify each other’s version 3 identity`, t => {
  const home = mkdtempSync(join(tmpdir(), 'aux-pq-v3-cli-'));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  const {binding, hostPq, hellos, custody, committed} = fixture(local, home);
  const clientSignature = signRemotePqV3Client(custody, committed, hellos);
  assert.equal(verifyRemotePqV3Identity(binding, 'client', hellos, clientSignature), true);
  const hostSignature = signRemotePqV3Identity(binding, 'host', hellos, hostPq.privateKey);
  assert.equal(verifyRemotePqV3Host(committed, hellos, hostSignature), true);
  assert.equal(verifyRemotePqV3Host(committed, hellos, clientSignature), false);
  const changed = {...hellos, hostHello: Buffer.from(JSON.stringify({...JSON.parse(hellos.hostHello), nonce: b64(randomBytes(16))}))};
  assert.equal(verifyRemotePqV3Host(committed, changed, hostSignature), false);
  const invalidUtf8 = Buffer.concat([hellos.hostHello.subarray(0, -1), Buffer.from([0xff, 0x7d])]);
  assert.throws(() => verifyRemotePqV3Host(committed, {...hellos, hostHello: invalidUtf8}, hostSignature), /UTF-8/);
});

for (const local of [false, true]) test(`${local ? 'local' : 'account'} version 3 resumes with mutual proofs and a sealed command`, t => {
  const home = mkdtempSync(join(tmpdir(), 'aux-pq-v3-resume-'));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  const f = fixture(local, home);
  const agree = (privateKey, publicKey) => {
    const key = createECDH('prime256v1');
    key.setPrivateKey(privateKey);
    return key.computeSecret(publicKey);
  };
  const macKeys = deriveRemotePqSessionKeys(agree(f.hostEphemeral.privateKey, f.clientEphemeral.publicKey),
    agree(f.host.privateKey, f.client.publicKey), f.sharedKey, f.hellos.clientHello, f.hellos.hostHello);
  const openedKem = decapsulate(f.kem.privateKey, f.ciphertext);
  const cliKeys = remotePqSessionKeys({ephemeralShared: agree(f.clientEphemeral.privateKey, f.hostEphemeral.publicKey),
    staticShared: agree(f.client.privateKey, f.host.publicKey), kemShared: openedKem,
    clientHello: f.hellos.clientHello, hostHello: f.hellos.hostHello});
  for (const name of ['clientToHost', 'hostToClient', 'confirm', 'salt']) assert.deepEqual(macKeys[name], cliKeys[name]);
  const proof = (keys, role) => createHmac('sha256', keys.confirm).update(role).update(keys.salt).digest();
  assert.deepEqual(proof(macKeys, 'client'), proof(cliKeys, 'client'));
  assert.deepEqual(proof(cliKeys, 'host'), proof(macKeys, 'host'));
  assert.equal(verifyRemotePqV3Identity(f.binding, 'client', f.hellos,
    signRemotePqV3Client(f.custody, f.committed, f.hellos)), true);
  assert.equal(verifyRemotePqV3Host(f.committed, f.hellos,
    signRemotePqV3Identity(f.binding, 'host', f.hellos, f.hostPq.privateKey)), true);
  const route = {hostId: f.binding.hostId, deviceId: f.binding.deviceId, accountId: f.binding.accountId};
  const cli = new CliSealedSession(route, cliKeys.clientToHost, cliKeys.hostToClient, 3);
  const mac = new MacSealedSession(route, macKeys.hostToClient, macKeys.clientToHost, 'host', 3);
  const request = {ch: 'rpc', id: 'list-1', dir: 'req', path: 'sessions.list'};
  assert.deepEqual(mac.open(request, cli.seal(request, {...request, payload: {}})), {...request, payload: {}});
  const response = {...request, dir: 'res'};
  assert.deepEqual(cli.open(response, mac.seal(response, {...response, payload: {ok: true}})),
    {...response, payload: {ok: true}});
  f.sharedKey.fill(0);
  openedKem.fill(0);
});
