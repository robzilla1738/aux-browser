import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {remoteCustody, REMOTE_IDENTITY_KEY, remoteDevicesKey} from '../src/remote/custody.ts';
import {newIdentity} from '../src/remote/sealed-session.ts';
import {allowedSecureKey} from '../src/secure-families.ts';

test('the Mac identity persists in its dedicated key and phone approval is scoped and revocable', () => {
  const items = new Map();
  const store = {read: key => items.get(key), save: (key, value) => items.set(key, value), clear: key => items.delete(key)};
  const first = remoteCustody(store), mac = first.identity();
  assert.ok(allowedSecureKey(REMOTE_IDENTITY_KEY));
  assert.ok(allowedSecureKey(remoteDevicesKey(7)));
  assert.deepEqual(remoteCustody(store).identity(), mac);
  const phone = newIdentity(randomUUID());
  const scope = 'current enrollment';
  first.approve(7, scope, phone.id, 'Phone', phone.publicKey);
  assert.deepEqual(first.approved(7, scope, phone.id), {accountId: 7, scope, generation: 1, publicKey: phone.publicKey, name: 'Phone'});
  assert.equal(first.approved(8, scope, phone.id), undefined);
  assert.equal(first.approved(7, 'replacement enrollment', phone.id), undefined);
  assert.deepEqual(first.list(7, scope).map(row => row.id), [phone.id]);
  assert.equal(first.list(7, scope)[0].publicKey, undefined, 'Settings never receives the key');
  assert.equal(first.list(7, scope)[0].scope, undefined, 'Settings never receives the scope');
  assert.equal(first.revoke(7, scope, phone.id), true);
  assert.equal(first.approved(7, scope, phone.id), undefined);
  assert.deepEqual(first.list(7, scope), []);
  first.approve(7, scope, phone.id, 'Phone again', phone.publicKey);
  assert.equal(first.approved(7, scope, phone.id).generation, 3);
});

test('the Mac identity is read from the Keychain once, not on every handshake', () => {
  const items = new Map(), reads = [];
  const store = {read: key => (reads.push(key), items.get(key)), save: (key, value) => items.set(key, value), clear: key => items.delete(key)};
  const custody = remoteCustody(store), made = custody.identity();
  assert.deepEqual([custody.identity(), custody.identity()], [made, made]);
  const later = remoteCustody(store), stored = later.identity();
  assert.deepEqual([stored.id, later.identity()], [made.id, stored]);
  assert.equal(reads.filter(key => key === REMOTE_IDENTITY_KEY).length, 3, 'read once per custody, and once more after generating');
});

test('two daemons generating at once both keep the identity that was stored last', () => {
  const items = new Map(), other = newIdentity(randomUUID());
  const store = {read: key => items.get(key), clear: key => items.delete(key), save: (key, value) => {
    items.set(key, value);
    // The other daemon's save lands just after this one's.
    if (key === REMOTE_IDENTITY_KEY) items.set(key, JSON.stringify({id: other.id, privateKey: other.privateKey.toString('base64url')}));
  }};
  assert.deepEqual(remoteCustody(store).identity(), other);
});

test('damaged stored identity fails instead of silently rotating pairings', () => {
  const store = {read: () => '{"id":"host","privateKey":"bad"}', save: () => assert.fail('must not replace a damaged key'), clear: () => {}};
  assert.throws(() => remoteCustody(store).identity(), /Invalid P-256 private key/);
});

test('the post-quantum mark: kept for the generation, read through when asked, and never undone by a daemon that read before', () => {
  const items = new Map(), reads = [];
  const store = {read: key => (reads.push(key), items.get(key)), save: (key, value) => items.set(key, value), clear: key => items.delete(key)};
  const mine = remoteCustody(store), other = remoteCustody(store), phone = newIdentity(randomUUID()), later = newIdentity(randomUUID());
  const scope = 'current enrollment';
  mine.approve(7, scope, phone.id, 'Phone', phone.publicKey);
  assert.equal(other.approved(7, scope, phone.id).pq, undefined);
  assert.throws(() => mine.markPq(7, scope, phone.id, 2), /approval changed/);
  mine.markPq(7, scope, phone.id, 1);
  mine.markPq(7, scope, phone.id, 1);
  assert.equal(mine.approved(7, scope, phone.id).pq, true);
  // Another daemon of this home sees it when it reads through, and only then reads the item again.
  reads.length = 0;
  assert.equal(other.approved(7, scope, phone.id).pq, undefined);
  assert.equal(reads.length, 0);
  assert.equal(other.approved(7, scope, phone.id, true).pq, true);
  assert.equal(reads.length, 1);
  // A change made from a stale read keeps what the other wrote: the mark, and a revocation.
  const stale = remoteCustody(store);
  stale.approved(7, scope, phone.id);
  mine.approve(7, scope, later.id, 'Later', later.publicKey);
  mine.revoke(7, scope, later.id);
  stale.approve(7, scope, newIdentity(randomUUID()).id, 'Third', newIdentity(randomUUID()).publicKey);
  assert.equal(remoteCustody(store).approved(7, scope, phone.id).pq, true);
  assert.equal(remoteCustody(store).approved(7, scope, later.id), undefined);
  // A new approval of the device is a new generation, with no mark.
  mine.approve(7, scope, phone.id, 'Phone again', phone.publicKey);
  assert.deepEqual([mine.approved(7, scope, phone.id).generation, mine.approved(7, scope, phone.id).pq], [2, undefined]);
});
