// The portable CLI's side of the post-quantum migration, over a confirmed hybrid v2 sealed session: an existing pairing on
// its next connection, a new one in its pairing session (the Mac's side is apps/daemon/src/remote/pq-admission.ts).
import {createECDH, createHash, createHmac, randomBytes, sign, timingSafeEqual, verify} from 'node:crypto';
import {mlDsaPublicKey, mlKemPublicKey, remotePqUpgradeAccept, remotePqUpgradeAck, remotePqUpgradeCommit,
  remotePqUpgradeDigest, remotePqUpgradeOffer} from './pq-remote.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function exact(text, length, name) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) throw new Error(`Invalid ${name}`);
  const bytes = Buffer.from(text, 'base64url');
  if (bytes.length !== length || bytes.toString('base64url') !== text) throw new Error(`Invalid ${name}`);
  return bytes;
}

function pairedScalar(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) throw new Error('Invalid paired device key');
  const bytes = Buffer.from(text, 'base64url');
  if (!bytes.length || bytes.length > 32 || bytes.toString('base64url') !== text) throw new Error('Invalid paired device key');
  return bytes;
}

function parsedHello(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > 4096) throw new Error('Invalid version 2 hello');
  const value = JSON.parse(Buffer.from(bytes).toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid version 2 hello');
  return value;
}

/** Construct after the live v2 welcome proof and before it wipes its confirmation key and old static shared secret.
 * `pairing` is the custody instance (pq-remote.mjs) the session resumed or just paired; `clientPrivateP256` is this
 * machine's P-256 key from pairings.json. The caller passes only control frames opened by that same sealed v2 session. */
export function remotePqCliAdmission({custody, pairing, clientPrivateP256, confirmed}) {
  const {deviceId, hostId, relayHostId, accountId, local} = pairing;
  if (!UUID.test(deviceId) || !UUID.test(hostId) || typeof local !== 'boolean' ||
      !Number.isSafeInteger(accountId) || accountId < 0 ||
      local && relayHostId !== undefined || !local && !UUID.test(relayHostId)) throw new Error('Invalid existing pairing');
  const oldHostKey = exact(pairing.hostP256, 65, 'pinned Mac key');
  // The shipped CLI saves ECDH.getPrivateKey() without left padding, so an intact key may be fewer than 32 bytes.
  const clientScalar = pairedScalar(clientPrivateP256);
  const ecdh = createECDH('prime256v1');
  let oldClientKey;
  try {
    try { ecdh.setPrivateKey(clientScalar); }
    catch { throw new Error('Invalid paired device key'); }
    oldClientKey = ecdh.getPublicKey(undefined, 'uncompressed');
    let staticShared;
    try { staticShared = ecdh.computeSecret(oldHostKey); }
    catch { throw new Error('Invalid pinned Mac key'); }
    try {
      const expected = createHash('sha256').update(staticShared).digest();
      if (!(confirmed.staticSharedHash instanceof Uint8Array) || confirmed.staticSharedHash.length !== 32 ||
          !timingSafeEqual(expected, confirmed.staticSharedHash)) throw new Error('Pinned Mac pairing key changed');
    } finally { staticShared.fill(0); }
  } finally { clientScalar.fill(0); }
  if (!confirmed.hybrid) throw new Error('Hybrid version 2 session required');
  const clientHello = parsedHello(confirmed.clientHello), hostHello = parsedHello(confirmed.hostHello);
  if (clientHello.type !== 'hello' || clientHello.v !== 2 || (clientHello.mode !== 'resume' && clientHello.mode !== 'pair') ||
      clientHello.accountId !== accountId || clientHello.deviceId !== deviceId ||
      clientHello.phonePub !== oldClientKey.toString('base64url') ||
      (local ? clientHello.scope !== 'local' : clientHello.scope !== undefined) ||
      hostHello.type !== 'hello' || hostHello.v !== 2 || hostHello.hostId !== hostId || hostHello.deviceId !== deviceId) {
    throw new Error('Version 2 pairing identity changed');
  }
  const kem = exact(clientHello.kemPub, 1184, 'hybrid client key');
  try { mlKemPublicKey(kem); }
  catch { throw new Error('Invalid hybrid client key'); }
  exact(hostHello.kemCt, 1088, 'hybrid Mac ciphertext');
  const salt = createHash('sha256').update(confirmed.clientHello).update(confirmed.hostHello).digest();
  const confirmationKey = Buffer.from(confirmed.confirmationKey);
  try {
    if (confirmationKey.length !== 32 || !(confirmed.hostProof instanceof Uint8Array) || confirmed.hostProof.length !== 32 ||
        !timingSafeEqual(createHmac('sha256', confirmationKey).update('host').update(salt).digest(), confirmed.hostProof)) {
      throw new Error('Version 2 Mac proof failed');
    }
  } finally { confirmationKey.fill(0); }
  let phase = 'ready', offered, acknowledged;
  const base = {deviceId, hostId, ...(local ? {} : {relayHostId}), accountId,
    clientP256: oldClientKey.toString('base64url'), hostP256: oldHostKey.toString('base64url'), v2Salt: salt};
  return {
    offer() {
      if (phase !== 'ready') throw new Error('Remote migration stage replayed');
      const identity = custody.identity(deviceId), clientNonce = randomBytes(32);
      const fields = {...base, clientMlDsa: identity.publicKey.toString('base64url'), clientNonce};
      const message = remotePqUpgradeOffer(fields), signature = sign(null, message, identity.privateKey);
      offered = {identity, fields, offerDigest: remotePqUpgradeDigest(message, signature)};
      phase = 'offered';
      return {stage: 'offer', clientMlDsa: fields.clientMlDsa, clientNonce: clientNonce.toString('base64url'),
        signature: signature.toString('base64url')};
    },
    accept(frame) {
      if (phase !== 'offered' || frame?.stage !== 'accept') throw new Error('Remote migration stage replayed');
      const hostMlDsa = exact(frame.hostMlDsa, 1952, 'Mac ML-DSA key');
      const hostNonce = exact(frame.hostNonce, 32, 'Mac nonce');
      const offerDigest = exact(frame.offerDigest, 32, 'offer digest');
      if (!timingSafeEqual(offerDigest, offered.offerDigest)) throw new Error('Remote migration offer changed');
      const signature = exact(frame.signature, 3309, 'Mac accept signature');
      const fields = {...offered.fields, scope: frame.scope, generation: frame.generation,
        hostMlDsa: hostMlDsa.toString('base64url'), hostNonce};
      const message = remotePqUpgradeAccept(fields, offered.offerDigest);
      if (!verify(null, message, mlDsaPublicKey(hostMlDsa), signature)) throw new Error('Remote migration Mac accept failed');
      // Over a resume, only the Mac key this route already bound (pq-remote.mjs `hostKey`); a pairing session, which its
      // invitation's secret authenticates, may bind another, and so may a resume of the instance that session made.
      const pinned = clientHello.mode === 'resume' && custody.hostKey(pairing.route, pairing);
      if (pinned && pinned !== fields.hostMlDsa) throw new Error('Remote migration Mac key changed');
      // Durable exact scope, generation and both keys precede the client's acknowledgement.
      custody.advance(pairing, fields, 'pending');
      const acceptDigest = remotePqUpgradeDigest(message, signature);
      const ackMessage = remotePqUpgradeAck(fields, offered.offerDigest, acceptDigest);
      const ackSignature = sign(null, ackMessage, offered.identity.privateKey);
      acknowledged = {fields, offerDigest: offered.offerDigest, acceptDigest,
        ackDigest: remotePqUpgradeDigest(ackMessage, ackSignature)};
      phase = 'acknowledged';
      return {stage: 'ack', signature: ackSignature.toString('base64url')};
    },
    commit(frame) {
      if (phase !== 'acknowledged' || frame?.stage !== 'commit') throw new Error('Remote migration stage replayed');
      const signature = exact(frame.signature, 3309, 'Mac commit signature');
      const {fields, offerDigest, acceptDigest, ackDigest} = acknowledged;
      const message = remotePqUpgradeCommit(fields, offerDigest, acceptDigest, ackDigest);
      if (!verify(null, message, mlDsaPublicKey(Buffer.from(fields.hostMlDsa, 'base64url')), signature)) throw new Error('Remote migration Mac commit failed');
      const binding = custody.advance(pairing, fields, 'committed');
      phase = 'committed';
      return binding;
    },
  };
}
