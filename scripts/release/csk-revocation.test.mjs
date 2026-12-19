import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {repoRoot} from '../lib/repo-root.mjs';

test('native deleted-owner revocation removes key material and prevents republication', t => {
  const work = mkdtempSync(path.join(realpathSync(tmpdir()), 'aux-csk-revocation-'));
  t.after(() => rmSync(work, {recursive: true, force: true}));
  const owner = path.join(repoRoot, 'apps/daemon/native/owner');
  const binary = execFileSync('python3', [path.join(repoRoot, 'scripts/lib/swift_harness.py'), 'csk-revocation',
    '-D', 'AUX_ATOMIC_CSK_DISPATCH',
    ...['EnvelopeRecords.swift', 'AuxBenignMetadata.swift', 'AuxKeychainPlacement.swift', 'AuxSecureStore.swift', 'AuxAccountsCskCoordinator.swift', 'AuxRegisteredMemoryAccountOwner.swift'].map(name => path.join(owner, 'swift', name)),
    path.join(owner, 'test/CskRevocationTests.swift')], {encoding: 'utf8', timeout: 300_000}).trim();
  assert.match(execFileSync(binary, [work], {encoding: 'utf8'}), /CSK revocation: all checks passed/);
});
