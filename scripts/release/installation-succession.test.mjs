import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {release} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {repoRoot} from '../lib/repo-root.mjs';
import {owner, successionSources} from './installation-succession-sources.mjs';

// CryptoKit's ML-DSA and ML-KEM, which stand in for the OpenSSL shim here, are macOS 26 (Darwin 25) and later.
test('p256_v1 installations gain a pq_v1 successor without leaving their root, and fresh ones are pq_v1', {skip: Number(release().split('.')[0]) < 25}, () => {
  const binary = execFileSync('python3', [path.join(repoRoot, 'scripts/lib/swift_harness.py'), 'installation-succession',
    '-parse-as-library', '-D', 'AUX_ATOMIC_CSK_DISPATCH', '-target', 'arm64-apple-macos26.0', ...successionSources,
    path.join(owner, 'test/PqSoftwareCryptoKit.swift')], {encoding: 'utf8', timeout: 300_000}).trim();
  assert.match(execFileSync(binary, {encoding: 'utf8', timeout: 60_000}), /Installation succession: all checks passed/);
});
