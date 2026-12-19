import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {repoRoot} from '../lib/repo-root.mjs';

test('native compile-cache directory helper enforces owner-only 0700 no-symlink ACL-checked hierarchy', {skip: process.platform !== 'darwin', timeout: 180_000}, () => {
  const folder = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-compile-cache-dir-')));
  try {
    const owner = path.join(repoRoot, 'apps/daemon/native/owner');
    const binary = execFileSync('python3', [path.join(repoRoot, 'scripts/lib/swift_harness.py'), 'compile-cache-dir', '-parse-as-library',
      path.join(owner, 'swift/AuxBenignMetadata.swift'), path.join(owner, 'swift/AuxSealedNativeDaemonEntry.swift'),
      path.join(owner, 'test/CompileCacheDirTests.swift')], {encoding: 'utf8', timeout: 175_000}).trim();
    const answer = JSON.parse(execFileSync(binary, [path.join(folder, 'synthetic-cache')], {encoding: 'utf8', timeout: 60_000}).trim());
    assert.equal(answer.result, 'pass');
    assert.ok(answer.checks >= 35, `expected >= 35 compile-cache hardening checks, got ${answer.checks}`);
    assert.equal(answer.ownerState, false);
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
});

test('AuxNativeDaemonMain uses built-in Node 26.5.0 snapshot with strict lifetime order and native EnableCompileCache without env leakage', () => {
  const main = readFileSync(path.join(repoRoot, 'apps/daemon/native/owner/src/AuxNativeDaemonMain.cc'), 'utf8');
  const snapIdx = main.indexOf('node::EmbedderSnapshotData::BuiltinSnapshotData()');
  const createIdx = main.indexOf('node::CommonEnvironmentSetup::CreateFromSnapshot(');
  const resetIdx = main.indexOf('setup.reset();');
  const tearDownIdx = main.indexOf('node::TearDownOncePerProcess();', resetIdx);
  assert.ok(snapIdx > 0, 'AuxNativeDaemonMain.cc must acquire BuiltinSnapshotData()');
  assert.ok(createIdx > snapIdx, 'CommonEnvironmentSetup::CreateFromSnapshot must follow snapshot declaration so snapshot outlives setup');
  assert.ok(resetIdx > createIdx && tearDownIdx > resetIdx, 'setup.reset() must precede TearDownOncePerProcess() while snapshot remains in scope');
  assert.equal(main.includes('CommonEnvironmentSetup::Create('), false, 'AuxNativeDaemonMain.cc must not bypass built-in snapshot via Create()');

  const cacheCallIdx = main.indexOf('setup->env()->EnableCompileCache(');
  const runIdx = main.indexOf('RunAuxNativeNodeEnvironment(*setup');
  assert.ok(cacheCallIdx > createIdx && cacheCallIdx < runIdx, 'EnableCompileCache must run after CreateFromSnapshot and before RunAuxNativeNodeEnvironment');
  assert.equal(main.includes('setenv("NODE_COMPILE_CACHE"'), false, 'must never leak NODE_COMPILE_CACHE into child process environ');
  assert.match(main, /fchmod\(tag_fd,\s*0700\)/, 'must tighten Node-created compile-cache tag subdir to 0700');

  const daemonMain = readFileSync(path.join(repoRoot, 'apps/daemon/src/main.ts'), 'utf8');
  assert.match(daemonMain, /if\s*\(!nativeBinding\(\)\)\s*await\s+import\(['"]\.\/startup\/compile-cache\.ts['"]\)[\s\S]*enableStandaloneCompileCache/, 'packaged native daemon must never fall back to JS enableCompileCache');
  assert.equal(daemonMain.includes('enableCompileCache('), false, 'main.ts must keep standalone enableCompileCache lazy outside the before-ready shell');
  const compileCacheModule = readFileSync(path.join(repoRoot, 'apps/daemon/src/startup/compile-cache.ts'), 'utf8');
  assert.match(compileCacheModule, /if\s*\(getCompileCacheDir\(\)\)\s*return;/, 'standalone compile-cache helper must not override an already-enabled cache');
  const swiftEntry = readFileSync(path.join(repoRoot, 'apps/daemon/native/owner/swift/AuxSealedNativeDaemonEntry.swift'), 'utf8');
  assert.match(swiftEntry, /auxCompileCacheFolderName\s*=\s*"dev\.aux\.daemon-compile-cache"/, 'native compile cache must live outside ~/Library/Caches/Aux');
});
