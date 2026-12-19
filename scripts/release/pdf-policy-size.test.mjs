import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {repoRoot} from '../lib/repo-root.mjs';
import {owner, renderDaemonPolicy} from './daemon-policy-source.mjs';
const sdk = process.platform === 'darwin' && spawnSync('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], {encoding: 'utf8'}).stdout?.trim();

test('the decoded signed policy retains each accepted PDF size and refuses mismatched pairs', {skip: !sdk && 'needs swiftc'}, t => {
  const work = mkdtempSync(path.join(tmpdir(), 'aux-pdf-policy-size-'));
  t.after(() => rmSync(work, {recursive: true, force: true}));
  const built = spawnSync('python3', [path.join(repoRoot, 'scripts/lib/swift_harness.py'), 'pdf-policy-size',
    '-sdk', sdk, '-target', 'arm64-apple-macos13.5', '-D', 'AUX_BROWSER_ONLY_NATIVE_STARTUP', '-parse-as-library',
    renderDaemonPolicy(work), path.join(owner, 'test/PdfPolicySizeTests.swift'),
    path.join(owner, 'swift/EnvelopeRecords.swift')], {encoding: 'utf8'});
  assert.equal(built.status, 0, built.stderr);
  const run = spawnSync(built.stdout.trim(), {encoding: 'utf8'});
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /PDF signed-policy size checks passed/);
});

// The bootstrap policy (Swift) and the native host's image capture (C++) each pin the add-ons. A build accepted by one
// and refused by the other starts a daemon that dies at once, so their pairs must match.
test('the policy identities and the native image pins accept the same add-on digests and sizes', async () => {
  const {readFile} = await import('node:fs/promises');
  const swift = await readFile(path.join(owner, 'swift/daemon-policy.swift.in'), 'utf8');
  const identity = name => {
    const body = swift.slice(swift.indexOf(`enum ${name}`), swift.indexOf('\n}\n', swift.indexOf(`enum ${name}`)));
    const hashes = Object.fromEntries([...body.matchAll(/static let (\w+)="([0-9a-f]{64})"/g)].map(m => [m[1], m[2]]));
    const sizes = Object.fromEntries([...body.matchAll(/static let (\w+)=([\d_]+)\n/g)].map(m => [m[1], m[2]]));
    // The builds table lists every accepted pair, as named constants or as literals modules.py added.
    const start = body.indexOf('=[', body.indexOf('static let builds'));
    const table = body.slice(start + 2, body.indexOf('\n    ]\n', start));
    const pairs = [...table.matchAll(/\(([^(),]+),([^(),]+)\)/g)].map(([, sha, size]) => {
      [sha, size] = [sha.trim(), size.trim()];
      const digest = sha.startsWith('"') ? sha.slice(1, -1) : hashes[sha];
      const bytes = /^\d/.test(size) ? size : sizes[size];
      assert.ok(digest && bytes, `${name} names a digest and size for every build`);
      return `${digest}:${Number(bytes.replaceAll('_', ''))}`;
    });
    assert.deepEqual(new Set(Object.values(hashes)).size, Object.keys(hashes).length, `${name} names each digest once`);
    return new Set(pairs);
  };
  const pins = async (file, pattern) => new Set([...(await readFile(path.join(owner, 'src', file), 'utf8')).matchAll(pattern)]
    .map(m => `${m[1]}:${Number(m[2].replaceAll("'", ''))}`));
  assert.deepEqual(await pins('pdf-lifetime.cc', /\{"([0-9a-f]{64})", ([\d']+), AuxPdfHostCapture::current\}/g), identity('AuxFreshBootstrapPdfIdentity'));
  assert.deepEqual(await pins('utility-lifetime.cc', /\{"([0-9a-f]{64})", ([\d']+)\}/g), identity('AuxFreshBootstrapMacUtilitiesIdentity'));
});
