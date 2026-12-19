// Tier 1 disk-footprint invariants:
// 1. runtime-macos15.json keeps python/runtime/lib/libpython3.13.dylib and omits the duplicate venv copy.
// 2. distribution.py prune_runtime() drops only Tier 1 build/doc/IDLE/turtle files while preserving
//    node/LICENSE and all Tier 2/3 runtime capabilities (npm, tkinter, ensurepip, pydoc_data, .pyc).
// 3. The venv's relative libpython link stays inside the runtime, and the native runtime table pins it as a link.
// 4. apps/daemon/native/owner/link.py emits a sibling Aux Daemon.dSYM and strips non-global symbols
//    with strip -x before verifying compiled-in pins and hashing executableSha256.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {repoRoot} from '../lib/repo-root.mjs';

test('runtime-macos15.json omits duplicate venv libpython while keeping runtime libpython', () => {
  const manifest = JSON.parse(readFileSync(path.join(repoRoot, 'scripts/runtime/runtime-macos15.json'), 'utf8'));
  assert.ok(manifest.files['python/runtime/lib/libpython3.13.dylib'], 'runtime libpython3.13.dylib must remain pinned');
  assert.equal(manifest.files['python/venv/lib/libpython3.13.dylib'], undefined, 'duplicate venv libpython3.13.dylib must be removed');
});

test('distribution.py prune_runtime removes only Tier 1 targets and preserves licenses and tools', () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'aux-f1-prune-'));
  try {
    const script = `
import json, os, sys
from pathlib import Path
sys.path[:0] = [sys.argv[1], sys.argv[2]]
import distribution, tables

stage = Path(sys.argv[3]).resolve() / 'runtime'
must_prune = [
    'node/include/node/v8.h',
    'node/share/man/man1/node.1',
    'node/CHANGELOG.md',
    'node/README.md',
    'python/runtime/include/python3.13/Python.h',
    'python/runtime/lib/pkgconfig/python-3.13.pc',
    'python/runtime/lib/python3.13/idlelib/pyshell.py',
    'python/runtime/lib/python3.13/turtledemo/__main__.py',
    'python/runtime/bin/idle3.13',
]
must_keep = [
    'node/LICENSE',
    'node/lib/node_modules/npm/package.json',
    'python/runtime/lib/libpython3.13.dylib',
    'python/runtime/lib/python3.13/tkinter/__init__.py',
    'python/runtime/lib/python3.13/ensurepip/__init__.py',
    'python/runtime/lib/python3.13/pydoc_data/__init__.py',
    'python/runtime/lib/python3.13/__pycache__/os.cpython-313.pyc',
]
for rel in must_prune + must_keep:
    p = stage / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(b'data')
    p.chmod(0o644)
(stage / 'python/runtime/bin/idle3').symlink_to('idle3.13')

distribution.prune_runtime(stage)

for rel in distribution.PRUNE_PATHS:
    assert not (stage / rel).exists() and not (stage / rel).is_symlink(), f'still exists: {rel}'
for rel in must_keep:
    assert (stage / rel).is_file(), f'must keep: {rel}'

# The relative libpython link resolves inside the runtime, and the daemon's runtime table pins it as a link ('l').
venv_lib = stage / 'python/venv/lib'
venv_lib.mkdir(parents=True, exist_ok=True)
link = venv_lib / 'libpython3.13.dylib'
link.symlink_to(distribution.VENV_LIBPYTHON_LINK)
assert link.resolve() == (stage / 'python/runtime/lib/libpython3.13.dylib').resolve()
assert link.resolve().is_relative_to(stage.resolve())
row = {'path': 'python/venv/lib/libpython3.13.dylib', 'type': 'symlink', 'mode': 0o755, 'linkTarget': os.readlink(link)}
table, _ = tables.runtime_table(json.dumps({'sourceVersion': 'test', 'files': [row]}).encode())
assert b'"python/venv/lib/libpython3.13.dylib", \\'l\\'' in table, table
assert b'"../../runtime/lib/libpython3.13.dylib"' in table, table

# Calling prune_runtime when a target is missing must fail loudly.
failed = False
try:
    distribution.prune_runtime(stage)
except SystemExit:
    failed = True
assert failed, 'expected SystemExit when prune target missing'

print('runtime tier1 checks passed')
`;
    const run = spawnSync('python3', ['-c', script,
      path.join(repoRoot, 'scripts/runtime'),
      path.join(repoRoot, 'apps/daemon/native/owner/archives'),
      scratch], {encoding: 'utf8'});
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /runtime tier1 checks passed/);
  } finally {
    rmSync(scratch, {recursive: true, force: true});
  }
});

const xcrun = (...args) => process.platform === 'darwin' && spawnSync('xcrun', args, {encoding: 'utf8'}).stdout?.trim();
const sdk = xcrun('--sdk', 'macosx', '--show-sdk-path');
const clang = xcrun('--sdk', 'macosx', '-f', 'clang');
const dsymutil = xcrun('--sdk', 'macosx', '-f', 'dsymutil');
const strip = xcrun('--sdk', 'macosx', '-f', 'strip');

test('link.py runs dsymutil + strip -x before hashing and preserves UUID, globals, and pins', {skip: !(sdk && clang && dsymutil && strip) && 'needs macOS toolchain'}, () => {
  const linkPy = readFileSync(path.join(repoRoot, 'apps/daemon/native/owner/link.py'), 'utf8');
  const dsymIdx = linkPy.indexOf('["xcrun", "dsymutil"');
  const stripIdx = linkPy.indexOf('["xcrun", "strip", "-x", executable]');
  const readIdx = linkPy.indexOf('content = executable.read_bytes()');
  assert.ok(dsymIdx > 0 && stripIdx > dsymIdx && readIdx > stripIdx,
    'link.py must run dsymutil then strip -x before reading executable bytes for pin check and executableSha256');
  assert.match(linkPy, /check\(value and value\.encode\(\) in content/);
  assert.match(linkPy, /"executableSha256": hashlib\.sha256\(content\)/);

  const scratch = mkdtempSync(path.join(tmpdir(), 'aux-f1-strip-'));
  try {
    const src = path.join(scratch, 'probe.c');
    const bin = path.join(scratch, 'probe');
    const dsym = path.join(scratch, 'probe.dSYM');
    const pin = 'aux_pin_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    writeFileSync(src, `
#include <stdio.h>
__attribute__((used)) const char kPin[] = "${pin}";
static int local_helper_only(int x) { return x + 7; }
__attribute__((visibility("default"))) int napi_create_object(int x) { return local_helper_only(x); }
int main(void) { printf("%s %d\\n", kPin, napi_create_object(3)); return 0; }
`);
    const cc = spawnSync(clang, ['-isysroot', sdk, '-O2', '-g', src, '-o', bin], {encoding: 'utf8'});
    assert.equal(cc.status, 0, cc.stderr);
    assert.equal(spawnSync(dsymutil, [bin, '-o', dsym], {encoding: 'utf8'}).status, 0);
    assert.equal(spawnSync(strip, ['-x', bin], {encoding: 'utf8'}).status, 0);

    const uuidOf = target => spawnSync('dwarfdump', ['--uuid', target], {encoding: 'utf8'}).stdout.match(/UUID: ([0-9A-F-]{36})/)?.[1];
    const binUuid = uuidOf(bin);
    const dsymUuid = uuidOf(dsym);
    assert.ok(binUuid && binUuid === dsymUuid, `UUID mismatch: bin=${binUuid} dsym=${dsymUuid}`);

    const globals = spawnSync('nm', ['-gU', bin], {encoding: 'utf8'}).stdout;
    assert.match(globals, /_napi_create_object/, 'global _napi_* export must survive strip -x');
    const allSyms = spawnSync('nm', [bin], {encoding: 'utf8'}).stdout;
    assert.doesNotMatch(allSyms, /local_helper_only/, 'local symbols must be stripped by strip -x');

    assert.ok(readFileSync(bin).includes(Buffer.from(pin)), 'compiled-in pin string must survive strip -x');
    const execRun = spawnSync(bin, {encoding: 'utf8'});
    assert.equal(execRun.status, 0);
    assert.equal(execRun.stdout.trim(), `${pin} 10`);
  } finally {
    rmSync(scratch, {recursive: true, force: true});
  }
});
