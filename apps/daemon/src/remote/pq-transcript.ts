import {createHash, hkdfSync} from 'node:crypto';
import {validatePublicKey} from './sealed-session.ts';
import type {HandshakeKeys} from './sealed-session.ts';

const DOMAIN = Buffer.from('Aux remote identity v3\0', 'ascii');
const KEY_INFO = 'aux remote v3 hybrid keys';
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

function uint64(value: number, minimum: number, name: string): Buffer {
  if (!Number.isSafeInteger(value) || value < minimum || value > MAX_SAFE) throw new Error(`Invalid ${name}`);
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(value));
  return bytes;
}

function sized(bytes: Uint8Array, name: string): Buffer {
  if (!(bytes instanceof Uint8Array) || bytes.length > 0xffffffff) throw new Error(`Invalid ${name}`);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

/** Exact ML-DSA-65 preimage for a version 3 authenticated Remote Control handshake.
 * The caller must validate both hello structures against its durable pairing before signing or verifying. */
export function remoteIdentityMessage({role, clientHello, hostHello, clientP256, hostP256, accountId, scope, generation}: {
  role: 'client' | 'host'; clientHello: Uint8Array; hostHello: Uint8Array; clientP256: Uint8Array; hostP256: Uint8Array;
  accountId: number; scope: string; generation: number;
}): Buffer {
  if (role !== 'client' && role !== 'host') throw new Error('Invalid Remote Control role');
  if (typeof scope !== 'string' || scope.length === 0) throw new Error('Invalid Remote Control scope');
  const scopeBytes = Buffer.from(scope, 'utf8');
  if (scopeBytes.toString('utf8') !== scope) throw new Error('Invalid Remote Control scope');
  return Buffer.concat([
    DOMAIN,
    Buffer.from([role === 'client' ? 1 : 2]),
    sized(clientHello, 'client hello'),
    sized(hostHello, 'host hello'),
    validatePublicKey(clientP256),
    validatePublicKey(hostP256),
    uint64(accountId, 0, 'account ID'),
    sized(scopeBytes, 'approval scope'),
    uint64(generation, 1, 'approval generation'),
  ]);
}

/** Version 3 requires all three 32-byte contributions; the signed hellos are the salt, not a caller-supplied digest. */
export function deriveRemotePqSessionKeys(ephemeralShared: Uint8Array, staticShared: Uint8Array, kemShared: Uint8Array,
  clientHello: Uint8Array, hostHello: Uint8Array): HandshakeKeys {
  if ([ephemeralShared, staticShared, kemShared].some(secret => !(secret instanceof Uint8Array) || secret.length !== 32)) {
    throw new Error('Version 3 requires P-256 and ML-KEM shared secrets');
  }
  const salt = createHash('sha256').update(clientHello).update(hostHello).digest();
  const input = Buffer.concat([ephemeralShared, staticShared, kemShared]);
  let material: Buffer;
  try { material = Buffer.from(hkdfSync('sha256', input, salt, KEY_INFO, 96)); }
  finally { input.fill(0); }
  return {clientToHost: material.subarray(0, 32), hostToClient: material.subarray(32, 64), confirm: material.subarray(64, 96), salt};
}
