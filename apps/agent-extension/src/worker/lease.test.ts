import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createLease, LEASE_FORMAT} from './lease.ts';
import {counter, settle} from './testing/fakes.ts';

const REQUEST = 'aaaaaaaa-1111-4111-8111-111111111111';
const OTHER = 'bbbbbbbb-2222-4222-8222-222222222222';
const lease = () => createLease({uuid: counter(), isServiceWorker: true});
const deferred = <Value>() => Promise.withResolvers<Value>();

test('with no lease, work runs at once and the report is open', async () => {
  const gate = lease();
  assert.equal(await gate.physical('chrome-local-set', async () => 1), 1);
  assert.equal(await gate.producer('remix-prompt', {a: 1}, async args => args.a), 1);
  const report = await gate.control({requestId: REQUEST, operation: 'read'});
  assert.deepEqual({format: report.format, retained: report.retained, phase: report.phase, closed: report.closed, pendingCount: report.pendingCount}, {format: LEASE_FORMAT, retained: false, phase: 'open', closed: false, pendingCount: 0});
});

test('prepare waits for counted writes to settle, then holds; held work is put aside in order and resumed on release', async () => {
  const gate = lease();
  const slow = deferred<void>();
  void gate.physical('chrome-alarm', () => slow.promise);
  const preparing = gate.control({requestId: REQUEST, operation: 'prepare'});
  await settle();
  const during = await gate.control({requestId: REQUEST, operation: 'read'});
  assert.deepEqual([during.phase, during.pendingCount, during.pendingKinds, during.closed], ['preparing', 1, {'chrome-alarm': 1}, false]);

  const order: string[] = [];
  const produced = gate.producer('bridge-command', {n: 1}, async ({n}) => void order.push(`producer ${n}`));
  slow.resolve();
  const held = await preparing;
  assert.deepEqual([held.phase, held.closed, held.ok, held.deferredCount], ['held', true, true, 1]);

  const written = gate.physical('chrome-local-set', async () => void order.push('physical'));
  await settle();
  assert.deepEqual(order, [], 'no physical work without the lease');
  assert.equal((await gate.control({requestId: REQUEST, operation: 'read'})).deferredCount, 2);

  const released = await gate.control({requestId: REQUEST, operation: 'release', leaseId: held.leaseId});
  assert.deepEqual([released.ok, released.released, released.resumedCount, released.closed, released.leaseId], [true, true, 2, false, held.leaseId]);
  await Promise.all([produced, written]);
  assert.deepEqual(order, ['producer 1', 'physical']);
  assert.equal((await gate.control({requestId: REQUEST, operation: 'read'})).retained, false);
});

test('a second prepare with another request id is refused; the same id returns the report again', async () => {
  const gate = lease();
  const first = await gate.control({requestId: REQUEST, operation: 'prepare'});
  const again = await gate.control({requestId: REQUEST, operation: 'prepare'});
  assert.equal(again.leaseId, first.leaseId);
  const other = await gate.control({requestId: OTHER, operation: 'prepare'});
  assert.deepEqual([other.ok, other.error, other.leaseId], [false, 'Another worker lease is already retained', first.leaseId]);
});

test('validate answers "Worker lease changed" when the lease or the revision differs', async () => {
  const gate = lease();
  const held = await gate.control({requestId: REQUEST, operation: 'prepare'});
  assert.equal((await gate.control({requestId: REQUEST, operation: 'validate', leaseId: held.leaseId, revision: held.revision})).ok, true);
  assert.equal((await gate.control({requestId: REQUEST, operation: 'validate', leaseId: OTHER, revision: held.revision})).error, 'Worker lease changed');
  gate.noteUnknown('profile-context-changed');
  const after = await gate.control({requestId: REQUEST, operation: 'validate', leaseId: held.leaseId, revision: held.revision});
  assert.deepEqual([after.ok, after.error, after.unknownKinds], [false, 'Worker lease changed', ['profile-context-changed']]);
});

test('requests are checked: an extra field, a malformed id, an unknown operation, and prepare outside the service worker', async () => {
  const gate = lease();
  const refused = async (request: unknown) => (await gate.control(request)).error;
  assert.equal(await refused({requestId: REQUEST, operation: 'read', extra: 1}), 'Unexpected worker selector');
  assert.equal(await refused({requestId: REQUEST.toUpperCase(), operation: 'read'}), 'Worker control request id is invalid');
  assert.equal(await refused({requestId: REQUEST, operation: 'seize'}), 'Unknown worker control operation');
  const before = await gate.control({requestId: REQUEST, operation: 'release', leaseId: OTHER});
  assert.deepEqual([before.attemptState, before.noLeaseCreated], ['not-started', true]);
  const page = createLease({uuid: counter(), isServiceWorker: false});
  assert.equal((await page.control({requestId: REQUEST, operation: 'prepare'})).retained, false);
});

test('a write that fails while a lease exists is an unknown, and the lease is no longer closed', async () => {
  const gate = lease();
  const slow = deferred<void>();
  const failing = gate.physical('daemon-mutation', () => slow.promise);
  const preparing = gate.control({requestId: REQUEST, operation: 'prepare'});
  slow.reject(new Error('socket hang up'));
  await assert.rejects(failing);
  const held = await preparing;
  assert.deepEqual([held.phase, held.closed, held.unknownKinds], ['held', false, ['daemon-mutation']]);
});

test('arguments that cannot be copied are an unknown; more than 4,096 put aside is refused', async () => {
  const gate = lease();
  await gate.control({requestId: REQUEST, operation: 'prepare'});
  await assert.rejects(gate.producer('remix-prompt', {callback: () => {}}, async () => {}));
  assert.deepEqual((await gate.control({requestId: REQUEST, operation: 'read'})).unknownKinds, ['remix-prompt']);
  const waiting = Array.from({length: 4096}, () => gate.physical('chrome-local-set', async () => {}));
  await assert.rejects(gate.physical('chrome-local-set', async () => {}), /Too much work/);
  const report = await gate.control({requestId: REQUEST, operation: 'read'});
  assert.equal(report.deferredCount, 4096);
  assert.ok(gate.encode(report).length < 65_536);
  await gate.control({requestId: REQUEST, operation: 'release', leaseId: report.leaseId});
  await Promise.all(waiting);
});
