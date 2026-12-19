import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { delimiter, dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { remotePqWorks } from './pq-remote.mjs';
import { RELEASE_REFUSED_EXIT } from './pq-update.mjs';

const installer = fileURLToPath(new URL('./install.sh', import.meta.url));
/** aux.mjs as build-sea.sh publishes it for install.sh: bundled with its modules into one file. */
const bundled = mkdtempSync(join(tmpdir(), 'aux-cli-bundle-'));
after(() => rmSync(bundled, { recursive: true, force: true }));
const source = join(bundled, 'aux.mjs');
createRequire(new URL('../daemon/package.json', import.meta.url))('esbuild').buildSync({ entryPoints: [fileURLToPath(new URL('./aux.mjs', import.meta.url))],
  bundle: true, platform: 'node', target: 'node22', format: 'esm', outfile: source, logLevel: 'error' });

test('install validates the CLI before replacing a working installation', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'aux-cli-install-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const payloadDir = join(home, 'cli "$data`');
  const binDir = join(home, 'bin');
  const launcher = join(binDir, 'aux');
  const payload = join(payloadDir, 'aux.mjs');
  const runtimeDir = join(home, 'runtime');
  const env = {
    ...process.env,
    HOME: home,
    PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
    AUX_CLI_HOME: payloadDir,
    AUX_BIN_DIR: binDir,
    AUX_CLI_SOURCE: source,
  };

  const installed = spawnSync('sh', [installer], { env, encoding: 'utf8' });
  assert.equal(installed.status, 0, installed.stderr);
  const active = spawnSync(launcher, ['--version'], { env, encoding: 'utf8' });
  assert.equal(active.status, 0, active.stderr);
  assert.match(active.stdout.trim(), /^\d+\.\d+\.\d+/);
  assert.match(installed.stdout, /Installed aux \d+\.\d+\.\d+/);
  const installedLauncher = readFileSync(launcher);
  const installedPayload = readFileSync(payload);

  for (const [envKey, file] of [['AUX_BIN_DIR', 'aux'], ['AUX_CLI_HOME', 'aux.mjs']]) {
    const blockedDir = join(home, envKey);
    const blockedFile = join(blockedDir, file);
    mkdirSync(blockedFile, { recursive: true });
    const blocked = spawnSync('sh', [installer], { env: { ...env, [envKey]: blockedDir }, encoding: 'utf8' });
    assert.equal(blocked.status, 1);
    assert.ok(blocked.stderr.includes(`${blockedFile} is a directory`), blocked.stderr);
    assert.equal(blocked.stdout, '');
    assert.deepEqual(readdirSync(blockedFile), []);
    assert.deepEqual(readFileSync(launcher), installedLauncher);
    assert.deepEqual(readFileSync(payload), installedPayload);
  }

  mkdirSync(runtimeDir);
  const brokenNode = join(runtimeDir, 'node');
  const replacement = join(home, 'replacement.mjs');
  writeFileSync(replacement, 'console.log("0.0.0")\n');
  const brokenEnv = { ...env, AUX_CLI_SOURCE: replacement, PATH: [runtimeDir, env.PATH].join(delimiter) };

  for (const [exitCode, failure] of [[23, /could not run the portable CLI with Node 24/], [0, /returned no version/]]) {
    writeFileSync(brokenNode, `#!/bin/sh\ncase "$1" in -p) echo 24.12.0;; -e) exit 0;; *) exit ${exitCode};; esac\n`, { mode: 0o755 });
    const failed = spawnSync('sh', [installer], { env: brokenEnv, encoding: 'utf8' });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, failure);
    assert.equal(failed.stdout, '');
    assert.deepEqual(readFileSync(launcher), installedLauncher);
    assert.deepEqual(readFileSync(payload), installedPayload);
    assert.deepEqual(readdirSync(binDir), ['aux']);
    assert.deepEqual(readdirSync(payloadDir), ['aux.mjs']);
  }
});

/** A machine whose Node can't make the hybrid key exchange (before 24.7), as `uname` says: Linux gets the binary, which carries
 * its own Node, and a Mac is told which Node it needs. Neither gets an aux.mjs that could never pair with a current Mac. */
test('install gives a Node without ML-KEM the Linux binary, or on a Mac says which Node it needs', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'aux-cli-install-old-node-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const runtimeDir = join(home, 'runtime'), site = join(home, 'site'), binDir = join(home, 'bin'), payloadDir = join(home, 'cli');
  mkdirSync(runtimeDir);
  mkdirSync(site);
  // Node 22: it answers the version, and the installer's ML-KEM round trip fails as it does there.
  writeFileSync(join(runtimeDir, 'node'), '#!/bin/sh\ncase "$1" in -p) echo 22.12.0;; *) exit 1;; esac\n', { mode: 0o755 });
  const binary = '#!/bin/sh\necho 9.9.9\n';
  writeFileSync(join(site, 'aux-linux-x64'), binary);
  writeFileSync(join(site, 'aux-linux-x64.sha256'), `${createHash('sha256').update(binary).digest('hex')}  aux-linux-x64\n`);
  const install = (system) => {
    writeFileSync(join(runtimeDir, 'uname'), `#!/bin/sh\ncase "$1" in -s) echo ${system};; -m) echo x86_64;; esac\n`, { mode: 0o755 });
    return spawnSync('sh', [installer], { encoding: 'utf8', env: { ...process.env, HOME: home, PATH: [runtimeDir, '/usr/bin', '/bin'].join(delimiter),
      AUX_CLI_HOME: payloadDir, AUX_BIN_DIR: binDir, AUX_CLI_BASE_URL: `file://${site}`, AUX_CLI_SOURCE: source } });
  };

  const mac = install('Darwin');
  assert.equal(mac.status, 1);
  assert.match(mac.stderr, /Node 24\.7 or later is required: Node 22\.12\.0 can't make Aux's hybrid key exchange/);
  assert.equal(mac.stdout, '');

  const linux = install('Linux');
  assert.equal(linux.status, 0, linux.stderr);
  assert.match(linux.stdout, /Node 22\.12\.0 can't make Aux's hybrid key exchange[\s\S]*Installed aux 9\.9\.9/);
  assert.deepEqual(readdirSync(payloadDir), ['aux']);
  const installed = spawnSync(join(binDir, 'aux'), ['--version'], { encoding: 'utf8' });
  assert.equal(installed.stdout.trim(), '9.9.9');
});

test('the installer\'s ML-KEM and ML-DSA checks agree with this Node and with the CLI\'s own', () => {
  // This suite runs on Node 24.7 or later, which every current Mac needs; both probes must accept it.
  for (const name of ['hybrid_probe', 'pq_probe']) {
    const probe = readFileSync(installer, 'utf8').match(new RegExp(`^${name}='([\\s\\S]*?)'$`, 'm'))[1];
    const ran = spawnSync(process.execPath, ['-e', probe]);
    assert.equal(ran.status, 0, `${name}: ${ran.stderr}`);
  }
  assert.equal(remotePqWorks(), true);
});

test('the published file loads on a Node without ML-KEM or ML-DSA, which stays on version 2', () => {
  // Node 22 has neither encapsulate nor decapsulate: a named import of either would stop aux before it runs. Its post-quantum
  // calls go through the crypto module object, behind remotePqWorks().
  const named = [...readFileSync(source, 'utf8').matchAll(/import\s*\{([^}]*)\}\s*from\s*["']node:crypto["']/g)]
    .flatMap(([, names]) => names.split(',').map(name => name.trim().split(/\s+as\s+/)[0]));
  assert.deepEqual(named.filter(name => ['encapsulate', 'decapsulate'].includes(name)), []);
});

/** An installed CLI from 1.4.0 on runs `aux update`, which checks the release signature; an older one, or none, is
 * replaced from the site against its SHA-256 as before. */
test('install has an installed signature-checking CLI update itself, stops only when it refuses the release', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'aux-cli-install-update-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const site = join(home, 'site'), binDir = join(home, 'bin'), payloadDir = join(home, 'cli'), payload = join(payloadDir, 'aux.mjs');
  mkdirSync(site);
  mkdirSync(payloadDir);
  const published = 'console.log("1.4.1")\n';
  writeFileSync(join(site, 'aux.mjs'), published);
  writeFileSync(join(site, 'aux.mjs.sha256'), `${createHash('sha256').update(published).digest('hex')}  aux.mjs\n`);
  const cli = (version, update) => `import {writeFileSync} from 'node:fs';
if (process.argv[2] === '--version') console.log(${JSON.stringify(version)});
else if (process.argv[2] === 'update') { ${update} }\n`;
  const env = { ...process.env, HOME: home, PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
    AUX_CLI_HOME: payloadDir, AUX_BIN_DIR: binDir, AUX_CLI_BASE_URL: `file://${site}` };
  delete env.AUX_CLI_SOURCE;

  assert.match(readFileSync(installer, 'utf8'), new RegExp(`"\\$status" -ne ${RELEASE_REFUSED_EXIT} \\]`));
  const refusing = cli('1.4.0', `console.error("aux update: Invalid release signature. The installed aux is unchanged."); process.exit(${RELEASE_REFUSED_EXIT});`);
  writeFileSync(payload, refusing);
  const refused = spawnSync('sh', [installer], { env, encoding: 'utf8' });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Invalid release signature[\s\S]*the installed aux refused the update/);
  assert.equal(readFileSync(payload, 'utf8'), refusing);

  // Anything else (the network, a release still publishing) keeps the installed CLI and finishes the install, launcher included.
  const offline = cli('1.4.0', 'console.error("aux update: could not download https://withaux.com/cli/aux.mjs.aux-pq (404). The installed aux is unchanged."); process.exit(1);');
  writeFileSync(payload, offline);
  rmSync(binDir, { recursive: true, force: true });
  const kept = spawnSync('sh', [installer], { env, encoding: 'utf8' });
  assert.equal(kept.status, 0, kept.stderr);
  assert.match(kept.stderr, /\(404\)[\s\S]*Keeping the installed aux/);
  assert.match(kept.stdout, /Installed aux 1\.4\.0/);
  assert.equal(readFileSync(payload, 'utf8'), offline);
  assert.equal(spawnSync(join(binDir, 'aux'), ['--version'], { env, encoding: 'utf8' }).stdout.trim(), '1.4.0');

  writeFileSync(payload, cli('1.4.0', `writeFileSync(${JSON.stringify(payload)}, ${JSON.stringify(cli('1.4.2', ''))}); console.log("Updated aux 1.4.0 to 1.4.2");`));
  const updated = spawnSync('sh', [installer], { env, encoding: 'utf8' });
  assert.equal(updated.status, 0, updated.stderr);
  assert.match(updated.stdout, /Updated aux 1\.4\.0 to 1\.4\.2[\s\S]*Installed aux 1\.4\.2/);

  writeFileSync(payload, cli('1.3.2', 'process.exit(1);'));
  const bootstrapped = spawnSync('sh', [installer], { env, encoding: 'utf8' });
  assert.equal(bootstrapped.status, 0, bootstrapped.stderr);
  assert.match(bootstrapped.stdout, /Installed aux 1\.4\.1/);
  assert.equal(readFileSync(payload, 'utf8'), published);
});
