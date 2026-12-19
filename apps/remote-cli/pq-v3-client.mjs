// The portable CLI's version 3 resume: a pairing whose binding is committed (pq-remote.mjs) resumes only this way, both
// hellos signed with ML-DSA-65 over the binding (the Mac's side is apps/daemon/src/remote/pq-v3-host.ts).
// ML-KEM through the module object: a named import of `decapsulate` would stop aux loading at all on a Node without it (22),
// which keeps version 2 (pq-remote.mjs `remotePqWorks`).
import nodeCrypto, {createECDH, createHmac, generateKeyPairSync, randomBytes, timingSafeEqual} from 'node:crypto';
import {mlKemRaw, remotePqSessionKeys} from './pq-remote.mjs';
import {signRemotePqV3Client, verifyRemotePqV3Host} from './pq-v3-identity.mjs';

/** Version 3 hellos and welcomes carry ML-DSA keys and signatures: up to 8,192 bytes, where version 2's are 4,096. */
export const MAX_V3_HANDSHAKE_FRAME = 8192;

function exact(text, length) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) throw new Error('Invalid version 3 field');
  const bytes = Buffer.from(text, 'base64url');
  if (bytes.length !== length || bytes.toString('base64url') !== text) throw new Error('Invalid version 3 field');
  return bytes;
}

function frame(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_V3_HANDSHAKE_FRAME) throw new Error('Invalid version 3 frame');
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error('Invalid version 3 UTF-8');
  const value = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value) !== text)
    throw new Error('Noncanonical version 3 frame');
  return value;
}

/** The resume of `pairing` (a custody instance) with its committed binding. `clientPrivateP256` is the device key kept in
 * pairings.json, which CLIs before this one saved without left padding; it must still be the key the binding names.
 * The session keys come back from `acceptWelcome` once the Mac has proved its binding. */
export function startRemotePqV3Client({custody, pairing, clientPrivateP256}) {
  const binding = custody.binding(pairing);
  if (binding?.phase !== 'committed') throw new Error('Version 3 requires a committed pairing');
  const scalar = Buffer.from(clientPrivateP256, 'base64url');
  const oldStatic = createECDH('prime256v1');
  try {
    if (!scalar.length || scalar.length > 32) throw new Error('Version 3 device key changed');
    oldStatic.setPrivateKey(Buffer.concat([Buffer.alloc(32 - scalar.length), scalar]));
  } finally { scalar.fill(0); }
  if (oldStatic.getPublicKey().toString('base64url') !== binding.clientP256) throw new Error('Version 3 device key changed');
  const ephemeral = createECDH('prime256v1');
  ephemeral.generateKeys();
  const kem = generateKeyPairSync('ml-kem-768');
  const local = JSON.parse(binding.scope)[0] === 'local';
  const clientHello = Buffer.from(JSON.stringify({type: 'hello', v: 3, mode: 'resume', accountId: binding.accountId,
    deviceId: binding.deviceId, phonePub: binding.clientP256, mlDsaPub: binding.clientMlDsa,
    ephPub: ephemeral.getPublicKey().toString('base64url'), nonce: randomBytes(16).toString('base64url'),
    kemPub: mlKemRaw(kem.publicKey).toString('base64url'), ...(local ? {scope: 'local'} : {})}));
  let helloUsed = false;
  return {clientHello, acceptHostHello(hostHello) {
    if (helloUsed) throw new Error('Version 3 Mac hello already consumed');
    helloUsed = true;
    const host = frame(hostHello);
    const hellos = {clientHello, hostHello};
    // The signer checks both exact hellos against the committed binding before any shared secret is accepted.
    const clientSignature = signRemotePqV3Client(custody, binding, hellos);
    let ephemeralShared, staticShared, kemShared, keys;
    try {
      ephemeralShared = ephemeral.computeSecret(exact(host.ephPub, 65));
      staticShared = oldStatic.computeSecret(Buffer.from(binding.hostP256, 'base64url'));
      kemShared = nodeCrypto.decapsulate(kem.privateKey, exact(host.kemCt, 1088));
      keys = remotePqSessionKeys({ephemeralShared, staticShared, kemShared, clientHello, hostHello});
    } finally {
      ephemeralShared?.fill(0); staticShared?.fill(0); kemShared?.fill(0);
    }
    const auth = Buffer.from(JSON.stringify({type: 'auth', v: 3,
      proof: createHmac('sha256', keys.confirm).update('client').update(keys.salt).digest('base64url'),
      signature: clientSignature.toString('base64url')}));
    let welcomeUsed = false;
    return {auth, acceptWelcome(welcomeBytes) {
      if (welcomeUsed) throw new Error('Version 3 Mac welcome already consumed');
      welcomeUsed = true;
      try {
        const welcome = frame(welcomeBytes);
        const expected = createHmac('sha256', keys.confirm).update('host').update(keys.salt).digest();
        const proof = exact(welcome.proof, 32);
        if (Object.keys(welcome).length !== 5 || welcome.type !== 'welcome' || welcome.v !== 3 ||
            welcome.hostId !== binding.hostId || !Object.hasOwn(welcome, 'signature') ||
            !timingSafeEqual(proof, expected) ||
            !verifyRemotePqV3Host(binding, hellos, exact(welcome.signature, 3309))) {
          throw new Error('Version 3 Mac authentication failed');
        }
        return {route: {hostId: binding.hostId, deviceId: binding.deviceId, accountId: binding.accountId},
          clientToHost: keys.clientToHost, hostToClient: keys.hostToClient};
      } catch (error) {
        keys.clientToHost.fill(0); keys.hostToClient.fill(0);
        throw error;
      } finally { keys.confirm.fill(0); }
    }};
  }};
}
