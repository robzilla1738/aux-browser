import {createHash} from 'node:crypto';
import {remotePqCandidate, type RemotePqBinding} from './pq-binding.ts';

const DOMAIN = Buffer.from('Aux remote PQ migration v1\0', 'ascii');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type RemotePqMigrationFields = Omit<RemotePqBinding, 'phase'> & {
  v2Salt: Uint8Array;
  clientNonce: Uint8Array;
  hostNonce: Uint8Array;
};

function exact(value: Uint8Array, length: number, name: string): Buffer {
  if (!(value instanceof Uint8Array) || value.length !== length) throw new Error(`Invalid ${name}`);
  return Buffer.from(value);
}

function sized(value: Uint8Array): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(value.length);
  return Buffer.concat([length, value]);
}

function integer(value: number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(value));
  return bytes;
}

function uuid(value: string, name: string): Buffer {
  if (!UUID.test(value)) throw new Error(`Invalid ${name}`);
  return sized(Buffer.from(value, 'ascii'));
}

function offerBody(fields: RemotePqMigrationFields): Buffer {
  const checked = remotePqCandidate(fields);
  return Buffer.concat([
    exact(fields.v2Salt, 32, 'version 2 transcript salt'),
    Buffer.from(checked.clientP256, 'base64url'), Buffer.from(checked.hostP256, 'base64url'),
    uuid(checked.deviceId, 'device ID'), uuid(checked.hostId, 'Mac ID'),
    checked.relayHostId === undefined ? sized(Buffer.alloc(0)) : uuid(checked.relayHostId, 'relay host ID'),
    integer(checked.accountId), Buffer.from(checked.clientMlDsa, 'base64url'),
    exact(fields.clientNonce, 32, 'client nonce'),
  ]);
}

function fullBody(fields: RemotePqMigrationFields): Buffer {
  const checked = remotePqCandidate(fields);
  return Buffer.concat([
    offerBody(fields), sized(Buffer.from(checked.scope, 'utf8')), integer(checked.generation),
    Buffer.from(checked.hostMlDsa, 'base64url'), exact(fields.hostNonce, 32, 'host nonce'),
  ]);
}

function stage(number: number, body: Buffer, digests: Uint8Array[]): Buffer {
  return Buffer.concat([DOMAIN, Buffer.from([number]), body,
    ...digests.map((value, index) => exact(value, 32, `prior signed message digest ${index + 1}`))]);
}

/** Mac-side encoder. The caller must verify the old approved pairing and each prior signature. */
export const remotePqMigrationOffer = (fields: RemotePqMigrationFields): Buffer => stage(1, offerBody(fields), []);
export const remotePqMigrationAccept = (fields: RemotePqMigrationFields, offerDigest: Uint8Array): Buffer =>
  stage(2, fullBody(fields), [offerDigest]);
export const remotePqMigrationAck = (fields: RemotePqMigrationFields, offerDigest: Uint8Array, acceptDigest: Uint8Array): Buffer =>
  stage(3, fullBody(fields), [offerDigest, acceptDigest]);
export const remotePqMigrationCommit = (fields: RemotePqMigrationFields, offerDigest: Uint8Array, acceptDigest: Uint8Array, ackDigest: Uint8Array): Buffer =>
  stage(4, fullBody(fields), [offerDigest, acceptDigest, ackDigest]);

export function remotePqMigrationDigest(message: Uint8Array, verifiedSignature: Uint8Array): Buffer {
  if (!(message instanceof Uint8Array)) throw new Error('Invalid signed migration message');
  return createHash('sha256').update(message).update(exact(verifiedSignature, 3309, 'migration signature')).digest();
}
