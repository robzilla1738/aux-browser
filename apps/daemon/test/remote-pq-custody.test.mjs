import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {remotePqMacCustody, nativeRemotePqStore} from '../src/remote/pq-custody.ts';
import {remotePqCandidate} from '../src/remote/pq-binding.ts';

const vector = JSON.parse(readFileSync(new URL('../../remote-cli/pq-migration-vector.json', import.meta.url), 'utf8'));
const key = (phase, candidate) => `aux.remote.pq.v1.binding.${phase}.${candidate.accountId}.${createHash('sha256').update(candidate.scope).digest('hex')}.${candidate.deviceId}.${candidate.generation}`;

function items() {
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

function fixture(store = items()) {
  const custody = remotePqMacCustody(store);
  const host = custody.identity(vector.hostId);
  const candidate = {
    hostId: vector.hostId, deviceId: vector.deviceId, relayHostId: vector.relayHostId,
    accountId: vector.accountId, scope: vector.scope, generation: vector.generation,
    clientP256: vector.clientP256, hostP256: vector.hostP256,
    clientMlDsa: vector.clientMlDsa, hostMlDsa: host.publicKey.toString('base64url'),
  };
  return {store, custody, host, candidate};
}

test('Mac ML-DSA identity survives restart and refuses a different paired Mac ID', () => {
  const {store, host} = fixture();
  assert.equal(remotePqMacCustody(store).identity(vector.hostId).publicKey.toString('base64url'), host.publicKey.toString('base64url'));
  assert.throws(() => remotePqMacCustody(store).identity(vector.deviceId), /identity is damaged/);
  store.values.set('aux.remote.pq.v1.identity', 'damaged');
  assert.throws(() => remotePqMacCustody(store).identity(vector.hostId));
});

test('pending and committed Mac bindings survive a crash and refuse substitution', () => {
  const {store, custody, candidate} = fixture();
  assert.equal(custody.binding(candidate.accountId, candidate.scope, candidate.deviceId, candidate.generation), undefined);
  assert.throws(() => custody.commit(candidate), /approval changed/);
  assert.equal(custody.pending(candidate).phase, 'pending');
  const restarted = remotePqMacCustody(store);
  assert.equal(restarted.binding(candidate.accountId, candidate.scope, candidate.deviceId, candidate.generation)?.phase, 'pending');
  assert.equal(restarted.pending(candidate).phase, 'pending');
  for (const changed of [{hostMlDsa: vector.hostMlDsa}]) {
    assert.throws(() => restarted.pending({...candidate, ...changed}));
    assert.throws(() => restarted.commit({...candidate, ...changed}));
  }
  assert.equal(restarted.commit(candidate).phase, 'committed');
  assert.equal(custody.pending(candidate).phase, 'committed');
  assert.equal(custody.commit(candidate).phase, 'committed');
  const nextScope = {...candidate, scope: JSON.stringify(['incarnation-2', 'user-1', vector.relayHostId])};
  assert.equal(custody.pending(nextScope).phase, 'pending');
  assert.equal(custody.binding(candidate.accountId, candidate.scope, candidate.deviceId, candidate.generation)?.phase, 'committed');
  const reapproved = {...candidate, generation: candidate.generation + 1};
  assert.equal(custody.binding(reapproved.accountId, reapproved.scope, reapproved.deviceId, reapproved.generation), undefined);
  assert.equal(custody.pending(reapproved).phase, 'pending');
  assert.equal(custody.commit(reapproved).phase, 'committed');
  assert.equal(custody.binding(candidate.accountId, candidate.scope, candidate.deviceId, candidate.generation)?.phase, 'committed');
});

test('orphaned commit and damaged pending item cannot grant authority', () => {
  const {store, custody, candidate} = fixture();
  const pending = key('pending', candidate);
  const committed = key('committed', candidate);
  store.values.set(committed, JSON.stringify(remotePqCandidate(candidate)));
  assert.throws(() => custody.binding(candidate.accountId, candidate.scope, candidate.deviceId, candidate.generation), /no pending/);
  store.values.set(pending, JSON.stringify(remotePqCandidate(candidate)));
  assert.equal(custody.binding(candidate.accountId, candidate.scope, candidate.deviceId, candidate.generation)?.phase, 'committed');
  store.values.set(pending, 'bad');
  assert.throws(() => custody.binding(candidate.accountId, candidate.scope, candidate.deviceId, candidate.generation));
  store.values.set(pending, JSON.stringify(remotePqCandidate({...candidate, generation: candidate.generation + 1})));
  assert.throws(() => custody.binding(candidate.accountId, candidate.scope, candidate.deviceId, candidate.generation), /damaged/);
});

test('a binding cannot name another Mac post-quantum identity', () => {
  const {store, custody, candidate} = fixture();
  const another = remotePqMacCustody(items()).identity(vector.hostId);
  const foreign = {...candidate, hostMlDsa: another.publicKey.toString('base64url')};
  assert.throws(() => custody.pending(foreign), /does not name this Mac identity/);
  store.values.set(key('pending', candidate), JSON.stringify(remotePqCandidate(foreign)));
  assert.throws(() => custody.binding(candidate.accountId, candidate.scope, candidate.deviceId, candidate.generation), /does not name this Mac identity/);
});

test('native reply adapter distinguishes absence, idempotence and conflict', () => {
  const values = items();
  const native = nativeRemotePqStore((command, body) => {
    const {key, data} = JSON.parse(body);
    if (command === 'secure-read') return JSON.stringify({data: values.read(key) ?? null});
    return JSON.stringify({status: values.add(key, data)});
  });
  assert.equal(native.read('key'), undefined);
  assert.equal(native.add('key', 'one'), 'added');
  assert.equal(native.add('key', 'one'), 'same');
  assert.equal(native.add('key', 'two'), 'changed');
  assert.equal(native.read('key'), 'one');
});
