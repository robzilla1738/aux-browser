// The version 3 identity proof: both ML-DSA-65 signatures over the exact hellos and the committed pairing.
import {createPublicKey, sign, verify, type KeyObject} from 'node:crypto';
import {readRemotePqBinding, type RemotePqBinding} from './pq-binding.ts';
import {remoteIdentityMessage} from './pq-transcript.ts';
import {kemPublicKey, ML_KEM_768, validatePublicKey} from './sealed-session.ts';

const MAX_V3_HANDSHAKE_FRAME = 8192;
const SIGNATURE_BYTES = 3309;
type Role = 'client' | 'host';
type Hellos = {clientHello: Buffer; hostHello: Buffer};

function frame(bytes: Buffer): Record<string, unknown> {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_V3_HANDSHAKE_FRAME) throw new Error('Invalid version 3 hello');
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error('Invalid version 3 UTF-8');
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value) !== text) {
    throw new Error('Noncanonical version 3 hello');
  }
  return value as Record<string, unknown>;
}

function exact(text: unknown, size: number, name: string): Buffer {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) throw new Error(`Invalid ${name}`);
  const bytes = Buffer.from(text, 'base64url');
  if (bytes.length !== size || bytes.toString('base64url') !== text) throw new Error(`Invalid ${name}`);
  return bytes;
}

function fields(value: Record<string, unknown>, names: string[]): void {
  if (Object.keys(value).length !== names.length || names.some(name => !Object.hasOwn(value, name))) {
    throw new Error('Unexpected version 3 hello fields');
  }
}

/** Validate both exact wire hellos against the committed approval before either identity is signed or trusted. */
export function remotePqV3IdentityMessage(binding: RemotePqBinding, role: Role, {clientHello, hostHello}: Hellos): Buffer {
  const paired = readRemotePqBinding(binding);
  if (paired.phase !== 'committed') throw new Error('Version 3 requires a committed pairing');
  const client = frame(clientHello), host = frame(hostHello);
  const local = JSON.parse(paired.scope)[0] === 'local';
  fields(client, ['type', 'v', 'mode', 'accountId', 'deviceId', 'phonePub', 'mlDsaPub', 'ephPub', 'nonce', 'kemPub',
    ...local ? ['scope'] : []]);
  fields(host, ['type', 'v', 'hostId', 'deviceId', 'ephPub', 'nonce', 'kemCt', 'mlDsaPub']);
  if (client.type !== 'hello' || client.v !== 3 || client.mode !== 'resume' ||
      client.accountId !== paired.accountId || client.deviceId !== paired.deviceId ||
      client.phonePub !== paired.clientP256 || client.mlDsaPub !== paired.clientMlDsa ||
      (local ? client.scope !== 'local' : client.scope !== undefined) ||
      host.type !== 'hello' || host.v !== 3 || host.hostId !== paired.hostId ||
      host.deviceId !== paired.deviceId || host.mlDsaPub !== paired.hostMlDsa) {
    throw new Error('Version 3 pairing identity changed');
  }
  validatePublicKey(exact(client.ephPub, 65, 'client ephemeral key'));
  validatePublicKey(exact(host.ephPub, 65, 'Mac ephemeral key'));
  exact(client.nonce, 16, 'client nonce');
  exact(host.nonce, 16, 'Mac nonce');
  kemPublicKey(client.kemPub);
  exact(host.kemCt, ML_KEM_768.ciphertext, 'Mac ciphertext');
  return remoteIdentityMessage({role, clientHello, hostHello,
    clientP256: Buffer.from(paired.clientP256, 'base64url'), hostP256: Buffer.from(paired.hostP256, 'base64url'),
    accountId: paired.accountId, scope: paired.scope, generation: paired.generation});
}

/** Sign only with the saved key named by this exact committed pairing. */
export function signRemotePqV3Identity(binding: RemotePqBinding, role: Role, hellos: Hellos, privateKey: KeyObject): Buffer {
  const message = remotePqV3IdentityMessage(binding, role, hellos);
  const expected = role === 'client' ? binding.clientMlDsa : binding.hostMlDsa;
  if (createPublicKey(privateKey).export({format: 'raw-public'}).toString('base64url') !== expected) {
    throw new Error('Version 3 signer is not the paired identity');
  }
  return sign(null, message, privateKey);
}

/** Malformed proofs fail closed; a wrong signature never grants a session. */
export function verifyRemotePqV3Identity(binding: RemotePqBinding, role: Role, hellos: Hellos, signature: Buffer): boolean {
  const message = remotePqV3IdentityMessage(binding, role, hellos);
  if (!Buffer.isBuffer(signature) || signature.length !== SIGNATURE_BYTES) return false;
  const publicKey = Buffer.from(role === 'client' ? binding.clientMlDsa : binding.hostMlDsa, 'base64url');
  return verify(null, message, createPublicKey({key: publicKey, format: 'raw-public', asymmetricKeyType: 'ml-dsa-65'}), signature);
}
