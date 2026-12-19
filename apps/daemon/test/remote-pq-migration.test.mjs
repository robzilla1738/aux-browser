import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, sign, verify} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {
  remotePqMigrationOffer, remotePqMigrationAccept, remotePqMigrationAck,
  remotePqMigrationCommit, remotePqMigrationDigest,
} from '../src/remote/pq-migration.ts';

const vector = JSON.parse(readFileSync(new URL('../../remote-cli/pq-migration-vector.json', import.meta.url)));
const fields = {
  ...vector,
  v2Salt: Buffer.from(vector.v2SaltHex, 'hex'),
  clientNonce: Buffer.from(vector.clientNonceHex, 'hex'),
  hostNonce: Buffer.from(vector.hostNonceHex, 'hex'),
};
const offerDigest = Buffer.from(vector.offerDigestHex, 'hex');
const acceptDigest = Buffer.from(vector.acceptDigestHex, 'hex');
const ackDigest = Buffer.from(vector.ackDigestHex, 'hex');
const hash = value => createHash('sha256').update(value).digest('hex');

test('Mac migration preimages match the independent CLI byte vector at all four stages', () => {
  assert.equal(hash(remotePqMigrationOffer(fields)), vector.offerMessageSha256);
  assert.equal(hash(remotePqMigrationAccept(fields, offerDigest)), vector.acceptMessageSha256);
  assert.equal(hash(remotePqMigrationAck(fields, offerDigest, acceptDigest)), vector.ackMessageSha256);
  assert.equal(hash(remotePqMigrationCommit(fields, offerDigest, acceptDigest, ackDigest)), vector.commitMessageSha256);
});

test('each stage commits to the signed prior stage and the exact approval', () => {
  const {privateKey, publicKey} = generateKeyPairSync('ml-dsa-65');
  const offer = remotePqMigrationOffer(fields);
  const signature = sign(null, offer, privateKey);
  assert.equal(verify(null, offer, publicKey, signature), true);
  const digest = remotePqMigrationDigest(offer, signature);
  const accept = remotePqMigrationAccept(fields, digest);
  assert.notEqual(hash(accept), hash(remotePqMigrationAccept(fields, offerDigest)));
  assert.notEqual(hash(accept), hash(remotePqMigrationAccept({...fields, generation: 8}, digest)));
  assert.throws(() => remotePqMigrationOffer({...fields, relayHostId: fields.hostId}));
  assert.throws(() => remotePqMigrationDigest(offer, Buffer.alloc(64)));
});
