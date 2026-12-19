// The portable CLI's version 3 identity proof: ML-DSA-65 over both exact hellos and the committed binding they resume.
import {ECDH, sign, verify} from 'node:crypto';
import {mlDsaPublicKey, mlKemPublicKey, remotePqMessage} from './pq-remote.mjs';

const MAX_HELLO_BYTES = 8192, SIGNATURE_BYTES = 3309;

function frame(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_HELLO_BYTES) throw new Error('Invalid version 3 hello');
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error('Invalid version 3 UTF-8');
  const value = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value) !== text) {
    throw new Error('Noncanonical version 3 hello');
  }
  return value;
}

function exact(text, size, name) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) throw new Error(`Invalid ${name}`);
  const bytes = Buffer.from(text, 'base64url');
  if (bytes.length !== size || bytes.toString('base64url') !== text) throw new Error(`Invalid ${name}`);
  return bytes;
}

function fields(value, names) {
  if (Object.keys(value).length !== names.length || names.some(name => !Object.hasOwn(value, name))) {
    throw new Error('Unexpected version 3 hello fields');
  }
}

function message(binding, role, {clientHello, hostHello}) {
  if (!binding || binding.phase !== 'committed') throw new Error('Version 3 requires a committed pairing');
  const client = frame(clientHello), host = frame(hostHello);
  const local = JSON.parse(binding.scope)[0] === 'local';
  fields(client, ['type', 'v', 'mode', 'accountId', 'deviceId', 'phonePub', 'mlDsaPub', 'ephPub', 'nonce', 'kemPub',
    ...local ? ['scope'] : []]);
  fields(host, ['type', 'v', 'hostId', 'deviceId', 'ephPub', 'nonce', 'kemCt', 'mlDsaPub']);
  if (client.type !== 'hello' || client.v !== 3 || client.mode !== 'resume' ||
      client.accountId !== binding.accountId || client.deviceId !== binding.deviceId ||
      client.phonePub !== binding.clientP256 || client.mlDsaPub !== binding.clientMlDsa ||
      (local ? client.scope !== 'local' : client.scope !== undefined) ||
      host.type !== 'hello' || host.v !== 3 || host.hostId !== binding.hostId ||
      host.deviceId !== binding.deviceId || host.mlDsaPub !== binding.hostMlDsa) {
    throw new Error('Version 3 pairing identity changed');
  }
  for (const [text, name] of [[client.ephPub, 'client ephemeral key'], [host.ephPub, 'Mac ephemeral key']]) {
    const key = exact(text, 65, name);
    if (key[0] !== 4) throw new Error(`Invalid ${name}`);
    try { ECDH.convertKey(key, 'prime256v1'); }
    catch { throw new Error(`Invalid ${name}`); }
  }
  exact(client.nonce, 16, 'client nonce');
  exact(host.nonce, 16, 'Mac nonce');
  mlKemPublicKey(exact(client.kemPub, 1184, 'client ML-KEM key'));
  exact(host.kemCt, 1088, 'Mac ciphertext');
  return {bytes: remotePqMessage({role, clientHello, hostHello, clientP256: binding.clientP256,
    hostP256: binding.hostP256, accountId: binding.accountId, scope: binding.scope, generation: binding.generation})};
}

/** `custody` and `binding` are pq-remote.mjs's: this machine's key signs only for the binding it committed. */
export function signRemotePqV3Client(custody, binding, hellos) {
  const {bytes} = message(binding, 'client', hellos);
  const identity = custody.identity(binding.deviceId);
  if (identity.publicKey.toString('base64url') !== binding.clientMlDsa) throw new Error('Version 3 device identity changed');
  return sign(null, bytes, identity.privateKey);
}

export function verifyRemotePqV3Host(binding, hellos, signature) {
  const {bytes} = message(binding, 'host', hellos);
  if (!Buffer.isBuffer(signature) || signature.length !== SIGNATURE_BYTES) return false;
  return verify(null, bytes, mlDsaPublicKey(Buffer.from(binding.hostMlDsa, 'base64url')), signature);
}
