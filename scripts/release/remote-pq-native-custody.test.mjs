import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import {repoRoot} from '../lib/repo-root.mjs';

test('Mac post-quantum Keychain items are add-only across native command instances', () => {
  const owner = path.join(repoRoot, 'apps/daemon/native/owner');
  const binary = execFileSync('python3', [path.join(repoRoot, 'scripts/lib/swift_harness.py'), 'remote-pq-custody',
    ...['EnvelopeRecords.swift', 'AuxBenignMetadata.swift', 'AuxKeychainPlacement.swift', 'AuxSecureStore.swift'].map(name => path.join(owner, 'swift', name)),
    path.join(owner, 'test/RemotePqSecureStoreTests.swift')], {encoding: 'utf8', timeout: 300_000}).trim();
  assert.match(execFileSync(binary, {encoding: 'utf8'}), /Remote PQ native custody: all synthetic checks passed/);
});
