// The home policy succession: an update is admitted, a downgrade or a
// tampered record is refused, and the re-record is atomic. Compiles the daemon's
// Swift sources with a small harness (cached by scripts/lib/swift_harness.py), so it runs only where swiftc does.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {repoRoot} from '../lib/repo-root.mjs';
import {owner, renderDaemonPolicy} from './daemon-policy-source.mjs';

const sources = [
  path.join(owner, 'test/PolicySuccessionTests.swift'),
  ...['PrivateNativeFreshBootstrapJournalStore.swift', 'NativeFreshBootstrapJournal.swift', 'EnvelopeRecords.swift', 'AuxBenignMetadata.swift'].map(name => path.join(owner, 'swift', name)),
];
const xcrun = (...args) => process.platform === 'darwin' && spawnSync('xcrun', args, {encoding: 'utf8'}).stdout?.trim();
const swiftc = xcrun('--find', 'swiftc');
const sdk = xcrun('--sdk', 'macosx', '--show-sdk-path');

test('home policy succession: accept newer, refuse downgrade and tamper, atomic re-record', {skip: !(swiftc && sdk) && 'needs swiftc'}, () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'aux-policy-succession-'));
  try {
    // The daemon's own target and condition (its link recipe).
    const built = spawnSync('python3', [path.join(repoRoot, 'scripts/lib/swift_harness.py'), 'policy-succession', '-sdk', sdk,
      '-target', 'arm64-apple-macos13.5', '-D', 'AUX_BROWSER_ONLY_NATIVE_STARTUP', '-parse-as-library',
      '-module-name', 'PolicySuccessionTests', ...sources, renderDaemonPolicy(scratch)], {encoding: 'utf8'});
    assert.equal(built.status, 0, built.stderr);
    const run = spawnSync(built.stdout.trim(), {encoding: 'utf8', env: {...process.env, TMPDIR: scratch + '/'}});
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /all checks passed/);
  } finally {
    rmSync(scratch, {recursive: true, force: true});
  }
});
