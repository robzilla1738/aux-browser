// The Mac's post-quantum Remote Control custody: one ML-DSA-65 identity and add-only binding records per approved device and
// generation, in the native Keychain (AuxSecureStore.swift, families v6: read and add-absent-or-same only, never save or clear).
import {createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject} from 'node:crypto';
import {nativeBinding, nativeHostFunction} from '../native.ts';
import {readRemotePqBinding, remotePqCandidate, type RemotePqBinding} from './pq-binding.ts';

const IDENTITY = 'aux.remote.pq.v1.identity';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type Candidate = Omit<RemotePqBinding, 'phase'>;
type AddResult = 'added' | 'same' | 'changed';

export type RemotePqImmutableStore = {
  read(key: string): string | undefined;
  add(key: string, value: string): AddResult;
};

const item = (phase: 'pending' | 'committed', accountId: number, scope: string, deviceId: string, generation: number) => {
  if (!UUID.test(deviceId) || !Number.isSafeInteger(accountId) || accountId < 0 || !scope ||
      !Number.isSafeInteger(generation) || generation < 1) {
    throw new Error('Invalid paired device approval');
  }
  const digest = createHash('sha256').update(scope, 'utf8').digest('hex');
  return `aux.remote.pq.v1.binding.${phase}.${accountId}.${digest}.${deviceId}.${generation}`;
};

/** The native policy selects only source-known v6 PQ logical keys and rejects save/clear on them. */
export function nativeRemotePqStore(run: (command: string, json: string) => string): RemotePqImmutableStore {
  const call = (command: string, input: object) => {
    const reply = JSON.parse(run(command, JSON.stringify(input))) as {error?: unknown; data?: unknown; status?: unknown};
    if (reply.error !== undefined) throw new Error('Remote post-quantum secure storage failed');
    return reply;
  };
  return {
    read: key => {
      const data = call('secure-read', {key}).data;
      if (data === null) return undefined;
      if (typeof data !== 'string') throw new Error('Invalid Remote post-quantum secure storage reply');
      return data;
    },
    add: (key, value) => {
      const status = call('secure-add-absent-or-same', {key, data: value}).status;
      if (status !== 'added' && status !== 'same' && status !== 'changed') {
        throw new Error('Invalid Remote post-quantum secure storage reply');
      }
      return status;
    },
  };
}

const same = (left: Candidate, right: Candidate) => {
  const {phase: _phase, ...candidate} = left as RemotePqBinding;
  const {phase: _otherPhase, ...other} = right as RemotePqBinding;
  return JSON.stringify(candidate) === JSON.stringify(other);
};

/** Immutable identity and two add-only records per paired device. The old approval must be checked, and marked as having a
 * binding (custody.ts `markPq`), before pending(). */
export function remotePqMacCustody(store: RemotePqImmutableStore) {
  const savedIdentity = (hostId: string): {privateKey: KeyObject; publicKey: Buffer} => {
    if (!UUID.test(hostId)) throw new Error('Invalid paired Mac ID');
    const raw = store.read(IDENTITY);
    if (!raw) throw new Error('Mac post-quantum identity is missing');
    const record = JSON.parse(raw) as {hostId?: unknown; seed?: unknown; publicKey?: unknown};
    if (record.hostId !== hostId || typeof record.seed !== 'string' || typeof record.publicKey !== 'string') {
      throw new Error('Mac post-quantum identity is damaged');
    }
    const seed = Buffer.from(record.seed, 'base64url');
    try {
      if (seed.length !== 32 || seed.toString('base64url') !== record.seed) throw new Error('Invalid seed');
      const privateKey = createPrivateKey({key: seed, format: 'raw-seed', asymmetricKeyType: 'ml-dsa-65'});
      const publicKey = createPublicKey(privateKey).export({format: 'raw-public'});
      if (publicKey.toString('base64url') !== record.publicKey) throw new Error('Public key differs from seed');
      return {privateKey, publicKey};
    } catch { throw new Error('Mac post-quantum identity is damaged'); }
    finally { seed.fill(0); }
  };
  const ownKey = (candidate: Candidate) => {
    if (savedIdentity(candidate.hostId).publicKey.toString('base64url') !== candidate.hostMlDsa) {
      throw new Error('Mac post-quantum binding does not name this Mac identity');
    }
  };
  const parse = (raw: string, phase: 'pending' | 'committed', accountId: number, scope: string, deviceId: string, generation: number): RemotePqBinding => {
    const candidate = remotePqCandidate(JSON.parse(raw) as Candidate);
    if (JSON.stringify(candidate) !== raw || candidate.deviceId !== deviceId || candidate.accountId !== accountId ||
        candidate.scope !== scope || candidate.generation !== generation) {
      throw new Error('Mac post-quantum binding is damaged');
    }
    ownKey(candidate);
    return readRemotePqBinding({phase, ...candidate});
  };
  const binding = (accountId: number, scope: string, deviceId: string, generation: number): RemotePqBinding | undefined => {
    const pending = store.read(item('pending', accountId, scope, deviceId, generation));
    const committed = store.read(item('committed', accountId, scope, deviceId, generation));
    if (committed && !pending) throw new Error('Mac post-quantum commit has no pending approval');
    const previous = pending && parse(pending, 'pending', accountId, scope, deviceId, generation);
    if (!committed) return previous || undefined;
    const current = parse(committed, 'committed', accountId, scope, deviceId, generation);
    if (!previous || !same(previous, current)) throw new Error('Mac post-quantum approval changed');
    return current;
  };
  const checked = (candidate: Candidate): Candidate => {
    const value = remotePqCandidate(candidate);
    item('pending', value.accountId, value.scope, value.deviceId, value.generation);
    if (!UUID.test(value.hostId)) throw new Error('Invalid paired Mac ID');
    ownKey(value);
    return value;
  };
  return {
    identity(hostId: string): {privateKey: KeyObject; publicKey: Buffer} {
      if (!UUID.test(hostId)) throw new Error('Invalid paired Mac ID');
      if (store.read(IDENTITY)) return savedIdentity(hostId);
      const pair = generateKeyPairSync('ml-dsa-65');
      const seed = pair.privateKey.export({format: 'raw-seed'});
      try {
        const saved = JSON.stringify({hostId, seed: seed.toString('base64url'),
          publicKey: pair.publicKey.export({format: 'raw-public'}).toString('base64url')});
        store.add(IDENTITY, saved);
        return savedIdentity(hostId);
      } finally { seed.fill(0); }
    },
    binding,
    pending(candidate: Candidate): RemotePqBinding {
      const value = checked(candidate), current = binding(value.accountId, value.scope, value.deviceId, value.generation);
      if (current) {
        if (!same(current, value)) throw new Error('Mac post-quantum approval changed');
        return current;
      }
      const result = store.add(item('pending', value.accountId, value.scope, value.deviceId, value.generation), JSON.stringify(value));
      if (result === 'changed') throw new Error('Mac post-quantum approval changed');
      const saved = binding(value.accountId, value.scope, value.deviceId, value.generation);
      if (!saved || !same(saved, value)) throw new Error('Mac post-quantum approval changed');
      return saved;
    },
    commit(candidate: Candidate): RemotePqBinding {
      const value = checked(candidate), current = binding(value.accountId, value.scope, value.deviceId, value.generation);
      if (!current || !same(current, value)) throw new Error('Mac post-quantum approval changed');
      if (current.phase === 'committed') return current;
      const result = store.add(item('committed', value.accountId, value.scope, value.deviceId, value.generation), JSON.stringify(value));
      if (result === 'changed') throw new Error('Mac post-quantum approval changed');
      const saved = binding(value.accountId, value.scope, value.deviceId, value.generation);
      if (!saved || saved.phase !== 'committed' || !same(saved, value)) throw new Error('Mac post-quantum approval changed');
      return saved;
    },
  };
}

/** The daemon's custody on the native store, beside its pairing custody (custody.ts `daemonRemoteCustody`); none outside Aux. */
export function daemonRemotePqCustody() {
  const binding = nativeBinding();
  if (!binding) return undefined;
  return remotePqMacCustody(nativeRemotePqStore((command, json) => nativeHostFunction<(command: string, json: string) => string>(binding, 'run')(command, json)));
}
