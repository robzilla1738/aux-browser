import {createHash, createPublicKey} from 'node:crypto';
import {validatePublicKey} from './sealed-session.ts';

export type RemotePqBinding = Readonly<{
  phase: 'pending' | 'committed';
  hostId: string;
  deviceId: string;
  relayHostId?: string;
  accountId: number;
  scope: string;
  generation: number;
  clientP256: string;
  hostP256: string;
  clientMlDsa: string;
  hostMlDsa: string;
}>;

function canonicalKey(value: unknown, size: number, name: string, check: (key: Buffer) => void): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error(`Invalid ${name}`);
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length !== size || bytes.toString('base64url') !== value) throw new Error(`Invalid ${name}`);
  try { check(bytes); }
  catch { throw new Error(`Invalid ${name}`); }
  return value;
}

/** Whether an approval scope can carry a binding: the exact Mac custody value, bound to this Mac's key (local) or its relay
 * enrollment (account). Throws otherwise. */
export function remotePqScope(scope: unknown, hostP256: Buffer, relayHostId: string | undefined): void {
  if (typeof scope !== 'string' || !scope || Buffer.from(scope, 'utf8').toString('utf8') !== scope) throw new Error('Invalid pairing scope');
  let parts: unknown;
  try { parts = JSON.parse(scope); }
  catch { throw new Error('Invalid stored approval scope'); }
  if (!Array.isArray(parts) || parts.length !== 3 || parts.some(part => typeof part !== 'string' || !part) || JSON.stringify(parts) !== scope) {
    throw new Error('Invalid stored approval scope');
  }
  if (parts[0] === 'local') {
    if (relayHostId !== undefined || parts[2] !== createHash('sha256').update(hostP256).digest('base64url')) {
      throw new Error('Local approval scope does not match the Mac');
    }
  } else if (typeof relayHostId !== 'string' || !relayHostId || parts[2] !== relayHostId) {
    throw new Error('Account approval scope does not match the relay enrollment');
  }
}

/** Validate a durable candidate; crypto proofs and approval lookup must happen before this call. */
export function remotePqCandidate(value: Omit<RemotePqBinding, 'phase'>): Omit<RemotePqBinding, 'phase'> {
  if (!value || typeof value !== 'object') throw new Error('Invalid pairing binding');
  if (typeof value.hostId !== 'string' || !value.hostId || typeof value.deviceId !== 'string' || !value.deviceId) {
    throw new Error('Invalid pairing IDs');
  }
  if (!Number.isSafeInteger(value.accountId) || value.accountId < 0 ||
      !Number.isSafeInteger(value.generation) || value.generation < 1) throw new Error('Invalid pairing approval');
  const p256 = (key: Buffer) => { validatePublicKey(key); };
  const mlDsa = (key: Buffer) => { createPublicKey({key, format: 'raw-public', asymmetricKeyType: 'ml-dsa-65'}); };
  const hostKey = canonicalKey(value.hostP256, 65, 'host P-256 key', p256);
  remotePqScope(value.scope, Buffer.from(hostKey, 'base64url'), value.relayHostId);
  return Object.freeze({
    hostId: value.hostId,
    deviceId: value.deviceId,
    ...(value.relayHostId === undefined ? {} : {relayHostId: value.relayHostId}),
    accountId: value.accountId,
    scope: value.scope,
    generation: value.generation,
    clientP256: canonicalKey(value.clientP256, 65, 'client P-256 key', p256),
    hostP256: hostKey,
    clientMlDsa: canonicalKey(value.clientMlDsa, 1952, 'client ML-DSA key', mlDsa),
    hostMlDsa: canonicalKey(value.hostMlDsa, 1952, 'host ML-DSA key', mlDsa),
  });
}

/** Parse a stored record without granting authority to missing or malformed fields. */
export function readRemotePqBinding(value: unknown): RemotePqBinding {
  if (!value || typeof value !== 'object' || !('phase' in value) ||
      (value.phase !== 'pending' && value.phase !== 'committed')) throw new Error('Invalid Remote Control binding phase');
  const checked = remotePqCandidate(value as RemotePqBinding);
  return Object.freeze({phase: value.phase, ...checked});
}

function sameBinding(current: RemotePqBinding, candidate: Omit<RemotePqBinding, 'phase'>): boolean {
  return Object.keys(candidate).every(key => current[key as keyof RemotePqBinding] === candidate[key as keyof typeof candidate]);
}

/** A pending write is idempotent; a different key or approval can never replace it implicitly. */
export function pendingRemotePqBinding(current: RemotePqBinding | undefined, candidate: Omit<RemotePqBinding, 'phase'>): RemotePqBinding {
  const checked = remotePqCandidate(candidate);
  if (current) {
    const stored = readRemotePqBinding(current);
    if (!sameBinding(stored, checked)) throw new Error('Remote Control post-quantum binding changed');
    return stored;
  }
  return Object.freeze({phase: 'pending' as const, ...checked});
}

/** Commit only the exact pending binding after the required peer acknowledgement. */
export function committedRemotePqBinding(current: RemotePqBinding | undefined, candidate: Omit<RemotePqBinding, 'phase'>): RemotePqBinding {
  const checked = remotePqCandidate(candidate);
  if (!current) throw new Error('Remote Control post-quantum binding changed');
  const stored = readRemotePqBinding(current);
  if (!sameBinding(stored, checked)) throw new Error('Remote Control post-quantum binding changed');
  if (stored.phase === 'committed') return stored;
  return Object.freeze({...checked, phase: 'committed' as const});
}
