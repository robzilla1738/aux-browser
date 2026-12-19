#!/usr/bin/env node
// Build the updater the app ships: the publisher-pinned Sparkle 2.10.0 fork that verifies Aux's ML-DSA-65
// release signatures, with its floor broker in the framework, both pinned to the Mac registry derived from
// pq-release-roots.json and to the team the app is signed with. Nothing here is signed.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstat, mkdir, readFile, writeFile} from 'node:fs/promises';
import {join, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {buildPqFloorBroker, KEYCHAIN_ENVIRONMENT} from './pq-floor-broker-build.mjs';
import {readReleaseInputs, registryText} from './pq-release-inputs.mjs';
import {linkPqSparkle, runLogged, snapshotTree} from './pq-sparkle-link.mjs';
import {preparePqSparkle} from './pq-sparkle-prepare.mjs';

export const RELEASE_ORIGIN = 'https://withaux.com';
const BROKER = 'Versions/B/XPCServices/AuxPqFloorBroker.xpc';

const digest = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const exists = path => lstat(path).then(() => true, error => error.code === 'ENOENT' ? false : Promise.reject(error));

/** `runNative(command, log)` runs xcodebuild and cmake. */
export async function buildPqUpdater({sparkleSource, boringSslSource, inputs, team,
  origin = RELEASE_ORIGIN, work, output, brokerEnvironment = KEYCHAIN_ENVIRONMENT}, runNative = runLogged) {
  [work, output] = [resolve(work), resolve(output)];
  if (work === output || work.startsWith(`${output}${sep}`) || output.startsWith(`${work}${sep}`) ||
      await exists(work) || await exists(output)) {
    throw new Error('Updater work and output must be separate new directories');
  }
  const releaseInputs = readReleaseInputs(inputs);
  if (releaseInputs.purpose === 'production' && origin !== RELEASE_ORIGIN) {
    throw new Error(`A production updater takes releases only from ${RELEASE_ORIGIN}`);
  }
  await mkdir(work);
  const registry = join(work, 'registry.json');
  await writeFile(registry, registryText(releaseInputs, 'mac'), {flag: 'wx'});
  const prepared = await preparePqSparkle(sparkleSource, join(work, 'sparkle'), registry);
  const link = await linkPqSparkle({prepared, roots: registry, boringSslSource, team, work: join(work, 'link')}, runNative);
  const broker = await buildPqFloorBroker({roots: registry, origin, build: 1, version: '2.10.0', team,
    include: join(work, 'link/boringssl-source/include'), crypto: join(work, 'link/boringssl-build/libcrypto.a'),
    work: join(work, 'broker'), output: join(work, 'AuxPqFloorBroker.xpc'), environment: brokerEnvironment});
  await mkdir(output);
  const framework = join(output, 'Sparkle.framework');
  execFileSync('ditto', [join(work, 'link/derived/Build/Products/Release/Sparkle.framework'), framework]);
  execFileSync('ditto', [broker.output, join(framework, BROKER)]);
  await writeFile(join(output, 'registry.json'), await readFile(registry), {flag: 'wx'});
  const receipt = {format: 'aux-pq-updater-v1', purpose: releaseInputs.purpose, origin, team,
    registrySha256: await digest(registry),
    sparklePin: JSON.parse(await readFile(join(prepared, 'AuxPqSparklePreparation.json'), 'utf8')).sparklePin,
    linkReceiptSha256: await digest(join(work, 'link/receipt.json')), link,
    broker: broker.receipt, frameworkFiles: await snapshotTree(framework)};
  // Written last: assembly refuses an updater without its receipt.
  await writeFile(join(output, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`, {flag: 'wx'});
  return receipt;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [sparkleSource, boringSslSource, work, output, inputs] = process.argv.slice(2);
  if (process.argv.length < 6 || process.argv.length > 7 || !process.env.AUX_SIGNING_TEAM) {
    console.error('usage: AUX_SIGNING_TEAM=TEAMID pq-updater-build.mjs CLEAN_SPARKLE_2.10.0 CLEAN_BORINGSSL NEW_WORK NEW_OUTPUT [RELEASE_INPUTS]');
    process.exitCode = 2;
  } else {
    try {
      await buildPqUpdater({sparkleSource, boringSslSource, work, output, inputs, team: process.env.AUX_SIGNING_TEAM});
      console.log(join(resolve(output), 'receipt.json'));
    } catch (error) {
      console.error(`Aux PQ updater build failed: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
