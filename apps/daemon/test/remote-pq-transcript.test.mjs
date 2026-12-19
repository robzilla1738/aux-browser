import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, sign, verify} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {SealedSession as CliSealedSession} from '../../remote-cli/aux.mjs';
import {remotePqSessionKeys} from '../../remote-cli/pq-remote.mjs';
import {deriveRemotePqSessionKeys, remoteIdentityMessage} from '../src/remote/pq-transcript.ts';
import {deriveHandshakeKeys, SealedSession as MacSealedSession} from '../src/remote/sealed-session.ts';

/** Shared byte vector for the future Swift and portable CLI implementations. */
const vector = JSON.parse(readFileSync(new URL('./remote-pq-transcript.json', import.meta.url), 'utf8'));
const fields = {
  role: 'client',
  clientHello: Buffer.from(vector.clientHelloUtf8),
  hostHello: Buffer.from(vector.hostHelloUtf8),
  clientP256: Buffer.from(vector.clientP256Hex, 'hex'),
  hostP256: Buffer.from(vector.hostP256Hex, 'hex'),
  accountId: vector.accountId,
  scope: vector.scope,
  generation: vector.generation,
};

test('version 3 identity transcript has an exact byte-level vector', () => {
  const message = remoteIdentityMessage(fields);
  assert.equal(message.subarray(0, 23).toString('ascii'), 'Aux remote identity v3\0');
  assert.equal(createHash('sha256').update(message).digest('hex'), vector.clientMessageSha256);
  assert.equal(createHash('sha256').update(remoteIdentityMessage({...fields, role: 'host'})).digest('hex'), vector.hostMessageSha256);
  assert.equal(message.length, 23 + 1 + 4 + fields.clientHello.length + 4 + fields.hostHello.length + 130 + 8 + 4 + Buffer.byteLength(fields.scope) + 8);
});

test('signature binds role, both hellos, old identities, account and approval', () => {
  const {privateKey, publicKey} = generateKeyPairSync('ml-dsa-65');
  const message = remoteIdentityMessage(fields);
  const signature = sign(null, message, privateKey);
  assert.equal(verify(null, message, publicKey, signature), true);
  for (const changed of [
    {role: 'host'},
    {clientHello: Buffer.from('{}')},
    {hostHello: Buffer.from('{}')},
    {clientP256: fields.hostP256},
    {hostP256: fields.clientP256},
    {accountId: 43},
    {scope: 'local'},
    {generation: 8},
  ]) assert.equal(verify(null, remoteIdentityMessage({...fields, ...changed}), publicKey, signature), false);
});

test('malformed identity and approval inputs cannot produce a transcript', () => {
  for (const changed of [
    {role: 'relay'},
    {clientP256: Buffer.alloc(65)},
    {hostP256: Buffer.alloc(64)},
    {accountId: -1},
    {accountId: Number.MAX_SAFE_INTEGER + 1},
    {scope: ''},
    {scope: '\ud800'},
    {generation: 0},
  ]) assert.throws(() => remoteIdentityMessage({...fields, ...changed}));
});

test('Mac and CLI version 3 key schedules agree and cannot omit ML-KEM or reuse version 2 keys', () => {
  const ephemeral = Buffer.alloc(32, 1), staticShared = Buffer.alloc(32, 2), kem = Buffer.alloc(32, 3);
  const mac = deriveRemotePqSessionKeys(ephemeral, staticShared, kem, fields.clientHello, fields.hostHello);
  const cli = remotePqSessionKeys({ephemeralShared: ephemeral, staticShared, kemShared: kem,
    clientHello: fields.clientHello, hostHello: fields.hostHello});
  for (const name of ['clientToHost', 'hostToClient', 'confirm', 'salt']) assert.deepEqual(mac[name], cli[name]);
  assert.equal(createHash('sha256').update(Buffer.concat([mac.clientToHost, mac.hostToClient, mac.confirm])).digest('hex'), vector.sessionKeySha256);
  assert.notDeepEqual(mac.clientToHost, deriveHandshakeKeys(ephemeral, staticShared, fields.clientHello, fields.hostHello, undefined, kem).clientToHost);
  assert.notDeepEqual(mac.clientToHost, deriveRemotePqSessionKeys(ephemeral, staticShared, kem,
    fields.clientHello, Buffer.concat([fields.hostHello, Buffer.from('changed')])).clientToHost);
  assert.throws(() => deriveRemotePqSessionKeys(ephemeral, staticShared, Buffer.alloc(0), fields.clientHello, fields.hostHello), /ML-KEM/);
  assert.throws(() => remotePqSessionKeys({ephemeralShared: ephemeral, staticShared, clientHello: fields.clientHello,
    hostHello: fields.hostHello}), /ML-KEM/);
});

test('version 3 sealed frames cross Mac and CLI codecs but not version 2 AAD', () => {
  const keys = deriveRemotePqSessionKeys(Buffer.alloc(32, 1), Buffer.alloc(32, 2), Buffer.alloc(32, 3),
    fields.clientHello, fields.hostHello);
  const route = {hostId: 'host', deviceId: 'device', accountId: 42};
  const client = new CliSealedSession(route, keys.clientToHost, keys.hostToClient, 3);
  const host = new MacSealedSession(route, keys.hostToClient, keys.clientToHost, 'host', 3);
  const request = {ch: 'rpc', id: 'r1', dir: 'req', path: 'sessions.list'};
  const clientFrame = client.seal(request, {...request, payload: {}});
  assert.deepEqual(host.open(request, clientFrame), {...request, payload: {}});
  assert.throws(() => new MacSealedSession(route, keys.hostToClient, keys.clientToHost, 'host').open(request, clientFrame), /authentication failed/);
  const reply = {...request, dir: 'res'};
  const hostFrame = host.seal(reply, {...reply, payload: {ok: true}});
  assert.deepEqual(client.open(reply, hostFrame), {...reply, payload: {ok: true}});
  assert.throws(() => new CliSealedSession(route, keys.clientToHost, keys.hostToClient).open(reply, hostFrame));
  const legacyClient = new CliSealedSession(route, keys.clientToHost, keys.hostToClient);
  const legacyHost = new MacSealedSession(route, keys.hostToClient, keys.clientToHost, 'host');
  assert.deepEqual(legacyHost.open(request, legacyClient.seal(request, {...request, payload: {legacy: true}})),
    {...request, payload: {legacy: true}});
  assert.throws(() => new CliSealedSession(route, keys.clientToHost, keys.hostToClient, 4), /version/);
});
