#!/usr/bin/env node
// Build an unsigned updater only from a receipt-checked Sparkle fork and pinned BoringSSL source.
import {spawnSync, execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {closeSync, openSync} from 'node:fs';
import {lstat, mkdir, open, readFile, readdir, readlink, stat, writeFile} from 'node:fs/promises';
import {join, relative, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {verifyPqSparklePreparation} from './pq-sparkle-prepare.mjs';

const boringSslPin = 'ea9f3a34c3977144c45d272be81842fd891a0bdb';

async function digest(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

export async function snapshotTree(directory) {
  const entries = {};
  async function visit(path, prefix) {
    for (const entry of await readdir(path, {withFileTypes: true})) {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      const location = join(path, entry.name);
      if (entry.isDirectory()) await visit(location, name);
      else if (entry.isFile()) entries[name] = {sha256: await digest(location)};
      else if (entry.isSymbolicLink()) entries[name] = {link: await readlink(location)};
      else throw new Error(`Unsupported framework entry: ${location}`);
    }
  }
  await visit(directory, '');
  return Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b)));
}

function git(path, ...args) {
  return execFileSync('git', ['-C', path, ...args], {encoding: 'utf8'}).trim();
}

function contains(parent, child) {
  const path = relative(parent, child);
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !path.startsWith(sep));
}

async function requireNewWork(work, prepared, boringSslSource) {
  if (contains(prepared, work) || contains(boringSslSource, work) ||
      contains(work, prepared) || contains(work, boringSslSource) ||
      await lstat(work).then(() => true, error => error.code === 'ENOENT' ? false : Promise.reject(error))) {
    throw new Error('Build work must be a separate new directory');
  }
}

async function verifyInputs(prepared, roots, boringSslSource) {
  const preparation = await verifyPqSparklePreparation(prepared, roots);
  const changed = git(prepared, 'diff', 'HEAD', '--name-only').split('\n').filter(Boolean);
  const untracked = git(prepared, 'ls-files', '--others', '--exclude-standard').split('\n').filter(Boolean);
  const ignored = git(prepared, 'ls-files', '--others', '--ignored', '--exclude-standard')
    .split('\n').filter(Boolean);
  const expected = [...Object.keys(preparation.files), 'AuxPqSparklePreparation.json'].sort();
  if (JSON.stringify([...new Set([...changed, ...untracked, ...ignored])].sort()) !== JSON.stringify(expected)) {
    throw new Error('Prepared Sparkle has files outside its preparation receipt');
  }
  if (git(boringSslSource, 'rev-parse', 'HEAD') !== boringSslPin ||
      git(boringSslSource, 'status', '--porcelain', '--untracked-files=all')) {
    throw new Error('BoringSSL source must be clean and publisher pinned');
  }
  const source = await stat(join(boringSslSource, 'CMakeLists.txt'));
  if (!source.isFile()) throw new Error('BoringSSL CMake source is missing');
  return preparation;
}

export async function planPqSparkleLink({prepared, roots, boringSslSource, work, team}) {
  if (!/^[A-Z0-9]{10}$/.test(team ?? '')) throw new Error('Set the signing team the app is signed with');
  const paths = Object.fromEntries(Object.entries({prepared, roots, boringSslSource, work})
    .map(([name, path]) => [name, resolve(path)]));
  await requireNewWork(paths.work, paths.prepared, paths.boringSslSource);
  await verifyInputs(paths.prepared, paths.roots, paths.boringSslSource);
  const sourceClone = join(paths.work, 'boringssl-source');
  const cryptoBuild = join(paths.work, 'boringssl-build');
  const crypto = join(cryptoBuild, 'libcrypto.a');
  const derived = join(paths.work, 'derived');
  // BoringSSL's diagnostic strings include __FILE__ even after stripping debug symbols.
  const mapSource = `-ffile-prefix-map=${JSON.stringify(sourceClone)}=boringssl`;
  return {paths: {...paths, sourceClone, crypto, derived}, commands: [
    ['git', 'clone', '--quiet', '--no-hardlinks', paths.boringSslSource, sourceClone],
    ['cmake', '-S', sourceClone, '-B', cryptoBuild,
      `-DCMAKE_C_FLAGS=${mapSource}`, `-DCMAKE_CXX_FLAGS=${mapSource}`,
      '-DCMAKE_BUILD_TYPE=Release', '-DCMAKE_OSX_ARCHITECTURES=arm64',
      '-DCMAKE_OSX_DEPLOYMENT_TARGET=15.0', '-DBUILD_SHARED_LIBS=OFF'],
    ['cmake', '--build', cryptoBuild, '--target', 'crypto', '--parallel', '2'],
    ['xcodebuild', '-project', join(paths.prepared, 'Sparkle.xcodeproj'),
      '-scheme', 'Sparkle', '-configuration', 'Release', '-derivedDataPath', derived,
      '-destination', 'generic/platform=macOS', '-jobs', '2',
      'ARCHS=arm64', 'ONLY_ACTIVE_ARCH=YES', 'MACOSX_DEPLOYMENT_TARGET=15.0',
      'CODE_SIGNING_ALLOWED=NO', 'CODE_SIGNING_REQUIRED=NO', 'CODE_SIGN_IDENTITY=',
      `AUX_PQ_BORINGSSL_INCLUDE=${join(sourceClone, 'include')}`,
      `AUX_PQ_BORINGSSL_CRYPTO=${crypto}`, `OTHER_CFLAGS=$(inherited) -DAUX_SIGNING_TEAM=\\"${team}\\"`, 'build'],
  ]};
}

/** Runs one build command with its output in `log`. A caller that serializes native builds passes its own
 * runner with the same (command, log) contract. */
export function runLogged(command, log) {
  const descriptor = openSync(log, 'wx');
  try {
    const result = spawnSync(command[0], command.slice(1),
      {stdio: ['ignore', descriptor, descriptor]});
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Native build command failed; see ${log}`);
  } finally { closeSync(descriptor); }
}

async function requireRegularArchive(path) {
  if (!(await lstat(path)).isFile()) throw new Error('BoringSSL output is not a regular archive');
  const handle = await open(path, 'r');
  try {
    const magic = Buffer.alloc(8);
    if ((await handle.read(magic, 0, 8, 0)).bytesRead !== 8 ||
        magic.toString() !== '!<arch>\n') {
      throw new Error('BoringSSL output must be a regular, non-thin archive');
    }
  } finally { await handle.close(); }
}

function requireUnsignedMacOS15(path) {
  const build = execFileSync('vtool', ['-show-build', path], {encoding: 'utf8'});
  if (!/minos 15\.0(?:\s|$)/.test(build)) throw new Error(`macOS 15 target missing: ${path}`);
  const signature = spawnSync('codesign', ['-dv', path], {encoding: 'utf8'});
  if (signature.error) throw signature.error;
  // The arm64 linker always adds an ad hoc signature; anything more is a real signature.
  const unsigned = signature.status === 1 && signature.stderr.includes('code object is not signed at all');
  const linkerSigned = signature.status === 0 && /^Signature=adhoc$/m.test(signature.stderr) &&
    /flags=0x[0-9a-f]+\(adhoc,linker-signed\)/.test(signature.stderr);
  if (!unsigned && !linkerSigned) throw new Error(`Build is signed or its signature state is unknown: ${path}`);
}

export async function linkPqSparkle(options, runNative = runLogged) {
  const {paths, commands} = await planPqSparkleLink(options);
  await mkdir(paths.work);
  const logs = ['source-clone.log', 'cmake-configure.log', 'cmake-build.log', 'xcodebuild.log'];
  const cloneLog = openSync(join(paths.work, logs[0]), 'wx');
  try {
    const clone = spawnSync(commands[0][0], commands[0].slice(1),
      {stdio: ['ignore', cloneLog, cloneLog]});
    if (clone.error) throw clone.error;
    if (clone.status !== 0) throw new Error(`BoringSSL clone failed; see ${logs[0]}`);
  } finally { closeSync(cloneLog); }
  if (git(paths.sourceClone, 'rev-parse', 'HEAD') !== boringSslPin ||
      git(paths.sourceClone, 'status', '--porcelain', '--untracked-files=all')) {
    throw new Error('Cloned BoringSSL source changed');
  }
  for (let index = 1; index < 3; index++) {
    runNative(commands[index], join(paths.work, logs[index]));
  }
  await requireRegularArchive(paths.crypto);
  const cryptoSha256 = await digest(paths.crypto);
  await verifyInputs(paths.prepared, paths.roots, paths.boringSslSource);
  runNative(commands[3], join(paths.work, logs[3]));
  await verifyInputs(paths.prepared, paths.roots, paths.boringSslSource);
  if (git(paths.sourceClone, 'rev-parse', 'HEAD') !== boringSslPin ||
      git(paths.sourceClone, 'status', '--porcelain', '--untracked-files=all')) {
    throw new Error('Cloned BoringSSL source changed during link');
  }
  if (cryptoSha256 !== await digest(paths.crypto)) throw new Error('BoringSSL archive changed during link');
  const products = join(paths.derived, 'Build/Products/Release');
  const binaries = {
    framework: join(products, 'Sparkle.framework/Versions/Current/Sparkle'),
    autoupdate: join(products, 'Autoupdate'),
  };
  for (const path of Object.values(binaries)) {
    if (!(await stat(path)).isFile()) throw new Error(`Missing linked updater binary: ${path}`);
    requireUnsignedMacOS15(path);
  }
  const receipt = {
    format: 'aux-pq-sparkle-link-v1', macosMinimum: '15.0', architecture: 'arm64',
    toolchain: {
      cmake: execFileSync('cmake', ['--version'], {encoding: 'utf8'}).split('\n')[0],
      xcode: execFileSync('xcodebuild', ['-version'], {encoding: 'utf8'}).trim(),
      sdk: execFileSync('xcrun', ['--sdk', 'macosx', '--show-sdk-version'], {encoding: 'utf8'}).trim(),
    },
    sparklePreparationSha256: await digest(join(paths.prepared, 'AuxPqSparklePreparation.json')),
    rootsSha256: await digest(paths.roots), boringSslRevision: boringSslPin,
    boringSslEvpHeaderSha256: await digest(join(paths.sourceClone, 'include/openssl/evp.h')),
    cryptoSha256, commands,
    frameworkFiles: await snapshotTree(join(products, 'Sparkle.framework')),
    binaries: Object.fromEntries(await Promise.all(Object.entries(binaries)
      .map(async ([name, path]) => [name, {path: relative(paths.work, path), sha256: await digest(path)}]))),
    logs: Object.fromEntries(await Promise.all(logs
      .map(async name => [name, await digest(join(paths.work, name))]))),
  };
  await writeFile(join(paths.work, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`, {flag: 'wx'});
  return receipt;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [prepared, roots, boringSslSource, work] = process.argv.slice(2);
  if (process.argv.length !== 6 || !process.env.AUX_SIGNING_TEAM) {
    console.error('usage: AUX_SIGNING_TEAM=TEAMID node pq-sparkle-link.mjs PREPARED_SPARKLE ROOTS BORINGSSL_SOURCE NEW_WORK');
    process.exitCode = 2;
  } else {
    try {
      await linkPqSparkle({prepared, roots, boringSslSource, work, team: process.env.AUX_SIGNING_TEAM});
      console.log(join(resolve(work), 'receipt.json'));
    } catch (error) {
      console.error(`Aux PQ Sparkle link failed: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
