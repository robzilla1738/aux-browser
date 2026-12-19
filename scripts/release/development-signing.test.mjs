// The daemon's signer and Keychain rules, compiled as the release and as a development build.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {repoRoot} from '../lib/repo-root.mjs';
import {owner, renderDaemonPolicy} from './daemon-policy-source.mjs';
const sdk = process.platform === 'darwin' && spawnSync('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], {encoding: 'utf8'}).stdout?.trim();

for (const [name, defines, expected] of [['release', [], 'release'], ['development', ['-D', 'AUX_DEVELOPMENT_BUILD'], 'development']]) {
  test(`the ${name} daemon accepts only its own signatures and Keychain placement`, {skip: !sdk && 'needs swiftc'}, t => {
    const work = mkdtempSync(path.join(tmpdir(), 'aux-development-signing-'));
    t.after(() => rmSync(work, {recursive: true, force: true}));
    const built = spawnSync('python3', [path.join(repoRoot, 'scripts/lib/swift_harness.py'), `development-signing-${name}`,
      '-sdk', sdk, '-target', 'arm64-apple-macos13.5', '-D', 'AUX_BROWSER_ONLY_NATIVE_STARTUP', ...defines, '-parse-as-library',
      renderDaemonPolicy(work), path.join(owner, 'swift/AuxKeychainPlacement.swift'),
      path.join(owner, 'test/DevelopmentSigningTests.swift'), path.join(owner, 'swift/EnvelopeRecords.swift')], {encoding: 'utf8'});
    assert.equal(built.status, 0, built.stderr);
    const run = spawnSync(built.stdout.trim(), {encoding: 'utf8'});
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, new RegExp(`${expected} signing checks passed`));
    // The daemon checks the browser against one literal in its image, as the release has always carried it.
    const requirement = name === 'release'
      ? 'anchor apple generic and identifier "dev.aux.browser" and certificate leaf[subject.OU] = "ABCDE12345"'
      : 'identifier "dev.aux.browser"';
    assert.ok(run.stdout.includes(`browser requirement: ${requirement}\n`), run.stdout);
    assert.ok(readFileSync(built.stdout.trim()).includes(Buffer.from(requirement + '\0')), `${requirement} is not one literal`);
  });
}

test('the browser checks the daemon\'s signature by the rule the daemon checks itself by', () => {
  // The browser refuses to start a daemon its copy of the rule refuses, so the two copies are one rule.
  const rule = file => {
    const source = readFileSync(file, 'utf8');
    const start = source.indexOf('func validateCapturedFreshBootstrapSignature');
    assert.ok(start >= 0, file);
    return source.slice(start, source.indexOf('\n}\n', start));
  };
  assert.equal(rule(path.join(repoRoot, 'chromium/identity/chrome/browser/aux/native_peer_policy/AuxFreshBootstrapPolicy.swift.in')),
    rule(path.join(owner, 'swift/daemon-policy.swift.in')));
});
