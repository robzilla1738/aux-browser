import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {repoRoot} from '../lib/repo-root.mjs';

test('registry writes revalidate the originating profile without weakening owner changes', t => {
  const work = mkdtempSync(path.join(realpathSync(tmpdir()), 'aux-registry-profile-'));
  t.after(() => rmSync(work, {recursive: true, force: true}));
  const owner = path.join(repoRoot, 'apps/daemon/native/owner');
  const binary = execFileSync('python3', [path.join(repoRoot, 'scripts/lib/swift_harness.py'), 'registry-profile',
    ...['EnvelopeRecords.swift', 'AuxBenignMetadata.swift', 'AuxRegisteredMemoryAccountOwner.swift', 'AuxRegistryTargetIdentity.swift'].map(name => path.join(owner, 'swift', name)),
    path.join(owner, 'test/RegistryTargetProfileTests.swift')], {encoding: 'utf8', timeout: 300_000}).trim();
  assert.match(execFileSync(binary, {encoding: 'utf8', cwd: work}), /all native owner checks passed/);
});
