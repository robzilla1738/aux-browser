import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {execFileSync, spawnSync} from 'node:child_process';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {MARKER, POLICY, readBuildOutput, readNativeUserAuxLaunch} from './aux-user-launch.mjs';
import {AUX_PORTS, HOME_FOLDERS, SIGNED, adhocSigned, assertAuxPortsFree, launchEnvironment, loginKeychain, persistentHome, temporaryHome} from './aux-development-home.mjs';
import {parse} from '../aux.mjs';

const bundle = {version: 1, implementation: 'aux', identityProfile: 'aux-v1', stateIdentityVersion: 2, nativeStartupMode: 'ordinary-user-v1'};
const policy = {format: 'aux.fresh.bootstrap.policy.v9', role: 'daemon', accessGroup: 'ABCDE12345.dev.aux.local',
  authoritySelection: 'aux.fresh.authority.host-availability.v1', nativeHostLayout: 'embedded-daemon',
  taskLayout: 'aux.native.task-control-split.v1', storageLocation: {format: 'aux.current-os-user-location.v1'}};
const sha256 = text => createHash('sha256').update(text).digest('hex');

/** A build output as scripts/mac/build.py leaves it, under a disposable folder. */
async function output(scope, value = policy, name = 'build') {
  const folder = join(scope, name), app = join(folder, 'Aux.app');
  await mkdir(join(app, POLICY, '..'), {recursive: true, mode: 0o700});
  const text = JSON.stringify(value);
  await writeFile(join(app, POLICY), text, {mode: 0o600});
  await writeFile(join(app, MARKER), JSON.stringify(bundle), {mode: 0o600});
  await writeFile(join(folder, 'receipt.json'), JSON.stringify({stage: 'unsigned-development', build: 833, commit: 'f'.repeat(40), bootstrap: sha256(text)}), {mode: 0o600});
  return {folder, app, text};
}

test('package preflight reads the build output and its policy, never user roots', async () => {
  const scope = await realpath(await mkdtemp(join(tmpdir(), 'aux-user-launch-fixture-')));
  try {
    const {folder, app} = await output(scope);
    const {receipt, receiptSha256} = await readBuildOutput(folder, {home: join(scope, 'home')});
    assert.equal(receiptSha256, sha256(await readFile(join(folder, 'receipt.json'))), 'the digest a signed copy names');
    assert.deepEqual(await readNativeUserAuxLaunch(app, bundle, receipt), {
      identity: {identityProfile: 'aux-v1', stateIdentityVersion: 2, service: 'aux-daemon'}});
    // Release builds carry v10 (fixed add-on pins) and, from build 420, v11 (the policy generation).
    const pins = {pdfModule: {sha256: 'a'.repeat(64), bytes: 1}, macOSUtilitiesModule: {sha256: 'b'.repeat(64), bytes: 2}};
    const v10 = {...policy, format: 'aux.fresh.bootstrap.policy.v10', ...pins};
    const v11 = {...v10, format: 'aux.fresh.bootstrap.policy.v11', policyGeneration: 420};
    for (const accepted of [v10, v11, {...v11, policyGeneration: 2 ** 32 - 1}]) {
      await writeFile(join(app, POLICY), JSON.stringify(accepted));
      assert.equal((await readNativeUserAuxLaunch(app, bundle)).identity.service, 'aux-daemon');
    }
    await assert.rejects(readNativeUserAuxLaunch(app, bundle, receipt), /differs from the one its build receipt records/);
    const {pdfModule, ...v10WithoutPdf} = v10;
    const {policyGeneration, ...v11WithoutGeneration} = v11;
    for (const refused of [v10WithoutPdf, {...v10, policyGeneration: 420}, {...v10, pdfModule: 'pin'}, v11WithoutGeneration,
      {...v11, policyGeneration: 0}, {...v11, policyGeneration: 2 ** 32}, {...v11, policyGeneration: '420'}, {...v11, policyGeneration: 1.5},
      {...policy, policyGeneration: 420}, {...v11, format: 'aux.fresh.bootstrap.policy.v12'},
      {...policy, canonicalPrivateParent: scope}, {...policy, storageLocation: {...policy.storageLocation, home: scope}}]) {
      await writeFile(join(app, POLICY), JSON.stringify(refused));
      await assert.rejects(readNativeUserAuxLaunch(app, bundle), /fixed native-user location policy/, JSON.stringify(refused).slice(0, 120));
    }
  } finally {
    await rm(scope, {recursive: true});
  }
});

test('only an unsigned development output is a build output, and never an installed app', async () => {
  const scope = await realpath(await mkdtemp(join(tmpdir(), 'aux-build-output-')));
  try {
    const installed = await output(scope, policy, 'Applications/Aux build');
    await assert.rejects(readBuildOutput(installed.folder, {home: scope}), /not an installed app/);
    const {folder} = await output(scope);
    await assert.rejects(readBuildOutput(join(scope, 'missing'), {home: join(scope, 'home')}), /No build output/);
    await writeFile(join(folder, 'receipt.json'), JSON.stringify({stage: 'signed', bootstrap: 'a'.repeat(64)}));
    await assert.rejects(readBuildOutput(folder, {home: join(scope, 'home')}), /unsigned development assembly/);
    await rm(join(folder, 'receipt.json'));
    await assert.rejects(readBuildOutput(folder, {home: join(scope, 'home')}), /owned regular file/);
  } finally {
    await rm(scope, {recursive: true});
  }
});

test('a development build opens in a private home of its own, never the account\'s', async () => {
  const scope = await realpath(await mkdtemp(join(tmpdir(), 'aux-development-home-test-')));
  try {
    const kept = join(scope, 'kept'), account = join(scope, 'account');
    await mkdir(kept, {mode: 0o700});
    await mkdir(account, {mode: 0o700});
    assert.equal(await persistentHome(kept, account), kept);
    await symlink(kept, join(scope, 'link'));
    assert.equal(await persistentHome(join(scope, 'link'), account), kept, 'the home is canonical');
    await assert.rejects(persistentHome(account, account), /account's home/);
    await assert.rejects(persistentHome('kept', account), /absolute/);
    await assert.rejects(persistentHome(join(scope, 'missing'), account), /existing folder/);
    await chmod(kept, 0o755);
    await assert.rejects(persistentHome(kept, account), /mode 0700/);
    await writeFile(join(scope, 'file'), '', {mode: 0o700});
    await assert.rejects(persistentHome(join(scope, 'file'), account), /mode 0700/);
    await chmod(kept, 0o700);
    // An empty home gets the folders the browser opens its state under, as every account's home has them.
    for (const folder of HOME_FOLDERS) {
      const entry = await lstat(join(kept, folder));
      assert.ok(entry.isDirectory() && (entry.mode & 0o777) === 0o700, folder);
    }
    await writeFile(join(kept, 'Library/Caches/kept'), '');
    assert.equal(await persistentHome(kept, account), kept, 'a furnished home opens again as it is');
    assert.equal(await readFile(join(kept, 'Library/Caches/kept'), 'utf8'), '');
    const temporary = await temporaryHome();
    try {
      assert.equal(await realpath(temporary), temporary);
      assert.equal((await lstat(temporary)).mode & 0o777, 0o700);
      for (const folder of HOME_FOLDERS) assert.ok((await lstat(join(temporary, folder))).isDirectory(), folder);
      // Run with HOME at the development home, macOS finds the account's login keychain and nothing else.
      const env = {PATH: '/usr/bin:/bin', HOME: temporary, CFFIXED_USER_HOME: temporary};
      for (const command of ['default-keychain', 'list-keychains']) {
        const named = execFileSync('/usr/bin/security', [command, '-d', 'user'], {env, encoding: 'utf8'}).trim();
        assert.equal(named, JSON.stringify(loginKeychain()), command);
      }
    } finally {
      await rm(temporary, {recursive: true});
    }
    assert.deepEqual(launchEnvironment(kept, {PATH: '/bin', HOME: '/Users/someone', AUX_HOME: '/x', LANG: 'C'}),
      {PATH: '/bin', LANG: 'C', HOME: kept, CFFIXED_USER_HOME: kept, AUX_DEVELOPMENT_HOME: kept});
  } finally {
    await rm(scope, {recursive: true});
  }
});

test('a development build runs signed ad hoc, signed once per assembly', async () => {
  const scope = await realpath(await mkdtemp(join(tmpdir(), 'aux-adhoc-signed-')));
  try {
    let signs = 0;
    const sign = async (folder, out, digest) => {
      signs++;
      await mkdir(join(out, 'Aux.app'), {recursive: true});
      await writeFile(join(out, 'sign-receipt.json'), JSON.stringify({identity: 'adhoc', assemblySha256: digest}));
    };
    const signing = digest => (folder, out) => sign(folder, out, digest);
    const app = join(scope, SIGNED, 'Aux.app');
    assert.equal(await adhocSigned(scope, 'a'.repeat(64), signing('a'.repeat(64))), app);
    assert.equal(await adhocSigned(scope, 'a'.repeat(64), signing('a'.repeat(64))), app);
    assert.equal(signs, 1, 'the signed copy of the same assembly is reused');
    assert.equal(await adhocSigned(scope, 'b'.repeat(64), signing('b'.repeat(64))), app);
    assert.equal(signs, 2, 'another assembly is signed again');
    await assert.rejects(adhocSigned(scope, 'c'.repeat(64), signing('d'.repeat(64))), /not the ad hoc signed copy/);
  } finally {
    await rm(scope, {recursive: true});
  }
});

test('a launch waits for the development ports to be free, apart from a release\'s', async () => {
  assert.deepEqual(AUX_PORTS, [21620, 45303]);
  const held = createServer();
  await new Promise(resolve => held.listen({host: '127.0.0.1', port: 0}, resolve));
  const {port} = held.address();
  try {
    await assert.rejects(assertAuxPortsFree([port]), /in use/);
  } finally {
    await new Promise(resolve => held.close(resolve));
  }
  await assertAuxPortsFree([port]);
});

test('the launcher adds only development switches, and refuses before any state for a bad output', async () => {
  assert.deepEqual(parse(['--build', 'out', '--', '--enable-ui-devtools=9223', '--aux-ui-tweaks=gutter=8,row-height=30',
    '--enable-logging', '--log-file=/tmp/aux.log', '--v=1']).switches.length, 5);
  assert.equal(parse([], {AUX_BUILD_OUTPUT: '/x'}).build, '/x');
  assert.deepEqual(['home', 'keepHome'].map(key => parse(['--build', 'x', '--home', '/h'])[key]), ['/h', false]);
  assert.equal(parse(['--build', 'x', '--keep-home']).keepHome, true);
  for (const args of [[], ['--build'], ['--app', 'x'], ['--build', 'x', '--init-account'], ['--build', 'x', '--home'],
    ['--build', 'x', '--home', '/h', '--keep-home'], ['--temp-profile', '--build', 'x'], ['--build', 'x', '--', '--user-data-dir=/tmp/p'],
    ['--build', 'x', '--', '--profile-directory=Default'], ['--build', 'x', '--', '--use-mock-keychain'], ['--build', 'x', '--', '--log-file=relative']]) {
    assert.throws(() => parse(args, {}), Error, JSON.stringify(args));
  }
  const scope = await realpath(await mkdtemp(join(tmpdir(), 'aux-launch-refusal-')));
  try {
    const {folder} = await output(scope, {...policy, storageLocation: {format: 'other'}});
    const script = fileURLToPath(new URL('../aux.mjs', import.meta.url));
    for (const args of [['--build', folder], ['--build', folder, '--keep-home'], ['--build', join(scope, 'missing')]]) {
      const result = spawnSync(process.execPath, [script, ...args], {encoding: 'utf8', env: {PATH: process.env.PATH, TMPDIR: scope}});
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /location policy|No build output/);
    }
    assert.deepEqual((await readdir(scope)).sort(), ['build']);
  } finally {
    await rm(scope, {recursive: true});
  }
});
