import assert from 'node:assert/strict';
import {test} from 'node:test';
import {diskAccessOf, setUpDiskAccess} from './full-disk-access.ts';

test('access reads as the daemon says, and anything else as unknown', () => {
  assert.equal(diskAccessOf({status: 'granted'}), 'granted');
  assert.equal(diskAccessOf({status: 'not_detected'}), 'not_detected');
  assert.equal(diskAccessOf({status: 'unknown'}), 'unknown');
  assert.equal(diskAccessOf({status: 'denied'}), 'unknown');
  assert.equal(diskAccessOf(null), 'unknown');
});

test('the set-up says what it came to', async () => {
  const granted = async () => 'granted' as const;
  const missing = async () => 'not_detected' as const;
  assert.deepEqual(await setUpDiskAccess(async () => ({completed: false}), granted), {status: undefined, said: {kind: 'warning', title: 'Permission setup cancelled.'}});
  assert.deepEqual(await setUpDiskAccess(async () => ({completed: true}), granted), {status: 'granted', said: {kind: 'success', title: 'Messages access is set up.'}});
  assert.deepEqual(await setUpDiskAccess(async () => ({completed: true}), missing), {status: 'not_detected', said: {kind: 'error', title: 'Grant Aux Computer Use permission in System Settings before trying again.'}});
  assert.deepEqual(await setUpDiskAccess(async () => Promise.reject(new Error('Messages access isn’t available in this version of Aux yet.')), granted), {status: undefined, said: {kind: 'error', title: 'Messages access isn’t available in this version of Aux yet.'}});
  assert.deepEqual(await setUpDiskAccess(async () => Promise.reject({}), granted), {status: undefined, said: {kind: 'error', title: 'Permission setup failed.'}});
});
