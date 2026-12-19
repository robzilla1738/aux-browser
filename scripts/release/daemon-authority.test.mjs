import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {repoRoot} from '../lib/repo-root.mjs';

test('daemon authority distinguishes command completion from retained child lifetimes', t => {
  const owner = path.join(repoRoot, 'apps/daemon/native/owner');
  // A clean checkout has no out/ yet.
  mkdirSync(path.join(repoRoot, 'out'), {recursive: true});
  const work = mkdtempSync(path.join(repoRoot, 'out/daemon-authority-'));
  t.after(() => rmSync(work, {recursive: true, force: true}));
  const dispatcher = readFileSync(path.join(owner, 'swift/AuxOwnedCommandDispatcher.swift'), 'utf8');
  // Compile the actual observers with synthetic entries, not a second implementation of their rules.
  const start = dispatcher.indexOf('    func observeOperationState(');
  const end = dispatcher.indexOf('    // Exact existing owner only;', start);
  assert.ok(start >= 0 && end > start);
  const fixture = readFileSync(path.join(owner, 'test/DaemonAuthorityTests.swift'), 'utf8');
  const harness = path.join(work, 'DaemonAuthorityTests.swift');
  writeFileSync(harness, fixture.replace('// ACTUAL_OBSERVATION_METHODS', dispatcher.slice(start, end)));
  const binary = execFileSync('python3', [path.join(repoRoot, 'scripts/lib/swift_harness.py'), 'daemon-authority',
    '-parse-as-library', '-D', 'AUX_BROWSER_ONLY_NATIVE_STARTUP', '-D', 'AUX_NATIVE_FRESH_RUNTIME_CONSUMER',
    path.join(owner, 'swift/AuxPreparedDaemonAuthority.swift'), harness], {encoding: 'utf8', timeout: 120_000}).trim();
  assert.match(execFileSync(binary, {encoding: 'utf8', timeout: 10_000}), /all daemon authority checks passed/);
});
