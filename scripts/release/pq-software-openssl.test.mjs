import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {repoRoot} from '../lib/repo-root.mjs';
import {owner, successionSources} from './installation-succession-sources.mjs';

// AUX_NATIVE_LIBRARIES names the output of apps/daemon/native/owner/archives/build.py: the static libraries in archives/
// and the Node.js tree whose OpenSSL headers the shim compiles against.
const libraries = process.env.AUX_NATIVE_LIBRARIES && path.resolve(process.env.AUX_NATIVE_LIBRARIES);
const recipe = JSON.parse(readFileSync(path.join(owner, 'link.json'), 'utf8'));
const archives = ['libopenssl.a', 'libzlib.a', 'libzlib_data_chunk_simd.a', 'libzlib_adler32_simd.a', 'libzlib_arm_crc32.a', 'libzstd.a', 'libbrotli.a']
  .map(name => libraries && path.join(libraries, 'archives', name));
const skip = !libraries ? 'set AUX_NATIVE_LIBRARIES to the output of archives/build.py'
  : !archives.every(existsSync) && `AUX_NATIVE_LIBRARIES has no ${archives.find(archive => !existsSync(archive))}`;

test('the software pq_v1 authority on the daemon\'s OpenSSL matches CryptoKit and keeps every succession check', {skip}, () => {
  const work = mkdtempSync(path.join(tmpdir(), 'aux-pq-software-'));
  try {
    const object = path.join(work, 'aux-pq-software.o');
    const shim = recipe.objects['pq-software'];
    const node = path.join(libraries, 'node-v26.5.0');
    execFileSync('xcrun', ['clang++', '-Wall', '-Wextra', '-Werror', ...shim.flags.map(flag => flag.replace('{node}', node)),
      '-c', path.join(owner, shim.source), '-o', object]);
    const binary = execFileSync('python3', [path.join(repoRoot, 'scripts/lib/swift_harness.py'), 'pq-software-openssl',
      '-parse-as-library', '-D', 'AUX_ATOMIC_CSK_DISPATCH', '-D', 'AUX_PQ_OPENSSL_CROSS', '-target', 'arm64-apple-macos26.0',
      ...successionSources, object, ...archives, '-Xlinker', '-lc++'], {encoding: 'utf8', timeout: 300_000}).trim();
    assert.match(execFileSync(binary, {encoding: 'utf8', timeout: 60_000}), /Installation succession: all checks passed/);
  } finally { rmSync(work, {recursive: true, force: true}); }
});
