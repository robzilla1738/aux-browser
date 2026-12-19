// A release pins the production service roots: release builds refuse while either is unset.
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {test} from 'node:test';
import {releaseServiceRoots} from './pq-service-roots.mjs';

const spki = type => generateKeyPairSync(type).publicKey.export({format: 'der', type: 'spki'}).toString('base64url');

test('the checked-in roots pin the API and the relay; a release refuses while either is unset', () => {
  assert.deepEqual(Object.keys(releaseServiceRoots()), ['https://api.withaux.com', 'https://relay.withaux.com']);
  assert.throws(() => releaseServiceRoots([{base: 'https://api.withaux.com', root: null}, {base: 'https://relay.withaux.com', root: null}]),
    /api\.withaux\.com has no post-quantum service root.*relay\.withaux\.com has no post-quantum service root/);
});

test('an ML-DSA-65 root for each production address is a release\'s; any other key is not', () => {
  const api = spki('ml-dsa-65'), relay = spki('ml-dsa-65');
  const records = [{base: 'https://api.withaux.com', root: api}, {base: 'https://relay.withaux.com', root: relay}, {base: 'https://dev-cloud.withaux.com', root: null}];
  assert.deepEqual(releaseServiceRoots(records), {'https://api.withaux.com': api, 'https://relay.withaux.com': relay});
  assert.throws(() => releaseServiceRoots([records[0], {base: 'https://relay.withaux.com', root: spki('ed25519')}]), /relay\.withaux\.com's post-quantum service root is not an ML-DSA-65 public key/);
});
