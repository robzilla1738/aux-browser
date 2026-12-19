import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync} from 'node:crypto';
import {test} from 'node:test';
import {committedRemotePqBinding, pendingRemotePqBinding, readRemotePqBinding} from '../src/remote/pq-binding.ts';
import {newIdentity} from '../src/remote/sealed-session.ts';

const mlDsa = () => generateKeyPairSync('ml-dsa-65').publicKey.export({format: 'raw-public'}).toString('base64url');
const candidate = {
  hostId: 'mac-1', deviceId: 'phone-1', relayHostId: 'relay-host-1', accountId: 42,
  scope: JSON.stringify(['incarnation-1', 'user-1', 'relay-host-1']), generation: 7,
  clientP256: newIdentity('phone-1').publicKey.toString('base64url'),
  hostP256: newIdentity('mac-1').publicKey.toString('base64url'),
  clientMlDsa: mlDsa(), hostMlDsa: mlDsa(),
};

test('a crash retry keeps the same pending key and commit is one-way', () => {
  const pending = pendingRemotePqBinding(undefined, candidate);
  assert.equal(pending.phase, 'pending');
  assert.deepEqual(pendingRemotePqBinding(JSON.parse(JSON.stringify(pending)), candidate), pending);
  assert.throws(() => committedRemotePqBinding(undefined, candidate), /binding changed/);
  const committed = committedRemotePqBinding(pending, candidate);
  assert.equal(committed.phase, 'committed');
  assert.deepEqual(committedRemotePqBinding(committed, candidate), committed);
  assert.deepEqual(pendingRemotePqBinding(committed, candidate), committed);
});

test('a different key, device or approval cannot inherit an existing binding', () => {
  const pending = pendingRemotePqBinding(undefined, candidate);
  for (const changed of [
    {clientMlDsa: mlDsa()},
    {hostMlDsa: mlDsa()},
    {clientP256: newIdentity('other').publicKey.toString('base64url')},
    {hostId: 'other-mac'},
    {relayHostId: 'other-relay'},
    {deviceId: 'other-device'},
    {accountId: 43},
    {scope: 'local'},
    {generation: 8},
  ]) {
    assert.throws(() => pendingRemotePqBinding(pending, {...candidate, ...changed}));
    assert.throws(() => committedRemotePqBinding(pending, {...candidate, ...changed}));
  }
});

test('malformed stored keys or phases do not become a new pairing', () => {
  const pending = pendingRemotePqBinding(undefined, candidate);
  for (const changed of [
    {clientMlDsa: 'bad'},
    {hostP256: 'bad'},
    {scope: ''},
    {generation: 0},
  ]) assert.throws(() => pendingRemotePqBinding(undefined, {...candidate, ...changed}));
  assert.throws(() => readRemotePqBinding({...pending, phase: 'legacy'}), /binding phase/);
  assert.throws(() => pendingRemotePqBinding({...pending, clientMlDsa: 'bad'}, candidate));
  assert.throws(() => committedRemotePqBinding({...pending, scope: 'other'}, candidate));
});

test('local scope binds the old Mac key without a relay enrollment ID', () => {
  const local = {...candidate, relayHostId: undefined,
    scope: JSON.stringify(['local', 'incarnation-1', createHash('sha256').update(Buffer.from(candidate.hostP256, 'base64url')).digest('base64url')])};
  const pending = pendingRemotePqBinding(undefined, local);
  assert.equal(pending.relayHostId, undefined);
  assert.equal(committedRemotePqBinding(pending, local).phase, 'committed');
  assert.throws(() => pendingRemotePqBinding(undefined, {...local, relayHostId: 'relay-host-1'}), /Local approval scope/);
  assert.throws(() => pendingRemotePqBinding(undefined, {...local, scope: JSON.stringify(['local', 'incarnation-1', 'wrong'])}), /Local approval scope/);
  assert.throws(() => pendingRemotePqBinding(undefined, {...candidate, scope: JSON.stringify(['incarnation-1', 'user-1', 'wrong'])}), /Account approval scope/);
});
