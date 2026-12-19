// The Mac side of the version 3 resume handshake, for a pairing whose binding is committed (direct-peer.ts).
import {createECDH, encapsulate, randomBytes, timingSafeEqual, type KeyObject} from 'node:crypto';
import {readRemotePqBinding, type RemotePqBinding} from './pq-binding.ts';
import {deriveRemotePqSessionKeys} from './pq-transcript.ts';
import {deriveReattach} from './reattach.ts';
import {signRemotePqV3Identity, verifyRemotePqV3Identity} from './pq-v3-identity.ts';
import {confirmation, kemPublicKey, SealedSession, validatePublicKey, verifyConfirmation, type PrivateIdentity} from './sealed-session.ts';

type Approval = {accountId: number; scope: string; generation: number; publicKey: Buffer};
const MAX_HANDSHAKE_FRAME = 8192;

function exact(text: unknown, length: number): Buffer {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) throw new Error('Invalid version 3 field');
  const bytes = Buffer.from(text, 'base64url');
  if (bytes.length !== length || bytes.toString('base64url') !== text) throw new Error('Invalid version 3 field');
  return bytes;
}

function frame(bytes: Buffer): Record<string, unknown> {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_HANDSHAKE_FRAME) throw new Error('Invalid version 3 frame');
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error('Invalid version 3 UTF-8');
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value) !== text)
    throw new Error('Noncanonical version 3 frame');
  return value as Record<string, unknown>;
}

/** Start only after loading the current approval and its committed, matching PQ binding. */
export function startRemotePqV3Host(binding: RemotePqBinding, approval: Approval, oldHost: PrivateIdentity,
  hostSigner: KeyObject, clientHello: Buffer) {
  const paired = readRemotePqBinding(binding);
  if (paired.phase !== 'committed' || oldHost.id !== paired.hostId ||
      approval.accountId !== paired.accountId || approval.scope !== paired.scope ||
      approval.generation !== paired.generation ||
      approval.publicKey.toString('base64url') !== paired.clientP256 ||
      oldHost.publicKey.toString('base64url') !== paired.hostP256) throw new Error('Version 3 approval changed');
  const client = frame(clientHello);
  const clientKem = kemPublicKey(client.kemPub);
  const clientEphemeral = validatePublicKey(exact(client.ephPub, 65));
  const oldStatic = createECDH('prime256v1');
  oldStatic.setPrivateKey(oldHost.privateKey);
  if (!timingSafeEqual(oldStatic.getPublicKey(), oldHost.publicKey)) throw new Error('Version 3 Mac identity changed');
  const ephemeral = createECDH('prime256v1');
  ephemeral.generateKeys();
  const kem = encapsulate(clientKem);
  const hostHello = Buffer.from(JSON.stringify({type: 'hello', v: 3, hostId: paired.hostId,
    deviceId: paired.deviceId, ephPub: ephemeral.getPublicKey().toString('base64url'),
    nonce: randomBytes(16).toString('base64url'), kemCt: kem.ciphertext.toString('base64url'),
    mlDsaPub: paired.hostMlDsa}));
  const hellos = {clientHello, hostHello};
  let hostSignature: Buffer, keys;
  let ephemeralShared: Buffer | undefined, staticShared: Buffer | undefined;
  try {
    // This validates every client and host hello field against the committed binding.
    hostSignature = signRemotePqV3Identity(paired, 'host', hellos, hostSigner);
    ephemeralShared = ephemeral.computeSecret(clientEphemeral);
    staticShared = oldStatic.computeSecret(approval.publicKey);
    keys = deriveRemotePqSessionKeys(ephemeralShared, staticShared, kem.sharedKey, clientHello, hostHello);
  } finally {
    ephemeralShared?.fill(0);
    staticShared?.fill(0);
    kem.sharedKey.fill(0);
  }
  let used = false;
  return {hostHello, acceptAuth(authBytes: Buffer) {
    if (used) throw new Error('Version 3 auth already consumed');
    used = true;
    try {
      const auth = frame(authBytes);
      if (Object.keys(auth).length !== 4 || auth.type !== 'auth' || auth.v !== 3 ||
          !Object.hasOwn(auth, 'proof') || !Object.hasOwn(auth, 'signature') ||
          !verifyConfirmation(keys, 'client', exact(auth.proof, 32)) ||
          !verifyRemotePqV3Identity(paired, 'client', hellos, exact(auth.signature, 3309))) {
        throw new Error('Version 3 client authentication failed');
      }
      const welcome = Buffer.from(JSON.stringify({type: 'welcome', v: 3, hostId: paired.hostId,
        proof: confirmation(keys, 'host').toString('base64url'), signature: hostSignature.toString('base64url')}));
      const session = new SealedSession({hostId: paired.hostId, deviceId: paired.deviceId,
        accountId: paired.accountId}, keys.hostToClient, keys.clientToHost, 'host', 3);
      // The reattach ID and key come from the confirmation key before it goes (reattach.ts).
      const reattach = deriveReattach(keys.confirm, keys.salt);
      keys.confirm.fill(0);
      return {welcome, session, reattach};
    } catch (error) {
      keys.confirm.fill(0); keys.clientToHost.fill(0); keys.hostToClient.fill(0);
      throw error;
    }
  }};
}
