#!/usr/bin/env node
// Build an unsigned, source-pinned broker bundle in a new isolated output.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFile, lstat, mkdir, open, readFile, writeFile} from 'node:fs/promises';
import {basename, dirname, join, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {writePqTrustHeader} from './pq-trust-header.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const brokerSources = ['pq-native-verifier.cc', 'pq-broker-choice.mm', 'pq-broker-lease.cc',
  'pq-broker-transaction.mm', 'pq-floor-broker-service.mm'];
const objcSources = ['pq-keychain-floor.m', 'pq-broker-identity.m', 'pq-floor-broker-store.m'];
const identifier = 'dev.aux.browser.pq-floor-broker';
const executableName = 'AuxPqFloorBroker';
const boringsslPin = 'ea9f3a34c3977144c45d272be81842fd891a0bdb';
export const SIGNING_TEAM = /^[A-Z0-9]{10}$/;

async function exists(path) {
  return lstat(path).then(() => true, error => error.code === 'ENOENT' ? false : Promise.reject(error));
}

async function digest(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

function plist(build, version) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${identifier}</string>
<key>CFBundleExecutable</key><string>${executableName}</string>
<key>CFBundlePackageType</key><string>XPC!</string>
<key>CFBundleVersion</key><string>${build}</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
<key>LSMinimumSystemVersion</key><string>15.0</string>
<key>XPCService</key><dict><key>ServiceType</key><string>Application</string></dict>
</dict></plist>\n`;
}

// The release floor lives in the broker's private Keychain group (and, for root, a root-owned directory). A
// disposable fixture may link another AuxPqFloorEnvironment (pq-floor-broker-environment.h); its receipt
// names it, and a release refuses it.
export const KEYCHAIN_ENVIRONMENT = Object.freeze({source: join(here, 'pq-floor-broker-keychain.m'), defines: []});

export async function buildPqFloorBroker({roots, include, crypto, origin, build, version, team, work, output,
  environment = KEYCHAIN_ENVIRONMENT}) {
  if (!SIGNING_TEAM.test(team ?? '')) throw new Error('Set the signing team the app is signed with');
  const paths = Object.fromEntries(Object.entries({roots, include, crypto, work, output})
    .map(([key, value]) => [key, resolve(value)]));
  if (!Number.isSafeInteger(build) || build < 1 || build >= 2 ** 32 ||
      typeof version !== 'string' || !/^[0-9]+(?:\.[0-9]+){1,3}$/.test(version)) {
    throw new Error('Invalid broker build or version');
  }
  let url;
  // HTTPS, or for a disposable fixture a loopback HTTP origin (pq-updater-build.mjs allows only
  // https://withaux.com for production inputs).
  try { url = new URL(origin); } catch { throw new Error('Invalid frozen release origin'); }
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1')) ||
      url.origin !== origin || url.pathname !== '/' || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid frozen release origin');
  }
  if (paths.work === paths.output || paths.work.startsWith(`${paths.output}${sep}`) ||
      paths.output.startsWith(`${paths.work}${sep}`) ||
      await exists(paths.work) || await exists(paths.output)) {
    throw new Error('Broker work and output must be separate new directories');
  }
  const boringsslSource = dirname(paths.include);
  const sourceRevision = execFileSync('git', ['-C', boringsslSource, 'rev-parse', 'HEAD'],
    {encoding: 'utf8'}).trim();
  const sourceChanges = execFileSync('git', ['-C', boringsslSource, 'status', '--porcelain'],
    {encoding: 'utf8'}).trim();
  if (sourceRevision !== boringsslPin || sourceChanges) {
    throw new Error('Broker BoringSSL headers must come from the clean pinned source');
  }
  const archiveHeader = await open(paths.crypto, 'r');
  try {
    const magic = Buffer.alloc(8);
    if ((await archiveHeader.read(magic, 0, 8, 0)).bytesRead !== 8 ||
        magic.toString() !== '!<arch>\n') {
      throw new Error('Broker needs a regular BoringSSL archive, not a thin archive');
    }
  } finally { await archiveHeader.close(); }
  await readFile(join(paths.include, 'openssl/evp.h'));
  await mkdir(paths.work);
  const header = join(paths.work, 'AuxPqReleaseTrust.h');
  await writePqTrustHeader(paths.roots, header);
  const objects = [];
  for (const [source, defines] of [...objcSources.map(name => [join(here, name), []]),
    [resolve(environment.source), environment.defines]]) {
    const object = join(paths.work, `${objects.length}-${basename(source)}.o`);
    execFileSync('clang', ['-fobjc-arc', '-Wall', '-Wextra', '-Werror',
      '-mmacosx-version-min=15.0', `-DAUX_SIGNING_TEAM="${team}"`, '-I', here, ...defines.map(define => `-D${define}`), '-c', source, '-o', object]);
    objects.push(object);
  }
  const linked = join(paths.work, executableName);
  execFileSync('clang++', ['-std=c++17', '-fobjc-arc', '-Wall', '-Wextra', '-Werror',
    '-mmacosx-version-min=15.0', '-I', paths.include, '-I', paths.work, '-I', here,
    `-DAUX_PQ_RELEASE_ORIGIN=${JSON.stringify(origin)}`,
    '-framework', 'Foundation', '-framework', 'Security', '-framework', 'LocalAuthentication',
    // Omit the linker's debug map, which records the absolute paths of archive members.
    '-Wl,-S', ...brokerSources.map(source => join(here, source)), ...objects, paths.crypto,
    '-o', linked]);
  const buildInfo = execFileSync('vtool', ['-show-build', linked], {encoding: 'utf8'});
  if (!/minos 15\.0(?:\s|$)/.test(buildInfo)) throw new Error('Broker executable exceeds macOS 15');
  const executable = join(paths.output, 'Contents/MacOS', executableName);
  await mkdir(dirname(executable), {recursive: true});
  await copyFile(linked, executable);
  const receipt = {format: 'aux-pq-floor-broker-build-v1', identifier, build, version, team,
    macosMinimum: '15.0', origin, rootsSha256: await digest(paths.roots),
    trustHeaderSha256: await digest(header), cryptoSha256: await digest(paths.crypto),
    boringsslSourceRevision: sourceRevision,
    boringsslEvpHeaderSha256: await digest(join(paths.include, 'openssl/evp.h')),
    sources: Object.fromEntries(await Promise.all([...brokerSources, ...objcSources]
      .map(async name => [name, await digest(join(here, name))]))),
    floorEnvironment: {source: basename(environment.source), sha256: await digest(environment.source),
      defines: environment.defines},
    executableSha256: await digest(executable)};
  await writeFile(join(paths.work, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`, {flag: 'wx'});
  // Write this last: a release refuses an incomplete XPC bundle without its Info.plist.
  await writeFile(join(paths.output, 'Contents/Info.plist'), plist(build, version), {flag: 'wx'});
  return {output: paths.output, receipt};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [roots, include, crypto, origin, buildText, version, work, output] = process.argv.slice(2);
  if (process.argv.length !== 10 || !process.env.AUX_SIGNING_TEAM) {
    console.error('usage: AUX_SIGNING_TEAM=TEAMID node pq-floor-broker-build.mjs ROOTS BORINGSSL_INCLUDE LIBCRYPTO ORIGIN BUILD VERSION NEW_WORK NEW_XPC');
    process.exitCode = 2;
  } else {
    try {
      const result = await buildPqFloorBroker({roots, include, crypto, origin,
        build: Number(buildText), version, team: process.env.AUX_SIGNING_TEAM, work, output});
      console.log(result.output);
    } catch (error) {
      console.error(`Aux PQ broker build failed: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
