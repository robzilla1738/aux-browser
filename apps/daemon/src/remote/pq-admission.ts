import {createHash, createPublicKey, randomBytes, sign, timingSafeEqual, verify} from 'node:crypto';
import {remotePqMigrationAccept, remotePqMigrationAck, remotePqMigrationCommit, remotePqMigrationDigest,
  remotePqMigrationOffer, type RemotePqMigrationFields} from './pq-migration.ts';
import {remotePqCandidate} from './pq-binding.ts';
import {kemPublicKey, ML_KEM_768, SEALED_VERSION, validatePublicKey, verifyConfirmation,
  type HandshakeKeys, type PrivateIdentity} from './sealed-session.ts';
import {remotePqMacCustody} from './pq-custody.ts';

type Custody = ReturnType<typeof remotePqMacCustody>;
type Approval = {accountId: number; scope: string; generation: number; publicKey: Buffer; pq?: boolean};
type Offer = {stage: 'offer'; clientMlDsa: string; clientNonce: string; signature: string};
type Ack = {stage: 'ack'; signature: string};
type Approved = (accountId: number, deviceId: string, kind: 'account' | 'local') => Promise<Approval | undefined>;
/** Reserved sealed RPC name; the relay accepts dot-separated procedure names and cannot invoke this without a pairing. */
export const REMOTE_PQ_CONTROL_PATH = 'remoteControl.pqUpgrade';
/** The approval is bound to another key of this device, which it no longer has (its custody was lost): only pairing again
 * moves it. Answered to the offer as the sealed error PAIRING_REQUIRED (direct-peer.ts), so the device says so once. */
export class RemotePqKeyLost extends Error {
  constructor() { super('This device no longer has the post-quantum key its pairing was bound to. Pair it again.'); }
}

function key(text: string, length: number, name: string): Buffer {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) throw new Error(`Invalid ${name}`);
  const bytes = Buffer.from(text, 'base64url');
  if (bytes.length !== length || bytes.toString('base64url') !== text) throw new Error(`Invalid ${name}`);
  return bytes;
}

function hello(bytes: Buffer): Record<string, unknown> {
  if (!Buffer.isBuffer(bytes) || bytes.length > 4096 || !bytes.length) throw new Error('Invalid version 2 hello');
  const value: unknown = JSON.parse(bytes.toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid version 2 hello');
  return value as Record<string, unknown>;
}

/** Construct after the live v2 auth proof and before it wipes `keys.confirm` at welcome.
 * The returned exchange retains only the transcript salt and pinned identities; control frames must be opened by
 * that same sealed v2 session. No signed PQ key can grant commands until both sides finish and custody commits. */
export function remotePqHostAdmission({oldHost, clientHello, hostHello, keys, clientProof, relayHostId, approved, custody, mark}: {
  oldHost: PrivateIdentity; clientHello: Buffer; hostHello: Buffer; keys: HandshakeKeys; clientProof: Buffer;
  relayHostId?: string; approved: Approved; custody: Custody;
  /** Records in the approval itself that it may have a binding (custody.ts `markPq`), before the binding is added. */
  mark(approval: {accountId: number; scope: string; deviceId: string; generation: number}): void;
}) {
  const client = hello(clientHello), host = hello(hostHello);
  if (client.type !== 'hello' || client.v !== SEALED_VERSION || (client.mode !== 'resume' && client.mode !== 'pair') ||
      host.type !== 'hello' || host.v !== SEALED_VERSION || host.hostId !== oldHost.id ||
      host.deviceId !== client.deviceId || typeof client.deviceId !== 'string' ||
      !Number.isSafeInteger(client.accountId) || (client.accountId as number) < 0 ||
      (client.scope !== undefined && client.scope !== 'local') ||
      typeof client.phonePub !== 'string' || typeof client.kemPub !== 'string' ||
      typeof host.kemCt !== 'string') throw new Error('Invalid hybrid resume identity');
  kemPublicKey(client.kemPub);
  key(host.kemCt, ML_KEM_768.ciphertext, 'hybrid ciphertext');
  const oldClientKey = validatePublicKey(key(client.phonePub, 65, 'paired phone key'));
  const oldHostKey = validatePublicKey(oldHost.publicKey);
  const transcriptSalt = createHash('sha256').update(clientHello).update(hostHello).digest();
  if (keys.salt.length !== 32 || !timingSafeEqual(keys.salt, transcriptSalt) ||
      !verifyConfirmation(keys, 'client', clientProof)) throw new Error('Version 2 pairing proof failed');
  const deviceId = client.deviceId, accountId = client.accountId as number;
  const kind = client.scope === 'local' ? 'local' : 'account';
  if (kind === 'local' && relayHostId !== undefined || kind === 'account' && !relayHostId) {
    throw new Error('Remote pairing route changed');
  }
  const currentApproval = async (): Promise<Approval> => {
    const record = await approved(accountId, deviceId, kind);
    if (!record || record.accountId !== accountId || !record.scope || !Number.isSafeInteger(record.generation) ||
        record.generation < 1 || record.publicKey.length !== oldClientKey.length ||
        !timingSafeEqual(record.publicKey, oldClientKey)) throw new Error('Remote pairing approval changed');
    return record;
  };
  let state: {phase: 'accept'; fields: RemotePqMigrationFields; offerDigest: Buffer; acceptDigest: Buffer} | {phase: 'committed'} | undefined;
  return {
    /** This session finished the migration: the device signed its acknowledgement over this session's transcript with the
     * ML-DSA key now bound, so the session is as authenticated as a version 3 one and carries ordinary calls. */
    get committed() { return state?.phase === 'committed'; },
    async offer(frame: Offer) {
      if (state || frame.stage !== 'offer') throw new Error('Remote migration stage replayed');
      const approval = await currentApproval();
      const clientMlDsa = key(frame.clientMlDsa, 1952, 'client ML-DSA key');
      const clientNonce = key(frame.clientNonce, 32, 'client nonce');
      const signature = key(frame.signature, 3309, 'offer signature');
      const hostIdentity = custody.identity(oldHost.id);
      const hostNonce = randomBytes(32);
      const fields: RemotePqMigrationFields = {
        hostId: oldHost.id, deviceId, ...(relayHostId === undefined ? {} : {relayHostId}),
        accountId, scope: approval.scope, generation: approval.generation,
        clientP256: oldClientKey.toString('base64url'), hostP256: oldHostKey.toString('base64url'),
        clientMlDsa: clientMlDsa.toString('base64url'), hostMlDsa: hostIdentity.publicKey.toString('base64url'),
        v2Salt: transcriptSalt, clientNonce, hostNonce,
      };
      remotePqCandidate(fields);
      const offerMessage = remotePqMigrationOffer(fields);
      const clientKey = createPublicKey({key: clientMlDsa, format: 'raw-public', asymmetricKeyType: 'ml-dsa-65'});
      if (!verify(null, offerMessage, clientKey, signature)) throw new Error('Remote migration offer signature failed');
      const offerDigest = remotePqMigrationDigest(offerMessage, signature);
      const existing = approval.pq ? custody.binding(accountId, approval.scope, deviceId, approval.generation) : undefined;
      if (existing && existing.clientMlDsa !== fields.clientMlDsa) throw new RemotePqKeyLost();
      // Never answer with the Mac's PQ key until the exact candidate is durable.
      mark({accountId, scope: approval.scope, deviceId, generation: approval.generation});
      custody.pending(fields);
      const acceptMessage = remotePqMigrationAccept(fields, offerDigest);
      const acceptSignature = sign(null, acceptMessage, hostIdentity.privateKey);
      const acceptDigest = remotePqMigrationDigest(acceptMessage, acceptSignature);
      state = {phase: 'accept', fields, offerDigest, acceptDigest};
      return {stage: 'accept' as const, hostMlDsa: fields.hostMlDsa, scope: fields.scope, generation: fields.generation,
        hostNonce: hostNonce.toString('base64url'), offerDigest: offerDigest.toString('base64url'),
        signature: acceptSignature.toString('base64url')};
    },
    async ack(frame: Ack) {
      if (!state || state.phase !== 'accept' || frame.stage !== 'ack') throw new Error('Remote migration stage replayed');
      const approval = await currentApproval();
      const {fields, offerDigest, acceptDigest} = state;
      if (approval.scope !== fields.scope || approval.generation !== fields.generation) throw new Error('Remote pairing approval changed');
      const signature = key(frame.signature, 3309, 'ack signature');
      const message = remotePqMigrationAck(fields, offerDigest, acceptDigest);
      const clientKey = createPublicKey({key: Buffer.from(fields.clientMlDsa, 'base64url'), format: 'raw-public', asymmetricKeyType: 'ml-dsa-65'});
      if (!verify(null, message, clientKey, signature)) throw new Error('Remote migration acknowledgement failed');
      const ackDigest = remotePqMigrationDigest(message, signature);
      // The permanent downgrade decision precedes the final signed frame.
      custody.commit(fields);
      const hostIdentity = custody.identity(oldHost.id);
      const commitMessage = remotePqMigrationCommit(fields, offerDigest, acceptDigest, ackDigest);
      const commitSignature = sign(null, commitMessage, hostIdentity.privateKey);
      state = {phase: 'committed'};
      return {stage: 'commit' as const, signature: commitSignature.toString('base64url')};
    },
  };
}
