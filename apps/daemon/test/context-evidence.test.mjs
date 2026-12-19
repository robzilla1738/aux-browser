import assert from 'node:assert/strict';
import {hkdfSync} from 'node:crypto';
import {test} from 'node:test';
import {decryptEvidenceBytes, deriveAuxSubkey, encryptEvidenceBytes, evidenceKeys, evidenceUsage} from '../src/context-awareness/evidence.ts';

const DEVICE = Buffer.alloc(32, 7);

test('the key: HKDF-SHA-256 of the device key with Aux\'s info string, the same rule as the token key', () => {
  assert.deepEqual(deriveAuxSubkey(DEVICE, evidenceUsage(0)), Buffer.from(hkdfSync('sha256', DEVICE, Buffer.alloc(0), 'aux.dk.context-awareness.evidence.0.v2', 32)));
  assert.deepEqual(deriveAuxSubkey(DEVICE, 'daemon.auth.token.v2'), Buffer.from(hkdfSync('sha256', DEVICE, Buffer.alloc(0), 'aux.dk.daemon.auth.token.v2.v2', 32)), 'the token key (server-shell.md 5.4)');
  assert.throws(() => evidenceUsage(-1), /Explicit evidence account required/);
  assert.throws(() => evidenceUsage(1.5), /Explicit evidence account required/);
  assert.throws(() => deriveAuxSubkey(DEVICE, 'bad usage!'), /Invalid Aux key usage/);
});

test('a blob is IV ‖ tag ‖ ciphertext; two encryptions differ; another account\'s key fails on the tag', async () => {
  const keys = evidenceKeys(() => DEVICE);
  const one = await keys.encryptEvidence(0, 'The user read about frost dates.'), two = await keys.encryptEvidence(0, 'The user read about frost dates.');
  assert.notDeepEqual(one, two);
  assert.equal(one.length, 12 + 16 + Buffer.byteLength('The user read about frost dates.'));
  assert.equal(await keys.decryptEvidence(0, one), 'The user read about frost dates.');
  await assert.rejects(keys.decryptEvidence(1, one), /bad decrypt|authenticate/, 'GCM refuses the tag');
  const key = deriveAuxSubkey(DEVICE, evidenceUsage(3)), bytes = Buffer.from([0, 1, 2, 255]);
  assert.deepEqual(decryptEvidenceBytes(key, encryptEvidenceBytes(key, bytes)), bytes);
});

test('with the device key unavailable encryption fails, and succeeds once it is available, with no restart', async () => {
  let available = false, unwraps = 0;
  const keys = evidenceKeys(() => { unwraps++; if (!available) throw new Error('device key locked'); return DEVICE; });
  await assert.rejects(keys.encryptEvidence(0, 'x'), /device key locked/);
  available = true;
  assert.equal(await keys.decryptEvidence(0, await keys.encryptEvidence(0, 'x')), 'x');
  await keys.encryptEvidence(1, 'y');
  assert.equal(unwraps, 2, 'unwrapped once it worked, then reused for every account');
  keys.clear(0);
  assert.equal(await keys.decryptEvidence(0, await keys.encryptEvidence(0, 'z')), 'z', 'a cleared key is derived again');
});
