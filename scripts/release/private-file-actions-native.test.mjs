import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {repoRoot} from '../lib/repo-root.mjs';

test('native private-file actions keep exact hard link references and refuse symlinks, replaced and special files', {skip: process.platform !== 'darwin', timeout: 180_000}, () => {
  const folder = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-private-file-actions-')));
  try {
    const owner = path.join(repoRoot, 'apps/daemon/native/owner');
    const binary = execFileSync('python3', [path.join(repoRoot, 'scripts/lib/swift_harness.py'), 'private-file-actions', '-parse-as-library',
      path.join(owner, 'swift/AuxNativeFileActions.swift'), path.join(owner, 'test/PrivateFileActionsTests.swift')],
    {encoding: 'utf8', timeout: 175_000}).trim();
    const answer = JSON.parse(execFileSync(binary, [path.join(folder, 'synthetic-data')], {encoding: 'utf8', timeout: 60_000}).trim());
    assert.equal(answer.result, 'pass');
    assert.ok(answer.checks >= 46, 'every declared native fixture case ran');
    assert.equal(answer.osEffects, 0);
    assert.equal(answer.ownerState, false);
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
});
