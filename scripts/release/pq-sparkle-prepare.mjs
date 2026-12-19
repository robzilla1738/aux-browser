#!/usr/bin/env node
// Prepare only a new, isolated copy of the publisher-pinned Sparkle source.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFile, lstat, readFile, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {writePqTrustHeader} from './pq-trust-header.mjs';

const PIN = 'eef1a539a373c1f1a320624b1130fc5de7b2e100';
const here = dirname(fileURLToPath(import.meta.url));
const git = (...args) => execFileSync('git', args, {encoding: 'utf8'}).trim();
const updaterFiles = ['pq-broker-client.h', 'pq-broker-client.m',
  'pq-broker-identity.h', 'pq-broker-identity.m', 'pq-broker-xpc.h',
  'pq-native-verifier.h', 'pq-native-verifier.cc'];
const receiptName = 'AuxPqSparklePreparation.json';

async function digest(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

function preparedFiles(target) {
  return [...new Set([...git('-C', target, 'diff', '--name-only').split('\n').filter(Boolean),
    ...updaterFiles, 'AuxPqReleaseTrust.h'])].sort();
}

function addOnce(source, anchor, addition) {
  const first = source.indexOf(anchor);
  if (first < 0 || source.indexOf(anchor, first + anchor.length) >= 0) {
    throw new Error(`Pinned Sparkle project changed near ${anchor.trim()}`);
  }
  return source.slice(0, first) + addition + source.slice(first);
}

function setPqBuildSettings(source, id, name) {
  const marker = `\t\t${id} /* ${name} */ = {\n`;
  const start = source.indexOf(marker);
  if (start < 0 || source.indexOf(marker, start + marker.length) >= 0) {
    throw new Error(`Pinned Sparkle configuration changed: ${id}`);
  }
  const end = source.indexOf('\t\t};\n', start + marker.length);
  const settings = source.indexOf('\t\t\tbuildSettings = {\n', start + marker.length);
  if (end < 0 || settings < 0 || settings >= end ||
      source.slice(settings, end).includes('AUX_PQ_BORINGSSL')) {
    throw new Error(`Pinned Sparkle build settings changed: ${id}`);
  }
  const insert = settings + '\t\t\tbuildSettings = {\n'.length;
  return source.slice(0, insert) +
    '\t\t\t\tCLANG_CXX_LANGUAGE_STANDARD = "c++17";\n' +
    '\t\t\t\tHEADER_SEARCH_PATHS = ("$(inherited)", "$(SRCROOT)", "$(AUX_PQ_BORINGSSL_INCLUDE)");\n' +
    '\t\t\t\tOTHER_LDFLAGS = ("$(inherited)", "-force_load", "$(AUX_PQ_BORINGSSL_CRYPTO)");\n' +
    source.slice(insert);
}

async function stageBrokerClient(target) {
  const projectPath = join(target, 'Sparkle.xcodeproj/project.pbxproj');
  let project = await readFile(projectPath, 'utf8');
  project = addOnce(project,
    '\t\t7267E5A21D3D8A7E00D1BF90 /* AppInstaller.m in Sources */ =',
    '\t\tD7A141781E0346D689D249F6 /* pq-broker-client.m in Sources */ = {isa = PBXBuildFile; fileRef = D7A141781E0346D689D249F1 /* pq-broker-client.m */; };\n' +
    '\t\tD7A141781E0346D689D249F7 /* pq-broker-identity.m in Sources */ = {isa = PBXBuildFile; fileRef = D7A141781E0346D689D249F3 /* pq-broker-identity.m */; };\n');
  project = addOnce(project,
    '\t\tD7A141781E0346D689D249F6 /* pq-broker-client.m in Sources */ =',
    '\t\tD7A141781E0346D689D249FA /* pq-native-verifier.cc in Sources */ = {isa = PBXBuildFile; fileRef = D7A141781E0346D689D249F8 /* pq-native-verifier.cc */; };\n' +
    '\t\tD7A141781E0346D689D249FB /* pq-native-verifier.cc in Sources */ = {isa = PBXBuildFile; fileRef = D7A141781E0346D689D249F8 /* pq-native-verifier.cc */; };\n');
  project = addOnce(project,
    '\t\t7267E5A11D3D8A7E00D1BF90 /* AppInstaller.m */ =',
    '\t\tD7A141781E0346D689D249F1 /* pq-broker-client.m */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.c.objc; path = "pq-broker-client.m"; sourceTree = SOURCE_ROOT; };\n' +
    '\t\tD7A141781E0346D689D249F2 /* pq-broker-client.h */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.c.h; path = "pq-broker-client.h"; sourceTree = SOURCE_ROOT; };\n' +
    '\t\tD7A141781E0346D689D249F3 /* pq-broker-identity.m */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.c.objc; path = "pq-broker-identity.m"; sourceTree = SOURCE_ROOT; };\n' +
    '\t\tD7A141781E0346D689D249F4 /* pq-broker-identity.h */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.c.h; path = "pq-broker-identity.h"; sourceTree = SOURCE_ROOT; };\n' +
    '\t\tD7A141781E0346D689D249F5 /* pq-broker-xpc.h */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.c.h; path = "pq-broker-xpc.h"; sourceTree = SOURCE_ROOT; };\n');
  project = addOnce(project,
    '\t\tD7A141781E0346D689D249F1 /* pq-broker-client.m */ =',
    '\t\tD7A141781E0346D689D249F8 /* pq-native-verifier.cc */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.cpp.cpp; path = "pq-native-verifier.cc"; sourceTree = SOURCE_ROOT; };\n' +
    '\t\tD7A141781E0346D689D249F9 /* pq-native-verifier.h */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.c.h; path = "pq-native-verifier.h"; sourceTree = SOURCE_ROOT; };\n');
  project = addOnce(project,
    '\t\t\t\t7267E5A11D3D8A7E00D1BF90 /* AppInstaller.m */,',
    '\t\t\t\tD7A141781E0346D689D249F2 /* pq-broker-client.h */,\n' +
    '\t\t\t\tD7A141781E0346D689D249F1 /* pq-broker-client.m */,\n' +
    '\t\t\t\tD7A141781E0346D689D249F4 /* pq-broker-identity.h */,\n' +
    '\t\t\t\tD7A141781E0346D689D249F3 /* pq-broker-identity.m */,\n' +
    '\t\t\t\tD7A141781E0346D689D249F5 /* pq-broker-xpc.h */,\n');
  project = addOnce(project,
    '\t\t\t\tD7A141781E0346D689D249F2 /* pq-broker-client.h */,',
    '\t\t\t\tD7A141781E0346D689D249F9 /* pq-native-verifier.h */,\n' +
    '\t\t\t\tD7A141781E0346D689D249F8 /* pq-native-verifier.cc */,\n');
  project = addOnce(project,
    '\t\t\t\t7267E5A21D3D8A7E00D1BF90 /* AppInstaller.m in Sources */,',
    '\t\t\t\tD7A141781E0346D689D249F6 /* pq-broker-client.m in Sources */,\n' +
    '\t\t\t\tD7A141781E0346D689D249F7 /* pq-broker-identity.m in Sources */,\n');
  project = addOnce(project,
    '\t\t\t\t72B767CB1C9B707000A07552 /* SUAppcastDriver.m in Sources */,',
    '\t\t\t\tD7A141781E0346D689D249FA /* pq-native-verifier.cc in Sources */,\n');
  project = addOnce(project,
    '\t\t\t\tD7A141781E0346D689D249F6 /* pq-broker-client.m in Sources */,',
    '\t\t\t\tD7A141781E0346D689D249FB /* pq-native-verifier.cc in Sources */,\n');
  for (const [id, name] of [
    ['1DEB91AE08733DA50010E9CD', 'Debug'],
    ['149B785B1B7D398100D7D62C', 'Coverage'],
    ['1DEB91AF08733DA50010E9CD', 'Release'],
    ['72B398D71D3D879400EE297F', 'Debug'],
    ['72B398D81D3D879400EE297F', 'Coverage'],
    ['72B398D91D3D879400EE297F', 'Release'],
  ]) project = setPqBuildSettings(project, id, name);
  for (const file of updaterFiles) await copyFile(join(here, file), join(target, file));
  await writeFile(projectPath, project);
}

export async function verifyPqSparklePreparation(target, roots) {
  const receipt = JSON.parse(await readFile(join(target, receiptName), 'utf8'));
  if (receipt.format !== 'aux-pq-sparkle-preparation-v1' || receipt.sparklePin !== PIN ||
      git('-C', target, 'rev-parse', 'HEAD') !== PIN ||
      receipt.patchSha256 !== await digest(join(here, 'pq-sparkle-2.10.0.patch')) ||
      receipt.rootsSha256 !== await digest(roots)) {
    throw new Error('Sparkle preparation receipt inputs changed');
  }
  const expected = preparedFiles(target);
  if (JSON.stringify(Object.keys(receipt.files ?? {})) !== JSON.stringify(expected)) {
    throw new Error('Sparkle preparation receipt file list changed');
  }
  for (const file of expected) {
    if (receipt.files[file] !== await digest(join(target, file))) {
      throw new Error(`Sparkle prepared file changed: ${file}`);
    }
  }
  return receipt;
}

export async function preparePqSparkle(source, target, roots) {
  if (await lstat(target).then(() => true, error => error.code === 'ENOENT' ? false : Promise.reject(error))) {
    throw new Error('Sparkle target already exists');
  }
  if (git('-C', source, 'rev-parse', 'HEAD') !== PIN) throw new Error('Sparkle source is not pinned 2.10.0');
  if (git('-C', source, 'status', '--porcelain')) throw new Error('Sparkle source has local edits');
  const patch = join(here, 'pq-sparkle-2.10.0.patch');
  if (!(await readFile(patch)).length) throw new Error('Missing Sparkle patch');
  git('clone', '--quiet', '--no-hardlinks', source, target);
  git('-C', target, 'apply', '--check', patch);
  git('-C', target, 'apply', patch);
  await writePqTrustHeader(roots, join(target, 'AuxPqReleaseTrust.h'));
  await stageBrokerClient(target);
  const files = Object.fromEntries(await Promise.all(preparedFiles(target)
    .map(async file => [file, await digest(join(target, file))])));
  const receipt = {format: 'aux-pq-sparkle-preparation-v1', sparklePin: PIN,
    patchSha256: await digest(patch), rootsSha256: await digest(roots), files};
  await writeFile(join(target, receiptName), `${JSON.stringify(receipt, null, 2)}\n`, {flag: 'wx'});
  await verifyPqSparklePreparation(target, roots);
  return target;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const [source, target, roots] = process.argv.slice(2);
  if (!source || !target || !roots || process.argv.length !== 5) {
    console.error('usage: node pq-sparkle-prepare.mjs <clean-pinned-source> <new-target> <installed-roots.json>');
    process.exitCode = 2;
  } else {
    try { console.log(await preparePqSparkle(source, target, roots)); }
    catch (error) { console.error(`Sparkle preparation failed: ${error.message}`); process.exitCode = 1; }
  }
}
