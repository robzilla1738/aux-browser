// Disposable macOS only. Run inside a guest with Aux already open in a normal
// window and Developer mode enabled for the data group. Use the ID from aux list.
// node chromium/tests/cli-extensions-smoke.mjs --disposable-mac /Applications/Aux.app <profile-id> <guest-work-dir>
//
// The guest retains the fixture and installation. Discard it after verification.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtempSync, realpathSync, writeFileSync} from 'node:fs';
import {basename, isAbsolute, join} from 'node:path';

const [mode, app, profileId, work] = process.argv.slice(2);
if (process.platform !== 'darwin' || mode !== '--disposable-mac' || process.argv.length !== 6 ||
    !isAbsolute(app) || !profileId || !isAbsolute(work)) {
  throw Error('Usage inside a disposable Mac only: --disposable-mac <absolute Aux.app> <profile-id> <absolute guest-work-dir>');
}
const cli = join(app, 'Contents/Resources/aux/apps/cli/Aux CLI.app/Contents/MacOS/aux-cli');
const cwd = realpathSync.native(work);

function run(args, expectedStatus = 0) {
  const result = spawnSync(cli, args, {cwd, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe']});
  if (result.error) throw result.error;
  assert.equal(result.status, expectedStatus, `aux ${args.join(' ')} exited ${result.status}: ${result.stderr}`);
  return result;
}

// Verify the exact profile before making any change. A Space name or default
// selection could silently point a successful installation at another group.
const listed = JSON.parse(run(['list', '--profile', profileId]).stdout);
assert.equal(listed.ok, true);
assert.deepEqual(listed.profiles.map(profile => profile.id), [profileId]);

const folder = mkdtempSync(join(cwd, 'Aux CLI extension '));
const manifest = {manifest_version: 3, name: 'Aux CLI smoke fixture', version: '1.0.0'};
writeFileSync(join(folder, 'manifest.json'), JSON.stringify(manifest), {flag: 'wx'});
// Without a manifest key Chromium derives the ID from the canonical path.
const digest = createHash('sha256').update(realpathSync.native(folder)).digest('hex');
const id = digest.slice(0, 32).replace(/./g, digit => 'abcdefghijklmnop'[parseInt(digit, 16)]);
const target = ['--profile', profileId];

// Only local fixture paths go through the transport, including failure cases.
const missing = run(['extensions', 'install', folder, '--profile', randomUUID()], 69);
const failure = JSON.parse(missing.stdout);
assert.equal(failure.ok, false);
assert.equal(failure.error, 'profile-missing-or-ambiguous');
for (const [args, expected] of [
  [[join(folder, 'manifest.json')], /folder containing manifest\.json/],
  [[folder, '--unpacked', '--unpacked'], /--unpacked is given twice/],
]) {
  const result = run(['extensions', 'install', ...target, ...args], 64);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, expected);
}

for (const args of [
  ['extensions', 'install', basename(folder), ...target],
  ['extension', 'install', '--unpacked', `--profile=${profileId}`, folder],
]) {
  const answer = JSON.parse(run(args).stdout);
  assert.equal(answer.ok, true);
  assert.equal(answer.enabled, true);
  assert.equal(answer.id, id);
  assert.equal(answer.profileId, profileId);
  assert.equal(answer.source, 'unpacked');
  assert.equal(answer.name, manifest.name);
  assert.equal(answer.version, manifest.version);
}
console.log(JSON.stringify({ok: true, profileId, id, folder, installs: 2, errorsChecked: 3}));
